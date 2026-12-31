// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { reconcileRegistrations } from '../lib/lazy-core.js'
import { parseMcpPublicName } from '../lib/mcp-catalog.js'
import { extractQueryTokens, selectRoute, selectServerTools } from '../lib/router-scoring.js'
import { closeWithTimeout, createServerRuntime } from '../lib/server-runtime.js'
import {
  ROUTER_TOOL_DESCRIPTION,
  ROUTER_TOOL_NAME,
  clearPersistentServerSelection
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
  const logs = []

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
    logger: {
      info: (msg) => logs.push(['info', msg]),
      warn: (msg) => logs.push(['warn', msg]),
      error: (msg) => logs.push(['error', msg])
    },
    on(event, fn) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, set = new Set())
      set.add(fn)
      return () => set.delete(fn)
    },
    effect: (fn) => fn()
  }

  function createAgent(id) {
    const activeRestrictions = new Set()
    const agent = {
      id,
      ctx: {
        tools: {
          restrict({ deny }) {
            const items = new Set(deny)
            activeRestrictions.add(items)
            return () => {
              activeRestrictions.delete(items)
            }
          }
        }
      },
      visibleNames() {
        return [...definitions.keys()]
          .filter((name) => {
            for (const denySet of activeRestrictions) {
              if (denySet.has(name)) return false
            }
            return true
          })
          .sort()
      }
    }
    agents.push(agent)
    return agent
  }

  async function dispatchPostExecute(exec, result) {
    return runWaterfall('tools/post-execute', exec, result, () => ({ kind: 'accept' }))
  }

  return { ctx, definitions, listeners, logs, emit, createAgent, dispatchPostExecute }
}

test('v0.7.4-M01: closeWithTimeout bounds hung close and hardClose bounds hung pendingActivation', async () => {
  let timedOut = false
  const startClose = Date.now()
  await closeWithTimeout(
    { close: () => new Promise(() => {}) },
    {
      timeoutMs: 40,
      onTimeout: () => { timedOut = true }
    }
  )
  const closeElapsed = Date.now() - startClose
  assert.equal(timedOut, true)
  assert.ok(closeElapsed < 1000, `closeWithTimeout should bound wait, got ${closeElapsed}ms`)

  const logs = []
  let activationStarted
  const activationStartedPromise = new Promise((resolve) => { activationStarted = resolve })
  const runtime = createServerRuntime({
    adapter: {
      log: (level, message) => logs.push([level, message]),
      registerTool: () => () => {}
    },
    config: { serverName: 'hung-act', autoActivate: false, releaseOnTurnEnd: true, warmIdleMs: 0 },
    label: 'mcp-lazy(hung-act)',
    reconnectAttempts: 0,
    closeTimeoutMs: 40,
    createConnectedClient: async () => {
      activationStarted()
      // 模拟忽略 signal 的僵死建连/关闭清理，永不 settle
      return new Promise(() => {})
    },
    discoverDefinitions: async () => new Map()
  })

  const pendingActivate = runtime.activate(undefined, false)
  await activationStartedPromise
  const startDispose = Date.now()
  await runtime.dispose()
  const disposeElapsed = Date.now() - startDispose

  assert.ok(disposeElapsed < 1000, `hardClose should not block indefinitely on pendingActivation, got ${disposeElapsed}ms`)
  assert.ok(
    logs.some(([level, msg]) => level === 'warn' && /pending activation wait timed out/.test(msg)),
    `expected timeout warn log, got ${JSON.stringify(logs)}`
  )
  void pendingActivate

  // 端到端验证 lib/index.js createConnectedClient 建连失败且 client.close() 挂死时受 closeTimeoutMs 约束
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { Client } from '@modelcontextprotocol/client';
    import { apply } from ${JSON.stringify(indexUrl)};

    const origConnect = Client.prototype.connect;
    const origClose = Client.prototype.close;
    const keepalive = setInterval(() => {}, 10);
    Client.prototype.connect = async () => { throw new Error('simulated connect failure'); };
    Client.prototype.close = () => new Promise(() => {});

    const logs = [];
    const tools = new Map();
    let cleanup;
    const hostCtx = {
      tools: {
        register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
        getAll: () => [...tools.values()],
        get: (name) => tools.get(name)
      },
      agents: { list: () => [] },
      logger: {
        info: (m) => logs.push(['info', m]),
        warn: (m) => logs.push(['warn', m]),
        error: (m) => logs.push(['error', m])
      },
      on() { return () => {}; },
      effect(fn) { cleanup = fn(); }
    };

    try {
      await apply(hostCtx, {
        transport: 'stdio',
        serverName: 'hungclose',
        command: process.execPath,
        args: [],
        closeTimeoutMs: 40
      });
      const activateTool = tools.get('mcp__hungclose__activate');
      const start = Date.now();
      const res = await activateTool.execute({}, {});
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 1000, 'connect cleanup close hung: ' + elapsed + 'ms');
      assert.match(res.content[0].text, /simulated connect failure/);
      assert.ok(logs.some(([level, msg]) => level === 'warn' && /connect cleanup close timed out/.test(msg)));
      await cleanup?.();
      console.log('m01-index-connect-cleanup ok');
    } finally {
      clearInterval(keepalive);
      Client.prototype.connect = origConnect;
      Client.prototype.close = origClose;
    }
  `)
  assert.match(stdout, /m01-index-connect-cleanup ok/)
})

test('v0.7.4-M02-M16-M15: idleTurnsBeforeHide 0/1/2 count only true idle turns and hint mentions direct tool calls', async () => {
  // idleTurnsBeforeHide = 0：活跃轮结束立即隐藏
  const h0 = createHost()
  h0.ctx.tools.register({ name: 'mcp__alpha__run', description: 'alpha', parameters: { type: 'object' } })
  const d0 = installUniversalManager(createUniversalDshAdapter(h0.ctx), {
    disclosurePolicy: 'turn',
    idleTurnsBeforeHide: 0
  })
  const a0 = h0.createAgent('a0')
  h0.emit('agent/created', { agent: a0 })
  await h0.definitions.get(ROUTER_TOOL_NAME).execute({ query: 'alpha', serverName: 'alpha' }, { agent: a0 })
  assert.ok(a0.visibleNames().includes('mcp__alpha__run'))
  h0.emit('agent/turn-stopping', { agent: a0 })
  assert.deepEqual(a0.visibleNames(), [ROUTER_TOOL_NAME])
  d0()

  // idleTurnsBeforeHide = 1：活跃轮保留，1 个真正空闲轮后隐藏；期间直接调用重置计数
  const h1 = createHost()
  h1.ctx.tools.register({ name: 'mcp__alpha__run', description: 'alpha', parameters: { type: 'object' } })
  const d1 = installUniversalManager(createUniversalDshAdapter(h1.ctx), {
    disclosurePolicy: 'turn',
    idleTurnsBeforeHide: 1
  })
  const a1 = h1.createAgent('a1')
  h1.emit('agent/created', { agent: a1 })
  const routeRes = await h1.definitions.get(ROUTER_TOOL_NAME).execute({ query: 'alpha', serverName: 'alpha' }, { agent: a1 })
  assert.match(routeRes.content[0].text, /未再路由或调用该服务器工具/)

  // 活跃轮结束：不计入空闲轮，继续可见
  h1.emit('agent/turn-stopping', { agent: a1 })
  assert.ok(a1.visibleNames().includes('mcp__alpha__run'))

  // 下一轮直接调用工具：仍为活跃轮，轮末继续可见
  await h1.dispatchPostExecute(
    { name: 'mcp__alpha__run', agent: a1 },
    { content: [{ type: 'text', text: 'ok' }], isError: false }
  )
  h1.emit('agent/turn-stopping', { agent: a1 })
  assert.ok(a1.visibleNames().includes('mcp__alpha__run'))

  // 第 1 个真正空闲轮结束：隐藏
  h1.emit('agent/turn-stopping', { agent: a1 })
  assert.deepEqual(a1.visibleNames(), [ROUTER_TOOL_NAME])
  d1()
})

test('v0.7.4-M03: unpublishTools retains failed disposal handles for retry without duplicate registration crash', async () => {
  const registered = new Map()
  const logs = []
  let failFirstDispose = true
  let disposeAttempts = 0

  const runtime = createServerRuntime({
    adapter: {
      log: (level, message) => logs.push([level, message]),
      registerTool(def) {
        if (registered.has(def.name)) throw new Error(`duplicate tool: ${def.name}`)
        registered.set(def.name, def)
        return () => {
          disposeAttempts += 1
          if (failFirstDispose) {
            failFirstDispose = false
            throw new Error('transient dispose failure')
          }
          registered.delete(def.name)
        }
      }
    },
    config: { serverName: 'srv', autoActivate: false, releaseOnTurnEnd: true, warmIdleMs: 60000 },
    label: 'mcp-lazy(srv)',
    reconnectAttempts: 0,
    createConnectedClient: async () => ({ close: async () => {} }),
    discoverDefinitions: async () => new Map([
      ['mcp__srv__ping', { fingerprint: 'fp-1', definition: { name: 'mcp__srv__ping', description: 'ping', parameters: { type: 'object' } } }]
    ])
  })

  const agent = { id: 'u1' }
  const first = await runtime.activateResult(agent)
  assert.equal(first.ok, true)
  assert.equal(registered.has('mcp__srv__ping'), true)

  // 轮末保温卸载：首次 dispose 抛错，句柄应被保留而不是清空
  runtime.onTurnStopping({ agent })
  assert.equal(disposeAttempts, 1)
  assert.equal(registered.has('mcp__srv__ping'), true)
  assert.ok(logs.some(([level, msg]) => level === 'warn' && /retained for retry/.test(msg)))

  // 保温期内热重激活：reconcileRegistrations 应识别已保留句柄，不得触发 duplicate tool 报错
  const second = await runtime.activateResult(agent)
  assert.equal(second.ok, true)
  assert.equal(registered.has('mcp__srv__ping'), true)

  // 后续彻底停用：重试 dispose 成功并清理干净
  await runtime.deactivate()
  assert.equal(disposeAttempts, 2)
  assert.equal(registered.has('mcp__srv__ping'), false)
  await runtime.dispose()
})

test('v0.7.4-M04: reveal, getRevealedToolNames, turn-stopping and disposal resolve wrapped agents via agent.ctx', async () => {
  const host = createHost()
  host.ctx.tools.register({ name: 'mcp__alpha__one', description: 'one', parameters: { type: 'object' } })
  host.ctx.tools.register({ name: 'mcp__alpha__two', description: 'two', parameters: { type: 'object' } })
  const dispose = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    disclosurePolicy: 'turn',
    toolDisclosureLimit: 1
  })

  const originalAgent = host.createAgent('orig')
  host.emit('agent/created', { agent: originalAgent })
  assert.deepEqual(originalAgent.visibleNames(), [ROUTER_TOOL_NAME])

  // 模拟 DSH 工具执行传入不同包装对象，但共享同一个 agent.ctx
  const wrappedAgent = { id: 'wrapped-proxy', ctx: originalAgent.ctx }
  const router = host.definitions.get(ROUTER_TOOL_NAME)
  const res = await router.execute({ query: 'one', serverName: 'alpha' }, { agent: wrappedAgent })
  assert.match(res.content[0].text, /1\/2 个工具已披露/)
  assert.match(res.content[0].text, /其余未披露工具/)
  // 原 Agent 的全量拒绝掩码必须被正确替换为局部披露，而不是分裂锁死
  assert.deepEqual(originalAgent.visibleNames(), ['mcp__alpha__one', ROUTER_TOOL_NAME])

  // 使用包装对象触发轮末同样能正确回收
  host.emit('agent/turn-stopping', { agent: wrappedAgent })
  assert.deepEqual(originalAgent.visibleNames(), [ROUTER_TOOL_NAME])

  // 使用包装对象触发销毁也能正确解除全部限制
  host.emit('agent/disposed', { agent: wrappedAgent })
  assert.deepEqual(originalAgent.visibleNames(), ['mcp__alpha__one', 'mcp__alpha__two', ROUTER_TOOL_NAME])
  dispose()
})

test('v0.7.4-M05: multi-owner managers merge all options, dynamically sync tools/post-execute, and revert on unload', async () => {
  const host = createHost()
  for (let i = 1; i <= 5; i += 1) {
    host.ctx.tools.register({ name: `mcp__alpha__t${i}`, description: `tool ${i}`, parameters: { type: 'object' } })
  }
  host.ctx.tools.register({ name: 'mcp__skip__ping', description: 'skip', parameters: { type: 'object' } })

  // 先装默认 manager（模拟 cordis.patch.yml 自动注入）
  const disposeDefault = installUniversalManager(createUniversalDshAdapter(host.ctx), {})
  assert.equal(host.listeners.get('tools/post-execute')?.size ?? 0, 0)
  assert.equal(host.definitions.get(ROUTER_TOOL_NAME).description, ROUTER_TOOL_DESCRIPTION)

  const agent = host.createAgent('m05')
  host.emit('agent/created', { agent })

  // 再装自定义 manager：所有 7 项配置应全部生效，并动态补挂 tools/post-execute
  const disposeCustom = installUniversalManager(createUniversalDshAdapter(host.ctx), {
    excludeServers: ['skip'],
    toolDisclosureLimit: 2,
    disclosurePolicy: 'session-append',
    idleTurnsBeforeHide: 2,
    includeCatalogInRouterDescription: true,
    minifyPassiveJsonResult: true,
    maxPassiveResultChars: 120
  })

  assert.equal(host.listeners.get('tools/post-execute')?.size, 1)
  assert.match(host.definitions.get(ROUTER_TOOL_NAME).description, /当前可用服务器：alpha/)
  assert.ok(agent.visibleNames().includes('mcp__skip__ping'))

  // Top-2 限制与 session-append 策略生效
  const router = host.definitions.get(ROUTER_TOOL_NAME)
  const routeRes = await router.execute({ query: 'tool', serverName: 'alpha' }, { agent })
  assert.match(routeRes.content[0].text, /2\/5 个工具已披露/)
  assert.match(routeRes.content[0].text, /增量累加模式/)
  host.emit('agent/turn-stopping', { agent })
  assert.equal(agent.visibleNames().filter((n) => n.startsWith('mcp__alpha__')).length, 2)

  // 动态补挂的 tools/post-execute 生效（压缩并截断）
  const prettyJson = JSON.stringify({ items: Array.from({ length: 20 }, (_, idx) => ({ idx, text: 'hello world' })) }, null, 2)
  const postRes = await host.dispatchPostExecute(
    { name: 'mcp__alpha__t1', agent },
    { content: [{ type: 'text', text: prettyJson }], isError: false }
  )
  assert.equal(postRes.kind, 'accept')
  assert.ok(postRes.content[0].text.length <= 120)

  // 卸载自定义 manager：恢复默认配置、还原路由描述并卸载 tools/post-execute
  disposeCustom()
  assert.equal(host.listeners.get('tools/post-execute')?.size ?? 0, 0)
  assert.equal(host.definitions.get(ROUTER_TOOL_NAME).description, ROUTER_TOOL_DESCRIPTION)
  assert.ok(!agent.visibleNames().includes('mcp__skip__ping'))

  // 反向顺序：先装自定义 manager（成为 resourceOwner），再装默认 manager，默认不得覆盖自定义；卸载 resourceOwner 后监听转移并回退默认
  const host2 = createHost()
  host2.ctx.tools.register({ name: 'mcp__beta__run', description: 'beta', parameters: { type: 'object' } })
  const disposeCustomFirst = installUniversalManager(createUniversalDshAdapter(host2.ctx), {
    minifyPassiveJsonResult: true,
    toolDisclosureLimit: 1
  })
  const disposeDefaultSecond = installUniversalManager(createUniversalDshAdapter(host2.ctx), {})
  assert.equal(host2.listeners.get('tools/post-execute')?.size, 1)

  disposeCustomFirst()
  assert.equal(host2.listeners.get('tools/post-execute')?.size ?? 0, 0)
  disposeDefaultSecond()
  disposeDefault()
})

test('v0.7.4-M06: clearPersistentServerSelection also clears selectedServer and re-hides tools', async () => {
  const host = createHost()
  host.ctx.tools.register({ name: 'mcp__alpha__a1', description: 'a1', parameters: { type: 'object' } })
  const adapter = createUniversalDshAdapter(host.ctx)
  const dispose = installUniversalManager(adapter, { disclosurePolicy: 'turn', idleTurnsBeforeHide: 0 })
  const agent = host.createAgent('m06')
  host.emit('agent/created', { agent })

  await host.definitions.get(ROUTER_TOOL_NAME).execute({ query: 'a1', serverName: 'alpha' }, { agent })
  assert.ok(agent.visibleNames().includes('mcp__alpha__a1'))

  clearPersistentServerSelection(adapter, 'alpha')
  assert.deepEqual(agent.visibleNames(), [ROUTER_TOOL_NAME])
  dispose()
})

test('v0.7.4-M07: reconcileRegistrations preserves live replacement handle when rollback disposal fails', () => {
  const live = new Set(['mcp__srv__a', 'mcp__srv__b'])
  let failReplacementDispose = true
  const existingADisposeCalls = []
  const replacementADisposeCalls = []

  const current = new Map([
    ['mcp__srv__a', {
      fingerprint: 'v1',
      definition: { name: 'mcp__srv__a', version: 1 },
      dispose: () => { existingADisposeCalls.push(1); live.delete('mcp__srv__a') }
    }],
    ['mcp__srv__b', {
      fingerprint: 'v1',
      definition: { name: 'mcp__srv__b', version: 1 },
      dispose: () => { live.delete('mcp__srv__b') }
    }]
  ])

  const next = new Map([
    ['mcp__srv__a', { fingerprint: 'v2', definition: { name: 'mcp__srv__a', version: 2 } }],
    ['mcp__srv__b', { fingerprint: 'v2', definition: { name: 'mcp__srv__b', version: 2 } }]
  ])

  let reRegisteredOldA = false
  assert.throws(() => {
    reconcileRegistrations(current, next, (def) => {
      if (def.name === 'mcp__srv__a' && def.version === 1) {
        reRegisteredOldA = true
        throw new Error('duplicate tool: mcp__srv__a')
      }
      if (def.name === 'mcp__srv__b' && def.version === 2) {
        throw new Error('register b v2 failed')
      }
      live.add(def.name)
      return () => {
        replacementADisposeCalls.push(1)
        if (failReplacementDispose) {
          failReplacementDispose = false
          throw new Error('replacement dispose failed')
        }
        live.delete(def.name)
      }
    })
  }, AggregateError)

  // 不应强行重注册旧定义，且 current 仍保留存活的 replacement 句柄供后续回收
  assert.equal(reRegisteredOldA, false)
  assert.equal(current.get('mcp__srv__a')?.fingerprint, 'v2')
  assert.equal(live.has('mcp__srv__a'), true)

  // 后续可正常释放该保留句柄
  current.get('mcp__srv__a').dispose()
  assert.equal(live.has('mcp__srv__a'), false)
  assert.equal(replacementADisposeCalls.length, 2)
})

test('v0.7.4-M11: serverName rejects consecutive __ and selectRoute extracts non-greedy prefixes with lexical fallback', async () => {
  // 1. validateServerConfig 拒绝连续 __
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { apply } from ${JSON.stringify(indexUrl)};

    const hostCtx = {
      tools: { register() { return () => {}; }, getAll: () => [], get: () => undefined },
      agents: { list: () => [] },
      logger: { info() {}, warn() {}, error() {} },
      on() { return () => {}; },
      effect(fn) { return fn(); }
    };

    for (const bad of ['my__srv', '__lead', 'trail__', 'a__b__c']) {
      await assert.rejects(() => apply(hostCtx, {
        transport: 'stdio',
        serverName: bad,
        command: process.execPath,
        args: []
      }), /invalid serverName/);
    }
    console.log('m11-validate ok');
  `)
  assert.match(stdout, /m11-validate ok/)

  // parseMcpPublicName 对非法名称返回 undefined
  assert.equal(parseMcpPublicName('mcp____tool'), undefined)
  assert.deepEqual(parseMcpPublicName('mcp__foo__bar__baz'), { serverName: 'foo', toolName: 'bar__baz' })

  // 2. selectRoute 非贪婪匹配 mcp__foo__bar__baz -> foo，以及未知前缀回退词法评分
  const foo = { serverName: 'foo', routingHints: [], getCatalog: () => [{ name: 'mcp__foo__bar__baz', description: 'nested double underscore tool' }] }
  const github = { serverName: 'github', routingHints: ['issue'], getCatalog: () => [{ name: 'mcp__github__list_issues', description: 'list repository issues' }] }

  const nested = selectRoute([foo, github], { query: '调用 mcp__foo__bar__baz' })
  assert.equal(nested.entry?.serverName, 'foo')

  const fallback = selectRoute([foo, github], { query: 'mcp__ghost__list_issues' })
  assert.equal(fallback.entry?.serverName, 'github')
})

test('v0.7.4-M12: extractQueryTokens splits _/- sub-tokens and selectServerTools strips mcp__<server>__ prefix', () => {
  const { terms } = extractQueryTokens('create-pull-request a_b')
  assert.ok(terms.includes('create-pull-request'))
  assert.ok(terms.includes('create'))
  assert.ok(terms.includes('pull'))
  assert.ok(terms.includes('request'))
  assert.ok(!terms.includes('a'))
  assert.ok(!terms.includes('b'))

  const github = {
    serverName: 'github',
    getCatalog: () => [
      { name: 'mcp__github__aaa_first', description: 'alpha tool' },
      { name: 'mcp__github__bbb_second', description: 'beta tool' },
      { name: 'mcp__github__create_pull_request', description: 'open a PR' },
      { name: 'mcp__github__list_issues', description: 'list repository issues' }
    ]
  }

  const byFullName = selectServerTools(github, { query: 'mcp__github__list_issues', defaultLimit: 2 })
  assert.equal(byFullName.selected[0].name, 'mcp__github__list_issues')

  const byKebab = selectServerTools(github, { query: 'create-pull-request', defaultLimit: 2 })
  assert.equal(byKebab.selected[0].name, 'mcp__github__create_pull_request')
})

test('v0.7.4-M15: README explicit server YAML example uses distinct plugin ids', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /id:\s*mcp-lazy-filesystem/)
  assert.match(readme, /id:\s*mcp-lazy-remote-api/)
  assert.doesNotMatch(readme, /-\s*id:\s*mcp-lazy\r?\n/)
})
