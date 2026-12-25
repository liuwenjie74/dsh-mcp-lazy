// SPDX-License-Identifier: LicenseRef-MITNC-1.0
const REQUIRED_CAPABILITIES = [
  ['ctx.tools.register', (ctx) => ctx?.tools?.register],
  ['ctx.on', (ctx) => ctx?.on],
  ['ctx.effect', (ctx) => ctx?.effect]
]
const CORDIS_ORIGINAL = Symbol.for('cordis.original')
const CORDIS_IDENTITY_TOKENS = new WeakMap()

function resolveServiceIdentity(tools) {
  let original
  try {
    original = tools[CORDIS_ORIGINAL]
  } catch {
    return tools
  }
  const validOriginal = original !== null &&
    (typeof original === 'object' || typeof original === 'function')
  if (!validOriginal || original === tools) return tools

  let identity = CORDIS_IDENTITY_TOKENS.get(original)
  if (identity === undefined) {
    identity = Object.create(null)
    CORDIS_IDENTITY_TOKENS.set(original, identity)
  }
  return identity
}

function createDshAdapter(ctx) {
  const missing = REQUIRED_CAPABILITIES
    .filter(([, read]) => typeof read(ctx) !== 'function')
    .map(([name]) => name)
  if (missing.length > 0) {
    const reason = `unsupported DSH host; missing capabilities: ${missing.join(', ')}`
    ctx?.logger?.error?.(`mcp-lazy: ${reason}`)
    return { supported: false, reason }
  }
  return {
    supported: true,
    identity: resolveServiceIdentity(ctx.tools),
    registerTool: (definition) => ctx.tools.register(definition),
    // 仅透传对象类型的 EventOptions，避免布尔值误触 DSH 0.4.0+ 事件签名变更。
    on: (event, handler, options) => (
      typeof options === 'object' && options !== null && !Array.isArray(options)
        ? ctx.on(event, handler, options)
        : ctx.on(event, handler)
    ),
    effect: (factory, label) => ctx.effect(factory, label),
    log(level, message) {
      const logger = ctx.logger
      const method = typeof logger?.[level] === 'function' ? level : 'info'
      logger?.[method]?.(message)
    }
  }
}

function createUniversalDshAdapter(ctx) {
  const base = createDshAdapter(ctx)
  if (!base.supported) return base

  const hasGetAll = typeof ctx?.tools?.getAll === 'function'
  const hasSchemas = typeof ctx?.tools?.schemas === 'function'
  const missing = []
  if (!hasGetAll && !hasSchemas) missing.push('ctx.tools.getAll')
  if (typeof ctx?.tools?.get !== 'function') missing.push('ctx.tools.get')
  if (missing.length > 0) {
    return {
      ...base,
      supported: false,
      reason: `unsupported universal manager; missing capabilities: ${missing.join(', ')}`
    }
  }

  return {
    ...base,
    listToolSchemas: hasGetAll
      ? () => ctx.tools.getAll()
      : () => ctx.tools.schemas(),
    getTool: (name) => ctx.tools.get(name),
    listAgents: () => {
      try {
        return ctx?.get?.('agents')?.list?.() ?? ctx?.agents?.list?.()
      } catch {
        return undefined
      }
    },
    restrictAgentTools(agent, deny) {
      if (typeof agent?.ctx?.tools?.restrict !== 'function') {
        throw new Error('agent scoped tools.restrict is unavailable')
      }
      return agent.ctx.tools.restrict({ deny })
    }
  }
}

export { createDshAdapter, createUniversalDshAdapter }
