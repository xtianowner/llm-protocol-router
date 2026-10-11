import { ProviderError } from "./errors.js";

export const USER_AGENT = "llm-protocol-router";
export const ANTHROPIC_VERSION = "2023-06-01";

export type FetchLike = typeof fetch;

export interface SendInit {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

/** fetch that never follows redirects (a key-bearing request must not be replayed on another host). */
export function send(url: string, init: SendInit): Promise<Response> {
  const signals: AbortSignal[] = [];
  if (init.signal) signals.push(init.signal);
  signals.push(AbortSignal.timeout(init.timeoutMs ?? 120_000));
  return (init.fetchImpl ?? fetch)(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: "manual",
    signal: AbortSignal.any(signals),
  });
}

export function authHeaders(kind: "openai" | "anthropic", apiKey: string, extra: Record<string, string>, json = true): Record<string, string> {
  const h: Record<string, string> = { "user-agent": USER_AGENT, accept: "application/json" };
  if (kind === "anthropic") {
    h["x-api-key"] = apiKey;
    h["anthropic-version"] = ANTHROPIC_VERSION;
  } else {
    h.authorization = `Bearer ${apiKey}`;
  }
  if (json) h["content-type"] = "application/json";
  for (const [k, v] of Object.entries(extra)) if (!(k.toLowerCase() in h)) h[k.toLowerCase()] = v;
  return h;
}

/** Throw ProviderError (with status) for non-2xx responses. Message carries a short body excerpt, never headers/keys. */
export async function ensureOk(res: Response, label: string): Promise<void> {
  if (res.ok) return;
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 300);
  } catch {
    /* ignore */
  }
  const redirect = res.status >= 300 && res.status < 400 ? " (redirect not followed; update base_url)" : "";
  throw new ProviderError(`${label} call failed: HTTP ${res.status}${redirect}${detail ? ` ${detail}` : ""}`, res.status);
}

export function wrapNetworkError(e: unknown, label: string): never {
  if (e instanceof ProviderError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  throw new ProviderError(`${label} call failed: ${msg}`, null);
}

export interface SseEvent {
  event?: string;
  data: string;
}

/** Minimal Server-Sent-Events parser over a fetch body. */
export async function* sse(res: Response): AsyncGenerator<SseEvent> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const flush = function* (block: string): Generator<SseEvent> {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (data.length) yield { event, data: data.join("\n") };
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let m: RegExpExecArray | null;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        yield* flush(block);
      }
    }
    buf += dec.decode();
    if (buf.trim()) yield* flush(buf);
  } finally {
    reader.releaseLock();
  }
}

export function parseArgs(raw: string | undefined | null): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : { _raw: raw };
  } catch {
    return { _raw: raw };
  }
}
