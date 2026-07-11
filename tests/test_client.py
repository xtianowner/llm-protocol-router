"""ChatClient 端到端 + make_adapter 分发 + Skill 路径"""
from __future__ import annotations

from pathlib import Path

import pytest

from llm_protocol_router import ChatClient, Message
from llm_protocol_router.adapters import (
    AnthropicCompatAdapter,
    OpenAICompatAdapter,
    make_adapter,
)
from llm_protocol_router.config import Config, ProviderSpec, RoleSpec
from llm_protocol_router.errors import UnsupportedProtocolError

# ---------- make_adapter 分发 ----------

class _DummyAdapter:
    pass


def _mk_role(protocol):
    p = ProviderSpec(
        name="p", protocol=protocol, base_url=None, api_key="k", extra_headers={}
    )
    return RoleSpec(name="r", provider=p, model="m", params={})


def test_make_adapter_openai(monkeypatch):
    # 拦截 OpenAI SDK 实例化
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    a = make_adapter(_mk_role("openai"))
    assert isinstance(a, OpenAICompatAdapter)


def test_make_adapter_anthropic(monkeypatch):
    import anthropic
    monkeypatch.setattr(anthropic, "Anthropic", lambda **kw: object())
    a = make_adapter(_mk_role("anthropic"))
    assert isinstance(a, AnthropicCompatAdapter)


def test_make_adapter_unsupported_protocol():
    # 我们绕过 ProviderSpec 的 __post_init__ 验证（不能直接用，因为它会先报错）
    # 直接构造一个伪 RoleSpec
    class FakeProv:
        protocol = "weird"

    class FakeRole:
        provider = FakeProv()
        model = "m"
        params = {}

    with pytest.raises(UnsupportedProtocolError):
        make_adapter(FakeRole())


# ---------- ChatClient 端到端 ----------

@pytest.fixture
def cfg_openai(monkeypatch):
    """build a Config 手工，避免 IO。"""
    p = ProviderSpec(
        name="p", protocol="openai", base_url=None, api_key="k", extra_headers={}
    )
    role = RoleSpec(name="fast", provider=p, model="m1", params={"temperature": 0.3})
    return Config(roles={"fast": role}, providers={"p": p})


@pytest.fixture
def cfg_anthropic():
    p = ProviderSpec(
        name="a", protocol="anthropic", base_url=None, api_key="k", extra_headers={}
    )
    role = RoleSpec(name="reasoning", provider=p, model="claude-x", params={})
    return Config(roles={"reasoning": role}, providers={"a": p})


def test_client_default_role_fast(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)  # 默认 fast
    assert c.model == "m1"
    assert c.protocol == "openai"


def test_client_explicit_role(monkeypatch, cfg_anthropic):
    import anthropic
    monkeypatch.setattr(anthropic, "Anthropic", lambda **kw: object())
    c = ChatClient(role="reasoning", config=cfg_anthropic)
    assert c.model == "claude-x"
    assert c.protocol == "anthropic"


def test_coerce_messages_dict(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)

    captured = {}

    def fake_chat(messages, *, tools=None, response_format=None, **kw):
        captured["messages"] = messages
        return "ok"

    c.adapter.chat = fake_chat  # 替掉
    c.chat([
        {"role": "user", "content": "u1"},
        {"role": "tool", "tool_call_id": "t1", "content": "r"},
    ])
    msgs = captured["messages"]
    assert all(isinstance(m, Message) for m in msgs)
    assert msgs[0].role == "user"
    assert msgs[0].content == "u1"
    assert msgs[1].role == "tool"
    assert msgs[1].tool_call_id == "t1"


def test_coerce_messages_dict_preserves_tool_calls(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)

    captured = {}

    def fake_chat(messages, *, tools=None, response_format=None, **kw):
        captured["messages"] = messages
        return "ok"

    c.adapter.chat = fake_chat
    c.chat([
        {"role": "user", "content": "x"},
        {
            "role": "assistant",
            "content": "",
            "tool_calls": [{"id": "tc1", "name": "f", "arguments": {"a": 1}}],
        },
        {"role": "tool", "tool_call_id": "tc1", "content": "ok"},
    ])
    msgs = captured["messages"]
    assert len(msgs[1].tool_calls) == 1
    tc = msgs[1].tool_calls[0]
    assert tc.id == "tc1"
    assert tc.name == "f"
    assert tc.arguments == {"a": 1}


def test_coerce_messages_invalid_tool_call_type(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)
    c.adapter.chat = lambda *a, **kw: None
    with pytest.raises(TypeError, match="tool_calls 元素"):
        c.chat([{"role": "assistant", "tool_calls": [123]}])


def test_coerce_messages_invalid_type(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)
    c.adapter.chat = lambda *a, **kw: None  # 不会调到
    with pytest.raises(TypeError, match="必须是 Message"):
        c.chat([123])  # type: ignore[list-item]


def test_client_passes_through_to_adapter(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)

    captured = {}

    def fake_chat(messages, *, tools=None, response_format=None, **kw):
        captured.update(messages=messages, tools=tools,
                        response_format=response_format, kw=kw)
        return "RESP"

    c.adapter.chat = fake_chat
    r = c.chat(
        [Message(role="user", content="x")],
        tools=None,
        response_format={"type": "json_object"},
        temperature=0.9,
    )
    assert r == "RESP"
    assert captured["response_format"] == {"type": "json_object"}
    assert captured["kw"] == {"temperature": 0.9}


def test_client_stream_pass_through(monkeypatch, cfg_openai):
    import openai
    monkeypatch.setattr(openai, "OpenAI", lambda **kw: object())
    c = ChatClient(config=cfg_openai)

    def fake_stream(messages, *, tools=None, **kw):
        yield from ["a", "b"]

    c.adapter.stream = fake_stream
    out = list(c.stream([{"role": "user", "content": "x"}]))
    assert out == ["a", "b"]


# ---------- Repo 结构完整性 ----------

REPO_ROOT = Path(__file__).resolve().parent.parent


def test_repo_layout_complete():
    """OSS repo 里所有引用文件齐全。"""
    required = [
        REPO_ROOT / "pyproject.toml",
        REPO_ROOT / "README.md",
        REPO_ROOT / "LICENSE",
        REPO_ROOT / "CHANGELOG.md",
        REPO_ROOT / "src" / "llm_protocol_router" / "templates" / ".env.example",
        REPO_ROOT / "src" / "llm_protocol_router" / "templates" / "models.yaml",
        REPO_ROOT / "examples" / "hello_ai.py",
        REPO_ROOT / "skills" / "llm-protocol-router" / "SKILL.md",
        REPO_ROOT / ".claude-plugin" / "plugin.json",
    ]
    missing = [str(p) for p in required if not p.exists()]
    assert not missing, f"repo 缺以下文件：{missing}"
