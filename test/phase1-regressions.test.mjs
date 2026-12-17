import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { buildMcpCatalog } from '../lib/mcp-catalog.js'
import { redactError, redactText } from '../lib/redact.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import { registerRouterCompatibleTool, registerRouterServer } from '../lib/tool-router.js'
import { installUniversalManager } from '../lib/universal-manager.js'

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createFakeHost({ useGetAll = true, existingAgents = [] } = {}) {
  const definitions = new Map()
  const listeners = new Map()
  const logs = []
  const agents = new Set(existingAgents)

  function emit(event, payload) {
    for (const handler of [...(listeners.get(event) ?? [])]) handler(payload)
  }

  const tools = {
    register(definition) {
      definitions.set(definition.name, definition)
      emit('tools/change')
      return () => {
        definitions.delete(definition.name)
        emit('tools/change')
      }
    },
    get(name) {
      return definitions.get(name)
    }
  }
  if (useGetAll) {
    tools.getAll = () => [...definitions.values()]
  } else {
    tools.schemas = () => [...definitions.values()].map(({ name, description, parameters }) => ({ name, description, parameters }))
  }

  const ctx = {
    tools,
    agents: { list: () => [...agents] },
    logger: {
      info: (m) => logs.push(['info', m]),
      warn: (m) => logs.push(['warn', m]),
      error: (m) => logs.push(['error', m])
    },
    on(event, handler) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, set = new Set())
      set.add(handler)
      return () => set.delete(handler)
    },
    effect(factory) {
      return factory()
    }
  }

  function createAgent(id) {
    const restrictions = new Set()
    const agent = {
      id,
      ctx: {
        tools: {
          restrict({ deny }) {
            const set = new Set(deny)
            restrictions.add(set)
            return () => restrictions.delete(set)
          }
        }
      },
      visibleNames() {
        const denied = new Set([...restrictions].flatMap((s) => [...s]))
        return [...definitions.keys()].filter((name) => !denied.has(name)).sort()
      }
    }
    agents.add(agent)
    return agent
  }

  return { ctx, definitions, logs, emit, createAgent }
}

test('redactText and redactError strip credentials, query tokens, auth headers, and custom header secrets', () => {
  const raw = 'GET https://user:superpass@example.com/mcp?token=abc123&safe=1&api_key=xyz failed; Authorization: Bearer tok_999; x-custom=secret-val'
  const redacted = redactText(raw, ['secret-val'])
  assert.doesNotMatch(redacted, /superpass|abc123|xyz|tok_999|secret-val/)
  assert.match(redacted, /https:\/\/\[REDACTED\]@example\.com\/mcp\?token=\[REDACTED\]&safe=1&api_key=\[REDACTED\]/)
  assert.match(redacted, /Authorization: \[REDACTED\]/)

  const err = new AggregateError([new Error('Basic dXNlcjpwYXNz'), new Error('https://tok@api.test/v1?access_token=secret2')], 'outer')
  const redactedErr = redactError(err, [])
  assert.doesNotMatch(redactedErr, /dXNlcjpwYXNz|tok@|secret2/)
})

test('createUniversalDshAdapter prefers getAll and exposes listAgents', () => {
  const host = createFakeHost({ useGetAll: true })
  const agent = host.createAgent('existing')
  const def = { name: 'ordinary', description: 'desc', parameters: { type: 'object' }, extra: 123 }
  host.ctx.tools.register(def)
  const adapter = createUniversalDshAdapter(host.ctx)
  assert.equal(adapter.supported, true)
  const listed = adapter.listToolSchemas()
  assert.deepEqual(listed, [def])
  assert.equal(listed[0], def)
  assert.deepEqual(adapter.listAgents(), [agent])
})

test('buildMcpCatalog passes through native on-demand servers and excludeServers', () => {
  const defs = new Map([
    ['mcp__notion__load_tools', { name: 'mcp__notion__load_tools', description: 'load', parameters: {} }],
    ['mcp__notion__search', { name: 'mcp__notion__search', description: 'search', parameters: {} }],
    ['mcp__excluded__ping', { name: 'mcp__excluded__ping', description: 'ping', parameters: {} }],
    ['mcp__passive__echo', { name: 'mcp__passive__echo', description: 'echo', parameters: {} }]
  ])
  const catalog = buildMcpCatalog({
    schemas: [...defs.values()],
    getDefinition: (name) => defs.get(name),
    routerName: 'mcp__router__search_and_activate',
    excludeServers: ['excluded']
  })
  assert.equal(catalog.servers.has('notion'), false)
  assert.equal(catalog.servers.has('excluded'), false)
  assert.equal(catalog.servers.has('passive'), true)
  assert.ok(catalog.passthrough.has('mcp__notion__load_tools'))
  assert.ok(catalog.passthrough.has('mcp__notion__search'))
  assert.ok(catalog.passthrough.has('mcp__excluded__ping'))
})

test('universal manager waits transiently on TOOL_REGISTRY_UNAVAILABLE without setting bypassUntilTurnEnd', () => {
  const host = createFakeHost({ useGetAll: true })
  const agent = host.createAgent('a1')
  host.ctx.tools.register({ name: 'mcp__passive__echo', description: 'e', parameters: {} })
  let unavailable = false
  const origGetAll = host.ctx.tools.getAll
  host.ctx.tools.getAll = () => {
    if (unavailable) {
      const err = new Error('root registry unavailable')
      err.code = 'TOOL_REGISTRY_UNAVAILABLE'
      throw err
    }
    return origGetAll()
  }

  const adapter = createUniversalDshAdapter(host.ctx)
  const dispose = installUniversalManager(adapter)
  assert.deepEqual(agent.visibleNames(), ['mcp__router__search_and_activate'])

  unavailable = true
  host.emit('tools/change')
  assert.ok(agent.visibleNames().includes('mcp__passive__echo'))

  unavailable = false
  host.emit('tools/change')
  assert.deepEqual(agent.visibleNames(), ['mcp__router__search_and_activate'])
  dispose()
})

test('universal manager adopts existing active agents on install and lazily adopts on reveal', async () => {
  const host = createFakeHost({ useGetAll: true })
  const existing = host.createAgent('hot-reload-agent')
  host.ctx.tools.register({ name: 'mcp__passive__echo', description: 'e', parameters: {} })
  const adapter = createUniversalDshAdapter(host.ctx)
  const dispose = installUniversalManager(adapter)

  assert.deepEqual(existing.visibleNames(), ['mcp__router__search_and_activate'])

  const lazyCalls = []
  const lazyAgent = {
    ctx: {
      tools: {
        restrict: ({ deny }) => {
          lazyCalls.push([...deny])
          return () => {}
        }
      }
    }
  }
  const routerTool = host.definitions.get('mcp__router__search_and_activate')
  const res = await routerTool.execute({ query: 'passive', serverName: 'passive' }, { agent: lazyAgent })
  assert.match(res.content[0].text, /1 个工具已披露/)
  assert.deepEqual(lazyCalls, [['mcp__passive__echo']])
  dispose()
})

test('server-runtime avoids ghost reconnect on cold connect failure, rolls back users, and isolates AbortSignals', async () => {
  let connectCalls = 0
  let closeCallbacks
  const connectDeferred = createDeferred()
  const logs = []

  const runtime = createServerRuntime({
    adapter: {
      log: (level, message) => logs.push([level, message]),
      registerTool: () => () => {}
    },
    config: { serverName: 'demo', releaseOnTurnEnd: true, warmIdleMs: 1000, autoActivate: false },
    label: 'mcp-lazy(demo)',
    reconnectAttempts: 2,
    secrets: ['top-secret-token'],
    createConnectedClient: async (_signal, callbacks) => {
      connectCalls += 1
      closeCallbacks = callbacks
      return connectDeferred.promise
    },
    discoverDefinitions: async () => new Map()
  })

  const agentA = { id: 'a' }
  const agentB = { id: 'b' }
  const abortA = new AbortController()
  const abortB = new AbortController()

  const pA = runtime.activateResult(agentA, false, abortA.signal)
  const pB = runtime.activateResult(agentB, false, abortB.signal)

  abortA.abort(new Error('caller A cancelled with top-secret-token'))
  const resA = await pA
  assert.equal(resA.ok, false)
  assert.doesNotMatch(resA.message, /top-secret-token/)

  const fakeClient = { close: async () => {} }
  closeCallbacks.onClose(fakeClient)
  connectDeferred.reject(new Error('connect failed https://user:pw@host/mcp?token=abc'))
  const resB = await pB
  assert.equal(resB.ok, false)
  assert.doesNotMatch(resB.message, /pw@|token=abc/)

  await new Promise((r) => setTimeout(r, 150))
  assert.equal(connectCalls, 1)

  const autoRes = await runtime.activateResult(undefined, true)
  assert.equal(autoRes.ok, false)
  assert.match(autoRes.message, /当前已无活跃使用者/)
})

test('tool-router skips reveal when managed activation fails and supports wrapped definitions + policy', async () => {
  const host = createFakeHost({ useGetAll: true })
  const agent = host.createAgent('a1')
  const adapter = createUniversalDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(adapter)

  const disposeFailServer = registerRouterServer(adapter, {
    serverName: 'broken',
    routingHints: ['broken'],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => [{ name: 'mcp__broken__run', description: 'run' }],
    activate: async () => ({ ok: false, message: 'activation failed' })
  })

  const disposePersistentServer = registerRouterServer(adapter, {
    serverName: 'persist',
    routingHints: ['persist'],
    autoActivate: false,
    releaseOnTurnEnd: false,
    getCatalog: () => [{ name: 'mcp__persist__read', description: 'read' }],
    activate: async () => ({ ok: true, message: 'persist active' })
  })

  const disposeTool = registerRouterCompatibleTool(adapter, {
    name: 'mcp__persist__read',
    description: 'read',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })

  const origGet = host.ctx.tools.get
  host.ctx.tools.get = (name) => {
    const def = origGet(name)
    return def ? { ...def } : undefined
  }

  const router = host.definitions.get('mcp__router__search_and_activate')
  const failResp = await router.execute({ query: 'broken', serverName: 'broken' }, { agent })
  assert.match(failResp.content[0].text, /activation failed/)

  const okResp = await router.execute({ query: 'persist', serverName: 'persist' }, { agent })
  assert.match(okResp.content[0].text, /persist active/)
  assert.ok(agent.visibleNames().includes('mcp__persist__read'))

  host.emit('agent/turn-stopping', { agent })
  assert.ok(agent.visibleNames().includes('mcp__persist__read'))

  host.emit('agent/disposed', { agent })
  disposeTool()
  disposePersistentServer()
  disposeFailServer()
  disposeManager()
})

test('apply validates streamable-http url protocol and stdio command', async () => {
  const execute = promisify(execFile)
  const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
  const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href
  const script = `
    import assert from 'node:assert/strict';
    import { apply } from ${JSON.stringify(indexUrl)};
    const hostCtx = {
      tools: { register: () => () => {} },
      logger: { info() {}, warn() {}, error() {} },
      on: () => () => {},
      effect: (fn) => fn()
    };
    await assert.rejects(() => apply(hostCtx, {
      transport: 'streamable-http',
      serverName: 'badhttp',
      url: 'ftp://example.com/mcp'
    }), /unsupported url protocol/);
    await assert.rejects(() => apply(hostCtx, {
      transport: 'stdio',
      serverName: 'badstdio',
      command: '   ',
      args: []
    }), /stdio command must be a non-empty string/);
    console.log('isolated validation ok');
  `
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    '--input-type=module',
    '-e', script
  ], { timeout: 30000 })
  assert.match(stdout, /isolated validation ok/)
})
