// Bridge-local wire validation. Errors contain paths/codes, never input values.
export type Obj = Record<string, any>;
export const MAX_BODY = 8 * 1024 * 1024;
export const MAX_OUTPUT = 4 * 1024 * 1024;
export const MAX_CARRIER = 512 * 1024;
export class BridgeError extends Error {
  constructor(public code: string, public path: string = "$", public status = 400) {
    super(`${code} at ${path}`); this.name = "BridgeError";
  }
}
export function fail(code: string, path = "$", status = 400): never { throw new BridgeError(code, path, status); }
export function object(value: unknown, p: string): Obj {
  if (!value || typeof value !== "object" || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail("expected_object", p);
  return value as Obj;
}
export function keys(o: Obj, allowed: string[], p: string): void {
  // Do not echo untrusted property names in an error path.
  if (Object.keys(o).some(k => !allowed.includes(k))) fail("unsupported_field", p);
}
export function str(v: unknown, p: string, max = MAX_OUTPUT, empty = true): string {
  if (typeof v !== "string" || (!empty && !v.length) || Buffer.byteLength(v) > max) fail("invalid_string", p);
  return v as string;
}
export function array(v: unknown, p: string, max = 10000): any[] {
  if (!Array.isArray(v) || v.length > max) fail("invalid_array", p);
  return v;
}
export function bool(v: unknown, p: string): boolean { if (typeof v !== "boolean") fail("invalid_boolean", p); return v as boolean; }
export function integer(v: unknown, p: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > max) fail("invalid_integer", p);
  return v as number;
}
export function jsonText(v: unknown, p: string, limit = MAX_BODY): string {
  let s: string | undefined;
  try { s = JSON.stringify(v); } catch { fail("invalid_json", p); }
  if (s === undefined || Buffer.byteLength(s) > limit) fail("payload_too_large", p);
  return s;
}
export function clone(v: unknown): any { return JSON.parse(jsonText(v, "$")); }
export function parseJson(text: string, p: string): any { try { return JSON.parse(text); } catch { fail("invalid_json", p); } }
export function argumentsObject(text: unknown, p: string): Obj {
  return object(parseJson(str(text, p), p), p);
}
export function cache(v: unknown, p: string): void {
  if (v === undefined) return;
  const o = object(v, p); keys(o, ["type", "ttl", "scope"], p);
  if (o.type !== "ephemeral" || (o.ttl !== undefined && !["5m", "1h"].includes(o.ttl)) || (o.scope !== undefined && o.scope !== "global")) fail("unsupported_cache_marker", p);
  // Cache hints are consumed, not a promise of equivalent provider caching.
}
export function stable(v: any): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  return Array.isArray(v) ? `[${v.map(stable).join(",")}]` : `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
}
export function usage(raw: unknown, type: "responses" | "chat_completions"): Obj {
  if (raw == null) return {};
  const u = object(raw, "upstream.usage");
  const i = type === "responses" ? u.input_tokens : u.prompt_tokens;
  const o = type === "responses" ? u.output_tokens : u.completion_tokens;
  const c = type === "responses" ? u.input_tokens_details?.cached_tokens : u.prompt_tokens_details?.cached_tokens;
  const out: Obj = {};
  if (i !== undefined) out.input_tokens = integer(i, "upstream.usage.input_tokens");
  if (o !== undefined) out.output_tokens = integer(o, "upstream.usage.output_tokens");
  if (c !== undefined) {
    const n = integer(c, "upstream.usage.cached_tokens");
    if (i === undefined || n > i) fail("invalid_usage", "upstream.usage", 502);
    out.input_tokens = i - n; out.cache_read_input_tokens = n;
  }
  return out;
}
export function errorBody(e: unknown): { status: number; body: Obj } {
  const b = e instanceof BridgeError ? e : new BridgeError("bridge_internal_error", "$", 502);
  return { status: b.status, body: { type: "error", error: { type: b.status >= 500 ? "api_error" : "invalid_request_error", message: b.message, code: b.code } } };
}
