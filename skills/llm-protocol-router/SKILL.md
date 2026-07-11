---
name: llm-protocol-router
description: "Integrate AI models / LLMs into a Python project via the llm-protocol-router library. One unified interface over two wire protocols (OpenAI /v1/chat/completions and Anthropic /v1/messages), so code references role names instead of hardcoded model IDs and switching provider/model is a one-line YAML change. Use when integrating, adding, or swapping an LLM/AI model (OpenAI, Anthropic/Claude, DeepSeek, Qwen, Kimi, GLM, Bedrock, local), or when wiring chat, streaming, or tool use / function calling into Python."
---

> Note: this is the Claude Code skill. Codex and other agents read the mirrored guide at `AGENTS.md` in the repo root — keep the two in sync.

# llm-protocol-router: One-shot AI model integration for Python projects

Drop unified LLM access into a Python project in 5 steps. Uses the `llm-protocol-router` PyPI package — a thin, protocol-based router with two adapters:

- `OpenAICompatAdapter` → any endpoint speaking `/v1/chat/completions`
- `AnthropicCompatAdapter` → any endpoint speaking `/v1/messages`

Code references roles (`reasoning` / `fast`), not model IDs. Switching models = one YAML line.

## When to invoke this skill

- User wants to integrate / add / wire up an AI model in a Python project
- User is calling OpenAI / Anthropic / Claude / DeepSeek / Qwen / Kimi / GLM and similar
- User wants to swap model / provider / protocol
- User asks "how do I call an LLM" / "set up a chat client" / "use tool use"
- User is bootstrapping a new project that needs AI capability
- User wants multi-model routing (different roles to different models)

**Skip when**: pure frontend (no Python backend); one-off prompt debugging (curl is enough); user explicitly opted out of a unified wrapper.

**Providers covered** (no per-provider SDK in your code — just a protocol + base_url):

- OpenAI-compatible (`/v1/chat/completions`): OpenAI / Azure OpenAI / DeepSeek / Qwen / Moonshot (Kimi) / Zhipu (GLM) / OpenRouter / vLLM / Ollama / LM Studio / custom gateways.
- Anthropic Messages-compatible (`/v1/messages`): Anthropic / AWS Bedrock / GCP Vertex / OpenRouter / Moonshot Anthropic mode / Zhipu Anthropic mode.

**Actions this skill handles**: integrate an AI model, set up an LLM client, add ChatGPT / Claude API support, write a chat client, build an AI feature, swap model, switch provider, switch protocol, route different roles to different models.

**Trigger phrases**: integrate LLM, use AI, add Anthropic / OpenAI / Claude API, chat completion, tool use, function calling, streaming output, JSON mode, multi-model, model routing, `/v1/messages`, `/v1/chat/completions`.

## Integration flow (run in user's project)

### Step 1 — Install

```bash
pip install llm-protocol-router
# Not yet on PyPI? Install straight from GitHub (pre-publish):
# pip install git+https://github.com/xtianowner/llm-protocol-router.git
```

### Step 2 — Scaffold config templates into the project root

The package ships a CLI that copies the bundled `models.yaml` + `.env` into the current directory and appends `.env` to `.gitignore` if missing:

```bash
llm-protocol-router init
```

Fallback (no install / offline-from-repo) — grab the in-package templates directly:

```bash
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/models.yaml
curl -o .env https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/.env.example
grep -q "^\.env$" .gitignore 2>/dev/null || echo ".env" >> .gitignore
```

### Step 3 — Ask the user which providers to wire up

The default `models.yaml` points the `reasoning` role at `anthropic_official` (needs only `ANTHROPIC_API_KEY`), so a fresh project runs with one key. Ask:

- "Which models for this project? Default `reasoning=claude-opus-4-8` (Anthropic) — change?"
- "Need a cheaper/faster role too? The `fast` role maps to `deepseek-chat` (needs both `DEEPSEEK_API_KEY` and a `base_url`)."
- "Any other providers needed?" (template has commented-out blocks for OpenAI, Bedrock, Qwen, Moonshot, Zhipu, local vLLM)

Edit `models.yaml` accordingly — uncomment provider blocks they want, point roles at them.

### Step 4 — User fills `.env`

Tell the user to fill **only** the keys for providers they actually enabled, then delete the rest. **Do not fill keys for them.**

### Step 5 — Drop an example and run it

```bash
mkdir -p examples
curl -o examples/hello_ai.py https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/examples/hello_ai.py
python examples/hello_ai.py reasoning
```

Seeing a non-empty response + streaming output means integration is wired up. On failure, see Troubleshooting.

## Cheat sheet

### Basic chat

```python
from llm_protocol_router import ChatClient, Message

client = ChatClient(role="reasoning")
resp = client.chat([
    Message(role="system", content="You are concise."),
    Message(role="user",   content="Explain the adapter pattern in one line."),
])
print(resp.content, resp.usage, resp.finish_reason)
```

Dict style is also accepted: `client.chat([{"role":"user","content":"hi"}])`.

### Streaming

```python
for chunk in client.stream([{"role": "user", "content": "..."}]):
    if chunk.delta_text:
        print(chunk.delta_text, end="", flush=True)
    if chunk.delta_tool_call:        # tool-call deltas are emitted too
        ...
    if chunk.finish_reason:          # final chunk carries finish_reason + usage
        print(chunk.finish_reason, chunk.usage)
```

### Tool use (works on both protocols)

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
    for tc in resp.tool_calls:
        result = run_my_tool(tc.name, tc.arguments)
        messages.append(Message(role="assistant", tool_calls=[tc]))
        messages.append(Message(role="tool", tool_call_id=tc.id, content=str(result)))
    resp = client.chat(messages, tools=[weather])
```

### Switching model — zero code change

Edit `models.yaml`:

```yaml
roles:
  reasoning:
    provider: openai_official      # was anthropic_official
    model: gpt-5-codex             # was claude-opus-4-8
```

## Troubleshooting

Error messages are bilingual `中文 / English`; match on the stable English fragment.

| Symptom (English fragment of the error) | Cause | Fix |
|---|---|---|
| `ConfigError: ... Config file not found: models.yaml` | Step 2 not done | Run `llm-protocol-router init` (or copy `models.yaml` to project root) |
| `ConfigError: ... Environment variable XXX is not set (referenced by config)` | `.env` missing the var or not loaded | Check `.env` has `XXX=...` not commented out |
| `ConfigError: ... Role 'reasoning' is not defined in models.yaml roles` | Role not in YAML | Add `roles.reasoning` block in `models.yaml` |
| `ConfigError: ... has invalid protocol=...` | Wrote something other than `openai` / `anthropic` | Fix the provider's `protocol` field |
| `ProviderError: ... endpoint call failed: ... 401` | Bad API key | Check `.env` key value |
| `ProviderError: ... endpoint call failed: ... 404` | Wrong `base_url` | OpenAI-compatible endpoints usually end with `/v1` |
| `response_format` has no effect on Anthropic | Protocol doesn't support JSON mode | Constrain via prompt, or route role to an OpenAI-protocol provider |

For the expanded failure→fix catalog see `knowledge/troubleshooting.md`.

## Design boundaries (do not exceed)

- **Out of unified surface**: prompt caching, extended thinking, batch, citations, vision input — these are Anthropic-specific. Use the escape hatch `client.adapter.client` to get the underlying SDK instance and call it directly.
- **Out of library scope**: retry, fallback, multi-provider auto-failover, async API. Build on top.
- **No new dependencies** unless adding a new wire protocol (e.g. Gemini native).

## Knowledge base (consult and grow it)

This skill carries a modular, growing knowledge store under `knowledge/`. It is not a static doc — it is Pillar 3 (accumulating knowledge) made real.

- **Before integrating**, read the relevant file:
  - `knowledge/provider-quirks.md` — per-protocol gotchas (Anthropic `max_tokens` is required and has no JSON mode; `finish_reason` normalization; streaming deltas; OpenAI vs Anthropic tool wire shapes).
  - `knowledge/integration-recipes.md` — copy-ready patterns (role routing, tool-use loop, switching protocol with zero code change, escape hatch for caching / extended thinking).
  - `knowledge/troubleshooting.md` — the full failure→fix catalog (superset of the table above).
- **After you learn something new** while integrating in a real project (a fresh quirk, a recipe, a non-obvious fix), APPEND it to the matching file with a short dated entry. Keep entries terse and protocol-tagged so the store stays useful as it grows.

## Reference

- Library: [llm-protocol-router on PyPI](https://pypi.org/project/llm-protocol-router/) (pre-publish: `pip install git+https://github.com/xtianowner/llm-protocol-router.git`)
- Source + issues: [GitHub repo](https://github.com/xtianowner/llm-protocol-router)
- Design rationale & rejected alternatives: see `LESSONS.md` in repo
