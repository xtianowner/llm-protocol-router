/** Error hierarchy (mirrors the Python package). */
export class AIClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
export class ConfigError extends AIClientError {}
/** Environment gap (unset key / unset ${VAR}); recorded per provider at load time, thrown when a role using it is used. */
export class MissingEnvVarError extends ConfigError {}
export class UnsupportedProtocolError extends AIClientError {}
export class ProviderError extends AIClientError {
  statusCode: number | null;
  constructor(message: string, statusCode: number | null = null) {
    super(message);
    this.statusCode = statusCode;
  }
}
