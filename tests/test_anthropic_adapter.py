"""AnthropicCompatAdapter 转换 / 解析逻辑"""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from llm_protocol_router.adapters.anthropic_compat import AnthropicCompatAdapter
from llm_protocol_router.config import ProviderSpec
from llm_protocol_router.errors import ProviderError
from llm_protocol_router.types import Message, Tool, ToolCall

# ---------- 假 Anthropic SDK ----------

class _FakeMessages:
    def __init__(self, response, stream_obj=None):
        self._response = response
        self._stream_obj = stream_obj
        self.captured_payload: dict | None = None
        self.captured_stream_payload: dict | None = None

    def create(self, **kwargs):
        self.captured_payload = kwargs
        return self._response

    def stream(self, **kwargs):
        self.captured_stream_payload = kwargs
        return self._stream_obj


class _FakeAnthropicClient:
    def __init__(self, response, stream_obj=None, **init_kwargs):
        self.init_kwargs = init_kwargs
        self.messages = _FakeMessages(response, stream_obj)


@pytest.fixture
def provider():
    return ProviderSpec(
        name="a",
        protocol="anthropic",
        base_url="https://api.a/v1",
        api_key="sk-a",
        extra_headers={"X-K": "v"},
    )


def _make_adapter(monkeypatch, provider, response=None, stream_obj=None, params=None):
    holder: dict = {}

    def _factory(**kwargs):
        c = _FakeAnthropicClient(response, stream_obj, **kwargs)
        holder["client"] = c
        return c

    import anthropic
    monkeypatch.setattr(anthropic, "Anthropic", _factory)
    adapter = AnthropicCompatAdapter(provider, "claude-test", params or {})
    return adapter, holder


# ---------- init 透传 ----------

def test_init_passes_creds_and_headers(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=None)
    assert h["client"].init_kwargs["api_key"] == "sk-a"
    assert h["client"].init_kwargs["base_url"] == "https://api.a/v1"
    assert h["client"].init_kwargs["default_headers"] == {"X-K": "v"}


# ---------- system 抽取 ----------

def _ok_response():
    return SimpleNamespace(
        content=[SimpleNamespace(type="text", text="hi")],
        stop_reason="end_turn",
        usage=SimpleNamespace(input_tokens=1, output_tokens=2),
    )


def test_single_system_pulled_to_top(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([
        Message(role="system", content="sys"),
        Message(role="user", content="hi"),
    ])
    payload = h["client"].messages.captured_payload
    assert payload["system"] == "sys"
    assert all(m["role"] != "system" for m in payload["messages"])
    assert payload["messages"][0]["role"] == "user"


def test_multiple_systems_joined(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([
        Message(role="system", content="A"),
        Message(role="system", content="B"),
        Message(role="user", content="hi"),
    ])
    assert h["client"].messages.captured_payload["system"] == "A\n\nB"


def test_no_system_omits_field(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([Message(role="user", content="hi")])
    assert "system" not in h["client"].messages.captured_payload


# ---------- tool 转换 ----------

def test_assistant_tool_call_becomes_content_blocks(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([
        Message(role="user", content="x"),
        Message(
            role="assistant",
            content="ok let me call",
            tool_calls=[ToolCall(id="tu_1", name="add", arguments={"a": 1})],
        ),
        Message(role="tool", tool_call_id="tu_1", content="result-3"),
    ])
    msgs = h["client"].messages.captured_payload["messages"]
    # assistant: text + tool_use blocks
    assert msgs[1]["role"] == "assistant"
    blocks = msgs[1]["content"]
    assert isinstance(blocks, list)
    assert blocks[0] == {"type": "text", "text": "ok let me call"}
    assert blocks[1] == {
        "type": "tool_use",
        "id": "tu_1",
        "name": "add",
        "input": {"a": 1},
    }
    # tool result: role=user + tool_result block
    assert msgs[2]["role"] == "user"
    tr = msgs[2]["content"][0]
    assert tr["type"] == "tool_result"
    assert tr["tool_use_id"] == "tu_1"
    assert tr["content"] == "result-3"


def test_tools_to_anthropic(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    t = Tool(
        name="w",
        description="weather",
        parameters={"type": "object", "properties": {"city": {"type": "string"}}},
    )
    adapter.chat([Message(role="user", content="x")], tools=[t])
    assert h["client"].messages.captured_payload["tools"] == [{
        "name": "w",
        "description": "weather",
        "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}},
    }]


# ---------- max_tokens 默认 ----------

def test_max_tokens_default(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([Message(role="user", content="x")])
    assert h["client"].messages.captured_payload["max_tokens"] == 1024


def test_max_tokens_from_default_params(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response(),
                                params={"max_tokens": 999})
    adapter.chat([Message(role="user", content="x")])
    assert h["client"].messages.captured_payload["max_tokens"] == 999


def test_max_tokens_kwargs_override(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response(),
                                params={"max_tokens": 999})
    adapter.chat([Message(role="user", content="x")], max_tokens=500)
    assert h["client"].messages.captured_payload["max_tokens"] == 500


# ---------- response 解析 ----------

def test_parse_text_only(monkeypatch, provider):
    resp_obj = SimpleNamespace(
        content=[
            SimpleNamespace(type="text", text="hello "),
            SimpleNamespace(type="text", text="world"),
        ],
        stop_reason="end_turn",
        usage=SimpleNamespace(input_tokens=3, output_tokens=4),
    )
    adapter, _ = _make_adapter(monkeypatch, provider, response=resp_obj)
    r = adapter.chat([Message(role="user", content="x")])
    assert r.content == "hello world"
    assert r.tool_calls == []
    assert r.finish_reason == "stop"  # 归一化：end_turn -> stop
    assert r.usage == {"input_tokens": 3, "output_tokens": 4}


def test_finish_reason_normalized_length(monkeypatch, provider):
    resp_obj = SimpleNamespace(
        content=[SimpleNamespace(type="text", text="truncated")],
        stop_reason="max_tokens",
        usage=SimpleNamespace(input_tokens=1, output_tokens=2),
    )
    adapter, _ = _make_adapter(monkeypatch, provider, response=resp_obj)
    r = adapter.chat([Message(role="user", content="x")])
    assert r.finish_reason == "length"  # 归一化：max_tokens -> length


def test_parse_mixed_text_and_tool_use(monkeypatch, provider):
    resp_obj = SimpleNamespace(
        content=[
            SimpleNamespace(type="text", text="let me check "),
            SimpleNamespace(
                type="tool_use", id="tu_x", name="add", input={"a": 1, "b": 2}
            ),
        ],
        stop_reason="tool_use",
        usage=SimpleNamespace(input_tokens=5, output_tokens=8),
    )
    adapter, _ = _make_adapter(monkeypatch, provider, response=resp_obj)
    r = adapter.chat([Message(role="user", content="x")])
    assert r.content == "let me check "
    assert len(r.tool_calls) == 1
    assert r.tool_calls[0].id == "tu_x"
    assert r.tool_calls[0].name == "add"
    assert r.tool_calls[0].arguments == {"a": 1, "b": 2}
    assert r.finish_reason == "tool_use"


# ---------- stream ----------

class _FakeStreamCtx:
    """模拟 client.messages.stream(...) 返回的上下文管理器。"""

    def __init__(self, texts, final):
        self.text_stream = texts
        self._final = final

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def get_final_message(self):
        return self._final


def test_stream(monkeypatch, provider):
    final = SimpleNamespace(
        stop_reason="end_turn",
        content=[SimpleNamespace(type="text", text="hello")],
        usage=SimpleNamespace(input_tokens=4, output_tokens=5),
    )
    ctx = _FakeStreamCtx(texts=["hel", "lo"], final=final)
    adapter, h = _make_adapter(monkeypatch, provider, response=None, stream_obj=ctx)
    chunks = list(adapter.stream([
        Message(role="system", content="sys"),
        Message(role="user", content="x"),
    ]))
    payload = h["client"].messages.captured_stream_payload
    assert payload["system"] == "sys"
    assert payload["max_tokens"] == 1024
    texts = [c.delta_text for c in chunks if c.delta_text]
    assert "".join(texts) == "hello"
    assert chunks[-1].finish_reason == "stop"  # 归一化：end_turn -> stop


def test_stream_reports_usage_on_final_chunk(monkeypatch, provider):
    final = SimpleNamespace(
        stop_reason="end_turn",
        content=[SimpleNamespace(type="text", text="hi")],
        usage=SimpleNamespace(input_tokens=7, output_tokens=9),
    )
    ctx = _FakeStreamCtx(texts=["hi"], final=final)
    adapter, _ = _make_adapter(monkeypatch, provider, response=None, stream_obj=ctx)
    chunks = list(adapter.stream([Message(role="user", content="x")]))
    assert chunks[-1].usage == {"input_tokens": 7, "output_tokens": 9}


def test_stream_populates_delta_tool_call(monkeypatch, provider):
    final = SimpleNamespace(
        stop_reason="tool_use",
        content=[
            SimpleNamespace(type="text", text="let me check"),
            SimpleNamespace(type="tool_use", id="tu_1", name="add",
                            input={"a": 1, "b": 2}),
        ],
        usage=SimpleNamespace(input_tokens=3, output_tokens=4),
    )
    ctx = _FakeStreamCtx(texts=["let me check"], final=final)
    adapter, _ = _make_adapter(monkeypatch, provider, response=None, stream_obj=ctx)
    chunks = list(adapter.stream([Message(role="user", content="x")]))
    tc_chunks = [c for c in chunks if c.delta_tool_call is not None]
    assert len(tc_chunks) == 1
    tc = tc_chunks[0].delta_tool_call
    assert tc.id == "tu_1"
    assert tc.name == "add"
    assert tc.arguments == {"a": 1, "b": 2}
    assert chunks[-1].finish_reason == "tool_use"


# ---------- _msgs_to_anthropic 边界 ----------

def test_empty_content_message_dropped(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([
        Message(role="user", content="hi"),
        Message(role="assistant", content=""),  # 空内容、无 tool_calls → 应被丢弃
        Message(role="user", content="again"),
    ])
    msgs = h["client"].messages.captured_payload["messages"]
    assert len(msgs) == 2
    assert msgs[0] == {"role": "user", "content": [{"type": "text", "text": "hi"}]}
    assert msgs[1] == {"role": "user", "content": [{"type": "text", "text": "again"}]}


def test_parallel_tool_results_coalesced(monkeypatch, provider):
    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    adapter.chat([
        Message(role="user", content="x"),
        Message(
            role="assistant",
            content="",
            tool_calls=[
                ToolCall(id="tu_1", name="add", arguments={"a": 1}),
                ToolCall(id="tu_2", name="sub", arguments={"b": 2}),
            ],
        ),
        Message(role="tool", tool_call_id="tu_1", content="r1"),
        Message(role="tool", tool_call_id="tu_2", content="r2"),
    ])
    msgs = h["client"].messages.captured_payload["messages"]
    # 两个并行 tool_result 合并为单条 user 消息
    tool_msgs = [m for m in msgs if m["role"] == "user"
                 and isinstance(m["content"], list)
                 and m["content"][0].get("type") == "tool_result"]
    assert len(tool_msgs) == 1
    blocks = tool_msgs[0]["content"]
    assert len(blocks) == 2
    assert blocks[0]["tool_use_id"] == "tu_1"
    assert blocks[0]["content"] == "r1"
    assert blocks[1]["tool_use_id"] == "tu_2"
    assert blocks[1]["content"] == "r2"


# ---------- ProviderError ----------

def test_chat_wraps_sdk_error_with_status_code(monkeypatch, provider):
    class _Boom(Exception):
        status_code = 401

    class _RaisingMessages:
        def create(self, **kwargs):
            raise _Boom("unauthorized")

    adapter, h = _make_adapter(monkeypatch, provider, response=_ok_response())
    h["client"].messages = _RaisingMessages()
    with pytest.raises(ProviderError) as ei:
        adapter.chat([Message(role="user", content="x")])
    assert ei.value.status_code == 401
    assert isinstance(ei.value.__cause__, _Boom)
    assert "Anthropic-compatible endpoint call failed" in str(ei.value)


def test_stream_wraps_sdk_error_with_status_code(monkeypatch, provider):
    class _Boom(Exception):
        status_code = 503

    class _RaisingMessages:
        def stream(self, **kwargs):
            raise _Boom("unavailable")

    adapter, h = _make_adapter(monkeypatch, provider, response=None)
    h["client"].messages = _RaisingMessages()
    with pytest.raises(ProviderError) as ei:
        list(adapter.stream([Message(role="user", content="x")]))
    assert ei.value.status_code == 503
    assert isinstance(ei.value.__cause__, _Boom)


def test_import_error_becomes_provider_error(monkeypatch, provider):
    import builtins

    real_import = builtins.__import__

    def _fake_import(name, *args, **kwargs):
        if name == "anthropic":
            raise ImportError("no anthropic")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", _fake_import)
    with pytest.raises(ProviderError) as ei:
        AnthropicCompatAdapter(provider, "m", {})
    assert isinstance(ei.value.__cause__, ImportError)
    assert "anthropic package is not installed" in str(ei.value)
