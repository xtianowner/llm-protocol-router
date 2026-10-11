/**
 * API type and final request URL (single implementation; mirrors the Python package).
 * Shared test vectors: conformance/endpoints.json.
 *
 * chat_completions = protocol openai / api chat_completions
 * responses        = protocol openai / api responses
 * anthropic        = protocol anthropic / api messages
 *
 * No automatic /v1: OpenAI types need /v1 in the base URL; the Anthropic type appends v1/ itself.
 */
export const API_TYPES = ["chat_completions", "responses", "anthropic"] as const;
export type ApiType = (typeof API_TYPES)[number];
export type EndpointKind = "chat" | "models";

export const TYPE_TO_PROTOCOL: Record<ApiType, [string, string]> = {
  chat_completions: ["openai", "chat_completions"],
  responses: ["openai", "responses"],
  anthropic: ["anthropic", "messages"],
};
const ALIASES: Record<string, ApiType> = { openai_chat: "chat_completions", openai_responses: "responses" };
const CHAT_SUFFIX: Record<ApiType, string> = { chat_completions: "chat/completions", responses: "responses", anthropic: "v1/messages" };
const MODELS_SUFFIX: Record<ApiType, string> = { chat_completions: "models", responses: "models", anthropic: "v1/models" };
const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443 };

export function normalizeType(apiType: unknown): ApiType | null {
  let t = String(apiType ?? "").trim().toLowerCase();
  t = ALIASES[t] ?? t;
  return (API_TYPES as readonly string[]).includes(t) ? (t as ApiType) : null;
}

/** legacy `protocol` + `api` → API type */
export function typeOf(protocol: unknown, api?: unknown): ApiType {
  if (String(protocol ?? "").trim().toLowerCase() === "anthropic") return "anthropic";
  return String(api ?? "").trim().toLowerCase() === "responses" ? "responses" : "chat_completions";
}

interface Split {
  scheme: string;
  host: string; // lower-case, no brackets
  port: number | null;
  path: string;
  hasUserinfo: boolean;
}

/** Mirrors Python urllib.parse.urlsplit on the subset we accept. Returns null when unparseable. */
function split(text: string): Split | null {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(text);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const netloc = m[2];
  const path = m[3];
  const at = netloc.lastIndexOf("@");
  const userinfo = at >= 0 ? netloc.slice(0, at) : "";
  const hostinfo = at >= 0 ? netloc.slice(at + 1) : netloc;
  const colon = userinfo.indexOf(":");
  const username = colon >= 0 ? userinfo.slice(0, colon) : userinfo;
  const password = colon >= 0 ? userinfo.slice(colon + 1) : "";
  let host: string;
  let portText = "";
  if (hostinfo.includes("[") || hostinfo.includes("]")) {
    const b = /^\[([0-9A-Fa-f:.]+)\](?::([^:]*))?$/.exec(hostinfo);
    if (!b || !b[1].includes(":")) return null;
    host = b[1].toLowerCase();
    portText = b[2] ?? "";
  } else {
    const i = hostinfo.indexOf(":");
    host = (i >= 0 ? hostinfo.slice(0, i) : hostinfo).toLowerCase();
    portText = i >= 0 ? hostinfo.slice(i + 1) : "";
  }
  let port: number | null = null;
  if (portText !== "") {
    if (!/^[0-9]+$/.test(portText)) return null;
    port = parseInt(portText, 10);
    if (port > 65535) return null;
  }
  return { scheme, host, port, path, hasUserinfo: Boolean(username || password) };
}

function base(baseUrl: unknown): string | null {
  const text = String(baseUrl ?? "").trim();
  if (!text || text.includes("?") || text.includes("#")) return null;
  const p = split(text);
  if (!p || !(p.scheme in DEFAULT_PORTS) || !p.host || p.hasUserinfo) return null;
  const host = p.host.includes(":") ? `[${p.host}]` : p.host;
  const netloc = p.port === null || p.port === DEFAULT_PORTS[p.scheme] ? host : `${host}:${p.port}`;
  const path = p.path.endsWith("/") ? p.path : p.path + "/";
  return `${p.scheme}://${netloc}${path}`;
}

/** The URL the router will actually request, or null if the type/URL is not acceptable. */
export function resolveEndpoint(apiType: unknown, baseUrl: unknown, kind: EndpointKind = "chat"): string | null {
  const t = normalizeType(apiType);
  const b = base(baseUrl);
  if (t === null || b === null) return null;
  if (kind === "chat") return b + CHAT_SUFFIX[t];
  if (kind === "models") return b + MODELS_SUFFIX[t];
  throw new RangeError(`kind must be 'chat' or 'models', got ${String(kind)}`);
}

export function originOf(baseUrl: unknown): [string, string, number] | null {
  const p = split(String(baseUrl ?? "").trim());
  if (!p || !(p.scheme in DEFAULT_PORTS)) return null;
  const host = p.host.replace(/\.+$/, "");
  if (!host) return null;
  return [p.scheme, host, p.port ?? DEFAULT_PORTS[p.scheme]];
}

/** True when protocol, host or port changed (the stored key must not travel to a new host); path-only changes → false. Unparseable → true. */
export function requiresKeyReentry(oldUrl: unknown, newUrl: unknown): boolean {
  const a = originOf(oldUrl);
  const b = originOf(newUrl);
  return !(a !== null && b !== null && a[0] === b[0] && a[1] === b[1] && a[2] === b[2]);
}
