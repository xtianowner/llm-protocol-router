"""Adapter 抽象基类：一种协议一个实现。"""
from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Iterator

from ..types import ChatResponse, Message, StreamChunk, Tool


class Adapter(ABC):
    """协议适配器基类。"""

    @abstractmethod
    def chat(
        self,
        messages: list[Message],
        *,
        tools: list[Tool] | None = None,
        response_format: dict | None = None,
        **kwargs,
    ) -> ChatResponse: ...

    @abstractmethod
    def stream(
        self,
        messages: list[Message],
        *,
        tools: list[Tool] | None = None,
        **kwargs,
    ) -> Iterator[StreamChunk]: ...
