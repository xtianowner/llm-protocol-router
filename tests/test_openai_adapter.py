"""OpenAICompatAdapter 转换 / 解析逻辑（用 fake SDK 拦截）"""
from __future__ import annotations

import json
from types import SimpleNamespace

import pytest

from llm_protocol_router.adapters.openai_compat import OpenAICompatAdapter
from llm_protocol_router.config import ProviderSpec
from llm_protocol_router.errors import ProviderError
from llm_protocol_router.types import Message, Tool, ToolCall

# ---------- 假 OpenAI SDK ----------

class _FakeCompletions:
    def __init__(self, response):
        self._response = response
        self.captured_payload: dict | None = None

    def create(self, **kwargs):
        self.captured_payload = kwargs
        if callable(self._response):
            return self._response(**kwargs)
        return self._response


class _FakeChat:
    def __init__(self, response):
        self.completions = _FakeCompletions(response)


class _FakeOpenAIClient:
    def __init__(self, response, **init_kwargs):
        self.init_kwargs = init_kwargs
        self.chat = _FakeChat(response)


@pytest.fixture
def provider():
    return ProviderSpec(
        name="p",
        protocol="openai",
        base_url="https://api.x/v1",
        api_key="sk-test",
        extra_headers={"X-K": "v"},
    )


def _make_adapter(monkeypatch, provider, response, params=None):
    """注入假 OpenAI client。"""
    holder: dict = {}

    def _factory(**kwargs):
        c = _FakeOpenAIClient(response, **kwargs)
        holder["client"] = c
        return c

    # 拦截 `from openai import OpenAI`
    import openai
    monkeypatch.setattr(openai, "OpenAI", _factory)
    adapter = OpenAICompatAdapter(provider, "test-model", params or {})
    return adapter, holder


# ---------- init 透传 ----------

def test_init_passes_creds_and_headers(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=None)
    assert h["client"].init_kwargs["api_key"] == "sk-test"
    assert h["client"].init_kwargs["base_url"] == "https://api.x/v1"
    assert h["client"].init_kwargs["default_headers"] == {"X-K": "v"}


# ---------- messages 转换 ----------

def _fake_text_response(text="hello"):
    return SimpleNamespace(
        choices=[SimpleNamespace(
            message=SimpleNamespace(content=text, tool_calls=None),
            finish_reason="stop",
        )],
        usage=SimpleNamespace(prompt_tokens=11, completion_tokens=22),
    )


def test_messages_basic_roles(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_fake_text_response())
    adapter.chat([
        Message(role="system", content="sys"),
        Message(role="user", content="hi"),
        Message(role="assistant", content="a"),
    ])
    payload = h["client"].chat.completions.captured_payload
    assert payload["model"] == "test-model"
    assert payload["messages"] == [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "a"},
    ]


def test_assistant_tool_calls_serialized(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_fake_text_response())
    adapter.chat([
        Message(role="user", content="x"),
        Message(
            role="assistant",
            content="",
            tool_calls=[ToolCall(id="call_1", name="add", arguments={"a": 1, "b": 2})],
        ),
        Message(role="tool", tool_call_id="call_1", content="3"),
    ])
    msgs = h["client"].chat.completions.captured_payload["messages"]
    assert msgs[1]["role"] == "assistant"
    assert msgs[1]["content"] is None  # 无 content + 有 tool_calls → content=None
    tc = msgs[1]["tool_calls"]
    assert tc[0]["id"] == "call_1"
    assert tc[0]["type"] == "function"
    assert tc[0]["function"]["name"] == "add"
    args = json.loads(tc[0]["function"]["arguments"])
    assert args == {"a": 1, "b": 2}

    assert msgs[2] == {"role": "tool", "tool_call_id": "call_1", "content": "3"}


def test_tools_to_openai(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_fake_text_response())
    tool = Tool(
        name="get_weather",
        description="查询天气",
        parameters={"type": "object", "properties": {"city": {"type": "string"}}},
    )
    adapter.chat([Message(role="user", content="x")], tools=[tool])
    payload = h["client"].chat.completions.captured_payload
    assert payload["tools"] == [{
        "type": "function",
        "function": {
            "name": "get_weather",
            "description": "查询天气",
            "parameters": {"type": "object", "properties": {"city": {"type": "string"}}},
        },
    }]


def test_response_format_passthrough(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_fake_text_response())
    rf = {"type": "json_object"}
    adapter.chat([Message(role="user", content="x")], response_format=rf)
    assert h["client"].chat.completions.captured_payload["response_format"] == rf


def test_default_params_merged(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_fake_text_response(),
                                params={"temperature": 0.1, "max_tokens": 500})
    adapter.chat([Message(role="user", content="x")], temperature=0.9)  # kwargs override
    payload = h["client"].chat.completions.captured_payload
    assert payload["temperature"] == 0.9
    assert payload["max_tokens"] == 500


# ---------- response 解析 ----------

def test_parse_text_response(monkeypatch, provider):
    adapter, _ = _make_adapter(monkeypatch, provider, response=_fake_text_response("hi there"))
    resp = adapter.chat([Message(role="user", content="x")])
    assert resp.content == "hi there"
    assert resp.finish_reason == "stop"
    assert resp.tool_calls == []
    assert resp.usage == {"input_tokens": 11, "output_tokens": 22}


def test_parse_tool_call_response(monkeypatch, provider):
    fake_tc = SimpleNamespace(
        id="call_42",
        function=SimpleNamespace(name="add", arguments='{"a": 1, "b": 2}'),
    )
    resp_obj = SimpleNamespace(
        choices=[SimpleNamespace(
            message=SimpleNamespace(content=None, tool_calls=[fake_tc]),
            finish_reason="tool_calls",
        )],
        usage=SimpleNamespace(prompt_tokens=5, completion_tokens=6),
    )
    adapter, _ = _make_adapter(monkeypatch, provider, response=resp_obj)
    resp = adapter.chat([Message(role="user", content="x")])
    assert resp.content == ""
    assert len(resp.tool_calls) == 1
    assert resp.tool_calls[0].id == "call_42"
    assert resp.tool_calls[0].name == "add"
    assert resp.tool_calls[0].arguments == {"a": 1, "b": 2}
    assert resp.finish_reason == "tool_use"  # 归一化：tool_calls -> tool_use


def test_finish_reason_normalized_length(monkeypatch, provider):
    resp_obj = SimpleNamespace(
        choices=[SimpleNamespace(
            message=SimpleNamespace(content="truncated", tool_calls=None),
            finish_reason="length",
        )],
        usage=None,
    )
    adapter, _ = _make_adapter(monkeypatch, provider, response=resp_obj)
    resp = adapter.chat([Message(role="user", content="x")])
    assert resp.finish_reason == "length"


def test_parse_malformed_tool_arguments_does_not_crash(monkeypatch, provider):
    fake_tc = SimpleNamespace(
        id="c",
        function=SimpleNamespace(name="x", arguments="not json"),
    )
    resp_obj = SimpleNamespace(
        choices=[SimpleNamespace(
            message=SimpleNamespace(content=None, tool_calls=[fake_tc]),
            finish_reason="tool_calls",
        )],
        usage=None,
    )
    adapter, _ = _make_adapter(monkeypatch, provider, response=resp_obj)
    resp = adapter.chat([Message(role="user", content="x")])
    assert resp.tool_calls[0].arguments == {"_raw": "not json"}
    assert resp.usage == {}


# ---------- stream ----------

def _fake_stream_chunks():
    return [
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content="he"), finish_reason=None)]),
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content="llo"), finish_reason=None)]),
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content=None), finish_reason="stop")]),
    ]


def test_stream_yields_text_and_finish(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=iter(_fake_stream_chunks()))
    chunks = list(adapter.stream([Message(role="user", content="x")]))
    assert h["client"].chat.completions.captured_payload["stream"] is True
    texts = [c.delta_text for c in chunks if c.delta_text]
    assert "".join(texts) == "hello"
    assert chunks[-1].finish_reason == "stop"


def test_stream_skips_empty_choices(monkeypatch, provider):
    events = [
        SimpleNamespace(choices=[]),  # 比如某些 provider 第一帧没 choices
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content="ok"), finish_reason="stop")]),
    ]
    adapter, _ = _make_adapter(monkeypatch, provider, response=iter(events))
    chunks = list(adapter.stream([Message(role="user", content="x")]))
    assert len(chunks) == 1
    assert chunks[0].delta_text == "ok"
    assert chunks[0].finish_reason == "stop"


def test_stream_requests_usage(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=iter(_fake_stream_chunks()))
    list(adapter.stream([Message(role="user", content="x")]))
    assert h["client"].chat.completions.captured_payload["stream_options"] == {
        "include_usage": True
    }


def test_stream_reports_usage_on_final_chunk(monkeypatch, provider):
    events = [
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content="hi"), finish_reason=None)], usage=None),
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content=None), finish_reason="stop")], usage=None),
        # 末帧 choices 为空，仅携带 usage
        SimpleNamespace(
            choices=[],
            usage=SimpleNamespace(prompt_tokens=7, completion_tokens=9),
        ),
    ]
    adapter, _ = _make_adapter(monkeypatch, provider, response=iter(events))
    chunks = list(adapter.stream([Message(role="user", content="x")]))
    assert chunks[-1].usage == {"input_tokens": 7, "output_tokens": 9}


def test_stream_populates_delta_tool_call(monkeypatch, provider):
    def _tc_frag(index, *, id=None, name=None, args=None):
        fn = SimpleNamespace(name=name, arguments=args)
        return SimpleNamespace(index=index, id=id, function=fn)

    events = [
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(
                content=None,
                tool_calls=[_tc_frag(0, id="call_1", name="add", args='{"a":')],
            ),
            finish_reason=None)], usage=None),
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(
                content=None,
                tool_calls=[_tc_frag(0, args=' 1, "b": 2}')],
            ),
            finish_reason=None)], usage=None),
        SimpleNamespace(choices=[SimpleNamespace(
            delta=SimpleNamespace(content=None, tool_calls=None),
            finish_reason="tool_calls")], usage=None),
    ]
    adapter, _ = _make_adapter(monkeypatch, provider, response=iter(events))
    chunks = list(adapter.stream([Message(role="user", content="x")]))
    tc_chunks = [c for c in chunks if c.delta_tool_call is not None]
    assert len(tc_chunks) == 1
    tc = tc_chunks[0].delta_tool_call
    assert tc.id == "call_1"
    assert tc.name == "add"
    assert tc.arguments == {"a": 1, "b": 2}
    # finish_reason 也被归一化
    assert any(c.finish_reason == "tool_use" for c in chunks)


# ---------- ProviderError ----------

def test_chat_wraps_sdk_error_with_status_code(monkeypatch, provider):
    class _Boom(Exception):
        status_code = 429

    def _raise(**kwargs):
        raise _Boom("rate limited")

    adapter, _ = _make_adapter(monkeypatch, provider, response=_raise)
    with pytest.raises(ProviderError) as ei:
        adapter.chat([Message(role="user", content="x")])
    assert ei.value.status_code == 429
    assert isinstance(ei.value.__cause__, _Boom)
    assert "OpenAI-compatible endpoint call failed" in str(ei.value)


def test_stream_wraps_sdk_error_with_status_code(monkeypatch, provider):
    class _Boom(Exception):
        status_code = 500

    def _raise(**kwargs):
        raise _Boom("server error")

    adapter, _ = _make_adapter(monkeypatch, provider, response=_raise)
    with pytest.raises(ProviderError) as ei:
        list(adapter.stream([Message(role="user", content="x")]))
    assert ei.value.status_code == 500
    assert isinstance(ei.value.__cause__, _Boom)


def test_import_error_becomes_provider_error(monkeypatch, provider):
    import builtins

    real_import = builtins.__import__

    def _fake_import(name, *args, **kwargs):
        if name == "openai":
            raise ImportError("no openai")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _fake_import)
    with pytest.raises(ProviderError) as ei:
        OpenAICompatAdapter(provider, "m", {})
    assert isinstance(ei.value.__cause__, ImportError)
    assert "openai package is not installed" in str(ei.value)
