# Changelog

## 0.6.1

- **路由器中文智能化**：拆分 `lib/router-scoring.js`，支持连续 CJK 2-gram 匹配、双向 `routingHints`、字段分层权重（`serverName > routingHints > toolName > description`）及工具描述总分封顶；零命中或无效 `serverName` 列出可用服务器，补充 `ToolDefinition.guidance` 与下一步调用提示。
- **配置与可观测性**：为 `ManagerConfig` 与全部 server 字段补全 `.description()`，在 `package.json` 补充 `dsh.bundle` 展示元数据；catalog 签名变更时输出脱敏汇总 `info` 日志。
- **性能与并发加固**：`mcp-catalog` 使用 `WeakMap` 指纹缓存消除每事件全量深拷贝；`universal-manager` 在 `replaceRestriction` 期间屏蔽自身同步 `tools/change` 重入并复用共享排序列表；限制 `retiredAgents` 清理重试上限（3 次）。
- **边界与依赖精简**：`canonicalJson` 支持循环引用安全检测；`reconcileRegistrations` 改为副本操作并收集回滚错误；补齐 `toolCallTimeoutMs` 校验、`!nextCursor` 兼容与重连指数退避；生产依赖切换至轻量的 `@modelcontextprotocol/client` + `@modelcontextprotocol/core`；修复 `test/host-runtime-compat.test.mjs` 对无作用域包路径及开发态的兼容；清理历史规划文档。

## 0.6.0

- **独立维护与包名重构**：包名改为无作用域 `dsh-mcp-lazy`，仓库链接指向 `liuwenjie74/dsh-mcp-lazy`。
- **DSH 0.3.0 兼容适配**：优先适配 `ctx.tools.getAll()`，兼容 `TOOL_REGISTRY_UNAVAILABLE` 暂态、`PtcToolRegistry`，放行原生 `toolLoading: on-demand`（`load_tools`）并新增 `excludeServers` 白名单。
- **高危缺陷修复**：新增 `lib/redact.js` 凭据脱敏；修复冷激活幽灵重连、失败用户未回滚、并发 `AbortSignal` 误杀、`inputSchema` 未清洗整服回滚、`autoActivate` / `releaseOnTurnEnd: false` 误隐藏、热重载活跃 Agent 未纳管、包装注册表指纹校验及 `AggregateError` 隔离。
