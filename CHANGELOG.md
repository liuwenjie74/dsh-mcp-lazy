# Changelog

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
