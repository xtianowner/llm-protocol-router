"""接口类型与最终请求地址（唯一实现）/ API type and final request URL (single implementation).

接口类型 / API type（models.yaml 的 provider.type）::

    chat_completions = protocol: openai,    api: chat_completions
    responses        = protocol: openai,    api: responses
    anthropic        = protocol: anthropic, api: messages

最终请求地址：router 把 base_url 原样交给官方 SDK，SDK 的拼法是：
  1. 主机名转小写，去掉协议默认端口（https 443 / http 80）；路径大小写原样；
  2. 路径末尾没有 / 就补一个（已有的不动，// 原样保留）；
  3. 接上固定后缀：chat_completions → chat/completions；responses → responses；
     anthropic → v1/messages。
**不会自动补 /v1**：OpenAI 两类要把 /v1 写进 base_url；
Anthropic 类自己会加 /v1，base_url 不要再带 /v1。
模型列表同样拼法，后缀 models（OpenAI 两类）/ v1/models（Anthropic）。

对拍样例 / conformance vectors: conformance/endpoints.json（Python 与 Node 版共用同一份）。
"""

from __future__ import annotations

from urllib.parse import urlsplit

API_TYPES = ("chat_completions", "responses", "anthropic")

# 接口类型 → (protocol, api)
TYPE_TO_PROTOCOL: dict[str, tuple[str, str]] = {
    "chat_completions": ("openai", "chat_completions"),
    "responses": ("openai", "responses"),
    "anthropic": ("anthropic", "messages"),
}
# 别名：部分上层应用使用 openai_chat / openai_responses 命名
_ALIASES = {"openai_chat": "chat_completions", "openai_responses": "responses"}

CHAT_SUFFIX = {
    "chat_completions": "chat/completions",
    "responses": "responses",
    "anthropic": "v1/messages",
}
MODELS_SUFFIX = {"chat_completions": "models", "responses": "models", "anthropic": "v1/models"}
DEFAULT_PORTS = {"http": 80, "https": 443}


def normalize_type(api_type: object) -> str | None:
    """把接口类型（含别名）规范成 API_TYPES 之一；不认识返回 None。"""
    t = str(api_type or "").strip().lower()
    t = _ALIASES.get(t, t)
    return t if t in API_TYPES else None


def type_of(protocol: object, api: object = None) -> str:
    """旧写法 protocol + api → 接口类型。api 缺省按 router 缺省（openai → chat_completions）。"""
    if str(protocol or "").strip().lower() == "anthropic":
        return "anthropic"
    return "responses" if str(api or "").strip().lower() == "responses" else "chat_completions"


def _base(base_url: object) -> str | None:
    text = str(base_url or "").strip()
    if not text or "?" in text or "#" in text:  # 查询串、# 片段（含只有一个 ? 或 #）一律不接受
        return None
    try:
        parts = urlsplit(text)
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower()
    if (
        scheme not in DEFAULT_PORTS
        or not host
        or parts.query
        or parts.fragment
        or parts.username
        or parts.password
    ):
        return None
    if ":" in host:  # IPv6 字面量
        host = f"[{host}]"
    netloc = host if port is None or port == DEFAULT_PORTS[scheme] else f"{host}:{port}"
    path = parts.path if parts.path.endswith("/") else parts.path + "/"
    return f"{scheme}://{netloc}{path}"


def resolve_endpoint(api_type: object, base_url: object, kind: str = "chat") -> str | None:
    """router 实际会请求的地址（唯一实现）。

    kind="chat"（默认）→ 对话地址；kind="models" → 模型列表地址。
    接口类型未知、或地址不合规（空、非 http(s)、带账号密码 / 查询串 / # 片段、端口非法）返回 None。
    """
    t = normalize_type(api_type)
    base = _base(base_url)
    if t is None or base is None:
        return None
    if kind == "chat":
        return base + CHAT_SUFFIX[t]
    if kind == "models":
        return base + MODELS_SUFFIX[t]
    raise ValueError(
        f"kind 只能是 'chat' 或 'models'，收到 {kind!r} / kind must be 'chat' or 'models'"
    )


def origin_of(base_url: object) -> tuple[str, str, int] | None:
    """(协议, 小写主机名, 端口)；没写端口按协议默认端口算；解析不了返回 None。"""
    text = str(base_url or "").strip()
    try:
        parts = urlsplit(text)
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    host = (parts.hostname or "").lower().rstrip(".")
    if scheme not in DEFAULT_PORTS or not host:
        return None
    return scheme, host, port if port is not None else DEFAULT_PORTS[scheme]


def requires_key_reentry(old_url: object, new_url: object) -> bool:
    """换了服务商地址是否必须重填密钥。

    协议、主机或端口变了 → True（旧密钥不能带去新主机）；只改路径 → False。
    两边任一解析不了一律返回 True（保守）。只在「已存过密钥」时才需要调用。
    """
    old, new = origin_of(old_url), origin_of(new_url)
    return not (old is not None and old == new)
