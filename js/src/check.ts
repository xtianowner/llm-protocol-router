/**
 * Connectivity checks: probe (one minimal request) and listModels.
 * They request exactly resolveEndpoint(...), never follow redirects, and never put the key in an error message.
 * Error codes are shared with the Python package: conformance/probe-errors.json.
 */
import { providerEndpoint, type ProviderSpec } from "./config.js";
import { ProviderError } from "./errors.js";
import { authHeaders, send, type FetchLike } from "./http.js";

export const MAX_LISTED_MODELS = 500;
const MODELS_MAX_BYTES = 2 * 1024 * 1024;
const PROBE_MAX_BYTES = 32 * 1024;
const ERROR_MAX_BYTES = 16 * 1024;
const CLASSIFIED_CODES = new Set(["model_unavailable", "forbidden", "protocol_mismatch"]);

const STATUS_CODES: Record<number, string> = {
  301: "redirect_refused", 302: "redirect_refused", 303: "redirect_refused", 307: "redirect_refused", 308: "redirect_refused",
  400: "bad_request", 401: "invalid_key", 403: "forbidden", 404: "not_found", 408: "timeout", 429: "rate_limited",
  502: "bad_gateway", 503: "upstream_unavailable", 504: "timeout",
};

export const MESSAGES: Record<string, string> = {
  no_endpoint: "Fill in a valid API base URL first (http(s)://..., no credentials, query or #fragment)",
  no_key: "The API key is not set",
  no_model: "Pick a model first",
  unreachable: "Cannot connect: check the base URL and your network",
  timeout: "The provider timed out",
  redirect_refused: "The provider redirected; not followed so the key is not sent elsewhere. Update the base URL",
  bad_request: "The provider rejected the request: check the model ID",
  invalid_key: "The API key is invalid or missing",
  forbidden: "The key has no access to this model",
  not_found: "Wrong URL or model ID (check the endpoint preview)",
  rate_limited: "Rate limited or out of quota",
  bad_gateway: "Upstream refused: model not enabled or key lacks access",
  upstream_unavailable: "The provider is temporarily unavailable",
  upstream_error: "The provider returned a server error",
  http_error: "Check the URL, model ID or API key",
  not_json: "Response is not JSON: the URL is probably wrong",
  bad_json: "Response JSON could not be parsed",
  unexpected_shape: "Response does not look like this API type",
  too_large: "Response too large",
  model_unavailable: "The requested model is unavailable",
  protocol_mismatch: "The provider response does not match the selected API type",
};

export function codeForStatus(status: number): string {
  if (status in STATUS_CODES) return STATUS_CODES[status];
  return status >= 400 && status < 500 ? "http_error" : "upstream_error";
}

/** probe / listModels failure. `code` is stable; `message` is human-readable; `statusCode` is the provider's HTTP status if any. */
export class ConnectionCheckError extends ProviderError {
  code: string;
  constructor(code: string, statusCode: number | null = null) {
    super(`${statusCode ? `HTTP ${statusCode}: ` : ""}${MESSAGES[code] ?? code}`, statusCode);
    this.code = code;
  }
}

export interface ProbeResult {
  ok: true;
  provider: string;
  model: string;
  latencyMs: number;
  status: number;
  endpoint: string;
}

export interface CheckOptions {
  timeoutMs?: number;
  fetch?: FetchLike;
  /** Caller cancellation covers fetch, body reads, and best-effort body cleanup. */
  signal?: AbortSignal;
  /** Legacy default is true: retry Chat Completions once with max_completion_tokens after a 400. */
  retryChat400?: boolean;
  /** Opt-in bounded parsing of explicit upstream machine codes. */
  classifyErrors?: boolean;
  /** Opt-in protocol-specific non-empty minimum response shape. */
  strictShape?: boolean;
  /** Chat probe only: explicit true sends thinking.type=disabled; other API types and listModels ignore it. */
  disableThinking?: boolean;
}

function errorCodeFromBody(body: string): string | undefined {
  if (Buffer.byteLength(body) > ERROR_MAX_BYTES) return undefined;
  let value: unknown;
  try { value = JSON.parse(body); } catch { return undefined; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const root = value as Record<string, unknown>;
  const error = root.error && typeof root.error === "object" && !Array.isArray(root.error) ? root.error as Record<string, unknown> : undefined;
  const candidates: unknown[] = [root.code, error?.code];
  for (const candidate of candidates) if (typeof candidate === "string" && CLASSIFIED_CODES.has(candidate)) return candidate;
  return undefined;
}

function bodySignal(opts: CheckOptions, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
}

function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  // Provider-controlled cancel implementations are allowed to hang. Never make
  // the check's error path depend on their settlement.
  try { void body?.cancel().catch(() => undefined); } catch { /* best effort only */ }
}

function waitForSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { promise.catch(() => undefined); return Promise.reject(new DOMException("Aborted", "AbortError")); }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(value => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
}

async function readBody(body: ReadableStream<Uint8Array> | null, maxBytes: number, signal: AbortSignal, truncate = false): Promise<Buffer> {
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  const abortReader = () => { try { void reader.cancel().catch(() => undefined); } catch { /* best effort only */ } };
  const read = async (): Promise<Awaited<ReturnType<typeof reader.read>>> => {
    if (signal.aborted) { abortReader(); throw new DOMException("Aborted", "AbortError"); }
    return new Promise((resolve, reject) => {
      const onAbort = () => { abortReader(); reject(new DOMException("Aborted", "AbortError")); };
      signal.addEventListener("abort", onAbort, { once: true });
      waitForSignal(reader.read(), signal).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  };
  try {
    for (;;) {
      const item = await read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > maxBytes) {
        if (!truncate) throw new ConnectionCheckError("too_large");
        break;
      }
      parts.push(item.value);
    }
    return Buffer.concat(parts);
  } finally {
    abortReader();
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}

async function request(url: string, init: Parameters<typeof send>[1], maxBytes: number, opts: CheckOptions = {}): Promise<{ status: number; ctype: string; body: string }> {
  const timeoutMs = opts.timeoutMs ?? init.timeoutMs ?? 120_000;
  const signal = bodySignal(opts, timeoutMs);
  let res: Response;
  try {
    // The extra race is intentional: injected fetch implementations may ignore
    // AbortSignal and never settle their promise. The caller still gets a bounded
    // ConnectionCheckError, while the late fetch promise remains handled.
    res = await waitForSignal(send(url, { ...init, signal, timeoutMs, fetchImpl: init.fetchImpl }), signal);
  } catch (e) {
    const name = (e as Error)?.name;
    if (opts.signal?.aborted || name === "TimeoutError" || name === "AbortError") throw new ConnectionCheckError("timeout");
    throw new ConnectionCheckError("unreachable");
  }
  if (!res.ok) {
    let code = codeForStatus(res.status);
    if (opts.classifyErrors) {
      // Read is bounded and follows the caller's signal; raw error text never enters the public message.
      try {
        const body = await readBody(res.body, ERROR_MAX_BYTES, signal, true);
        const classified = errorCodeFromBody(body.toString("utf8"));
        if (classified) code = classified;
      } catch (e) {
        if (opts.signal?.aborted || (e as Error)?.name === "AbortError" || (e as Error)?.name === "TimeoutError") throw new ConnectionCheckError("timeout");
      }
    }
    cancelBody(res.body);
    throw new ConnectionCheckError(code, res.status);
  }
  let buf: Buffer;
  try {
    buf = await readBody(res.body, maxBytes, signal);
  } catch (e) {
    if (e instanceof ConnectionCheckError) throw e;
    throw new ConnectionCheckError(opts.signal?.aborted || (e as Error)?.name === "AbortError" || (e as Error)?.name === "TimeoutError" ? "timeout" : "unreachable");
  }
  return { status: res.status, ctype: (res.headers.get("content-type") ?? "").toLowerCase(), body: buf.toString("utf8") };
}

function probeBody(type: string, model: string, completionKey = "max_tokens", disableThinking = false): Record<string, unknown> {
  if (type === "responses") return { model, input: [{ role: "user", content: "Reply with OK." }], max_output_tokens: 16 };
  if (type === "anthropic") return { model, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 8 };
  return {
    model, messages: [{ role: "user", content: "Reply with OK." }], [completionKey]: 16,
    ...(type === "chat_completions" && disableThinking === true ? { thinking: { type: "disabled" } } : {}),
  };
}

function nonempty(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function record(value: unknown): value is Record<string, any> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function validText(value: unknown): boolean {
  return nonempty(value) || Array.isArray(value) && value.some(part => record(part) && ["text", "output_text"].includes(part.type) && nonempty(part.text));
}
/** Strict success evidence for configuration checks, never mere presence of protocol field names. */
export function nativeProbeShapeValid(type: string, d: unknown): boolean {
  if (!record(d) || d.error || ["failed", "incomplete", "in_progress", "queued", "cancelled"].includes(d.status)) return false;
  if (type === "responses") return Array.isArray(d.output) && d.output.some((item: unknown) => record(item)
    && !["failed", "incomplete", "in_progress"].includes(item.status)
    && (item.type === "message" && validText(item.content)
      || item.type === "function_call" && nonempty(item.name) && nonempty(item.call_id ?? item.id) && typeof item.arguments === "string"));
  if (type === "chat_completions") return Array.isArray(d.choices) && d.choices.some((choice: unknown) => record(choice) && record(choice.message)
    && !["error", "content_filter"].includes(choice.finish_reason)
    && (validText(choice.message.content) || nonempty(choice.message.reasoning_content)
      || Array.isArray(choice.message.tool_calls) && choice.message.tool_calls.some((tool: unknown) => record(tool) && nonempty(tool.id) && record(tool.function) && nonempty(tool.function.name) && typeof tool.function.arguments === "string")));
  if (type === "anthropic") return Array.isArray(d.content) && d.content.some((block: unknown) => record(block)
    && (block.type === "text" && nonempty(block.text) || block.type === "tool_use" && nonempty(block.id) && nonempty(block.name) && record(block.input)));
  return false;
}
function shapeOk(type: string, d: any, strict = false): boolean {
  if (strict) return nativeProbeShapeValid(type, d);
  if (!d || typeof d !== "object" || Array.isArray(d)) return false;
  if (type === "responses") return Array.isArray(d.output);
  if (type === "chat_completions") return Array.isArray(d.choices) && d.choices.length > 0;
  return Array.isArray(d.content);
}

const kindOf = (p: ProviderSpec) => (p.type === "anthropic" ? "anthropic" : "openai");

/** Send one minimal request with `model` to the final endpoint. Resolves with ProbeResult; rejects with ConnectionCheckError. */
export async function probe(provider: ProviderSpec, model: string, opts: CheckOptions = {}): Promise<ProbeResult> {
  const endpoint = providerEndpoint(provider, "chat");
  if (!endpoint) throw new ConnectionCheckError("no_endpoint");
  const m = (model ?? "").trim();
  if (!m) throw new ConnectionCheckError("no_model");
  if (!provider.apiKey) throw new ConnectionCheckError("no_key");
  const started = performance.now();
  const post = (body: Record<string, unknown>) =>
    request(endpoint, {
      method: "POST",
      headers: authHeaders(kindOf(provider), provider.apiKey, provider.extraHeaders),
      body: JSON.stringify(body),
      timeoutMs: opts.timeoutMs ?? 15_000,
      fetchImpl: opts.fetch,
    }, PROBE_MAX_BYTES, opts);
  let r;
  try {
    r = await post(probeBody(provider.type, m, "max_tokens", opts.disableThinking));
  } catch (e) {
    // newer OpenAI models reject max_tokens: retry once with max_completion_tokens
    if (e instanceof ConnectionCheckError && e.code === "bad_request" && provider.type === "chat_completions" && opts.retryChat400 !== false) {
      r = await post(probeBody(provider.type, m, "max_completion_tokens", opts.disableThinking));
    } else throw e;
  }
  if (!r.ctype.includes("json")) throw new ConnectionCheckError("not_json");
  let data: unknown;
  try {
    data = JSON.parse(r.body);
  } catch {
    throw new ConnectionCheckError("bad_json");
  }
  if (!shapeOk(provider.type, data, opts.strictShape === true)) throw new ConnectionCheckError("unexpected_shape");
  return { ok: true, provider: provider.id, model: m, latencyMs: Math.round(performance.now() - started), status: r.status, endpoint };
}

/** Fetch the provider's model IDs (deduplicated, sorted, at most 500). OpenAI types: GET {base}/models; Anthropic: GET {base}/v1/models?limit=1000. */
export async function listModels(provider: ProviderSpec, opts: CheckOptions = {}): Promise<string[]> {
  let url = providerEndpoint(provider, "models");
  if (!url) throw new ConnectionCheckError("no_endpoint");
  if (!provider.apiKey) throw new ConnectionCheckError("no_key");
  if (provider.type === "anthropic") url += "?limit=1000";
  const r = await request(url, {
    method: "GET",
    headers: authHeaders(kindOf(provider), provider.apiKey, provider.extraHeaders, false),
    timeoutMs: opts.timeoutMs ?? 15_000,
    fetchImpl: opts.fetch,
  }, MODELS_MAX_BYTES, opts);
  let data: any;
  try {
    data = JSON.parse(r.body);
  } catch {
    throw new ConnectionCheckError("not_json");
  }
  const entries = data && typeof data === "object" ? data.data : null;
  if (!Array.isArray(entries)) throw new ConnectionCheckError("unexpected_shape");
  const ids = new Set<string>();
  for (const e of entries) if (e && typeof e.id === "string" && e.id.trim()) ids.add(e.id.trim());
  return [...ids].sort().slice(0, MAX_LISTED_MODELS);
}
