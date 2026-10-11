# AGENTS.md — llm-protocol-router

> Codex / agent guide. Claude Code reads `skills/llm-protocol-router/SKILL.md`; this file mirrors it for Codex and other agents. Keep the two in sync (same steps, same model IDs, same quickstart role = `reasoning`).

One unified interface (Python, plus a Node/TypeScript port in `js/`) over provider protocol and API-shape combinations. Code references **role names** (`reasoning`, `fast`), not hardcoded model IDs; switching provider/model/API is a one-line `models.yaml` change.

- `OpenAIResponsesAdapter` → OpenAI-compatible `/v1/responses` (preferred)
- `OpenAICompatAdapter` → OpenAI-compatible `/v1/chat/completions` (legacy/explicit)
- `AnthropicCompatAdapter` → any endpoint speaking `/v1/messages`

## When / why to use

Use when integrating, adding, or swapping an LLM/AI model in a Python or Node/TypeScript project, or wiring chat / streaming / tool use into Python (Node/TypeScript: see the section below).

- Providers (OpenAI protocol): OpenAI, Azure OpenAI, DeepSeek, Qwen, Moonshot (Kimi), Zhipu (GLM), OpenRouter, vLLM, Ollama, LM Studio, custom gateways.
- Providers (Anthropic protocol): Anthropic, AWS Bedrock, GCP Vertex, OpenRouter, Moonshot Anthropic mode, Zhipu Anthropic mode.

**Skip when**: pure frontend (no Python or Node backend); one-off prompt debugging (curl is enough); user opted out of a unified wrapper.

## Install flow

```bash
# 1. Install
pip install llm-protocol-router
#    Pre-publish (not yet on PyPI):
#    pip install git+https://github.com/xtianowner/llm-protocol-router.git

# 2. Scaffold templates into the project root (copies models.yaml + .env,
#    appends .env to .gitignore). Fallback: curl the in-package templates.
llm-protocol-router init
#    curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/models.yaml
#    curl -o .env https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/.env.example

# 3. Fill .env — only the keys for providers you actually enabled. Do NOT fill keys for the user.

# 4. Run
python examples/hello_ai.py reasoning
```

The default `models.yaml` points the `reasoning` role at `anthropic_official` (needs only `ANTHROPIC_API_KEY`), so a fresh project runs with one key. The `fast` role maps to `deepseek-chat` (needs both `DEEPSEEK_API_KEY` and a `base_url`).

## Cheat sheet

### Chat
```python
from llm_protocol_router import ChatClient, Message

client = ChatClient(role="reasoning")
resp = client.chat([
    Message(role="system", content="You are concise."),
    Message(role="user",   content="Explain the adapter pattern in one line."),
])
print(resp.content, resp.usage, resp.finish_reason)
```
Dict style also accepted: `client.chat([{"role":"user","content":"hi"}])`.

### Stream
```python
for chunk in client.stream([{"role": "user", "content": "..."}]):
    if chunk.delta_text:
        print(chunk.delta_text, end="", flush=True)
    if chunk.delta_tool_call:        # tool-call deltas stream too
        ...
    if chunk.finish_reason:          # final chunk carries finish_reason + usage
        print(chunk.finish_reason, chunk.usage)
```

### Tool use (both protocols)
```python
from llm_protocol_router import Tool, Message

weather = Tool(
    name="get_weather",
    description="Look up weather for a city",
    parameters={"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
)
messages = [Message(role="user", content="Weather in Tokyo?")]
resp = client.chat(messages, tools=[weather])
if resp.tool_calls:
    messages.append(Message(role="assistant", tool_calls=resp.tool_calls))
    for tc in resp.tool_calls:
        result = run_my_tool(tc.name, tc.arguments)   # arguments is a dict
        messages.append(Message(role="tool", tool_call_id=tc.id, content=str(result)))
    resp = client.chat(messages, tools=[weather])
```

### Switch model/provider — zero code change
```yaml
# models.yaml
roles:
  reasoning:
    provider: openai_official      # was anthropic_official
    model: gpt-5-codex             # was claude-opus-4-8
```

## Provider config model (0.4.0): type / name / models / default roles

```yaml
providers:
  gateway:
    name: My Gateway                 # optional display name (defaults to the id)
    type: responses                  # chat_completions | responses | anthropic  (one field)
    base_url: https://api.example.com/v1
    api_key_env: GATEWAY_API_KEY     # keys only via env, never plaintext in YAML
    models: [model-a, model-b]       # optional model-ID list (for settings UIs)
roles:                               # default models = roles; reasoning / fast are first-class
  reasoning: { provider: gateway, model: model-a, max_tokens: 4096 }
  fast:      { provider: gateway, model: model-b }
```

- The legacy two-field form (`protocol: openai` + `api: responses`) still loads and resolves to the identical request URL. `type` plus a contradicting `protocol`/`api` is a `ConfigError`.
- **Final request URL** = `resolve_endpoint(type, base_url)` — the single implementation, shared test vectors in `conformance/endpoints.json`. It does **not** auto-append `/v1`: OpenAI types need `/v1` in `base_url`; the `anthropic` type appends `v1/messages` itself (so `base_url` must not end in `/v1`). Query strings, `#` fragments and credentials in the URL are rejected.
- `probe(provider, model)` sends one minimal request and raises `ConnectionCheckError` with a stable `.code` (`invalid_key`, `not_found`, `rate_limited`, `redirect_refused`, ...) and a human-readable message. `list_models(provider)` fetches model IDs (`GET {base}/models`; Anthropic `GET {base}/v1/models`). Neither follows redirects; neither leaks the key into errors.
- `requires_key_reentry(old_url, new_url)` is true when protocol, host or port changed (the stored key must not travel to a new host), false for path-only edits.
- Building a "Model services / Default models" settings page? Follow `docs/settings-page-spec.md`.

```python
from llm_protocol_router import load_config, probe, list_models, resolve_endpoint, requires_key_reentry
cfg = load_config(".")
p = cfg.providers["gateway"]
print(p.endpoint())                       # final request URL
print(list_models(p)); print(probe(p, "model-a").latency_ms)
```

## Node / TypeScript (0.4.0)

The `js/` directory is a TypeScript port (ESM, Node >= 20, one dependency: `yaml`) that reads the **same** `models.yaml` (`${VAR}` interpolation, per-role lazy validation). Not on npm yet: `cd js && npm install && npm run build`, then `npm pack` and install the tarball. Details and the list of what is not ported: `js/README.md`.

```ts
import { ChatClient, probe, listModels, resolveEndpoint, requiresKeyReentry } from "llm-protocol-router";

const client = new ChatClient("reasoning");                    // reads ./models.yaml and ./.env
const r = await client.chat([{ role: "user", content: "hi" }], { tools: [/* Tool[] */], responseFormat: { type: "json_object" } });
console.log(r.content, r.toolCalls, r.finishReason, r.usage);  // usage = { inputTokens, outputTokens }
for await (const ch of client.stream([{ role: "user", content: "hi" }])) process.stdout.write(ch.deltaText);
```

Tool-calling loop is the same shape as Python: append `{ role: "assistant", toolCalls }` then `{ role: "tool", toolCallId, content }` and call `chat` again.

## Design boundaries (do not exceed)

- **Out of the unified surface**: prompt caching, extended thinking, batch, citations, vision. Use the escape hatch `client.adapter.client` (raw SDK) and call it directly.
- **Out of library scope**: retry, fallback, multi-provider auto-failover, Python async API. Build on top.
- **No new dependencies** unless adding a new wire protocol (e.g. Gemini native).
- **finish_reason** is normalized to `stop | tool_use | length | content_filter | other` — branch on the unified value, never the raw provider string.

## Troubleshooting

Error messages are bilingual `中文 / English`; match on the English fragment.

| English fragment | Cause | Fix |
|---|---|---|
| `Config file not found: models.yaml` | Step 2 not done | `llm-protocol-router init` (or copy `models.yaml` to project root) |
| `Environment variable XXX is not set (referenced by config)` | `.env` missing/uncloaded | Ensure `.env` has `XXX=...` uncommented |
| `Role 'reasoning' is not defined in models.yaml roles` | Role not in YAML | Add the `roles.<name>` block |
| `ConfigError: ... has invalid protocol=...` / `invalid type=...` | Not `openai`/`anthropic`; or type not one of `chat_completions`/`responses`/`anthropic` | Fix the provider's `type` (or legacy `protocol`) field |
| `endpoint call failed: ... 401` | Bad API key | Check the `.env` key value |
| `endpoint call failed: ... 404` | Wrong `base_url`/model | OpenAI types need `/v1` in `base_url` (never auto-added); the `anthropic` type must NOT end in `/v1`. Check `provider.endpoint()` |
| `type=... conflicts with protocol=...` | `type` plus a contradicting legacy field | Keep `type` alone |
| `response_format` has no effect (Anthropic) | No JSON mode on that protocol | Constrain via prompt, or route role to an OpenAI-protocol provider |

Full catalog + per-provider quirks + recipes live in `skills/llm-protocol-router/knowledge/*.md`.

## Reference

- PyPI: https://pypi.org/project/llm-protocol-router/ (pre-publish: `pip install git+https://github.com/xtianowner/llm-protocol-router.git`)
- Node/TypeScript port: `js/README.md`; settings-page standard: `docs/settings-page-spec.md`; shared vectors: `conformance/`
- Source + issues: https://github.com/xtianowner/llm-protocol-router
