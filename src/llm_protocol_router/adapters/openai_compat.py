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

# finish_reason 归一化映射（统一词表：stop | tool_use | length | content_filter | other）
_FINISH_REASON_MAP = {
    "stop": "stop",
    "length": "length",
    "tool_calls": "tool_use",
    "content_filter": "content_filter",
    "function_call": "tool_use",
}


def _normalize_finish_reason(raw: str | None) -> str:
    return _FINISH_REASON_MAP.get(raw, "other")


class OpenAICompatAdapter(Adapter):
    def __init__(self, provider: ProviderSpec, model: str, params: dict):
        try:
            from openai import OpenAI
        except ImportError as e:
            raise ProviderError(
                "openai 包未安装；pip install openai / "
                "openai package is not installed; run pip install openai"
            ) from e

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
            err = ProviderError(
                f"OpenAI 兼容端点调用失败 / OpenAI-compatible endpoint call failed: {e}"
            )
            err.status_code = getattr(e, "status_code", None)
            raise err from e

        choice = resp.choices[0]
        msg = choice.message
        tool_calls: list[ToolCall] = []
        if getattr(msg, "tool_calls", None):
            for tc in msg.tool_calls:
                try:
                    args = json.loads(tc.function.arguments or "{}")
                except json.JSONDecodeError:
                    args = {"_raw": tc.function.arguments}
                tool_calls.append(ToolCall(id=tc.id, name=tc.function.name, arguments=args))

        usage: dict = {}
        if getattr(resp, "usage", None):
            usage = {
                "input_tokens": resp.usage.prompt_tokens,
                "output_tokens": resp.usage.completion_tokens,
            }

        return ChatResponse(
            content=msg.content or "",
            tool_calls=tool_calls,
            finish_reason=_normalize_finish_reason(choice.finish_reason),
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
        payload["stream_options"] = {"include_usage": True}
        if tools:
            payload["tools"] = self._tools_to_openai(tools)

        try:
            stream = self.client.chat.completions.create(**payload)
        except Exception as e:
            err = ProviderError(
                f"OpenAI 兼容端点 stream 失败 / OpenAI-compatible endpoint stream failed: {e}"
            )
            err.status_code = getattr(e, "status_code", None)
            raise err from e

        # 按 index 累积 streamed tool_call 片段
        tool_acc: dict[int, dict] = {}
        finish_reason: str | None = None

        for ev in stream:
            # 携带 usage 的末帧 choices 为空，必须在 `if not ev.choices` 之前处理
            usage_obj = getattr(ev, "usage", None)
            if usage_obj:
                usage = {
                    "input_tokens": usage_obj.prompt_tokens,
                    "output_tokens": usage_obj.completion_tokens,
                }
                yield from self._flush_stream_tool_calls(tool_acc)
                tool_acc = {}
                yield StreamChunk(
                    finish_reason=(
                        _normalize_finish_reason(finish_reason) if finish_reason else None
                    ),
                    usage=usage,
                    raw=ev,
                )
                continue

            if not ev.choices:
                continue
            ch = ev.choices[0]
            delta = ch.delta
            chunk = StreamChunk(raw=ev)
            if getattr(delta, "content", None):
                chunk.delta_text = delta.content
            # 累积 tool_call 片段（delta.tool_calls 每项带 .index/.id/.function.*）
            for tc in getattr(delta, "tool_calls", None) or []:
                acc = tool_acc.setdefault(tc.index, {"id": None, "name": None, "arguments": ""})
                if getattr(tc, "id", None):
                    acc["id"] = tc.id
                fn = getattr(tc, "function", None)
                if fn is not None:
                    if getattr(fn, "name", None):
                        acc["name"] = fn.name
                    if getattr(fn, "arguments", None):
                        acc["arguments"] += fn.arguments
            if ch.finish_reason:
                finish_reason = ch.finish_reason
                # 完成时刷出已组装好的 tool_call，并归一化 finish_reason
                yield from self._flush_stream_tool_calls(tool_acc)
                tool_acc = {}
                chunk.finish_reason = _normalize_finish_reason(ch.finish_reason)
            if chunk.delta_text or chunk.finish_reason:
                yield chunk

    @staticmethod
    def _flush_stream_tool_calls(tool_acc: dict[int, dict]) -> Iterator[StreamChunk]:
        for idx in sorted(tool_acc):
            acc = tool_acc[idx]
            raw_args = acc["arguments"]
            try:
                args = json.loads(raw_args or "{}")
            except json.JSONDecodeError:
                args = {"_raw": raw_args}
            yield StreamChunk(
                delta_tool_call=ToolCall(id=acc["id"], name=acc["name"], arguments=args)
            )


class OpenAIResponsesAdapter(Adapter):
    """OpenAI Responses API 适配器（/v1/responses）。"""

    def __init__(self, provider: ProviderSpec, model: str, params: dict):
        try:
            from openai import OpenAI
        except ImportError as e:
            raise ProviderError("openai 包未安装；请运行 pip install openai") from e
        self.provider = provider
        self.model = model
        self.default_params = params or {}
        self.client = OpenAI(
            api_key=provider.api_key,
            base_url=provider.base_url,
            default_headers=provider.extra_headers or None,
        )

    @staticmethod
    def _input(messages: list[Message]) -> list[dict]:
        out: list[dict] = []
        for message in messages:
            if message.role == "tool":
                out.append(
                    {
                        "type": "function_call_output",
                        "call_id": message.tool_call_id,
                        "output": message.content,
                    }
                )
                continue
            if message.tool_calls:
                for call in message.tool_calls:
                    out.append(
                        {
                            "type": "function_call",
                            "call_id": call.id,
                            "name": call.name,
                            "arguments": json.dumps(call.arguments, ensure_ascii=False),
                        }
                    )
            if message.content or not message.tool_calls:
                out.append({"role": message.role, "content": message.content})
        return out

    @staticmethod
    def _tools(tools: list[Tool]) -> list[dict]:
        return [
            {
                "type": "function",
                "name": t.name,
                "description": t.description,
                "parameters": t.parameters,
            }
            for t in tools
        ]

    @staticmethod
    def _parse(response) -> ChatResponse:
        content = str(getattr(response, "output_text", "") or "")
        calls: list[ToolCall] = []
        for item in getattr(response, "output", None) or []:
            if getattr(item, "type", None) != "function_call":
                continue
            try:
                args = json.loads(getattr(item, "arguments", "") or "{}")
            except json.JSONDecodeError:
                args = {"_raw": getattr(item, "arguments", "")}
            calls.append(
                ToolCall(
                    id=getattr(item, "call_id", None) or getattr(item, "id", ""),
                    name=getattr(item, "name", ""),
                    arguments=args,
                )
            )
        usage_obj = getattr(response, "usage", None)
        usage = {}
        if usage_obj:
            usage = {
                "input_tokens": getattr(usage_obj, "input_tokens", 0),
                "output_tokens": getattr(usage_obj, "output_tokens", 0),
            }
        status = getattr(response, "status", "completed")
        reason = "tool_use" if calls else ("stop" if status == "completed" else "other")
        return ChatResponse(
            content=content, tool_calls=calls, finish_reason=reason, usage=usage, raw=response
        )

    def chat(
        self,
        messages: list[Message],
        *,
        tools: list[Tool] | None = None,
        response_format: dict | None = None,
        **kwargs,
    ) -> ChatResponse:
        payload = {**self.default_params, **kwargs}
        payload["model"] = self.model
        payload["input"] = self._input(messages)
        if "max_tokens" in payload:
            payload["max_output_tokens"] = payload.pop("max_tokens")
        if tools:
            payload["tools"] = self._tools(tools)
        if response_format and response_format.get("type") == "json_object":
            payload["text"] = {"format": {"type": "json_object"}}
        try:
            response = self.client.responses.create(**payload)
            return self._parse(response)
        except Exception as error:
            err = ProviderError(
                f"OpenAI Responses 端点调用失败 / OpenAI Responses endpoint call failed: {error}"
            )
            err.status_code = getattr(error, "status_code", None)
            raise err from error

    def stream(
        self, messages: list[Message], *, tools: list[Tool] | None = None, **kwargs
    ) -> Iterator[StreamChunk]:
        payload = {
            **self.default_params,
            **kwargs,
            "model": self.model,
            "input": self._input(messages),
            "stream": True,
        }
        if "max_tokens" in payload:
            payload["max_output_tokens"] = payload.pop("max_tokens")
        if tools:
            payload["tools"] = self._tools(tools)
        try:
            events = self.client.responses.create(**payload)
            for event in events:
                event_type = getattr(event, "type", "")
                if event_type == "response.output_text.delta":
                    yield StreamChunk(delta_text=getattr(event, "delta", ""), raw=event)
                elif event_type == "response.completed":
                    yield StreamChunk(finish_reason="stop", raw=event)
        except Exception as error:
            err = ProviderError(
                f"OpenAI Responses 流式调用失败 / OpenAI Responses stream failed: {error}"
            )
            err.status_code = getattr(error, "status_code", None)
            raise err from error
