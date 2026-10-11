import type { RoleSpec } from "../config.js";
import { UnsupportedProtocolError } from "../errors.js";
import { AnthropicAdapter } from "./anthropic.js";
import type { Adapter, AdapterDeps } from "./base.js";
import { OpenAIChatAdapter } from "./openai-chat.js";
import { OpenAIResponsesAdapter } from "./openai-responses.js";

export type { Adapter, AdapterDeps };
export { AnthropicAdapter, OpenAIChatAdapter, OpenAIResponsesAdapter };

export function makeAdapter(role: RoleSpec, deps: AdapterDeps = {}): Adapter {
  const p = role.provider;
  if (p.protocol === "openai") return p.api === "responses" ? new OpenAIResponsesAdapter(role, deps) : new OpenAIChatAdapter(role, deps);
  if (p.protocol === "anthropic") return new AnthropicAdapter(role, deps);
  throw new UnsupportedProtocolError(`Unknown or unsupported protocol ${JSON.stringify(p.protocol)}`);
}
