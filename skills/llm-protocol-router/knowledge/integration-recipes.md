# Integration recipes

Copy-ready patterns. All assume `models.yaml` + `.env` are scaffolded (`llm-protocol-router init`) and the default `reasoning` role (Anthropic) works with just `ANTHROPIC_API_KEY`.

## Role routing (different work → different model)

Code references a role, never a model ID. Map roles to providers in `models.yaml`:

```yaml
roles:
  reasoning:                  # deep work, default first-run role
    provider: anthropic_official
    model: claude-opus-4-8
  fast:                       # cheap/quick work
    provider: deepseek
    model: deepseek-chat
```

```python
deep  = ChatClient(role="reasoning")
quick = ChatClient(role="fast")
```

Pick the role at the call site by task; the wiring lives in YAML.

## Tool-use loop (protocol-agnostic)

```python
from llm_protocol_router import ChatClient, Message, Tool

client = ChatClient(role="reasoning")
weather = Tool(
    name="get_weather",
    description="Look up weather for a city",
    parameters={"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]},
)

messages = [Message(role="user", content="Weather in Tokyo?")]
while True:
    resp = client.chat(messages, tools=[weather])
    if not resp.tool_calls:
        print(resp.content)
        break
    messages.append(Message(role="assistant", tool_calls=resp.tool_calls))
    for tc in resp.tool_calls:
        result = run_my_tool(tc.name, tc.arguments)   # arguments is a dict
        messages.append(Message(role="tool", tool_call_id=tc.id, content=str(result)))
```

The same loop runs unchanged whether the role points at an OpenAI- or Anthropic-protocol provider.

## Switching protocol with zero code change

Repoint the role at a provider on the other protocol — no Python edits:

```yaml
roles:
  reasoning:
    provider: openai_official      # was anthropic_official
    model: gpt-5-codex             # was claude-opus-4-8
```

`ChatClient(role="reasoning")`, `.chat()`, `.stream()`, tools, `finish_reason`, `usage` all keep their unified shapes.

## Streaming with tool calls + final usage

```python
text, tool_calls = "", []
for chunk in client.stream(messages, tools=[weather]):
    if chunk.delta_text:
        text += chunk.delta_text
    if chunk.delta_tool_call:
        tool_calls.append(chunk.delta_tool_call)
    if chunk.finish_reason:                 # final chunk
        usage = chunk.usage                 # input/output tokens
```

## Escape hatch — provider-only features

Prompt caching, extended thinking, batch, citations, vision: these are not on the unified surface. Reach the underlying SDK client directly:

```python
client = ChatClient(role="reasoning")
sdk = client.adapter.client          # the raw provider SDK instance
# e.g. Anthropic extended thinking / cache_control via sdk.messages.create(...)
```

Use this sparingly; code that goes through the escape hatch is no longer protocol-portable.

---

## New recipes (append below)

<!-- Add dated patterns you find yourself reusing across projects. -->
