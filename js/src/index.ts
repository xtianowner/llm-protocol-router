export { ChatClient, type ChatClientOptions } from "./client.js";
export { Config, loadConfig, providerEndpoint, DEFAULT_BASE_URL, type ProviderSpec, type RoleSpec, type LoadOptions } from "./config.js";
export { API_TYPES, normalizeType, typeOf, resolveEndpoint, originOf, requiresKeyReentry, type ApiType, type EndpointKind } from "./endpoints.js";
export { probe, listModels, ConnectionCheckError, MAX_LISTED_MODELS, type ProbeResult, type CheckOptions } from "./check.js";
export { AIClientError, ConfigError, MissingEnvVarError, ProviderError, UnsupportedProtocolError } from "./errors.js";
export { makeAdapter, OpenAIChatAdapter, OpenAIResponsesAdapter, AnthropicAdapter, type Adapter } from "./adapters/index.js";
export type { Message, Tool, ToolCall, ChatResponse, StreamChunk, CallOptions, FinishReason, Usage, Role } from "./types.js";
export const VERSION = "0.4.0";
