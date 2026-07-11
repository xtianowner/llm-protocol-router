"""ChatClient：项目代码的唯一入口。"""
from __future__ import annotations

from collections.abc import Iterator

from .adapters import Adapter, make_adapter
from .config import Config, load_config
from .errors import ConfigError
from .types import ChatResponse, Message, StreamChunk, Tool, ToolCall


class ChatClient:
    """统一聊天客户端。

    代码层只认角色名（如 "reasoning" / "fast"），底层协议+模型由 models.yaml 决定。
    切换模型 = 改 yaml 一行，代码不动。
    """

    def __init__(
        self,
        role: str = "fast",
        *,
        config: Config | None = None,
        project_root: str = ".",
    ):
        self.config = config or load_config(project_root)
        self.role_spec = self.config.role(role)
        # 环境类配置缺口在此按角色抛出（加载期只记录）：只有实际用到的 provider 才校验
        if self.role_spec.provider.config_error:
            raise ConfigError(
                f"角色 {role!r} 不可用：{self.role_spec.provider.config_error}"
            )
        self.adapter: Adapter = make_adapter(self.role_spec)

    @property
    def model(self) -> str:
        return self.role_spec.model

    @property
    def protocol(self) -> str:
        return self.role_spec.provider.protocol

    def chat(
        self,
        messages: list[Message] | list[dict],
        *,
        tools: list[Tool] | None = None,
        response_format: dict | None = None,
        **kwargs,
    ) -> ChatResponse:
        return self.adapter.chat(
            _coerce_messages(messages),
            tools=tools,
            response_format=response_format,
            **kwargs,
        )

    def stream(
        self,
        messages: list[Message] | list[dict],
        *,
        tools: list[Tool] | None = None,
        **kwargs,
    ) -> Iterator[StreamChunk]:
        return self.adapter.stream(
            _coerce_messages(messages),
            tools=tools,
            **kwargs,
        )


def _coerce_messages(
    messages: list[Message] | list[dict],
) -> list[Message]:
    """允许传 dict 列表，自动转 Message。"""
    out: list[Message] = []
    for m in messages:
        if isinstance(m, Message):
            out.append(m)
            continue
        if isinstance(m, dict):
            raw_tcs = m.get("tool_calls") or []
            tool_calls: list[ToolCall] = []
            for tc in raw_tcs:
                if isinstance(tc, ToolCall):
                    tool_calls.append(tc)
                elif isinstance(tc, dict):
                    tool_calls.append(
                        ToolCall(
                            id=tc["id"],
                            name=tc["name"],
                            arguments=tc.get("arguments") or {},
                        )
                    )
                else:
                    raise TypeError(
                        f"tool_calls 元素必须是 ToolCall 或 dict，收到 {type(tc).__name__} / "
                        f"tool_calls items must be ToolCall or dict, got {type(tc).__name__}"
                    )
            out.append(
                Message(
                    role=m["role"],
                    content=m.get("content", "") or "",
                    tool_calls=tool_calls,
                    tool_call_id=m.get("tool_call_id"),
                )
            )
            continue
        raise TypeError(
            f"消息必须是 Message 或 dict，收到 {type(m).__name__} / "
            f"message must be Message or dict, got {type(m).__name__}"
        )
    return out
