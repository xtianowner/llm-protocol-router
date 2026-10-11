"""probe / list_models：用假 opener，不出网。

错误码对照表读 conformance/probe-errors.json（与 Node 版共用）。
"""

from __future__ import annotations

import io
import json
import urllib.error
from pathlib import Path

import pytest

from llm_protocol_router import ConnectionCheckError, list_models, probe
from llm_protocol_router.config import ProviderSpec

TABLE = json.loads(
    (Path(__file__).resolve().parents[1] / "conformance" / "probe-errors.json").read_text(
        encoding="utf-8"
    )
)
KEY = "sk-test-secret-123"


class FakeResp:
    def __init__(self, body, status=200, ctype="application/json"):
        self._b = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.status = status
        self.headers = {"content-type": ctype}

    def read(self, n=-1):
        return self._b if n < 0 else self._b[:n]

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


def prov(api_type="chat_completions", base="https://api.example.com/v1", key=KEY):
    proto, api = {
        "chat_completions": ("openai", "chat_completions"),
        "responses": ("openai", "responses"),
        "anthropic": ("anthropic", "messages"),
    }[api_type]
    return ProviderSpec(
        name="p", protocol=proto, api=api, base_url=base, api_key=key, extra_headers={}
    )


def recorder(*responses):
    calls, queue = [], list(responses)

    def opener(req, timeout=None):
        calls.append(req)
        r = queue.pop(0) if len(queue) > 1 else queue[0]
        if isinstance(r, Exception):
            raise r
        return r

    return opener, calls


def http_error(status):
    return urllib.error.HTTPError("https://x", status, "err", {}, io.BytesIO(b"{}"))


OK = {
    "chat_completions": {"choices": [{"message": {"content": "OK"}}]},
    "responses": {"output": []},
    "anthropic": {"content": [{"type": "text", "text": "OK"}]},
}


@pytest.mark.parametrize(
    "t,suffix,header",
    [
        ("chat_completions", "/v1/chat/completions", "authorization"),
        ("responses", "/v1/responses", "authorization"),
        ("anthropic", "/v1/messages", "x-api-key"),
    ],
)
def test_probe_ok_hits_resolved_endpoint(t, suffix, header):
    base = "https://api.example.com" if t == "anthropic" else "https://api.example.com/v1"
    opener, calls = recorder(FakeResp(OK[t]))
    r = probe(prov(t, base), "m1", opener=opener)
    assert r.ok and r.endpoint == "https://api.example.com" + suffix
    assert calls[0].full_url == r.endpoint and calls[0].get_method() == "POST"
    assert KEY in " ".join(v for k, v in calls[0].header_items() if k.lower() == header)
    assert json.loads(calls[0].data)["model"] == "m1"


@pytest.mark.parametrize(
    "status,code",
    [(int(k), v) for k, v in TABLE["status_codes"].items()]
    + [(418, TABLE["default_4xx"]), (500, TABLE["default_5xx"])],
)
def test_status_to_code(status, code):
    opener, _ = recorder(http_error(status))
    with pytest.raises(ConnectionCheckError) as ei:
        probe(prov(), "m", opener=opener)
    assert ei.value.code == code and ei.value.status_code == status
    assert KEY not in str(ei.value)


def test_local_errors():
    with pytest.raises(ConnectionCheckError) as e:
        probe(prov(base="ftp://x.example.com"), "m")
    assert e.value.code == "no_endpoint"
    assert prov(base=None).endpoint() == "https://api.openai.com/v1/chat/completions"
    with pytest.raises(ConnectionCheckError) as e:
        probe(prov(key=""), "m")
    assert e.value.code == "no_key"
    with pytest.raises(ConnectionCheckError) as e:
        probe(prov(), " ")
    assert e.value.code == "no_model"
    opener, _ = recorder(urllib.error.URLError(OSError("refused")))
    with pytest.raises(ConnectionCheckError) as e:
        probe(prov(), "m", opener=opener)
    assert e.value.code == "unreachable"
    opener, _ = recorder(TimeoutError())
    with pytest.raises(ConnectionCheckError) as e:
        probe(prov(), "m", opener=opener)
    assert e.value.code == "timeout"
    for resp, code in [
        (FakeResp(b"<html>", ctype="text/html"), "not_json"),
        (FakeResp(b"{oops", ctype="application/json"), "bad_json"),
        (FakeResp({"x": 1}), "unexpected_shape"),
    ]:
        opener, _ = recorder(resp)
        with pytest.raises(ConnectionCheckError) as e:
            probe(prov(), "m", opener=opener)
        assert e.value.code == code


def test_probe_retries_with_max_completion_tokens():
    opener, calls = recorder(http_error(400), FakeResp(OK["chat_completions"]))
    assert probe(prov(), "m", opener=opener).ok
    assert "max_tokens" in json.loads(calls[0].data) and "max_completion_tokens" in json.loads(
        calls[1].data
    )


def test_list_models_openai_and_anthropic():
    body = {"data": [{"id": "b"}, {"id": "a"}, {"id": "a"}, {"id": 3}, {}]}
    opener, calls = recorder(FakeResp(body))
    assert list_models(prov(), opener=opener) == ["a", "b"]
    assert (
        calls[0].full_url == "https://api.example.com/v1/models" and calls[0].get_method() == "GET"
    )
    opener, calls = recorder(FakeResp(body))
    assert list_models(prov("anthropic", "https://api.example.com"), opener=opener) == ["a", "b"]
    assert calls[0].full_url == "https://api.example.com/v1/models?limit=1000"


def test_list_models_errors_and_cap():
    opener, _ = recorder(http_error(401))
    with pytest.raises(ConnectionCheckError) as e:
        list_models(prov(), opener=opener)
    assert e.value.code == "invalid_key"
    opener, _ = recorder(FakeResp({"nope": 1}))
    with pytest.raises(ConnectionCheckError) as e:
        list_models(prov(), opener=opener)
    assert e.value.code == "unexpected_shape"
    opener, _ = recorder(FakeResp({"data": [{"id": f"m{i:04d}"} for i in range(700)]}))
    assert len(list_models(prov(), opener=opener)) == 500


def test_redirect_is_not_followed():
    import http.server
    import threading

    from llm_protocol_router.check import _default_opener

    class H(http.server.BaseHTTPRequestHandler):
        hits = []

        def do_POST(self):
            H.hits.append(self.path)
            self.send_response(307)
            self.send_header("location", "http://127.0.0.1:1/evil")
            self.end_headers()

        def log_message(self, *a):
            pass

    srv = http.server.HTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        p = prov(base=f"http://127.0.0.1:{srv.server_port}/v1")
        with pytest.raises(ConnectionCheckError) as e:
            probe(p, "m", opener=_default_opener())
        assert e.value.code == "redirect_refused"
        assert H.hits == ["/v1/chat/completions"]
    finally:
        srv.shutdown()
