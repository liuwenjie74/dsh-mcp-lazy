// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { createRefreshCoordinator, reconcileRegistrations } from './lazy-core.js'
import { redactError } from './redact.js'

const ACTIVATE_INTERNAL_TIMEOUT_MS = 175000
const DEFAULT_CLOSE_TIMEOUT_MS = 5000
const DEFAULT_RECONNECT_BASE_DELAY_MS = 500
const DEFAULT_RECONNECT_MAX_DELAY_MS = 10000

function normalizeCloseTimeoutMs(timeoutMs) {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_CLOSE_TIMEOUT_MS
}

function raceWithTimeout(promise, timeoutMs, onTimeout) {
  const effectiveTimeoutMs = normalizeCloseTimeoutMs(timeoutMs)
  let timer
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.(effectiveTimeoutMs)
      resolve()
    }, effectiveTimeoutMs)
    timer.unref?.()
  })
  return Promise.race([Promise.resolve(promise), timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function tryForceKillTransportProcess(target, capturedTransport, capturedProcess) {
  try {
    const transport = target?.transport ?? target?._transport ?? capturedTransport
    const proc = transport?._process ?? transport?.process ?? capturedProcess
    if (proc && typeof proc.kill === 'function' && proc.killed !== true && (proc.exitCode === null || proc.exitCode === undefined)) {
      proc.kill()
    }
  } catch {}
}

function closeWithTimeout(target, { timeoutMs = DEFAULT_CLOSE_TIMEOUT_MS, onTimeout, onError } = {}) {
  if (target === undefined || target === null || typeof target.close !== 'function') {
    return Promise.resolve()
  }
  // 调用 close() 前先同步快照 transport 与子进程引用，防止 close() 同步清空句柄后超时无法强杀。
  let capturedTransport
  let capturedProcess
  try {
    capturedTransport = target.transport ?? target._transport
    capturedProcess = capturedTransport?._process ?? capturedTransport?.process
  } catch {}
  const closePromise = Promise.resolve()
    .then(() => target.close())
    .catch((error) => onError?.(error))
  return raceWithTimeout(closePromise, timeoutMs, (effectiveTimeoutMs) => {
    // 关闭超时后尽力终止僵死 stdio 子进程，降低 Windows 孤儿进程残留风险。
    tryForceKillTransportProcess(target, capturedTransport, capturedProcess)
    onTimeout?.(effectiveTimeoutMs)
  })
}

function createServerRuntime({
  adapter,
  config,
  label,
  reconnectAttempts,
  createConnectedClient,
  discoverDefinitions,
  secrets = [],
  closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
  reconnectBaseDelayMs = DEFAULT_RECONNECT_BASE_DELAY_MS,
  reconnectMaxDelayMs = DEFAULT_RECONNECT_MAX_DELAY_MS
}) {
  const effectiveCloseTimeoutMs = normalizeCloseTimeoutMs(closeTimeoutMs)
  let client
  let connectingClient
  let catalog = new Map()
  let registrations = new Map()
  let activation = null
  let activationController
  let activeWaiters = new Set()
  let activeJoiners = new Map()
  let discoveryGeneration = 0
  let latestDiscovery
  let reconnectTimer
  let reconnectPending = false
  let warmTimer
  let turnUsers = new Set()
  let persistentOwners = new Set()
  let reconnectRemaining = reconnectAttempts
  let activationCompleted = false
  let disposed = false
  const clientClosures = new WeakMap()
  const pendingCloses = new Set()
  const clientRefreshControllers = new WeakMap()

  function getRefreshController(targetClient) {
    let controller = clientRefreshControllers.get(targetClient)
    if (controller === undefined) {
      controller = new AbortController()
      clientRefreshControllers.set(targetClient, controller)
    }
    return controller
  }

  function abortRefreshController(targetClient, reason) {
    if (targetClient === undefined) return
    clientRefreshControllers.get(targetClient)?.abort(reason)
  }

  function mergeAbortSignals(...signals) {
    const active = signals.filter(Boolean)
    if (active.length <= 1) return active[0]
    return AbortSignal.any(active)
  }

  function addUser(agent) {
    if (!agent) return
    turnUsers.add(agent)
    if (!config.releaseOnTurnEnd) persistentOwners.add(agent)
  }

  function markSuccessfulUse(agent) {
    addUser(agent)
    reconnectRemaining = reconnectAttempts
  }

  function getCatalog() {
    return [...catalog.values()].map((entry) => ({ ...entry.summary }))
  }

  function wantsConnection() {
    return turnUsers.size > 0 || persistentOwners.size > 0 || config.autoActivate
  }

  function shouldPublishCatalog() {
    return warmTimer === undefined && wantsConnection()
  }

  function unpublishTools() {
    let removedCount = 0
    for (const [name, entry] of [...registrations.entries()]) {
      try {
        entry.dispose()
        // 仅在卸载成功时删除句柄；失败条目保留在 registrations 中供后续重试回收。
        registrations.delete(name)
        removedCount += 1
      } catch (error) {
        adapter.log('warn', `${label}: tool "${name}" disposal failed; retained for retry: ${redactError(error, secrets)}`)
      }
    }
    return removedCount
  }

  function publishCatalog(nextCatalog = catalog) {
    registrations = reconcileRegistrations(
      registrations,
      nextCatalog,
      (definition) => adapter.registerTool(definition),
      {
        onRemovalError: (name, error) => {
          adapter.log('warn', `${label}: stale tool "${name}" disposal failed; retained for retry: ${redactError(error, secrets)}`)
        }
      }
    )
  }

  function clearWarmTimer() {
    if (warmTimer === undefined) return
    clearTimeout(warmTimer)
    warmTimer = undefined
  }

  function cancelReconnect() {
    reconnectPending = false
    if (reconnectTimer === undefined) return
    clearTimeout(reconnectTimer)
    reconnectTimer = undefined
  }

  function closeClient(target) {
    if (target === undefined) return Promise.resolve()
    const existing = clientClosures.get(target)
    if (existing !== undefined) return existing
    // 为关闭连接加上有界超时，避免僵死子进程或半开端点阻塞 DSH/Cordis 异步卸载。
    const closing = closeWithTimeout(target, {
      timeoutMs: effectiveCloseTimeoutMs,
      onTimeout: (timeoutMs) => {
        adapter.log('warn', `${label}: close timed out after ${timeoutMs}ms; continuing teardown`)
      },
      onError: (error) => {
        adapter.log('warn', `${label}: close failed: ${redactError(error, secrets)}`)
      }
    }).finally(() => {
      pendingCloses.delete(closing)
    })
    pendingCloses.add(closing)
    clientClosures.set(target, closing)
    return closing
  }

  async function hardClose(abortReason = new Error(`${label}: connection closed`)) {
    clearWarmTimer()
    cancelReconnect()
    activationController?.abort(abortReason)

    const pendingActivation = activation
    const activeClient = client
    const pendingClient = connectingClient
    abortRefreshController(activeClient, abortReason)
    abortRefreshController(pendingClient, abortReason)
    client = undefined
    connectingClient = undefined
    activationCompleted = false
    const count = unpublishTools()
    turnUsers.clear()
    persistentOwners.clear()
    reconnectRemaining = 0

    await Promise.all([...new Set([activeClient, pendingClient])].map(closeClient))
    if (pendingActivation) {
      await raceWithTimeout(
        Promise.resolve(pendingActivation).catch(() => {}),
        effectiveCloseTimeoutMs,
        (timeoutMs) => {
          adapter.log('warn', `${label}: pending activation wait timed out after ${timeoutMs}ms; continuing teardown`)
        }
      )
    }
    if (pendingCloses.size > 0) {
      await Promise.all([...pendingCloses])
    }
    cancelReconnect()
    return count
  }

  function beginWarmIdle(reason) {
    if (warmTimer !== undefined) return
    const count = unpublishTools()
    adapter.log('info', `${label}: ${reason}，${count} 个工具已卸载，连接保温 ${config.warmIdleMs}ms`)
    if (config.warmIdleMs === 0) return hardClose()
    clearWarmTimer()
    warmTimer = setTimeout(() => {
      warmTimer = undefined
      void hardClose().catch((error) => adapter.log('error', `${label}: 保温连接关闭失败: ${redactError(error, secrets)}`))
    }, config.warmIdleMs)
    warmTimer.unref?.()
  }

  function scheduleReconnect() {
    if (disposed || client || reconnectTimer !== undefined || !wantsConnection() || reconnectRemaining <= 0) return
    if (activation) {
      reconnectPending = true
      return
    }
    reconnectPending = false
    const attempt = reconnectAttempts - reconnectRemaining + 1
    const delayMs = Math.min(reconnectBaseDelayMs * (2 ** (attempt - 1)), reconnectMaxDelayMs)
    adapter.log('warn', `${label}: 连接意外断开，准备有限自动重连（${attempt}/${reconnectAttempts}，${delayMs}ms 后）`)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      if (disposed || client || activation || !wantsConnection()) return
      reconnectRemaining -= 1
      void activateResult(undefined, true).then(({ ok, message }) => {
        if (ok && client) adapter.log('info', `${label}: 自动重连成功`)
        else {
          adapter.log('warn', `${label}: 自动重连未成功: ${message}`)
          scheduleReconnect()
        }
      }).catch((error) => {
        adapter.log('error', `${label}: 自动重连失败: ${redactError(error, secrets)}`)
        scheduleReconnect()
      })
    }, delayMs)
    reconnectTimer.unref?.()
  }

  function onUnexpectedClose(closedClient) {
    const wasEstablished = client === closedClient
    const hadCompletedActivation = activationCompleted
    if (!wasEstablished && connectingClient !== closedClient) return
    if (wasEstablished) {
      client = undefined
      activationCompleted = false
    }
    if (connectingClient === closedClient) connectingClient = undefined
    abortRefreshController(closedClient, new Error(`${label}: connection closed`))
    clearWarmTimer()
    const count = unpublishTools()
    adapter.log('warn', `${label}: 连接已断开，${count} 个工具已卸载`)
    // 仅在连接已完成激活后才允许触发自动重连，避免冷激活建连或首次发现失败产生幽灵重连。
    if (wasEstablished && hadCompletedActivation) scheduleReconnect()
  }

  function beginCatalogDiscovery(targetClient, signal) {
    const state = {
      generation: ++discoveryGeneration,
      targetClient,
      promise: Promise.resolve().then(() => discoverDefinitions(targetClient, signal))
    }
    latestDiscovery = state
    return state
  }

  async function awaitNewestDiscovery(initialState) {
    let state = initialState
    while (true) {
      const definitions = await state.promise
      const newest = latestDiscovery
      if (newest === state) return { state, definitions }
      if (newest?.targetClient !== initialState.targetClient) return { state, definitions }
      state = newest
    }
  }

  async function refreshCatalog(targetClient, activationSignal) {
    if (client !== targetClient || disposed) return
    const refreshController = getRefreshController(targetClient)
    if (refreshController.signal.aborted) return
    const before = catalog.size
    const discoverySignal = mergeAbortSignals(refreshController.signal, activationSignal)
    const discovery = beginCatalogDiscovery(targetClient, discoverySignal)
    const definitions = await discovery.promise
    if (latestDiscovery !== discovery || client !== targetClient || disposed) return
    if (shouldPublishCatalog()) publishCatalog(definitions)
    catalog = definitions
    adapter.log('info', `${label}: tool list refreshed (${before} -> ${catalog.size})`)
  }

  function recordJoiner(agent) {
    if (!agent || activeJoiners.has(agent)) return
    activeJoiners.set(agent, {
      wasTurnUser: turnUsers.has(agent),
      wasPersistentOwner: persistentOwners.has(agent)
    })
  }

  function rollbackJoiner(agent) {
    if (!agent) return
    const snapshot = activeJoiners.get(agent)
    if (snapshot === undefined) return
    activeJoiners.delete(agent)
    if (!snapshot.wasTurnUser) turnUsers.delete(agent)
    if (!snapshot.wasPersistentOwner) persistentOwners.delete(agent)
  }

  function rollbackAllJoiners() {
    for (const agent of [...activeJoiners.keys()]) rollbackJoiner(agent)
  }

  function waitWithCallerSignal(basePromise, agent, automatic, externalSignal) {
    if (automatic) return basePromise
    const waiter = { aborted: false }
    activeWaiters.add(waiter)
    let onAbort
    const callerAbortPromise = new Promise((resolve) => {
      onAbort = () => {
        if (waiter.aborted) return
        waiter.aborted = true
        activeWaiters.delete(waiter)
        if (!activationCompleted) rollbackJoiner(agent)
        const hasRemainingWaiter = [...activeWaiters].some((item) => !item.aborted)
        if (!hasRemainingWaiter && !wantsConnection()) {
          activationController?.abort(externalSignal?.reason ?? new Error(`${label}: activation aborted`))
        }
        const reason = redactError(externalSignal?.reason ?? new Error(`${label}: activation aborted`), secrets)
        resolve({ ok: false, message: `激活 "${config.serverName}" 失败：${reason}` })
      }
      if (externalSignal?.aborted) onAbort()
      else externalSignal?.addEventListener('abort', onAbort, { once: true })
    })
    return Promise.race([basePromise, callerAbortPromise]).finally(() => {
      activeWaiters.delete(waiter)
      if (onAbort) externalSignal?.removeEventListener('abort', onAbort)
    })
  }

  async function activateResult(agent, automatic = false, externalSignal) {
    if (externalSignal?.aborted) {
      const reason = redactError(externalSignal.reason ?? new Error(`${label}: activation aborted`), secrets)
      return { ok: false, message: `激活 "${config.serverName}" 失败：${reason}` }
    }
    const warmSnapshot = agent
      ? { wasTurnUser: turnUsers.has(agent), wasPersistentOwner: persistentOwners.has(agent) }
      : undefined
    if (!client || activation) recordJoiner(agent)
    addUser(agent)
    clearWarmTimer()
    if (!automatic) reconnectRemaining = reconnectAttempts
    if (activation) return waitWithCallerSignal(activation, agent, automatic, externalSignal)

    if (client && registrations.size === 0) {
      try {
        publishCatalog()
        activeJoiners.clear()
        return { ok: true, message: `已从保温连接重新激活 MCP 服务器 "${config.serverName}"（${registrations.size} 个工具）。` }
      } catch (error) {
        if (warmSnapshot !== undefined && agent) {
          if (!warmSnapshot.wasTurnUser) turnUsers.delete(agent)
          if (!warmSnapshot.wasPersistentOwner) persistentOwners.delete(agent)
        }
        const safe = redactError(error, secrets)
        adapter.log('error', `${label}: 保温目录重新发布失败: ${safe}`)
        if (!wantsConnection() && client !== undefined) {
          const closing = beginWarmIdle('保温目录重新发布失败')
          void closing?.catch((closeError) => adapter.log('error', `${label}: 保温关闭失败: ${redactError(closeError, secrets)}`))
        }
        return { ok: false, message: `激活 "${config.serverName}" 失败：${safe}` }
      }
    }
    if (client) {
      activeJoiners.clear()
      return { ok: true, message: `MCP 服务器 "${config.serverName}" 已处于激活状态（${registrations.size} 个工具在线），无需重复激活。` }
    }
    if (automatic && !wantsConnection()) {
      rollbackAllJoiners()
      return { ok: false, message: `未重连 "${config.serverName}"：当前已无活跃使用者。` }
    }

    activation = (async () => {
      const activationAbort = createActivationAbort(ACTIVATE_INTERNAL_TIMEOUT_MS, label)
      activationController = activationAbort.controller
      let connectedClient
      let closedDuringConnect = false
      let activationSettled = false
      activationCompleted = false
      const refresh = createRefreshCoordinator(async () => {
        if (connectedClient === undefined) return
        await refreshCatalog(connectedClient, activationCompleted ? undefined : activationAbort.controller.signal)
      })
      try {
        const gen = await createConnectedClient(activationAbort.controller.signal, {
          onClose(closedClient) {
            if (activationSettled && connectedClient === undefined) return
            if (connectedClient === undefined) {
              connectedClient = closedClient
              connectingClient = closedClient
              closedDuringConnect = true
            }
            onUnexpectedClose(closedClient)
          },
          onToolsChanged(changedClient) {
            if (changedClient !== connectedClient) return
            return refresh.request().catch((error) => {
              if (disposed || client !== changedClient || getRefreshController(changedClient).signal.aborted) return
              adapter.log('error', `${label}: tool refresh failed; keeping last good catalog: ${redactError(error, secrets)}`)
            })
          }
        })
        connectedClient = gen
        if (closedDuringConnect) throw new Error(`${label}: connection closed during activation`)
        connectingClient = gen
        if (disposed) throw new Error(`${label}: plugin disposed during activation`)
        if (activationAbort.controller.signal.aborted) throw activationAbort.controller.signal.reason
        if (!wantsConnection()) throw new Error(`${label}: activation no longer needed`)

        client = gen
        connectingClient = undefined
        const initialSignal = mergeAbortSignals(getRefreshController(gen).signal, activationAbort.controller.signal)
        const initialDiscovery = beginCatalogDiscovery(gen, initialSignal)
        const { state: completedDiscovery, definitions } = await awaitNewestDiscovery(initialDiscovery)
        if (client !== gen) throw new Error(`${label}: connection closed during activation`)
        if (disposed) throw new Error(`${label}: plugin disposed during activation`)
        if (activationAbort.controller.signal.aborted) throw activationAbort.controller.signal.reason
        if (!wantsConnection()) throw new Error(`${label}: activation no longer needed`)
        if (latestDiscovery !== completedDiscovery) throw new Error(`${label}: catalog discovery was superseded`)

        publishCatalog(definitions)
        catalog = definitions
        activationCompleted = true
        activeJoiners.clear()
        adapter.log('info', `${label}: 已激活，注册 ${registrations.size} 个工具`)
        const releaseNote = config.releaseOnTurnEnd ? '，本轮结束后自动卸载' : ''
        return { ok: true, message: `已激活 MCP 服务器 "${config.serverName}"（${registrations.size} 个工具${releaseNote}）。` }
      } catch (error) {
        const gen = connectedClient
        abortRefreshController(gen, error)
        if (client === gen) {
          client = undefined
          activationCompleted = false
        }
        if (connectingClient === gen) connectingClient = undefined
        clearWarmTimer()
        unpublishTools()
        if (!activationCompleted) rollbackAllJoiners()
        void closeClient(gen)
        const safe = redactError(error, secrets)
        adapter.log('error', `${label}: 激活失败: ${safe}`)
        return { ok: false, message: `激活 "${config.serverName}" 失败：${safe}` }
      } finally {
        activationSettled = true
        activationAbort.cleanup()
        if (activationController === activationAbort.controller) activationController = undefined
        if (connectingClient === connectedClient) connectingClient = undefined
        activation = null
        activeWaiters.clear()
        activeJoiners.clear()
        if (reconnectPending) scheduleReconnect()
      }
    })()
    return waitWithCallerSignal(activation, agent, automatic, externalSignal)
  }

  async function activate(agent, automatic = false, externalSignal) {
    const result = await activateResult(agent, automatic, externalSignal)
    return result.message
  }

  async function deactivate(reason) {
    const wasActive = client !== undefined
    const count = await hardClose(new Error(`${label}: deactivated`))
    if (!wasActive) return `MCP 服务器 "${config.serverName}" 当前未激活，无需停用。`
    if (reason) {
      adapter.log('info', `${label}: ${reason}，${count} 个工具已自动卸载`)
      return `已停用 MCP 服务器 "${config.serverName}"（${reason}），其 ${count} 个工具已从工具目录中卸载。`
    }
    adapter.log('info', `${label}: 已停用，${count} 个工具已卸载`)
    return `已停用 MCP 服务器 "${config.serverName}"，其 ${count} 个工具已从工具目录中卸载。`
  }

  function releaseWhenUnused(reason) {
    if (wantsConnection()) return
    cancelReconnect()
    activationController?.abort(new Error(`${label}: no active users remain`))
    if (client !== undefined) {
      const closing = beginWarmIdle(reason)
      void closing?.catch((error) => adapter.log('error', `${label}: 自动释放失败: ${redactError(error, secrets)}`))
    } else {
      unpublishTools()
    }
  }

  function onTurnStopping(payload) {
    const removed = turnUsers.delete(payload?.agent)
    if (!config.releaseOnTurnEnd) return
    if (removed) releaseWhenUnused('本轮对话结束，无会话继续使用')
  }

  function onAgentDisposed(payload) {
    turnUsers.delete(payload?.agent)
    persistentOwners.delete(payload?.agent)
    releaseWhenUnused('会话已销毁')
  }

  function dispose() {
    if (disposed) return
    disposed = true
    return hardClose(new Error(`${label}: plugin disposed`))
  }

  return {
    activate,
    activateResult,
    deactivate,
    getCatalog,
    onTurnStopping,
    onAgentDisposed,
    dispose,
    addUser,
    markSuccessfulUse
  }
}

function createActivationAbort(timeoutMs, label) {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`${label}: activation deadline exceeded`)),
    timeoutMs
  )
  timer.unref?.()
  return {
    controller,
    cleanup() {
      clearTimeout(timer)
    }
  }
}

export { DEFAULT_CLOSE_TIMEOUT_MS, closeWithTimeout, createServerRuntime }
