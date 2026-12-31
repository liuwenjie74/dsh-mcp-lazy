// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { createHash } from 'node:crypto'

function compareText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function canonicalJson(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (seen.has(value)) return '"[Circular]"'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJson(item, seen)).join(',')}]`
    }
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => compareText(left, right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item, seen)}`)
      .join(',')}}`
  } finally {
    seen.delete(value)
  }
}

function fingerprintTool(tool) {
  return createHash('sha256').update(canonicalJson(tool)).digest('hex')
}

async function discoverTools({ request, resultSchema, timeoutMs, maxPages, signal }) {
  const tools = []
  const names = new Set()
  const cursors = new Set()
  let cursor

  for (let page = 1; page <= maxPages; page += 1) {
    const response = await request({
      method: 'tools/list',
      ...(cursor === undefined ? {} : { params: { cursor } })
    }, resultSchema, {
      timeout: timeoutMs,
      ...(signal === undefined ? {} : { signal })
    })
    for (const tool of response.tools) {
      if (names.has(tool.name)) throw new Error(`server listed tool "${tool.name}" more than once — invalid tool list`)
      names.add(tool.name)
      tools.push(tool)
    }
    if (!response.nextCursor) return tools
    if (cursors.has(response.nextCursor)) {
      throw new Error(`repeated tools/list cursor: ${response.nextCursor}`)
    }
    cursors.add(response.nextCursor)
    cursor = response.nextCursor
  }

  throw new Error(`exceeded ${maxPages} tools/list pages`)
}

function safeDisposeList(entries, rollbackErrors) {
  for (const entry of entries) {
    try {
      entry.dispose()
    } catch (error) {
      rollbackErrors.push(error)
    }
  }
}

function reconcileRegistrations(current, next, register, options = {}) {
  const additions = []
  const changes = []
  const unchanged = new Map()
  const working = new Map(current)

  for (const [name, candidate] of next) {
    const existing = working.get(name)
    if (existing === undefined) additions.push([name, candidate])
    else if (existing.fingerprint === candidate.fingerprint) unchanged.set(name, existing)
    else changes.push([name, existing, candidate])
  }

  const added = new Map()
  try {
    for (const [name, candidate] of additions) {
      added.set(name, { ...candidate, dispose: register(candidate.definition) })
    }
  } catch (error) {
    const rollbackErrors = []
    safeDisposeList([...added.values()], rollbackErrors)
    if (rollbackErrors.length > 0) throw new AggregateError([error, ...rollbackErrors], 'reconcile addition rollback failed')
    throw error
  }

  const changed = new Map()
  const completedChanges = []
  try {
    for (const [name, existing, candidate] of changes) {
      existing.dispose()
      try {
        const replacement = { ...candidate, dispose: register(candidate.definition) }
        changed.set(name, replacement)
        completedChanges.push([name, existing, replacement])
      } catch (error) {
        const rollbackErrors = [error]
        try {
          current.set(name, { ...existing, dispose: register(existing.definition) })
        } catch (restoreError) {
          current.delete(name)
          rollbackErrors.push(restoreError)
        }
        if (rollbackErrors.length > 1) throw new AggregateError(rollbackErrors, 'reconcile change rollback failed')
        throw error
      }
    }
  } catch (error) {
    const rollbackErrors = error instanceof AggregateError ? [...error.errors] : [error]
    for (const [name, existing, replacement] of completedChanges.reverse()) {
      let replacementDisposed = false
      try {
        replacement.dispose()
        replacementDisposed = true
      } catch (disposeError) {
        rollbackErrors.push(disposeError)
      }
      if (!replacementDisposed) {
        // replacement 仍存活在宿主中，保留其句柄避免丢失引用或重复注册冲突。
        current.set(name, replacement)
        continue
      }
      try {
        current.set(name, { ...existing, dispose: register(existing.definition) })
      } catch (restoreError) {
        current.delete(name)
        rollbackErrors.push(restoreError)
      }
    }
    safeDisposeList([...added.values()], rollbackErrors)
    if (rollbackErrors.length > 1) throw new AggregateError(rollbackErrors, 'reconcile rollback failed')
    throw error
  }

  const failedRemovals = new Map()
  for (const [name, existing] of working) {
    if (next.has(name)) continue
    try {
      existing.dispose()
    } catch (error) {
      // 单个旧工具清理失败时继续处理其余工具并保留句柄，避免丢失新工具引用或产生孤儿。
      failedRemovals.set(name, existing)
      options?.onRemovalError?.(name, error)
    }
  }

  const result = new Map()
  const keys = new Set([...next.keys(), ...failedRemovals.keys()])
  for (const name of [...keys].sort(compareText)) {
    result.set(name, unchanged.get(name) ?? changed.get(name) ?? added.get(name) ?? failedRemovals.get(name))
  }
  return result
}

function createRefreshCoordinator(refresh) {
  let requestedGeneration = 0
  let completedGeneration = 0
  let flight = null

  function startFlight() {
    const state = { generation: 0, error: undefined, promise: undefined }
    state.promise = Promise.resolve().then(async () => {
      state.generation = requestedGeneration
      try {
        await refresh()
      } catch (error) {
        state.error = error
      } finally {
        completedGeneration = Math.max(completedGeneration, state.generation)
      }
    }).finally(() => {
      if (flight === state) flight = null
    })
    flight = state
    return state
  }

  return {
    async request() {
      const targetGeneration = ++requestedGeneration
      while (completedGeneration < targetGeneration) {
        const current = flight ?? startFlight()
        await current.promise
        if (current.error !== undefined && targetGeneration <= current.generation) throw current.error
      }
    }
  }
}

export {
  canonicalJson,
  createRefreshCoordinator,
  discoverTools,
  fingerprintTool,
  reconcileRegistrations
}
