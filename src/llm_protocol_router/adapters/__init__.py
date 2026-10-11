"""按协议分发适配器。"""
from ..config import RoleSpec
from ..errors import UnsupportedProtocolError
from .anthropic_compat import AnthropicCompatAdapter
from .base import Adapter
from .openai_compat import OpenAICompatAdapter, OpenAIResponsesAdapter

__all__ = [
    "Adapter",
    "OpenAICompatAdapter",
    "OpenAIResponsesAdapter",
    "AnthropicCompatAdapter",
    "make_adapter",
]


def make_adapter(role: RoleSpec) -> Adapter:
    """根据角色绑定的 provider 协议，创建对应 adapter。"""
    proto = role.provider.protocol
    if proto == "openai":
        if role.provider.api == "responses":
            return OpenAIResponsesAdapter(role.provider, role.model, role.params)
        return OpenAICompatAdapter(role.provider, role.model, role.params)
    if proto == "anthropic":
        return AnthropicCompatAdapter(role.provider, role.model, role.params)
    raise UnsupportedProtocolError(
        f"未知协议 {proto!r} / Unknown or unsupported protocol {proto!r}"
    )
