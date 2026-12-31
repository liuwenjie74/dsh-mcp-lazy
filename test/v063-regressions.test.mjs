import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { buildMcpCatalog } from '../lib/mcp-catalog.js'
import { redactText } from '../lib/redact.js'
import { extractQueryTokens } from '../lib/router-scoring.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import {
  ROUTER_TOOL_NAME,
  registerRouterCompatibleTool,
  registerRouterServer
} from '../lib/tool-router.js'
import { installUniversalManager } from '../lib/universal-manager.js'

const require = createRequire(import.meta.url)
const execute = promisify(execFile)
const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href

function createFakeHost({ emitOnRegister = true } = {}) {
  const definitions = new Map()
  const listeners = new Map()
  const agents = []
  let getAllCalls = 0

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
        getAllCalls += 1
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
    agents.push(agent)
    return agent
  }

  return {
    ctx,
    definitions,
    emit,
    createAgent,
    get getAllCalls() {
      return getAllCalls
    }
  }
}

test('H-1: managed tool registration and disposal never create a sync collision window clearing selections', async () => {
  const host = createFakeHost({ emitOnRegister: true })
  const agent = host.createAgent('a1')
  const adapter = createUniversalDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(adapter)

  let currentTools = [{ name: 'mcp__persist__one', description: 'one' }]
  const disposeServer = registerRouterServer(adapter, {
    serverName: 'persist',
    routingHints: ['persist'],
    autoActivate: false,
    releaseOnTurnEnd: false,
    getCatalog: () => currentTools,
    activate: async () => ({ ok: true, message: 'ok' })
  })

  const d1 = registerRouterCompatibleTool(adapter, {
    name: 'mcp__persist__one',
    description: 'one',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })

  const router = host.definitions.get(ROUTER_TOOL_NAME)
  await router.execute({ query: 'persist', serverName: 'persist' }, { agent })
  assert.ok(agent.visibleNames().includes('mcp__persist__one'))

  // 动态新增同服工具时同步触发 tools/change，不应产生 collision 清空已选服务器
  currentTools = [
    { name: 'mcp__persist__one', description: 'one' },
    { name: 'mcp__persist__two', description: 'two' }
  ]
  const d2 = registerRouterCompatibleTool(adapter, {
    name: 'mcp__persist__two',
    description: 'two',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })
  assert.ok(agent.visibleNames().includes('mcp__persist__one'))
  assert.ok(agent.visibleNames().includes('mcp__persist__two'))

  // 销毁工具时亦同步触发 tools/change，不应误清空 mcp__persist__one 的常驻选择
  currentTools = [{ name: 'mcp__persist__one', description: 'one' }]
  d2()
  assert.ok(agent.visibleNames().includes('mcp__persist__one'))

  // 回滚：registerTool 抛错时不残留 provenance
  assert.throws(() => registerRouterCompatibleTool(adapter, {
    name: 'mcp__persist__one',
    description: 'dup',
    parameters: { type: 'object' }
  }), /duplicate tool/)
  assert.ok(agent.visibleNames().includes('mcp__persist__one'))

  d1()
  disposeServer()
  disposeManager()
})

test('H-2: settled failed connect cannot let late onClose corrupt a later healthy activation', async () => {
  let attempt = 0
  let firstHandlers
  let secondHandlers
  const secondConnectGate = {}
  secondConnectGate.promise = new Promise((resolve) => { secondConnectGate.resolve = resolve })

  const adapter = {
    registered: new Map(),
    log() {},
    registerTool(def) {
      this.registered.set(def.name, def)
      return () => this.registered.delete(def.name)
    }
  }

  const runtime = createServerRuntime({
    adapter,
    config: { serverName: 'late-close', releaseOnTurnEnd: false, warmIdleMs: 1000, autoActivate: false },
    label: 'mcp-lazy(late-close)',
    reconnectAttempts: 0,
    createConnectedClient: async (_signal, handlers) => {
      attempt += 1
      if (attempt === 1) {
        firstHandlers = handlers
        throw new Error('connect #1 failed before returning client')
      }
      secondHandlers = handlers
      return secondConnectGate.promise
    },
    discoverDefinitions: async () => new Map([['t1', { fingerprint: 'f1', summary: { name: 't1', description: 't1' }, definition: { name: 't1' } }]])
  })

  const first = await runtime.activateResult({ id: 'u1' })
  assert.equal(first.ok, false)

  const secondPromise = runtime.activateResult({ id: 'u2' })
  // 前一次失败连接的延迟 onclose 到达（即使在第二次建连过程中）也不应影响新激活
  firstHandlers.onClose({ stale: true, close: async () => {} })

  const liveClient = { close: async () => {} }
  secondConnectGate.resolve(liveClient)
  const second = await secondPromise
  assert.equal(second.ok, true)
  assert.equal(adapter.registered.has('t1'), true)

  secondHandlers.onClose(liveClient)
  await runtime.dispose()
})

test('H-3: TOOL_REGISTRY_UNAVAILABLE inside replaceRestriction finally does not trigger failOpen', () => {
  const host = createFakeHost({ emitOnRegister: true })
  const passiveDef = { name: 'mcp__alpha__one', description: 'one', parameters: {} }
  host.ctx.tools.register(passiveDef)
  let throwUnavailableOnNextGetAll = false
  const origGetAll = host.ctx.tools.getAll
  host.ctx.tools.getAll = () => {
    if (throwUnavailableOnNextGetAll) {
      throwUnavailableOnNextGetAll = false
      const error = new Error('transient root unload')
      error.code = 'TOOL_REGISTRY_UNAVAILABLE'
      throw error
    }
    return origGetAll()
  }

  const adapter = createUniversalDshAdapter(host.ctx)
  const dispose = installUniversalManager(adapter)

  const agent = {
    ctx: {
      tools: {
        restrict() {
          throwUnavailableOnNextGetAll = true
          host.emit('tools/change')
          return () => {}
        }
      }
    }
  }
  const failOpenLogs = []
  const origError = adapter.log
  adapter.log = (level, msg) => {
    if (level === 'error') failOpenLogs.push(msg)
    return origError(level, msg)
  }

  host.emit('agent/created', { agent })
  assert.equal(failOpenLogs.length, 0)
  dispose()
})

test('M-1: package exports resolve locale/en.json, locale/zh.json, and locale/zh-CN.json', () => {
  const en = require('dsh-mcp-lazy/locale/en.json')
  const zh = require('dsh-mcp-lazy/locale/zh.json')
  const zhCn = require('dsh-mcp-lazy/locale/zh-CN.json')
  assert.ok(en.meta.title && en.meta.description)
  assert.deepEqual(zh, zhCn)
})

test('M-2: isDeeplyFrozen prevents shallow-frozen nested parameter mutation from stale cache', () => {
  const shallowParams = Object.freeze({ nested: { description: 'v1' } })
  const shallowDef = Object.freeze({ name: 'mcp__shallow__op', description: 'op', parameters: shallowParams })
  const deepParams = Object.freeze({ nested: Object.freeze({ description: 'v1' }) })
  const deepDef = Object.freeze({ name: 'mcp__deep__op', description: 'op', parameters: deepParams })

  const cat1 = buildMcpCatalog({
    schemas: [shallowDef, deepDef],
    getDefinition: (n) => (n === shallowDef.name ? shallowDef : deepDef),
    routerName: ROUTER_TOOL_NAME
  })
  shallowParams.nested.description = 'v2'
  const cat2 = buildMcpCatalog({
    schemas: [shallowDef, deepDef],
    getDefinition: (n) => (n === shallowDef.name ? shallowDef : deepDef),
    routerName: ROUTER_TOOL_NAME
  })
  assert.notEqual(cat1.signature, cat2.signature)
})

test('M-3: routing excluded managed server or calling without exec.agent never triggers failOpen', async () => {
  const host = createFakeHost({ emitOnRegister: true })
  host.ctx.tools.register({ name: 'mcp__passive__secret', description: 'secret', parameters: {} })
  const agent = host.createAgent('a1')
  const adapter = createUniversalDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(adapter, { excludeServers: ['excluded'] })

  const disposeManaged = registerRouterServer(adapter, {
    serverName: 'excluded',
    routingHints: ['excluded'],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => [{ name: 'mcp__excluded__ping', description: 'ping' }],
    activate: async () => ({ ok: true, message: 'excluded active' })
  })
  const disposeManagedTool = registerRouterCompatibleTool(adapter, {
    name: 'mcp__excluded__ping',
    description: 'ping',
    parameters: { type: 'object' },
    execute: async () => ({ content: [] })
  })

  const router = host.definitions.get(ROUTER_TOOL_NAME)
  const resWithAgent = await router.execute({ query: 'excluded', serverName: 'excluded' }, { agent })
  assert.match(resWithAgent.content[0].text, /excluded active/)
  assert.equal(agent.visibleNames().includes('mcp__passive__secret'), false, 'must stay restricted without failOpen')

  const resWithoutAgent = await router.execute({ query: 'excluded', serverName: 'excluded' }, {})
  assert.match(resWithoutAgent.content[0].text, /excluded active/)

  disposeManagedTool()
  disposeManaged()
  disposeManager()
})

test('M-4: failed warm republish rolls back new user and restores warmTimer without leaking connection', async () => {
  let closeCount = 0
  let publishAttempt = 0
  const adapter = {
    log() {},
    registerTool(def) {
      publishAttempt += 1
      if (publishAttempt === 2) throw new Error('republish failed')
      return () => {}
    }
  }
  let resolveClosed
  const closed = new Promise((resolve) => { resolveClosed = resolve })
  const runtime = createServerRuntime({
    adapter,
    config: { serverName: 'warm', releaseOnTurnEnd: true, warmIdleMs: 30, autoActivate: false },
    label: 'mcp-lazy(warm)',
    reconnectAttempts: 0,
    createConnectedClient: async () => ({
      close: async () => {
        closeCount += 1
        resolveClosed()
      }
    }),
    discoverDefinitions: async () => new Map([['t1', { fingerprint: 'f1', summary: { name: 't1', description: 't1' }, definition: { name: 't1' } }]])
  })

  const agent1 = { id: 'u1' }
  assert.equal((await runtime.activateResult(agent1)).ok, true)
  runtime.onTurnStopping({ agent: agent1 })

  // 处于保温状态且无在线使用者；若 agent2 重新激活时 publishCatalog 抛错，应回滚 agent2 并重启 warmTimer 关闭连接
  const agent2 = { id: 'u2' }
  const failedWarm = await runtime.activateResult(agent2)
  assert.equal(failedWarm.ok, false)

  let timer
  await Promise.race([
    closed,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('warm connection did not close after failed warm reactivate')), 3000)
    })
  ]).finally(() => clearTimeout(timer))
  assert.equal(closeCount, 1)
  await runtime.dispose()
})

test('M-5: normalizeInputSchema preserves data keywords, cleans patternProperties/dependentSchemas, and respects oneOf/anyOf', async () => {
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    '--input-type=module',
    '-e', `
      import assert from 'node:assert/strict';
      import { normalizeInputSchema } from ${JSON.stringify(indexUrl)};

      const cleaned = normalizeInputSchema({
        type: 'object',
        default: { $id: 'keep-default', properties: { nested: 1 } },
        const: { $schema: 'keep-const' },
        enum: [{ $comment: 'keep-enum' }],
        examples: [{ $id: 'keep-example' }],
        required: ['a'],
        properties: {
          choice: {
            properties: { x: { type: 'string' } },
            oneOf: [{ required: ['x'] }]
          }
        },
        patternProperties: {
          '^S_': { $schema: 'strip-pattern', properties: { s: { type: 'string' } } }
        },
        dependentSchemas: {
          foo: { $id: 'strip-dep', properties: { bar: { type: 'number' } } }
        }
      });

      assert.equal(cleaned.default.$id, 'keep-default');
      assert.equal(cleaned.const.$schema, 'keep-const');
      assert.equal(cleaned.enum[0].$comment, 'keep-enum');
      assert.equal(cleaned.examples[0].$id, 'keep-example');
      assert.equal(cleaned.properties.choice.type, undefined, 'must not inject type alongside oneOf');
      assert.equal(cleaned.patternProperties['^S_'].$schema, undefined);
      assert.equal(cleaned.patternProperties['^S_'].type, 'object');
      assert.equal(cleaned.dependentSchemas.foo.$id, undefined);
      assert.equal(cleaned.dependentSchemas.foo.type, 'object');
      console.log('m5 ok');
    `
  ], { timeout: 30000 })
  assert.match(stdout, /m5 ok/)
})

test('M-6: redactText filters trivial bearer tokens, respects single-line Cookie boundaries, Digest/AWS4 params, and escaped JSON', () => {
  assert.equal(redactText('HTTP 401 unauthorized', ['Bearer 1']), 'HTTP 401 unauthorized')

  const singleLineLog = '{ Cookie: "sid=abc", status: 401 }'
  assert.equal(redactText(singleLineLog), '{ Cookie: "[REDACTED]", status: 401 }')

  const escapedJson = JSON.stringify({ payload: JSON.stringify({ Authorization: 'Token secret_tok_9', 'X-API-Key': 'sk_escaped' }) })
  const redactedJson = redactText(escapedJson)
  assert.doesNotMatch(redactedJson, /secret_tok_9|sk_escaped/)

  const digest = 'Authorization: Digest username="Mufasa", realm="test", nonce="123", response="secret_digest_resp"'
  assert.equal(redactText(digest), 'Authorization: [REDACTED]')

  const aws4 = 'Authorization: AWS4-HMAC-SHA256 Credential=AKIASECRET/20261217/us-east-1/s3/aws4_request, SignedHeaders=host, Signature=sig_secret_123'
  assert.equal(redactText(aws4), 'Authorization: [REDACTED]')
})

test('L-1: single-character Latin and digit tokens stay out of high-weight terms unless full query is length 1', () => {
  const numQuery = extractQueryTokens('帮我找1个文件')
  assert.equal(numQuery.terms.includes('1'), false)
  assert.equal(numQuery.fallbackChars.includes('1'), true)

  const alphaQuery = extractQueryTokens('按a方案查询')
  assert.equal(alphaQuery.terms.includes('a'), false)
  assert.equal(alphaQuery.fallbackChars.includes('a'), true)

  const single = extractQueryTokens('a')
  assert.equal(single.terms.includes('a'), true)
})

test('L-2: multi-owner disposal recomputes excludeServers union and reconciles re-admitted servers', () => {
  const host = createFakeHost({ emitOnRegister: true })
  host.ctx.tools.register({ name: 'mcp__only1__a', description: 'a', parameters: {} })
  host.ctx.tools.register({ name: 'mcp__only2__b', description: 'b', parameters: {} })
  const agent = host.createAgent('a1')

  const adapter1 = createUniversalDshAdapter(host.ctx)
  const adapter2 = createUniversalDshAdapter(host.ctx)
  const dispose1 = installUniversalManager(adapter1, { excludeServers: ['only1'] })
  const dispose2 = installUniversalManager(adapter2, { excludeServers: ['only2'] })

  host.emit('agent/created', { agent })
  assert.ok(agent.visibleNames().includes('mcp__only1__a'))
  assert.ok(agent.visibleNames().includes('mcp__only2__b'))

  dispose1()
  assert.equal(agent.visibleNames().includes('mcp__only1__a'), false, 'only1 must be re-admitted after owner1 disposes')
  assert.ok(agent.visibleNames().includes('mcp__only2__b'))

  dispose2()
})

test('L-3: refreshRestrictions shares outer suppression across agents and detects in-place definition replacement', () => {
  const host = createFakeHost({ emitOnRegister: false })
  const def1 = { name: 'mcp__alpha__one', description: 'v1', parameters: {} }
  host.ctx.tools.register(def1)
  const adapter = createUniversalDshAdapter(host.ctx)
  const dispose = installUniversalManager(adapter)

  let emitSync = false
  for (let i = 0; i < 4; i += 1) {
    host.ctx.agents.list()
    const agent = {
      id: `a${i}`,
      ctx: {
        tools: {
          restrict() {
            if (emitSync) host.emit('tools/change')
            return () => {}
          }
        }
      }
    }
    host.emit('agent/created', { agent })
  }

  emitSync = true
  const before = host.getAllCalls
  host.ctx.tools.register({ name: 'mcp__beta__two', description: 'two', parameters: {} })
  host.emit('tools/change')
  // reconcile 调 1 次 + 外层 refreshRestrictions 退出检测 1 次（非 4 个 Agent 各查一次 = 5 次）
  assert.equal(host.getAllCalls - before, 2)

  // 同名工具定义对象被外部原地替换，即使数量与名字不变也能触发重建
  const def1Replaced = { name: 'mcp__alpha__one', description: 'v2-replaced', parameters: {} }
  let seenV2 = false
  const singleAgent = {
    ctx: {
      tools: {
        restrict() {
          host.definitions.set('mcp__alpha__one', def1Replaced)
          host.emit('tools/change')
          return () => {}
        }
      }
    }
  }
  const origGet = adapter.getTool
  adapter.getTool = (name) => {
    const res = origGet(name)
    if (res === def1Replaced) seenV2 = true
    return res
  }
  host.emit('agent/created', { agent: singleAgent })
  assert.equal(seenV2, true)
  dispose()
})
