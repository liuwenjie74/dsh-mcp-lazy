# Changelog

## 0.8.1

- **复扫边界微瑕收口**：
  - `[R-01]` `lib/server-runtime.js`：`closeWithTimeout()` 在调用 `target.close()` 前同步快照 `transport` 与子进程引用，防止 `client.close()` 同步置空 `_transport` 后超时强杀失效。
  - `[R-02]` `lib/redact.js`：`SENSITIVE_FIELD_NAMES` 与 `SENSITIVE_KV_FIELD_NAMES` 同步补齐 `api-key`、`secret-key`、`access-key`、`auth-token`、`csrf-token`、`id-token`、`session-token`、`passwd`、`pwd`，与 `SECRET_QUERY_PARAMS` 保持完全一致。
- **测试**：在 `test/v075-regressions.test.mjs` 补齐 `R-01` 与 `R-02` 的回归断言（同步清空 `_transport` 超时强杀，以及 JSON、单层转义 JSON、无引号 KV 全变体脱敏与幂等性校验）。

## 0.8.0

- **多文本块共享总字符预算（`M-09`）**：
  - `lib/result-optimizer.js`、`lib/index.js`、`lib/universal-manager.js`：新增并导出 `optimizeContentBlocks()`，将 `maxResultChars` 与 `maxPassiveResultChars` 从“单文本块上限”升级为“单次工具返回所有 `text` block 的共享总字符预算”；超限时按剩余预算截断并把剩余文本尾块折叠为单行省略提示，同时完整保留非文本块与 `structuredContent`（单文本块路径保持 100% 向后兼容）。
- **结果优化快路径与 Markdown JSON 压缩（`M-14`）**：
  - `lib/result-optimizer.js`：对已无格式化空白的紧凑 JSON 及超长无换行 JSON 跳过 `JSON.parse`/`JSON.stringify` 直接进入截断，消除大返回包的无效解析开销；新增对单块纯 ```` ```json ... ``` ```` Markdown 围栏内部 JSON 的无损去缩进压缩。
  - `README.md`：补充中文字符与 Token 密度换算参考及 `maxResultChars` / `maxPassiveResultChars` 调优建议。
- **扩展 Schema 无损裁剪与可选描述长度上限**：
  - `lib/index.js`、`lib/result-optimizer.js`：`compactSchema: true` 扩展无损移除冗余默认 `additionalProperties: true`、嵌套空 `properties: {}`（保留顶层 `parameters.properties` 以兼容模型接口）及与属性名等价的冗余 `description`；显式 server 新增可选配置 `maxDescriptionChars`（默认 `0` 不截断），按 UTF-16 代理对安全边界截断超长工具与参数描述（新增导出 `truncateDescription`）。
- **测试**：新增 `test/v080-regressions.test.mjs`，覆盖 `M-09`、`M-14`、扩展 `compactSchema` 与 `maxDescriptionChars` 全路径行为验证。

## 0.7.5

- **跨平台健壮性与进程回收加固**：
  - `[M-08]` `lib/server-runtime.js`：`closeWithTimeout()` 在关闭超时后尽力终止僵死 stdio 子进程（`transport._process?.kill()` 兼容守卫）；`createServerRuntime()` 将后台 `closeClient()` 纳入 `pendingCloses` 集合，确保 `hardClose()` / `dispose()` 有界等待收尾。
  - `[M-10]` `lib/index.js`、`.github/workflows/test.yml`、`test/ci-workflow.test.mjs`：新增并导出 `mergeEnv()`，在 Windows 下对环境变量做大小写无关合并避免 `PATH`/`Path` 重复键；`SENSITIVE_SECRET_NAME` 补齐 `pwd`/`jwt`/`bearer`/`cert`；CI `test` job 合并重复测试执行并新增 `windows-latest` 矩阵。
- **脱敏边界与错误递归深度加固**：
  - `[M-13]` `lib/redact.js`：`SECRET_QUERY_PARAMS` 补齐连字符变体（`api-key`、`secret-key`、`access-key`、`auth-token`、`csrf-token`、`id-token`、`session-token`）及 `signature`、`x-goog-signature`、`x-goog-credential`、`passwd`、`pwd`、`private_key`；修正 `AggregateError.errors` 递归传入 `depth + 1` 并按 `MAX_ERROR_CAUSE_DEPTH` 截断。
- **测试基础设施与去脆弱化重构**：
  - `[M-17]`、`[M-18]`、`[M-19]`、`[M-20]`：增强 `test/fixtures/dsh-peer-stubs.mjs` 的 `assertSupportedJsonSchema` 结构与禁用关键字校验；为 `test/fixtures/plugin-host-harness.mjs` 临时目录补充 `SIGINT`/`SIGTERM` 清理钩子；将 `LICENSE` 硬编码行数断言与 `v070`/`v072`/`v073`/`runtime-version` 的源码正则替换为真实运行时行为测试；将 `phase2`/`v062`/`v063` 的固定 `setTimeout` 替换为事件/Promise 门控，并为 `test/mcp-protocol.test.mjs` 增加请求级超时清理与活跃连接销毁。
- **测试**：新增 `test/v075-regressions.test.mjs`，覆盖 `M-08`、`M-10`、`M-13`、`M-17` 行为级验证。

## 0.7.4

- **建连/卸载超时与句柄生命周期加固**：
  - `[M-01]` `lib/server-runtime.js`、`lib/index.js`：抽取并导出可复用限时关闭 helper `closeWithTimeout()`，为 `createConnectedClient()` 建连失败兜底清理与 `hardClose()` 等待 `pendingActivation` 均施加 `closeTimeoutMs` 上限与可清理定时器，防止僵死子进程阻塞 Cordis 卸载。
  - `[M-03]` `lib/server-runtime.js`：`unpublishTools()` 改为仅移除 `dispose()` 成功的条目，失败句柄保留在 `registrations` 中供后续 `reconcileRegistrations` 或再次卸载重试，消除热重激活重名注册崩溃。
  - `[M-07]` `lib/lazy-core.js`：`reconcileRegistrations()` 回滚时若 `replacement.dispose()` 抛错，跳过重注册旧定义并将 `replacement` 句柄保留在 `current` 中，准确反映宿主存活状态。
- **状态机、多 Owner 配置与 Agent 引用修复**：
  - `[M-02]`、`[M-16]` `lib/universal-manager.js`、`test/`：引入每轮使用标记 `usedServersInCurrentTurn`，修正 `idleTurnsBeforeHide` 的 off-by-one 缺陷（活跃轮结束不再计入空闲轮，`0 / 1 / N` 严格对应额外保留 `0 / 1 / N` 个连续空闲轮），并同步更新 3 处历史测试断言。
  - `[M-04]` `lib/universal-manager.js`：`reveal()`、`getRevealedToolNames()`、`onTurnStopping()`、`onAgentDisposed()` 统一改用 `resolveAgentRecord()` 按 `agent.ctx` 回退解析，修复包装 `exec.agent` 导致的重复记录与拒绝掩码锁死。
  - `[M-05]` `lib/universal-manager.js`：多 `mode: manager` owner 共存时合并全部 7 项配置（`excludeServers` 取并集，其余 6 项按非默认值优先、多个非默认以最新 owner 为准，卸载后自动重算回退），并动态补挂/卸载 `tools/post-execute` 监听器与同步路由描述，避免 `cordis.patch.yml` 自动注入的默认 manager 吞掉用户自定义配置。
  - `[M-06]` `lib/universal-manager.js`：`clearPersistentSelection()` 同步清理匹配的 `agentRecord.selectedServer` 与本轮使用标记并刷新限制。
- **命名规范、路由召回与文档文案修复**：
  - `[M-11]` `lib/index.js`、`lib/mcp-catalog.js`、`lib/router-scoring.js`：**配置校验收紧**——`SERVER_NAME_PATTERN` 禁止 `serverName` 包含连续 `__`；`selectRoute()` 改为非贪婪前缀提取（`mcp__foo__bar__baz` 准确命中 `foo`），未命中已注册服务器时安全回退常规词法打分。
  - `[M-12]` `lib/router-scoring.js`：`extractQueryTokens()` 同步拆分 `_`/`-` 连接的复合词元（过滤单字符噪声）；`selectServerTools()` 打分前剥离匹配当前服务器的 `mcp__<server>__` 前缀，恢复完整工具名与连字符写法的 Top-K 召回。
  - `[M-15]` `lib/tool-router.js`、`README.md`：补全 `idleTurnsBeforeHide` 提示文案（补充直接调用该服务器工具同样重置空闲计数）；修正 README 双显式 server 示例中重复的 `id: mcp-lazy`。
- **测试**：新增 `test/v074-regressions.test.mjs`，覆盖 `M-01`、`M-02`、`M-03`、`M-04`、`M-05`、`M-06`、`M-07`、`M-11`、`M-12`、`M-15`、`M-16` 全部行为级回归场景。

## 0.7.3

- **DSH `0.4.0-rc.1` / `0.4.x` 兼容与卸载加固**：
  - 核实 npm 上 `@deepseek-ai/dsh-tools@0.4.0-rc.1` 与 `dsh-subprocess@0.4.0-rc.1` 声明的 `@deepseek-ai/cordis` 为 `~4.3.0`；`.github/workflows/test.yml` 的 `dsh-compat` 矩阵新增 `0.4.0-rc.1`（`~4.3.0`），并在 `test` job 补充 `node --trace-warnings --test test/*.test.mjs` 与 `npm pack --dry-run` 校验；同步更新 `README.md` 与 `test/ci-workflow.test.mjs`。
  - `lib/server-runtime.js`：`createServerRuntime()` 新增可选 `closeTimeoutMs = 5000`，`closeClient()` 以 `Promise.race` 配合可清理定时器（`timer.unref?.()` + `clearTimeout`）兜底 `target.close()`，超时记录 `warn` 后放行 `hardClose()` / `deactivate()` / `dispose()`，防止僵死进程卡死 Cordis `4.3.0` 异步卸载。
- **`v0.7.2` 复扫边界缺陷修复**：
  - `[H-1]` `lib/redact.js`：`redactPemPrivateKeys()` 非私钥 `-----END ` 分支改为仅推进至 `footerSearchFrom`，保持严格 O(N) 且不再吞掉嵌套真实私钥头。
  - `[M-1]` `lib/universal-manager.js`：`tools/post-execute` 结果瘦身改为仅对 `status.available && status.kind === 'passive'` 的被动接管服务器生效，跳过显式 `dsh-mcp-lazy` server 与未接管 `collision` 服务器。
  - `[M-2]` `lib/lazy-core.js`、`lib/server-runtime.js`：`reconcileRegistrations()` 对待删旧工具独立 `try/catch` 清理，失败句柄通过可选 `onRemovalError` 告警并保留于返回 `Map` 供下次重试回收，绝不丢失新注册工具句柄。
  - `[M-3]` `lib/index.js`：`createExecutor()` 中 `client.request()` 的 `catch` 报错经 `redactError()` 后同样应用 `truncateResultText(..., maxResultChars)`。
  - `[M-4]` `lib/universal-manager.js`、`lib/tool-router.js`：`reveal()` 在 `validSet.size === 0` 时不写入空 `Set`；路由器过滤空白 `toolNames`，全空白数组回退常规 Top-K 路由。
- **体验与一致性优化**：
  - `[Opt-1]` `lib/universal-manager.js`、`README.md`：`idleTurnsBeforeHide > 0` 时亦挂载统一 `tools/post-execute` 监听器，在真实调用该服工具时重置闲置计数（兼容 `agent` 与 `agent.ctx` 引用）。
  - `[Opt-2]` `lib/redact.js`、`lib/index.js`：`SECRET_QUERY_PARAMS` 补齐 `secret_key`、`access_key`、`access-token`、`refresh-token`、`client-secret`；同步 `maxResultChars` 配置描述为预算计入省略标记按头尾 7:2 截断。
- **测试**：新增 `test/v073-regressions.test.mjs`，并在 `test/dsh-version-compat.test.mjs` 补充真实 DSH 宿主下 `tools/post-execute` 跳过显式 server 与 `idleTurnsBeforeHide > 0` 活跃保活验证。

## 0.7.2

- **被动 MCP 结果瘦身（`tools/post-execute`）**：抽取纯函数模块 `lib/result-optimizer.js`（供 `lib/index.js` 与 `lib/universal-manager.js` 共用，保留 `lib/index.js` 的 `optimizeResultText` 重导出）；`ManagerConfig` 新增默认关闭的 `minifyPassiveJsonResult` 与 `maxPassiveResultChars`，开启后通过 DSH 原生 `tools/post-execute` waterfall 钩子无损压缩/截断已纳管 MCP 的文本块（保留非文本块与 `structuredContent`，跳过错误结果与非纳管工具，全程 `try/catch` fail-open）。
- **状态机、KV Cache 与路由同步修复**：
  - `[H-1]` `getRevealedToolNames()` 在服务器被 `excludeServers` 排除、未纳入 `routable`、`autoActivate: true`，或已整服选中（`selectedToolsByServer` 无记录）时返回全量哨兵 `'all'`，消除增量收齐/全量披露/直通服务器反向误报“其余未披露工具”。
  - `[H-2]` `onTurnStopping()` 在 `session-append` 分支中若本轮曾触发 `failOpen`，则在轮末重新调用 `replaceRestriction()` 恢复会话屏蔽集；`reveal()` 在 `session-append` 下强制增量合并防止同服重路由收缩击穿 KV Cache；controller 暴露 `getDisclosurePolicy()` 与 `getIdleTurnsBeforeHide()`，供 `tool-router.js` 生成准确 `nextHint` 文案。
  - `[H-3]` `failOpen()` 与 `onTurnStopping()`（`idleTurnsBeforeHide === 0` 分支）遍历清理全部非 `persistentSelectedServers` 的 `selectedToolsByServer` / `idleTurnsByServer` 孤儿条目，保持 `sharedDenyList` 快速路径与轮次状态清洁。
  - `[H-4]` `syncRouterDescription()` 仅更新自身 `ROUTER_TOOL_NAME` 到 `record.knownTools` 并在 `finally` 走 `exitToolsChangeSuppression()`，不再吞掉并发外源 `tools/change`；`disposeVisibility()` 在其他 owner 持有 `sharedPublication` 且描述被改动时重发布恢复 `ROUTER_TOOL_DESCRIPTION`；`updateRouterDescription()` 与描述恢复分支将失败的旧 disposer 纳入 `orphanDisposers` 重试回收。
- **脱敏边界、截断正确性与受管计数对齐**：
  - `[M-1]` `redactPemPrivateKeys()` 遇到非私钥 `-----BEGIN ` 仅推进到该 token 之后并缓存 `-----` 位置，保持严格线性且绝不吞掉嵌套真实私钥头；`SECRET_QUERY_PARAMS` 补齐 `auth_token`、`csrf_token`；敏感字段集补齐 `access-token`、`refresh-token`、`client-secret`、`secret_key`、`access_key`、`x-token`。
  - `[M-2]` `truncateResultText()` 将省略标记长度计入总预算保证结果严格 `<= maxResultChars`，并对齐 UTF-16 代理对边界；`createExecutor()` 对 `isError: true` 超长报错在 `redactText()` 后应用 `maxResultChars` 截断；`mcp__<server>__activate` 改用 `exec?.agent` 与 `exec?.signal`；`compactSchema` 下删除折叠为空串的 `description` 并同步折叠顶层 `tool.description`。
  - `[M-3]` `reveal()` 对受管服务器排除 `mcp__<server>__activate` / `deactivate` 控制工具统计有效工具数，且 `replaceRestriction` 不再误隐受管控制工具；`tool-router.js` 在受管 Top-K/增量披露时拼入实际披露计数摘要。
- **文档与测试**：`README.md` 补充被动结果瘦身配置及显式 server 配合 `session-append`/`idleTurnsBeforeHide` 时设置 `releaseOnTurnEnd: false` 的最佳实践；补强 `test/v071-regressions.test.mjs`、`test/dsh-version-compat.test.mjs` 并新增 `test/v072-regressions.test.mjs`。

## 0.7.1

- **纯 `MITNC-1.0` 许可收口**：统一采用官方冻结版 88 行 `MIT + NO CLAUDE License (MITNC-1.0)`（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`，`Copyright (c) 2026 liuwenjie74`），为全部 `lib/*.js` 顶部补齐 SPDX 标识，`package.json` `files` 精简为 `["lib", "locale", "LICENSE", "cordis.patch.yml"]`，同步更新文档与测试元数据。
- **深度节 Token 优化**：
  - **工具级 Top-K 按需披露**：`ManagerConfig` 新增 `toolDisclosureLimit`（默认 `8`，`0` 为整服披露）；路由工具 `mcp__router__search_and_activate` 新增可选参数 `toolNames`（增量合并披露，支持短名与完整名）、`topK`、`all`；`lib/router-scoring.js` 新增 `selectServerTools()` 并在返回文本以紧凑单行提示未披露工具短名。
  - **KV Cache 前缀缓存保护**：`ManagerConfig` 新增 `disclosurePolicy`（`'turn' | 'session-append'`，默认 `'turn'`）与 `idleTurnsBeforeHide`（默认 `0`），支持会话内增量累加披露及连续闲置轮次后再隐藏，减少前缀击穿。
  - **可选路由描述极简目录**：`ManagerConfig` 新增 `includeCatalogInRouterDescription`（默认 `false`），开启后仅在服务器名集合变化时将紧凑可用服务器名称清单（最多 20 个）附于路由描述末尾。
  - **Schema 压缩与返回结果瘦身**：显式 server 新增 `compactSchema`（默认 `false`）、`minifyJsonResult`（默认 `true`，长度 `>= 128` 的合法 JSON 对象/数组无损压缩）、`maxResultChars`（默认 `0`，超限保留前 70% + 后 20% 并提示省略字符数）。
- **`v0.7.0` 复扫细节修复**：
  - `lib/redact.js`：将 4 个敏感字段正则提取至模块顶层预编译复用；`redactPemPrivateKeys()` 改为单遍线性扫描并补齐多段孤立 `-----END ... PRIVATE KEY-----` 尾块脱敏（不误伤普通证书）；`appendRedactedCause()` 跳过 `cause === null`；敏感字段集补充 `auth_token`、`csrf_token`、`x-csrf-token`、`id_token`、`session_token`。
  - `lib/server-runtime.js`：首次激活完成后 `refresh` 不再挂接已结束的激活信号；`onToolsChanged` 在已销毁、已切代或当前代刷新信号已中止时跳过误报 `error` 日志。

## 0.7.0

- **许可协议升级（MITNC-1.0）**：将根 `LICENSE` 切换为官方冻结版 88 行 `MIT + NO CLAUDE License (MITNC-1.0)`（`SPDX-License-Identifier: LicenseRef-MITNC-1.0`，`Copyright (c) 2026 liuwenjie74`）；`package.json` 更新为 `"license": "SEE LICENSE IN LICENSE"`；`lib/redact.js`、`lib/router-scoring.js` 顶部添加 SPDX 标识。
- **DeepSeek Harness 新版本兼容（`0.3.0-rc.5` & `0.4.0-alpha.1`）**：将 `engines.dsh` 与 `peerDependencies`（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-subprocess`）扩展至 `>=0.3.0-rc.1 <0.5.0-0`；CI `dsh-compat` 矩阵扩展至 `[0.3.0-rc.1, 0.3.0-rc.3, 0.3.0-rc.5, 0.4.0-alpha.1]` 并为各版本安装配套 `@deepseek-ai/cordis`；`lib/dsh-adapter.js` 的 `on(event, handler, options)` 仅透传对象类型的 `options` 防止布尔值触发 `0.4.0-alpha.1` `EventOptions` 破坏性变更；强化 `test/dsh-version-compat.test.mjs` 的 PTC `mcp__*__*` 工具注册与会话行为校验，并在 `README.md` 补充纯 PTC 根 fail-open 说明。
- **全量扫描缺陷修复**：
  - `[H-2]` `lib/index.js`：将 `extractHeaderSecrets` 升级为 `extractConfigSecrets(config)`（同时覆盖 `config.headers` 与 `stdio` 的 `config.env` 敏感键值，保留 `extractHeaderSecrets` 兼容导出），并将 `cleanup()` 中两处 `String(error)` 替换为 `redactError(error, configSecrets)`。
  - `[H-3]` `lib/redact.js`：新增线性扫描 PEM 私钥块脱敏（无回溯正则）；URL userinfo 协议扩展至 `postgres(ql)://`、`mysql://`、`redis(s)://`、`mongodb(+srv)://`、`amqps?://`；扩充 `SECRET_QUERY_PARAMS`（`client_secret`、`x-amz-signature`、`x-amz-security-token`、`x-amz-credential`、`id_token`、`session_token`）；新增敏感 JSON/KV 字段脱敏（`access_token`、`refresh_token`、`api_key`、`apikey`、`client_secret`、`password`、`private_key`、`x-auth-token`）；无引号 `Authorization` / `X-API-Key` 排除 `}`/`]`/`)` 边界；`redactError()` 递归附带脱敏后的 `error.cause`（最大深度 3 + `WeakSet` 环保护）。
  - `[M-1]` `lib/tool-router.js`：为共享路由工具 `mcp__router__search_and_activate` 补充 `timeoutMs: 180000`。
  - `[M-2]` `lib/index.js`：`supportedOutputSchema()` 先经 `normalizeInputSchema()` 清洗后再调用 `assertSupportedJsonSchema()`；`createExecutor()` 改用 `exec?.agent` 与 `exec?.signal`。
  - `[M-3]` `lib/server-runtime.js`：为每代连接维护 `refreshAbortController`（在 `hardClose`、`onUnexpectedClose`、`dispose` 及激活失败时中止），通过 `AbortSignal.any` 与激活信号合并后传入目录发现。
  - `[M-4]` `lib/router-scoring.js`：`selectRoute()` 全局提取查询中的所有 `mcp__<server>__` 前缀，命中多个不同已注册服务器时不自动激活，返回候选列表供澄清。
  - `[L-1]` `lib/index.js`：`validateServerConfig()` 增加 `SERVER_NAME_PATTERN` 校验。

## 0.6.4

- **脱敏正则尾项补齐**：`lib/redact.js` 为 `Authorization` / `Proxy-Authorization` / `X-API-Key` 的 `key=value` 参数值支持分号分隔的 header 名列表（`(?:;[A-Za-z0-9_-]+)*`），修复 AWS SigV4 `SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=...` 后续签名参数漏脱，同时保留 `; X-Next: ok` 与 `; status=403` 等分号后无关字段；双引号/单引号单反斜杠转义 JSON 规则改为 `(?:\\\\|\\[^"\\]|[^"\\])*` 与 `(?:\\\\|\\[^'\\]|[^'\\])*`，覆盖 `\t` / `\n` / `\uXXXX` 且不越过闭合转义引号。
- **状态顺序与性能收敛**：`lib/universal-manager.js` 的 `reveal()` 将受管未纳管/排除服务器早退移至 `agentRecord` 惰性纳管及 `bypassUntilTurnEnd` 检查之前，避免旁路或受限会话路由 `excludeServers` 受管服务器误抛错；`lib/tool-router.js` 在 `registerRouterCompatibleTool` 的 `notifyRouterState` 异常回滚中先执行 `disposeOrphan` 再按清理结果恢复 provenance 并通知状态变化，同时携带 `{ source: 'managed-tool' }` 供 `universal-manager.js` 校验 `hasExternalToolsChanged` 跳过真实宿主下的冗余 `refreshRestrictions`。

## 0.6.3

- **高危并发与状态机修复**：`registerRouterCompatibleTool` 注册与销毁受管工具时同步维持 `publishedTools` 与宿主状态一致（失败按原定义或清理恢复并安全通知 `notifyRouterState`），消除同步 `collision` 窗口导致清空活跃 Agent 已选与常驻服务器的问题；`createConnectedClient` 失败清理前先清空 `client.onclose` 并在 `activateResult` 内以 `activationSettled` 阻断前序连接的迟到 `onClose` 覆写共享 `connectingClient`；`replaceRestriction` 的 `finally` 块捕获 `hasExternalToolsChanged` 异常并放行 `TOOL_REGISTRY_UNAVAILABLE` 暂态，避免误触发 `failOpen()`。
- **契约对齐、缓存精度与路由容错**：修正 `package.json` 的 `exports` 为 `"./locale/*.json": "./locale/*.json"` 并新增 `locale/zh.json`；`mcp-catalog.js` 将参数缓存门控升级为带 `WeakSet` 环保护的 `isDeeplyFrozen()` 防浅冻结嵌套脏读；显式受管服务器命中 `excludeServers` 或缺省 `exec.agent` 时不再误触 `failOpen()`；保温重激活失败按快照回滚新增用户并在无需求时重启 `warmTimer`。
- **Schema 清洗、脱敏加固与性能优化**：`cleanSchemaNode` 跳过 `default`/`const`/`enum`/`examples`/`required` 等数据关键字，补充 `patternProperties`/`dependentSchemas` 识别并避免与 `anyOf`/`oneOf` 冲突注入 `type: 'object'`；`redact.js` 二次过滤过短/平凡 `bearer` 令牌，覆盖转义 JSON 引号、单行 `Cookie` 边界及多参数 `Digest`/`AWS4` 认证头；`extractQueryTokens` 对单字符拉丁/数字降权；`universal-manager.js` 支持多 owner 卸载重算 `excludeServers` 并集，并将 `suppressToolsChange` 提升到 `refreshRestrictions` 外层结合 `knownTools` 引用检测。

## 0.6.2

- **高危崩溃与状态机修复**：移除共享路由工具上非法的字符串 `guidance`（DSH 0.3.0 `ToolGuidance` 要求对象结构），将其合并至路由工具与参数 `description`；修复 `server-runtime.js` 在 `tools/list` 发现阶段取消导致的子进程泄漏、并发加入方未记录与首次发现失败幽灵重连问题；`dsh-adapter.js` `getAll()` 直出原始定义引用且 `mcp-catalog.js` 仅对不可变 `parameters` 启用 `WeakMap` 缓存，恢复缓存命中并消除可变参数脏读。
- **安全脱敏与路由匹配加固**：`extractHeaderSecrets` 仅提取敏感请求头并过滤短/常见字面量，消除 `HTTP 401` 类误脱敏；`redact.js` 新增 `wss?://userinfo@host`、JSON 引号 Auth/Key/Cookie 头、多分号 `Cookie`/`Set-Cookie` 与 `X-API-Key` 脱敏；`router-scoring.js` 支持中英混排无空格查询词元提取、剥离 `mcp__<serverName>__` 前缀并对工具名累计得分封顶。
- **并发同步、Schema 清洗与本地化元数据**：`universal-manager.js` 在 `suppressToolsChange` 退出最外层时核对工具名变化避免吞掉外源工具注册，同时冻结共享屏蔽列表并传递浅拷贝；`normalizeInputSchema` 补齐有 `properties` 但缺省 `type` 的 `'object'` 并带 `WeakSet` 环保护递归剥离嵌套 `$schema`/`$id`/`$comment`；新增 `locale/en.json`、`locale/zh-CN.json` 并规范 `package.json` 导出与 `dsh.bundle` 字段，区分常驻服务器激活提示文案。
- **门禁与测试卫生**：CI `dsh-compat` 补齐真实 `@deepseek-ai/dsh-tool-registry-ptc` 与 `@deepseek-ai/dsh-system-prompt` 校验；`mcp-protocol.test.mjs` 迁移至生产依赖 `@modelcontextprotocol/client` + `@modelcontextprotocol/core` 并补充 `StreamableHTTPClientTransport` 冒烟用例；`reconcileRegistrations` 回滚重注册失败时清理死句柄；隔离全局 `module.register()` 钩子至子进程。

## 0.6.1

- **路由器中文智能化**：拆分 `lib/router-scoring.js`，支持连续 CJK 2-gram 匹配、双向 `routingHints`、字段分层权重（`serverName > routingHints > toolName > description`）及工具描述总分封顶；零命中或无效 `serverName` 列出可用服务器，补充 `ToolDefinition.guidance` 与下一步调用提示。
- **配置与可观测性**：为 `ManagerConfig` 与全部 server 字段补全 `.description()`，在 `package.json` 补充 `dsh.bundle` 展示元数据；catalog 签名变更时输出脱敏汇总 `info` 日志。
- **性能与并发加固**：`mcp-catalog` 使用 `WeakMap` 指纹缓存消除每事件全量深拷贝；`universal-manager` 在 `replaceRestriction` 期间屏蔽自身同步 `tools/change` 重入并复用共享排序列表；限制 `retiredAgents` 清理重试上限（3 次）。
- **边界与依赖精简**：`canonicalJson` 支持循环引用安全检测；`reconcileRegistrations` 改为副本操作并收集回滚错误；补齐 `toolCallTimeoutMs` 校验、`!nextCursor` 兼容与重连指数退避；生产依赖切换至轻量的 `@modelcontextprotocol/client` + `@modelcontextprotocol/core`；修复 `test/host-runtime-compat.test.mjs` 对无作用域包路径及开发态的兼容；清理历史规划文档。

## 0.6.0

- **独立维护与包名重构**：包名改为无作用域 `dsh-mcp-lazy`，仓库链接指向 `liuwenjie74/dsh-mcp-lazy`。
- **DSH 0.3.0 兼容适配**：优先适配 `ctx.tools.getAll()`，兼容 `TOOL_REGISTRY_UNAVAILABLE` 暂态、`PtcToolRegistry`，放行原生 `toolLoading: on-demand`（`load_tools`）并新增 `excludeServers` 白名单。
- **高危缺陷修复**：新增 `lib/redact.js` 凭据脱敏；修复冷激活幽灵重连、失败用户未回滚、并发 `AbortSignal` 误杀、`inputSchema` 未清洗整服回滚、`autoActivate` / `releaseOnTurnEnd: false` 误隐藏、热重载活跃 Agent 未纳管、包装注册表指纹校验及 `AggregateError` 隔离。
