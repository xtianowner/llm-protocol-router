<!-- purpose: Node/TypeScript usage for llm-protocol-router. The root ChatClient contract stays as it is; the Messages bridge is a separate subpath export. -->
<!-- created: unknown -->
<!-- updated: 2026-11-03 20:17:21 Asia/Shanghai -->

# llm-protocol-router (Node / TypeScript)

TypeScript port of [llm-protocol-router](../README.md): your code names a **role** (`reasoning`, `fast`), the models live in `models.yaml`, and the same file works for the Python package and this one. ESM, Node >= 20, built-in `fetch`, one dependency (`yaml`).

> Status: version **0.4.1-bridge.1**, a local prerelease, **not published to npm**. The name `llm-protocol-router` was free on the npm registry when checked on 2026-10-11 (404). Until published, build and install the tarball:
>
> ```bash
> cd js && npm install && npm run build && npm pack      # → llm-protocol-router-0.4.1-bridge.1.tgz
> npm install /path/to/llm-protocol-router-0.4.1-bridge.1.tgz     # in your project
> ```

## Use

`models.yaml` (same format as Python; keys only via env, `${VAR}` allowed in non-secret fields):

```yaml
providers:
  gateway:
    name: My Gateway                 # optional display name
    type: responses                  # chat_completions | responses | anthropic
    base_url: https://api.example.com/v1
    api_key_env: GATEWAY_API_KEY
    models: [model-a, model-b]       # optional
roles:
  reasoning: { provider: gateway, model: model-a, max_tokens: 4096 }
  fast:      { provider: gateway, model: model-b }
```

```ts
import { ChatClient } from "llm-protocol-router";

const client = new ChatClient("reasoning");           // reads ./models.yaml and ./.env (existing env wins)
const r = await client.chat([{ role: "user", content: "hi" }]);
console.log(r.content, r.finishReason, r.usage);      // usage = { inputTokens, outputTokens }

for await (const ch of client.stream([{ role: "user", content: "hi" }])) {
  if (ch.deltaText) process.stdout.write(ch.deltaText);
  if (ch.deltaToolCall) console.log(ch.deltaToolCall);
  if (ch.finishReason) console.log(ch.finishReason, ch.usage);   // final chunk
}
```

Tools and JSON output:

```ts
const weather = { name: "get_weather", description: "Weather for a city",
  parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] } };
const messages = [{ role: "user", content: "Weather in Tokyo?" }];
let r = await client.chat(messages, { tools: [weather] });
if (r.toolCalls.length) {
  messages.push({ role: "assistant", toolCalls: r.toolCalls });
  for (const tc of r.toolCalls) messages.push({ role: "tool", toolCallId: tc.id, content: JSON.stringify(await run(tc)) });
  r = await client.chat(messages, { tools: [weather] });
}
await client.chat(messages, { responseFormat: { type: "json_object" } });   // OpenAI Chat / Responses; ignored on Anthropic
```

Per-call options: `params` (wire-level, merged over the role defaults, e.g. `{ max_tokens: 100 }`), `signal`, `timeoutMs` (default 120000).

### Final URL, probe, model list

```ts
import { loadConfig, providerEndpoint, resolveEndpoint, probe, listModels, requiresKeyReentry, ConnectionCheckError } from "llm-protocol-router";

const p = loadConfig(".").providers.gateway;
providerEndpoint(p);                                   // exact request URL
resolveEndpoint("anthropic", "https://api.example.com");           // https://api.example.com/v1/messages
await listModels(p);                                   // GET {base}/models (Anthropic: /v1/models?limit=1000), sorted, <= 500
try { await probe(p, "model-a", {
  signal: AbortSignal.timeout(5000),
  retryChat400: true,       // default true; only Chat Completions 400 fallback
  classifyErrors: true,     // bounded machine codes only; message stays redacted
  strictShape: true,       // reject an empty/incomplete protocol response
  // disableThinking: true, // Opt in only if this Chat upstream supports thinking.disabled
}); } catch (e) { if (e instanceof ConnectionCheckError) console.log(e.code, e.message); }
requiresKeyReentry("https://a.example.com/v1", "https://b.example.com/v1");   // true
```

No automatic `/v1`: OpenAI types need `/v1` in `base_url`; the `anthropic` type appends `v1/` itself. `CheckOptions` is shared by `probe` and `listModels`: `signal` covers request and response-body reads, `retryChat400` defaults to `true` and only controls the legacy Chat Completions fallback, `classifyErrors` defaults to `false` and only accepts bounded explicit `model_unavailable` / `forbidden` / `protocol_mismatch` codes, and `strictShape` defaults to `false` for compatibility but rejects empty/incomplete selected-protocol shapes when enabled. `disableThinking?: boolean` defaults to `false`. Omitting it or passing `false` keeps the original probe body. `true` applies only to a Chat Completions probe: the first POST and the `max_completion_tokens` retry both send `thinking: { type: "disabled" }`. Other protocols and GET ignore it. This is not an arbitrary body patch, not a new vendor setting, and not a general OpenAI field. Callers opt in only when that upstream accepts the field. `ChatClient` and the Messages bridge do not take this option and stay unchanged. Unknown 400/404 errors retain their status-derived code; upstream messages are never exposed. Error codes: `conformance/probe-errors.json`. Settings-page standard: [`../docs/settings-page-spec.md`](../docs/settings-page-spec.md).

## Upstream reasoning declarations

`parseReasoningCapabilities(payload)` normalizes the model metadata already returned by the
selected upstream. It performs no network request, generation probe, model-name inference,
registry lookup or protocol conversion. It accepts model rows or `{data: []}` / `{models: []}`
and reads Codex manifest fields, OpenRouter `reasoning` metadata, and models.dev
`reasoning_options`. Callers retain the upstream URL, protocol, credential scope and freshness;
metadata from a public registry must not be presented as a test of another endpoint.

```ts
import { parseReasoningCapabilities } from "llm-protocol-router";
const capabilities = parseReasoningCapabilities(upstreamModelListPayload);
const selected = capabilities[exactModelId];
// Only effortSelection === "declared" provides an explicit bounded effortLevels array.
```

Each model has `reasoning`, `effortLevels`, `defaultEffort`, `defaultEnabled`, `canDisable`,
`effortSelection`, `budget` and `source`. Missing or malformed declarations stay `null` /
`unknown`, with no low/medium/high fallback. `declared` preserves even an explicit empty array;
OpenRouter's explicit `supported_efforts: null` is `unrestricted`, and an omitted effort list
inside its reasoning object is `unavailable`. Neither becomes an invented array. A models.dev
`toggle` or token budget does not become discrete effort support. Its null/default effort
options mean omission/default, not permission to disable thinking. Only explicit `none`,
`mandatory`, or `toggle` evidence determines `canDisable`.

Sources are `codex-manifest`, `openrouter`, `models-dev`, or `unknown`; they name the input
schema, not an authenticated provider identity. These are upstream declarations, never a
claim that different effort values produce measurably different inference. Client writers
intersect declared capabilities with their own supported controls and preserve user choices
when capability is unknown. Conflicting duplicate model IDs become unknown.

The generated `dist/reasoning.js` is dependency-free and can be vendored byte-for-byte for
script distributions; its source remains `src/reasoning.ts`. Shared fixtures are in
`test/reasoning-fixtures.json`, and `test/reasoning-capabilities.test.mjs` verifies the contract.

## Messages bridge

Raw Anthropic Messages in, OpenAI Chat Completions or Responses out. This is a separate subpath. It is not on the package root, and it does not change `ChatClient`.

```ts
import { createMessagesBridge } from "llm-protocol-router/bridge";
```

```ts
import type { ProviderSpec } from "llm-protocol-router";

declare function createMessagesBridge(options: {
  provider: ProviderSpec;
  models: Record<string, { effort?: string }>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;          // default 120000
  history?: {                  // omit: strict; session history stays off
    mode: "session";
    maxEntries?: number;       // default 256 live records
    maxBytes?: number;         // default 32 MiB shared serialized bytes
    ttlMs?: number;            // default 8h, fixed; reuse does not renew
    onMissing?: "refuse" | "visible"; // default "refuse"; "visible" rebuilds an unrecorded zero-carrier turn from its visible blocks
  };
}): {
  messages(body: unknown, options?: { signal?: AbortSignal }): Promise<Response>;
  dispose(): Promise<void>;
};
```

`provider.type` must be `chat_completions` or `responses`. `anthropic` is rejected. `models` is the request-model allowlist; the only optional field on each entry is `effort`. The bridge does not listen on HTTP, does not read a keychain, and adds no dependency (`yaml` remains the only one). `loadConfig` fills `provider.apiKey` from the env var named in `models.yaml`. The caller owns local auth, any local service in front, and a proxy-aware `fetchImpl` when the process fetch is not enough. `dispose()` aborts in-flight calls.

`messages()` returns a `Response`. `stream` omitted or false is JSON (`application/json`). `stream: true` is SSE (`text/event-stream`). An upstream HTTP failure is still a `Response` (JSON error, `x-should-retry: false`). An SSE failure is an in-band `event: error`. The caller checks status and events. There is no automatic retry and no protocol fallback.

```ts
import { loadConfig } from "llm-protocol-router";
import { createMessagesBridge } from "llm-protocol-router/bridge";

const role = loadConfig(".").role("reasoning");   // type must be chat_completions or responses
const bridge = createMessagesBridge({
  provider: role.provider,
  models: { [role.model]: { effort: "medium" } }, // allowlist; effort is optional
});
const res = await bridge.messages({
  model: role.model,
  max_tokens: 1024,
  system: "Answer in one sentence.",
  messages: [{ role: "user", content: "hi" }],
});
if (!res.ok) console.error(res.status, await res.json());
else console.log(await res.json());
await bridge.dispose();
```

Supported on this bridge only:

- Messages requests translated to that provider's `chat_completions` or `responses` payload.
- Text `system` (top-level `system` or `role: "system"`), as a string or text blocks.
- Ordinary function tools (`type` omitted or `custom`, sent upstream as `function`), including several tool calls in one turn. The caller runs the tools and sends the next request. Each `tool_use` id needs one text `tool_result` before the next assistant turn.
- JSON and SSE.
- Request `model` must be a key in `models`. Effort comes from that allowlist entry or from `output_config.effort`: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`. An explicit request effort overrides the model default. `auto`, or no value at either level, sends no effort. Responses gets `reasoning.effort`; Chat Completions gets `reasoning_effort`.
- User image blocks: `http:` / `https:` URL (no username or password in the URL) or base64 `image/png`, `image/jpeg`, `image/gif`, `image/webp`.
- Responses sends `store: false` and `include: ["reasoning.encrypted_content"]`. On the same endpoint and model, replay sends the original output items back in their original order, including reasoning items.
- Chat Completions keeps `reasoning_content` on the raw assistant message inside the carrier and sends that message back on the same endpoint and model.

Each assistant message this bridge returns has one hidden `redacted_thinking` block. Its `data` starts with `lpr-replay.v1.` and holds this bridge's replay carrier for a later turn. Treat the carrier as untrusted input and return only the one emitted by the bridge. It is not an Anthropic signature, not a provider signature, and not an authenticated token. Pass that block back unchanged with the visible blocks. A visible reasoning summary cannot stand in for `encrypted_content`.

`history` is optional. This package does not turn it on unless the caller passes `history: { mode: "session" }`. Python and the root `ChatClient` do not gain this argument. With `history` omitted, the bridge stays strict. The same model replays the original raw output. A carrier that contains reasoning and is sent to another model, another `provider.type`, or another endpoint fails with `reasoning_binding_mismatch`. Assistant history with no carrier is rejected unless the caller opts into `onMissing: "visible"`. A duplicate carrier is rejected.

`onMissing` defaults to `"refuse"`. With `"visible"`, a zero-carrier assistant message whose record cannot be returned — never recorded, lost after restart, expired, evicted, ambiguous, or disabled — is rebuilt from its visible blocks instead of being refused: the same plain projection used for cross-model replay, with no envelope, no reasoning, and no completion reuse. A repeated, corrupt, or unknown carrier is still refused.

`mode: "session"` keeps state only in that bridge instance's memory. A turn is registered only when a complete successful JSON body is produced, or when an SSE `message_stop` is queued. Registration is not a client network ACK. A cancelled, truncated, or failed turn is not registered. `dispose()` clears this memory and blocks a late write; it still aborts in-flight calls. The option adds no persisted history and no settings page.

Defaults inside an enabled session history: 256 live records, 32 MiB of shared serialized bytes, and a fixed 8-hour TTL. Reuse does not renew the TTL. Live-record eviction is LRU. Tombstones have a separate cap of 256 and count against the same byte budget. An ambiguous, expired, or evicted entry cannot be revived. When the budget is exhausted, recovery of a missing carrier is refused unless `onMissing` is `"visible"`. Every legal same-model carrier still uses strict replay.

`metadata.user_id` contributes only a hash, and that hash is scope, not authentication. The key also includes the same endpoint and type, the ordered system prompt and history prefix, and the exact visible content. Recovery strips only the hidden carrier and the allowed wire cache hints. It keeps multi-block boundaries, order, roles, tool-argument ids, and tool results. One matching span of text is not a global guess. A missing scope, a changed history, an ambiguity, an expiry, an eviction, a loss after process restart, or a prefix change after compact is an explicit refusal. Recovery runs only for an assistant message with zero carriers. A repeated, corrupt, or unknown carrier remains a strict refusal.

On this session-history path, a cross-model continuation requires a completed record from this same bridge. The model must be in the allowlist, and the endpoint and type must be the same. A full set of tool results does not by itself close a turn. `max_tokens` and an unknown stop do not close a turn. A normal same-model tool continuation is not blocked by an earlier completed turn that used a different model. Chat history that this bridge has already validated keeps the full raw assistant message, including `reasoning_content` and the original tool-argument strings. The bridge does not invent a source and does not relabel the carrier. A Responses request to a different model projects only the visible text plus tool calls and tool results. It does not send another model's encrypted reasoning, and it does not send an old response item id. Switching back to the original model replays that model's own raw output exactly. The original carrier is left unchanged.

Memory on this bridge cannot fill history that this instance never recorded. Process restart drops it. A same-model replay that still has its carrier is the strict carrier path above; a missing carrier after restart is not recovered from this memory, though `onMissing: "visible"` can rebuild it from the visible blocks the caller sends. A string and a single text block are equivalent for history keys, including supported system, user, and tool-result text; multiple blocks are not flattened. A recorded `refusal` or `end_turn` closes the turn. `tool_use` and `max_tokens` do not.

`ChatClient` stays string-content only. It does not gain thinking or vision. Those limits stay on the root client. Nothing here is general Claude compatibility.

Explicitly unsupported:

- Explicit token thinking budgets (`thinking.budget_tokens`, or `thinking.type: "enabled"`). `adaptive` and `disabled` are the accepted thinking modes; `disabled` forces effort `none`.
- Effort `max` (and any effort outside the list above).
- Document blocks.
- Dedicated tools (computer use, web search, and any tool `type` other than a normal function).
- Non-text tool results. `tool_result.content` is a string or text blocks.
- Non-empty `stop_sequences` on Responses. Chat Completions still forwards a non-empty list as `stop`.

The bridge does not invent a precise token count and does not implement the rest of Claude's proprietary surface. An empty `usage` object means unknown, not zero. `probe` or `listModels` succeeding does not prove this tool, image, or reasoning subset works against that upstream.

Recorded independent `npm test` on 2026-10-13, Node 24.12, macOS: `tests 150 / pass 150 / fail 0 / skipped 0`. Recheck from this directory with `npm test`. These tests use synthetic upstreams and cover the strict default, bounded session recovery, protocol-specific replay, completion/cancellation, text-representation equivalence, and completed refusals. They do not establish commercial-provider compatibility, real-client behavior, or cross-platform compatibility; those are separate caller-side gates.

## Differences from the Python package

Implemented: `models.yaml` / `.env` loading (`${VAR}`, per-role lazy validation, legacy `protocol`+`api` and new `type`), the three adapters, chat, streaming, tool calls, JSON output, `resolveEndpoint`, `probe`, `listModels`, `requiresKeyReentry`. The root `ChatClient` contract is unchanged. Optional session history exists only on the Node [Messages bridge](#messages-bridge); the Python package does not gain it. Messages-shaped calls are only that bridge.

**Not ported** (by design or not yet):

- the `llm-protocol-router init` scaffold CLI (copy `src/llm_protocol_router/templates/` by hand);
- the SDK escape hatch `client.adapter.client` — this port calls the REST APIs with `fetch` directly and has no vendor SDK dependency, so prompt caching, batch and citations need your own request or a vendor SDK. `ChatClient` stays string-content only and does not claim extended thinking or vision. The Messages bridge is a separate, narrow export, not general thinking or vision support;
- the Python `Message`/`ToolCall` dict-or-dataclass coercion: use plain objects with camelCase fields (`toolCalls`, `toolCallId`), usage fields are `inputTokens` / `outputTokens`;
- SDK-level behaviours that the Python package inherits from the official SDKs: automatic retries, redirect following (this port **never** follows redirects), `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` environment fallbacks (an unset `base_url` falls back to the official API address);
- raw response objects are the parsed JSON body (`raw`), not SDK model classes;
- Responses-API streaming also emits tool calls and usage (a superset of the Python adapter, which only emits text and a finish marker).

Out of scope for both ports: retry, fallback, multi-provider failover.

## Develop

```bash
npm install
npm test        # tsc build + node --test (fake provider servers; shared vectors from ../conformance)
```
