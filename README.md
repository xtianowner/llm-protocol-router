# llm-protocol-router

> Protocol-agnostic LLM client. One Python interface, two wire protocols, every provider.

[![PyPI](https://img.shields.io/pypi/v/llm-protocol-router.svg)](https://pypi.org/project/llm-protocol-router/)
[![Python](https://img.shields.io/pypi/pyversions/llm-protocol-router.svg)](https://pypi.org/project/llm-protocol-router/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Tests](https://github.com/xtianowner/llm-protocol-router/actions/workflows/test.yml/badge.svg)](https://github.com/xtianowner/llm-protocol-router/actions/workflows/test.yml)

[简体中文](./README_zh.md)

`llm-protocol-router` splits LLM clients along **protocol** lines, not vendor lines. Pick which **wire protocol** your endpoint speaks — OpenAI Chat Completions or Anthropic Messages — and the router picks the adapter. Any provider that speaks either protocol drops in by configuring `base_url`.

Your code never names a model. It names a *role* (e.g. `reasoning`, `fast`). Models live in `models.yaml`. Swap models with one YAML edit, zero code changes.

## Why split by protocol, not by vendor?

Most "multi-LLM" libraries enumerate vendors (OpenAI, Anthropic, DeepSeek, Bedrock, …) and end up with N×M dispatch tables, vendor-specific bugs, and surface area that grows with every new player. But in practice, the LLM ecosystem has converged on **two** wire protocols:

| Protocol | Endpoint | Spoken by |
|---|---|---|
| **OpenAI-compatible** | `POST /v1/chat/completions` | OpenAI, Azure OpenAI, DeepSeek, Qwen, Moonshot, Zhipu GLM, OpenRouter, vLLM, Ollama, LM Studio, most self-hosted gateways |
| **Anthropic Messages-compatible** | `POST /v1/messages` | Anthropic, AWS Bedrock (Claude), GCP Vertex (Claude), OpenRouter, Moonshot's Anthropic mode, Zhipu's Anthropic mode, anthropic-compatible local servers |

So the router only carries **two** adapters. New providers are just new `base_url` entries — no code, no PR.

## Install

```bash
pip install llm-protocol-router
```

## 60-second start

```bash
# 1. Copy the templates (these live inside the installed package, or grab them from this repo)
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/templates/.env.example
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/templates/models.yaml
mv .env.example .env

# 2. Fill .env with your API key(s) and trim models.yaml to providers you actually use
$EDITOR .env
$EDITOR models.yaml

# 3. Go
python -c "
from llm_protocol_router import ChatClient, Message
c = ChatClient(role='fast')
print(c.chat([Message(role='user', content='hi')]).content)
"
```

## Core usage

### Chat

```python
from llm_protocol_router import ChatClient, Message

client = ChatClient(role="reasoning")   # role name from models.yaml
resp = client.chat([
    Message(role="system", content="You are a concise assistant."),
    Message(role="user",   content="Explain the adapter pattern in one sentence."),
])
print(resp.content)
print(resp.usage)         # {'input_tokens': ..., 'output_tokens': ...}
print(resp.finish_reason) # 'stop' / 'tool_use' / 'length' / ...
```

Dict-style messages also work:

```python
client.chat([{"role": "user", "content": "hi"}])
```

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
    description="Look up current weather for a city",
    parameters={
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"],
    },
)

messages = [Message(role="user", content="Weather in Tokyo?")]
resp = client.chat(messages, tools=[weather])

if resp.tool_calls:
    for tc in resp.tool_calls:
        result = run_my_tool(tc.name, tc.arguments)   # your implementation
        messages.append(Message(role="assistant", tool_calls=[tc]))
        messages.append(Message(role="tool", tool_call_id=tc.id, content=str(result)))
    resp = client.chat(messages, tools=[weather])

print(resp.content)
```

### Structured output (OpenAI-compatible side)

```python
resp = client.chat(
    [Message(role="user", content="List 3 fruits as JSON.")],
    response_format={"type": "json_object"},
)
```

The Anthropic Messages protocol has no equivalent flag — constrain output via the prompt, or route that role to an OpenAI-protocol provider.

## Configuration

`models.yaml`:

```yaml
roles:
  reasoning:
    provider: anthropic_official
    model: claude-opus-4-7
    max_tokens: 4096

  fast:
    provider: deepseek
    model: deepseek-chat
    temperature: 0.3

providers:
  anthropic_official:
    protocol: anthropic
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY

  deepseek:
    protocol: openai
    base_url: ${DEEPSEEK_BASE_URL}
    api_key_env: DEEPSEEK_API_KEY
```

Rules:

- `api_key_env` points at an environment variable name — **secrets never live in YAML**
- Non-secret fields support `${ENV_VAR}` substitution (great for `base_url`)
- `protocol` is exactly one of `openai` or `anthropic`
- Anything in a role that isn't `provider` / `model` is forwarded to the SDK call as a parameter (`temperature`, `max_tokens`, `top_p`, …)

## Mix-and-match example

```yaml
roles:
  reasoning:
    provider: bedrock_claude    # Anthropic Messages protocol on AWS Bedrock
    model: anthropic.claude-opus-4-7
    max_tokens: 4096
  fast:
    provider: deepseek          # OpenAI protocol on DeepSeek
    model: deepseek-chat
  vision:
    provider: anthropic_official # Anthropic Messages protocol on Anthropic itself
    model: claude-sonnet-4-6
```

Three protocols flavors, three providers, zero adapter code.

## Claude Code skill

The repo ships a [Claude Code](https://github.com/anthropics/claude-code) skill (`skills/llm-protocol-router/SKILL.md`) and a plugin manifest (`.claude-plugin/plugin.json`). If you use Claude Code, install this repo as a plugin and ask Claude to *"integrate AI models into my project"* — it will copy templates, wire up `.env` + `models.yaml`, and produce a working example.

## Design boundaries

What this library **does not** do, by design:

- **Retry / fallback / multi-provider routing** — build those on top
- **Async API** — synchronous only for now
- **Anthropic-exclusive features in the unified abstraction** (prompt caching, extended thinking, batch, citations) — use the SDK escape hatch: `client.adapter.client` returns the underlying `openai.OpenAI` / `anthropic.Anthropic` instance, call it directly
- **Vendor-specific SDKs** — every vendor is just a `base_url`

See [`LESSONS.md`](./LESSONS.md) for designs explicitly rejected (and why).

## Project layout

```
.
├── src/llm_protocol_router/
│   ├── client.py            # ChatClient
│   ├── config.py            # .env + models.yaml loader
│   ├── types.py             # Message, Tool, ToolCall, ChatResponse, StreamChunk
│   ├── errors.py            # AIClientError hierarchy
│   └── adapters/
│       ├── base.py
│       ├── openai_compat.py
│       └── anthropic_compat.py
├── templates/               # .env.example, models.yaml
├── examples/                # hello_ai.py
├── tests/                   # 52 test cases, all mocked
├── skills/llm-protocol-router/SKILL.md
└── .claude-plugin/plugin.json
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Issues and PRs welcome — keep them focused on the protocol-router scope.

## License

MIT — see [LICENSE](./LICENSE).
