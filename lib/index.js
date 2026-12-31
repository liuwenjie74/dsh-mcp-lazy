// SPDX-License-Identifier: LicenseRef-MITNC-1.0
// 按需激活的 MCP 桥接插件（dsh-mcp-lazy）
//
// 与 @deepseek-ai/dsh-mcp-client 的差异：
//   1. 启动时不连接 MCP 服务器，只注册两个轻量控制工具：
//      mcp__<serverName>__activate   —— 连接服务器并注册其全部工具
//      mcp__<serverName>__deactivate —— 断开连接并卸载已注册工具
//   2. 每轮按需（默认 releaseOnTurnEnd: true）：某个会话在本轮激活服务器后，
//      本轮对话结束（agent/turn-stopping）且没有任何会话仍在当轮使用它时，
//      立即卸载全部工具；保温期内下一轮可复用连接，超时后自动断开。
//      releaseOnTurnEnd: false 时，会话跨轮次持有发布，直到真实的最后一个
//      持有会话收到 agent/disposed；无关会话销毁不会释放它。
//   3. 工具命名、调用、结果投影等协议与 mcp-client 完全一致（复用同一套
//      实现约定），保证模型看到的工具形态不变。
//   4. 工具目录变更采用先发现、后差量替换；失败时保留最后一次可用目录。
//   5. 连接意外断开时立即卸载工具；仍有当前轮使用者、跨轮次持有者或
//      autoActivate 所有权时仅做有限次数自动重连。
import z from '@deepseek-ai/schemastery'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { ListToolsResultSchema } from '@modelcontextprotocol/core'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { assertSupportedJsonSchema } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { z as zod } from 'zod'
import {
  discoverTools,
  fingerprintTool
} from './lazy-core.js'
import { createDshAdapter, createUniversalDshAdapter } from './dsh-adapter.js'
import { DEFAULT_CLOSE_TIMEOUT_MS, closeWithTimeout, createServerRuntime } from './server-runtime.js'
import { redactError, redactText } from './redact.js'
import { optimizeContentBlocks, optimizeResultText, truncateDescription, truncateResultText } from './result-optimizer.js'
import {
  clearPersistentServerSelection,
  registerRouterCompatibleTool,
  registerRouterServer,
  revealServerIfVisible
} from './tool-router.js'
import { installUniversalManager } from './universal-manager.js'

const require = createRequire(import.meta.url)
const { version: pluginVersion } = require('../package.json')

const name = 'mcp-lazy'
const inject = ['tools']

const MAX_PUBLIC_NAME_LENGTH = 64
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g
const HASH_LENGTH = 12
const SERVER_NAME_PATTERN = /^(?!.*__)[A-Za-z0-9_-]{1,32}$/
const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60000
const DEFAULT_CONNECT_TIMEOUT_MS = 30000
const DEFAULT_DISCOVERY_TIMEOUT_MS = 60000
const DEFAULT_MAX_TOOL_LIST_PAGES = 100
const DEFAULT_RECONNECT_ATTEMPTS = 1
const DEFAULT_WARM_IDLE_MS = 300000
const DEFAULT_TOOL_DISCLOSURE_LIMIT = 8

const RawCallToolResultSchema = zod.record(zod.string(), zod.unknown())

// 与 mcp-client 相同的公共名规范化：DeepSeek 函数名契约（64 字符、[A-Za-z0-9_-]），
// 规范化有损时追加 12 位十六进制哈希保证不冲突。
function publicToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`
}

const ACTIVATE_TOOL_TIMEOUT_MS = 180000
const DEACTIVATE_TOOL_TIMEOUT_MS = 60000
const COMMON_SERVER_CONFIG_FIELDS = {
  serverName: z.string().required().pattern(SERVER_NAME_PATTERN).description('服务器简称（1-32 位字母、数字、单下划线或短横线，不能包含连续双下划线 __）'),
  toolCallTimeoutMs: z.number().default(DEFAULT_TOOL_CALL_TIMEOUT_MS).description('单次 MCP 工具调用超时时间（毫秒）'),
  connectTimeoutMs: z.number().default(DEFAULT_CONNECT_TIMEOUT_MS).description('建立 MCP 连接的超时时间（毫秒）'),
  discoveryTimeoutMs: z.number().default(DEFAULT_DISCOVERY_TIMEOUT_MS).description('单页 tools/list 发现超时时间（毫秒）'),
  maxToolListPages: z.number().default(DEFAULT_MAX_TOOL_LIST_PAGES).description('单次目录发现允许的最大分页数'),
  reconnectAttempts: z.number().default(DEFAULT_RECONNECT_ATTEMPTS).description('连接意外断开后的有限自动重连次数'),
  autoActivate: z.boolean().default(false).description('是否在插件启动时立即激活该 MCP 服务器'),
  releaseOnTurnEnd: z.boolean().default(true).description('当前轮对话结束后是否自动隐藏已披露的工具'),
  warmIdleMs: z.number().default(DEFAULT_WARM_IDLE_MS).description('工具隐藏后保持连接保温的毫秒数（0 表示立即断开）'),
  routingHints: z.array(String).default([]).description('帮助共享路由器匹配该服务器的中文或英文关键词提示'),
  compactSchema: z.boolean().default(false).description('是否压缩工具参数 Schema（剥离与属性名等价的 title/description、默认 additionalProperties: true、嵌套空 properties: {}、examples 并折叠多余空白）'),
  maxDescriptionChars: z.number().default(0).description('工具及参数 description 最大字符数（0 表示不截断；超限时按 UTF-16 安全边界截断并附加省略号）'),
  minifyJsonResult: z.boolean().default(true).description('是否在工具返回合法 JSON 对象/数组文本（含单块 ```json 围栏）且长度 >= 128 时无损压缩空白'),
  maxResultChars: z.number().default(0).description('单次返回所有文本块总字符预算上限（0 表示不截断；超限时将省略标记计入总预算按头尾 7:2 截断并折叠超额尾块，避免劈裂 UTF-16 代理对）')
}

const StdioServerConfig = z.object({
  transport: z.const('stdio').description('使用本地 stdio 子进程传输'),
  ...COMMON_SERVER_CONFIG_FIELDS,
  command: z.string().required().description('stdio 子进程启动命令'),
  args: z.array(String).default([]).description('传递给启动命令的参数列表'),
  env: z.dict(String).default({}).description('附加给子进程的环境变量'),
  cwd: z.string().default('').description('子进程的工作目录（留空则继承默认目录）')
})

const StreamableHttpServerConfig = z.object({
  transport: z.const('streamable-http').description('使用远程 Streamable HTTP 传输'),
  ...COMMON_SERVER_CONFIG_FIELDS,
  url: z.string().required().description('MCP 服务的 http/https 端点 URL'),
  headers: z.dict(String).default({}).description('随 HTTP 请求发送的自定义请求头')
})

const ManagerConfig = z.object({
  mode: z.const('manager').required().description('启用通用 MCP 懒加载与共享路由管理模式'),
  excludeServers: z.array(String).default([]).description('不接管、保持原生可见的 MCP 服务器名称白名单'),
  toolDisclosureLimit: z.number().default(DEFAULT_TOOL_DISCLOSURE_LIMIT).description('单次路由默认最多披露的同服工具数量（0 表示整服披露）'),
  disclosurePolicy: z.union([z.const('turn'), z.const('session-append')]).default('turn').description('工具披露策略：turn 为按轮隐藏/切服替换，session-append 为会话内增量累加保护 KV Cache'),
  idleTurnsBeforeHide: z.number().default(0).description('turn 策略下连续闲置多少轮后才重新隐藏（0 表示每轮结束立即隐藏）'),
  includeCatalogInRouterDescription: z.boolean().default(false).description('是否在共享路由工具描述末尾附带紧凑的可用服务器名称清单（最多 20 个）'),
  minifyPassiveJsonResult: z.boolean().default(false).description('是否通过 tools/post-execute 对被动接管 MCP 的合法 JSON 对象/数组文本（长度 >= 128）无损压缩空白'),
  maxPassiveResultChars: z.number().default(0).description('被动接管 MCP 单次返回所有文本块的总字符预算上限（0 表示不截断；超限时按头尾 7:2 截断并折叠超额尾块）')
})

// Schemastery does not propagate defaults through a nested union, so keep the
// three concrete variants flat to retain the established server defaults.
const Config = z.union([ManagerConfig, StdioServerConfig, StreamableHttpServerConfig])

function mergeEnv(baseEnv, overrides, platform = process.platform) {
  const result = { ...(baseEnv ?? {}) }
  const entries = Object.entries(overrides ?? {})
  if (platform !== 'win32') {
    for (const [key, value] of entries) result[key] = value
    return result
  }
  // Windows 环境变量大小写不敏感，合并时按小写键去重避免同时出现 PATH 与 Path。
  const existingByLower = new Map()
  for (const key of Object.keys(result)) {
    existingByLower.set(key.toLowerCase(), key)
  }
  for (const [key, value] of entries) {
    const lower = key.toLowerCase()
    const prevKey = existingByLower.get(lower)
    if (prevKey !== undefined && prevKey !== key) {
      delete result[prevKey]
    }
    result[key] = value
    existingByLower.set(lower, key)
  }
  return result
}

function buildTransport(config) {
  switch (config.transport) {
    case 'stdio':
      return new StdioClientTransport({
        command: config.command,
        args: config.args,
        env: mergeEnv(scrubbedParentEnv(), config.env),
        cwd: config.cwd || undefined
      })
    case 'streamable-http':
      return new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } })
  }
}

function supportedOutputSchema(candidate, options) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return undefined
  }
  const normalized = normalizeInputSchema(candidate, options)
  try {
    assertSupportedJsonSchema(normalized)
    return normalized
  } catch {
    return undefined
  }
}

function createOutput(rawName, structuredSchema) {
  return {
    schema: {
      type: 'object',
      properties: {
        content: { type: 'array', items: {} },
        structuredContent: structuredSchema ?? {}
      },
      required: structuredSchema === undefined ? ['content'] : ['content', 'structuredContent'],
      additionalProperties: false
    },
    render(_args, value) {
      return [{ type: 'text', text: extractText(value.content, rawName) }]
    }
  }
}

function extractText(mcpContent, toolName) {
  const parts = []
  for (const value of mcpContent) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      parts.push('[unsupported content type: unknown]')
      continue
    }
    const block = value
    switch (block.type) {
      case 'text':
        if (block.text !== undefined) parts.push(block.text)
        break
      case 'image':
        parts.push(`[image: ${block.mimeType ?? 'unknown'}, content discarded]`)
        break
      case 'audio':
        parts.push(`[audio: ${block.mimeType ?? 'unknown'}, content discarded]`)
        break
      case 'resource':
      case 'resource_link':
        parts.push('[resource: content discarded]')
        break
      default:
        parts.push(`[unsupported content type: ${block.type}]`)
    }
  }
  return parts.join('\n') || `(${toolName} returned no text content)`
}

const SENSITIVE_SECRET_NAME = /auth|token|key|secret|cookie|pass|pwd|cred|sig|session|jwt|bearer|cert/i
const MIN_SECRET_LENGTH = 4
const TRIVIAL_SECRET_LITERALS = /^(?:true|false|null|none|undefined)$/i

function appendSensitiveValues(record, target) {
  for (const [key, value] of Object.entries(record ?? {})) {
    if (!SENSITIVE_SECRET_NAME.test(key)) continue
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (trimmed.length < MIN_SECRET_LENGTH || TRIVIAL_SECRET_LITERALS.test(trimmed)) continue
    if (!target.includes(value)) target.push(value)
  }
}

function extractHeaderSecrets(config) {
  const secrets = []
  appendSensitiveValues(config?.headers, secrets)
  return secrets
}

function extractConfigSecrets(config) {
  const secrets = []
  appendSensitiveValues(config?.headers, secrets)
  if (config?.transport === 'stdio' || config?.transport === undefined) {
    appendSensitiveValues(config?.env, secrets)
  }
  return secrets
}

function validateServerConfig(config, secrets = []) {
  if (typeof config?.serverName !== 'string' || !SERVER_NAME_PATTERN.test(config.serverName)) {
    throw new Error(`mcp-lazy: invalid serverName "${redactText(config?.serverName, secrets)}"; expected ${SERVER_NAME_PATTERN}`)
  }
  if (config.transport === 'stdio') {
    if (typeof config.command !== 'string' || config.command.trim().length === 0) {
      throw new Error(`mcp-lazy(${config.serverName}): stdio command must be a non-empty string`)
    }
    if (!Array.isArray(config.args)) {
      throw new Error(`mcp-lazy(${config.serverName}): stdio args must be an array`)
    }
    return
  }
  if (config.transport === 'streamable-http') {
    let parsed
    try {
      parsed = new URL(config.url)
    } catch (error) {
      throw new Error(`mcp-lazy(${config.serverName}): invalid streamable-http url: ${redactError(error, secrets)}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`mcp-lazy(${config.serverName}): unsupported url protocol "${parsed.protocol}"; expected http: or https:`)
    }
  }
}

const DATA_KEYWORDS = new Set(['default', 'const', 'enum', 'examples', 'required'])
const SCHEMA_MAP_KEYWORDS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'])

function isEquivalentTitle(title, propertyKey) {
  if (typeof title !== 'string' || typeof propertyKey !== 'string') return false
  const normalizeToken = (value) => value.toLowerCase().replace(/[\s_-]+/g, '')
  return normalizeToken(title) === normalizeToken(propertyKey)
}

function cleanSchemaNode(node, isSchemaNode = true, seen = new WeakSet(), options = {}) {
  if (node === null || typeof node !== 'object') return
  if (seen.has(node)) return
  seen.add(node)

  const compact = options.compact === true
  const maxDescriptionChars = nonNegativeInteger(options.maxDescriptionChars, 0)
  const depth = options.depth ?? 0
  const propertyKey = options.propertyKey

  if (Array.isArray(node)) {
    for (const item of node) cleanSchemaNode(item, true, seen, { compact, maxDescriptionChars, depth: depth + 1 })
    return
  }

  if (isSchemaNode) {
    delete node.$schema
    delete node.$id
    delete node.$comment
    if (compact) {
      delete node.examples
      if (node.additionalProperties === true) {
        delete node.additionalProperties
      }
      if (typeof node.description === 'string') {
        const collapsed = node.description.replace(/\s+/g, ' ').trim()
        if (collapsed === '' || isEquivalentTitle(collapsed, propertyKey)) delete node.description
        else node.description = collapsed
      }
      if (isEquivalentTitle(node.title, propertyKey)) {
        delete node.title
      }
    }
    if (maxDescriptionChars > 0 && typeof node.description === 'string') {
      node.description = truncateDescription(node.description, maxDescriptionChars)
    }
    if (
      node.type === undefined &&
      node.properties !== undefined &&
      node.anyOf === undefined &&
      node.oneOf === undefined
    ) {
      node.type = 'object'
    }
    if (
      compact &&
      depth > 0 &&
      node.type === 'object' &&
      node.properties !== null &&
      typeof node.properties === 'object' &&
      !Array.isArray(node.properties) &&
      Object.keys(node.properties).length === 0 &&
      (!Array.isArray(node.required) || node.required.length === 0) &&
      node.additionalProperties === undefined
    ) {
      // 保留顶层 parameters.properties 兼容模型接口，仅裁剪嵌套空 properties: {}。
      delete node.properties
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (isSchemaNode && DATA_KEYWORDS.has(key)) continue
    const childIsSchema = !isSchemaNode || !SCHEMA_MAP_KEYWORDS.has(key)
    cleanSchemaNode(value, childIsSchema, seen, {
      compact,
      maxDescriptionChars,
      depth: isSchemaNode ? depth + 1 : depth,
      propertyKey: !isSchemaNode ? key : undefined
    })
  }
}

function normalizeInputSchema(candidate, options = {}) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { type: 'object', properties: {} }
  }
  const cloned = structuredClone(candidate)
  cleanSchemaNode(cloned, true, new WeakSet(), {
    compact: options?.compact === true,
    maxDescriptionChars: nonNegativeInteger(options?.maxDescriptionChars, 0),
    depth: 0
  })
  if (cloned.type === undefined && cloned.anyOf === undefined && cloned.oneOf === undefined) {
    cloned.type = 'object'
  }
  return cloned
}

function createExecutor(client, rawName, taskRequired, timeoutMs, onUse, onSuccess, secrets = [], resultOptions = {}) {
  return async (args, exec) => {
    if (Array.isArray(args)) {
      throw new Error(`Tool "${rawName}" requires an object argument, not an array`)
    }
    onUse?.(exec?.agent)
    if (taskRequired) throw new Error(`Tool "${rawName}" requires task-based execution, which this bridge does not support`)
    let result
    try {
      result = await client.request({
        method: 'tools/call',
        params: { name: rawName, arguments: typeof args === 'object' && args !== null ? args : {} }
      }, RawCallToolResultSchema, {
        signal: exec?.signal,
        timeout: timeoutMs
      })
    } catch (error) {
      throw new Error(truncateResultText(redactError(error, secrets), resultOptions.maxResultChars))
    }
    if (!Array.isArray(result.content)) {
      const rendered = 'toolResult' in result ? JSON.stringify(result.toolResult) : '(no output)'
      const rawText = typeof rendered === 'string' ? rendered : '(no output)'
      if (result.isError === true) throw new Error(truncateResultText(redactText(rawText, secrets), resultOptions.maxResultChars))
      onSuccess?.(exec?.agent)
      const text = optimizeResultText(rawText, resultOptions)
      return {
        content: [{ type: 'text', text }],
        ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {})
      }
    }
    const content = result.content
    const text = extractText(content, rawName)
    if (result.isError === true) throw new Error(truncateResultText(redactText(text, secrets), resultOptions.maxResultChars))
    onSuccess?.(exec?.agent)
    const { content: optimizedContent } = optimizeContentBlocks(content, resultOptions)
    return {
      content: optimizedContent,
      ...(result.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {})
    }
  }
}

// 控制工具的结果输出：文本块投影。
function textOutput() {
  return {
    schema: {
      type: 'object',
      properties: { content: { type: 'array', items: {} } },
      required: ['content'],
      additionalProperties: false
    },
    render(_args, value) {
      const text = (value.content ?? [])
        .filter((block) => block && typeof block === 'object' && block.type === 'text')
        .map((block) => block.text)
        .join('\n')
      return [{ type: 'text', text }]
    }
  }
}

async function apply(ctx, config) {
  // DSH may auto-insert an installed plugin once without instance config.
  // Explicit entries from cordis.patch.yml are applied separately with config.
  if (config === undefined) return

  if (config.mode === 'manager') {
    const managerAdapter = createUniversalDshAdapter(ctx)
    if (!managerAdapter.supported) {
      // The base adapter already reports a missing core host capability. The
      // universal-only capability check deliberately does not, so emit exactly
      // one actionable compatibility error in either case.
      if (managerAdapter.reason?.startsWith('unsupported universal manager;')) {
        ctx?.logger?.error?.(`mcp-lazy manager: ${managerAdapter.reason}; leaving tools unchanged`)
      }
      return
    }
    managerAdapter.effect(() => installUniversalManager(managerAdapter, {
      excludeServers: config.excludeServers,
      toolDisclosureLimit: config.toolDisclosureLimit,
      disclosurePolicy: config.disclosurePolicy,
      idleTurnsBeforeHide: config.idleTurnsBeforeHide,
      includeCatalogInRouterDescription: config.includeCatalogInRouterDescription,
      minifyPassiveJsonResult: config.minifyPassiveJsonResult,
      maxPassiveResultChars: config.maxPassiveResultChars
    }), 'mcp-lazy.manager')
    return
  }

  const adapter = createDshAdapter(ctx)
  if (!adapter.supported) return

  const label = `mcp-lazy(${config.serverName})`
  const configSecrets = extractConfigSecrets(config)
  try {
    validateServerConfig(config, configSecrets)
  } catch (error) {
    adapter.log('error', redactError(error, configSecrets))
    throw error
  }
  const toolCallTimeoutMs = positiveInteger(config.toolCallTimeoutMs, DEFAULT_TOOL_CALL_TIMEOUT_MS)
  const connectTimeoutMs = positiveInteger(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)
  const discoveryTimeoutMs = positiveInteger(config.discoveryTimeoutMs, DEFAULT_DISCOVERY_TIMEOUT_MS)
  const maxToolListPages = positiveInteger(config.maxToolListPages, DEFAULT_MAX_TOOL_LIST_PAGES)
  const reconnectAttempts = nonNegativeInteger(config.reconnectAttempts, DEFAULT_RECONNECT_ATTEMPTS)
  const warmIdleMs = nonNegativeInteger(config.warmIdleMs, DEFAULT_WARM_IDLE_MS)
  const closeTimeoutMs = positiveInteger(config.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS)
  const compactSchema = config.compactSchema === true
  const maxDescriptionChars = nonNegativeInteger(config.maxDescriptionChars, 0)
  const minifyJsonResult = config.minifyJsonResult ?? true
  const maxResultChars = nonNegativeInteger(config.maxResultChars, 0)

  let runtime

  async function discoverDefinitions(client, signal) {
    const tools = await discoverTools({
      request: client.request.bind(client),
      resultSchema: ListToolsResultSchema,
      timeoutMs: discoveryTimeoutMs,
      maxPages: maxToolListPages,
      signal
    })
    const definitions = new Map()
    for (const tool of tools) {
      const publicName = publicToolName(config.serverName, tool.name)
      if (definitions.has(publicName)) {
        throw new Error(`${label}: multiple MCP tool names map to public name "${publicName}"`)
      }
      const schemaOptions = { compact: compactSchema, maxDescriptionChars }
      const normalizedSchema = normalizeInputSchema(tool.inputSchema, schemaOptions)
      try {
        assertSupportedJsonSchema(normalizedSchema)
      } catch (error) {
        adapter.log('warn', `${label}: skipping tool "${tool.name}" with unsupported inputSchema: ${redactError(error, configSecrets)}`)
        continue
      }
      const rawDescription = compactSchema
        ? (tool.description ?? '').replace(/\s+/g, ' ').trim()
        : (tool.description ?? '')
      const description = maxDescriptionChars > 0
        ? truncateDescription(rawDescription, maxDescriptionChars)
        : rawDescription
      definitions.set(publicName, {
        fingerprint: fingerprintTool(tool),
        summary: { name: publicName, description },
        definition: {
          name: publicName,
          description,
          parameters: normalizedSchema,
          output: createOutput(tool.name, supportedOutputSchema(tool.outputSchema, schemaOptions)),
          execute: createExecutor(
            client,
            tool.name,
            tool.execution?.taskSupport === 'required',
            toolCallTimeoutMs,
            runtime.addUser,
            runtime.markSuccessfulUse,
            configSecrets,
            { minifyJsonResult, maxResultChars }
          )
        }
      })
    }
    return definitions
  }

  async function createConnectedClient(signal, callbacks) {
    const client = new Client({ name: 'dsh-mcp-lazy', version: pluginVersion }, { capabilities: {} })
    client.onclose = () => callbacks.onClose(client)
    client.setNotificationHandler('notifications/tools/list_changed', async () => callbacks.onToolsChanged(client))
    try {
      await client.connect(buildTransport(config), { timeout: connectTimeoutMs, signal })
      return client
    } catch (error) {
      client.onclose = undefined
      // 建连失败清理同样施加 closeTimeoutMs 上限，防止僵死子进程阻塞卸载。
      await closeWithTimeout(client, {
        timeoutMs: closeTimeoutMs,
        onTimeout: (timeoutMs) => {
          adapter.log('warn', `${label}: connect cleanup close timed out after ${timeoutMs}ms; continuing`)
        },
        onError: (closeError) => {
          adapter.log('warn', `${label}: connect cleanup close failed: ${redactError(closeError, configSecrets)}`)
        }
      })
      throw error
    }
  }

  const runtimeAdapter = {
    ...adapter,
    registerTool: (definition) => registerRouterCompatibleTool(adapter, definition)
  }

  runtime = createServerRuntime({
    adapter: runtimeAdapter,
    config: { ...config, warmIdleMs },
    label,
    reconnectAttempts,
    createConnectedClient,
    discoverDefinitions,
    secrets: configSecrets,
    closeTimeoutMs
  })

  const setupDisposers = []
  let activationPromise
  let cleanupPromise

  function retainDisposer(dispose) {
    if (typeof dispose === 'function') setupDisposers.push(dispose)
  }

  function cleanup() {
    if (cleanupPromise !== undefined) return cleanupPromise
    for (const dispose of setupDisposers.splice(0).reverse()) {
      try { dispose() } catch (error) { adapter.log('warn', `${label}: setup disposal failed: ${redactError(error, configSecrets)}`) }
    }
    cleanupPromise = Promise.resolve(runtime.dispose())
      .catch((error) => adapter.log('error', `${label}: plugin disposal failed: ${redactError(error, configSecrets)}`))
    return cleanupPromise
  }

  try {
    retainDisposer(registerRouterServer(adapter, {
      serverName: config.serverName,
      routingHints: config.routingHints ?? [],
      autoActivate: config.autoActivate,
      releaseOnTurnEnd: config.releaseOnTurnEnd,
      getCatalog: runtime.getCatalog,
      activate: (agent, signal) => runtime.activateResult(agent, false, signal)
    }))

    retainDisposer(adapter.on('agent/turn-stopping', runtime.onTurnStopping))
    retainDisposer(adapter.on('agent/disposed', runtime.onAgentDisposed))

    retainDisposer(adapter.registerTool({
      name: `mcp__${config.serverName}__activate`,
      description: `按需激活 MCP 服务器 "${config.serverName}"：连接该服务器并把它提供的全部工具注册进工具目录，立即可用${config.releaseOnTurnEnd ? '（本轮结束后自动卸载）' : ''}。调用任何 mcp__${config.serverName}__* 工具之前必须先调用本工具；重复调用是安全的。`,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      timeoutMs: ACTIVATE_TOOL_TIMEOUT_MS,
      output: textOutput(),
      execute: async (_args, exec) => {
        const result = await runtime.activateResult(exec?.agent, false, exec?.signal)
        if (result.ok && exec?.agent) {
          try {
            await revealServerIfVisible(adapter, exec.agent, config.serverName)
          } catch {}
        }
        return { content: [{ type: 'text', text: result.message }] }
      }
    }))

    retainDisposer(adapter.registerTool({
      name: `mcp__${config.serverName}__deactivate`,
      description: `立即停用 MCP 服务器 "${config.serverName}"：断开连接并把它的全部工具从工具目录中卸载，以节省上下文 token。`,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      timeoutMs: DEACTIVATE_TOOL_TIMEOUT_MS,
      output: textOutput(),
      execute: async () => {
        clearPersistentServerSelection(adapter, config.serverName)
        return { content: [{ type: 'text', text: await runtime.deactivate() }] }
      }
    }))

    adapter.effect(() => {
      activationPromise = config.autoActivate ? runtime.activate(undefined, true) : null
      return cleanup
    }, 'mcp-lazy.state')
  } catch (error) {
    await cleanup()
    void activationPromise
    throw error
  }
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

function nonNegativeInteger(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback
}

export { Config, apply, extractConfigSecrets, extractHeaderSecrets, inject, mergeEnv, name, normalizeInputSchema, optimizeContentBlocks, optimizeResultText, truncateDescription }
