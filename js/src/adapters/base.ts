import type { RoleSpec } from "../config.js";
import { providerEndpoint } from "../config.js";
import { ConfigError } from "../errors.js";
import type { CallOptions, ChatResponse, Message, StreamChunk } from "../types.js";
import type { FetchLike } from "../http.js";

export interface Adapter {
  chat(messages: Message[], opts?: CallOptions): Promise<ChatResponse>;
  stream(messages: Message[], opts?: CallOptions): AsyncGenerator<StreamChunk>;
}

export interface AdapterDeps {
  /** injectable fetch (tests, proxies) */
  fetchImpl?: FetchLike;
}

export function endpointFor(role: RoleSpec): string {
  const url = providerEndpoint(role.provider, "chat");
  if (!url) throw new ConfigError(`provider ${JSON.stringify(role.provider.id)} has an invalid base_url: ${JSON.stringify(role.provider.baseUrl)}`);
  return url;
}

export const emptyChunk = (): StreamChunk => ({ deltaText: "", deltaToolCall: null, finishReason: null, usage: {} });
