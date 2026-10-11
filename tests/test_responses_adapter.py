from __future__ import annotations

from types import SimpleNamespace

from llm_protocol_router.adapters.openai_compat import OpenAIResponsesAdapter
from llm_protocol_router.config import ProviderSpec
from llm_protocol_router.types import Message, Tool


def _provider() -> ProviderSpec:
    return ProviderSpec(
        name="gateway",
        protocol="openai",
        base_url="https://gateway.example/v1",
        api_key="test-key",
        extra_headers={},
        api="responses",
    )


class _Responses:
    def __init__(self, response):
        self.response = response
        self.payload = None

    def create(self, **kwargs):
        self.payload = kwargs
        return self.response


def test_responses_payload_and_text(monkeypatch):
    response = SimpleNamespace(
        output_text="hello",
        output=[],
        status="completed",
        usage=SimpleNamespace(input_tokens=3, output_tokens=2),
    )
    api = _Responses(response)

    class FakeOpenAI:
        def __init__(self, **kwargs):
            self.responses = api

    import openai

    monkeypatch.setattr(openai, "OpenAI", FakeOpenAI)
    adapter = OpenAIResponsesAdapter(_provider(), "demo", {"max_tokens": 100})
    result = adapter.chat(
        [Message(role="system", content="sys"), Message(role="user", content="hi")]
    )
    assert result.content == "hello"
    assert result.usage == {"input_tokens": 3, "output_tokens": 2}
    assert api.payload["model"] == "demo"
    assert api.payload["max_output_tokens"] == 100
    assert "max_tokens" not in api.payload
    assert api.payload["input"][0] == {"role": "system", "content": "sys"}


def test_responses_tools_and_function_call_parse(monkeypatch):
    response = SimpleNamespace(
        output_text="",
        output=[
            SimpleNamespace(
                type="function_call", call_id="call-1", name="lookup", arguments='{"q":"x"}'
            )
        ],
        status="completed",
        usage=None,
    )
    api = _Responses(response)

    class FakeOpenAI:
        def __init__(self, **kwargs):
            self.responses = api

    import openai

    monkeypatch.setattr(openai, "OpenAI", FakeOpenAI)
    adapter = OpenAIResponsesAdapter(_provider(), "demo", {})
    result = adapter.chat(
        [Message(role="user", content="find")],
        tools=[Tool(name="lookup", description="look up", parameters={"type": "object"})],
    )
    assert result.tool_calls[0].arguments == {"q": "x"}
    assert api.payload["tools"] == [
        {
            "type": "function",
            "name": "lookup",
            "description": "look up",
            "parameters": {"type": "object"},
        }
    ]
