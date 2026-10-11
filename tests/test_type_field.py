"""provider.type（合成接口类型）、name、models；旧 protocol + api 写法兼容。"""

from __future__ import annotations

import pytest

from llm_protocol_router import ConfigError, load_config


def _cfg(tmp_path, monkeypatch, provider_yaml: str):
    monkeypatch.setenv("K", "test-key")
    (tmp_path / "models.yaml").write_text(
        f"providers:\n  p:\n{provider_yaml}\nroles:\n  reasoning:\n    provider: p\n    model: m\n",
        encoding="utf-8",
    )
    return load_config(tmp_path).providers["p"]


LEGACY_NEW = [
    (
        "    protocol: openai\n    api: chat_completions",
        "    type: chat_completions",
        "chat_completions",
    ),
    ("    protocol: openai", "    type: chat_completions", "chat_completions"),
    ("    protocol: openai\n    api: responses", "    type: responses", "responses"),
    ("    protocol: anthropic\n    api: messages", "    type: anthropic", "anthropic"),
    ("    protocol: anthropic", "    type: anthropic", "anthropic"),
]


@pytest.mark.parametrize("legacy,new,expected", LEGACY_NEW)
def test_legacy_and_new_resolve_identically(tmp_path, monkeypatch, legacy, new, expected):
    tail = "\n    base_url: https://api.example.com/v1\n    api_key_env: K"
    a = _cfg(tmp_path, monkeypatch, legacy + tail)
    b = _cfg(tmp_path, monkeypatch, new + tail)
    assert (a.protocol, a.api) == (b.protocol, b.api)
    assert a.api_type == b.api_type == expected
    assert a.endpoint() == b.endpoint()


def test_name_defaults_to_id_and_models(tmp_path, monkeypatch):
    p = _cfg(
        tmp_path,
        monkeypatch,
        "    type: responses\n    base_url: https://x.example.com/v1\n    api_key_env: K",
    )
    assert p.display_name == "p" and p.models == []
    p = _cfg(
        tmp_path,
        monkeypatch,
        "    name: 我的网关\n    type: responses\n"
        "    base_url: https://x.example.com/v1\n    api_key_env: K\n    models: [a, b]",
    )
    assert p.display_name == "我的网关" and p.models == ["a", "b"] and p.name == "p"
    assert p.endpoint() == "https://x.example.com/v1/responses"
    assert p.endpoint("models") == "https://x.example.com/v1/models"


def test_anthropic_endpoint_adds_v1(tmp_path, monkeypatch):
    p = _cfg(
        tmp_path,
        monkeypatch,
        "    type: anthropic\n    base_url: https://api.example.com\n    api_key_env: K",
    )
    assert p.endpoint() == "https://api.example.com/v1/messages"


@pytest.mark.parametrize(
    "body",
    [
        "    type: bogus\n    api_key_env: K",
        "    type: responses\n    protocol: anthropic\n    api_key_env: K",
        "    type: anthropic\n    api: responses\n    api_key_env: K",
        "    type: responses\n    api: chat_completions\n    api_key_env: K",
    ],
)
def test_invalid_or_conflicting_type(tmp_path, monkeypatch, body):
    with pytest.raises(ConfigError):
        _cfg(tmp_path, monkeypatch, body)


def test_type_consistent_with_redundant_legacy_fields(tmp_path, monkeypatch):
    p = _cfg(
        tmp_path,
        monkeypatch,
        "    type: responses\n    protocol: openai\n    api: responses\n    api_key_env: K",
    )
    assert p.api_type == "responses"


def test_models_must_be_string_list(tmp_path, monkeypatch):
    with pytest.raises(ConfigError):
        _cfg(tmp_path, monkeypatch, "    type: responses\n    api_key_env: K\n    models: {a: 1}")
