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
  'refresh_token'
])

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
 * 对日志和返回给模型的错误文本进行敏感凭据脱敏。
 */
function redactText(text, secrets = []) {
  let result = String(text ?? '')

  // 1. 先遮盖显式传入的密钥/请求头值，避免与 URL/Header 规则部分重叠后漏掉明文。
  for (const secret of collectSecrets(secrets)) {
    result = result.replace(new RegExp(escapeRegExp(secret), 'g'), '[REDACTED]')
  }

  // 2. 剥离 URL 内嵌 userinfo（如 https://user:pass@host 或 wss://token@host）。
  result = result.replace(/((?:https?|wss?):\/\/)([^/@\s]+)@/gi, '$1[REDACTED]@')

  // 3. 遮盖常见敏感 query 参数。
  result = result.replace(/([?&])([A-Za-z0-9_.-]+)=([^&#\s]*)/g, (full, prefix, key) => (
    SECRET_QUERY_PARAMS.has(key.toLowerCase()) ? `${prefix}${key}=[REDACTED]` : full
  ))

  // 4. 遮盖 JSON（含转义引号）/引号凭据头、多参数 Authorization / Digest / AWS4、X-API-Key、Cookie 及 Bearer / Basic 凭据。
  result = result.replace(
    /\\"((?:Proxy-)?Authorization|X-API-Key|(?:Set-)?Cookie)\\"\s*[:=]\s*\\"(?:\\\\|\\[^"\\]|[^"\\])*\\"/gi,
    '\\"$1\\": \\"[REDACTED]\\"'
  )
  result = result.replace(
    /\\'((?:Proxy-)?Authorization|X-API-Key|(?:Set-)?Cookie)\\'\s*[:=]\s*\\'(?:\\\\|\\[^'\\]|[^'\\])*\\'/gi,
    "\\'$1\\': \\'[REDACTED]\\'"
  )
  result = result.replace(
    /(["']?)((?:Proxy-)?Authorization|X-API-Key|(?:Set-)?Cookie)\1\s*[:=]\s*(["'])(?:\\.|(?!\3)[^\\])*\3/gi,
    (_m, keyQuote, key, valQuote) => `${keyQuote}${key}${keyQuote}: ${valQuote}[REDACTED]${valQuote}`
  )
  result = result.replace(
    /\b((?:Proxy-)?Authorization|X-API-Key)\s*[:=](?!\s*\\?["']?\[REDACTED)\s*(?:(?:Bearer|Basic|Token|Api-?Key|Digest|AWS4-HMAC-SHA256|Mutual|HOBA)\s+)?(?:[A-Za-z0-9._-]+=(?:"[^"\r\n]*"|[^\s,;'"`\r\n]+(?:;[A-Za-z0-9_-]+)*)|[^\s,;'"`\r\n]+)(?:\s*,\s*[A-Za-z0-9._-]+=(?:"[^"\r\n]*"|[^\s,;'"`\r\n]+(?:;[A-Za-z0-9_-]+)*))*/gi,
    '$1: [REDACTED]'
  )
  result = result.replace(
    /\b((?:Set-)?Cookie)\s*[:=](?!\s*\\?["']?\[REDACTED)\s*[^}\r\n]+/gi,
    '$1: [REDACTED]'
  )
  result = result.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')

  return result
}

function redactError(error, secrets = []) {
  if (error instanceof AggregateError) {
    const inner = error.errors.map((item) => redactError(item, secrets)).join('; ')
    const base = redactText(error.message || error.name || 'AggregateError', secrets)
    return inner ? `${base} (${inner})` : base
  }
  if (error instanceof Error) {
    return redactText(error.stack ? `${error.name}: ${error.message}` : error.message || error.name, secrets)
  }
  return redactText(error, secrets)
}

export { redactError, redactText }
