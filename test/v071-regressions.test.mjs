// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import { redactError, redactText } from '../lib/redact.js'
import { selectServerTools } from '../lib/router-scoring.js'
import { createServerRuntime } from '../lib/server-runtime.js'
import { ROUTER_TOOL_DESCRIPTION, ROUTER_TOOL_NAME } from '../lib/tool-router.js'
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

  return { ctx, definitions, emit, createAgent }
}

function createDeferred() {
  let resolve
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}

test('v0.7.1-license: pure MITNC-1.0 without removed upstream files and SPDX on every lib/*.js', async () => {
  await assert.rejects(() => access(new URL('../LICENSE-UPSTREAM-MIT', import.meta.url)))
  await assert.rejects(() => access(new URL('../NOTICE', import.meta.url)))

  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  assert.deepEqual(pkg.files, ['lib', 'locale', 'LICENSE', 'cordis.patch.yml'])

  const libFiles = (await readdir(new URL('../lib/', import.meta.url))).filter((name) => name.endsWith('.js'))
  for (const name of libFiles) {
    const src = await readFile(new URL(`../lib/${name}`, import.meta.url), 'utf8')
    assert.ok(src.startsWith('// SPDX-License-Identifier: LicenseRef-MITNC-1.0'), `missing SPDX in lib/${name}`)
  }
})

test('v0.7.1-topk: selectServerTools and universal manager support Top-K, incremental toolNames, topK, all, and limit=0', async () => {
  const entry = {
    serverName: 'mega',
    getCatalog: () => Array.from({ length: 12 }, (_, idx) => {
      const id = String(idx + 1).padStart(2, '0')
      return {
        name: `mcp__mega__tool_${id}`,
        description: idx === 10 ? 'export pdf invoice report' : `generic tool ${id}`
      }
    })
  }

  const top3 = selectServerTools(entry, { query: 'pdf invoice', topK: 3 })
  assert.equal(top3.mode, 'top-k')
  assert.equal(top3.selected.length, 3)
  assert.equal(top3.selected[0].name, 'mcp__mega__tool_11')
  assert.equal(top3.remaining.length, 9)

  const fallback = selectServerTools(entry, { query: '', defaultLimit: 4 })
  assert.deepEqual(fallback.selected.map((t) => t.name), [
    'mcp__mega__tool_01',
    'mcp__mega__tool_02',
    'mcp__mega__tool_03',
    'mcp__mega__tool_04'
  ])

  assert.equal(selectServerTools(entry, { query: 'x', all: true }).mode, 'all')
  assert.equal(selectServerTools(entry, { query: 'x', defaultLimit: 0 }).selected.length, 12)

  // 集成：默认 toolDisclosureLimit=8，支持 toolNames 增量追加、未知名称不清空、topK/all 覆盖
  const host = createHost()
  for (const tool of entry.getCatalog()) {
    host.ctx.tools.register({ ...tool, parameters: { type: 'object' } })
  }
  const adapter = createUniversalDshAdapter(host.ctx)
  const disposeManager = installUniversalManager(adapter, { toolDisclosureLimit: 4 })
  const agent = host.createAgent('topk-agent')
  host.emit('agent/created', { agent })
  const router = host.definitions.get(ROUTER_TOOL_NAME)

  const firstResp = await router.execute({ query: 'pdf invoice', serverName: 'mega' }, { agent })
  assert.match(firstResp.content[0].text, /4\/12 个工具已披露/)
  assert.match(firstResp.content[0].text, /其余未披露工具（可通过 toolNames 增量加载）/)
  assert.ok(agent.visibleNames().includes('mcp__mega__tool_11'))
  assert.equal(agent.visibleNames().filter((n) => n.startsWith('mcp__mega__')).length, 4)

  // 显式 toolNames 增量追加（支持短名 + 完整名）
  const appendResp = await router.execute(
    { query: 'mega', serverName: 'mega', toolNames: ['tool_09', 'mcp__mega__tool_10'] },
    { agent }
  )
  assert.match(appendResp.content[0].text, /tool_09|mcp__mega__/)
  const afterAppend = agent.visibleNames().filter((n) => n.startsWith('mcp__mega__'))
  assert.ok(afterAppend.includes('mcp__mega__tool_11'))
  assert.ok(afterAppend.includes('mcp__mega__tool_09'))
  assert.ok(afterAppend.includes('mcp__mega__tool_10'))
  assert.equal(afterAppend.length, 6)

  // 全未知 toolNames 不清空已披露工具
  const unknownResp = await router.execute(
    { query: 'mega', serverName: 'mega', toolNames: ['does_not_exist'] },
    { agent }
  )
  assert.match(unknownResp.content[0].text, /未找到指定工具：does_not_exist/)
  assert.equal(agent.visibleNames().filter((n) => n.startsWith('mcp__mega__')).length, 6)

  // topK 覆盖与 all: true 整服披露
  await router.execute({ query: 'mega', serverName: 'mega', topK: 2 }, { agent })
  assert.equal(agent.visibleNames().filter((n) => n.startsWith('mcp__mega__')).length, 2)
  await router.execute({ query: 'mega', serverName: 'mega', all: true }, { agent })
  assert.equal(agent.visibleNames().filter((n) => n.startsWith('mcp__mega__')).length, 12)

  // 轮末隐藏
  host.emit('agent/turn-stopping', { agent })
  assert.deepEqual(agent.visibleNames(), [ROUTER_TOOL_NAME])
  disposeManager()
})

test('v0.7.1-kvcache: session-append accumulates across turns and idleTurnsBeforeHide delays hiding with reset', async () => {
  // session-append
  const h1 = createHost()
  h1.ctx.tools.register({ name: 'mcp__alpha__a', description: 'alpha tool', parameters: { type: 'object' } })
  h1.ctx.tools.register({ name: 'mcp__beta__b', description: 'beta tool', parameters: { type: 'object' } })
  h1.ctx.tools.register({ name: 'mcp__gamma__g', description: 'gamma tool', parameters: { type: 'object' } })
  const d1 = installUniversalManager(createUniversalDshAdapter(h1.ctx), { disclosurePolicy: 'session-append' })
  const a1 = h1.createAgent('append')
  h1.emit('agent/created', { agent: a1 })
  const r1 = h1.definitions.get(ROUTER_TOOL_NAME)

  await r1.execute({ query: 'alpha', serverName: 'alpha' }, { agent: a1 })
  await r1.execute({ query: 'beta', serverName: 'beta' }, { agent: a1 })
  assert.deepEqual(a1.visibleNames(), ['mcp__alpha__a', 'mcp__beta__b', ROUTER_TOOL_NAME].sort())

  h1.emit('agent/turn-stopping', { agent: a1 })
  assert.deepEqual(a1.visibleNames(), ['mcp__alpha__a', 'mcp__beta__b', ROUTER_TOOL_NAME].sort())
  assert.ok(!a1.visibleNames().includes('mcp__gamma__g'))

  // 会话销毁后应真正解除对未披露服务器 gamma 的限制
  h1.emit('agent/disposed', { agent: a1 })
  assert.deepEqual(a1.visibleNames(), ['mcp__alpha__a', 'mcp__beta__b', 'mcp__gamma__g', ROUTER_TOOL_NAME].sort())
  d1()

  // idleTurnsBeforeHide = 2
  const h2 = createHost()
  h2.ctx.tools.register({ name: 'mcp__alpha__a', description: 'alpha tool', parameters: { type: 'object' } })
  const d2 = installUniversalManager(createUniversalDshAdapter(h2.ctx), {
    disclosurePolicy: 'turn',
    idleTurnsBeforeHide: 2
  })
  const a2 = h2.createAgent('idle')
  h2.emit('agent/created', { agent: a2 })
  const r2 = h2.definitions.get(ROUTER_TOOL_NAME)

  await r2.execute({ query: 'alpha', serverName: 'alpha' }, { agent: a2 })
  // Turn 1（活跃轮）结束：不计入空闲轮次，idle 保持 0，继续保持可见
  h2.emit('agent/turn-stopping', { agent: a2 })
  assert.ok(a2.visibleNames().includes('mcp__alpha__a'))

  // Turn 2（第 1 个空闲轮）无路由结束：idle 0 -> 1 (<2)，继续保持可见
  h2.emit('agent/turn-stopping', { agent: a2 })
  assert.ok(a2.visibleNames().includes('mcp__alpha__a'))

  // Turn 3 再次路由：重置为活跃轮，结束后 idle 保持 0，继续保持可见
  await r2.execute({ query: 'alpha', serverName: 'alpha' }, { agent: a2 })
  h2.emit('agent/turn-stopping', { agent: a2 })
  assert.ok(a2.visibleNames().includes('mcp__alpha__a'))

  // Turn 4（第 1 个空闲轮）结束：idle 0 -> 1 (<2)，仍可见
  h2.emit('agent/turn-stopping', { agent: a2 })
  assert.ok(a2.visibleNames().includes('mcp__alpha__a'))

  // Turn 5（第 2 个连续空闲轮）结束：idle 1 -> 2 (>=2)，重新隐藏
  h2.emit('agent/turn-stopping', { agent: a2 })
  assert.deepEqual(a2.visibleNames(), [ROUTER_TOOL_NAME])
  d2()
})

test('v0.7.1-router-desc: includeCatalogInRouterDescription is opt-in and lists up to 20 server names', () => {
  const hDefault = createHost()
  hDefault.ctx.tools.register({ name: 'mcp__alpha__a', description: 'a', parameters: { type: 'object' } })
  const dDefault = installUniversalManager(createUniversalDshAdapter(hDefault.ctx))
  assert.equal(hDefault.definitions.get(ROUTER_TOOL_NAME).description, ROUTER_TOOL_DESCRIPTION)
  dDefault()

  const hOptIn = createHost()
  for (let i = 1; i <= 22; i += 1) {
    const name = `srv_${String(i).padStart(2, '0')}`
    hOptIn.ctx.tools.register({ name: `mcp__${name}__run`, description: name, parameters: { type: 'object' } })
  }
  const dOptIn = installUniversalManager(createUniversalDshAdapter(hOptIn.ctx), {
    includeCatalogInRouterDescription: true
  })
  const desc = hOptIn.definitions.get(ROUTER_TOOL_NAME).description
  assert.ok(desc.startsWith(ROUTER_TOOL_DESCRIPTION))
  assert.match(desc, /当前可用服务器：srv_01, srv_02/)
  assert.match(desc, /等共 22 个/)
  assert.doesNotMatch(desc, /srv_21/)

  // 卸载 manager 后描述还原
  dOptIn()
})

test('v0.7.1-schema-result: compactSchema, minifyJsonResult, and maxResultChars work cleanly', async () => {
  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { normalizeInputSchema, optimizeResultText } from ${JSON.stringify(indexUrl)};

    const rawSchema = {
      type: 'object',
      description: '  Multi   line\\n\\tdescription  ',
      properties: {
        user_name: {
          type: 'string',
          title: 'User Name',
          description: 'Login   name\\nfor user',
          examples: ['alice', 'bob']
        },
        role: {
          type: 'string',
          title: 'Access Role Label',
          description: 'Keep distinct title'
        }
      }
    };
    const untouched = normalizeInputSchema(rawSchema);
    assert.equal(untouched.properties.user_name.title, 'User Name');
    assert.deepEqual(untouched.properties.user_name.examples, ['alice', 'bob']);

    const compact = normalizeInputSchema(rawSchema, { compact: true });
    assert.equal(compact.description, 'Multi line description');
    assert.equal('title' in compact.properties.user_name, false);
    assert.equal('examples' in compact.properties.user_name, false);
    assert.equal(compact.properties.user_name.description, 'Login name for user');
    assert.equal(compact.properties.role.title, 'Access Role Label');

    const prettyJson = JSON.stringify({ items: Array.from({ length: 10 }, (_, i) => ({ id: i, value: 'abcdef' })) }, null, 2);
    assert.ok(prettyJson.length >= 128);
    const minified = optimizeResultText(prettyJson, { minifyJsonResult: true, maxResultChars: 0 });
    assert.equal(minified, JSON.stringify(JSON.parse(prettyJson)));
    assert.ok(minified.length < prettyJson.length);

    // minifyJsonResult: false、短文本、非法 JSON、原始字面量保持不变
    assert.equal(optimizeResultText(prettyJson, { minifyJsonResult: false, maxResultChars: 0 }), prettyJson);
    const shortPretty = JSON.stringify({ a: 1 }, null, 2);
    assert.equal(optimizeResultText(shortPretty), shortPretty);
    const badJson = '{' + ' '.repeat(140) + 'not-json}';
    assert.equal(optimizeResultText(badJson), badJson);

    // maxResultChars 将省略标记计入总预算（严格 <= 100）并按 7:2 保留头尾
    const longText = 'H'.repeat(100) + 'M'.repeat(200) + 'T'.repeat(100);
    const truncated = optimizeResultText(longText, { minifyJsonResult: false, maxResultChars: 100 });
    assert.ok(truncated.length <= 100);
    assert.ok(truncated.startsWith('H'.repeat(59)));
    assert.ok(truncated.endsWith('T'.repeat(18)));
    assert.match(truncated, /已省略 323 个字符/);
    console.log('schema-result ok');
  `)
  assert.match(stdout, /schema-result ok/)
})

test('v0.7.1-rescan-redact: orphan PEM END blocks, certificates, null cause, and new sensitive fields', () => {
  const multiOrphan = [
    'leaked_key_body_1',
    '-----END RSA PRIVATE KEY-----',
    'leaked_key_body_2',
    '-----END EC PRIVATE KEY-----',
    'safe_tail'
  ].join('\n')
  const redactedMulti = redactText(multiOrphan)
  assert.doesNotMatch(redactedMulti, /leaked_key_body_1|leaked_key_body_2|END RSA PRIVATE KEY|END EC PRIVATE KEY/)
  assert.match(redactedMulti, /\[REDACTED\]/)
  assert.match(redactedMulti, /safe_tail/)

  const certAndOrphan = [
    '-----BEGIN CERTIFICATE-----',
    'CERT_BODY_KEEP',
    '-----END CERTIFICATE-----',
    'ORPHAN_SECRET',
    '-----END PRIVATE KEY-----',
    'after_ok'
  ].join('\n')
  const redactedMixed = redactText(certAndOrphan)
  assert.match(redactedMixed, /CERT_BODY_KEEP/)
  assert.doesNotMatch(redactedMixed, /ORPHAN_SECRET/)
  assert.match(redactedMixed, /after_ok/)

  const hugeEnd = '-----END LABEL-----'.repeat(20000)
  const start = Date.now()
  assert.equal(redactText(hugeEnd), hugeEnd)
  assert.ok(Date.now() - start < 2000, 'orphan END scanner must stay linear')

  // cause: null 早退，不拼出 [cause: ]
  const nullCause = new Error('plain failure', { cause: null })
  assert.doesNotMatch(redactError(nullCause), /\[cause:/)

  // 新增敏感字段
  const extraSecrets = [
    '{"auth_token":"at_9","csrf_token":"ct_9","x-csrf-token":"xct_9","id_token":"idt_9","session_token":"st_9"}',
    'auth_token=at_8&csrf_token=ct_8&x-csrf-token=xct_8&id_token=idt_8&session_token=st_8&ok=1',
    String.raw`{\"auth_token\": \"at_7\", \"csrf_token\": \"ct_7\", \"x-csrf-token\": \"xct_7\"}`
  ].join('\n')
  const redactedExtra = redactText(extraSecrets)
  assert.doesNotMatch(redactedExtra, /at_[789]|ct_[789]|xct_[789]|idt_[89]|st_[89]/)
  assert.match(redactedExtra, /&ok=1/)
})

test('v0.7.1-rescan-runtime: post-activation refresh decouples activation signal and suppresses abort error logs', async () => {
  const logs = []
  let discoverySeq = 0
  let refreshStarted = createDeferred()
  let capturedClient
  let capturedCallbacks
  let connectSignal
  let refreshSignal

  const runtime = createServerRuntime({
    adapter: {
      log(level, msg) { logs.push([level, msg]) },
      registerTool: () => () => {}
    },
    config: { serverName: 'v071-rt', releaseOnTurnEnd: true, warmIdleMs: 5000, autoActivate: false },
    label: 'mcp-lazy(v071-rt)',
    reconnectAttempts: 0,
    createConnectedClient: async (signal, callbacks) => {
      connectSignal = signal
      capturedClient = { id: 1, close: async () => {} }
      capturedCallbacks = callbacks
      return capturedClient
    },
    discoverDefinitions: (_client, signal) => {
      discoverySeq += 1
      if (discoverySeq === 1) return Promise.resolve(new Map())
      refreshSignal = signal
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        refreshStarted.resolve()
      })
    }
  })

  const res = await runtime.activateResult({ id: 'agent' })
  assert.equal(res.ok, true)

  const refreshPromise = capturedCallbacks.onToolsChanged(capturedClient)
  await refreshStarted.promise
  assert.ok(refreshSignal instanceof AbortSignal)
  assert.notEqual(refreshSignal, connectSignal)
  assert.equal(refreshSignal.aborted, false)

  // 中止后不应记录误报 error 日志
  await runtime.deactivate()
  await refreshPromise
  assert.equal(refreshSignal.aborted, true)
  const refreshErrors = logs.filter(([level, msg]) => level === 'error' && String(msg).includes('tool refresh failed'))
  assert.equal(refreshErrors.length, 0)
})
