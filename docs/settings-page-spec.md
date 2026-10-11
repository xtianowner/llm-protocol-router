<!-- purpose: 「模型服务 / 默认模型」两页设置页的标准规格；各项目按此实现，页面行为与 llm-protocol-router 的配置模型、地址规则、检测接口一一对应 -->
<!-- 适用版本: llm-protocol-router >= 0.4.0 -->

# 设置页标准规格：模型服务 / 默认模型

> English summary at the end of this file.

参考 Cherry Studio 的设置结构（[模型服务](https://docs.cherryai.com.cn/docs/en-us/pre-basic/settings/providers)、[默认模型](https://docs.cherryai.com.cn/docs/en-us/pre-basic/settings/default-models)），落到 llm-protocol-router 的 `models.yaml` 上。库提供全部后端能力（`resolve_endpoint`、`probe`、`list_models`、`requires_key_reentry`），页面只负责摆放与交互。

## 0. 一句话

两页：

- **模型服务**：左边服务商列表，右边是选中服务商的 API 密钥、API 地址（带最终请求地址预览）、模型列表。
- **默认模型**：主力模型（`reasoning`）、快速模型（`fast`）各选一个「服务商 / 模型」。

代码里永远只引角色名；换模型只改这两页（即 `models.yaml`），业务代码零改动。

## 1. 数据模型（页面 ↔ models.yaml）

```yaml
providers:
  <id>:                       # 稳定 id，页面不显示
    name: 我的网关              # 显示名，缺省等于 id
    type: chat_completions    # 接口类型：chat_completions | responses | anthropic
    base_url: https://api.example.com/v1
    api_key_env: <由程序生成>   # 页面永远不出现这个名字
    models: [model-a, model-b] # 该服务商已加入的模型 ID（逐个增删）
roles:                        # 默认模型 = 角色
  reasoning: { provider: <id>, model: model-a, max_tokens: 4096 }
  fast:      { provider: <id>, model: model-b }
```

- 旧写法 `protocol` + `api` 两个字段继续能读；页面保存时统一写成 `type`。
- 接口类型 `type` 与旧字段的对应：`chat_completions` = openai + chat_completions；`responses` = openai + responses；`anthropic` = anthropic + messages。
- 「默认模型」就是 `roles`。`reasoning` 与 `fast` 是一等角色；项目可以增加自己的角色，但页面没有的角色必须按文件里已有的值原样写回（见 §6）。

## 2. 页面一：模型服务

### 2.1 左栏（服务商列表）

- 每行：显示名、接口类型小标签、密钥状态（已配置 / 未配置）。
- 底部「＋ 添加服务商」：填名字和接口类型。
- **排序按已保存的接口类型**，顺序与右侧单选项一致：Chat Completions → Responses → Anthropic；同一类型内按名字排。
- 编辑未保存时列表不跳动，只在该行标「有改动未保存」；保存后才归位。
- 左栏标签与右侧选项标题用同一套字：Chat Completions / Responses / Anthropic。

### 2.2 右栏（从上到下）

1. **名字**：显示名。只收可打印字符。
2. **接口类型**：一个单选（三选一），不要拆成「协议」和「API」两个控件。
3. **API 密钥**：
   - 只写、不回显；状态是「已配置 / 未配置」，可显示末 4 位作提示。
   - 旁边是「检测」按钮：选一个模型，发一次最小请求（`probe`）。
   - 不提交就不改；提交空值不等于清除（清除要有单独的明确操作）。
4. **API 地址**：
   - 输入框下方**实时**显示「最终请求地址」预览，内容来自 `resolve_endpoint(type, base_url)`。预览为空表示地址不被接受（见 §4）。
   - 页面上不写「会自动补 /v1」之类的猜测，只展示预览——预览就是真相。
5. **模型**：一行一个模型 ID，可单个删除。上方两个按钮：
   - 「获取模型列表」：调 `list_models`，列表里勾选后加入；
   - 「＋ 手动添加」：直接输入模型 ID（有些服务商没有列表接口）。
6. **删除服务商**：被「默认模型」引用时禁止删除，并提示是哪个角色在用。删除服务商**不**删除已存的密钥（防误删后无法恢复，也避免误删被别处共用的密钥）。

### 2.3 通用约束

- **页面不出现环境变量名**。变量名由程序生成，生成时避开 `models.yaml`、密钥文件、进程环境里已有的名字，所以新服务商不会继承别人的密钥。
- 「检测」「获取模型列表」都不跟随重定向（见 §5）。
- 服务商出错时，页面显示 `ConnectionCheckError.message`（已是人话），并可按 `code` 做本地化；不要把原始响应体贴给用户。

## 3. 页面二：默认模型

- **主力模型**（`reasoning`）：复杂分析、长文本。
- **快速模型**（`fast`）：分类、抽取、批量、标题之类轻活。
- 选择器按服务商分组，列出「服务商 / 模型」，选项来自各服务商的 `models` 列表。
- 高级参数（`max_tokens`、`temperature`）默认折叠；留空表示用默认值，不写进文件。
- 项目需要更多槽位（翻译、绘图……）时按同样方式新增角色，但**不要**预先放没有对应功能的槽位。

## 4. 地址规则（与 Cherry Studio 的差别）

规则只在库里 `resolve_endpoint` 一处实现，页面不得再写一份：

| 接口类型 | 请求地址 = 规范化后的 base_url + |
|---|---|
| `chat_completions` | `chat/completions` |
| `responses` | `responses` |
| `anthropic` | `v1/messages`（自己加 `/v1`） |

规范化：主机名转小写、去掉协议默认端口（443 / 80）；路径末尾没有 `/` 就补一个；路径大小写与 `//` 原样保留。

- **不会自动补 `/v1`**：OpenAI 两类要把 `/v1` 写进地址；Anthropic 类地址**不要**带 `/v1`（带了会变成 `/v1/v1/messages`）。
- 空地址、非 http(s)、带账号密码 / 查询串 / `#` 片段：不接受，预览为空。
- **与 Cherry Studio 的差别**：Cherry 会自动拼版本路径，并支持用 `#` 结尾表示「按填写值使用」；本规格不自动拼，也不接受 `#`。原因是库把地址原样交给官方 SDK，页面预览必须等于 SDK 实际请求的地址。
- 模型列表地址：OpenAI 两类 `…/models`；Anthropic `…/v1/models`。

共用对拍样例在 `conformance/endpoints.json`，Python 与 Node 两个实现都必须全过；页面若在前端再算一次预览，也应读同一份样例。

## 5. 安全要求

1. **换了主机必须重填密钥**：已存过密钥，且新旧地址的协议、主机或端口变了（`requires_key_reentry(old, new)` 为真），后端拒绝保存（建议 400 `key_required_for_new_host`）。只改路径不拦。删除服务商不算「换主机」。
2. **带密钥的请求不跟随重定向**：库的 `probe` / `list_models` 已保证；页面后端自己发请求时也一样。
3. **密钥只写**：任何接口响应、日志、错误信息都不含密钥；只返回 `keyState` 与末 4 位提示。
4. **云端部署**：检测与拉列表只允许发往 https 公网地址（解析 DNS 后判断，拒绝内网 / 回环 / 链路本地）；新建服务商、改地址、改密钥这类敏感操作建议要求二次验证。
5. 名字和地址只收可打印字符（拒绝控制字符与换行），防止写坏 YAML 或注入头。

## 6. 保存语义

- 一个接口整份保存（新增、删除、重命名、改类型 / 地址 / 模型、改默认模型都走它）；密钥放在单独字段里，只在要更新时提交。
- 页面不认识的字段、页面上没有的角色，按文件里已有的值原样写回。
- 写盘前回读校验（重新加载一遍配置，确认能解析）；失败不落盘。
- 保存后 `models.yaml` 里不出现任何明文密钥；密钥只进环境文件。

## 7. 错误码（来自库，页面直接用）

`probe` / `list_models` 失败时抛 `ConnectionCheckError`（Python）/ `ConnectionCheckError`（Node），`code` 稳定：

`no_endpoint` `no_key` `no_model` `unreachable` `timeout` `redirect_refused` `bad_request` `invalid_key` `forbidden` `not_found` `rate_limited` `bad_gateway` `upstream_unavailable` `upstream_error` `http_error` `not_json` `bad_json` `unexpected_shape` `too_large`

HTTP 状态到错误码的对照表见 `conformance/probe-errors.json`。

## 8. 验收清单

- [ ] 接口类型是一个三选一单选；左栏标签与右侧选项同一套字，顺序一致。
- [ ] 地址输入框下方有最终请求地址预览，且等于 `resolve_endpoint` 的结果。
- [ ] 密钥只写；状态与末 4 位可见；页面任何位置都没有环境变量名。
- [ ] 模型逐个增删；「获取模型列表」可勾选加入；「手动添加」可用。
- [ ] 「检测」选模型后发最小请求，成功显示耗时，失败显示人话。
- [ ] 列表按已保存类型排序；编辑未保存时不跳动，只标「有改动未保存」。
- [ ] 被默认模型引用的服务商不能删，并提示是谁在用；删除不删密钥。
- [ ] 换主机（协议 / 主机 / 端口）未重填密钥时保存被拒；只改路径放行。
- [ ] 保存时页面不认识的字段与角色原样保留；写盘前回读校验。
- [ ] 默认模型页：`reasoning` / `fast` 各一个「服务商 / 模型」选择器，按服务商分组；高级参数折叠。

## English summary

Two settings pages, modelled on Cherry Studio and backed by llm-protocol-router >= 0.4.0:

- **Model services**: provider list on the left (name, API-type tag, key state; sorted by the *saved* type: Chat Completions, Responses, Anthropic, then by name; unsaved edits do not reorder). Right pane: display name, a single three-way API type selector, write-only API key (show state and the last 4 characters only) with a "Test" button, base URL with a live **final request URL preview** (`resolve_endpoint`), and a per-model list with "Fetch model list" (`list_models`) and manual add. Environment variable names never appear in the UI. A provider referenced by a default model cannot be deleted; deleting a provider keeps its stored key.
- **Default models**: the `reasoning` and `fast` roles, each a "provider / model" picker grouped by provider; `max_tokens` / `temperature` collapsed.
- **URL rule**: no automatic `/v1` (OpenAI types need `/v1` in the base URL; the Anthropic type appends `v1/` itself); no `#` suffix trick (unlike Cherry Studio). One implementation (`resolve_endpoint`), shared vectors in `conformance/endpoints.json`.
- **Security**: changing protocol, host or port of a provider that already has a key requires re-entering the key (`requires_key_reentry`); key-bearing requests never follow redirects; keys are never echoed or logged; in cloud mode only public https targets are allowed; names and URLs accept printable characters only.
- **Saving**: save the whole document in one call; preserve unknown fields and roles not shown in the UI; read back and validate before committing to disk; never write plaintext keys into `models.yaml`.
