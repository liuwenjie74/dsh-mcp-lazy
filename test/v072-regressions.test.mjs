// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createDshAdapter, createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { redactText } from '../lib/redact.js'
import { minifyJsonIfApplicable, optimizeResultText, truncateResultText } from '../lib/result-optimizer.js'
import {
  ROUTER_TOOL_DESCRIPTION,
  ROUTER_TOOL_NAME,
  registerRouterCompatibleTool,
  registerRouterServer,
  registerRouterVisibility,
  updateRouterDescription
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

function createHost({ cloneOnRegister = false, onRegister, onUnregister, onPostExecuteError } = {}) {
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
        const stored = cloneOnRegister ? { ...def } : def
        definitions.set(def.name, stored)
        onRegister?.(def.name, ctx)
        emit('tools/change')
        return () => {
          onUnregister?.(def.name)
          if (definitions.get(def.name) === stored) {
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

  function createAgent(id, { failNextRestrict = false } = {}) {
    const restrictions = new Set()
    let shouldFail = failNextRestrict
    const agent = {
      id,
      setFailNextRestrict(value) { shouldFail = value },
      ctx: {
        tools: {
          restrict({ deny }) {
            if (shouldFail) {
              shouldFail = false
              throw new Error('restrict boom')
            }
            const set = new Set(deny)
            restrictions.add(set)
            return () => restrictions.delete(set)
          }
        }
      },
      deniedNames() {
        return new Set([...restrictions].flatMap((s) => [...s]))
      },
      visibleNames() {
        const denied = agent.deniedNames()
        return [...definitions.keys()].filter((name) => !denied.has(name)).sort()
      }
    }
    agents.push(agent)
    return agent
  }

  async function dispatchPostExecute(exec, result, baseDecision = { kind: 'accept' }) {
    if (onPostExecuteError) throw onPostExecuteError
    return runWaterfall('tools/post-execute', exec, result, async () => baseDecision)
  }

  return { ctx, definitions, listeners, emit, createAgent, dispatchPostExecute }
}

function assertNoLoneSurrogates(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = text.charCodeAt(i + 1)
      assert.ok(next >= 0xDC00 && next <= 0xDFFF, `lone high surrogate at ${i}`)
      i += 1
    } else {
      assert.ok(!(code >= 0xDC00 && code <= 0xDFFF), `lone low surrogate at ${i}`)
    }
  }
}

test('v0.7.2-H1: incremental completion, all=true, autoActivate, and excludeServers never misreport remaining tools', async () => {
  const host = createHost()
  for (let i = 1; i <= 4; i += 1) {
    host.ctx.tools.register({ name: `mcp__pack__t${i}`, description: `tool ${i}`, parameters: { type: 'object' } })
  }
  const disposeManager = installUniversalManager(createUniversalDshAdapter(host.ctx), { toolDisclosureLimit: 2 })
  const agent = host.createAgent('h1')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  await router.execute({ query: 'pack', serverName: 'pack', toolNames: ['t1', 't2'] }, { agent })
  const completed = await router.execute({ query: 'pack', serverName: 'pack', toolNames: ['t3', 't4'] }, { agent })
  assert.match(completed.content[0].text, /4 个工具已披露/)
  assert.doesNotMatch(completed.content[0].text, /其余未披露工具/)

  // 全量披露后再次传 toolNames，绝不能反向把已可见工具报成未披露
  const repeat = await router.execute({ query: 'pack', serverName: 'pack', toolNames: ['t1'] }, { agent })
  assert.doesNotMatch(repeat.content[0].text, /其余未披露工具/)

  // autoActivate / excludeServers 托管服务器
  const managedHost = createHost()
  const adapter = createDshAdapter(managedHost.ctx)
  const disposeManager2 = installUniversalManager(createUniversalDshAdapter(managedHost.ctx), {
    excludeServers: ['exempt'],
    toolDisclosureLimit: 1
  })
  const makeManaged = (serverName, autoActivate) => {
    const tools = [1, 2, 3].map((i) => ({
      name: `mcp__${serverName}__m${i}`,
      description: `${serverName} tool ${i}`,
      parameters: { type: 'object' }
    }))
    const disposeServer = registerRouterServer(adapter, {
      serverName,
      routingHints: [serverName],
      autoActivate,
      releaseOnTurnEnd: true,
      getCatalog: () => tools.map(({ name, description }) => ({ name, description })),
      activate: async () => ({ ok: true, message: `${serverName} ready` })
    })
    const disposers = tools.map((t) => registerRouterCompatibleTool(adapter, t))
    return () => {
      for (const d of disposers) d()
      disposeServer()
    }
  }
  const disposeAuto = makeManaged('auto', true)
  const disposeExempt = makeManaged('exempt', false)
  const agent2 = managedHost.createAgent('h1-managed')
  managedHost.emit('agent/created', { agent: agent2 })
  const router2 = managedHost.definitions.get(ROUTER_TOOL_NAME)

  const autoResp = await router2.execute({ query: 'auto', serverName: 'auto' }, { agent: agent2 })
  assert.doesNotMatch(autoResp.content[0].text, /其余未披露工具/)
  const exemptResp = await router2.execute({ query: 'exempt', serverName: 'exempt' }, { agent: agent2 })
  assert.doesNotMatch(exemptResp.content[0].text, /其余未披露工具/)

  disposeExempt()
  disposeAuto()
  disposeManager2()
  disposeManager()
})

test('v0.7.2-H2: session-append recovers restriction after failOpen, appends monotonically on re-route, and emits accurate nextHint', async () => {
  const host = createHost()
  for (let i = 1; i <= 6; i += 1) {
    host.ctx.tools.register({
      name: `mcp__docs__d${i}`,
      description: i <= 2 ? 'alpha query' : i <= 4 ? 'beta query' : 'gamma query',
      parameters: { type: 'object' }
    })
  }
  host.ctx.tools.register({ name: 'mcp__hidden__secret', description: 'hidden', parameters: { type: 'object' } })
  const disposeAppend = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    disclosurePolicy: 'session-append',
    toolDisclosureLimit: 2
  })
  const agent = host.createAgent('h2')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  // 首次路由 alpha -> 披露 2 个，且 nextHint 准确说明增量累加模式
  const r1 = await router.execute({ query: 'alpha', serverName: 'docs' }, { agent })
  assert.match(r1.content[0].text, /增量累加模式/)
  assert.doesNotMatch(r1.content[0].text, /替换当前披露/)
  assert.deepEqual(agent.visibleNames().filter((n) => n.startsWith('mcp__docs__')), ['mcp__docs__d1', 'mcp__docs__d2'])

  // 再次路由同服 beta（未传 toolNames）-> 必须只增不减，保留 d1/d2 并追加 d3/d4
  const r2 = await router.execute({ query: 'beta', serverName: 'docs' }, { agent })
  assert.match(r2.content[0].text, /4\/6 个工具已披露/)
  assert.deepEqual(
    agent.visibleNames().filter((n) => n.startsWith('mcp__docs__')),
    ['mcp__docs__d1', 'mcp__docs__d2', 'mcp__docs__d3', 'mcp__docs__d4']
  )

  // 触发 failOpen 后，本轮内暂解除屏蔽；轮末应恢复屏蔽（保留已披露的 docs，重新隐藏 hidden）
  agent.setFailNextRestrict(true)
  await assert.rejects(() => router.execute({ query: 'gamma', serverName: 'docs' }, { agent }), /restrict boom/)
  assert.ok(agent.visibleNames().includes('mcp__hidden__secret'))
  host.emit('agent/turn-stopping', { agent })
  assert.ok(!agent.visibleNames().includes('mcp__hidden__secret'))
  assert.deepEqual(
    agent.visibleNames().filter((n) => n.startsWith('mcp__docs__')),
    ['mcp__docs__d1', 'mcp__docs__d2', 'mcp__docs__d3', 'mcp__docs__d4']
  )
  disposeAppend()

  // idleTurnsBeforeHide > 0 的 nextHint 准确文案
  const hIdle = createHost()
  hIdle.ctx.tools.register({ name: 'mcp__alpha__a', description: 'alpha', parameters: { type: 'object' } })
  const dIdle = installUniversalManager(createUniversalDshAdapter(hIdle.ctx), { idleTurnsBeforeHide: 3 })
  const aIdle = hIdle.createAgent('h2-idle')
  hIdle.emit('agent/created', { agent: aIdle })
  const rIdle = await hIdle.definitions.get(ROUTER_TOOL_NAME).execute({ query: 'alpha', serverName: 'alpha' }, { agent: aIdle })
  assert.match(rIdle.content[0].text, /连续闲置 3 轮/)
  dIdle()
})

test('v0.7.2-H3: failOpen and turn-stopping clear orphan selectedToolsByServer and idleTurnsByServer entries', async () => {
  const host = createHost()
  for (let i = 1; i <= 4; i += 1) {
    host.ctx.tools.register({ name: `mcp__alpha__a${i}`, description: `alpha ${i}`, parameters: { type: 'object' } })
  }
  host.ctx.tools.register({ name: 'mcp__beta__b1', description: 'beta 1', parameters: { type: 'object' } })
  const dispose = installUniversalManager(createUniversalDshAdapter(host.ctx), { toolDisclosureLimit: 2 })
  const agent = host.createAgent('h3')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  // 先选 alpha 的 a1
  await router.execute({ query: 'alpha', serverName: 'alpha', toolNames: ['a1'] }, { agent })
  assert.deepEqual(agent.visibleNames().filter((n) => n.startsWith('mcp__alpha__')), ['mcp__alpha__a1'])

  // 触发 failOpen 并在轮末恢复
  agent.setFailNextRestrict(true)
  await assert.rejects(() => router.execute({ query: 'beta', serverName: 'beta' }, { agent }), /restrict boom/)
  host.emit('agent/turn-stopping', { agent })
  assert.deepEqual(agent.visibleNames(), [ROUTER_TOOL_NAME])

  // 下一轮通过 toolNames 追加 a2 时，不应复活失败轮的陈旧 a1
  await router.execute({ query: 'alpha', serverName: 'alpha', toolNames: ['a2'] }, { agent })
  assert.deepEqual(agent.visibleNames().filter((n) => n.startsWith('mcp__alpha__')), ['mcp__alpha__a2'])
  dispose()
})

test('v0.7.2-H4: syncRouterDescription preserves concurrent tools/change, disposeVisibility republishes default description, and failed old disposer is retained', async () => {
  // 1. 并发外源 tools/change 不被 syncRouterDescription 吞掉
  let injectedExternal = false
  let host
  host = createHost({
    cloneOnRegister: true,
    onRegister(name, ctx) {
      if (name === ROUTER_TOOL_NAME && !injectedExternal && ctx.tools.get(ROUTER_TOOL_NAME)?.description !== ROUTER_TOOL_DESCRIPTION) {
        injectedExternal = true
        ctx.tools.register({ name: 'mcp__late__run', description: 'late external tool', parameters: { type: 'object' } })
      }
    }
  })
  host.ctx.tools.register({ name: 'mcp__alpha__a', description: 'alpha', parameters: { type: 'object' } })
  const disposeManager = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    includeCatalogInRouterDescription: true
  })
  const agent = host.createAgent('h4-sync')
  host.emit('agent/created', { agent })
  assert.equal(injectedExternal, true)
  // mcp__late__run 必须已被后续 reconcile 纳管并隐藏
  assert.ok(!agent.visibleNames().includes('mcp__late__run'))
  assert.match(host.definitions.get(ROUTER_TOOL_NAME).description, /late/)
  disposeManager()

  // 2. 其他 owner 持有 sharedPublication 时，disposeVisibility 应重发布以恢复默认描述（克隆 ToolDefinition 宿主）
  const h2 = createHost({ cloneOnRegister: true })
  const a2 = createDshAdapter(h2.ctx)
  const disposeServer = registerRouterServer(a2, {
    serverName: 'owner',
    routingHints: ['owner'],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => [],
    activate: async () => ({ ok: true, message: 'ok' })
  })
  const disposeVis = registerRouterVisibility(a2, {
    getEntries: () => [],
    onRouterStateChange() {}
  })
  assert.equal(updateRouterDescription(a2, 'custom router description'), true)
  assert.equal(h2.definitions.get(ROUTER_TOOL_NAME).description, 'custom router description')
  disposeVis()
  assert.equal(h2.definitions.get(ROUTER_TOOL_NAME).description, ROUTER_TOOL_DESCRIPTION)
  disposeServer()

  // 3. updateRouterDescription 旧 disposer 抛错应纳入 orphanDisposers 重试回收
  let failOldDispose = true
  let oldDisposeCalls = 0
  const defs = new Map()
  const orphanCtx = {
    tools: {
      register(def) {
        if (defs.has(def.name)) throw new Error(`duplicate tool: ${def.name}`)
        defs.set(def.name, { ...def })
        let removed = false
        return () => {
          if (failOldDispose) {
            oldDisposeCalls += 1
            failOldDispose = false
            throw new Error('transient dispose error')
          }
          if (!removed) {
            removed = true
            defs.delete(def.name)
          }
        }
      },
      getAll: () => [...defs.values()],
      get: (name) => defs.get(name)
    },
    logger: { info() {}, warn() {}, error() {} },
    on: () => () => {},
    effect: (fn) => fn()
  }
  const orphanAdapter = createDshAdapter(orphanCtx)
  const disposeOrphanServer = registerRouterServer(orphanAdapter, {
    serverName: 'orphan',
    routingHints: [],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => [],
    activate: async () => ({ ok: true, message: 'ok' })
  })
  assert.throws(() => updateRouterDescription(orphanAdapter, 'next desc'), /transient dispose error/)
  assert.equal(oldDisposeCalls, 1)
  // 下次卸载应自动重试回收 orphanDisposers 且最终清空注册表
  assert.doesNotThrow(() => disposeOrphanServer())
  assert.equal(defs.size, 0)
})

test('v0.7.2-M1: redactPemPrivateKeys resists nested fake BEGIN headers and new query/composite keys are redacted', () => {
  const nested = 'note -----BEGIN custom -----BEGIN RSA PRIVATE KEY-----\nSECRET_BODY_LINE'
  const out = redactText(nested)
  assert.doesNotMatch(out, /SECRET_BODY_LINE|RSA PRIVATE KEY/)
  assert.match(out, /note -----BEGIN custom \[REDACTED\]/)

  // 对抗性大量未匹配 BEGIN + 单尾 ----- 仍保持线性完成
  const adversarial = `${'-----BEGIN '.repeat(20000)}-----`
  const t0 = Date.now()
  assert.equal(redactText(adversarial), adversarial)
  assert.ok(Date.now() - t0 < 2000)

  const query = 'https://example.com/hook?auth_token=at123&csrf_token=ct456&page=1'
  assert.equal(redactText(query), 'https://example.com/hook?auth_token=[REDACTED]&csrf_token=[REDACTED]&page=1')

  const composite = [
    '{"access-token":"a1","refresh-token":"r1","client-secret":"c1","secret_key":"s1","access_key":"ak1","x-token":"xt1"}',
    'access-token=a2 refresh-token=r2 client-secret=c2 secret_key=s2 access_key=ak2 x-token=xt2'
  ].join('\n')
  const redactedComposite = redactText(composite)
  assert.doesNotMatch(redactedComposite, /"a1"|"r1"|"c1"|"s1"|"ak1"|"xt1"|=a2|=r2|=c2|=s2|=ak2|=xt2/)
})

test('v0.7.2-M2: result-optimizer enforces strict budget, UTF-16 surrogate safety, error truncation, and compactSchema empty description removal', async () => {
  const huge = '😀'.repeat(200)
  for (const limit of [1, 2, 5, 10, 20, 25, 40, 61, 80, 100]) {
    const res = truncateResultText(huge, limit)
    assert.ok(res.length <= limit, `limit=${limit} actual=${res.length}`)
    assertNoLoneSurrogates(res)
  }

  const pretty = JSON.stringify({ items: Array.from({ length: 12 }, (_, i) => ({ id: i, v: 'x' })) }, null, 2)
  assert.equal(minifyJsonIfApplicable(pretty), JSON.stringify(JSON.parse(pretty)))
  assert.equal(optimizeResultText(pretty, { minifyJsonResult: true, maxResultChars: 0 }), JSON.stringify(JSON.parse(pretty)))

  // 确认 lib/index.js 仍重导出 optimizeResultText，且 empty description 被删除
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { Client } from '@modelcontextprotocol/client';
    import { apply, normalizeInputSchema, optimizeResultText } from ${JSON.stringify(indexUrl)};
    assert.equal(typeof optimizeResultText, 'function');
    const compact = normalizeInputSchema({
      type: 'object',
      description: '   \\n\\t  ',
      properties: { a: { type: 'string', description: '   ' } }
    }, { compact: true });
    assert.equal('description' in compact, false);
    assert.equal('description' in compact.properties.a, false);

    // 真实运行时验证：compactSchema 折叠顶层描述，isError: true 超长报错按 maxResultChars 截断
    const origConnect = Client.prototype.connect;
    const origRequest = Client.prototype.request;
    const origClose = Client.prototype.close;
    let callMode = 'content-error';
    Client.prototype.connect = async () => {};
    Client.prototype.close = async () => {};
    Client.prototype.request = async (req) => {
      if (req.method === 'tools/list') {
        return {
          tools: [{
            name: 'boom',
            description: '  line1 \\n\\t  line2  ',
            inputSchema: { type: 'object', properties: {} }
          }]
        };
      }
      if (callMode === 'content-error') {
        return { isError: true, content: [{ type: 'text', text: 'E'.repeat(1000) }] };
      }
      return { isError: true, toolResult: 'R'.repeat(1000) };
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
        serverName: 'm2v072',
        command: process.execPath,
        args: [],
        compactSchema: true,
        maxResultChars: 80
      });
      const abortCtrl = new AbortController();
      await tools.get('mcp__m2v072__activate').execute({}, { agent: { id: 'a' }, signal: abortCtrl.signal });
      const boomTool = tools.get('mcp__m2v072__boom');
      assert.equal(boomTool.description, 'line1 line2');
      await assert.rejects(() => boomTool.execute({}, {}), (err) => err.message.length <= 80 && /已省略/.test(err.message));
      callMode = 'raw-error';
      await assert.rejects(() => boomTool.execute({}, {}), (err) => err.message.length <= 80 && /已省略/.test(err.message));
      await cleanup?.();
      console.log('m2 ok');
    } finally {
      Client.prototype.connect = origConnect;
      Client.prototype.request = origRequest;
      Client.prototype.close = origClose;
    }
  `)
  assert.match(stdout, /m2 ok/)
})

test('v0.7.2-M3: managed server Top-K excludes control tools from denominator and appends disclosure count summary', async () => {
  const host = createHost()
  const adapter = createDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(createUniversalDshAdapter(host.ctx), { toolDisclosureLimit: 2 })
  const payloadTools = [1, 2, 3, 4].map((i) => ({
    name: `mcp__srv__p${i}`,
    description: `payload ${i}`,
    parameters: { type: 'object' }
  }))
  const controlTools = ['activate', 'deactivate'].map((name) => ({
    name: `mcp__srv__${name}`,
    description: `control ${name}`,
    parameters: { type: 'object' }
  }))
  const disposeServer = registerRouterServer(adapter, {
    serverName: 'srv',
    routingHints: ['srv'],
    autoActivate: false,
    releaseOnTurnEnd: true,
    getCatalog: () => payloadTools.map(({ name, description }) => ({ name, description })),
    activate: async () => ({ ok: true, message: '已激活 srv（4 个工具）' })
  })
  const controlDisposers = controlTools.map((t) => host.ctx.tools.register(t))
  const payloadDisposers = payloadTools.map((t) => registerRouterCompatibleTool(adapter, t))

  const agent = host.createAgent('m3')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  const resp = await router.execute({ query: 'srv', serverName: 'srv' }, { agent })
  assert.match(resp.content[0].text, /2\/4 个工具已披露/)
  // 控制工具绝不能因部分披露被隐藏
  assert.ok(agent.visibleNames().includes('mcp__srv__activate'))
  assert.ok(agent.visibleNames().includes('mcp__srv__deactivate'))
  assert.equal(agent.visibleNames().filter((n) => /^mcp__srv__p\d+$/.test(n)).length, 2)

  for (const d of payloadDisposers) d()
  for (const d of controlDisposers) d()
  disposeServer()
  disposeManager()
})

test('v0.7.2-M4: tools/post-execute optimizes admitted passive MCP text blocks only and fails open safely', async () => {
  const host = createHost()
  host.ctx.tools.register({ name: 'mcp__passive__fetch', description: 'fetch json', parameters: { type: 'object' } })
  host.ctx.tools.register({ name: 'native_tool', description: 'native', parameters: { type: 'object' } })
  const dispose = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    minifyPassiveJsonResult: true,
    maxPassiveResultChars: 140
  })

  const prettyJson = JSON.stringify({ data: Array.from({ length: 12 }, (_, i) => ({ id: i, text: 'hello' })) }, null, 2)
  const imageBlock = { type: 'image', mimeType: 'image/png', data: 'abc' }
  const structured = { keep: true }
  const out = await host.dispatchPostExecute(
    { name: 'mcp__passive__fetch' },
    { content: [{ type: 'text', text: prettyJson }, imageBlock], structuredContent: structured, isError: false }
  )
  assert.equal(out.kind, 'accept')
  assert.equal(out.content[0].text.length <= 140, true)
  assert.match(out.content[0].text, /^\{"data":/)
  assert.deepEqual(out.content[1], imageBlock)

  // isError、非 MCP 工具、路由工具、以及已带 value 的 decision 均不改写
  const errDecision = await host.dispatchPostExecute(
    { name: 'mcp__passive__fetch' },
    { content: [{ type: 'text', text: prettyJson }], isError: true }
  )
  assert.deepEqual(errDecision, { kind: 'accept' })

  const nativeDecision = await host.dispatchPostExecute(
    { name: 'native_tool' },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.deepEqual(nativeDecision, { kind: 'accept' })

  const routerDecision = await host.dispatchPostExecute(
    { name: ROUTER_TOOL_NAME },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.deepEqual(routerDecision, { kind: 'accept' })

  const valueDecision = await host.dispatchPostExecute(
    { name: 'mcp__passive__fetch' },
    { content: [{ type: 'text', text: prettyJson }], isError: false },
    { kind: 'accept', value: { raw: true } }
  )
  assert.deepEqual(valueDecision, { kind: 'accept', value: { raw: true } })

  // value: undefined 同样跳过，不触发 DSH 禁止同时携带 value 与 content 的错误
  const undefValueDecision = await host.dispatchPostExecute(
    { name: 'mcp__passive__fetch' },
    { content: [{ type: 'text', text: prettyJson }], isError: false },
    { kind: 'accept', value: undefined }
  )
  assert.equal(Object.hasOwn(undefValueDecision, 'content'), false)

  // 卸载后移除 tools/post-execute 监听器
  assert.equal(host.listeners.get('tools/post-execute')?.size ?? 0, 1)
  dispose()
  assert.equal(host.listeners.get('tools/post-execute')?.size ?? 0, 0)
})
