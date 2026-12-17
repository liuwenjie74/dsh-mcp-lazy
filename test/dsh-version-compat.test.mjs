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

function createSystemPromptStub() {
  return {
    tools: () => () => {},
    register: () => () => {},
    section: () => () => {},
    addSection: () => () => {},
    getSectionOrder: () => []
  }
}

test('plugin integrates with real Cordis + dsh-tools + native registry for the requested DSH version', async (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by compatibility CI')

  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope, scopeOf } = await import('@deepseek-ai/dsh-scope')
  const dshTools = await import('@deepseek-ai/dsh-tools')
  const nativeRegistry = await import('@deepseek-ai/dsh-tool-registry-native')
  const lazyPlugin = await import('../lib/index.js')

  for (const packageName of [
    '@deepseek-ai/dsh',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-tool-registry-native',
    '@deepseek-ai/dsh-subprocess'
  ]) {
    assert.equal(require(`${packageName}/package.json`).version, expected, packageName)
  }

  await assert.doesNotReject(() => lazyPlugin.apply({}, undefined))

  const ctx = new Context()
  ctx.provide('systemPrompt', createSystemPromptStub())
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

  // 通过共享路由器披露 passive 服务器
  const routerTool = ctx.tools.get('mcp__router__search_and_activate')
  assert.ok(routerTool)
  const routeResult = await routerTool.execute(
    { query: 'passive', serverName: 'passive' },
    { agent, signal: new AbortController().signal }
  )
  assert.match(routeResult.content[0].text, /passive/)
  assert.ok(visibleToolNames(agentScope.ctx, agentScopeKey).includes('mcp__passive__echo'))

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

test('plugin remains compatible with real PtcToolRegistry', async (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by compatibility CI')

  let ptcRegistry
  try {
    ptcRegistry = await import('@deepseek-ai/dsh-tool-registry-ptc')
  } catch {
    return t.skip('@deepseek-ai/dsh-tool-registry-ptc is not installed')
  }

  const { Context } = await import('@deepseek-ai/cordis')
  const dshTools = await import('@deepseek-ai/dsh-tools')
  const lazyPlugin = await import('../lib/index.js')

  const ctx = new Context()
  ctx.provide('systemPrompt', createSystemPromptStub())
  ctx.provide('ptcRuntime', { runCode: async () => ({}), reset: async () => {} })
  await ctx.plugin(dshTools.default)
  await ctx.plugin(ptcRegistry)
  await ctx.plugin(lazyPlugin, { mode: 'manager' })

  const names = ctx.tools.getAll().map((tool) => tool.name)
  assert.ok(names.includes('run_code'))
  await ctx.fiber.dispose()
})
