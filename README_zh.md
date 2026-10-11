# llm-protocol-router

> 协议无关的 LLM 客户端。一套 Python 接口，两种协议，任意 provider。

[English](./README.md)

`llm-protocol-router` 将供应商协议与 API 形态分开：OpenAI 兼容连接可选择 Responses 或 Chat Completions，Anthropic 连接走 Messages。代码只引用角色名，配置明确声明 `protocol` + `api`，不再从 Base URL 猜测接口。

代码里永远不写模型名，只写**角色名**（如 `reasoning` / `fast`）。模型 ID 全在 `models.yaml`。换模型 = 改一行 yaml，代码 0 改动。

## 为什么按协议切，而不是按 vendor 切？

主流"多模型"库都按 vendor 枚举（OpenAI、Anthropic、DeepSeek、Bedrock……），最后变成 N×M 的派发表 + 每家 vendor 自己的 bug + 表面积随新 vendor 不断膨胀。

但实际上整个 LLM 生态已经收敛到**两种**协议：

| 协议 | endpoint | 谁讲 |
|---|---|---|
| **OpenAI 兼容** | `POST /v1/chat/completions` | OpenAI / Azure / DeepSeek / 通义千问 / Moonshot / 智谱 GLM / OpenRouter / vLLM / Ollama / LM Studio / 自建网关 |
| **Anthropic Messages 兼容** | `POST /v1/messages` | Anthropic / AWS Bedrock / GCP Vertex / OpenRouter / Moonshot 的 Anthropic 模式 / 智谱的 Anthropic 模式 / 兼容协议的本地推理 |

所以路由层按请求形态分发适配器。新 provider 只需配置 `base_url`、`protocol` 与 `api`，不写 vendor 专用代码。

## 安装

发布到 PyPI 后：

```bash
pip install llm-protocol-router
```

发布前（以及任何想用最新 `main` 的时候），直接从 GitHub 装：

```bash
pip install git+https://github.com/xtianowner/llm-protocol-router.git
```

## 60 秒上手

```bash
# 1. 安装（见上）
pip install git+https://github.com/xtianowner/llm-protocol-router.git

# 2. 把模板脚手架到当前目录：从已安装的包里复制 models.yaml + .env
#    （由 .env.example 生成），并把 .env 追加进 .gitignore
llm-protocol-router init

# 3. 编辑 .env / models.yaml，填入实际 key + 裁剪 provider
$EDITOR .env
$EDITOR models.yaml

# 4. 跑起来（默认 reasoning 角色只需 ANTHROPIC_API_KEY）
python -c "
from llm_protocol_router import ChatClient, Message
c = ChatClient(role='reasoning')
print(c.chat([Message(role='user', content='hi')]).content)
"
```

> **降级方案（不安装）：** 同一份模板也在包内
> `src/llm_protocol_router/templates/`；跑不了 CLI 时可直接从仓库拉：
> ```bash
> curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/.env.example
> curl -O https://raw.githubusercontent.com/xtianowner/llm-protocol-router/main/src/llm_protocol_router/templates/models.yaml
> mv .env.example .env
> ```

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

### 结构化输出（仅 OpenAI 兼容侧）

```python
resp = client.chat(
    [Message(role="user", content="用 JSON 列出 3 种水果。")],
    response_format={"type": "json_object"},
)
```

Anthropic Messages 协议没有对应开关 —— 用 prompt 约束输出，或把该角色路由到 OpenAI 协议的 provider。

## 配置

`models.yaml`：

```yaml
roles:
  reasoning:
    provider: anthropic_official
    model: claude-opus-4-8
    max_tokens: 4096

  fast:
    provider: deepseek
    model: deepseek-chat
    temperature: 0.3

providers:
  anthropic_official:
    type: anthropic                 # chat_completions | responses | anthropic
    base_url: https://api.anthropic.com
    api_key_env: ANTHROPIC_API_KEY

  deepseek:
    name: DeepSeek                  # 显示名，可选，缺省等于 id
    type: chat_completions
    base_url: ${DEEPSEEK_BASE_URL}
    api_key_env: DEEPSEEK_API_KEY
    models: [deepseek-chat]         # 可选：该服务商的模型 ID 清单，给设置页用
```

规则：

- `api_key_env` 指向环境变量名 —— **密钥永远不写进 YAML**
- 非密钥字段支持 `${ENV_VAR}` 替换（`base_url` 很好用）
- `type`（接口类型）只能是 `chat_completions`、`responses`、`anthropic` 之一，一个字段搞定。旧写法 `protocol` + `api` 两个字段仍然能读，解析出的请求地址与之前完全一致；`type` 与 `protocol`/`api` 互相矛盾会报 `ConfigError`
- `roles` 就是**默认模型**：`reasoning`（难活）和 `fast`（轻活、批量）是一等角色，项目可以再加自己的
- role 里除 `provider` / `model` 之外的任何字段都会作为参数透传给 SDK 调用（`temperature`、`max_tokens`、`top_p`……）

### 最终请求地址、检测、模型列表（0.4.0）

```python
from llm_protocol_router import load_config, resolve_endpoint, probe, list_models, requires_key_reentry

provider = load_config(".").providers["deepseek"]
provider.endpoint()                                   # 实际会请求的地址
resolve_endpoint("responses", "https://api.example.com/v1")        # https://api.example.com/v1/responses
resolve_endpoint("anthropic", "https://api.example.com", "models")  # https://api.example.com/v1/models
list_models(provider)                                 # GET {base}/models（Anthropic: /v1/models）→ 排序后的模型 ID
probe(provider, "deepseek-chat")                      # 发一次最小请求；失败抛 ConnectionCheckError(.code, .message)
requires_key_reentry("https://a.example.com/v1", "https://b.example.com/v1")  # True（主机变了）；只改路径 → False
```

- `resolve_endpoint` 是最终请求地址的唯一实现，**不会自动补 `/v1`**：OpenAI 两类要把 `/v1` 写进 `base_url`；`anthropic` 类自己加 `v1/messages`。带查询串、`#` 片段或账号密码的地址不被接受（返回 `None`）。
- `probe` / `list_models` 不跟随重定向，错误信息里不含密钥；错误码稳定（`invalid_key`、`not_found`、`rate_limited`、`redirect_refused` ……），HTTP 状态到错误码的对照表在 `conformance/probe-errors.json`。
- Python 与 Node 两个实现共用的对拍样例：`conformance/endpoints.json`。
- 要做「模型服务 / 默认模型」设置页？照 [`docs/settings-page-spec.md`](./docs/settings-page-spec.md) 做。

## Node / TypeScript

[`js/`](./js) 是 TypeScript 版：ESM、Node >= 20、只依赖一个 `yaml`、用内置 `fetch`。读同一份 `models.yaml` 与 `.env`（含 `${VAR}` 插值、按角色懒校验），三种适配器（Responses / Chat Completions / Anthropic Messages），支持普通调用、流式、工具调用、JSON 输出，另有 `resolveEndpoint` / `probe` / `listModels` / `requiresKeyReentry`。用法与「哪些没移植」见 [`js/README.md`](./js/README.md)。

### 切换模型 / 跨协议混用

```yaml
roles:
  reasoning:
    provider: bedrock_claude       # Anthropic 协议 + AWS Bedrock
    model: anthropic.claude-opus-4-8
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

## Agent 集成

仓库为编码 agent 提供了一等支持，能帮你把 router 接进项目。两条交付通道，保持同步：

### Claude Code（plugin + skill）

本仓库是一个可安装的 [Claude Code](https://github.com/anthropics/claude-code) plugin（`skills/llm-protocol-router/SKILL.md` + `.claude-plugin/plugin.json`，登记在 `marketplace.json` 里）。从 marketplace 安装：

```text
/plugin marketplace add xtianowner/llm-protocol-router
/plugin install llm-protocol-router
```

然后对 Claude 说一句"帮我集成 AI 模型"—— 它会跑 `llm-protocol-router init`、写好 `.env` + `models.yaml`、生成可跑示例。

### Codex

用 [Codex](https://github.com/openai/codex)？把仓库根目录的 `AGENTS.md` 放进你的项目即可。它给 agent 的是与 Claude Code skill 同一套打法 —— 协议模型、role/`models.yaml` 约定、SDK 逃生口、以及 `init` 后填 `.env` 的脚手架流程 —— 这样 Codex 不用你重新解释设计就能接入 router。

## 项目结构

```
.
├── src/llm_protocol_router/
│   ├── client.py            # ChatClient
│   ├── config.py            # .env + models.yaml 加载
│   ├── endpoints.py         # resolve_endpoint / requires_key_reentry（最终请求地址的唯一实现）
│   ├── check.py             # probe / list_models
│   ├── types.py             # Message, Tool, ToolCall, ChatResponse, StreamChunk
│   ├── errors.py            # AIClientError 异常体系
│   ├── cli.py               # `llm-protocol-router init`
│   ├── templates/           # .env.example, models.yaml（随 wheel 一起发布）
│   └── adapters/
│       ├── base.py
│       ├── openai_compat.py
│       └── anthropic_compat.py
├── js/                      # Node/TypeScript 版（ESM，Node >= 20）
├── conformance/             # 两个实现共用的对拍样例（endpoints.json、probe-errors.json）
├── docs/settings-page-spec.md  # 「模型服务 / 默认模型」设置页标准规格
├── examples/                # hello_ai.py
├── tests/                   # 全部 mock，无需 API key（数量见 CI badge）
├── skills/llm-protocol-router/SKILL.md
├── AGENTS.md                # Codex 打法
├── marketplace.json         # Claude Code plugin marketplace 入口
└── .claude-plugin/plugin.json
```

## 贡献

见 [CONTRIBUTING.md](./CONTRIBUTING.md)。Issue / PR 欢迎 —— 请聚焦在 protocol-router 的范围内。完整文档以英文 [README](./README.md) 为准。

## License

MIT
