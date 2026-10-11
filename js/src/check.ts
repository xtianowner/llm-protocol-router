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
}

async function request(url: string, init: Parameters<typeof send>[1], maxBytes: number): Promise<{ status: number; ctype: string; body: string }> {
  let res: Response;
  try {
    res = await send(url, init);
  } catch (e) {
    const name = (e as Error)?.name;
    throw new ConnectionCheckError(name === "TimeoutError" || name === "AbortError" ? "timeout" : "unreachable");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new ConnectionCheckError(codeForStatus(res.status), res.status);
  }
  let buf: Buffer;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    throw new ConnectionCheckError((e as Error)?.name === "TimeoutError" ? "timeout" : "unreachable");
  }
  if (buf.length > maxBytes) throw new ConnectionCheckError("too_large");
  return { status: res.status, ctype: (res.headers.get("content-type") ?? "").toLowerCase(), body: buf.toString("utf8") };
}

function probeBody(type: string, model: string, completionKey = "max_tokens"): Record<string, unknown> {
  if (type === "responses") return { model, input: [{ role: "user", content: "Reply with OK." }], max_output_tokens: 16 };
  if (type === "anthropic") return { model, messages: [{ role: "user", content: "Reply with OK." }], max_tokens: 8 };
  return { model, messages: [{ role: "user", content: "Reply with OK." }], [completionKey]: 16 };
}

function shapeOk(type: string, d: any): boolean {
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
    }, PROBE_MAX_BYTES);
  let r;
  try {
    r = await post(probeBody(provider.type, m));
  } catch (e) {
    // newer OpenAI models reject max_tokens: retry once with max_completion_tokens
    if (e instanceof ConnectionCheckError && e.code === "bad_request" && provider.type === "chat_completions") {
      r = await post(probeBody(provider.type, m, "max_completion_tokens"));
    } else throw e;
  }
  if (!r.ctype.includes("json")) throw new ConnectionCheckError("not_json");
  let data: unknown;
  try {
    data = JSON.parse(r.body);
  } catch {
    throw new ConnectionCheckError("bad_json");
  }
  if (!shapeOk(provider.type, data)) throw new ConnectionCheckError("unexpected_shape");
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
  }, MODELS_MAX_BYTES);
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
