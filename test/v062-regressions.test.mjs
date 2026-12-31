import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { reconcileRegistrations } from '../lib/lazy-core.js'
import { buildMcpCatalog } from '../lib/mcp-catalog.js'
import { redactText } from '../lib/redact.js'
import { extractQueryTokens, selectRoute } from '../lib/router-scoring.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import { ROUTER_TOOL_NAME, registerRouterServer, registerRouterVisibility } from '../lib/tool-router.js'
import { installUniversalManager } from '../lib/universal-manager.js'

const execute = promisify(execFile)
const registerLoader = fileURLToPath(new URL('./fixtures/dsh-peer-register.mjs', import.meta.url))
const indexUrl = pathToFileURL(fileURLToPath(new URL('../lib/index.js', import.meta.url))).href

async function runWithPeerStubs(scriptBody) {
  const { stdout } = await execute(process.execPath, [
    '--import', pathToFileURL(registerLoader).href,
    '--input-type=module',
    '-e', scriptBody
  ], { timeout: 30000 })
  return stdout
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('high #1: router definition omits string guidance and merges instructions into descriptions', () => {
  const registered = new Map()
  const adapter = {
    supported: true,
    identity: {},
    registerTool(def) {
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    }
  }
  const dispose = registerRouterVisibility(adapter, {
    getEntries: () => [],
    reveal: async () => '0'
  })
  const def = registered.get(ROUTER_TOOL_NAME)
  assert.equal('guidance' in def, false)
  assert.match(def.description, /空 query/)
  assert.match(def.description, /mcp__<serverName>__\* 工具/)
  assert.ok(def.parameters.properties.query.description.length > 0)
  assert.ok(def.parameters.properties.serverName.description.length > 0)
  dispose()
})

test('high #2: discovery abort immediately rolls back caller, aborts child signal, and skips ghost reconnect on discovery failure', async () => {
  let connectCount = 0
  let abortedDuringDiscovery = false
  let discoveryStarted = createDeferred()
  let discoveryCallbacks

  const logs = []
  const runtime = createServerRuntime({
    adapter: { log: (level, msg) => logs.push([level, msg]), registerTool: () => () => {} },
    config: { serverName: 'abort-disc', releaseOnTurnEnd: true, warmIdleMs: 1000, autoActivate: false },
    label: 'mcp-lazy(abort-disc)',
    reconnectAttempts: 2,
    reconnectBaseDelayMs: 10,
    reconnectMaxDelayMs: 20,
    createConnectedClient: async (_signal, callbacks) => {
      connectCount += 1
      discoveryCallbacks = callbacks
      return { id: connectCount, close: async () => {} }
    },
    discoverDefinitions: (_client, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        abortedDuringDiscovery = true
        reject(signal.reason)
      }, { once: true })
      discoveryStarted.resolve()
    })
  })

  const callerAbort = new AbortController()
  const pA = runtime.activateResult({ id: 'a' }, false, callerAbort.signal)
  await discoveryStarted.promise

  // 在发现阶段触发取消，应立即回滚并中止 activationController（触发 discovery signal abort），且不发生幽灵重连
  callerAbort.abort(new Error('user aborted during discovery'))
  const resA = await pA
  assert.equal(resA.ok, false)
  assert.equal(abortedDuringDiscovery, true)

  discoveryCallbacks.onClose({ id: 1, close: async () => {} })
  // 若错误调度了 10ms 重连定时器，此处会立刻出现重连告警或第 2 次建连
  await new Promise((r) => setTimeout(r, 35))
  assert.equal(connectCount, 1)
  assert.equal(logs.some(([, msg]) => /准备有限自动重连/.test(msg)), false)

  const autoRes = await runtime.activateResult(undefined, true)
  assert.equal(autoRes.ok, false)
  assert.match(autoRes.message, /当前已无活跃使用者/)
  await runtime.dispose()
})

test('high #2: concurrent joiner during discovery stays recorded and cancels properly if all abort', async () => {
  let aborted = false
  const discoveryGate = createDeferred()
  const discoveryStarted = createDeferred()
  let connectCount = 0

  const runtime = createServerRuntime({
    adapter: { log: () => {}, registerTool: () => () => {} },
    config: { serverName: 'join-disc', releaseOnTurnEnd: true, warmIdleMs: 1000, autoActivate: false },
    label: 'mcp-lazy(join-disc)',
    reconnectAttempts: 2,
    createConnectedClient: async () => {
      connectCount += 1
      return { close: async () => {} }
    },
    discoverDefinitions: (_client, signal) => {
      discoveryStarted.resolve()
      signal.addEventListener('abort', () => {
        aborted = true
        discoveryGate.reject(signal.reason)
      }, { once: true })
      return discoveryGate.promise
    }
  })

  const abortA = new AbortController()
  const abortB = new AbortController()
  const pA = runtime.activateResult({ id: 'a' }, false, abortA.signal)
  await discoveryStarted.promise
  const pB = runtime.activateResult({ id: 'b' }, false, abortB.signal)

  abortA.abort(new Error('a cancelled'))
  await pA
  assert.equal(aborted, false, 'remaining joiner B must keep discovery alive')

  abortB.abort(new Error('b cancelled'))
  await pB
  assert.equal(aborted, true, 'aborting final discovery joiner must abort underlying activation')
  assert.equal(connectCount, 1)
  await runtime.dispose()
})

test('high #3: getAll preserves object references, frozen schemas hit WeakMap cache, and unfrozen parameters avoid stale reads', () => {
  const frozenParams = Object.freeze({ type: 'object', description: 'v1' })
  const frozenDef = Object.freeze({
    name: 'mcp__cached__ping',
    description: 'ping',
    parameters: frozenParams
  })
  const mutableParams = { type: 'object', description: 'initial' }
  const mutableDef = {
    name: 'mcp__mutable__run',
    description: 'run',
    parameters: mutableParams
  }

  let listRefs = [frozenDef, mutableDef]
  const adapter = createUniversalDshAdapter({
    tools: {
      register: () => () => {},
      getAll: () => listRefs,
      get: (name) => listRefs.find((item) => item.name === name)
    },
    on: () => () => {},
    effect: (fn) => fn(),
    logger: { info() {}, warn() {}, error() {} }
  })

  assert.equal(adapter.listToolSchemas()[0], frozenDef)

  const cat1 = buildMcpCatalog({
    schemas: adapter.listToolSchemas(),
    getDefinition: adapter.getTool,
    routerName: ROUTER_TOOL_NAME
  })

  mutableParams.description = 'mutated-in-place'
  const cat2 = buildMcpCatalog({
    schemas: adapter.listToolSchemas(),
    getDefinition: adapter.getTool,
    routerName: ROUTER_TOOL_NAME
  })
  assert.notEqual(cat2.signature, cat1.signature)

  // 同一个不可变定义引用再次建目录签名保持一致
  const cat3 = buildMcpCatalog({
    schemas: [frozenDef],
    getDefinition: () => frozenDef,
    routerName: ROUTER_TOOL_NAME
  })
  const cat4 = buildMcpCatalog({
    schemas: [frozenDef],
    getDefinition: () => frozenDef,
    routerName: ROUTER_TOOL_NAME
  })
  assert.equal(cat3.signature, cat4.signature)
})

test('medium #4: extractHeaderSecrets ignores non-sensitive headers and redactText sanitizes wss/JSON/cookies/X-API-Key', async () => {
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { extractHeaderSecrets } from ${JSON.stringify(indexUrl)};
    import { redactText } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL('../lib/redact.js', import.meta.url))).href)};

    const secrets = extractHeaderSecrets({
      headers: {
        Accept: 'application/json',
        'X-Version': '1',
        'X-Short-Token': '1',
        'X-Literal-Key': 'none',
        Authorization: 'Bearer tok_987654',
        'X-API-Key': 'key_abcdef'
      }
    });
    assert.deepEqual(secrets, ['Bearer tok_987654', 'key_abcdef']);

    const httpMsg = redactText('HTTP 401 from https://example.com failed with key_abcdef', secrets);
    assert.match(httpMsg, /HTTP 401/);
    assert.doesNotMatch(httpMsg, /key_abcdef/);

    const complex = [
      'connect wss://alice:ws_secret@ws.example.com/mcp failed',
      'headers={"Authorization": "Token tok_json_1", "X-API-Key": "sk-json-2"}',
      'Cookie: sid=cookie_1; csrf=cookie_2; pref=light',
      'Set-Cookie: auth=cookie_3; Path=/; HttpOnly',
      'X-API-Key: direct_api_key'
    ].join('\\n');
    const redacted = redactText(complex, secrets);
    assert.doesNotMatch(redacted, /alice|ws_secret|tok_json_1|sk-json-2|cookie_1|cookie_2|cookie_3|direct_api_key/);
    assert.match(redacted, /wss:\\/\\/\\[REDACTED\\]@ws\\.example\\.com\\/mcp/);
    assert.match(redacted, /"Authorization": "\\[REDACTED\\]"/);
    assert.match(redacted, /"X-API-Key": "\\[REDACTED\\]"/);
    assert.match(redacted, /Cookie: \\[REDACTED\\]/);
    assert.match(redacted, /Set-Cookie: \\[REDACTED\\]/);
    assert.match(redacted, /X-API-Key: \\[REDACTED\\]/);
    console.log('redact ok');
  `)
  assert.match(stdout, /redact ok/)
  assert.equal(typeof redactText('x'), 'string')
})

test('medium #5: mixed CJK+Latin queries extract Latin tokens and per-server toolName score is prefix-stripped and capped', () => {
  const extracted = extractQueryTokens('用github建个issue')
  assert.ok(extracted.terms.includes('github'))
  assert.ok(extracted.terms.includes('issue'))

  const megaTools = Array.from({ length: 50 }, (_, i) => ({
    name: `mcp__mega__get_record_${i}`,
    description: 'mega tool'
  }))
  const entries = [
    {
      serverName: 'github',
      routingHints: ['代码托管'],
      getCatalog: () => [{ name: 'mcp__github__create_issue', description: 'create issue' }]
    },
    {
      serverName: 'playwright',
      routingHints: ['浏览器自动化'],
      getCatalog: () => [{ name: 'mcp__playwright__screenshot', description: 'capture screenshot' }]
    },
    {
      serverName: 'mega',
      routingHints: [],
      getCatalog: () => megaTools
    },
    {
      serverName: 'get',
      routingHints: [],
      getCatalog: () => [{ name: 'mcp__get__ping', description: 'ping' }]
    }
  ]

  assert.equal(selectRoute(entries, { query: '用github建个issue' }).entry?.serverName, 'github')
  assert.equal(selectRoute(entries, { query: '打开playwright截图' }).entry?.serverName, 'playwright')
  assert.equal(selectRoute(entries, { query: 'get' }).entry?.serverName, 'get')
  // mcp 前缀被剥离且所有候选只看真实工具名 -> 搜 "mcp" 不应激活仅有 mcp__ 前缀的 mega
  assert.equal(selectRoute(entries, { query: 'mcp' }).entry, undefined)
})

test('medium #6: external tool change inside restrict() is detected on exit and shared deny list cannot be mutated across agents', () => {
  const definitions = new Map([
    ['mcp__alpha__one', { name: 'mcp__alpha__one', description: 'one', parameters: {} }]
  ])
  const listeners = new Map()
  const agentCalls = []
  let injectExternalOnRestrict = true
  const emit = (ev, payload) => {
    for (const fn of [...(listeners.get(ev) ?? [])]) fn(payload)
  }
  const ctx = {
    tools: {
      register: (def) => {
        definitions.set(def.name, def)
        emit('tools/change')
        return () => definitions.delete(def.name)
      },
      getAll: () => [...definitions.values()],
      get: (name) => definitions.get(name)
    },
    logger: { info() {}, warn() {}, error() {} },
    on: (ev, fn) => {
      let set = listeners.get(ev)
      if (!set) listeners.set(ev, set = new Set())
      set.add(fn)
      return () => set.delete(fn)
    },
    effect: (fn) => fn()
  }

  const adapter = createUniversalDshAdapter(ctx)
  const dispose = installUniversalManager(adapter)

  const agent1 = {
    ctx: {
      tools: {
        restrict({ deny }) {
          agentCalls.push({ agent: 1, deny })
          // 宿主若尝试就地篡改传入 deny，不应影响 agent2
          deny.push('tampered')
          if (injectExternalOnRestrict) {
            injectExternalOnRestrict = false
            definitions.set('mcp__ext__added', { name: 'mcp__ext__added', description: 'ext', parameters: {} })
            emit('tools/change')
          }
          return () => {}
        }
      }
    }
  }
  const agent2 = {
    ctx: {
      tools: {
        restrict({ deny }) {
          agentCalls.push({ agent: 2, deny })
          return () => {}
        }
      }
    }
  }

  emit('agent/created', { agent: agent1 })
  emit('agent/created', { agent: agent2 })

  const lastAgent1 = agentCalls.filter((c) => c.agent === 1).at(-1).deny
  assert.ok(lastAgent1.includes('mcp__ext__added'), 'external tool change during suppressToolsChange must reconcile')
  const agent2Deny = agentCalls.find((c) => c.agent === 2).deny
  assert.equal(agent2Deny.includes('tampered'), false)
  dispose()
})

test('medium #7: normalizeInputSchema adds object type for properties-only schemas, strips nested meta keys, and survives cycles', async () => {
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { normalizeInputSchema } from ${JSON.stringify(indexUrl)};

    const normalized = normalizeInputSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: 'root',
      $comment: 'root-comment',
      properties: {
        nested: {
          $schema: 'http://json-schema.org/draft-07/schema#',
          $id: 'nested',
          $comment: 'nested-comment',
          properties: {
            leaf: { type: 'string', $comment: 'leaf-comment' }
          }
        },
        arr: {
          type: 'array',
          items: { $id: 'item-id', type: 'number' }
        }
      },
      anyOf: [{ $schema: 'sub-schema', type: 'object' }]
    });

    assert.equal(normalized.type, undefined);
    assert.equal(normalized.$schema, undefined);
    assert.equal(normalized.$id, undefined);
    assert.equal(normalized.$comment, undefined);
    assert.equal(normalized.properties.nested.type, 'object');
    assert.equal(normalized.properties.nested.$schema, undefined);
    assert.equal(normalized.properties.nested.$id, undefined);
    assert.equal(normalized.properties.nested.$comment, undefined);
    assert.equal(normalized.properties.nested.properties.leaf.$comment, undefined);
    assert.equal(normalized.properties.arr.items.$id, undefined);
    assert.equal(normalized.anyOf[0].$schema, undefined);

    const propsOnly = normalizeInputSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { name: { type: 'string' } }
    });
    assert.equal(propsOnly.type, 'object');
    assert.equal(propsOnly.$schema, undefined);

    const cyclic = { properties: {} };
    cyclic.$schema = 'cyclic';
    cyclic.properties.self = cyclic;
    const normalizedCyclic = normalizeInputSchema(cyclic);
    assert.equal(normalizedCyclic.type, 'object');
    assert.equal(normalizedCyclic.$schema, undefined);
    assert.equal(normalizedCyclic.properties.self, normalizedCyclic);
    console.log('schema ok');
  `)
  assert.match(stdout, /schema ok/)
})

test('medium #8: router gives persistent-server hint when releaseOnTurnEnd is false or autoActivate is true', async () => {
  const registered = new Map()
  const adapter = {
    supported: true,
    identity: {},
    registerTool(def) {
      registered.set(def.name, def)
      return () => registered.delete(def.name)
    }
  }
  const disposeVis = registerRouterVisibility(adapter, {
    getEntries: () => [],
    reveal: async () => '1 个工具已披露'
  })
  const disposePersist = registerRouterServer(adapter, {
    serverName: 'persist-srv',
    routingHints: [],
    autoActivate: false,
    releaseOnTurnEnd: false,
    getCatalog: () => [],
    activate: async () => ({ ok: true, message: 'ok' })
  })
  const disposeAuto = registerRouterServer(adapter, {
    serverName: 'auto-srv',
    routingHints: [],
    autoActivate: true,
    releaseOnTurnEnd: true,
    getCatalog: () => [],
    activate: async () => ({ ok: true, message: 'ok' })
  })

  const router = registered.get(ROUTER_TOOL_NAME)
  const r1 = await router.execute({ query: 'persist-srv', serverName: 'persist-srv' }, { agent: {} })
  assert.match(r1.content[0].text, /该服务器配置为常驻\/跨轮保持可用/)
  assert.doesNotMatch(r1.content[0].text, /将替换当前披露/)

  const r2 = await router.execute({ query: 'auto-srv', serverName: 'auto-srv' }, { agent: {} })
  assert.match(r2.content[0].text, /该服务器配置为常驻\/跨轮保持可用/)
  assert.doesNotMatch(r2.content[0].text, /将替换当前披露/)

  disposeAuto()
  disposePersist()
  disposeVis()
})

test('low #10: reconcileRegistrations removes dead handle when rollback re-registration fails', () => {
  const current = new Map([
    ['t1', { fingerprint: 'f1', definition: { name: 't1' }, dispose: () => {} }]
  ])
  const next = new Map([
    ['t1', { fingerprint: 'f2', definition: { name: 't1-new' } }]
  ])
  assert.throws(() => reconcileRegistrations(current, next, () => {
    throw new Error('register always fails')
  }), AggregateError)
  assert.equal(current.has('t1'), false)
})

test('low #11: phase1-regressions.test.mjs does not register global node:module loader in-process', async () => {
  const source = await readFile(new URL('./phase1-regressions.test.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /import\s*\{[^}]*register[^}]*\}\s*from\s*'node:module'/)
})
