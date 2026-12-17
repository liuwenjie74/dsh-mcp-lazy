import assert from 'node:assert/strict'
import test from 'node:test'

import { createDshAdapter, createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { redactText } from '../lib/redact.js'
import {
  ROUTER_TOOL_NAME,
  getRouterEntryStatus,
  registerRouterCompatibleTool,
  registerRouterServer,
  registerRouterVisibility,
  revealServerIfVisible
} from '../lib/tool-router.js'
import { installUniversalManager } from '../lib/universal-manager.js'

function createGetAllHost({ emitOnRegister = true } = {}) {
  const definitions = new Map()
  const listeners = new Map()
  const agents = []
  let getAllOverride

  const emit = (event, payload) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
  }

  const ctx = {
    tools: {
      register(def) {
        if (definitions.has(def.name)) throw new Error(`duplicate tool: ${def.name}`)
        definitions.set(def.name, def)
        if (emitOnRegister) emit('tools/change')
        return () => {
          if (definitions.get(def.name) === def) {
            definitions.delete(def.name)
            if (emitOnRegister) emit('tools/change')
          }
        }
      },
      getAll() {
        if (getAllOverride) return getAllOverride()
        return [...definitions.values()]
      },
      get(name) {
        return definitions.get(name)
      }
    },
    agents: { list: () => [...agents] },
    logger: { info() {}, warn() {}, error() {} },
    on(event, fn) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, set = new Set())
      set.add(fn)
      return () => set.delete(fn)
    },
    effect: (fn) => fn()
  }

  function createAgent(id, { restrict = true, failRestrictWhen } = {}) {
    const restrictions = new Set()
    let restrictCalls = 0
    const agent = {
      id,
      ctx: { tools: {} },
      get restrictCalls() {
        return restrictCalls
      },
      visibleNames() {
        const denied = new Set([...restrictions].flatMap((s) => [...s]))
        return [...definitions.keys()].filter((name) => !denied.has(name)).sort()
      }
    }
    if (restrict) {
      agent.ctx.tools.restrict = ({ deny }) => {
        restrictCalls += 1
        if (failRestrictWhen?.({ deny, calls: restrictCalls })) {
          throw new Error('simulated restrict failure')
        }
        const set = new Set(deny)
        restrictions.add(set)
        return () => restrictions.delete(set)
      }
    }
    agents.push(agent)
    return agent
  }

  return {
    ctx,
    definitions,
    emit,
    createAgent,
    setGetAllOverride(fn) {
      getAllOverride = fn
    }
  }
}

test('v0.6.4-1: AWS SigV4 semicolon SignedHeaders redacts full Signature while keeping unrelated semicolon tails', () => {
  const sigv4 = 'Authorization: AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20261217/us-east-1/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=sig_secret_123'
  assert.equal(redactText(sigv4), 'Authorization: [REDACTED]')

  assert.equal(
    redactText('Authorization: Bearer tok; X-Next: ok'),
    'Authorization: [REDACTED]; X-Next: ok'
  )
  assert.equal(
    redactText('Authorization: Signature=sig_secret_123; status=403'),
    'Authorization: [REDACTED]; status=403'
  )
  assert.equal(
    redactText('Proxy-Authorization: Digest realm=test, SignedHeaders=host;x-amz-date, Signature=sig_secret_456; status=403'),
    'Proxy-Authorization: [REDACTED]; status=403'
  )
  assert.equal(
    redactText('X-API-Key: SignedHeaders=host;x-api-key, Signature=sk_sig_789; status=403'),
    'X-API-Key: [REDACTED]; status=403'
  )
})

test('v0.6.4-2: single-escaped JSON log strings redact values containing \\t, \\n, and \\uXXXX without crossing closing quotes', () => {
  const singleEscapedDoubleCookie = String.raw`{\"Cookie\": \"a=1\tb=2\", \"status\": 401}`
  assert.equal(
    redactText(singleEscapedDoubleCookie),
    String.raw`{\"Cookie\": \"[REDACTED]\", \"status\": 401}`
  )

  const singleEscapedDoubleAuth = String.raw`{\"Authorization\": \"Token abc\u003d\nxyz\", \"ok\": true}`
  assert.equal(
    redactText(singleEscapedDoubleAuth),
    String.raw`{\"Authorization\": \"[REDACTED]\", \"ok\": true}`
  )

  const singleEscapedSingleCookie = String.raw`{\'Cookie\': \'a=1\tb=2\', \'status\': 401}`
  assert.equal(
    redactText(singleEscapedSingleCookie),
    String.raw`{\'Cookie\': \'[REDACTED]\', \'status\': 401}`
  )

  const singleEscapedSingleKey = String.raw`{\'X-API-Key\': \'sk_live\u003d1\n2\', \'ok\': true}`
  assert.equal(
    redactText(singleEscapedSingleKey),
    String.raw`{\'X-API-Key\': \'[REDACTED]\', \'ok\': true}`
  )
})

test('v0.6.4-3: reveal() exits early for excluded or unmanaged managed servers even under bypass or missing restrict', async () => {
  const host = createGetAllHost({ emitOnRegister: true })
  host.ctx.tools.register({ name: 'mcp__passive__echo', description: 'passive echo', parameters: { type: 'object' } })
  host.ctx.tools.register({ name: 'mcp__other__ping', description: 'other passive ping', parameters: { type: 'object' } })
  host.ctx.tools.register({ name: 'mcp__excl__tool', description: 'excluded managed tool', parameters: { type: 'object' } })

  const adapter = createUniversalDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(adapter, { excludeServers: ['excl'] })
  const disposeExcluded = registerRouterServer(adapter, {
    serverName: 'excl',
    routingHints: ['excl'],
    getCatalog: () => [{ name: 'mcp__excl__tool', description: 'excluded managed tool' }],
    activate: async () => 'excl ready'
  })
  const disposeUnadmitted = registerRouterServer(adapter, {
    serverName: 'unmanaged',
    routingHints: ['unmanaged'],
    getCatalog: () => [{ name: 'mcp__unmanaged__run', description: 'unmanaged' }],
    activate: async () => 'unmanaged ready'
  })

  // 会话 1：触发 bypassUntilTurnEnd（对 passive 路由时 restrict 抛错）
  let failNextRestrict = false
  const bypassedAgent = host.createAgent('bypassed', {
    failRestrictWhen: () => failNextRestrict
  })
  host.emit('agent/created', { agent: bypassedAgent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  failNextRestrict = true
  await assert.rejects(
    router.execute({ query: 'passive', serverName: 'passive' }, { agent: bypassedAgent }),
    /simulated restrict failure/
  )
  failNextRestrict = false

  // 在 bypassUntilTurnEnd 状态下去路由 excludeServers 与未纳管受管服务器，必须早退返回 '工具已直接可见'
  const exclRes = await router.execute({ query: 'excl', serverName: 'excl' }, { agent: bypassedAgent })
  assert.match(exclRes.content[0].text, /excl ready/)
  assert.equal(await revealServerIfVisible(adapter, bypassedAgent, 'excl'), '工具已直接可见')
  const unmanagedRes = await router.execute({ query: 'unmanaged', serverName: 'unmanaged' }, { agent: bypassedAgent })
  assert.match(unmanagedRes.content[0].text, /unmanaged ready/)
  assert.equal(await revealServerIfVisible(adapter, bypassedAgent, 'unmanaged'), '工具已直接可见')

  // 对比：仍受 manager 管控的 passive 服务器在 bypassUntilTurnEnd 下仍应拒绝
  await assert.rejects(
    router.execute({ query: 'passive', serverName: 'passive' }, { agent: bypassedAgent }),
    /bypassed until turn end/
  )

  // 会话 2：无 restrict 能力的非受管 Agent 路由 excludeServers 受管服务器也应直接成功
  const noRestrictAgent = host.createAgent('no-restrict', { restrict: false })
  const noRestrictRes = await router.execute({ query: 'excl', serverName: 'excl' }, { agent: noRestrictAgent })
  assert.match(noRestrictRes.content[0].text, /excl ready/)
  assert.equal(await revealServerIfVisible(adapter, noRestrictAgent, 'excl'), '工具已直接可见')

  // 对比：路由受管管控服务器仍应报 requesting agent is not managed
  await assert.rejects(
    router.execute({ query: 'passive', serverName: 'passive' }, { agent: noRestrictAgent }),
    /not managed/
  )

  disposeUnadmitted()
  disposeExcluded()
  disposeManager()
})

test('v0.6.4-4a: registerRouterCompatibleTool disposes orphan before rollback notification and keeps provenance if dispose fails', () => {
  const definitions = new Map()
  const events = []
  let throwDispose = false

  const adapter = {
    identity: {},
    registerTool(def) {
      definitions.set(def.name, def)
      return () => {
        events.push('dispose')
        if (throwDispose) throw new Error('orphan dispose failed')
        definitions.delete(def.name)
      }
    }
  }

  let rejectNotification = false
  const passive = {
    serverName: 'same',
    toolNames: ['mcp__same__t1'],
    getDefinition: (name) => definitions.get(name),
    getCatalog: () => []
  }
  const disposeVisibility = registerRouterVisibility(adapter, {
    getEntries: () => [passive],
    reveal: () => 'ok',
    onRouterStateChange(meta) {
      events.push(`notify:${meta?.source ?? 'none'}:${definitions.has('mcp__same__t1')}`)
      if (rejectNotification) throw new Error('notification rejected')
    }
  })
  const disposeManaged = registerRouterServer(adapter, {
    serverName: 'same',
    routingHints: [],
    getCatalog: () => [],
    activate: async () => 'ok'
  })

  // 场景 1：dispose 成功时，先执行 disposeOrphan（宿主已移除工具），再执行回滚 notifyRouterState
  const def1 = { name: 'mcp__same__t1', description: 't1', parameters: { type: 'object' } }
  events.length = 0
  rejectNotification = true
  assert.throws(
    () => registerRouterCompatibleTool(adapter, def1),
    (err) => err instanceof AggregateError && /notification rejected/.test(err.errors[0].message)
  )
  assert.deepEqual(events, ['notify:managed-tool:true', 'dispose', 'notify:managed-tool:false'])
  assert.equal(definitions.has('mcp__same__t1'), false)
  assert.deepEqual(getRouterEntryStatus(adapter, passive), { available: true, kind: 'collision' })

  // 场景 2：dispose 抛错时，先尝试 dispose，再恢复 provenance 与宿主残留一致，最后再通知
  throwDispose = true
  events.length = 0
  assert.throws(
    () => registerRouterCompatibleTool(adapter, def1),
    (err) => err instanceof AggregateError && err.errors.some((item) => /orphan dispose failed/.test(item.message))
  )
  assert.deepEqual(events, ['notify:managed-tool:true', 'dispose', 'notify:managed-tool:true'])
  assert.equal(definitions.get('mcp__same__t1'), def1)
  assert.deepEqual(getRouterEntryStatus(adapter, passive), { available: true, kind: 'managed' })

  rejectNotification = false
  throwDispose = false
  disposeManaged()
  disposeVisibility()
})

test('v0.6.4-4b: onRouterStateChange skips redundant refreshRestrictions on getAll host while refreshing stub host and tolerating transient registry', () => {
  // 真实 getAll() + tools/change 宿主：注册与销毁均仅触发 1 次 restrict（不重复刷新）
  const realHost = createGetAllHost({ emitOnRegister: true })
  realHost.ctx.tools.register({ name: 'mcp__other__two', description: 'two', parameters: { type: 'object' } })
  const realAdapter = createUniversalDshAdapter(realHost.ctx)
  const disposeRealManager = installUniversalManager(realAdapter)
  const realAgent = realHost.createAgent('a1')
  realHost.emit('agent/created', { agent: realAgent })

  let realTools = [{ name: 'mcp__srv__one', description: 'one' }]
  const disposeRealServer = registerRouterServer(realAdapter, {
    serverName: 'srv',
    routingHints: ['srv'],
    getCatalog: () => realTools,
    activate: async () => 'ok'
  })

  const callsBeforeRegister = realAgent.restrictCalls
  const d1 = registerRouterCompatibleTool(realAdapter, {
    name: 'mcp__srv__one',
    description: 'one',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })
  assert.equal(realAgent.restrictCalls - callsBeforeRegister, 1, 'register should trigger restrict once via tools/change')
  assert.deepEqual(realAgent.visibleNames(), [ROUTER_TOOL_NAME])

  const callsBeforeDispose = realAgent.restrictCalls
  realTools = []
  d1()
  assert.equal(realAgent.restrictCalls - callsBeforeDispose, 1, 'dispose should trigger restrict once via tools/change')

  // onRouterStateChange 遇到 TOOL_REGISTRY_UNAVAILABLE 时静默跳过，不触发 failOpen
  realHost.setGetAllOverride(() => {
    const err = new Error('transient')
    err.code = 'TOOL_REGISTRY_UNAVAILABLE'
    throw err
  })
  const d2 = registerRouterCompatibleTool(realAdapter, {
    name: 'mcp__srv__one',
    description: 'one',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })
  realHost.setGetAllOverride(undefined)
  realHost.emit('tools/change')
  assert.deepEqual(realAgent.visibleNames(), [ROUTER_TOOL_NAME], 'must not failOpen on transient registry error')
  d2()
  disposeRealServer()
  disposeRealManager()

  // 无 tools/change 的 stub 宿主：hasExternalToolsChanged 返回 true，onRouterStateChange 照常刷新
  const stubHost = createGetAllHost({ emitOnRegister: false })
  stubHost.ctx.tools.register({ name: 'mcp__other__two', description: 'two', parameters: { type: 'object' } })
  const stubAdapter = createUniversalDshAdapter(stubHost.ctx)
  const disposeStubManager = installUniversalManager(stubAdapter)
  const stubAgent = stubHost.createAgent('s1')
  stubHost.emit('agent/created', { agent: stubAgent })

  const disposeStubServer = registerRouterServer(stubAdapter, {
    serverName: 'stub',
    routingHints: ['stub'],
    getCatalog: () => [{ name: 'mcp__stub__one', description: 'one' }],
    activate: async () => 'ok'
  })
  const beforeStub = stubAgent.restrictCalls
  const dStub = registerRouterCompatibleTool(stubAdapter, {
    name: 'mcp__stub__one',
    description: 'one',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })
  assert.equal(stubAgent.restrictCalls - beforeStub, 1, 'stub host without tools/change must still refresh via onRouterStateChange')
  assert.deepEqual(stubAgent.visibleNames(), [ROUTER_TOOL_NAME, 'mcp__stub__one'].sort())
  dStub()
  disposeStubServer()
  disposeStubManager()
})
