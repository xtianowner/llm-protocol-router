# Provider & protocol quirks

Per-protocol gotchas the unified surface papers over. Tag every new entry with the protocol it applies to and a date.

## Anthropic (`/v1/messages`)

- **`max_tokens` is required.** Anthropic rejects requests without it; the adapter supplies a default, but pass an explicit `max_tokens` for any non-trivial generation or you risk truncation (`finish_reason="length"`).
- **No JSON mode.** There is no `response_format` equivalent. Constrain output via the prompt (and optionally a tool whose schema is the shape you want), or route the role to an OpenAI-protocol provider for that call.
- **System prompt is a top-level field, not a message.** The adapter lifts your `role="system"` message into the request's `system` field automatically; don't hand-build it.
- **Tool wire shape**: tools are `{"name", "description", "input_schema"}`; a tool call arrives as a `tool_use` content block (`id`, `name`, `input`); you return results as a `tool_result` content block (`tool_use_id`, `content`) inside a `user` message. The adapter maps this to/from the unified `Tool` / `ToolCall` / `Message(role="tool", tool_call_id=...)` shapes.

## OpenAI-compatible (`/v1/chat/completions`)

- **JSON mode exists** via `response_format={"type": "json_object"}` (or `json_schema` on providers that support it). Not all OpenAI-*compatible* gateways implement it — degrade gracefully.
- **Tool wire shape**: tools are `{"type":"function","function":{...}}`; a tool call arrives in `message.tool_calls[]` with `function.arguments` as a **JSON string** (the adapter parses it into a dict on `ToolCall.arguments`); results go back as a `role="tool"` message with `tool_call_id`.
- **base_url quirks**: OpenAI-compatible endpoints almost always end in `/v1`. Local servers (vLLM / Ollama / LM Studio) accept any/empty API key — set a placeholder so config validation passes.

## finish_reason normalization (unified vocabulary)

Unified values: `stop | tool_use | length | content_filter | other`.

- OpenAI → unified: `stop→stop`, `length→length`, `tool_calls→tool_use`, `content_filter→content_filter`, `function_call→tool_use`; anything else → `other`.
- Anthropic → unified: `end_turn→stop`, `max_tokens→length`, `stop_sequence→stop`, `tool_use→tool_use`, `refusal→content_filter`, `pause_turn→other`; anything else → `other`.

Branch on the unified value, never on the raw provider string.

## Streaming

- `client.stream()` yields `StreamChunk(delta_text, delta_tool_call, finish_reason, usage, raw)`.
- Text arrives incrementally on `delta_text`.
- **Tool calls stream too**: partial tool-call deltas arrive on `delta_tool_call` (accumulate them; the unified `ToolCall.arguments` is filled once the call is complete).
- **`finish_reason` and `usage` (input/output tokens) arrive on the final chunk**, not on every chunk. Read them when `chunk.finish_reason` is non-`None`.

---

## New lessons (append below)

<!-- 2026-06: add dated, protocol-tagged entries as you learn them in real integrations. -->
