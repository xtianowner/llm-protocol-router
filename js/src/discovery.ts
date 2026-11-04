/** Configuration-time native protocol discovery. No request/response conversion or runtime server. */
import { createHash } from "node:crypto";
import { probe, ConnectionCheckError, codeForStatus, nativeProbeShapeValid, type CheckOptions } from "./check.js";
import { Config, type ProviderSpec } from "./config.js";
import { ChatClient } from "./client.js";
import { API_TYPES, normalizeType, resolveEndpoint, TYPE_TO_PROTOCOL, type ApiType } from "./endpoints.js";
import type { FetchLike } from "./http.js";

export interface ProtocolAttempt {
  protocol: ApiType;
  transport: "json" | "stream";
  status: "passed" | "failed";
  code?: string;
  statusCode?: number | null;
}
export interface ProtocolDetectionResult {
  ok: true;
  protocol: ApiType;
  selection: "auto" | ApiType;
  endpoint: string;
  baseUrl: string;
  attempts: ProtocolAttempt[];
  cached: boolean;
}
export interface ProtocolCacheEntry { checkedAt: number; result: ProtocolDetectionResult }
export interface ProtocolDetectionOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  selection?: "auto" | ApiType;
  allowedTypes?: ApiType[];
  preferredTypes?: ApiType[];
  fetch?: FetchLike;
  signal?: AbortSignal;
  /** Total wall-clock budget, shared across all candidate protocols and Responses stream fallback. */
  timeoutMs?: number;
  cache?: Map<string, ProtocolCacheEntry>;
  force?: boolean;
}
export const PROTOCOL_PROFILES = Object.freeze({
  responses: Object.freeze({ id: "responses", label: "OpenAI Responses" }),
  chat_completions: Object.freeze({ id: "chat_completions", label: "OpenAI Chat Completions" }),
  anthropic: Object.freeze({ id: "anthropic", label: "Anthropic Messages" })
});
/** Strip only recognized request suffixes and the standard Anthropic /v1 separator. */
export function protocolBaseUrl(baseUrl: string, type: ApiType): string {
  if (!resolveEndpoint(type, baseUrl)) throw new ProtocolDetectionError("no_endpoint");
  let base = baseUrl.trim().replace(/\/+$/, "");
  base = base.replace(/\/(?:chat\/completions|responses|messages|models)$/i, "");
  if (type === "anthropic") base = base.replace(/\/v1$/i, "");
  return base;
}
export function protocolEndpoint(baseUrl: string, type: ApiType): string {
  const result = resolveEndpoint(type, protocolBaseUrl(baseUrl, type));
  if (!result) throw new ProtocolDetectionError("no_endpoint");
  return result;
}
const TTL_MS = 5 * 60 * 1000;
const CONTINUE_CODES = new Set(["not_found", "protocol_mismatch", "unexpected_shape", "not_json", "bad_json"]);
const STREAM_CODES = new Set(["bad_request", "protocol_mismatch", "unexpected_shape", "not_json"]);
export class ProtocolDetectionError extends Error {
  constructor(public code: string, public attempts: ProtocolAttempt[] = [], public statusCode: number | null = null) {
    super(`Native protocol detection failed: ${code}`);
    this.name = "ProtocolDetectionError";
  }
}
function list(value: unknown, fallback: readonly ApiType[]): ApiType[] {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some(type => !API_TYPES.includes(type))) throw new ProtocolDetectionError("invalid_protocol_types");
  return [...new Set(value)] as ApiType[];
}
function safeFailure(error: unknown, signal: AbortSignal): ConnectionCheckError {
  if (signal.aborted) return new ConnectionCheckError("timeout");
  if (error instanceof ConnectionCheckError) return error;
  const status = (error as { statusCode?: unknown })?.statusCode;
  return new ConnectionCheckError(typeof status === "number" ? codeForStatus(status) : "unreachable", typeof status === "number" ? status : null);
}
function canContinue(error: ConnectionCheckError): boolean {
  // The HTTP class wins over an upstream-supplied error code. A 5xx or denied key never
  // becomes a protocol fallback just because its JSON happens to say protocol_mismatch.
  if (error.statusCode && ([401, 403, 408, 429].includes(error.statusCode) || error.statusCode >= 500 || error.statusCode >= 300 && error.statusCode < 400)) return false;
  return [404, 405, 410].includes(error.statusCode ?? 0) || CONTINUE_CODES.has(error.code);
}
function provider(type: ApiType, options: ProtocolDetectionOptions): ProviderSpec {
  const [protocol, api] = TYPE_TO_PROTOCOL[type];
  return { id: "native-protocol-check", name: "Native protocol check", type, protocol: protocol as ProviderSpec["protocol"], api: api as ProviderSpec["api"], baseUrl: protocolBaseUrl(options.baseUrl, type), apiKey: options.apiKey, extraHeaders: {}, models: [options.model], configError: null };
}
function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void pending.catch(() => undefined); return Promise.reject(new ConnectionCheckError("timeout")); }
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new ConnectionCheckError("timeout"));
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
async function streamingResponses(p: ProviderSpec, options: ProtocolDetectionOptions, signal: AbortSignal, remainingMs: number): Promise<void> {
  const config = new Config({ reasoning: { name: "reasoning", provider: p, model: options.model, params: {} } }, { [p.id]: p });
  const client = new ChatClient("reasoning", { config, fetch: async (url, init) => {
    const response = await abortable((options.fetch ?? fetch)(url, { ...init, signal, redirect: "manual" }), signal);
    if (!response.ok) {
      try { void response.body?.cancel().catch(() => undefined); } catch { /* best effort */ }
      throw new ConnectionCheckError(codeForStatus(response.status), response.status);
    }
    if (!response.body || !response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) throw new ConnectionCheckError("unexpected_shape");
    let bytes = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > 128 * 1024) throw new ConnectionCheckError("too_large");
      controller.enqueue(chunk);
    } }), { signal });
    return new Response(body, { status: response.status, headers: response.headers });
  } });
  let completed = false, content = false, count = 0;
  for await (const chunk of client.stream([{ role: "user", content: "Reply with OK." }], { params: { store: false }, signal, timeoutMs: remainingMs })) {
    if (++count > 256) throw new ConnectionCheckError("too_large");
    const raw = chunk.raw as { type?: string; response?: { status?: string; output?: unknown[] } } | undefined;
    content ||= Boolean(chunk.deltaText?.trim() || nativeProbeShapeValid("responses", raw?.response));
    completed ||= raw?.type === "response.completed" && (raw.response?.status === undefined || raw.response.status === "completed");
  }
  if (!completed || !content) throw new ConnectionCheckError("unexpected_shape");
}

/**
 * Select an upstream's native protocol for configuration. Manual selection never falls back;
 * auto only tries allowed protocols, and only after an endpoint/shape mismatch. The caller
 * must restrict allowedTypes to what its target client can actually consume.
 */
export async function detectProtocol(options: ProtocolDetectionOptions): Promise<ProtocolDetectionResult> {
  const selection = options.selection ?? "auto";
  if (selection !== "auto" && (!API_TYPES.includes(selection) || normalizeType(selection) !== selection)) throw new ProtocolDetectionError("invalid_protocol_selection");
  const allowed = list(options.allowedTypes, API_TYPES);
  if (!allowed.length) throw new ProtocolDetectionError("no_allowed_protocol");
  if (selection !== "auto" && !allowed.includes(selection)) throw new ProtocolDetectionError("protocol_not_allowed");
  const preferred = list(options.preferredTypes, ["responses", "chat_completions", "anthropic"]);
  const candidates = selection === "auto" ? [...new Set([...preferred, ...allowed])].filter(type => allowed.includes(type)) : [selection];
  if (!options.apiKey) throw new ProtocolDetectionError("no_key");
  if (typeof options.model !== "string" || !options.model.trim()) throw new ProtocolDetectionError("no_model");
  for (const type of candidates) if (!resolveEndpoint(type, options.baseUrl)) throw new ProtocolDetectionError("no_endpoint");
  const budget = options.timeoutMs ?? 15000;
  if (!Number.isFinite(budget) || budget <= 0) throw new ProtocolDetectionError("invalid_timeout");
  const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(budget)]) : AbortSignal.timeout(budget);
  if (signal.aborted) throw new ProtocolDetectionError("timeout");
  const scope = createHash("sha256").update(JSON.stringify([options.baseUrl.replace(/\/+$/, ""), options.model, createHash("sha256").update(options.apiKey).digest("hex"), selection, allowed, candidates])).digest("hex");
  const cached = options.cache?.get(scope);
  if (!options.force && cached && Date.now() - cached.checkedAt < TTL_MS) return { ...structuredClone(cached.result), cached: true };
  const attempts: ProtocolAttempt[] = [];
  const started = performance.now();
  for (const type of candidates) {
    const p = provider(type, options);
    const remaining = () => Math.max(1, Math.ceil(budget - (performance.now() - started)));
    const checks: CheckOptions = { fetch: options.fetch, signal, timeoutMs: remaining(), strictShape: true, classifyErrors: true };
    let failure: ConnectionCheckError | undefined;
    try {
      await probe(p, options.model, checks);
      attempts.push({ protocol: type, transport: "json", status: "passed" });
    } catch (error) {
      failure = safeFailure(error, signal);
      attempts.push({ protocol: type, transport: "json", status: "failed", code: failure.code, statusCode: failure.statusCode });
      if (type === "responses" && STREAM_CODES.has(failure.code) && (!failure.statusCode || [400, 422].includes(failure.statusCode))) {
        try {
          await streamingResponses(p, options, signal, remaining());
          attempts.push({ protocol: type, transport: "stream", status: "passed" });
          failure = undefined;
        } catch (streamError) {
          failure = safeFailure(streamError, signal);
          attempts.push({ protocol: type, transport: "stream", status: "failed", code: failure.code, statusCode: failure.statusCode });
        }
      }
    }
    if (!failure) {
      const result: ProtocolDetectionResult = { ok: true, protocol: type, selection, endpoint: protocolEndpoint(options.baseUrl, type), baseUrl: protocolBaseUrl(options.baseUrl, type), attempts, cached: false };
      options.cache?.set(scope, { checkedAt: Date.now(), result: structuredClone(result) });
      while (options.cache && options.cache.size > 100) options.cache.delete(options.cache.keys().next().value!);
      return result;
    }
    if (selection !== "auto" || !canContinue(failure)) throw new ProtocolDetectionError(failure.code, attempts, failure.statusCode);
  }
  const last = attempts.at(-1);
  throw new ProtocolDetectionError("no_compatible_protocol", attempts, last?.statusCode ?? null);
}

// Same endpoint resolver for clients which persist the selected native configuration.
export { resolveEndpoint } from "./endpoints.js";
