# llm-protocol-router

> 协议无关的 LLM 客户端。一套 Python 接口，两种协议，任意 provider。

[English](./README.md)

`llm-protocol-router` 按**协议**而非 vendor 切分 LLM 客户端。endpoint 讲哪种协议（OpenAI Chat Completions 或 Anthropic Messages），就走对应的适配器。任何讲这两种协议之一的 provider 改 `base_url` 就能挂上。

代码里永远不写模型名，只写**角色名**（如 `reasoning` / `fast`）。模型 ID 全在 `models.yaml`。换模型 = 改一行 yaml，代码 0 改动。

## 为什么按协议切，而不是按 vendor 切？

主流"多模型"库都按 vendor 枚举（OpenAI、Anthropic、DeepSeek、Bedrock……），最后变成 N×M 的派发表 + 每家 vendor 自己的 bug + 表面积随新 vendor 不断膨胀。

但实际上整个 LLM 生态已经收敛到**两种**协议：

| 协议 | endpoint | 谁讲 |
|---|---|---|
| **OpenAI 兼容** | `POST /v1/chat/completions` | OpenAI / Azure / DeepSeek / 通义千问 / Moonshot / 智谱 GLM / OpenRouter / vLLM / Ollama / LM Studio / 自建网关 |
| **Anthropic Messages 兼容** | `POST /v1/messages` | Anthropic / AWS Bedrock / GCP Vertex / OpenRouter / Moonshot 的 Anthropic 模式 / 智谱的 Anthropic 模式 / 兼容协议的本地推理 |

所以路由层只需要**两个** adapter。新 provider 加一行 `base_url`，不写代码、不发 PR。

## 安装

```bash
pip install llm-protocol-router
```

## 60 秒上手

```bash
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/templates/.env.example
curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/templates/models.yaml
mv .env.example .env
# 编辑 .env / models.yaml，填入实际 key + 裁剪 provider
python -c "
from llm_protocol_router import ChatClient, Message
c = ChatClient(role='fast')
print(c.chat([Message(role='user', content='hi')]).content)
"
```

## 用法

### 基础对话

```python
from llm_protocol_router import ChatClient, Message

client = ChatClient(role="reasoning")
resp = client.chat([
    Message(role="system", content="你是简洁助手。"),
    Message(role="user",   content="一句话解释适配器模式。"),
])
print(resp.content, resp.usage, resp.finish_reason)
```

### 流式

```python
for chunk in client.stream([{"role": "user", "content": "..."}]):
    if chunk.delta_text:
        print(chunk.delta_text, end="", flush=True)
```

### 工具调用（双协议都跑得通）

```python
from llm_protocol_router import Tool, Message

weather = Tool(
    name="get_weather",
    description="查询某城市当前天气",
    parameters={
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"],
    },
)
messages = [Message(role="user", content="北京今天天气？")]
resp = client.chat(messages, tools=[weather])

if resp.tool_calls:
    for tc in resp.tool_calls:
        result = run_my_tool(tc.name, tc.arguments)
        messages.append(Message(role="assistant", tool_calls=[tc]))
        messages.append(Message(role="tool", tool_call_id=tc.id, content=str(result)))
    resp = client.chat(messages, tools=[weather])
```

### 切换模型 / 跨协议混用

```yaml
roles:
  reasoning:
    provider: bedrock_claude       # Anthropic 协议 + AWS Bedrock
    model: anthropic.claude-opus-4-7
  fast:
    provider: deepseek             # OpenAI 协议 + DeepSeek
    model: deepseek-chat
  vision:
    provider: anthropic_official   # Anthropic 协议 + Anthropic 官方
    model: claude-sonnet-4-6
```

三种部署、三个 provider，**0 行 adapter 代码**。

## 设计边界（明确不做什么）

- 不做 retry / fallback / 多 provider 自动切换 —— 上层自己包
- 不做异步 API
- Anthropic 独有能力（prompt caching、extended thinking、batch、citations）**不**塞进统一抽象 —— 用逃生口：`client.adapter.client` 拿到底层 `anthropic.Anthropic` 实例直接调
- 不做 vendor 专属 SDK —— 每个 vendor 就是一个 `base_url`

详见 [`LESSONS.md`](./LESSONS.md)，里面记录了否定过的设计方案及原因。

## Claude Code skill

仓库自带 [Claude Code](https://github.com/anthropics/claude-code) skill（`skills/llm-protocol-router/SKILL.md`）+ plugin 描述（`.claude-plugin/plugin.json`）。Claude Code 用户把本仓库装成 plugin，就能用一句"帮我集成 AI 模型"让 Claude 自动复制模板、写 `.env` + `models.yaml`、生成可跑示例。

## License

MIT
