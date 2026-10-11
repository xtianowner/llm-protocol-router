# AGENTS.md — llm-protocol-router

> Codex / agent guide. Claude Code reads `skills/llm-protocol-router/SKILL.md`; this file mirrors it for Codex and other agents. Keep the two in sync (same steps, same model IDs, same quickstart role = `reasoning`).

One unified Python interface over provider protocol and API-shape combinations. Code references **role names** (`reasoning`, `fast`), not hardcoded model IDs; switching provider/model/API is a one-line `models.yaml` change.

- `OpenAIResponsesAdapter` → OpenAI-compatible `/v1/responses` (preferred)
- `OpenAICompatAdapter` → OpenAI-compatible `/v1/chat/completions` (legacy/explicit)
- `AnthropicCompatAdapter` → any endpoint speaking `/v1/messages`

## When / why to use

Use when integrating, adding, or swapping an LLM/AI model in a Python project, or wiring chat / streaming / tool use into Python.

- Providers (OpenAI protocol): OpenAI, Azure OpenAI, DeepSeek, Qwen, Moonshot (Kimi), Zhipu (GLM), OpenRouter, vLLM, Ollama, LM Studio, custom gateways.
- Providers (Anthropic protocol): Anthropic, AWS Bedrock, GCP Vertex, OpenRouter, Moonshot Anthropic mode, Zhipu Anthropic mode.

**Skip when**: pure frontend (no Python backend); one-off prompt debugging (curl is enough); user opted out of a unified wrapper.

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

## Design boundaries (do not exceed)

- **Out of the unified surface**: prompt caching, extended thinking, batch, citations, vision. Use the escape hatch `client.adapter.client` (raw SDK) and call it directly.
- **Out of library scope**: retry, fallback, multi-provider auto-failover, async API. Build on top.
- **No new dependencies** unless adding a new wire protocol (e.g. Gemini native).
- **finish_reason** is normalized to `stop | tool_use | length | content_filter | other` — branch on the unified value, never the raw provider string.

## Troubleshooting

Error messages are bilingual `中文 / English`; match on the English fragment.

| English fragment | Cause | Fix |
|---|---|---|
| `Config file not found: models.yaml` | Step 2 not done | `llm-protocol-router init` (or copy `models.yaml` to project root) |
| `Environment variable XXX is not set (referenced by config)` | `.env` missing/uncloaded | Ensure `.env` has `XXX=...` uncommented |
| `Role 'reasoning' is not defined in models.yaml roles` | Role not in YAML | Add the `roles.<name>` block |
| `ConfigError: ... has invalid protocol=...` | Not `openai`/`anthropic` | Fix the provider's `protocol` field |
| `endpoint call failed: ... 401` | Bad API key | Check the `.env` key value |
| `endpoint call failed: ... 404` | Wrong `base_url`/model | OpenAI-compatible endpoints usually end in `/v1` |
| `response_format` has no effect (Anthropic) | No JSON mode on that protocol | Constrain via prompt, or route role to an OpenAI-protocol provider |

Full catalog + per-provider quirks + recipes live in `skills/llm-protocol-router/knowledge/*.md`.

## Reference

- PyPI: https://pypi.org/project/llm-protocol-router/ (pre-publish: `pip install git+https://github.com/xtianowner/llm-protocol-router.git`)
- Source + issues: https://github.com/xtianowner/llm-protocol-router
