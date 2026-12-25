import { stableSchemaFingerprint } from './mcp-catalog.js'
import { candidateSummary, selectRoute } from './router-scoring.js'

const ROUTER_TOOL_NAME = 'mcp__router__search_and_activate'
const ROUTER_TOOL_TIMEOUT_MS = 180000
const ROUTER_TOOL_DESCRIPTION = '搜索并激活最匹配的 MCP 服务器。当你需要使用某类外部 MCP 工具但当前目录中仅看到本路由工具时，请先调用本工具搜索关键词或指定 serverName（传入空 query 可列出当前可用服务器）；激活成功后即可直接调用 mcp__<serverName>__* 工具。'
const registries = new WeakMap()

function textOutput() {
  return {
    schema: {
      type: 'object',
      properties: { content: { type: 'array', items: {} } },
      required: ['content'],
      additionalProperties: false
    },
    render(_args, value) {
      const text = (value.content ?? [])
        .filter((block) => block && typeof block === 'object' && block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      return [{ type: 'text', text }]
    }
  }
}

function firstEntryRecord(registry) {
  return registry.entries.values().next().value
}

function hasRouterSource(registry) {
  return registry.entries.size > 0 || registry.visibility !== undefined
}

function firstPublicationOwner(registry) {
  return firstEntryRecord(registry) ?? registry.visibility
}

function isPublicationOwner(registry, owner) {
  return registry.entries.get(owner?.entry?.serverName) === owner || registry.visibility === owner
}

function notifyRouterState(registry, meta) {
  registry.visibility?.controller.onRouterStateChange?.(meta)
}

function publishSharedRouter(registry, preferredOwner) {
  if (registry.sharedPublication !== undefined || registry.nativeOwner !== undefined || !hasRouterSource(registry)) return
  const owner = preferredOwner !== undefined && isPublicationOwner(registry, preferredOwner)
    ? preferredOwner
    : firstPublicationOwner(registry)
  const dispose = owner.adapter.registerTool(registry.definition)
  registry.sharedPublication = { owner, dispose, disposed: false }
  notifyRouterState(registry)
}

function unpublishSharedRouter(registry, { notify = true } = {}) {
  const publication = registry.sharedPublication
  if (publication === undefined) return
  registry.sharedPublication = undefined
  if (notify) notifyRouterState(registry)
  if (publication.disposed) return
  publication.disposed = true
  publication.dispose()
}

function combineErrors(primary, cleanup, message) {
  if (primary === undefined) return cleanup
  if (cleanup === undefined) return primary
  return new AggregateError([primary, cleanup], message)
}

function errorFromList(errors, message) {
  if (errors.length === 0) return undefined
  if (errors.length === 1) return errors[0]
  return new AggregateError(errors, message)
}

function disposeOrphan(registry, dispose) {
  try {
    dispose()
    registry.orphanDisposers.delete(dispose)
    return undefined
  } catch (error) {
    registry.orphanDisposers.add(dispose)
    return error
  }
}

function retryOrphanDisposers(registry) {
  const errors = []
  for (const dispose of [...registry.orphanDisposers]) {
    const error = disposeOrphan(registry, dispose)
    if (error !== undefined) errors.push(error)
  }
  return errors
}

function requireOrphanCleanup(registry) {
  const failure = errorFromList(retryOrphanDisposers(registry), 'retained router cleanup failed')
  if (failure !== undefined) throw failure
}

function maybeDeleteRegistry(registry) {
  if (
    registries.get(registry.identity) === registry &&
    !hasRouterSource(registry) &&
    registry.nativeOwner === undefined &&
    registry.orphanDisposers.size === 0
  ) {
    registries.delete(registry.identity)
  }
}

function retryRetainedCleanup(registry, message) {
  const failure = errorFromList(retryOrphanDisposers(registry), message)
  maybeDeleteRegistry(registry)
  if (failure !== undefined) throw failure
}

function releaseNativeOwner(registry, owner) {
  if (owner.disposed) {
    retryRetainedCleanup(registry, 'native-owner retained cleanup failed')
    return
  }
  owner.disposed = true
  let failure
  try { owner.dispose() } catch (error) { failure = error }
  if (registry.nativeOwner === owner) {
    registry.nativeOwner = undefined
    if (!hasRouterSource(registry)) maybeDeleteRegistry(registry)
    else {
      try { publishSharedRouter(registry) } catch (restoreError) {
        failure = combineErrors(failure, restoreError, 'native router disposal and shared-router restoration failed')
      }
    }
  }
  failure = combineErrors(
    failure,
    errorFromList(retryOrphanDisposers(registry), 'native-owner retained cleanup failed'),
    'native router disposal and retained cleanup failed'
  )
  maybeDeleteRegistry(registry)
  if (failure !== undefined) throw failure
}

function createRegistry(identity) {
  const registry = {
    identity,
    definition: undefined,
    entries: new Map(),
    visibility: undefined,
    nativeOwner: undefined,
    sharedPublication: undefined,
    orphanDisposers: new Set()
  }
  registry.definition = {
    name: ROUTER_TOOL_NAME,
    description: ROUTER_TOOL_DESCRIPTION,
    timeoutMs: ROUTER_TOOL_TIMEOUT_MS,
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '搜索关键词（中文/英文能力描述或工具名）；传入空 query 可列出当前可用服务器。'
        },
        serverName: {
          type: 'string',
          description: '已知目标服务器名称时可直接指定以精确激活，跳过模糊匹配。'
        }
      },
      required: ['query'],
      additionalProperties: false
    },
    output: textOutput(),
    execute: async (args, exec) => {
      const managed = [...registry.entries.values()].map((record) => record.entry)
      const passive = (registry.visibility?.controller.getEntries() ?? [])
        .filter((entry) => getRouterEntryStatusByRegistry(registry, entry).kind === 'passive')
      const route = selectRoute([...managed, ...passive], args)
      if (route.entry !== undefined) {
        const record = registry.entries.get(route.entry.serverName)
        let resultMessage
        let activated = true
        if (record === undefined) {
          resultMessage = await registry.visibility.controller.reveal(exec.agent, route.entry.serverName)
        } else {
          const activationResult = await record.entry.activate(exec.agent, exec.signal)
          activated = typeof activationResult === 'object' && activationResult !== null
            ? activationResult.ok === true
            : true
          resultMessage = typeof activationResult === 'object' && activationResult !== null
            ? activationResult.message
            : activationResult
          if (activated && registry.visibility !== undefined && exec?.agent) {
            await registry.visibility.controller.reveal(exec.agent, route.entry.serverName, { managed: true })
          }
        }
        const isPersistent = record?.policy?.releaseOnTurnEnd === false || record?.policy?.autoActivate === true
        const nextHint = !activated
          ? ''
          : isPersistent
            ? ` 下一步可直接调用 mcp__${route.entry.serverName}__* 工具；该服务器配置为常驻/跨轮保持可用。`
            : ` 下一步可直接调用 mcp__${route.entry.serverName}__* 工具；本轮若再次路由其他服务器将替换当前披露。`
        return {
          content: [{ type: 'text', text: `已选择 MCP 服务器 "${route.entry.serverName}"：${resultMessage}${nextHint}` }]
        }
      }
      return {
        content: [{
          type: 'text',
          text: candidateSummary(route.candidates, route.available, {
            invalidServerName: route.invalidServerName,
            query: args?.query
          })
        }]
      }
    }
  }
  registries.set(identity, registry)
  return registry
}

function entryToolNames(entry) {
  const names = entry.toolNames ?? entry.getCatalog().map(tool => tool.name)
  return new Set(names)
}

function sameSet(left, right) {
  if (left.size !== right.size) return false
  for (const value of left) if (!right.has(value)) return false
  return true
}

function definitionFingerprint(definition) {
  if (!definition || typeof definition !== 'object') return undefined
  return stableSchemaFingerprint({
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters
  })
}

function getRouterEntryStatusByRegistry(registry, entry) {
  if (registry.visibility === undefined || registry.nativeOwner !== undefined || registry.sharedPublication === undefined) {
    return { available: false, kind: 'unavailable' }
  }
  const managed = registry.entries.get(entry.serverName)
  if (managed === undefined) return { available: true, kind: 'passive' }

  const names = entryToolNames(entry)
  const controls = new Set([
    `mcp__${entry.serverName}__activate`,
    `mcp__${entry.serverName}__deactivate`
  ])
  const passivePayload = new Set([...names].filter(name => !controls.has(name)))
  const published = new Set(managed.publishedTools.keys())
  // DSH 0.3.0 detachment / exec-host 包装层下 getDefinition(name) 可能返回新对象，
  // 因此在严格引用不相等时退回到规范化 Schema 指纹比对。
  let definitionsMatch = published.size === 0
  if (!definitionsMatch && typeof entry.getDefinition === 'function') {
    try {
      definitionsMatch = [...published].every(name => {
        const live = entry.getDefinition(name)
        const expected = managed.publishedTools.get(name)
        if (live === expected) return true
        return live !== undefined && definitionFingerprint(live) === definitionFingerprint(expected)
      })
    } catch {
      definitionsMatch = false
    }
  }
  return sameSet(passivePayload, published) && (published.size === 0 || definitionsMatch)
    ? { available: true, kind: 'managed' }
    : { available: true, kind: 'collision' }
}

function getRouterServerPolicy(adapter, serverName) {
  const registry = registries.get(adapter.identity)
  return registry?.entries.get(serverName)?.policy
}

function getRouterEntryStatus(adapter, entry) {
  const registry = registries.get(adapter.identity)
  if (registry === undefined) return { available: false, kind: 'unavailable' }
  return getRouterEntryStatusByRegistry(registry, entry)
}

function managedRecordForDefinition(registry, adapter, definition) {
  for (const record of registry.entries.values()) {
    if (record.adapter === adapter && definition.name.startsWith(`mcp__${record.entry.serverName}__`)) return record
  }
  return undefined
}

function registerRouterCompatibleTool(adapter, definition) {
  const registry = registries.get(adapter.identity)
  if (registry !== undefined) requireOrphanCleanup(registry)
  if (definition.name !== ROUTER_TOOL_NAME) {
    const managed = registry === undefined ? undefined : managedRecordForDefinition(registry, adapter, definition)
    if (managed === undefined) return adapter.registerTool(definition)

    const previousDefinition = managed.publishedTools.get(definition.name)
    const hadPrevious = managed.publishedTools.has(definition.name)
    managed.publishedTools.set(definition.name, definition)
    let dispose
    try {
      dispose = adapter.registerTool(definition)
    } catch (error) {
      if (managed.publishedTools.get(definition.name) === definition) {
        if (hadPrevious) managed.publishedTools.set(definition.name, previousDefinition)
        else managed.publishedTools.delete(definition.name)
      }
      throw error
    }
    try {
      notifyRouterState(registry, { source: 'managed-tool' })
    } catch (error) {
      const errors = [error]
      const hadProvenance = managed.publishedTools.get(definition.name) === definition
      if (hadProvenance) {
        if (hadPrevious) managed.publishedTools.set(definition.name, previousDefinition)
        else managed.publishedTools.delete(definition.name)
      }
      // 先从宿主注册表清理工具，确保后续状态通知和 provenance 恢复与宿主真实状态一致。
      const cleanupError = disposeOrphan(registry, dispose)
      if (cleanupError !== undefined) {
        errors.push(cleanupError)
        if (
          hadProvenance &&
          (hadPrevious ? managed.publishedTools.get(definition.name) === previousDefinition : !managed.publishedTools.has(definition.name))
        ) {
          managed.publishedTools.set(definition.name, definition)
        }
      }
      try { notifyRouterState(registry, { source: 'managed-tool' }) } catch (rollbackNotificationError) { errors.push(rollbackNotificationError) }
      maybeDeleteRegistry(registry)
      throw errorFromList(errors, 'managed tool provenance registration failed')
    }
    let disposed = false
    return () => {
      if (disposed) return
      const errors = []
      const hadProvenance = managed.publishedTools.get(definition.name) === definition
      if (hadProvenance) managed.publishedTools.delete(definition.name)
      const cleanupError = disposeOrphan(registry, dispose)
      if (cleanupError !== undefined) {
        errors.push(cleanupError)
        if (hadProvenance && !managed.publishedTools.has(definition.name)) {
          managed.publishedTools.set(definition.name, definition)
        }
      } else {
        disposed = true
      }
      try { notifyRouterState(registry, { source: 'managed-tool' }) } catch (error) { errors.push(error) }
      maybeDeleteRegistry(registry)
      const failure = errorFromList(errors, 'managed tool provenance disposal failed')
      if (failure !== undefined) throw failure
    }
  }
  if (registry === undefined) return adapter.registerTool(definition)
  if (registry.nativeOwner !== undefined) throw new Error(`duplicate tool: ${ROUTER_TOOL_NAME}`)

  const owner = {
    adapter,
    entryRecord: [...registry.entries.values()].find((record) => record.adapter === adapter),
    dispose: undefined,
    disposed: false
  }
  registry.nativeOwner = owner
  try {
    unpublishSharedRouter(registry)
    owner.dispose = adapter.registerTool(definition)
  } catch (error) {
    registry.nativeOwner = undefined
    let failure = error
    try { publishSharedRouter(registry) } catch (restoreError) {
      failure = combineErrors(failure, restoreError, 'native router handoff and shared-router restoration failed')
    }
    throw failure
  }

  return () => {
    releaseNativeOwner(registry, owner)
  }
}

function registerRouterServer(adapter, entry) {
  let registry = registries.get(adapter.identity)
  if (registry !== undefined) requireOrphanCleanup(registry)
  if (registry?.entries.has(entry.serverName)) {
    throw new Error(`router server "${entry.serverName}" is already registered`)
  }

  if (registry === undefined) registry = createRegistry(adapter.identity)

  const record = {
    adapter,
    entry,
    publishedTools: new Map(),
    policy: {
      autoActivate: Boolean(entry.autoActivate),
      releaseOnTurnEnd: entry.releaseOnTurnEnd ?? true
    }
  }
  registry.entries.set(entry.serverName, record)
  try {
    publishSharedRouter(registry, record)
  } catch (error) {
    registry.entries.delete(entry.serverName)
    maybeDeleteRegistry(registry)
    throw error
  }
  let disposed = false
  return () => {
    if (disposed) {
      retryRetainedCleanup(registry, 'server retained cleanup failed')
      return
    }
    disposed = true
    let failure

    if (registry.entries.get(entry.serverName) === record) {
      registry.entries.delete(entry.serverName)

      if (registry.nativeOwner?.entryRecord === record) {
        try { releaseNativeOwner(registry, registry.nativeOwner) } catch (error) { failure = error }
      } else if (registry.sharedPublication?.owner === record) {
        try {
          unpublishSharedRouter(registry)
        } catch (error) {
          failure = error
        }
        if (hasRouterSource(registry)) {
          try { publishSharedRouter(registry) } catch (restoreError) {
            failure = combineErrors(failure, restoreError, 'shared-router owner disposal and transfer failed')
          }
        }
      }

      if (!hasRouterSource(registry) && registry.nativeOwner === undefined) {
        if (registry.sharedPublication !== undefined) {
          try { unpublishSharedRouter(registry) } catch (error) {
            failure = combineErrors(failure, error, 'final shared-router disposal failed')
          }
        }
      }
    }
    failure = combineErrors(
      failure,
      errorFromList(retryOrphanDisposers(registry), 'server retained cleanup failed'),
      'router server disposal and retained cleanup failed'
    )
    maybeDeleteRegistry(registry)
    if (failure !== undefined) throw failure
  }
}

function registerRouterVisibility(adapter, controller) {
  let registry = registries.get(adapter.identity)
  if (registry !== undefined) requireOrphanCleanup(registry)
  if (registry?.visibility !== undefined) {
    throw new Error('router visibility controller is already registered')
  }

  if (registry === undefined) registry = createRegistry(adapter.identity)
  const visibility = { adapter, controller }
  registry.visibility = visibility
  try {
    publishSharedRouter(registry, visibility)
  } catch (error) {
    registry.visibility = undefined
    maybeDeleteRegistry(registry)
    throw error
  }

  let disposed = false
  const disposeVisibility = () => {
    if (disposed) {
      retryRetainedCleanup(registry, 'visibility retained cleanup failed')
      return
    }
    disposed = true
    let failure

    if (registry.visibility === visibility) {
      registry.visibility = undefined

      if (registry.sharedPublication?.owner === visibility) {
        try {
          unpublishSharedRouter(registry)
        } catch (error) {
          failure = error
        }
        if (hasRouterSource(registry)) {
          try { publishSharedRouter(registry) } catch (restoreError) {
            failure = combineErrors(failure, restoreError, 'visibility-router owner disposal and transfer failed')
          }
        }
      }

      if (!hasRouterSource(registry) && registry.nativeOwner === undefined) {
        if (registry.sharedPublication !== undefined) {
          try { unpublishSharedRouter(registry) } catch (error) {
            failure = combineErrors(failure, error, 'final shared-router disposal failed')
          }
        }
      }
    }
    failure = combineErrors(
      failure,
      errorFromList(retryOrphanDisposers(registry), 'visibility retained cleanup failed'),
      'router visibility disposal and retained cleanup failed'
    )
    maybeDeleteRegistry(registry)
    if (failure !== undefined) throw failure
  }
  disposeVisibility.transferTo = (nextAdapter) => {
    if (disposed || registry.visibility !== visibility) throw new Error('router visibility controller is disposed')
    requireOrphanCleanup(registry)
    if (nextAdapter === visibility.adapter) return
    const publication = registry.sharedPublication
    if (publication?.owner !== visibility) {
      visibility.adapter = nextAdapter
      notifyRouterState(registry)
      return
    }

    // Keep logical availability stable during this synchronous hand-off. If the
    // replacement publication fails, the final notification makes agents fail open.
    let failure
    try { unpublishSharedRouter(registry, { notify: false }) } catch (error) { failure = error }
    visibility.adapter = nextAdapter
    try {
      publishSharedRouter(registry, visibility)
    } catch (error) {
      failure = combineErrors(failure, error, 'visibility router ownership transfer failed')
      notifyRouterState(registry)
      throw failure
    }
    if (failure !== undefined) throw failure
  }
  return disposeVisibility
}

async function revealServerIfVisible(adapter, agent, serverName) {
  const registry = registries.get(adapter.identity)
  if (registry?.visibility === undefined) return undefined
  return registry.visibility.controller.reveal(agent, serverName, { managed: true })
}

function clearPersistentServerSelection(adapter, serverName) {
  const registry = registries.get(adapter.identity)
  registry?.visibility?.controller.clearPersistentSelection?.(serverName)
}

export {
  ROUTER_TOOL_DESCRIPTION,
  ROUTER_TOOL_NAME,
  clearPersistentServerSelection,
  getRouterEntryStatus,
  getRouterServerPolicy,
  registerRouterCompatibleTool,
  registerRouterServer,
  registerRouterVisibility,
  revealServerIfVisible,
  selectRoute
}
