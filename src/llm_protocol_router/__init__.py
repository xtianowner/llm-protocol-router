"""llm_protocol_router：协议无关的 AI 模型客户端。

代码只引角色名（reasoning / fast / ...），模型选择交给 models.yaml。
统一接口下挂两个协议适配器：OpenAI 兼容 / Anthropic Messages 兼容。
"""
from .client import ChatClient
from .config import Config, ProviderSpec, RoleSpec, load_config
from .errors import (
    AIClientError,
    ConfigError,
    MissingEnvVarError,
    ProviderError,
    UnsupportedProtocolError,
)
from .types import ChatResponse, Message, StreamChunk, Tool, ToolCall

__all__ = [
    "ChatClient",
    "Config",
    "ProviderSpec",
    "RoleSpec",
    "load_config",
    "Message",
    "Tool",
    "ToolCall",
    "ChatResponse",
    "StreamChunk",
    "AIClientError",
    "ConfigError",
    "MissingEnvVarError",
    "ProviderError",
    "UnsupportedProtocolError",
]

__version__ = "0.2.0"
