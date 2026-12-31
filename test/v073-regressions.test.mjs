// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createDshAdapter, createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { reconcileRegistrations } from '../lib/lazy-core.js'
import { redactText } from '../lib/redact.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import {
  ROUTER_TOOL_NAME,
  registerRouterCompatibleTool,
  registerRouterServer
} from '../lib/tool-router.js'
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

function createHost() {
  const definitions = new Map()
  const listeners = new Map()
  const agents = []

  const emit = (event, payload) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload)
  }

  const runWaterfall = async (event, exec, result, fallback) => {
    const fns = [...(listeners.get(event) ?? [])]
    let index = 0
    const next = async () => {
      if (index >= fns.length) return fallback()
      const fn = fns[index]
      index += 1
      return fn(exec, result, next)
    }
    return next()
  }

  const ctx = {
    tools: {
      register(def) {
        if (definitions.has(def.name)) throw new Error(`duplicate tool: ${def.name}`)
        definitions.set(def.name, def)
        emit('tools/change')
        return () => {
          if (definitions.get(def.name) === def) {
            definitions.delete(def.name)
            emit('tools/change')
          }
        }
      },
      getAll: () => [...definitions.values()],
      get: (name) => definitions.get(name)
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

  async function dispatchPostExecute(exec, result, baseDecision = { kind: 'accept' }) {
    return runWaterfall('tools/post-execute', exec, result, async () => baseDecision)
  }

  return { ctx, definitions, listeners, emit, createAgent, dispatchPostExecute }
}

test('v0.7.3-close-timeout: hung client.close() times out gracefully and logs warn without blocking teardown', async () => {
  const logs = []
  let closeCalls = 0
  const runtime = createServerRuntime({
    adapter: {
      log(level, msg) { logs.push([level, msg]) },
      registerTool: () => () => {}
    },
    config: { serverName: 'hung-close', releaseOnTurnEnd: true, warmIdleMs: 0, autoActivate: false },
    label: 'mcp-lazy(hung-close)',
    reconnectAttempts: 0,
    closeTimeoutMs: 40,
    createConnectedClient: async () => ({
      close: () => {
        closeCalls += 1
        return new Promise(() => {})
      }
    }),
    discoverDefinitions: async () => new Map()
  })

  const res = await runtime.activateResult({ id: 'agent' })
  assert.equal(res.ok, true)

  const startedAt = Date.now()
  const message = await runtime.deactivate()
  const elapsed = Date.now() - startedAt
  assert.equal(closeCalls, 1)
  assert.match(message, /已停用 MCP 服务器 "hung-close"/)
  assert.ok(elapsed >= 25 && elapsed < 1500, `expected bounded timeout, got ${elapsed}ms`)
  assert.ok(logs.some(([level, msg]) => level === 'warn' && String(msg).includes('close timed out after 40ms')))

  // dispose() 同样不卡死
  await runtime.dispose()
})

test('v0.7.3-H1-Opt2: nested fake END header does not hide private key, stays linear, and new query params preserve =', () => {
  const nested = 'note -----END custom -----BEGIN RSA PRIVATE KEY-----\nSECRET_KEY_BODY_LINE'
  const out = redactText(nested)
  assert.doesNotMatch(out, /SECRET_KEY_BODY_LINE|RSA PRIVATE KEY/)
  assert.match(out, /note -----END custom \[REDACTED\]/)

  // 证书结束标记仍保持原样，不误伤普通 PEM 证书
  const cert = '-----BEGIN CERTIFICATE-----\nCERT_DATA\n-----END CERTIFICATE-----'
  assert.equal(redactText(cert), cert)

  // 对抗性大量未匹配 END + 单尾 ----- 保持严格线性复杂度
  const adversarial = `${'-----END '.repeat(20000)}-----`
  const t0 = Date.now()
  assert.equal(redactText(adversarial), adversarial)
  assert.ok(Date.now() - t0 < 2000)

  // SECRET_QUERY_PARAMS 复合键名在 URL query 中保留 `=` 格式
  const url = 'https://example.com/cb?secret_key=sk1&access_key=ak2&access-token=at3&refresh-token=rt4&client-secret=cs5&page=2'
  assert.equal(
    redactText(url),
    'https://example.com/cb?secret_key=[REDACTED]&access_key=[REDACTED]&access-token=[REDACTED]&refresh-token=[REDACTED]&client-secret=[REDACTED]&page=2'
  )
})

test('v0.7.3-M1: tools/post-execute only optimizes admitted passive servers and skips explicit managed & collision servers', async () => {
  const host = createHost()
  const adapter = createDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    minifyPassiveJsonResult: true,
    maxPassiveResultChars: 120
  })

  // 被动服务器
  host.ctx.tools.register({ name: 'mcp__passive__fetch', description: 'passive', parameters: { type: 'object' } })

  // 显式受管服务器
  const disposeExplicit = registerRouterServer(adapter, {
    serverName: 'explicit',
    routingHints: ['explicit'],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => [{ name: 'mcp__explicit__fetch', description: 'explicit' }],
    activate: async () => ({ ok: true, message: 'ok' })
  })
  const disposeExplicitTool = registerRouterCompatibleTool(adapter, {
    name: 'mcp__explicit__fetch',
    description: 'explicit',
    parameters: { type: 'object' }
  })

  // collision 服务器（宿主已存在同前缀但未通过 provenance 登记的工具）
  const disposeCollision = registerRouterServer(adapter, {
    serverName: 'clash',
    routingHints: ['clash'],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => [{ name: 'mcp__clash__fetch', description: 'clash' }],
    activate: async () => ({ ok: true, message: 'ok' })
  })
  host.ctx.tools.register({ name: 'mcp__clash__fetch', description: 'external clash', parameters: { type: 'object' } })

  const prettyJson = JSON.stringify({ data: Array.from({ length: 12 }, (_, i) => ({ id: i, text: 'hello' })) }, null, 2)

  // 被动服务器被压缩截断
  const passiveOut = await host.dispatchPostExecute(
    { name: 'mcp__passive__fetch' },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.equal(passiveOut.kind, 'accept')
  assert.ok(passiveOut.content[0].text.length <= 120)
  assert.match(passiveOut.content[0].text, /^\{"data":/)

  // 显式受管服务器与控制工具不被改写
  const explicitOut = await host.dispatchPostExecute(
    { name: 'mcp__explicit__fetch' },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.deepEqual(explicitOut, { kind: 'accept' })

  const controlOut = await host.dispatchPostExecute(
    { name: 'mcp__explicit__activate' },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.deepEqual(controlOut, { kind: 'accept' })

  // 未接管 collision 服务器不被改写
  const collisionOut = await host.dispatchPostExecute(
    { name: 'mcp__clash__fetch' },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.deepEqual(collisionOut, { kind: 'accept' })

  disposeCollision()
  disposeExplicitTool()
  disposeExplicit()
  disposeManager()
})

test('v0.7.3-M2: reconcileRegistrations isolates removal failures, preserves new handles, and retries retained stale handles', () => {
  const events = []
  let failRm1 = true
  const current = new Map([
    ['rm1', {
      fingerprint: 'rm1-v1',
      definition: { name: 'rm1' },
      dispose() {
        events.push('dispose:rm1')
        if (failRm1) {
          failRm1 = false
          throw new Error('rm1 busy')
        }
      }
    }],
    ['rm2', {
      fingerprint: 'rm2-v1',
      definition: { name: 'rm2' },
      dispose() { events.push('dispose:rm2') }
    }],
    ['upd', {
      fingerprint: 'upd-v1',
      definition: { name: 'upd', description: 'old' },
      dispose() { events.push('dispose:upd-old') }
    }]
  ])
  const next = new Map([
    ['added', { fingerprint: 'add-v1', definition: { name: 'added' } }],
    ['upd', { fingerprint: 'upd-v2', definition: { name: 'upd', description: 'new' } }]
  ])
  const removalErrors = []
  const newDisposed = []

  const first = reconcileRegistrations(current, next, (def) => {
    events.push(`register:${def.name}`)
    return () => newDisposed.push(def.name)
  }, {
    onRemovalError: (name, error) => removalErrors.push([name, error.message])
  })

  // rm2 必须被继续清理，rm1 错误经回调上报并保留句柄，added 与 upd 新句柄绝不丢失
  assert.ok(events.includes('dispose:rm1'))
  assert.ok(events.includes('dispose:rm2'))
  assert.deepEqual(removalErrors, [['rm1', 'rm1 busy']])
  assert.deepEqual([...first.keys()].sort(), ['added', 'rm1', 'upd'])

  // 再次 reconcile 时自动重试 rm1 并彻底回收
  const second = reconcileRegistrations(first, next, () => () => {})
  assert.deepEqual([...second.keys()].sort(), ['added', 'upd'])
  second.get('added').dispose()
  second.get('upd').dispose()
  assert.deepEqual(newDisposed.sort(), ['added', 'upd'])
})

test('v0.7.3-M3-Opt2: createExecutor catch truncates huge errors and maxResultChars description matches 7:2 budget rule', async () => {
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { Client } from '@modelcontextprotocol/client';
    import { Config, apply } from ${JSON.stringify(indexUrl)};

    const cfg = Config({ transport: 'stdio', serverName: 'demo', command: process.execPath, maxResultChars: 120 });
    assert.equal(cfg.maxResultChars, 120);

    // 运行时验证 createExecutor 捕获 client.request() 异常时按 maxResultChars 脱敏并截断
    const origConnect = Client.prototype.connect;
    const origRequest = Client.prototype.request;
    const origClose = Client.prototype.close;
    Client.prototype.connect = async () => {};
    Client.prototype.close = async () => {};
    Client.prototype.request = async (req) => {
      if (req.method === 'tools/list') {
        return { tools: [{ name: 'fail', description: 'fail tool', inputSchema: { type: 'object', properties: {} } }] };
      }
      throw new Error('secret_tok_abc123 ' + 'E'.repeat(5000));
    };
    const tools = new Map();
    let cleanup;
    const hostCtx = {
      tools: {
        register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
        getAll: () => [...tools.values()],
        get: (name) => tools.get(name)
      },
      agents: { list: () => [] },
      logger: { info() {}, warn() {}, error() {} },
      on() { return () => {}; },
      effect(fn) { cleanup = fn(); }
    };
    try {
      await apply(hostCtx, {
        transport: 'stdio',
        serverName: 'm3rt',
        command: process.execPath,
        args: [],
        env: { API_TOKEN: 'secret_tok_abc123' },
        maxResultChars: 120
      });
      await tools.get('mcp__m3rt__activate').execute({}, { agent: { id: 'a' } });
      await assert.rejects(
        () => tools.get('mcp__m3rt__fail').execute({}, { agent: { id: 'a' } }),
        (err) => err.message.length <= 120 && /已省略/.test(err.message) && !err.message.includes('secret_tok_abc123')
      );
      await cleanup?.();
      console.log('m3 ok');
    } finally {
      Client.prototype.connect = origConnect;
      Client.prototype.request = origRequest;
      Client.prototype.close = origClose;
    }
  `)
  assert.match(stdout, /m3 ok/)
})

test('v0.7.3-M4: empty catalog does not record empty Set and blank toolNames falls back to Top-K', async () => {
  // 1. 全空白 toolNames 回退常规 Top-K 路由，绝不产生 "未找到指定工具：。"
  const host = createHost()
  for (let i = 1; i <= 6; i += 1) {
    host.ctx.tools.register({
      name: `mcp__mega__t${i}`,
      description: i === 5 ? 'special target' : `tool ${i}`,
      parameters: { type: 'object' }
    })
  }
  const dispose = installUniversalManager(createUniversalDshAdapter(host.ctx), { toolDisclosureLimit: 2 })
  const agent = host.createAgent('m4-blank')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  const resp = await router.execute({ query: 'special target', serverName: 'mega', toolNames: ['', '   '] }, { agent })
  assert.doesNotMatch(resp.content[0].text, /未找到指定工具/)
  assert.match(resp.content[0].text, /2\/6 个工具已披露/)
  assert.ok(agent.visibleNames().includes('mcp__mega__t5'))
  dispose()

  // 2. 空目录服务器通过路由传入 toolNames 时不写入空 Set，后续新注册工具不会被误隐
  const h2 = createHost()
  const a2 = createDshAdapter(h2.ctx)
  const disposeM2 = installUniversalManager(createUniversalDshAdapter(h2.ctx), { toolDisclosureLimit: 2 })
  const disposeSrv = registerRouterServer(a2, {
    serverName: 'dyn',
    routingHints: ['dyn'],
    autoActivate: false,
    releaseOnTurnEnd: false,
    getCatalog: () => [{ name: 'mcp__dyn__late', description: 'late tool' }],
    activate: async () => ({ ok: true, message: 'dyn ready' })
  })
  // 仅注册控制工具，使 dyn 处于 catalog.servers 中但有效负载工具集 validSet.size === 0
  const disposeDynCtrl = h2.ctx.tools.register({
    name: 'mcp__dyn__activate',
    description: 'activate dyn',
    parameters: { type: 'object' }
  })
  const agent2 = h2.createAgent('m4-empty')
  h2.emit('agent/created', { agent: agent2 })
  const router2 = h2.definitions.get(ROUTER_TOOL_NAME)

  await router2.execute({ query: 'late', serverName: 'dyn', toolNames: ['late'] }, { agent: agent2 })
  const disposeLate = registerRouterCompatibleTool(a2, {
    name: 'mcp__dyn__late',
    description: 'late tool',
    parameters: { type: 'object' }
  })
  assert.ok(agent2.visibleNames().includes('mcp__dyn__late'))
  disposeLate()
  disposeDynCtrl()
  disposeSrv()
  disposeM2()
})

test('v0.7.3-Opt1: idleTurnsBeforeHide resets idle count when server tool is invoked directly (agent or agent.ctx)', async () => {
  const host = createHost()
  host.ctx.tools.register({ name: 'mcp__alpha__run', description: 'alpha', parameters: { type: 'object' } })
  const dispose = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    disclosurePolicy: 'turn',
    idleTurnsBeforeHide: 2
  })
  const agent = host.createAgent('opt1')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  await router.execute({ query: 'alpha', serverName: 'alpha' }, { agent })
  // Turn 1（活跃轮）结束：idle 保持 0
  host.emit('agent/turn-stopping', { agent })
  assert.ok(agent.visibleNames().includes('mcp__alpha__run'))

  // Turn 2（第 1 个空闲轮）结束：idle 0 -> 1 (<2)
  host.emit('agent/turn-stopping', { agent })
  assert.ok(agent.visibleNames().includes('mcp__alpha__run'))

  // Turn 3 直接调用工具（传 agent）-> 重置为活跃轮，轮末 idle 保持 0
  await host.dispatchPostExecute(
    { name: 'mcp__alpha__run', agent },
    { content: [{ type: 'text', text: 'ok' }], isError: false }
  )
  host.emit('agent/turn-stopping', { agent })
  assert.ok(agent.visibleNames().includes('mcp__alpha__run'))

  // Turn 4 直接调用工具（传 agent.ctx）-> 再次重置为活跃轮，轮末 idle 保持 0
  await host.dispatchPostExecute(
    { name: 'mcp__alpha__run', agent: agent.ctx },
    { content: [{ type: 'text', text: 'ok' }], isError: false }
  )
  host.emit('agent/turn-stopping', { agent })
  assert.ok(agent.visibleNames().includes('mcp__alpha__run'))

  // Turn 5（第 1 个空闲轮）结束：idle 0 -> 1 (<2)，继续保持可见
  host.emit('agent/turn-stopping', { agent })
  assert.ok(agent.visibleNames().includes('mcp__alpha__run'))

  // Turn 6（第 2 个连续空闲轮）无调用无路由结束：idle 1 -> 2 (>=2)，重新隐藏
  host.emit('agent/turn-stopping', { agent })
  assert.deepEqual(agent.visibleNames(), [ROUTER_TOOL_NAME])
  dispose()
})
