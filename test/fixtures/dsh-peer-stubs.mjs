const VALID_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const FORBIDDEN_META_KEYWORDS = ['$schema', '$id', '$comment']

function scrubbedParentEnv() {
  return { PATH: process.env.PATH ?? '' }
}

function validateSchemaNode(node, seen) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) {
    throw new TypeError('unsupported JSON schema: node must be a plain object')
  }
  if (seen.has(node)) return
  seen.add(node)

  for (const key of FORBIDDEN_META_KEYWORDS) {
    if (Object.hasOwn(node, key)) {
      throw new TypeError(`unsupported JSON schema keyword: ${key}`)
    }
  }

  if (node.type !== undefined) {
    if (typeof node.type === 'string') {
      if (!VALID_SCHEMA_TYPES.has(node.type)) {
        throw new TypeError(`unsupported JSON schema type: ${node.type}`)
      }
    } else if (Array.isArray(node.type)) {
      if (node.type.length === 0 || !node.type.every((t) => typeof t === 'string' && VALID_SCHEMA_TYPES.has(t))) {
        throw new TypeError('unsupported JSON schema type array')
      }
    } else {
      throw new TypeError('unsupported JSON schema type')
    }
  }

  if (node.properties !== undefined) {
    if (node.properties === null || typeof node.properties !== 'object' || Array.isArray(node.properties)) {
      throw new TypeError('unsupported JSON schema: properties must be an object')
    }
    for (const child of Object.values(node.properties)) {
      validateSchemaNode(child, seen)
    }
  }

  if (node.items !== undefined && node.items !== false && node.items !== true) {
    if (Array.isArray(node.items)) {
      for (const item of node.items) validateSchemaNode(item, seen)
    } else {
      validateSchemaNode(node.items, seen)
    }
  }

  for (const combiner of ['anyOf', 'oneOf', 'allOf']) {
    if (node[combiner] !== undefined) {
      if (!Array.isArray(node[combiner])) {
        throw new TypeError(`unsupported JSON schema: ${combiner} must be an array`)
      }
      for (const branch of node[combiner]) validateSchemaNode(branch, seen)
    }
  }
}

function assertSupportedJsonSchema(schema) {
  validateSchemaNode(schema, new WeakSet())
}

export { assertSupportedJsonSchema, scrubbedParentEnv }

