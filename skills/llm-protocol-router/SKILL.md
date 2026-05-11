---
name: llm-protocol-router
description: "Integrate AI models / LLMs into a Python project via the llm-protocol-router library. Unified interface, dual-protocol adapter underneath: OpenAI-compatible (/v1/chat/completions) covers OpenAI / Azure / DeepSeek / Qwen / Moonshot / Zhipu / OpenRouter / vLLM / Ollama / LM Studio / custom gateways; Anthropic Messages-compatible (/v1/messages) covers Anthropic / AWS Bedrock / GCP Vertex / OpenRouter / Moonshot Anthropic mode / Zhipu Anthropic mode. Code only references role names (reasoning / fast / ...); model IDs live in models.yaml with zero hardcoding. Capabilities: chat, streaming, tool use / function calling, structured output. Actions: integrate AI model, set up LLM client, add ChatGPT / Claude API support, write chat client, build AI feature, swap model, switch provider, route between models. Triggers: integrate LLM, use AI, add Anthropic / OpenAI / Claude API, chat completion, tool use, function calling, streaming output, JSON mode, multi-model, model routing, /v1/messages, /v1/chat/completions."
---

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

## Integration flow (run in user's project)

### Step 1 — Install

```bash
pip install llm-protocol-router
```

### Step 2 — Copy config templates into the project root

The templates ship inside the installed package and on the repo. Copy from wherever convenient:

```bash
# Option A: from the installed package
python -c "
import importlib.resources, shutil, pathlib
# templates land under llm_protocol_router on package data — check repo for canonical copies
"

# Option B (simpler): grab from the repo
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/templates/.env.example
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/templates/models.yaml
mv .env.example .env
```

Add `.env` to `.gitignore`:

```bash
grep -q "^\.env$" .gitignore 2>/dev/null || echo ".env" >> .gitignore
```

### Step 3 — Ask the user which providers to wire up

Default `models.yaml` enables `anthropic_official` + `deepseek` (covering `reasoning` + `fast` roles). Ask:

- "Which models for this project? Default `reasoning=claude-opus-4-7`, `fast=deepseek-chat` — change?"
- "Any other providers needed?" (template has commented-out blocks for OpenAI, Bedrock, Qwen, Moonshot, Zhipu, local vLLM)

Edit `models.yaml` accordingly — uncomment provider blocks they want, point roles at them.

### Step 4 — User fills `.env`

Tell the user to fill **only** the keys for providers they actually enabled, then delete the rest. **Do not fill keys for them.**

### Step 5 — Drop an example and run it

```bash
mkdir -p examples
curl -o examples/hello_ai.py https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/examples/hello_ai.py
python examples/hello_ai.py fast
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
    model: gpt-5-codex             # was claude-opus-4-7
```

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `ConfigError: 找不到配置文件 models.yaml` | Step 2 not done | Copy `models.yaml` to project root |
| `ConfigError: 环境变量 XXX 未设置` | `.env` missing the var or not loaded | Check `.env` has `XXX=...` not commented out |
| `ConfigError: 角色 'reasoning' 未定义` | Role not in YAML | Add `roles.reasoning` block in `models.yaml` |
| `ConfigError: protocol ... 不合法` | Wrote something other than `openai` / `anthropic` | Fix the provider's `protocol` field |
| `ProviderError: ... 401` | Bad API key | Check `.env` key value |
| `ProviderError: ... 404` | Wrong `base_url` | OpenAI-compatible endpoints usually end with `/v1` |
| `response_format` has no effect on Anthropic | Protocol doesn't support JSON mode | Constrain via prompt, or route role to OpenAI-protocol provider |
| `stream()` never yields a tool_call delta | By design — both adapters' streaming yields text deltas only | For tool use, use non-streaming `chat()` and inspect `resp.tool_calls` |

## Design boundaries (do not exceed)

- **Out of unified surface**: prompt caching, extended thinking, batch, citations, vision input — these are Anthropic-specific. Use the escape hatch `client.adapter.client` to get the underlying SDK instance and call it directly.
- **Out of library scope**: retry, fallback, multi-provider auto-failover, async API. Build on top.
- **No new dependencies** unless adding a new wire protocol (e.g. Gemini native).

## Reference

- Library: [llm-protocol-router on PyPI](https://pypi.org/project/llm-protocol-router/)
- Source + issues: [GitHub repo](https://github.com/xtianowner/llm-protocol-router)
- Design rationale & rejected alternatives: see `LESSONS.md` in repo
