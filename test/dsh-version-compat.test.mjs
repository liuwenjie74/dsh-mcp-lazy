import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const require = createRequire(import.meta.url)

function textToolOutput() {
  return {
    schema: {
      type: 'object',
      properties: { content: { type: 'array', items: {} } },
      required: ['content'],
      additionalProperties: false
    },
    render: (_args, value) => value.content
  }
}

function visibleToolNames(agentCtx, scope) {
  return agentCtx.tools.getAll(scope).map((tool) => tool.name).sort()
}

function mountRealSystemPrompt(ctx, dshSystemPrompt) {
  ctx.provide('sessionProjections', {
    register: async () => ({
      stateOf: () => ({ needsRebuild: false, complete: false, sections: [] })
    })
  })
  return ctx.plugin(dshSystemPrompt.default ?? dshSystemPrompt)
}

test('plugin integrates with real Cordis + dsh-system-prompt + dsh-tools + native registry for the requested DSH version', async (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by compatibility CI')

  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope, scopeOf } = await import('@deepseek-ai/dsh-scope')
  const dshSystemPrompt = await import('@deepseek-ai/dsh-system-prompt')
  const dshTools = await import('@deepseek-ai/dsh-tools')
  const nativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const lazyPlugin = await import('../lib/index.js')

  for (const packageName of [
    '@deepseek-ai/dsh',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-tool-registry-native',
    '@deepseek-ai/dsh-tool-registry-ptc',
    '@deepseek-ai/dsh-system-prompt',
    '@deepseek-ai/dsh-subprocess'
  ]) {
    assert.equal(require(`${packageName}/package.json`).version, expected, packageName)
  }

  await assert.doesNotReject(() => lazyPlugin.apply({}, undefined))

  const ctx = new Context()
  await mountRealSystemPrompt(ctx, dshSystemPrompt)
  await ctx.plugin(dshTools.default)
  await ctx.plugin(nativeRegistry)
  await ctx.plugin(lazyPlugin, { mode: 'manager' })

  const disposePassive = ctx.tools.register({
    name: 'mcp__passive__echo',
    description: 'compatibility passive tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textToolOutput(),
    execute: async () => ({ content: [{ type: 'text', text: 'passive' }] })
  })
  const disposeNativeOnDemandLoader = ctx.tools.register({
    name: 'mcp__notion__load_tools',
    description: 'native on-demand loader',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textToolOutput(),
    execute: async () => ({ content: [{ type: 'text', text: 'loaded' }] })
  })
  const disposeNativeOnDemandTool = ctx.tools.register({
    name: 'mcp__notion__search',
    description: 'native on-demand tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textToolOutput(),
    execute: async () => ({ content: [{ type: 'text', text: 'found' }] })
  })

  let toolsCtx
  await ctx.plugin({ inject: ['tools'], apply(scoped) { toolsCtx = scoped } })
  const agentScope = createScope(toolsCtx, 'agent-compat')
  const agent = { ctx: agentScope.ctx }
  ctx.emit('agent/created', { agent })

  // 被动工具应被隐藏，原生 on-demand 工具组与共享路由器应保持可见
  const agentScopeKey = scopeOf(agentScope.ctx)
  const initialVisible = visibleToolNames(agentScope.ctx, agentScopeKey)
  assert.ok(initialVisible.includes('mcp__router__search_and_activate'))
  assert.ok(initialVisible.includes('mcp__notion__load_tools'))
  assert.ok(initialVisible.includes('mcp__notion__search'))
  assert.ok(!initialVisible.includes('mcp__passive__echo'))

  // 通过共享路由器披露 passive 服务器，并验证真实 SystemPrompt.assemble() 无崩溃
  const routerTool = ctx.tools.get('mcp__router__search_and_activate')
  assert.ok(routerTool)
  assert.equal(routerTool.guidance, undefined)
  assert.match(routerTool.description, /mcp__<serverName>__\* 工具/)
  await assert.doesNotReject(() => ctx.systemPrompt.assemble({ scope: agentScopeKey }))

  const routeResult = await routerTool.execute(
    { query: 'passive', serverName: 'passive' },
    { agent, signal: new AbortController().signal }
  )
  assert.match(routeResult.content[0].text, /passive/)
  assert.ok(visibleToolNames(agentScope.ctx, agentScopeKey).includes('mcp__passive__echo'))
  await assert.doesNotReject(() => ctx.systemPrompt.assemble({ scope: agentScopeKey }))

  // 轮末自动重新隐藏
  ctx.emit('agent/turn-stopping', { agent })
  assert.ok(!visibleToolNames(agentScope.ctx, agentScopeKey).includes('mcp__passive__echo'))

  // 显式 stdio server 注册与卸载
  await ctx.plugin(lazyPlugin, {
    transport: 'stdio',
    serverName: 'compat',
    command: process.execPath,
    args: [],
    env: {},
    cwd: '',
    toolCallTimeoutMs: 1000,
    connectTimeoutMs: 1000,
    discoveryTimeoutMs: 1000,
    maxToolListPages: 2,
    reconnectAttempts: 0,
    autoActivate: false,
    releaseOnTurnEnd: true,
    warmIdleMs: 0,
    routingHints: []
  })

  assert.ok(ctx.tools.get('mcp__compat__activate'))
  assert.ok(ctx.tools.get('mcp__compat__deactivate'))
  assert.ok(ctx.tools.get('mcp__router__search_and_activate'))

  ctx.emit('agent/disposed', { agent })
  await agentScope.dispose()
  disposeNativeOnDemandTool()
  disposeNativeOnDemandLoader()
  disposePassive()
  await ctx.fiber.dispose()
})

test('plugin remains compatible with real SystemPrompt and PtcToolRegistry', async (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by compatibility CI')

  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope, scopeOf } = await import('@deepseek-ai/dsh-scope')
  const dshSystemPrompt = await import('@deepseek-ai/dsh-system-prompt')
  const dshTools = await import('@deepseek-ai/dsh-tools')
  const ptcRegistry = await import('@deepseek-ai/dsh-tool-registry-ptc')
  const lazyPlugin = await import('../lib/index.js')

  const ctx = new Context()
  await mountRealSystemPrompt(ctx, dshSystemPrompt)
  ctx.provide('ptcRuntime', { language: 'typescript', runCode: async () => ({}), reset: async () => {} })
  await ctx.plugin(dshTools.default)
  await ctx.plugin(ptcRegistry)
  await ctx.plugin(lazyPlugin, { mode: 'manager' })

  const disposePassive = ctx.tools.register({
    name: 'mcp__passive__echo',
    description: 'ptc passive compatibility tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textToolOutput(),
    execute: async () => ({ content: [{ type: 'text', text: 'passive' }] })
  })

  let toolsCtx
  await ctx.plugin({ inject: ['tools'], apply(scoped) { toolsCtx = scoped } })
  const agentScope = createScope(toolsCtx, 'agent-ptc-compat')
  const agent = { ctx: agentScope.ctx }
  const agentScopeKey = scopeOf(agentScope.ctx)
  ctx.emit('agent/created', { agent })

  // 纯 PTC 根下 getAll() 仅返回 run_code，mcp__*__* 与路由绑定不出现在根列表；插件应 fail-open 无报错且保持 run_code 可见。
  const rootNames = visibleToolNames(ctx)
  const agentNames = visibleToolNames(agentScope.ctx, agentScopeKey)
  assert.deepEqual(rootNames, ['run_code'])
  assert.deepEqual(agentNames, ['run_code'])
  assert.equal(ctx.tools.get('mcp__passive__echo'), undefined)
  assert.equal(ctx.tools.get('mcp__router__search_and_activate'), undefined)
  await assert.doesNotReject(() => ctx.systemPrompt.assemble({ scope: agentScopeKey }))

  ctx.emit('agent/turn-stopping', { agent })
  assert.deepEqual(visibleToolNames(agentScope.ctx, agentScopeKey), ['run_code'])
  ctx.emit('agent/disposed', { agent })
  await agentScope.dispose()
  disposePassive()
  await ctx.fiber.dispose()
})

test('plugin optimizes passive MCP tool results via real DSH tools/post-execute waterfall', async (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by compatibility CI')

  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope, scopeOf } = await import('@deepseek-ai/dsh-scope')
  const dshSystemPrompt = await import('@deepseek-ai/dsh-system-prompt')
  const dshTools = await import('@deepseek-ai/dsh-tools')
  const nativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const lazyPlugin = await import('../lib/index.js')

  const ctx = new Context()
  await mountRealSystemPrompt(ctx, dshSystemPrompt)
  await ctx.plugin(dshTools.default)
  await ctx.plugin(nativeRegistry)
  await ctx.plugin(lazyPlugin, {
    mode: 'manager',
    minifyPassiveJsonResult: true,
    maxPassiveResultChars: 160
  })

  const prettyJson = JSON.stringify({
    items: Array.from({ length: 4 }, (_, i) => ({ id: i, label: 'value' }))
  }, null, 2)
  const expectedMinified = JSON.stringify(JSON.parse(prettyJson))
  assert.ok(prettyJson.length >= 128)
  assert.ok(expectedMinified.length <= 160)
  const hugeText = `${'A'.repeat(120)}${'B'.repeat(200)}${'C'.repeat(120)}`
  const imageBlock = { type: 'image', mimeType: 'image/png', data: 'abc' }

  const disposers = [
    ctx.tools.register({
      name: 'mcp__passive__json',
      description: 'passive json result',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textToolOutput(),
      execute: async () => ({ content: [{ type: 'text', text: prettyJson }, imageBlock] })
    }),
    ctx.tools.register({
      name: 'mcp__passive__big',
      description: 'passive oversized text result',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textToolOutput(),
      execute: async () => ({ content: [{ type: 'text', text: hugeText }] })
    }),
    ctx.tools.register({
      name: 'mcp__passive__fail',
      description: 'passive error result',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textToolOutput(),
      execute: async () => { throw new Error(hugeText) }
    }),
    ctx.tools.register({
      name: 'native_pretty',
      description: 'non-mcp json result',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: textToolOutput(),
      execute: async () => ({ content: [{ type: 'text', text: prettyJson }] })
    })
  ]

  let toolsCtx
  await ctx.plugin({ inject: ['tools'], apply(scoped) { toolsCtx = scoped } })
  const agentScope = createScope(toolsCtx, 'agent-post-exec')
  const agent = { ctx: agentScope.ctx }
  ctx.emit('agent/created', { agent })

  const routerTool = ctx.tools.get('mcp__router__search_and_activate')
  await routerTool.execute(
    { query: 'passive', serverName: 'passive' },
    { agent, signal: new AbortController().signal }
  )

  const batch = await ctx.tools.execute({
    calls: [
      { id: 'c1', name: 'mcp__passive__json', arguments: '{}' },
      { id: 'c2', name: 'mcp__passive__big', arguments: '{}' },
      { id: 'c3', name: 'mcp__passive__fail', arguments: '{}' },
      { id: 'c4', name: 'native_pretty', arguments: '{}' }
    ],
    signal: new AbortController().signal,
    agent: scopeOf(agentScope.ctx)
  })

  const [jsonRes, bigRes, failRes, nativeRes] = batch.results.map((entry) => entry.result)
  assert.equal(jsonRes.isError, false)
  assert.equal(jsonRes.content[0].text, expectedMinified)
  assert.deepEqual(jsonRes.content[1], imageBlock)

  assert.equal(bigRes.isError, false)
  assert.ok(bigRes.content[0].text.length <= 160)
  assert.match(bigRes.content[0].text, /已省略/)

  assert.equal(failRes.isError, true)
  assert.match(failRes.content[0].text, /AAAA/)
  assert.doesNotMatch(failRes.content[0].text, /已省略/)

  assert.equal(nativeRes.isError, false)
  assert.equal(nativeRes.content[0].text, prettyJson)

  ctx.emit('agent/disposed', { agent })
  await agentScope.dispose()
  for (const dispose of disposers) dispose()
  await ctx.fiber.dispose()
})

test('plugin skips explicit server in tools/post-execute and resets idleTurnsBeforeHide on active tool call', async (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by compatibility CI')

  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const dshSystemPrompt = await import('@deepseek-ai/dsh-system-prompt')
  const dshTools = await import('@deepseek-ai/dsh-tools')
  const nativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const lazyPlugin = await import('../lib/index.js')
  const { createDshAdapter } = await import('../lib/dsh-adapter.js')
  const { registerRouterCompatibleTool, registerRouterServer } = await import('../lib/tool-router.js')

  const ctx = new Context()
  await mountRealSystemPrompt(ctx, dshSystemPrompt)
  await ctx.plugin(dshTools.default)
  await ctx.plugin(nativeRegistry)
  await ctx.plugin(lazyPlugin, {
    mode: 'manager',
    idleTurnsBeforeHide: 2,
    minifyPassiveJsonResult: true,
    maxPassiveResultChars: 160
  })

  const hugeText = `${'X'.repeat(120)}${'Y'.repeat(200)}${'Z'.repeat(120)}`
  const adapter = createDshAdapter(ctx)
  const disposePassive = ctx.tools.register({
    name: 'mcp__passive__ping',
    description: 'passive ping tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textToolOutput(),
    execute: async () => ({ content: [{ type: 'text', text: 'pong' }] })
  })
  const explicitTool = {
    name: 'mcp__explicit__big',
    description: 'explicit managed tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: textToolOutput(),
    execute: async () => ({ content: [{ type: 'text', text: hugeText }] })
  }
  const disposeServer = registerRouterServer(adapter, {
    serverName: 'explicit',
    routingHints: ['explicit'],
    autoActivate: true,
    releaseOnTurnEnd: false,
    getCatalog: () => [{ name: explicitTool.name, description: explicitTool.description }],
    activate: async () => ({ ok: true, message: 'explicit ready' })
  })
  const disposeExplicitTool = registerRouterCompatibleTool(adapter, explicitTool)

  let toolsCtx
  await ctx.plugin({ inject: ['tools'], apply(scoped) { toolsCtx = scoped } })
  // 与 dsh-agent-loop 保持一致：以 agent 实例自身作为 ScopeKey。
  const agent = {}
  const agentScope = createScope(toolsCtx, agent)
  agent.ctx = agentScope.ctx
  ctx.emit('agent/created', { agent })

  const routerTool = ctx.tools.get('mcp__router__search_and_activate')
  await routerTool.execute(
    { query: 'passive', serverName: 'passive' },
    { agent, signal: new AbortController().signal }
  )

  // Turn 1（活跃轮）结束：不计入空闲轮次，idle 保持 0，继续可见
  ctx.emit('agent/turn-stopping', { agent })
  assert.ok(visibleToolNames(agentScope.ctx, agent).includes('mcp__passive__ping'))

  // Turn 2（第 1 个空闲轮）结束：idle 0 -> 1 (<2)，继续可见
  ctx.emit('agent/turn-stopping', { agent })
  assert.ok(visibleToolNames(agentScope.ctx, agent).includes('mcp__passive__ping'))

  // Turn 3 直接调用工具：重置为活跃轮；同时校验显式 server 不被 tools/post-execute 截断
  const batch = await ctx.tools.execute({
    calls: [
      { id: 'c1', name: 'mcp__passive__ping', arguments: '{}' },
      { id: 'c2', name: 'mcp__explicit__big', arguments: '{}' }
    ],
    signal: new AbortController().signal,
    agent
  })
  assert.equal(batch.results[0].result.isError, false)
  assert.equal(batch.results[0].result.content[0].text, 'pong')
  assert.equal(batch.results[1].result.isError, false)
  assert.equal(batch.results[1].result.content[0].text, hugeText)

  // Turn 3（活跃轮）结束：因本轮已调用，idle 保持 0，继续保持可见
  ctx.emit('agent/turn-stopping', { agent })
  assert.ok(visibleToolNames(agentScope.ctx, agent).includes('mcp__passive__ping'))

  // Turn 4（第 1 个空闲轮）无路由无调用结束：0 -> 1 (<2)，继续保持可见
  ctx.emit('agent/turn-stopping', { agent })
  assert.ok(visibleToolNames(agentScope.ctx, agent).includes('mcp__passive__ping'))

  // Turn 5（第 2 个连续空闲轮）无路由无调用结束：1 -> 2 (>=2)，重新隐藏
  ctx.emit('agent/turn-stopping', { agent })
  assert.ok(!visibleToolNames(agentScope.ctx, agent).includes('mcp__passive__ping'))

  ctx.emit('agent/disposed', { agent })
  await agentScope.dispose()
  disposeExplicitTool()
  disposeServer()
  disposePassive()
  await ctx.fiber.dispose()
})
