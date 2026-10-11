"""llm_protocol_router：协议无关的 AI 模型客户端。

代码只引角色名（reasoning / fast / ...），模型选择交给 models.yaml。
统一接口下挂三个适配器：OpenAI Responses / OpenAI Chat Completions / Anthropic Messages。
"""
from .check import ConnectionCheckError, ProbeResult, list_models, probe
from .client import ChatClient
from .config import Config, ProviderSpec, RoleSpec, load_config
from .endpoints import API_TYPES, origin_of, requires_key_reentry, resolve_endpoint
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
    "ConnectionCheckError",
    "ProbeResult",
    "probe",
    "list_models",
    "resolve_endpoint",
    "requires_key_reentry",
    "origin_of",
    "API_TYPES",
]

__version__ = "0.4.0"
