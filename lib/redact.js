// SPDX-License-Identifier: LicenseRef-MITNC-1.0
const SECRET_QUERY_PARAMS = new Set([
  'token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'auth',
  'password',
  'sig',
  'access_token',
  'refresh_token',
  'client_secret',
  'x-amz-signature',
  'x-amz-security-token',
  'x-amz-credential',
  'id_token',
  'session_token'
])

const MAX_ERROR_CAUSE_DEPTH = 3
const SENSITIVE_FIELD_NAMES = '(?:Proxy-)?Authorization|X-API-Key|X-Auth-Token|(?:Set-)?Cookie|access_token|refresh_token|api_key|apikey|client_secret|password|private_key'
const SENSITIVE_KV_FIELD_NAMES = 'X-Auth-Token|access_token|refresh_token|api_key|apikey|client_secret|password|private_key'

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const MIN_BEARER_SECRET_LENGTH = 4
const TRIVIAL_BEARER_LITERALS = /^(?:true|false|null|none|undefined)$/i

function isUsableBearerSecret(value) {
  return value.length >= MIN_BEARER_SECRET_LENGTH && !TRIVIAL_BEARER_LITERALS.test(value)
}

function collectSecrets(secrets = []) {
  const unique = new Set()
  for (const item of secrets) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed.length === 0) continue
    unique.add(item)
    if (trimmed !== item) unique.add(trimmed)
    const bearer = trimmed.match(/^(?:Bearer|Basic)\s+(.+)$/i)?.[1]?.trim()
    if (bearer && isUsableBearerSecret(bearer)) unique.add(bearer)
  }
  return [...unique].sort((a, b) => b.length - a.length)
}

/**
 * 线性扫描并脱敏 PEM 私钥块（无回溯正则），未闭合时遮盖至文本末尾防止泄漏。
 */
function redactPemPrivateKeys(input) {
  const beginToken = '-----BEGIN '
  const endToken = '-----END '
  const headerSuffix = '-----'
  let pos = 0
  let out = ''
  while (pos < input.length) {
    const start = input.indexOf(beginToken, pos)
    if (start === -1) {
      out += input.slice(pos)
      break
    }
    const headerEnd = input.indexOf(headerSuffix, start + beginToken.length)
    if (headerEnd === -1) {
      out += input.slice(pos)
      break
    }
    const label = input.slice(start + beginToken.length, headerEnd)
    const isPrivateKeyHeader = /PRIVATE KEY/i.test(label) && !/[\r\n\\]/.test(label)
    if (!isPrivateKeyHeader) {
      out += input.slice(pos, headerEnd + headerSuffix.length)
      pos = headerEnd + headerSuffix.length
      continue
    }
    const closingHeader = `${endToken}${label}${headerSuffix}`
    const endIdx = input.indexOf(closingHeader, headerEnd + headerSuffix.length)
    out += input.slice(pos, start)
    out += '[REDACTED]'
    pos = endIdx !== -1 ? endIdx + closingHeader.length : input.length
  }
  return out
}

/**
 * 对日志和返回给模型的错误文本进行敏感凭据脱敏。
 */
function redactText(text, secrets = []) {
  let result = String(text ?? '')

  // 1. 先遮盖显式传入的密钥/请求头值，避免与 URL/Header 规则部分重叠后漏掉明文。
  for (const secret of collectSecrets(secrets)) {
    result = result.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
  }

  // 2. 线性扫描剥离 PEM 私钥块。
  result = redactPemPrivateKeys(result)

  // 3. 剥离常见协议 URL 内嵌 userinfo（如 https/wss/postgres(ql)/mysql/redis(s)/mongodb(+srv)/amqps?）。
  result = result.replace(
    /((?:https?|wss?|postgres(?:ql)?|mysql|rediss?|mongodb(?:\+srv)?|amqps?):\/\/)([^/@\s]+)@/gi,
    '$1[REDACTED]@'
  )

  // 4. 遮盖常见敏感 query 参数。
  result = result.replace(/([?&])([A-Za-z0-9_.-]+)=([^&#\s]*)/g, (full, prefix, key) => (
    SECRET_QUERY_PARAMS.has(key.toLowerCase()) ? `${prefix}${key}=[REDACTED]` : full
  ))

  // 5. 遮盖 JSON（含转义引号）/引号敏感字段、多参数 Authorization / Digest / AWS4、X-API-Key、Cookie、KV 字段及 Bearer / Basic 凭据。
  result = result.replace(
    new RegExp(`\\\\"(${SENSITIVE_FIELD_NAMES})\\\\"\\s*[:=]\\s*\\\\"(?:\\\\\\\\|\\\\[^"\\\\]|[^"\\\\])*\\\\"`, 'gi'),
    '\\"$1\\": \\"[REDACTED]\\"'
  )
  result = result.replace(
    new RegExp(`\\\\'(${SENSITIVE_FIELD_NAMES})\\\\'\\s*[:=]\\s*\\\\'(?:\\\\\\\\|\\\\[^'\\\\]|[^'\\\\])*\\\\'`, 'gi'),
    "\\'$1\\': \\'[REDACTED]\\'"
  )
  result = result.replace(
    new RegExp(`(["']?)(${SENSITIVE_FIELD_NAMES})\\1\\s*[:=]\\s*(["'])(?:\\\\.|(?!\\3)[^\\\\])*\\3`, 'gi'),
    (_m, keyQuote, key, valQuote) => `${keyQuote}${key}${keyQuote}: ${valQuote}[REDACTED]${valQuote}`
  )
  result = result.replace(
    /\b((?:Proxy-)?Authorization|X-API-Key)\s*[:=](?!\s*\\?["']?\[REDACTED)\s*(?:(?:Bearer|Basic|Token|Api-?Key|Digest|AWS4-HMAC-SHA256|Mutual|HOBA)\s+)?(?:[A-Za-z0-9._-]+=(?:"[^"\r\n]*"|[^\s,;'"`\r\n}\])]+(?:;[A-Za-z0-9_-]+)*)|[^\s,;'"`\r\n}\])]+)(?:\s*,\s*[A-Za-z0-9._-]+=(?:"[^"\r\n]*"|[^\s,;'"`\r\n}\])]+(?:;[A-Za-z0-9_-]+)*))*/gi,
    '$1: [REDACTED]'
  )
  result = result.replace(
    new RegExp(`\\b(${SENSITIVE_KV_FIELD_NAMES})\\s*[:=](?!\\s*\\\\?["']?\\[REDACTED)\\s*[^\\s,;'"\`\\r\\n\\}\\]\\)&]+`, 'gi'),
    '$1: [REDACTED]'
  )
  result = result.replace(
    /\b((?:Set-)?Cookie)\s*[:=](?!\s*\\?["']?\[REDACTED)\s*[^}\r\n]+/gi,
    '$1: [REDACTED]'
  )
  result = result.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')

  return result
}

function appendRedactedCause(base, cause, secrets, seen, depth) {
  if (cause === undefined || depth >= MAX_ERROR_CAUSE_DEPTH) return base
  if (cause !== null && typeof cause === 'object' && seen.has(cause)) {
    return `${base} [cause: [Circular]]`
  }
  return `${base} [cause: ${redactErrorInner(cause, secrets, seen, depth + 1)}]`
}

function redactErrorInner(error, secrets, seen, depth) {
  if (error instanceof AggregateError) {
    if (seen.has(error)) return '[Circular]'
    seen.add(error)
    const inner = error.errors.map((item) => redactErrorInner(item, secrets, seen, depth)).join('; ')
    const base = redactText(error.message || error.name || 'AggregateError', secrets)
    const withInner = inner ? `${base} (${inner})` : base
    return appendRedactedCause(withInner, error.cause, secrets, seen, depth)
  }
  if (error instanceof Error) {
    if (seen.has(error)) return '[Circular]'
    seen.add(error)
    const base = redactText(error.stack ? `${error.name}: ${error.message}` : error.message || error.name, secrets)
    return appendRedactedCause(base, error.cause, secrets, seen, depth)
  }
  return redactText(error, secrets)
}

function redactError(error, secrets = []) {
  return redactErrorInner(error, secrets, new WeakSet(), 0)
}

export { redactError, redactText }
