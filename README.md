# llm-protocol-router

> Protocol-agnostic LLM client. One interface (Python and Node/TypeScript), three API shapes, every provider.

[![PyPI](https://img.shields.io/pypi/v/llm-protocol-router.svg)](https://pypi.org/project/llm-protocol-router/)
[![Python](https://img.shields.io/pypi/pyversions/llm-protocol-router.svg)](https://pypi.org/project/llm-protocol-router/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Tests](https://github.com/xtianowner/llm-protocol-router/actions/workflows/test.yml/badge.svg)](https://github.com/xtianowner/llm-protocol-router/actions/workflows/test.yml)

<sub>The PyPI / Python-version badges render only once the package is published; until then use the `git+` install below.</sub>

[简体中文](./README_zh.md)

`llm-protocol-router` separates vendor protocol from API shape. An OpenAI-compatible provider can explicitly use Responses or Chat Completions, while Anthropic providers use Messages. The router selects the adapter from `protocol` + `api`; it never guesses from the URL.

Your code never names a model. It names a *role* (e.g. `reasoning`, `fast`). Models live in `models.yaml`. Swap models with one YAML edit, zero code changes.

## Why split by protocol, not by vendor?

Most "multi-LLM" libraries enumerate vendors (OpenAI, Anthropic, DeepSeek, Bedrock, …) and end up with N×M dispatch tables, vendor-specific bugs, and surface area that grows with every new player. But in practice, the LLM ecosystem has converged on **two** wire protocols:

| Protocol | Endpoint | Spoken by |
|---|---|---|
| **OpenAI Responses-compatible** | `POST /v1/responses` | OpenAI and gateways exposing Responses |
| **OpenAI Chat Completions-compatible** | `POST /v1/chat/completions` | DeepSeek, Qwen, Moonshot, OpenRouter, vLLM, Ollama, LM Studio, legacy gateways |
| **Anthropic Messages-compatible** | `POST /v1/messages` | Anthropic, AWS Bedrock (Claude), GCP Vertex (Claude), OpenRouter and compatible gateways |

So the router only carries **two** adapters. New providers are just new `base_url` entries — no code, no PR.

## Install

Once published to PyPI:

```bash
pip install llm-protocol-router
```

Before then (and any time you want the latest `main`), install straight from GitHub:

```bash
pip install git+https://github.com/xtianowner/llm-protocol-router.git
```

## 60-second start

```bash
# 1. Install (see above)
pip install git+https://github.com/xtianowner/llm-protocol-router.git

# 2. Scaffold templates into the current directory
#    This copies models.yaml + .env (from .env.example) out of the installed
#    package, and adds .env to .gitignore.
llm-protocol-router init

# 3. Fill .env with your API key(s) and trim models.yaml to providers you actually use
$EDITOR .env
$EDITOR models.yaml

# 4. Go (the default `reasoning` role only needs ANTHROPIC_API_KEY)
python -c "
from llm_protocol_router import ChatClient, Message
c = ChatClient(role='reasoning')
print(c.chat([Message(role='user', content='hi')]).content)
"
```

> **Fallback (no install):** the same templates live inside the package at
> `src/llm_protocol_router/templates/`; if you can't run the CLI you can grab
> them straight from the repo —
> ```bash
> curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/.env.example
> curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/models.yaml
> mv .env.example .env
> ```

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
    model: claude-opus-4-8
    max_tokens: 4096

  fast:
    provider: deepseek
    model: deepseek-chat
    temperature: 0.3

providers:
  anthropic_official:
    type: anthropic                 # chat_completions | responses | anthropic
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY

  deepseek:
    name: DeepSeek                  # optional display name (defaults to the id)
    type: chat_completions
    base_url: ${DEEPSEEK_BASE_URL}
    api_key_env: DEEPSEEK_API_KEY
    models: [deepseek-chat]         # optional model-ID list, for settings UIs
```

Rules:

- `api_key_env` points at an environment variable name — **secrets never live in YAML**
- Non-secret fields support `${ENV_VAR}` substitution (great for `base_url`)
- `type` is exactly one of `chat_completions`, `responses`, `anthropic` (one field). The legacy two-field form `protocol: openai|anthropic` + `api: chat_completions|responses|messages` still loads and resolves to the identical request URL; a `type` that contradicts `protocol`/`api` is a `ConfigError`
- `roles` are the **default models**: `reasoning` (hard work) and `fast` (cheap, bulk) are first-class; projects may add more
- Anything in a role that isn't `provider` / `model` is forwarded to the SDK call as a parameter (`temperature`, `max_tokens`, `top_p`, …)

### Final request URL, probing, model lists (0.4.0)

```python
from llm_protocol_router import load_config, resolve_endpoint, probe, list_models, requires_key_reentry

provider = load_config(".").providers["deepseek"]
provider.endpoint()                                   # the exact URL that will be requested
resolve_endpoint("responses", "https://api.example.com/v1")        # https://api.example.com/v1/responses
resolve_endpoint("anthropic", "https://api.example.com", "models")  # https://api.example.com/v1/models
list_models(provider)                                 # GET {base}/models (Anthropic: /v1/models) -> sorted IDs
probe(provider, "deepseek-chat")                      # one minimal request; raises ConnectionCheckError(.code, .message)
requires_key_reentry("https://a.example.com/v1", "https://b.example.com/v1")  # True (host changed); path-only -> False
```

- `resolve_endpoint` is the single implementation of the final URL. It does **not** auto-append `/v1`: OpenAI types need `/v1` in `base_url`; the `anthropic` type adds `v1/messages` itself. URLs with query strings, `#` fragments or credentials are rejected (`None`).
- `probe` / `list_models` never follow redirects and never put the key in an error. Error codes are stable (`invalid_key`, `not_found`, `rate_limited`, `redirect_refused`, ...); the status-to-code table is `conformance/probe-errors.json`.
- Shared test vectors for both implementations: `conformance/endpoints.json`.
- Building a "Model services / Default models" settings page? Follow [`docs/settings-page-spec.md`](./docs/settings-page-spec.md).

## Node / TypeScript

[`js/`](./js) is a TypeScript port: ESM, Node >= 20, one dependency (`yaml`), built-in `fetch`. It reads the same `models.yaml` and `.env`, with `${VAR}` interpolation and per-role lazy validation, and implements the three adapters (Responses / Chat Completions / Anthropic Messages) with chat, streaming, tool calls, and JSON output, plus `resolveEndpoint` / `probe` / `listModels` / `requiresKeyReentry`. See [`js/README.md`](./js/README.md) for usage and for what is not ported.

```ts
import { ChatClient } from "llm-protocol-router";
const r = await new ChatClient("reasoning").chat([{ role: "user", content: "hi" }]);
```

## Mix-and-match example

```yaml
roles:
  reasoning:
    provider: bedrock_claude    # Anthropic Messages protocol on AWS Bedrock
    model: anthropic.claude-opus-4-8
    max_tokens: 4096
  fast:
    provider: deepseek          # OpenAI protocol on DeepSeek
    model: deepseek-chat
  vision:
    provider: anthropic_official # Anthropic Messages protocol on Anthropic itself
    model: claude-sonnet-4-6
```

Three API shapes, three providers, zero adapter code.

## Agent integrations

This repo ships first-class hooks for coding agents so they can wire the router
into a project for you. Two delivery channels, kept in sync:

### Claude Code (plugin + skill)

The repo is an installable [Claude Code](https://github.com/anthropics/claude-code)
plugin (`skills/llm-protocol-router/SKILL.md` + `.claude-plugin/plugin.json`,
listed in `marketplace.json`). Install it from the marketplace:

```text
/plugin marketplace add xtianowner/llm-protocol-router
/plugin install llm-protocol-router
```

Then ask Claude to *"integrate AI models into my project"* — it runs
`llm-protocol-router init`, wires up `.env` + `models.yaml`, and produces a
working example.

### Codex

Using [Codex](https://github.com/openai/codex) instead? Drop the repo-root
`AGENTS.md` into your project. It gives the agent the same playbook the Claude
Code skill encodes — the protocol model, the role/`models.yaml` convention, the
SDK escape hatch, and the `init`-then-fill-`.env` scaffolding flow — so Codex
can integrate the router without you re-explaining the design.

## Design boundaries

What this library **does not** do, by design:

- **Retry / fallback / multi-provider routing** — build those on top
- **Python async API** — the Python package is synchronous only for now (the Node port is promise-based)
- **Anthropic-exclusive features in the unified abstraction** (prompt caching, extended thinking, batch, citations) — use the SDK escape hatch: `client.adapter.client` returns the underlying `openai.OpenAI` / `anthropic.Anthropic` instance, call it directly
- **Vendor-specific SDKs** — every vendor is just a `base_url`

See [`LESSONS.md`](./LESSONS.md) for designs explicitly rejected (and why).

## Project layout

```
.
├── src/llm_protocol_router/
│   ├── client.py            # ChatClient
│   ├── config.py            # .env + models.yaml loader
│   ├── endpoints.py         # resolve_endpoint / requires_key_reentry (single URL implementation)
│   ├── check.py             # probe / list_models
│   ├── types.py             # Message, Tool, ToolCall, ChatResponse, StreamChunk
│   ├── errors.py            # AIClientError hierarchy
│   ├── cli.py               # `llm-protocol-router init`
│   ├── templates/           # .env.example, models.yaml (shipped in the wheel)
│   └── adapters/
│       ├── base.py
│       ├── openai_compat.py
│       └── anthropic_compat.py
├── js/                      # Node/TypeScript port (ESM, Node >= 20)
├── conformance/             # shared test vectors (endpoints.json, probe-errors.json) read by both ports
├── docs/settings-page-spec.md  # standard spec for the "Model services / Default models" settings pages
├── examples/                # hello_ai.py
├── tests/                   # all mocked — no API keys needed (count tracked by the CI badge)
├── skills/llm-protocol-router/SKILL.md
├── AGENTS.md                # Codex playbook
├── marketplace.json         # Claude Code plugin marketplace entry
└── .claude-plugin/plugin.json
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md). Issues and PRs welcome — keep them focused on the protocol-router scope.

## License

MIT — see [LICENSE](./LICENSE).
