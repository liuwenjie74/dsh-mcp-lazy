// SPDX-License-Identifier: LicenseRef-MITNC-1.0
const MINIFY_JSON_MIN_LENGTH = 128

function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF
}

function isLowSurrogate(code) {
  return code >= 0xDC00 && code <= 0xDFFF
}

function alignHeadEnd(text, end) {
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    return end - 1
  }
  return end
}

function alignTailStart(text, start) {
  if (start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start))) {
    return start + 1
  }
  return start
}

function formatOmittedMarker(omitted) {
  return `\n... [已省略 ${omitted} 个字符] ...\n`
}

function minifyJsonIfApplicable(text) {
  if (typeof text !== 'string' || text.length < MINIFY_JSON_MIN_LENGTH) return text
  const trimmed = text.trim()
  const isObject = trimmed.startsWith('{') && trimmed.endsWith('}')
  const isArray = trimmed.startsWith('[') && trimmed.endsWith(']')
  if (!isObject && !isArray) return text
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== 'object') return text
    const minified = JSON.stringify(parsed)
    return minified.length < text.length ? minified : text
  } catch {
    return text
  }
}

/**
 * 在总长度不超过 maxResultChars 的前提下按 7:2 保留头尾，并对齐 UTF-16 代理对边界。
 */
function truncateResultText(text, maxResultChars) {
  if (!Number.isInteger(maxResultChars) || maxResultChars <= 0 || typeof text !== 'string' || text.length <= maxResultChars) {
    return text
  }
  // 将省略标记的最大可能长度计入总预算，避免小上限截断后反膨胀。
  const maxMarkerLen = formatOmittedMarker(text.length).length
  const contentBudget = maxResultChars - maxMarkerLen
  if (contentBudget <= 0) {
    return text.slice(0, alignHeadEnd(text, maxResultChars))
  }
  const rawHead = Math.floor((contentBudget * 7) / 9)
  const rawTail = contentBudget - rawHead
  const headEnd = alignHeadEnd(text, rawHead)
  const tailStart = alignTailStart(text, text.length - rawTail)
  if (headEnd >= tailStart) return text
  const omitted = tailStart - headEnd
  return `${text.slice(0, headEnd)}${formatOmittedMarker(omitted)}${text.slice(tailStart)}`
}

function optimizeResultText(text, { minifyJsonResult = true, maxResultChars = 0 } = {}) {
  const minified = minifyJsonResult ? minifyJsonIfApplicable(text) : text
  return truncateResultText(minified, maxResultChars)
}

export { MINIFY_JSON_MIN_LENGTH, minifyJsonIfApplicable, optimizeResultText, truncateResultText }
