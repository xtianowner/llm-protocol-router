"""连通性检测：probe（发一次最小请求）与 list_models（拉模型列表）。

只用标准库 urllib，不经官方 SDK，目的是让「检测的地址」与 resolve_endpoint 完全一致，
并且**带密钥的请求绝不跟随重定向**（urllib 默认跟随会把 Authorization / x-api-key 原样带去新地址）。
错误一律翻译成人话 + 稳定的错误码（ConnectionCheckError.code），上层页面可直接展示 message。
密钥不会出现在任何异常信息里。
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass

from .config import ProviderSpec
from .errors import ProviderError

USER_AGENT = "llm-protocol-router"
MAX_LISTED_MODELS = 500
MODELS_RESPONSE_MAX_BYTES = 2 * 1024 * 1024
PROBE_RESPONSE_MAX_BYTES = 32 * 1024
ANTHROPIC_VERSION = "2023-06-01"

STATUS_CODES: dict[int, str] = {
    301: "redirect_refused",
    302: "redirect_refused",
    303: "redirect_refused",
    307: "redirect_refused",
    308: "redirect_refused",
    400: "bad_request",
    401: "invalid_key",
    403: "forbidden",
    404: "not_found",
    408: "timeout",
    429: "rate_limited",
    502: "bad_gateway",
    503: "upstream_unavailable",
    504: "timeout",
}

MESSAGES: dict[str, str] = {
    "no_endpoint": (
        "请先填好 API 地址（http(s)://…，不能带账号密码、?查询串或 #片段） / "
        "Fill in a valid API base URL first"
    ),
    "no_key": "还没填 API 密钥 / The API key is not set",
    "no_model": "请先选一个模型 / Pick a model first",
    "unreachable": (
        "连不上：请检查 API 地址和网络 / "
        "Cannot connect: check the base URL and your network"
    ),
    "timeout": "服务商响应超时 / The provider timed out",
    "redirect_refused": (
        "服务商要求跳转到别的地址；为了不把密钥带过去没有跟随，"
        "请把 API 地址改成跳转后的地址 / "
        "The provider redirected; not followed so the key is not sent elsewhere. "
        "Update the base URL"
    ),
    "bad_request": (
        "服务商拒绝了请求：多半是模型 ID 或参数不对 / "
        "The provider rejected the request: check the model ID"
    ),
    "invalid_key": "API 密钥无效或没填 / The API key is invalid or missing",
    "forbidden": (
        "API 密钥没有访问这个模型的权限 / "
        "The key has no access to this model"
    ),
    "not_found": (
        "地址或模型 ID 不对（看看预览地址是否正确） / "
        "Wrong URL or model ID (check the endpoint preview)"
    ),
    "rate_limited": "请求太频繁或额度不足 / Rate limited or out of quota",
    "bad_gateway": (
        "服务商上游拒绝访问，可能是模型没开通或密钥没权限 / "
        "Upstream refused: model not enabled or key lacks access"
    ),
    "upstream_unavailable": "服务商暂时不可用 / The provider is temporarily unavailable",
    "upstream_error": "服务商内部错误 / The provider returned a server error",
    "http_error": "请检查地址、模型 ID 或 API 密钥 / Check the URL, model ID or API key",
    "not_json": (
        "返回的不是 JSON：多半是地址不对，看看预览地址 / "
        "Response is not JSON: the URL is probably wrong"
    ),
    "bad_json": (
        "返回的 JSON 解析不了，请检查服务商接口 / "
        "Response JSON could not be parsed"
    ),
    "unexpected_shape": (
        "返回的内容不像这种接口类型的响应，请检查接口类型和模型 ID / "
        "Response does not look like this API type"
    ),
    "too_large": "返回内容太大，没有读完 / Response too large",
}


class ConnectionCheckError(ProviderError):
    """probe / list_models 失败。

    code 是稳定错误码，message 是给人看的中英文说明，
    status_code 是服务商回的 HTTP 状态（可能为 None）。
    """

    def __init__(self, code: str, status_code: int | None = None):
        text = MESSAGES.get(code, code)
        if status_code:
            text = f"HTTP {status_code}：{text}"
        super().__init__(text, status_code=status_code)
        self.code = code
        self.message = text


def code_for_status(status: int) -> str:
    if status in STATUS_CODES:
        return STATUS_CODES[status]
    if 400 <= status < 500:
        return "http_error"
    return "upstream_error"


@dataclass
class ProbeResult:
    ok: bool
    provider: str
    model: str
    latency_ms: int
    status: int | None
    endpoint: str


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):  # noqa: D401
        return None  # → urllib 抛 HTTPError(3xx)


def _default_opener() -> Callable:
    return urllib.request.build_opener(_NoRedirect).open


def _headers(provider: ProviderSpec, *, json_body: bool) -> dict:
    h = {"user-agent": USER_AGENT, "accept": "application/json"}
    if provider.api_type == "anthropic":
        h["x-api-key"] = provider.api_key
        h["anthropic-version"] = ANTHROPIC_VERSION
    else:
        h["authorization"] = f"Bearer {provider.api_key}"
    if json_body:
        h["content-type"] = "application/json"
    h.update(
        {
            str(k).lower(): str(v)
            for k, v in (provider.extra_headers or {}).items()
            if str(k).lower() not in h
        }
    )
    return h


def _request(
    opener: Callable, req: urllib.request.Request, timeout: float, max_bytes: int
) -> tuple[int, str, bytes]:
    """返回 (status, content_type, body)；失败统一抛 ConnectionCheckError。"""
    try:
        with opener(req, timeout=timeout) as resp:
            body = resp.read(max_bytes + 1)
            return int(resp.status), resp.headers.get("content-type", "").lower(), body
    except urllib.error.HTTPError as e:
        raise ConnectionCheckError(code_for_status(int(e.code)), int(e.code)) from None
    except TimeoutError:
        raise ConnectionCheckError("timeout") from None
    except urllib.error.URLError as e:
        if isinstance(getattr(e, "reason", None), TimeoutError):
            raise ConnectionCheckError("timeout") from None
        raise ConnectionCheckError("unreachable") from None
    except OSError:
        raise ConnectionCheckError("unreachable") from None


def _probe_body(api_type: str, model: str, *, completion_key: str = "max_tokens") -> dict:
    if api_type == "responses":
        return {
            "model": model,
            "input": [{"role": "user", "content": "Reply with OK."}],
            "max_output_tokens": 16,
        }
    body = {"model": model, "messages": [{"role": "user", "content": "Reply with OK."}]}
    body["max_tokens" if api_type == "anthropic" else completion_key] = (
        8 if api_type == "anthropic" else 16
    )
    return body


def _shape_ok(api_type: str, data: object) -> bool:
    if not isinstance(data, dict):
        return False
    if api_type == "responses":
        return isinstance(data.get("output"), list)
    if api_type == "chat_completions":
        return isinstance(data.get("choices"), list) and bool(data["choices"])
    return isinstance(data.get("content"), list)


def probe(
    provider: ProviderSpec,
    model: str,
    *,
    timeout: float = 15.0,
    opener: Callable | None = None,
) -> ProbeResult:
    """用指定模型向最终请求地址发一次最小请求（几个 token）。

    成功返回 ProbeResult；失败抛 ConnectionCheckError（带 .code）。

    OpenAI 新模型（o 系列 / gpt-5 等）不认 max_tokens 时，自动改用 max_completion_tokens 重试一次。
    """
    api_type = provider.api_type
    endpoint = provider.endpoint("chat")
    if not endpoint:
        raise ConnectionCheckError("no_endpoint")
    if not (model or "").strip():
        raise ConnectionCheckError("no_model")
    if not provider.api_key:
        raise ConnectionCheckError("no_key")
    send = opener or _default_opener()
    started = time.monotonic()

    def post(body: dict) -> tuple[int, str, bytes]:
        req = urllib.request.Request(
            endpoint,
            data=json.dumps(body).encode("utf-8"),
            headers=_headers(provider, json_body=True),
            method="POST",
        )
        return _request(send, req, timeout, PROBE_RESPONSE_MAX_BYTES)

    try:
        status, ctype, raw = post(_probe_body(api_type, model.strip()))
    except ConnectionCheckError as e:
        if e.code == "bad_request" and api_type == "chat_completions":
            status, ctype, raw = post(
                _probe_body(api_type, model.strip(), completion_key="max_completion_tokens")
            )
        else:
            raise
    if "json" not in ctype:
        raise ConnectionCheckError("not_json")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        raise ConnectionCheckError("bad_json") from None
    if not _shape_ok(api_type, data):
        raise ConnectionCheckError("unexpected_shape")
    return ProbeResult(
        True,
        provider.name,
        model.strip(),
        round((time.monotonic() - started) * 1000),
        status,
        endpoint,
    )


def list_models(
    provider: ProviderSpec, *, timeout: float = 15.0, opener: Callable | None = None
) -> list[str]:
    """从服务商拉模型 ID 列表（去重、排序、最多 500 个）。

    OpenAI 两类：GET {base}/models；Anthropic：GET {base}/v1/models?limit=1000。
    失败抛 ConnectionCheckError。
    """
    url = provider.endpoint("models")
    if not url:
        raise ConnectionCheckError("no_endpoint")
    if not provider.api_key:
        raise ConnectionCheckError("no_key")
    if provider.api_type == "anthropic":
        url += "?limit=1000"
    req = urllib.request.Request(url, headers=_headers(provider, json_body=False), method="GET")
    _, _, raw = _request(opener or _default_opener(), req, timeout, MODELS_RESPONSE_MAX_BYTES)
    if len(raw) > MODELS_RESPONSE_MAX_BYTES:
        raise ConnectionCheckError("too_large")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeError, json.JSONDecodeError):
        raise ConnectionCheckError("not_json") from None
    entries = data.get("data") if isinstance(data, dict) else None
    if not isinstance(entries, list):
        raise ConnectionCheckError("unexpected_shape")
    ids = {
        e["id"].strip()
        for e in entries
        if isinstance(e, dict) and isinstance(e.get("id"), str) and e["id"].strip()
    }
    return sorted(ids)[:MAX_LISTED_MODELS]
