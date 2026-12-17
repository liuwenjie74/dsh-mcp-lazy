# Changelog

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
