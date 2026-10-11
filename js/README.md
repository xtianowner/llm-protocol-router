# llm-protocol-router (Node / TypeScript)

TypeScript port of [llm-protocol-router](../README.md): your code names a **role** (`reasoning`, `fast`), the models live in `models.yaml`, and the same file works for the Python package and this one. ESM, Node >= 20, built-in `fetch`, one dependency (`yaml`).

> Status: version 0.4.0, **not published to npm**. The name `llm-protocol-router` was free on the npm registry when checked on 2026-10-11 (404). Until published, build and install the tarball:
>
> ```bash
> cd js && npm install && npm run build && npm pack      # → llm-protocol-router-0.4.0.tgz
> npm install /path/to/llm-protocol-router-0.4.0.tgz     # in your project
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
try { await probe(p, "model-a"); } catch (e) { if (e instanceof ConnectionCheckError) console.log(e.code, e.message); }
requiresKeyReentry("https://a.example.com/v1", "https://b.example.com/v1");   // true
```

No automatic `/v1`: OpenAI types need `/v1` in `base_url`; the `anthropic` type appends `v1/` itself. Error codes: `conformance/probe-errors.json`. Settings-page standard: [`../docs/settings-page-spec.md`](../docs/settings-page-spec.md).

## Differences from the Python package

Implemented: `models.yaml` / `.env` loading (`${VAR}`, per-role lazy validation, legacy `protocol`+`api` and new `type`), the three adapters, chat, streaming, tool calls, JSON output, `resolveEndpoint`, `probe`, `listModels`, `requiresKeyReentry`.

**Not ported** (by design or not yet):

- the `llm-protocol-router init` scaffold CLI (copy `src/llm_protocol_router/templates/` by hand);
- the SDK escape hatch `client.adapter.client` — this port calls the REST APIs with `fetch` directly and has no vendor SDK dependency, so prompt caching, extended thinking, batch, citations and vision input need your own request or a vendor SDK;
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
