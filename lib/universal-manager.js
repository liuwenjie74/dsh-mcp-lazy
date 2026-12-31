// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { buildMcpCatalog, parseMcpPublicName } from './mcp-catalog.js'
import { optimizeResultText } from './result-optimizer.js'
import {
  ROUTER_TOOL_DESCRIPTION,
  ROUTER_TOOL_NAME,
  getRouterEntryStatus,
  getRouterServerPolicy,
  registerRouterVisibility,
  updateRouterDescription
} from './tool-router.js'

const managers = new WeakMap()
const MAX_RETIRED_RETRIES = 3
const DEFAULT_TOOL_DISCLOSURE_LIMIT = 8
const MAX_ROUTER_DESC_SERVERS = 20
const DEFAULT_MANAGER_OPTIONS = Object.freeze({
  toolDisclosureLimit: DEFAULT_TOOL_DISCLOSURE_LIMIT,
  disclosurePolicy: 'turn',
  idleTurnsBeforeHide: 0,
  includeCatalogInRouterDescription: false,
  minifyPassiveJsonResult: false,
  maxPassiveResultChars: 0
})

function nonNegativeInt(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

function isControlTool(serverName, toolName) {
  return toolName === `mcp__${serverName}__activate` || toolName === `mcp__${serverName}__deactivate`
}

function effectiveServerToolNames(server, managed = false) {
  return managed
    ? server.toolNames.filter((name) => !isControlTool(server.serverName, name))
    : server.toolNames
}

function emptyCatalog() {
  return {
    signature: 'empty',
    servers: new Map(),
    passthrough: new Set(),
    summary: { admitted: [], skipped: [], invalid: [] }
  }
}

function aggregate(errors, message) {
  return new AggregateError(errors, message)
}

function collectSafeErrorTags(error, tags = new Set()) {
  if (error instanceof AggregateError) {
    if (error.errors.length === 0) tags.add(error.name || 'AggregateError')
    for (const inner of error.errors) collectSafeErrorTags(inner, tags)
    return tags
  }
  if (error instanceof Error) {
    const label = error.code ? `${error.name || 'Error'}:${String(error.code)}` : (error.name || 'Error')
    tags.add(label)
    return tags
  }
  tags.add('unknown error')
  return tags
}

function safeMessage(error) {
  if (error instanceof AggregateError) {
    const tags = [...collectSafeErrorTags(error)]
    return tags.length > 0 ? `AggregateError(${tags.join(', ')})` : 'AggregateError'
  }
  if (error instanceof Error) {
    return error.code ? `${error.name || 'Error'}:${String(error.code)}` : (error.name || 'Error')
  }
  return 'unknown error'
}

function isRegistryUnavailableError(error) {
  if (error?.code === 'TOOL_REGISTRY_UNAVAILABLE') return true
  if (error instanceof AggregateError) {
    return error.errors.some((item) => isRegistryUnavailableError(item))
  }
  return false
}

function setsEqual(left, right) {
  if (left.size !== right.size) return false
  for (const item of left) if (!right.has(item)) return false
  return true
}

function normalizeOwnerConfig(options = {}) {
  return {
    excludeServers: new Set(options.excludeServers ?? []),
    toolDisclosureLimit: nonNegativeInt(options.toolDisclosureLimit, DEFAULT_MANAGER_OPTIONS.toolDisclosureLimit),
    disclosurePolicy: options.disclosurePolicy === 'session-append' ? 'session-append' : DEFAULT_MANAGER_OPTIONS.disclosurePolicy,
    idleTurnsBeforeHide: nonNegativeInt(options.idleTurnsBeforeHide, DEFAULT_MANAGER_OPTIONS.idleTurnsBeforeHide),
    includeCatalogInRouterDescription: Boolean(options.includeCatalogInRouterDescription),
    minifyPassiveJsonResult: Boolean(options.minifyPassiveJsonResult),
    maxPassiveResultChars: nonNegativeInt(options.maxPassiveResultChars, DEFAULT_MANAGER_OPTIONS.maxPassiveResultChars)
  }
}

function needsPostExecuteListener(record) {
  return record.minifyPassiveJsonResult || record.maxPassiveResultChars > 0 || record.idleTurnsBeforeHide > 0
}

function recomputeManagerConfig(record) {
  const nextExclude = new Set()
  const next = { ...DEFAULT_MANAGER_OPTIONS }
  // 多 owner 共存时：excludeServers 取并集；其余配置按非默认值优先、多个非默认以最新注册 owner 为准，
  // 避免 cordis.patch.yml 自动注入的默认 manager 覆盖用户自定义配置。
  for (const ownerEntry of record.owners.values()) {
    for (const serverName of ownerEntry.config.excludeServers) nextExclude.add(serverName)
    for (const key of Object.keys(DEFAULT_MANAGER_OPTIONS)) {
      if (ownerEntry.config[key] !== DEFAULT_MANAGER_OPTIONS[key]) {
        next[key] = ownerEntry.config[key]
      }
    }
  }
  const excludeChanged = !setsEqual(record.excludeServers, nextExclude)
  const includeCatalogChanged = record.includeCatalogInRouterDescription !== next.includeCatalogInRouterDescription
  const configChanged =
    record.toolDisclosureLimit !== next.toolDisclosureLimit ||
    record.disclosurePolicy !== next.disclosurePolicy ||
    record.idleTurnsBeforeHide !== next.idleTurnsBeforeHide ||
    includeCatalogChanged ||
    record.minifyPassiveJsonResult !== next.minifyPassiveJsonResult ||
    record.maxPassiveResultChars !== next.maxPassiveResultChars

  if (excludeChanged) record.excludeServers = nextExclude
  record.toolDisclosureLimit = next.toolDisclosureLimit
  record.disclosurePolicy = next.disclosurePolicy
  record.idleTurnsBeforeHide = next.idleTurnsBeforeHide
  record.includeCatalogInRouterDescription = next.includeCatalogInRouterDescription
  record.minifyPassiveJsonResult = next.minifyPassiveJsonResult
  record.maxPassiveResultChars = next.maxPassiveResultChars

  return { excludeChanged, includeCatalogChanged, configChanged }
}

function applyEffectiveConfigChanges(record, diff, { syncListener = true } = {}) {
  if (syncListener) syncPostExecuteListener(record)
  if (diff.configChanged) {
    record.adapter.log(
      'info',
      `mcp-lazy manager: effective config updated; disclosurePolicy=${record.disclosurePolicy}, idleTurnsBeforeHide=${record.idleTurnsBeforeHide}, toolDisclosureLimit=${record.toolDisclosureLimit}, includeCatalogInRouterDescription=${record.includeCatalogInRouterDescription}, minifyPassiveJsonResult=${record.minifyPassiveJsonResult}, maxPassiveResultChars=${record.maxPassiveResultChars}`
    )
  }
  if (diff.excludeChanged) record.controller.reconcile()
  if (diff.includeCatalogChanged) {
    record.lastRouterCatalogKey = undefined
    if (record.includeCatalogInRouterDescription) syncRouterDescription(record)
    else restoreDefaultRouterDescription(record)
  }
}

function installUniversalManager(adapter, options = {}) {
  if (!adapter?.supported || (typeof adapter.identity !== 'object' && typeof adapter.identity !== 'function')) {
    adapter?.log?.('error', 'mcp-lazy manager: universal DSH capabilities are unavailable; leaving tools unchanged')
    return () => {}
  }

  const ownerConfig = normalizeOwnerConfig(options)
  const existing = managers.get(adapter.identity)
  if (existing !== undefined) {
    const owner = {}
    existing.owners.set(owner, { adapter, config: ownerConfig })
    const diff = recomputeManagerConfig(existing)
    applyEffectiveConfigChanges(existing, diff)
    return createOwnerDisposer(existing, owner)
  }

  const record = createManagerRecord(adapter, options)
  const owner = {}
  record.owners.set(owner, { adapter, config: ownerConfig })
  recomputeManagerConfig(record)
  record.resourceOwner = owner
  managers.set(adapter.identity, record)
  try {
    record.routerDisposer = registerRouterVisibility(adapter, record.controller)
    record.listenerDisposers = installListeners(adapter, record)
    if (needsPostExecuteListener(record)) {
      record.postExecuteDisposer = installPostExecuteListener(adapter, record)
    }
    record.controller.reconcile()
    for (const agent of adapter.listAgents?.() ?? []) {
      record.controller.onAgentCreated({ agent })
    }
  } catch (error) {
    managers.delete(adapter.identity)
    const cleanupErrors = cleanupManager(record)
    adapter.log('error', `mcp-lazy manager: setup failed; leaving tools unchanged (${safeMessage(error)})`)
    for (const cleanupError of cleanupErrors) {
      adapter.log('error', `mcp-lazy manager: setup cleanup failed (${safeMessage(cleanupError)})`)
    }
    return () => {}
  }
  return createOwnerDisposer(record, owner)
}

function createManagerRecord(adapter, options = {}) {
  const record = {
    adapter,
    excludeServers: new Set(options.excludeServers ?? []),
    toolDisclosureLimit: nonNegativeInt(options.toolDisclosureLimit, DEFAULT_TOOL_DISCLOSURE_LIMIT),
    disclosurePolicy: options.disclosurePolicy === 'session-append' ? 'session-append' : 'turn',
    idleTurnsBeforeHide: nonNegativeInt(options.idleTurnsBeforeHide, 0),
    includeCatalogInRouterDescription: Boolean(options.includeCatalogInRouterDescription),
    minifyPassiveJsonResult: Boolean(options.minifyPassiveJsonResult),
    maxPassiveResultChars: nonNegativeInt(options.maxPassiveResultChars, 0),
    lastRouterCatalogKey: undefined,
    owners: new Map(),
    resourceOwner: undefined,
    agents: new Map(),
    retiredAgents: new Set(),
    retiredCleanupInProgress: false,
    catalog: emptyCatalog(),
    knownTools: undefined,
    reconciling: false,
    reconcilePending: false,
    suppressToolsChange: false,
    suppressedToolsChange: false,
    catalogFailureLogged: false,
    disposed: false,
    listenerDisposers: new Set(),
    postExecuteDisposer: undefined,
    orphanDisposers: new Set(),
    routerDisposer: undefined,
    controller: undefined
  }

  record.controller = {
    getEntries() {
      return [...routableServers(record).values()].map(server => routerEntryForServer(server, record.adapter))
    },
    getToolDisclosureLimit() {
      return record.toolDisclosureLimit
    },
    getDisclosurePolicy() {
      return record.disclosurePolicy
    },
    getIdleTurnsBeforeHide() {
      return record.idleTurnsBeforeHide
    },
    getRevealedToolNames(agent, serverName) {
      if (record.excludeServers.has(serverName)) return 'all'
      const routable = routableServers(record)
      const server = routable.get(serverName)
      if (server === undefined || server.policy?.autoActivate === true) return 'all'
      const agentRecord = resolveAgentRecord(record, agent)
      if (agentRecord === undefined) return undefined
      const selected = agentRecord.selectedToolsByServer.get(serverName)
      if (isServerSelected(agentRecord, serverName)) {
        return selected !== undefined ? new Set(selected) : 'all'
      }
      return selected !== undefined ? new Set(selected) : undefined
    },
    reconcile() {
      reconcile(record)
    },
    onAgentCreated(event) {
      onAgentCreated(record, event?.agent)
    },
    onTurnStopping(event) {
      onTurnStopping(record, event?.agent)
    },
    onAgentDisposed(event) {
      onAgentDisposed(record, event?.agent)
    },
    reveal(agent, serverName, options) {
      return reveal(record, agent, serverName, options)
    },
    clearPersistentSelection(serverName) {
      clearPersistentSelection(record, serverName)
    },
    onRouterStateChange(meta) {
      // 受管工具发布/卸载在真实宿主下已通过同步 tools/change -> reconcile() 刷新过，
      // 若外部工具引用未再变化则跳过重复的 refreshRestrictions。
      if (meta?.source === 'managed-tool' && record.knownTools !== undefined) {
        let changed = true
        try {
          changed = hasExternalToolsChanged(record)
        } catch (error) {
          if (isRegistryUnavailableError(error)) return
          changed = true
        }
        if (!changed) {
          syncRouterDescription(record)
          return
        }
      }
      refreshRestrictions(record)
      syncRouterDescription(record)
    }
  }
  return record
}

function installListeners(adapter, record) {
  const disposers = new Set()
  try {
    for (const [event, handler] of [
      ['tools/change', () => {
        if (record.suppressToolsChange) {
          record.suppressedToolsChange = true
          return
        }
        try {
          record.controller.reconcile()
        } catch (error) {
          record.adapter.log('error', `mcp-lazy manager: tools/change reconcile failed (${safeMessage(error)})`)
        }
      }],
      ['agent/created', event => record.controller.onAgentCreated(event)],
      ['agent/turn-stopping', event => record.controller.onTurnStopping(event)],
      ['agent/disposed', event => record.controller.onAgentDisposed(event)]
    ]) {
      const dispose = adapter.on(event, handler)
      if (typeof dispose !== 'function') throw new Error(`event listener ${event} did not return a disposer`)
      disposers.add(dispose)
    }
  } catch (error) {
    const errors = [error, ...disposeHandles(disposers)]
    throw aggregate(errors, 'manager listener installation failed')
  }
  return disposers
}

function installPostExecuteListener(adapter, record) {
  const dispose = adapter.on('tools/post-execute', createPostExecuteHandler(record))
  if (typeof dispose !== 'function') throw new Error('event listener tools/post-execute did not return a disposer')
  return dispose
}

function syncPostExecuteListener(record) {
  if (record.disposed) return
  const needed = needsPostExecuteListener(record)
  if (needed && record.postExecuteDisposer === undefined) {
    try {
      record.postExecuteDisposer = installPostExecuteListener(record.adapter, record)
    } catch (error) {
      record.adapter.log('error', `mcp-lazy manager: tools/post-execute listener installation failed (${safeMessage(error)})`)
    }
    return
  }
  if (!needed && record.postExecuteDisposer !== undefined) {
    const prev = record.postExecuteDisposer
    record.postExecuteDisposer = undefined
    try {
      prev()
    } catch (error) {
      record.orphanDisposers.add(prev)
      record.adapter.log('warn', `mcp-lazy manager: tools/post-execute listener disposal failed; retained for retry (${safeMessage(error)})`)
    }
  }
}

function createOwnerDisposer(record, owner) {
  let released = false
  return () => {
    if (released) {
      if (!record.disposed) return
      const retryErrors = cleanupManager(record)
      if (retryErrors.length > 0) throw aggregate(retryErrors, 'universal MCP manager cleanup retry failed')
      return
    }
    released = true
    const wasResourceOwner = record.resourceOwner === owner
    record.owners.delete(owner)
    if (record.owners.size > 0) {
      const diff = recomputeManagerConfig(record)
      if (wasResourceOwner) {
        try {
          const [nextOwner, nextOwnerEntry] = record.owners.entries().next().value
          transferManagerResources(record, [nextOwner, nextOwnerEntry.adapter])
        } catch (error) {
          record.disposed = true
          managers.delete(record.adapter.identity)
          const cleanupErrors = cleanupManager(record)
          throw aggregate([error, ...cleanupErrors], 'manager transfer failed; universal filtering was removed')
        }
      }
      applyEffectiveConfigChanges(record, diff, { syncListener: !wasResourceOwner })
      return
    }
    if (record.disposed) {
      const retryErrors = cleanupManager(record)
      if (retryErrors.length > 0) throw aggregate(retryErrors, 'universal MCP manager cleanup retry failed')
      return
    }
    record.disposed = true
    managers.delete(record.adapter.identity)
    const errors = cleanupManager(record)
    if (errors.length > 0) throw aggregate(errors, 'universal MCP manager cleanup failed')
  }
}

function transferManagerResources(record, [nextOwner, nextAdapter]) {
  const nextListeners = installListeners(nextAdapter, record)
  let nextPostExecute
  if (needsPostExecuteListener(record)) {
    try {
      nextPostExecute = installPostExecuteListener(nextAdapter, record)
    } catch (error) {
      const cleanupErrors = disposeHandles(nextListeners)
      throw aggregate([error, ...cleanupErrors], 'manager post-execute listener transfer failed')
    }
  }
  let transferError
  try {
    record.routerDisposer.transferTo(nextAdapter)
  } catch (error) {
    transferError = error
  }

  const previousListeners = record.listenerDisposers
  const previousPostExecute = record.postExecuteDisposer
  record.listenerDisposers = nextListeners
  record.postExecuteDisposer = nextPostExecute
  record.resourceOwner = nextOwner
  record.adapter = nextAdapter
  const cleanupErrors = disposeHandles(previousListeners)
  for (const dispose of previousListeners) record.orphanDisposers.add(dispose)
  if (previousPostExecute !== undefined) {
    try {
      previousPostExecute()
    } catch (error) {
      record.orphanDisposers.add(previousPostExecute)
      if (error instanceof AggregateError) cleanupErrors.push(...error.errors)
      else cleanupErrors.push(error)
    }
  }
  if (transferError !== undefined) {
    refreshRestrictions(record)
    throw aggregate([transferError, ...cleanupErrors], 'manager resource ownership transfer failed')
  }
  if (cleanupErrors.length > 0) {
    throw aggregate(cleanupErrors, 'previous manager resource cleanup failed after transfer')
  }
}

function cleanupManager(record) {
  const errors = []

  for (const agentRecord of record.agents.values()) record.retiredAgents.add(agentRecord)
  record.agents.clear()
  for (const agentRecord of [...record.retiredAgents]) {
    const cleanupErrors = disposeRestrictionHandles(agentRecord)
    errors.push(...cleanupErrors)
    if (agentRecord.restrictions.size === 0) record.retiredAgents.delete(agentRecord)
  }

  if (record.postExecuteDisposer !== undefined) {
    const prev = record.postExecuteDisposer
    try {
      prev()
      record.postExecuteDisposer = undefined
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors)
      else errors.push(error)
    }
  }
  errors.push(...disposeHandles(record.listenerDisposers))
  errors.push(...disposeHandles(record.orphanDisposers))
  record.catalog = emptyCatalog()

  if (record.routerDisposer !== undefined) {
    try {
      record.routerDisposer()
      record.routerDisposer = undefined
    } catch (error) { errors.push(error) }
  }
  return errors
}

function disposeHandles(handles) {
  const errors = []
  for (const dispose of [...handles].reverse()) {
    try {
      dispose()
      handles.delete(dispose)
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors)
      else errors.push(error)
    }
  }
  return errors
}

function reconcile(record) {
  if (record.disposed) return
  if (record.reconciling) {
    record.reconcilePending = true
    return
  }

  record.reconciling = true
  try {
    retryRetiredAgents(record)
    do {
      record.reconcilePending = false
      let next
      try {
        const schemas = record.adapter.listToolSchemas()
        record.knownTools = collectToolMap(schemas)
        next = buildMcpCatalog({
          schemas,
          getDefinition: name => record.adapter.getTool(name),
          routerName: ROUTER_TOOL_NAME,
          excludeServers: record.excludeServers
        })
      } catch (error) {
        record.catalog = emptyCatalog()
        if (isRegistryUnavailableError(error)) {
          // 根注册表暂不可用（如热切换瞬态）：解除临时 mask 等待下一次 tools/change 恢复，不置 bypass。
          for (const agentRecord of record.agents.values()) {
            const cleanupErrors = disposeRestrictionHandles(agentRecord)
            if (cleanupErrors.length > 0) {
              record.adapter.log('error', `mcp-lazy manager: transient restriction cleanup incomplete (${safeMessage(aggregate(cleanupErrors, 'transient restriction cleanup failed'))})`)
            }
          }
          continue
        }
        if (!record.catalogFailureLogged) {
          record.catalogFailureLogged = true
          record.adapter.log('error', `mcp-lazy manager: catalog unavailable; leaving tools unchanged (${safeMessage(error)})`)
        }
        for (const agentRecord of record.agents.values()) {
          failOpen(record, agentRecord, error)
        }
        continue
      }

      record.catalogFailureLogged = false
      if (next.signature === record.catalog.signature) continue
      record.catalog = next
      const summary = next.summary ?? { admitted: [...next.servers.keys()], skipped: [], invalid: [] }
      if (summary.admitted.length > 0 || summary.skipped.length > 0 || summary.invalid.length > 0) {
        record.adapter.log(
          'info',
          `mcp-lazy manager: catalog updated; admitted=[${summary.admitted.join(',')}], skipped=[${summary.skipped.join(',')}], passthrough(invalid)=[${summary.invalid.join(',')}]`
        )
      }
      refreshRestrictions(record, { retryRetired: false })
      syncRouterDescription(record)
    } while (record.reconcilePending && !record.disposed)
  } finally {
    record.reconciling = false
  }
}

function onAgentCreated(record, agent) {
  if (record.disposed || agent === undefined || agent === null || record.agents.has(agent)) return
  const agentRecord = {
    agent,
    selectedServer: undefined,
    selectedToolsByServer: new Map(),
    idleTurnsByServer: new Map(),
    usedServersInCurrentTurn: new Set(),
    persistentSelectedServers: new Set(),
    restrictions: new Set(),
    bypassUntilTurnEnd: false,
    failureLogged: false
  }
  record.agents.set(agent, agentRecord)
  try {
    replaceRestriction(record, agentRecord)
  } catch (error) {
    failOpen(record, agentRecord, error)
  }
}

function resolveAgentRecord(record, execAgent) {
  if (execAgent === undefined || execAgent === null) return undefined
  const direct = record.agents.get(execAgent)
  if (direct !== undefined) return direct
  for (const agentRecord of record.agents.values()) {
    if (agentRecord.agent === execAgent) return agentRecord
    if (agentRecord.agent?.ctx !== undefined && agentRecord.agent.ctx === execAgent) return agentRecord
    if (execAgent?.ctx !== undefined && agentRecord.agent?.ctx === execAgent.ctx) return agentRecord
  }
  return undefined
}

function createPostExecuteHandler(record) {
  return async (exec, result, next) => {
    const decision = typeof next === 'function' ? await next() : { kind: 'accept' }
    try {
      if (record.disposed) return decision
      const parsed = typeof exec?.name === 'string' && exec.name !== ROUTER_TOOL_NAME
        ? parseMcpPublicName(exec.name)
        : undefined
      if (record.idleTurnsBeforeHide > 0 && parsed !== undefined) {
        const agentRecord = resolveAgentRecord(record, exec?.agent)
        if (
          agentRecord !== undefined &&
          (
            agentRecord.idleTurnsByServer.has(parsed.serverName) ||
            (agentRecord.selectedServer === parsed.serverName && !agentRecord.persistentSelectedServers.has(parsed.serverName))
          )
        ) {
          agentRecord.idleTurnsByServer.set(parsed.serverName, 0)
          agentRecord.usedServersInCurrentTurn.add(parsed.serverName)
        }
      }
      const optimizeEnabled = record.minifyPassiveJsonResult || record.maxPassiveResultChars > 0
      if (
        !optimizeEnabled ||
        decision?.kind !== 'accept' ||
        decision.value !== undefined ||
        Object.hasOwn(decision, 'value') ||
        result?.isError === true ||
        parsed === undefined
      ) {
        return decision
      }
      const resultOptions = {
        minifyJsonResult: record.minifyPassiveJsonResult,
        maxResultChars: record.maxPassiveResultChars
      }
      const server = record.catalog.servers.get(parsed.serverName)
      if (server === undefined) return decision
      // 仅改写已准入且非受管/非冲突的被动接管服务器，避免越界覆盖显式 server 或 collision 服务器结果。
      const status = getRouterEntryStatus(record.adapter, routerEntryForServer(server, record.adapter))
      if (!status.available || status.kind !== 'passive') return decision
      const sourceContent = Array.isArray(decision.content) ? decision.content : result?.content
      if (!Array.isArray(sourceContent)) return decision
      let changed = false
      const nextContent = sourceContent.map((block) => {
        if (!block || typeof block !== 'object' || Array.isArray(block) || block.type !== 'text' || typeof block.text !== 'string') {
          return block
        }
        const nextText = optimizeResultText(block.text, resultOptions)
        if (nextText === block.text) return block
        changed = true
        return { ...block, text: nextText }
      })
      return changed ? { ...decision, kind: 'accept', content: nextContent } : decision
    } catch {
      return decision
    }
  }
}

function onTurnStopping(record, agent) {
  const agentRecord = resolveAgentRecord(record, agent)
  if (agentRecord === undefined || record.disposed) return
  const wasBypassed = agentRecord.bypassUntilTurnEnd
  const usedInTurn = new Set(agentRecord.usedServersInCurrentTurn)
  agentRecord.usedServersInCurrentTurn.clear()
  agentRecord.bypassUntilTurnEnd = false
  agentRecord.failureLogged = false
  if (record.disclosurePolicy === 'session-append') {
    // 会话内增量累加策略：轮末不重新隐藏已披露工具；若本轮曾触发 failOpen，则恢复当前会话屏蔽集。
    if (wasBypassed) {
      try {
        replaceRestriction(record, agentRecord)
      } catch (error) {
        failOpen(record, agentRecord, error)
      }
    }
    return
  }
  if (record.idleTurnsBeforeHide > 0) {
    for (const [serverName, idleCount] of [...agentRecord.idleTurnsByServer]) {
      if (usedInTurn.has(serverName)) {
        // 本轮发生过路由或直接工具调用，不算空闲轮次，仅重置计数。
        agentRecord.idleTurnsByServer.set(serverName, 0)
        continue
      }
      const nextCount = idleCount + 1
      if (nextCount >= record.idleTurnsBeforeHide) {
        agentRecord.idleTurnsByServer.delete(serverName)
        if (!agentRecord.persistentSelectedServers.has(serverName)) {
          agentRecord.selectedToolsByServer.delete(serverName)
        }
        if (agentRecord.selectedServer === serverName) agentRecord.selectedServer = undefined
      } else {
        agentRecord.idleTurnsByServer.set(serverName, nextCount)
      }
    }
  } else {
    agentRecord.idleTurnsByServer.clear()
    for (const serverName of [...agentRecord.selectedToolsByServer.keys()]) {
      if (!agentRecord.persistentSelectedServers.has(serverName)) {
        agentRecord.selectedToolsByServer.delete(serverName)
      }
    }
    agentRecord.selectedServer = undefined
  }
  try {
    replaceRestriction(record, agentRecord)
  } catch (error) {
    failOpen(record, agentRecord, error)
  }
}

function onAgentDisposed(record, agent) {
  const agentRecord = resolveAgentRecord(record, agent)
  if (agentRecord === undefined) {
    retryRetiredAgent(record, agent)
    return
  }
  record.agents.delete(agentRecord.agent)
  const errors = disposeRestrictionHandles(agentRecord)
  if (agentRecord.restrictions.size > 0) record.retiredAgents.add(agentRecord)
  if (errors.length > 0) {
    record.adapter.log('error', `mcp-lazy manager: agent cleanup failed (${safeMessage(aggregate(errors, 'agent restriction cleanup failed'))})`)
  }
}

function retryRetiredAgent(record, agent) {
  retryRetiredAgents(record, agentRecord => agentRecord.agent === agent)
}

function retryRetiredAgents(record, predicate = () => true) {
  if (record.retiredCleanupInProgress) return
  record.retiredCleanupInProgress = true
  try {
    for (const agentRecord of [...record.retiredAgents]) {
      if (!predicate(agentRecord)) continue
      const errors = disposeRestrictionHandles(agentRecord)
      if (agentRecord.restrictions.size === 0) {
        record.retiredAgents.delete(agentRecord)
        continue
      }
      agentRecord.retiredRetryCount = (agentRecord.retiredRetryCount ?? 0) + 1
      if (agentRecord.retiredRetryCount >= MAX_RETIRED_RETRIES) {
        record.retiredAgents.delete(agentRecord)
        record.adapter.log('warn', `mcp-lazy manager: dropping retired agent cleanup after ${MAX_RETIRED_RETRIES} retries`)
      } else if (errors.length > 0) {
        record.adapter.log('error', `mcp-lazy manager: retired agent cleanup still incomplete (${safeMessage(aggregate(errors, 'retired restriction cleanup failed'))})`)
      }
    }
  } finally {
    record.retiredCleanupInProgress = false
  }
}

function routerEntryForServer(server, adapter) {
  return {
    serverName: server.serverName,
    routingHints: [],
    toolNames: server.toolNames,
    getDefinition: name => adapter.getTool(name),
    getCatalog: server.getCatalog
  }
}

function routableServers(record) {
  const servers = new Map()
  for (const [serverName, server] of record.catalog.servers) {
    const status = getRouterEntryStatus(record.adapter, routerEntryForServer(server, record.adapter))
    if (status.available && (status.kind === 'passive' || status.kind === 'managed')) {
      const policy = status.kind === 'managed'
        ? getRouterServerPolicy(record.adapter, serverName)
        : undefined
      servers.set(serverName, { ...server, policy })
    }
  }
  return servers
}

function collectToolMap(schemas) {
  const tools = new Map()
  for (const schema of schemas ?? []) {
    if (schema && typeof schema.name === 'string') tools.set(schema.name, schema)
  }
  return tools
}

function hasExternalToolsChanged(record) {
  if (record.knownTools === undefined) return true
  const current = collectToolMap(record.adapter.listToolSchemas())
  if (current.size !== record.knownTools.size) return true
  for (const [name, definition] of current) {
    if (!record.knownTools.has(name) || record.knownTools.get(name) !== definition) return true
  }
  return false
}

function exitToolsChangeSuppression(record, prevSuppress) {
  record.suppressToolsChange = prevSuppress
  if (prevSuppress || !record.suppressedToolsChange) return
  record.suppressedToolsChange = false
  if (record.disposed) return

  let changed = false
  try {
    changed = hasExternalToolsChanged(record)
  } catch (error) {
    if (isRegistryUnavailableError(error)) return
    changed = true
  }
  if (!changed) return

  if (record.reconciling) {
    record.reconcilePending = true
  } else {
    try {
      record.controller.reconcile()
    } catch (error) {
      record.adapter.log('error', `mcp-lazy manager: post-restrict reconcile failed (${safeMessage(error)})`)
    }
  }
}

function buildSharedDenyList(routable) {
  const all = []
  for (const server of routable.values()) {
    if (server.policy?.autoActivate !== true) all.push(...server.toolNames)
  }
  all.sort()
  return Object.freeze(all)
}

function applyRouterDescription(record, nextDescription) {
  const prevSuppress = record.suppressToolsChange
  record.suppressToolsChange = true
  try {
    updateRouterDescription(record.adapter, nextDescription)
    // 仅更新自身路由工具快照，避免覆盖并吞掉并发的外源 tools/change。
    if (record.knownTools !== undefined) {
      try {
        const routerTool = record.adapter.getTool(ROUTER_TOOL_NAME)
        if (routerTool !== undefined) {
          record.knownTools = new Map(record.knownTools)
          record.knownTools.set(ROUTER_TOOL_NAME, routerTool)
        }
      } catch {}
    }
    return true
  } catch (error) {
    record.adapter.log('warn', `mcp-lazy manager: router description sync failed (${safeMessage(error)})`)
    return false
  } finally {
    exitToolsChangeSuppression(record, prevSuppress)
  }
}

function restoreDefaultRouterDescription(record) {
  if (record.disposed) return
  applyRouterDescription(record, ROUTER_TOOL_DESCRIPTION)
}

function syncRouterDescription(record) {
  if (!record.includeCatalogInRouterDescription || record.disposed) return
  const names = [...routableServers(record).keys()].sort((left, right) => left.localeCompare(right))
  const key = names.join('\0')
  if (key === record.lastRouterCatalogKey) return
  const listed = names.slice(0, MAX_ROUTER_DESC_SERVERS)
  const suffix = names.length > MAX_ROUTER_DESC_SERVERS ? ` 等共 ${names.length} 个` : ''
  const nextDescription = listed.length > 0
    ? `${ROUTER_TOOL_DESCRIPTION} 当前可用服务器：${listed.join(', ')}${suffix}。`
    : ROUTER_TOOL_DESCRIPTION
  if (applyRouterDescription(record, nextDescription)) {
    record.lastRouterCatalogKey = key
  }
}

function isServerSelected(agentRecord, serverName) {
  return serverName === agentRecord.selectedServer ||
    agentRecord.persistentSelectedServers.has(serverName) ||
    agentRecord.idleTurnsByServer.has(serverName)
}

function refreshRestrictions(record, { retryRetired = true } = {}) {
  if (record.disposed) return
  if (retryRetired) retryRetiredAgents(record)
  const routable = routableServers(record)
  const sharedDenyList = buildSharedDenyList(routable)
  const prevSuppress = record.suppressToolsChange
  record.suppressToolsChange = true
  try {
    for (const agentRecord of record.agents.values()) {
      if (agentRecord.selectedServer !== undefined && !routable.has(agentRecord.selectedServer)) {
        agentRecord.selectedServer = undefined
      }
      for (const serverName of [...agentRecord.persistentSelectedServers]) {
        if (!routable.has(serverName)) agentRecord.persistentSelectedServers.delete(serverName)
      }
      for (const serverName of [...agentRecord.idleTurnsByServer.keys()]) {
        if (!routable.has(serverName)) agentRecord.idleTurnsByServer.delete(serverName)
      }
      for (const serverName of [...agentRecord.usedServersInCurrentTurn]) {
        if (!routable.has(serverName)) agentRecord.usedServersInCurrentTurn.delete(serverName)
      }
      for (const serverName of [...agentRecord.selectedToolsByServer.keys()]) {
        if (!routable.has(serverName)) agentRecord.selectedToolsByServer.delete(serverName)
      }
      if (agentRecord.bypassUntilTurnEnd) continue
      try {
        replaceRestriction(record, agentRecord, routable, sharedDenyList)
      } catch (error) {
        failOpen(record, agentRecord, error)
      }
    }
  } finally {
    exitToolsChangeSuppression(record, prevSuppress)
  }
}

function replaceRestriction(record, agentRecord, routable = routableServers(record), sharedDenyList) {
  if (agentRecord.bypassUntilTurnEnd) return
  if (agentRecord.selectedServer !== undefined && !routable.has(agentRecord.selectedServer)) {
    throw new Error(`selected MCP server "${agentRecord.selectedServer}" is no longer routable`)
  }

  let deny
  if (
    sharedDenyList !== undefined &&
    agentRecord.selectedServer === undefined &&
    agentRecord.persistentSelectedServers.size === 0 &&
    agentRecord.idleTurnsByServer.size === 0 &&
    agentRecord.selectedToolsByServer.size === 0
  ) {
    deny = sharedDenyList
  } else {
    deny = []
    for (const [serverName, server] of routable) {
      if (server.policy?.autoActivate === true) continue
      if (!isServerSelected(agentRecord, serverName)) {
        deny.push(...server.toolNames)
        continue
      }
      const allowedTools = agentRecord.selectedToolsByServer.get(serverName)
      if (allowedTools === undefined) continue
      for (const toolName of server.toolNames) {
        if (server.policy !== undefined && isControlTool(serverName, toolName)) continue
        if (!allowedTools.has(toolName)) deny.push(toolName)
      }
    }
    deny.sort()
  }
  const previous = new Set(agentRecord.restrictions)
  const prevSuppress = record.suppressToolsChange
  record.suppressToolsChange = true
  try {
    if (deny.length === 0) {
      const cleanupErrors = disposeRestrictionHandles(agentRecord, previous)
      if (cleanupErrors.length > 0) throw aggregate(cleanupErrors, 'restriction removal failed')
      return
    }

    let next
    try {
      next = record.adapter.restrictAgentTools(agentRecord.agent, [...deny])
      if (typeof next !== 'function') throw new Error('scoped tools.restrict did not return a disposer')
    } catch (error) {
      const cleanupErrors = disposeRestrictionHandles(agentRecord, previous)
      if (cleanupErrors.length === 0) throw error
      throw aggregate([error, ...cleanupErrors], 'restriction replacement and fail-open cleanup failed')
    }

    agentRecord.restrictions.add(next)
    const cleanupErrors = disposeRestrictionHandles(agentRecord, previous)
    if (cleanupErrors.length > 0) throw aggregate(cleanupErrors, 'old restriction cleanup failed')
  } finally {
    exitToolsChangeSuppression(record, prevSuppress)
  }
}

function disposeRestrictionHandles(agentRecord, handles = new Set(agentRecord.restrictions)) {
  const errors = []
  for (const restriction of handles) {
    if (!agentRecord.restrictions.has(restriction)) continue
    try {
      restriction()
      // A throwing disposer may still represent an active deny mask, so only a
      // successful call permits forgetting the handle.
      agentRecord.restrictions.delete(restriction)
    } catch (error) {
      if (error instanceof AggregateError) errors.push(...error.errors)
      else errors.push(error)
    }
  }
  return errors
}

function failOpen(record, agentRecord, error) {
  agentRecord.selectedServer = undefined
  agentRecord.usedServersInCurrentTurn.clear()
  for (const serverName of [...agentRecord.selectedToolsByServer.keys()]) {
    if (!agentRecord.persistentSelectedServers.has(serverName)) {
      agentRecord.selectedToolsByServer.delete(serverName)
    }
  }
  for (const serverName of [...agentRecord.idleTurnsByServer.keys()]) {
    if (!agentRecord.persistentSelectedServers.has(serverName)) {
      agentRecord.idleTurnsByServer.delete(serverName)
    }
  }
  agentRecord.bypassUntilTurnEnd = true
  let failure = error
  const cleanupErrors = disposeRestrictionHandles(agentRecord)
  if (cleanupErrors.length > 0) failure = aggregate([error, ...cleanupErrors], 'manager failure and restriction cleanup failed')
  if (!agentRecord.failureLogged) {
    agentRecord.failureLogged = true
    const message = agentRecord.restrictions.size === 0
      ? 'mcp-lazy manager: scoped disclosure unavailable; agent left unrestricted'
      : 'mcp-lazy manager: scoped disclosure unavailable; restriction cleanup incomplete and retained for retry'
    record.adapter.log('error', `${message} (${safeMessage(failure)})`)
  }
  return failure
}

function clearPersistentSelection(record, serverName) {
  if (record.disposed) return
  let changed = false
  for (const agentRecord of record.agents.values()) {
    if (agentRecord.selectedServer === serverName) {
      agentRecord.selectedServer = undefined
      changed = true
    }
    if (agentRecord.persistentSelectedServers.delete(serverName)) changed = true
    if (agentRecord.idleTurnsByServer.delete(serverName)) changed = true
    if (agentRecord.usedServersInCurrentTurn.delete(serverName)) changed = true
    if (agentRecord.selectedToolsByServer.delete(serverName)) changed = true
  }
  if (changed) refreshRestrictions(record, { retryRetired: false })
}

function reveal(record, agent, serverName, { managed = false, selectedToolNames, appendTools = false } = {}) {
  if (managed && (record.excludeServers.has(serverName) || !record.catalog.servers.has(serverName))) {
    return '工具已直接可见'
  }
  let agentRecord = resolveAgentRecord(record, agent)
  if (agentRecord === undefined && typeof agent?.ctx?.tools?.restrict === 'function') {
    onAgentCreated(record, agent)
    agentRecord = resolveAgentRecord(record, agent)
  }
  if (agentRecord === undefined) throw new Error('requesting agent is not managed')
  if (agentRecord.bypassUntilTurnEnd) throw new Error('agent disclosure is bypassed until turn end')
  const routable = routableServers(record)
  const server = routable.get(serverName)
  if (server === undefined) {
    throw failOpen(record, agentRecord, new Error(`MCP server "${serverName}" is not admitted and routable`))
  }

  const prevSelectedServer = agentRecord.selectedServer
  const prevPersistentHad = agentRecord.persistentSelectedServers.has(serverName)
  const prevIdleVal = agentRecord.idleTurnsByServer.get(serverName)
  const prevUsedInTurn = agentRecord.usedServersInCurrentTurn.has(serverName)
  const prevSelectedServerPartial = prevSelectedServer !== undefined && agentRecord.selectedToolsByServer.has(prevSelectedServer)
    ? new Set(agentRecord.selectedToolsByServer.get(prevSelectedServer))
    : undefined
  const prevHadPartial = agentRecord.selectedToolsByServer.has(serverName)
  const prevPartial = prevHadPartial ? new Set(agentRecord.selectedToolsByServer.get(serverName)) : undefined
  const wasAlreadySelected = isServerSelected(agentRecord, serverName)

  const isPersistent = server.policy?.releaseOnTurnEnd === false || record.disclosurePolicy === 'session-append'
  if (isPersistent) {
    agentRecord.persistentSelectedServers.add(serverName)
  } else if (record.idleTurnsBeforeHide > 0) {
    agentRecord.selectedServer = serverName
    agentRecord.idleTurnsByServer.set(serverName, 0)
    agentRecord.usedServersInCurrentTurn.add(serverName)
  } else {
    if (agentRecord.selectedServer !== undefined && agentRecord.selectedServer !== serverName) {
      if (!agentRecord.persistentSelectedServers.has(agentRecord.selectedServer)) {
        agentRecord.selectedToolsByServer.delete(agentRecord.selectedServer)
      }
    }
    agentRecord.selectedServer = serverName
  }

  const effectiveAppend = appendTools || record.disclosurePolicy === 'session-append'
  const effectiveTools = effectiveServerToolNames(server, managed)
  const validSet = new Set(effectiveTools)
  if (Array.isArray(selectedToolNames)) {
    if (effectiveAppend && wasAlreadySelected && !prevHadPartial) {
      agentRecord.selectedToolsByServer.delete(serverName)
    } else {
      const nextTools = new Set(
        effectiveAppend && prevHadPartial ? agentRecord.selectedToolsByServer.get(serverName) : []
      )
      for (const name of selectedToolNames) {
        if (validSet.has(name)) nextTools.add(name)
      }
      if (validSet.size === 0 || nextTools.size >= validSet.size) {
        agentRecord.selectedToolsByServer.delete(serverName)
      } else {
        agentRecord.selectedToolsByServer.set(serverName, nextTools)
      }
    }
  } else {
    agentRecord.selectedToolsByServer.delete(serverName)
  }

  try {
    replaceRestriction(record, agentRecord, routable)
  } catch (error) {
    agentRecord.selectedServer = prevSelectedServer
    if (!prevPersistentHad) agentRecord.persistentSelectedServers.delete(serverName)
    if (prevIdleVal === undefined) agentRecord.idleTurnsByServer.delete(serverName)
    else agentRecord.idleTurnsByServer.set(serverName, prevIdleVal)
    if (!prevUsedInTurn) agentRecord.usedServersInCurrentTurn.delete(serverName)
    if (prevSelectedServer !== undefined && prevSelectedServerPartial !== undefined) {
      agentRecord.selectedToolsByServer.set(prevSelectedServer, prevSelectedServerPartial)
    }
    if (prevHadPartial) agentRecord.selectedToolsByServer.set(serverName, prevPartial)
    else agentRecord.selectedToolsByServer.delete(serverName)
    throw failOpen(record, agentRecord, error)
  }

  const activePartial = agentRecord.selectedToolsByServer.get(serverName)
  const visibleCount = activePartial !== undefined ? activePartial.size : effectiveTools.length
  return visibleCount < effectiveTools.length
    ? `${visibleCount}/${effectiveTools.length} 个工具已披露`
    : `${effectiveTools.length} 个工具已披露`
}

export { installUniversalManager }
