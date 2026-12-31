import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/core'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { discoverTools } from '../lib/lazy-core.js'

const fixture = fileURLToPath(new URL('./fixtures/dynamic-mcp-server.mjs', import.meta.url))

test('the real MCP fixture supports pagination, calls, and list-change notifications', async (context) => {
  const client = new Client({ name: 'dsh-mcp-lazy-test', version: '1.0.0' }, { capabilities: {} })
  context.after(async () => { try { await client.close() } catch {} })

  let changed
  const changedSignal = new Promise((resolve) => { changed = resolve })
  client.setNotificationHandler('notifications/tools/list_changed', () => changed())
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fixture] }), { timeout: 5000 })

  const initial = await discoverTools({
    request: client.request.bind(client),
    resultSchema: ListToolsResultSchema,
    timeoutMs: 5000,
    maxPages: 10
  })
  assert.deepEqual(initial.map((entry) => entry.name), [
    'echo', 'change_catalog', 'fail_refresh', 'disconnect_once', 'initial_only'
  ])

  const echo = await client.request({
    method: 'tools/call',
    params: { name: 'echo', arguments: { text: 'fixture-ok' } }
  }, CallToolResultSchema, { timeout: 5000 })
  assert.equal(echo.content[0].text, 'fixture-ok')

  await client.request({
    method: 'tools/call',
    params: { name: 'change_catalog', arguments: {} }
  }, CallToolResultSchema, { timeout: 5000 })
  let notificationTimeout
  try {
    await Promise.race([
      changedSignal,
      new Promise((_, reject) => {
        notificationTimeout = setTimeout(() => reject(new Error('list-change notification timed out')), 5000)
      })
    ])
  } finally {
    clearTimeout(notificationTimeout)
  }

  const refreshed = await discoverTools({
    request: client.request.bind(client),
    resultSchema: ListToolsResultSchema,
    timeoutMs: 5000,
    maxPages: 10
  })
  assert.equal(refreshed.find((entry) => entry.name === 'echo').description, 'echo-changed')
  assert.ok(refreshed.some((entry) => entry.name === 'changed_only'))
  assert.ok(!refreshed.some((entry) => entry.name === 'initial_only'))
})

test('StreamableHTTPClientTransport connects, lists tools, and calls a local MCP HTTP server', async (context) => {
  const activeSockets = new Set()
  const activeHandlers = new Set()

  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    const mcpServer = new Server({ name: 'http-smoke', version: '1.0.0' }, { capabilities: { tools: {} } })
    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{
        name: 'ping',
        description: 'http ping',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } } }
      }]
    }))
    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [{ type: 'text', text: `pong:${request.params.arguments?.value ?? ''}` }]
    }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    })
    let cleaned = false
    const cleanupRequest = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(requestTimeout)
      activeHandlers.delete(cleanupRequest)
      void transport.close().catch(() => {})
      void mcpServer.close().catch(() => {})
    }
    const requestTimeout = setTimeout(() => {
      cleanupRequest()
      if (!res.writableEnded) res.destroy()
    }, 10000)
    requestTimeout.unref?.()
    activeHandlers.add(cleanupRequest)
    res.once('close', cleanupRequest)
    res.once('finish', cleanupRequest)
    await mcpServer.connect(transport)
    await transport.handleRequest(req, res)
  })
  server.on('connection', (socket) => {
    activeSockets.add(socket)
    socket.once('close', () => activeSockets.delete(socket))
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`)
  const client = new Client({ name: 'dsh-mcp-lazy-http-test', version: '1.0.0' }, { capabilities: {} })
  context.after(async () => {
    try { await client.close() } catch {}
    for (const cleanupRequest of [...activeHandlers]) cleanupRequest()
    for (const socket of [...activeSockets]) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  })

  await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { 'x-test': '1' } } }), { timeout: 5000 })
  const listed = await discoverTools({
    request: client.request.bind(client),
    resultSchema: ListToolsResultSchema,
    timeoutMs: 5000,
    maxPages: 5
  })
  assert.deepEqual(listed.map((tool) => tool.name), ['ping'])

  const called = await client.request({
    method: 'tools/call',
    params: { name: 'ping', arguments: { value: 'ok' } }
  }, CallToolResultSchema, { timeout: 5000 })
  assert.equal(called.content[0].text, 'pong:ok')
})
