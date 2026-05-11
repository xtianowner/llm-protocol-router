"""OpenAI 兼容协议适配器：覆盖任何讲 /v1/chat/completions 的端点。

适用：OpenAI / Azure / DeepSeek / Qwen / Moonshot / OpenRouter / vLLM / Ollama / 自建 gateway 等。
"""
from __future__ import annotations

import json
from collections.abc import Iterator

from ..config import ProviderSpec
from ..errors import ProviderError
from ..types import ChatResponse, Message, StreamChunk, Tool, ToolCall
from .base import Adapter


class OpenAICompatAdapter(Adapter):

    def __init__(self, provider: ProviderSpec, model: str, params: dict):
        try:
            from openai import OpenAI
        except ImportError as e:
            raise ProviderError("openai 包未安装；pip install openai") from e

        self.provider = provider
        self.model = model
        self.default_params = params or {}
        self.client = OpenAI(
            api_key=provider.api_key,
            base_url=provider.base_url,
            default_headers=provider.extra_headers or None,
        )

    @staticmethod
    def _msgs_to_openai(messages: list[Message]) -> list[dict]:
        out: list[dict] = []
        for m in messages:
            if m.role == "tool":
                out.append(
                    {
                        "role": "tool",
                        "tool_call_id": m.tool_call_id,
                        "content": m.content,
                    }
                )
                continue
            d: dict = {"role": m.role, "content": m.content}
            if m.tool_calls:
                d["tool_calls"] = [
                    {
                        "id": tc.id,
                        "type": "function",
                        "function": {
                            "name": tc.name,
                            "arguments": json.dumps(tc.arguments, ensure_ascii=False),
                        },
                    }
                    for tc in m.tool_calls
                ]
                if not m.content:
                    d["content"] = None
            out.append(d)
        return out

    @staticmethod
    def _tools_to_openai(tools: list[Tool]) -> list[dict]:
        return [
            {
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                },
            }
            for t in tools
        ]

    def chat(
        self,
        messages: list[Message],
        *,
        tools: list[Tool] | None = None,
        response_format: dict | None = None,
        **kwargs,
    ) -> ChatResponse:
        payload: dict = {**self.default_params, **kwargs}
        payload["model"] = self.model
        payload["messages"] = self._msgs_to_openai(messages)
        if tools:
            payload["tools"] = self._tools_to_openai(tools)
        if response_format:
            payload["response_format"] = response_format

        try:
            resp = self.client.chat.completions.create(**payload)
        except Exception as e:
            raise ProviderError(f"OpenAI 兼容端点调用失败: {e}") from e

        choice = resp.choices[0]
        msg = choice.message
        tool_calls: list[ToolCall] = []
        if getattr(msg, "tool_calls", None):
            for tc in msg.tool_calls:
                try:
                    args = json.loads(tc.function.arguments or "{}")
                except json.JSONDecodeError:
                    args = {"_raw": tc.function.arguments}
                tool_calls.append(
                    ToolCall(id=tc.id, name=tc.function.name, arguments=args)
                )

        usage: dict = {}
        if getattr(resp, "usage", None):
            usage = {
                "input_tokens": resp.usage.prompt_tokens,
                "output_tokens": resp.usage.completion_tokens,
            }

        return ChatResponse(
            content=msg.content or "",
            tool_calls=tool_calls,
            finish_reason=choice.finish_reason or "stop",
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
        payload: dict = {**self.default_params, **kwargs}
        payload["model"] = self.model
        payload["messages"] = self._msgs_to_openai(messages)
        payload["stream"] = True
        if tools:
            payload["tools"] = self._tools_to_openai(tools)

        try:
            stream = self.client.chat.completions.create(**payload)
        except Exception as e:
            raise ProviderError(f"OpenAI 兼容端点 stream 失败: {e}") from e

        for ev in stream:
            if not ev.choices:
                continue
            ch = ev.choices[0]
            delta = ch.delta
            chunk = StreamChunk(raw=ev)
            if getattr(delta, "content", None):
                chunk.delta_text = delta.content
            if ch.finish_reason:
                chunk.finish_reason = ch.finish_reason
            yield chunk
