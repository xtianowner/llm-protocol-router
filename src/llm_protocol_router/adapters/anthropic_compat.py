"""Anthropic Messages 兼容协议适配器：覆盖任何讲 /v1/messages 的端点。

适用：Anthropic 官方 / AWS Bedrock / GCP Vertex / OpenRouter /
智谱 / Moonshot 的 Anthropic 兼容端点 / vLLM 兼容模式等。
"""
from __future__ import annotations

from collections.abc import Iterator

from ..config import ProviderSpec
from ..errors import ProviderError
from ..types import ChatResponse, Message, StreamChunk, Tool, ToolCall
from .base import Adapter

_DEFAULT_MAX_TOKENS = 1024

# finish_reason 归一化映射（统一词表：stop | tool_use | length | content_filter | other）
_FINISH_REASON_MAP = {
    "end_turn": "stop",
    "max_tokens": "length",
    "stop_sequence": "stop",
    "tool_use": "tool_use",
    "refusal": "content_filter",
    "pause_turn": "other",
}


def _normalize_finish_reason(raw: str | None) -> str:
    return _FINISH_REASON_MAP.get(raw, "other")


class AnthropicCompatAdapter(Adapter):

    def __init__(self, provider: ProviderSpec, model: str, params: dict):
        try:
            from anthropic import Anthropic
        except ImportError as e:
            raise ProviderError(
                "anthropic 包未安装；pip install anthropic / "
                "anthropic package is not installed; run pip install anthropic"
            ) from e

        self.provider = provider
        self.model = model
        self.default_params = params or {}
        self.client = Anthropic(
            api_key=provider.api_key,
            base_url=provider.base_url,
            default_headers=provider.extra_headers or None,
        )

    @staticmethod
    def _split_system(messages: list[Message]) -> tuple[str | None, list[Message]]:
        """Anthropic 把 system 抽到顶层，不放在 messages 数组里。"""
        sys_parts: list[str] = []
        rest: list[Message] = []
        for m in messages:
            if m.role == "system":
                if m.content:
                    sys_parts.append(m.content)
            else:
                rest.append(m)
        system = "\n\n".join(sys_parts) if sys_parts else None
        return system, rest

    @staticmethod
    def _msgs_to_anthropic(messages: list[Message]) -> list[dict]:
        out: list[dict] = []
        # 累积连续的 role=="tool" 消息，合并到一条 user 消息里（支持并行 tool_result）
        tool_buf: list[dict] = []

        def _flush_tools() -> None:
            if tool_buf:
                out.append({"role": "user", "content": list(tool_buf)})
                tool_buf.clear()

        for m in messages:
            if m.role == "tool":
                # 暂存，遇到下一条非 tool 消息或列表末尾时再 flush 为单条 user 消息
                tool_buf.append(
                    {
                        "type": "tool_result",
                        "tool_use_id": m.tool_call_id,
                        "content": m.content,
                    }
                )
                continue

            _flush_tools()

            blocks: list[dict] = []
            if m.content:
                blocks.append({"type": "text", "text": m.content})
            for tc in m.tool_calls:
                blocks.append(
                    {
                        "type": "tool_use",
                        "id": tc.id,
                        "name": tc.name,
                        "input": tc.arguments,
                    }
                )
            # 空内容消息（既无 content 又无 tool_calls）会让 API 400，直接丢弃
            if not blocks:
                continue
            out.append({"role": m.role, "content": blocks})

        _flush_tools()
        return out

    @staticmethod
    def _tools_to_anthropic(tools: list[Tool]) -> list[dict]:
        return [
            {
                "name": t.name,
                "description": t.description,
                "input_schema": t.parameters,
            }
            for t in tools
        ]

    def chat(
        self,
        messages: list[Message],
        *,
        tools: list[Tool] | None = None,
        response_format: dict | None = None,  # 该协议不支持 JSON mode；忽略
        **kwargs,
    ) -> ChatResponse:
        system, rest = self._split_system(messages)
        payload: dict = {**self.default_params, **kwargs}
        payload.setdefault("max_tokens", _DEFAULT_MAX_TOKENS)
        payload["model"] = self.model
        payload["messages"] = self._msgs_to_anthropic(rest)
        if system:
            payload["system"] = system
        if tools:
            payload["tools"] = self._tools_to_anthropic(tools)

        try:
            resp = self.client.messages.create(**payload)
        except Exception as e:
            err = ProviderError(
                f"Anthropic 兼容端点调用失败 / Anthropic-compatible endpoint call failed: {e}"
            )
            err.status_code = getattr(e, "status_code", None)
            raise err from e

        text_parts: list[str] = []
        tool_calls: list[ToolCall] = []
        for block in resp.content:
            btype = getattr(block, "type", None)
            if btype == "text":
                text_parts.append(block.text)
            elif btype == "tool_use":
                tool_calls.append(
                    ToolCall(
                        id=block.id,
                        name=block.name,
                        arguments=dict(block.input or {}),
                    )
                )

        usage = {
            "input_tokens": getattr(resp.usage, "input_tokens", 0),
            "output_tokens": getattr(resp.usage, "output_tokens", 0),
        }

        return ChatResponse(
            content="".join(text_parts),
            tool_calls=tool_calls,
            finish_reason=_normalize_finish_reason(resp.stop_reason),
            usage=usage,
            raw=resp,
        )

    def stream(
        self,
        messages: list[Message],
        *,
        tools: list[Tool] | None = None,
        **kwargs,
    ) -> Iterator[StreamChunk]:
        system, rest = self._split_system(messages)
        payload: dict = {**self.default_params, **kwargs}
        payload.setdefault("max_tokens", _DEFAULT_MAX_TOKENS)
        payload["model"] = self.model
        payload["messages"] = self._msgs_to_anthropic(rest)
        if system:
            payload["system"] = system
        if tools:
            payload["tools"] = self._tools_to_anthropic(tools)

        try:
            with self.client.messages.stream(**payload) as s:
                for text in s.text_stream:
                    yield StreamChunk(delta_text=text)
                final = s.get_final_message()
                # 文本流结束后，从终态消息里取出 tool_use 块
                for block in final.content:
                    if getattr(block, "type", None) == "tool_use":
                        yield StreamChunk(
                            delta_tool_call=ToolCall(
                                id=block.id,
                                name=block.name,
                                arguments=dict(block.input or {}),
                            )
                        )
                usage = {
                    "input_tokens": getattr(final.usage, "input_tokens", 0),
                    "output_tokens": getattr(final.usage, "output_tokens", 0),
                }
                yield StreamChunk(
                    finish_reason=_normalize_finish_reason(final.stop_reason),
                    usage=usage,
                    raw=final,
                )
        except Exception as e:
            err = ProviderError(
                f"Anthropic 兼容端点 stream 失败 / Anthropic-compatible endpoint stream failed: {e}"
            )
            err.status_code = getattr(e, "status_code", None)
            raise err from e
