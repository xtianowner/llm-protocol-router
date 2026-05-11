"""最小可跑 demo：验证 llm_protocol_router 接入是否闭环。

跑法：
    python examples/hello_ai.py                # 用默认角色 fast
    python examples/hello_ai.py reasoning      # 指定角色

前置：
    1. 安装：pip install ai-model-client（或本地 -e 安装本模块）
    2. 复制：cp .env.example .env 并填 key
    3. 复制：cp models.yaml.example models.yaml（按需裁剪）
"""
from __future__ import annotations

import sys

from llm_protocol_router import ChatClient, Message


def main() -> None:
    role = sys.argv[1] if len(sys.argv) > 1 else "fast"
    client = ChatClient(role=role)
    print(f"[role={role}] protocol={client.protocol} model={client.model}")

    # ---- 1) 普通对话 ----
    resp = client.chat(
        [
            Message(role="system", content="你是一个简洁的助手，回答不超过两句。"),
            Message(role="user", content="用一句话解释什么是协议适配器模式。"),
        ]
    )
    print("\n[chat]")
    print(resp.content)
    print(f"usage: {resp.usage}  finish: {resp.finish_reason}")

    # ---- 2) 流式 ----
    print("\n[stream]")
    for chunk in client.stream(
        [{"role": "user", "content": "数 1 到 5，每个数字单独一行。"}]
    ):
        if chunk.delta_text:
            print(chunk.delta_text, end="", flush=True)
    print()


if __name__ == "__main__":
    main()
