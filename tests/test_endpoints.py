"""resolve_endpoint / requires_key_reentry：读 conformance/endpoints.json（与 Node 版共用）。"""

import json
from pathlib import Path

import httpx
import pytest

from llm_protocol_router import requires_key_reentry, resolve_endpoint
from llm_protocol_router.adapters import make_adapter
from llm_protocol_router.config import ProviderSpec, RoleSpec
from llm_protocol_router.types import Message

DATA = json.loads(
    (Path(__file__).resolve().parents[1] / "conformance" / "endpoints.json").read_text(
        encoding="utf-8"
    )
)
PROTO = {
    "chat_completions": ("openai", "chat_completions"),
    "responses": ("openai", "responses"),
    "anthropic": ("anthropic", "messages"),
}


@pytest.mark.parametrize("case", DATA["cases"], ids=lambda c: f"{c['type']}|{c['baseUrl']}")
def test_chat_endpoint(case):
    assert resolve_endpoint(case["type"], case["baseUrl"]) == case["expect"]


@pytest.mark.parametrize("case", DATA["models_cases"], ids=lambda c: f"{c['type']}|{c['baseUrl']}")
def test_models_endpoint(case):
    assert resolve_endpoint(case["type"], case["baseUrl"], "models") == case["expect"]


@pytest.mark.parametrize("case", DATA["key_reentry_cases"], ids=lambda c: c["note"])
def test_key_reentry(case):
    assert requires_key_reentry(case["old"], case["new"]) is case["expect"]


def test_unknown_type_and_aliases():
    assert resolve_endpoint("nope", "https://a.example.com") is None
    assert (
        resolve_endpoint("openai_chat", "https://a.example.com/v1")
        == "https://a.example.com/v1/chat/completions"
    )
    assert (
        resolve_endpoint("openai_responses", "https://a.example.com/v1")
        == "https://a.example.com/v1/responses"
    )
    with pytest.raises(ValueError):
        resolve_endpoint("responses", "https://a.example.com", "weird")


def _sdk_url(api_type: str, base_url: str) -> str:
    """按 router 同样的方式建适配器，用 MockTransport 截下官方 SDK 真实发出的请求地址（不出网）。"""
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(400, json={"error": {"message": "probe"}})

    protocol, api = PROTO[api_type]
    provider = ProviderSpec(
        name="probe",
        protocol=protocol,
        api=api,
        base_url=base_url.strip(),
        api_key="probe-key",
        extra_headers={},
    )
    adapter = make_adapter(
        RoleSpec(name="probe", provider=provider, model="m", params={"max_tokens": 8})
    )
    adapter.client._client = httpx.Client(transport=httpx.MockTransport(handler))
    try:
        adapter.chat([Message(role="user", content="hi")])
    except Exception:  # noqa: BLE001 —— 400 是故意的
        pass
    assert seen, "没截到请求"
    return seen[0]


@pytest.mark.parametrize(
    "case", [c for c in DATA["cases"] if c["expect"]], ids=lambda c: f"{c['type']}|{c['baseUrl']}"
)
def test_matches_real_sdk(case, monkeypatch):
    """对拍样例与真实官方 SDK 的实际请求地址逐字一致。

    router 升级、SDK 升级后这里会第一时间报警。
    """
    monkeypatch.delenv("OPENAI_BASE_URL", raising=False)
    monkeypatch.delenv("ANTHROPIC_BASE_URL", raising=False)
    assert _sdk_url(case["type"], case["baseUrl"]) == case["expect"]
