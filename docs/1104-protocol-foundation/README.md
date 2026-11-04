<!-- purpose: 共享三协议发现API的调用契约、离线交付物及可复查门禁 -->
- 创建时间: 2026-11-04 13:19:45
- 更新时间: 2026-11-04 13:19:45
- 时区: Asia/Shanghai
- 执行面: M4 local / 纯合成fetch和临时目录

# 共享底座

源码 `js/src/discovery.ts` 提供配置阶段的三协议发现，不转换请求/响应，不启动服务。手动只检查指定协议；auto在客户端给出的allowedTypes中检查。默认优先Responses、Chat Completions、Anthropic；preferredTypes可调整顺序，但不能扩大allowedTypes。Bridge应限制为Responses；WorkBuddy只能允许其自身已核实能消费的原生类型。

```ts
const result = await detectProtocol({
  baseUrl, apiKey, model,
  selection: 'auto', // 或responses/chat_completions/anthropic
  allowedTypes: ['responses'],
  timeoutMs: 15000, signal, fetch, cache,
});
// {ok:true,protocol,selection,baseUrl,endpoint,attempts,cached}
```

失败抛ProtocolDetectionError，字段code/statusCode/attempts仅为稳定错误，不回显上游原文或Key。未知协议/不允许的手选类型在零请求时拒绝。401/403/429/5xx/超时/重定向停止，不盲切；404/405/410或明确响应形状不匹配才允许auto继续。手动不fallback到其它协议，但Responses可对同端点补一次原生流式验证。

`protocolBaseUrl`、`protocolEndpoint`和`PROTOCOL_PROFILES`同源导出。仅剥离已知请求后缀；Anthropic标准/v1去重，保留业务路径。OpenAI根地址不自行补/v1，遵守既有router endpoint契约；需要标准/v1时应显式提供。缓存绑定地址/模型/凭据指纹/选择模式/allowedTypes/顺序，5分钟TTL、有界100条，Key不进入cache或错误。

原有probe的strict opt-in加强了有效内容检查：拒绝failed/incomplete/in_progress终态、output:[{}]、空Chat message、Anthropic未知content type；允许有效文本、工具调用，以及既有兼容场景的非空Chat reasoning_content。该证据只证明原生响应，不证明effort生效。默认非strict行为保留。Responses流式必须有真实输出证据及response.completed；仅output数组长度不算成功。

# 交付物

`js/llm-protocol-router-0.4.1-bridge.2.tgz` 供Bridge依赖；`js/dist/protocol-discovery-standalone.mjs` 为同源打包的WorkBuddy离线vendor模块，无node_modules运行依赖。哈希见receipt.json；reasoning模块保持原字节。两产品需要刷新到当前receipt哈希，旧.2中间产物不能用于最终交付。

# 验证

```sh
cd /Users/tian/Documents/00-Tian/00-Tian-Project/llm-protocol-router/js
PATH=/Users/tian/.nvm/versions/node/v24.12.0/bin:$PATH npm test
```

原始汇总：tests207/pass207/fail0/skip0，见tests.txt。24个新增discovery测试覆盖手动优先、auto受限、临时失败停止、重定向不跟、缓存隔离、全局deadline、Responses流式完整性和严格反例。receipt.json记录无node_modules临时目录独立import+合成调用通过。

standalone由项目工作区已安装esbuild构建，不新增runtime依赖，复查重建（该路径是本机已有build工具）：

```sh
'/Users/tian/Documents/00-Tian/00-Tian-Project/sub2/智界中转/02-系统开发与部署/smar-codex-bridge/node_modules/esbuild/bin/esbuild' src/discovery.ts --bundle --platform=node --target=node20 --format=esm --minify --legal-comments=none '--banner:js=import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' --outfile=dist/protocol-discovery-standalone.mjs
PATH=/Users/tian/.nvm/versions/node/v24.12.0/bin:$PATH npm pack --ignore-scripts --json
```

standalone需在源码改变并通过build/test后重新生成，再刷新receipt；npm run build本身只编译TS，不自动重建该离线bundle。

# 范围

未修改两产品，不提交/推送/发布；未使用真实Key或外部模型。当前只实现JS底座，Python仍有三协议probe但尚无此新增auto发现API；不能将JS门禁宣称Python等价实现。真实第三方渠道、目标客户端原生schema与Windows运行由主任务验收。
