// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { canonicalJson } from './lazy-core.js'

const SERVER_NAME = /^(?!.*__)[A-Za-z0-9_-]{1,32}$/
const schemaFingerprintCache = new WeakMap()

function parseMcpPublicName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return undefined
  const boundary = name.indexOf('__', 5)
  if (boundary < 0) return undefined
  const serverName = name.slice(5, boundary)
  const toolName = name.slice(boundary + 2)
  if (!SERVER_NAME.test(serverName) || toolName.length === 0) return undefined
  return { serverName, toolName }
}

function stableSchemaFingerprint(schema) {
  return canonicalJson(schema)
}

function isDeeplyFrozen(value, seen = new WeakSet()) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return true
  if (seen.has(value)) return true
  if (!Object.isFrozen(value)) return false
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && 'value' in descriptor && !isDeeplyFrozen(descriptor.value, seen)) {
      return false
    }
  }
  return true
}

function entryFingerprint(schema) {
  if (schema !== null && typeof schema === 'object' && isDeeplyFrozen(schema.parameters)) {
    const cached = schemaFingerprintCache.get(schema)
    if (
      cached !== undefined &&
      cached.description === schema.description &&
      cached.parameters === schema.parameters
    ) {
      return cached.fingerprint
    }
    const fingerprint = stableSchemaFingerprint({
      description: schema.description,
      parameters: schema.parameters
    })
    schemaFingerprintCache.set(schema, {
      description: schema.description,
      parameters: schema.parameters,
      fingerprint
    })
    return fingerprint
  }
  return stableSchemaFingerprint({
    description: schema?.description,
    parameters: schema?.parameters
  })
}

function buildMcpCatalog({ schemas, getDefinition, routerName, excludeServers }) {
  const excluded = new Set(excludeServers ?? [])
  const groups = new Map()
  const passthrough = new Set()
  const sortedSchemas = [...(schemas ?? [])]
    .filter(schema => schema && typeof schema.name === 'string')
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

  for (const schema of sortedSchemas) {
    if (schema.name === routerName) continue
    const parsed = parseMcpPublicName(schema.name)
    if (parsed === undefined) continue
    const entry = {
      name: schema.name,
      description: schema.description,
      fingerprint: entryFingerprint(schema)
    }
    let group = groups.get(parsed.serverName)
    if (group === undefined) {
      group = { entries: [], names: new Set(), unresolved: false }
      groups.set(parsed.serverName, group)
    }
    if (group.names.has(schema.name)) group.unresolved = true
    group.names.add(schema.name)
    group.entries.push(entry)
    try {
      if (getDefinition(schema.name)?.name !== schema.name) group.unresolved = true
    } catch {
      group.unresolved = true
    }
  }

  const servers = new Map()
  const admitted = []
  const skipped = []
  const invalid = []
  for (const [serverName, group] of groups) {
    const isNativeOnDemand = group.names.has(`mcp__${serverName}__load_tools`)
    if (group.unresolved) {
      invalid.push(serverName)
      for (const entry of group.entries) passthrough.add(entry.name)
      continue
    }
    if (excluded.has(serverName) || isNativeOnDemand) {
      skipped.push(serverName)
      for (const entry of group.entries) passthrough.add(entry.name)
      continue
    }
    const entries = group.entries
    const toolNames = entries.map(entry => entry.name)
    const catalogEntries = entries.map(entry => ({ name: entry.name, description: entry.description }))
    servers.set(serverName, {
      serverName,
      toolNames,
      getCatalog: () => catalogEntries.map(entry => ({ ...entry }))
    })
    for (const entry of entries) {
      admitted.push([entry.name, entry.fingerprint])
    }
  }

  admitted.sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0)
  const signature = stableSchemaFingerprint({ admitted, passthrough: [...passthrough].sort() })
  return {
    signature,
    servers,
    passthrough,
    summary: {
      admitted: [...servers.keys()],
      skipped,
      invalid
    }
  }
}

export { buildMcpCatalog, parseMcpPublicName, stableSchemaFingerprint }
