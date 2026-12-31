import assert from 'node:assert/strict'
import test from 'node:test'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { canonicalJson, discoverTools, reconcileRegistrations } from '../lib/lazy-core.js'
import { buildMcpCatalog, stableSchemaFingerprint } from '../lib/mcp-catalog.js'
import { candidateSummary, selectRoute } from '../lib/router-scoring.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import { ROUTER_TOOL_NAME, registerRouterVisibility } from '../lib/tool-router.js'
import { installUniversalManager } from '../lib/universal-manager.js'

test('router-scoring supports CJK 2-gram, bidirectional routingHints, and description score cap', () => {
  const noisyBigCatalog = Array.from({ length: 45 }, (_, i) => ({
    name: `mcp__big__tool_${i}`,
    description: 'get list item data'
  }))
  const entries = [
    {
      serverName: 'big',
      routingHints: [],
      getCatalog: () => noisyBigCatalog
    },
    {
      serverName: 'files',
      routingHints: ['本地文件', '目录管理'],
      getCatalog: () => [
        { name: 'mcp__files__read', description: 'read file' },
        { name: 'mcp__files__list', description: 'list files' }
      ]
    },
    {
      serverName: 'get',
      routingHints: ['精确短名'],
      getCatalog: () => [{ name: 'mcp__get__one', description: 'single' }]
    }
  ]

  // 连续中文自然语言句子应命中“本地文件/目录管理”
  const zhRoute = selectRoute(entries, { query: '帮我查看本地文件目录里有什么' })
  assert.equal(zhRoute.entry?.serverName, 'files')

  // serverName 精确匹配不被 45 个含 get 描述的工具淹没
  const exactRoute = selectRoute(entries, { query: 'get' })
  assert.equal(exactRoute.entry?.serverName, 'get')

  // 空查询、无效 serverName、零命中返回可用列表且不激活
  const emptyRoute = selectRoute(entries, { query: '   ' })
  assert.equal(emptyRoute.entry, undefined)
  assert.match(candidateSummary(emptyRoute.candidates, emptyRoute.available, { query: '' }), /当前可用 MCP 服务器：big、files/)

  const invalidRoute = selectRoute(entries, { query: 'x', serverName: 'missing' })
  assert.equal(invalidRoute.entry, undefined)
  assert.match(
    candidateSummary(invalidRoute.candidates, invalidRoute.available, { invalidServerName: 'missing' }),
    /未找到名为 "missing" 的 MCP 服务器/
  )
})

test('router tool definition avoids invalid string guidance and includes next-step hint on activation', async () => {
  const registered = new Map()
  const adapter = {
    supported: true,
    identity: {},
    registerTool: (def) => {
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    }
  }
  const dispose = registerRouterVisibility(adapter, {
    getEntries: () => [{
      serverName: 'alpha',
      routingHints: ['测试'],
      getCatalog: () => [{ name: 'mcp__alpha__ping', description: 'ping' }]
    }],
    reveal: async () => '1 个工具已披露'
  })
  const router = registered.get(ROUTER_TOOL_NAME)
  assert.equal(router.guidance, undefined)
  assert.match(router.description, /空 query 可列出当前可用服务器/)
  assert.match(router.description, /mcp__<serverName>__\* 工具/)
  assert.match(router.parameters.properties.query.description, /传入空 query 可列出当前可用服务器/)
  assert.ok(typeof router.parameters.properties.serverName.description === 'string' && router.parameters.properties.serverName.description.length > 0)
  const resp = await router.execute({ query: 'alpha', serverName: 'alpha' }, { agent: {} })
  assert.match(resp.content[0].text, /下一步可直接调用 mcp__alpha__\* 工具/)
  dispose()
})

test('canonicalJson and stableSchemaFingerprint handle circular references safely', () => {
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  const json = canonicalJson(cyclic)
  assert.equal(json, '{"a":1,"self":"[Circular]"}')
  assert.equal(stableSchemaFingerprint(cyclic), '{"a":1,"self":"[Circular]"}')
})

test('discoverTools stops on empty string or null nextCursor', async () => {
  for (const cursorValue of ['', null]) {
    const tools = await discoverTools({
      request: async () => ({ tools: [{ name: 't1' }], nextCursor: cursorValue }),
      resultSchema: {},
      timeoutMs: 1000,
      maxPages: 5
    })
    assert.deepEqual(tools, [{ name: 't1' }])
  }
})

test('reconcileRegistrations does not mutate current map on rollback failure', () => {
  const current = new Map([
    ['t1', { fingerprint: 'f1', definition: { name: 't1' }, dispose: () => {} }]
  ])
  const next = new Map([
    ['t1', { fingerprint: 'f2', definition: { name: 't1-new' } }]
  ])
  assert.throws(() => reconcileRegistrations(current, next, (def) => {
    if (def.name === 't1-new') throw new Error('register failed')
    return () => {}
  }), /register failed/)
  assert.equal(current.get('t1')?.fingerprint, 'f1')
})

test('universal manager suppresses self tools/change re-entry, logs catalog summary, and caps retiredAgents retries', () => {
  const definitions = new Map([
    ['mcp__alpha__one', { name: 'mcp__alpha__one', description: 'one', parameters: {} }],
    ['mcp__notion__load_tools', { name: 'mcp__notion__load_tools', description: 'load', parameters: {} }],
    ['mcp__notion__search', { name: 'mcp__notion__search', description: 'search', parameters: {} }]
  ])
  const listeners = new Map()
  const logs = []
  let getAllCalls = 0
  let getCalls = 0
  const emit = (ev, payload) => {
    for (const fn of [...(listeners.get(ev) ?? [])]) fn(payload)
  }
  const ctx = {
    tools: {
      register(def) {
        definitions.set(def.name, def)
        emit('tools/change')
        return () => {
          definitions.delete(def.name)
          emit('tools/change')
        }
      },
      getAll() {
        getAllCalls += 1
        return [...definitions.values()]
      },
      get(name) {
        getCalls += 1
        return definitions.get(name)
      }
    },
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m])
    },
    on(ev, fn) {
      let set = listeners.get(ev)
      if (!set) listeners.set(ev, set = new Set())
      set.add(fn)
      return () => set.delete(fn)
    },
    effect: (fn) => fn()
  }

  const adapter = createUniversalDshAdapter(ctx)
  const dispose = installUniversalManager(adapter)
  assert.ok(logs.some(([level, msg]) => level === 'info' && msg.includes('admitted=[alpha]') && msg.includes('skipped=[notion]')))

  const agent = {
    ctx: {
      tools: {
        restrict() {
          // 模拟 restrict 同步触发 tools/change，应被 suppressToolsChange 屏蔽
          emit('tools/change')
          return () => {
            throw new Error('permanent restrict cleanup failure')
          }
        }
      }
    }
  }
  const callsBeforeAgent = getAllCalls
  const getsBeforeAgent = getCalls
  emit('agent/created', { agent })
  assert.equal(getCalls, getsBeforeAgent)
  assert.ok(getAllCalls <= callsBeforeAgent + 1)

  emit('agent/disposed', { agent })
  // 触发 3 次 reconcile 以达到 retiredAgents 重试上限
  emit('tools/change')
  emit('tools/change')
  emit('tools/change')
  assert.ok(logs.some(([level, msg]) => level === 'warn' && msg.includes('dropping retired agent cleanup after 3 retries')))
  dispose()
})

test('server-runtime reconnect uses bounded exponential backoff', async () => {
  let attempts = 0
  let firstClient
  let firstCallbacks
  let resolveReconnected
  const reconnected = new Promise((resolve) => { resolveReconnected = resolve })
  const runtime = createServerRuntime({
    adapter: { log: () => {}, registerTool: () => () => {} },
    config: { serverName: 'backoff', releaseOnTurnEnd: true, warmIdleMs: 1000, autoActivate: false },
    label: 'mcp-lazy(backoff)',
    reconnectAttempts: 2,
    reconnectBaseDelayMs: 25,
    reconnectMaxDelayMs: 60,
    createConnectedClient: async (_signal, callbacks) => {
      attempts += 1
      if (attempts === 1) {
        firstClient = { close: async () => {} }
        firstCallbacks = callbacks
        return firstClient
      }
      if (attempts >= 3) resolveReconnected()
      throw new Error('still down')
    },
    discoverDefinitions: async () => new Map()
  })

  await runtime.activateResult({ id: 'u1' })
  firstCallbacks.onClose(firstClient)
  let timer
  await Promise.race([
    reconnected,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('reconnect attempts did not complete in time')), 3000)
    })
  ]).finally(() => clearTimeout(timer))
  assert.ok(attempts >= 3)
  await runtime.dispose()
})
