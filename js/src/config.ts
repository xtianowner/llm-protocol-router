/**
 * Config loading: .env + models.yaml (same format as the Python package).
 * - secrets only via env (`api_key_env`); never plaintext in YAML
 * - `${VAR}` placeholders are expanded in non-secret fields
 * - environment gaps (missing key / unset ${VAR}) are recorded per provider and only thrown when a role bound to that provider is used (0.2.0 semantics)
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { ConfigError, MissingEnvVarError } from "./errors.js";
import { normalizeType, resolveEndpoint, TYPE_TO_PROTOCOL, typeOf, type ApiType, type EndpointKind } from "./endpoints.js";

const ENV_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function expandEnv(value: unknown): unknown {
  if (typeof value === "string") {
    const out = value.replace(ENV_VAR_RE, (_m, name: string) => {
      const v = process.env[name];
      if (v === undefined) {
        throw new MissingEnvVarError(`Environment variable ${name} is not set (referenced by config)`);
      }
      return v;
    });
    if (out.includes("${")) throw new ConfigError(`Unresolved or malformed placeholder in config: ${JSON.stringify(value)}`);
    return out;
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

export const DEFAULT_BASE_URL: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
};

export interface ProviderSpec {
  /** key in models.yaml */
  id: string;
  /** display name (yaml `name`; defaults to id) */
  name: string;
  protocol: "openai" | "anthropic";
  api: "chat_completions" | "responses" | "messages";
  /** merged API type */
  type: ApiType;
  baseUrl: string | null;
  apiKey: string;
  extraHeaders: Record<string, string>;
  /** optional model-ID list for UIs */
  models: string[];
  /** environment gap recorded at load time; thrown when a role on this provider is used */
  configError: string | null;
}

export interface RoleSpec {
  name: string;
  provider: ProviderSpec;
  model: string;
  /** default wire params (max_tokens / temperature / ...) */
  params: Record<string, unknown>;
}

export class Config {
  constructor(
    public roles: Record<string, RoleSpec>,
    public providers: Record<string, ProviderSpec>,
  ) {}
  role(name: string): RoleSpec {
    const r = this.roles[name];
    if (!r) throw new ConfigError(`Role ${JSON.stringify(name)} is not defined in models.yaml roles; defined roles: ${JSON.stringify(Object.keys(this.roles))}`);
    return r;
  }
}

/** Final request URL for a provider (falls back to the official base URL when base_url is unset, like the SDKs do). */
export function providerEndpoint(p: ProviderSpec, kind: EndpointKind = "chat"): string | null {
  return resolveEndpoint(p.type, p.baseUrl ?? DEFAULT_BASE_URL[p.protocol], kind);
}

function loadDotenv(path: string): void {
  if (!existsSync(path)) return;
  for (let line of readFileSync(path, "utf8").split(/\r?\n/)) {
    line = line.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    if (k && !(k in process.env)) process.env[k] = v;
  }
}

function resolveType(name: string, spec: Record<string, unknown>): { protocol: "openai" | "anthropic"; api: ProviderSpec["api"] } {
  const protocol = spec.protocol as string | undefined;
  const apiRaw = spec.api as string | undefined;
  const typeRaw = spec.type;
  if (typeRaw !== undefined && typeRaw !== null && String(typeRaw).trim() !== "") {
    const t = normalizeType(typeRaw);
    if (t === null) throw new ConfigError(`provider ${JSON.stringify(name)} has invalid type=${JSON.stringify(typeRaw)}; use 'chat_completions' | 'responses' | 'anthropic'`);
    const [wantProtocol, wantApi] = TYPE_TO_PROTOCOL[t];
    if (protocol && String(protocol) !== wantProtocol) throw new ConfigError(`provider ${JSON.stringify(name)}: type=${t} conflicts with protocol=${protocol}; use type alone`);
    if (apiRaw && String(apiRaw).trim().toLowerCase() !== wantApi) throw new ConfigError(`provider ${JSON.stringify(name)}: type=${t} conflicts with api=${apiRaw}; use type alone`);
    return { protocol: wantProtocol as "openai" | "anthropic", api: wantApi as ProviderSpec["api"] };
  }
  if (!protocol) throw new ConfigError(`provider ${JSON.stringify(name)} is missing the protocol field (or use the new \`type\` field)`);
  if (protocol !== "openai" && protocol !== "anthropic") {
    throw new ConfigError(`provider ${JSON.stringify(name)} has invalid protocol=${JSON.stringify(protocol)}, only 'openai' | 'anthropic' are supported`);
  }
  const api = String(apiRaw || (protocol === "anthropic" ? "messages" : "chat_completions")).trim().toLowerCase();
  if (!["responses", "chat_completions", "messages"].includes(api)) {
    throw new ConfigError(`provider ${JSON.stringify(name)} has invalid api=${JSON.stringify(api)}, only 'responses' | 'chat_completions' | 'messages'`);
  }
  if (protocol === "anthropic" && api !== "messages" && api !== "chat_completions") {
    throw new ConfigError("Anthropic providers can only use the Messages API; set api: messages");
  }
  return { protocol, api: api as ProviderSpec["api"] };
}

export interface LoadOptions {
  modelsFile?: string;
  envFile?: string;
}

export function loadConfig(projectRoot: string = ".", opts: LoadOptions = {}): Config {
  const root = resolve(projectRoot.replace(/^~(?=$|\/)/, process.env.HOME ?? "~"));
  loadDotenv(join(root, opts.envFile ?? ".env"));
  const cfgPath = join(root, opts.modelsFile ?? "models.yaml");
  if (!existsSync(cfgPath)) throw new ConfigError(`Config file not found: ${cfgPath}`);
  const raw = (parseYaml(readFileSync(cfgPath, "utf8")) ?? {}) as Record<string, any>;
  const providersRaw = (raw.providers ?? {}) as Record<string, Record<string, any>>;
  const rolesRaw = (raw.roles ?? {}) as Record<string, Record<string, any>>;
  if (!Object.keys(providersRaw).length) throw new ConfigError(`${cfgPath} is missing the providers section`);
  if (!Object.keys(rolesRaw).length) throw new ConfigError(`${cfgPath} is missing the roles section`);

  const providers: Record<string, ProviderSpec> = {};
  for (const [id, spec] of Object.entries(providersRaw)) {
    const { protocol, api } = resolveType(id, spec);
    const modelsRaw = spec.models ?? [];
    if (!Array.isArray(modelsRaw) || !modelsRaw.every((m) => typeof m === "string")) {
      throw new ConfigError(`provider ${JSON.stringify(id)}: models must be a list of strings`);
    }
    let configError: string | null = null;
    let baseUrl: string | null = spec.base_url ?? null;
    if (baseUrl !== null) {
      try {
        baseUrl = expandEnv(baseUrl) as string;
      } catch (e) {
        if (!(e instanceof MissingEnvVarError)) throw e;
        configError = e.message;
        baseUrl = null;
      }
    }
    const keyEnv = spec.api_key_env;
    if (!keyEnv) {
      throw new ConfigError(`provider ${JSON.stringify(id)} is missing api_key_env (the key must be read from an environment variable, not hard-coded)`);
    }
    let apiKey = process.env[keyEnv] ?? "";
    if (!apiKey) {
      configError ??= `provider ${JSON.stringify(id)} requires environment variable ${keyEnv}, which is not set`;
      apiKey = "";
    }
    let extra: Record<string, unknown> = {};
    try {
      extra = expandEnv(spec.extra_headers ?? {}) as Record<string, unknown>;
    } catch (e) {
      if (!(e instanceof MissingEnvVarError)) throw e;
      configError ??= e.message;
    }
    providers[id] = {
      id,
      name: String(spec.name || id),
      protocol,
      api,
      type: typeOf(protocol, api),
      baseUrl,
      apiKey,
      extraHeaders: Object.fromEntries(Object.entries(extra).map(([k, v]) => [String(k), String(v)])),
      models: [...modelsRaw],
      configError,
    };
  }

  const roles: Record<string, RoleSpec> = {};
  for (const [name, spec] of Object.entries(rolesRaw)) {
    const provName = spec.provider;
    if (!provName) throw new ConfigError(`role ${JSON.stringify(name)} is missing the provider field`);
    const provider = providers[provName];
    if (!provider) throw new ConfigError(`role ${JSON.stringify(name)} references undefined provider=${JSON.stringify(provName)}`);
    if (!spec.model) throw new ConfigError(`role ${JSON.stringify(name)} is missing the model field`);
    const { provider: _p, model, ...params } = spec;
    roles[name] = { name, provider, model: String(model), params };
  }
  return new Config(roles, providers);
}
