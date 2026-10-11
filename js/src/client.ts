import { makeAdapter, type Adapter } from "./adapters/index.js";
import { loadConfig, type Config, type RoleSpec } from "./config.js";
import { ConfigError } from "./errors.js";
import type { FetchLike } from "./http.js";
import type { CallOptions, ChatResponse, Message, StreamChunk } from "./types.js";

export interface ChatClientOptions {
  config?: Config;
  projectRoot?: string;
  /** injectable fetch (tests, proxies, custom dispatchers) */
  fetch?: FetchLike;
}

/** The only entry point project code needs: role name in, protocol/model decided by models.yaml. */
export class ChatClient {
  readonly config: Config;
  readonly roleSpec: RoleSpec;
  readonly adapter: Adapter;

  constructor(role: string = "fast", opts: ChatClientOptions = {}) {
    this.config = opts.config ?? loadConfig(opts.projectRoot ?? ".");
    this.roleSpec = this.config.role(role);
    if (this.roleSpec.provider.configError) {
      throw new ConfigError(`Role ${JSON.stringify(role)} is unavailable: ${this.roleSpec.provider.configError}`);
    }
    this.adapter = makeAdapter(this.roleSpec, { fetchImpl: opts.fetch });
  }

  get model(): string {
    return this.roleSpec.model;
  }
  get protocol(): string {
    return this.roleSpec.provider.protocol;
  }

  chat(messages: Message[], opts?: CallOptions): Promise<ChatResponse> {
    return this.adapter.chat(messages, opts);
  }

  stream(messages: Message[], opts?: CallOptions): AsyncGenerator<StreamChunk> {
    return this.adapter.stream(messages, opts);
  }
}
