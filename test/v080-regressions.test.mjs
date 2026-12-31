// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { createUniversalDshAdapter } from '../lib/dsh-adapter.js'
import {
  minifyJsonIfApplicable,
  optimizeContentBlocks,
  optimizeResultText,
  truncateDescription
} from '../lib/result-optimizer.js'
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

  return {
    ctx,
    dispatchPostExecute: (exec, result) => runWaterfall('tools/post-execute', exec, result, () => ({ kind: 'accept' }))
  }
}

test('v0.8.0-M09: optimizeContentBlocks enforces shared total budget across multiple text blocks while preserving non-text blocks', async () => {
  const imageBlock = { type: 'image', mimeType: 'image/png', data: 'base64data' }
  const blocks = [
    { type: 'text', text: 'A'.repeat(60) },
    imageBlock,
    { type: 'text', text: 'B'.repeat(80) },
    { type: 'text', text: 'C'.repeat(90) },
    { type: 'text', text: 'D'.repeat(70) }
  ]

  const { content, changed } = optimizeContentBlocks(blocks, { minifyJsonResult: false, maxResultChars: 120 })
  assert.equal(changed, true)
  const textBlocks = content.filter((b) => b.type === 'text')
  const totalTextLen = textBlocks.reduce((sum, b) => sum + b.text.length, 0)
  assert.ok(totalTextLen <= 120, `expected total text <= 120, got ${totalTextLen}`)
  assert.ok(content.includes(imageBlock), 'non-text block must be preserved')
  assert.ok(textBlocks.some((b) => /已省略其余 2 个文本块/.test(b.text)), `expected folded trailing summary in ${JSON.stringify(textBlocks)}`)

  // 极小预算下总长度仍严格 <= maxResultChars
  const tiny = optimizeContentBlocks(
    [{ type: 'text', text: 'X'.repeat(50) }, { type: 'text', text: 'Y'.repeat(50) }],
    { minifyJsonResult: false, maxResultChars: 12 }
  )
  const tinyLen = tiny.content.filter((b) => b.type === 'text').reduce((sum, b) => sum + b.text.length, 0)
  assert.ok(tinyLen <= 12, `expected tiny total <= 12, got ${tinyLen}`)

  // 被动接管 tools/post-execute 共享 maxPassiveResultChars 总预算
  const host = createHost()
  host.ctx.tools.register({ name: 'mcp__alpha__multi', description: 'multi', parameters: { type: 'object' } })
  const dispose = installUniversalManager(createUniversalDshAdapter(host.ctx), { maxPassiveResultChars: 100 })
  const postRes = await host.dispatchPostExecute(
    { name: 'mcp__alpha__multi' },
    {
      content: [
        { type: 'text', text: '1'.repeat(60) },
        { type: 'text', text: '2'.repeat(60) },
        { type: 'text', text: '3'.repeat(60) }
      ],
      isError: false
    }
  )
  assert.equal(postRes.kind, 'accept')
  const passiveTotal = postRes.content.filter((b) => b.type === 'text').reduce((sum, b) => sum + b.text.length, 0)
  assert.ok(passiveTotal <= 100, `expected passive total <= 100, got ${passiveTotal}`)
  dispose()
})

test('v0.8.0-M14: fast-path skips JSON.parse on compact or huge unformatted JSON, compacts single ```json fence, and README documents CJK density', async () => {
  const origParse = JSON.parse
  let parseCalls = 0
  JSON.parse = (...args) => {
    parseCalls += 1
    return origParse(...args)
  }
  try {
    // 已紧凑 JSON 跳过 JSON.parse
    const compactJson = JSON.stringify({ items: Array.from({ length: 15 }, (_, i) => ({ id: i, v: 'abc' })) })
    assert.ok(compactJson.length >= 128)
    assert.equal(minifyJsonIfApplicable(compactJson), compactJson)
    assert.equal(parseCalls, 0, 'already compact JSON should not invoke JSON.parse')

    // 超长无换行 JSON（即使字符串值内含 ": "）在启用 maxResultChars 时走快路径跳过 JSON.parse
    const hugeUnformatted = `{"msg":"note: ${'a'.repeat(300000)}"}`
    const truncated = optimizeResultText(hugeUnformatted, { minifyJsonResult: true, maxResultChars: 200 })
    assert.equal(parseCalls, 0, 'huge unformatted JSON should skip JSON.parse before truncation')
    assert.ok(truncated.length <= 200)
    assert.match(truncated, /已省略/)

    // 单块纯 ```json 围栏无损压缩内部缩进
    const prettyObj = JSON.stringify({ a: 1, b: [1, 2, 3, 4, 5], nested: { alpha: 'hello', beta: 'world', gamma: 'test' } }, null, 2)
    const fenced = `\`\`\`json\n${prettyObj}\n\`\`\``
    const compactedFence = minifyJsonIfApplicable(fenced)
    assert.equal(compactedFence, `\`\`\`json\n${origParse ? JSON.stringify(origParse(prettyObj)) : ''}\n\`\`\``)
    assert.ok(compactedFence.length < fenced.length)

    // 多围栏或夹杂正文的文本保持原样
    const mixedMarkdown = `说明：\n${fenced}\n\`\`\`json\n{"x":1}\n\`\`\``
    assert.equal(minifyJsonIfApplicable(mixedMarkdown), mixedMarkdown)
  } finally {
    JSON.parse = origParse
  }

  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  assert.match(readme, /中文 Token 密度参考/)
  assert.match(readme, /maxDescriptionChars/)
})

test('v0.8.0-schema: expanded compactSchema lossless pruning and UTF-16 safe maxDescriptionChars work end-to-end', async () => {
  // UTF-16 代理对边界验证（🚀 占 2 个 code unit）
  const emojiDesc = `🚀${'x'.repeat(20)}`
  const cut2 = truncateDescription(emojiDesc, 2)
  assert.equal(cut2, '…')
  const cut3 = truncateDescription(emojiDesc, 3)
  assert.equal(cut3, '🚀…')

  const stdout = await runWithPeerStubs(`
    import assert from 'node:assert/strict';
    import { Client } from '@modelcontextprotocol/client';
    import { Config, apply, normalizeInputSchema } from ${JSON.stringify(indexUrl)};

    const cfg = Config({
      transport: 'stdio',
      serverName: 'comp',
      command: process.execPath,
      compactSchema: true,
      maxDescriptionChars: 16
    });
    assert.equal(cfg.maxDescriptionChars, 16);

    const cleaned = normalizeInputSchema({
      type: 'object',
      additionalProperties: true,
      properties: {
        user_id: { type: 'string', title: 'User ID', description: 'User ID' },
        empty_nested: { type: 'object', properties: {}, additionalProperties: true },
        strict_empty: { type: 'object', properties: {}, additionalProperties: false },
        long_field: { type: 'string', description: 'This is a very long parameter description for testing truncation' }
      }
    }, { compact: true, maxDescriptionChars: 16 });

    // 顶层 additionalProperties: true 裁剪，但顶层 properties 保留
    assert.equal('additionalProperties' in cleaned, false);
    assert.equal(typeof cleaned.properties, 'object');
    // 与属性名等价的 title 与 description 均被剥离
    assert.equal('title' in cleaned.properties.user_id, false);
    assert.equal('description' in cleaned.properties.user_id, false);
    // 嵌套空 properties: {} + additionalProperties: true 裁剪
    assert.equal('properties' in cleaned.properties.empty_nested, false);
    assert.equal('additionalProperties' in cleaned.properties.empty_nested, false);
    // additionalProperties: false 保留
    assert.equal(cleaned.properties.strict_empty.additionalProperties, false);
    assert.deepEqual(cleaned.properties.strict_empty.properties, {});
    // 参数 description 按 maxDescriptionChars 截断
    assert.ok(cleaned.properties.long_field.description.length <= 16);
    assert.ok(cleaned.properties.long_field.description.endsWith('…'));

    // 顶层空 properties: {} 保留以兼容模型 API
    const rootEmpty = normalizeInputSchema({ type: 'object', properties: {} }, { compact: true });
    assert.deepEqual(rootEmpty.properties, {});

    // 端到端验证 apply() 下工具顶层 description 截断与 createExecutor 多 text block 总预算
    const origConnect = Client.prototype.connect;
    const origRequest = Client.prototype.request;
    const origClose = Client.prototype.close;
    Client.prototype.connect = async () => {};
    Client.prototype.close = async () => {};
    Client.prototype.request = async (req) => {
      if (req.method === 'tools/list') {
        return {
          tools: [{
            name: 'multi',
            description: 'A very long top-level tool description exceeding limit',
            inputSchema: { type: 'object', properties: {} }
          }]
        };
      }
      return {
        content: [
          { type: 'text', text: 'A'.repeat(60) },
          { type: 'text', text: 'B'.repeat(60) },
          { type: 'text', text: 'C'.repeat(60) }
        ]
      };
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
        serverName: 'v080',
        command: process.execPath,
        args: [],
        compactSchema: true,
        maxDescriptionChars: 16,
        maxResultChars: 100
      });
      await tools.get('mcp__v080__activate').execute({}, { agent: { id: 'a' } });
      const multiTool = tools.get('mcp__v080__multi');
      assert.ok(multiTool.description.length <= 16);
      assert.ok(multiTool.description.endsWith('…'));
      const res = await multiTool.execute({}, { agent: { id: 'a' } });
      const totalLen = res.content.filter((b) => b.type === 'text').reduce((s, b) => s + b.text.length, 0);
      assert.ok(totalLen <= 100, 'expected explicit multi-block total <= 100, got ' + totalLen);
      await cleanup?.();
      console.log('v080-schema ok');
    } finally {
      Client.prototype.connect = origConnect;
      Client.prototype.request = origRequest;
      Client.prototype.close = origClose;
    }
  `)
  assert.match(stdout, /v080-schema ok/)
})
