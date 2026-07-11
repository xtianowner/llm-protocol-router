"""统一类型定义：协议无关的消息 / 工具 / 响应抽象。"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

Role = Literal["system", "user", "assistant", "tool"]


@dataclass
class ToolCall:
    """模型请求调用一次工具。arguments 已解析为 dict。"""

    id: str
    name: str
    arguments: dict


@dataclass
class Tool:
    """工具定义。parameters 是 JSON Schema。"""

    name: str
    description: str
    parameters: dict


@dataclass
class Message:
    """统一消息。

    - 普通对话：role + content（str）
    - 模型发起工具调用：role="assistant"，tool_calls 非空
    - 回填工具结果：role="tool"，content 是结果文本，tool_call_id 对应模型那次 call.id
    """

    role: Role
    content: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str | None = None


@dataclass
class ChatResponse:
    """统一返回。"""

    content: str
    tool_calls: list[ToolCall] = field(default_factory=list)
    finish_reason: str = "stop"  # stop | tool_use | length | content_filter | other
    usage: dict = field(default_factory=dict)  # input_tokens / output_tokens
    raw: Any = None  # 原始响应对象，debug 用


@dataclass
class StreamChunk:
    """流式增量片段。"""

    delta_text: str = ""
    delta_tool_call: ToolCall | None = None
    finish_reason: str | None = None
    usage: dict = field(default_factory=dict)  # input_tokens / output_tokens
    raw: Any = None
