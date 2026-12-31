// SPDX-License-Identifier: LicenseRef-MITNC-1.0
const MINIFY_JSON_MIN_LENGTH = 128
const MAX_UNFORMATTED_JSON_PARSE_LENGTH = 262144
const JSON_WHITESPACE_HINT_RE = /[\r\n\t]|[:,{[] |\s[}\]]/
const FENCED_JSON_RE = /^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/i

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

function formatOmittedBlocksMarker(count, omittedChars) {
  return `... [已省略其余 ${count} 个文本块，共 ${omittedChars} 个字符] ...`
}

function minifyRawJson(text, { skipParseIfUnformattedOver = 0 } = {}) {
  if (typeof text !== 'string' || text.length < MINIFY_JSON_MIN_LENGTH) return text
  const trimmed = text.trim()
  const isObject = trimmed.startsWith('{') && trimmed.endsWith('}')
  const isArray = trimmed.startsWith('[') && trimmed.endsWith(']')
  if (!isObject && !isArray) return text
  // 快路径：无首尾空白且无格式化空白特征的紧凑 JSON 跳过 JSON.parse，避免大文本无效解析开销。
  if (trimmed.length === text.length && !JSON_WHITESPACE_HINT_RE.test(text)) return text
  if (skipParseIfUnformattedOver > 0 && text.length > skipParseIfUnformattedOver && !/[\r\n\t]/.test(text)) {
    return text
  }
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== 'object') return text
    const minified = JSON.stringify(parsed)
    return minified.length < text.length ? minified : text
  } catch {
    return text
  }
}

function minifyJsonIfApplicable(text, options = {}) {
  if (typeof text !== 'string' || text.length < MINIFY_JSON_MIN_LENGTH) return text
  const trimmed = text.trim()
  const isObject = trimmed.startsWith('{') && trimmed.endsWith('}')
  const isArray = trimmed.startsWith('[') && trimmed.endsWith(']')
  if (isObject || isArray) {
    return minifyRawJson(text, options)
  }
  // 仅处理单块纯 ```json ... ``` Markdown 围栏，保持围栏语义不变并去除内部缩进换行。
  const fenceMatch = FENCED_JSON_RE.exec(trimmed)
  if (fenceMatch && !fenceMatch[1].includes('```')) {
    const inner = fenceMatch[1]
    const minifiedInner = minifyRawJson(inner, options)
    if (minifiedInner !== inner) {
      const candidate = `\`\`\`json\n${minifiedInner}\n\`\`\``
      return candidate.length < text.length ? candidate : text
    }
  }
  return text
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

/**
 * 按 UTF-16 代理对安全边界截断 description，结果长度严格 <= maxDescriptionChars。
 */
function truncateDescription(text, maxDescriptionChars) {
  if (!Number.isInteger(maxDescriptionChars) || maxDescriptionChars <= 0 || typeof text !== 'string' || text.length <= maxDescriptionChars) {
    return text
  }
  if (maxDescriptionChars === 1) {
    return text.slice(0, alignHeadEnd(text, 1))
  }
  const end = alignHeadEnd(text, maxDescriptionChars - 1)
  return `${text.slice(0, end)}…`
}

function optimizeResultText(text, { minifyJsonResult = true, maxResultChars = 0 } = {}) {
  const skipParseIfUnformattedOver = Number.isInteger(maxResultChars) && maxResultChars > 0
    ? Math.max(maxResultChars * 8, MAX_UNFORMATTED_JSON_PARSE_LENGTH)
    : 0
  const minified = minifyJsonResult ? minifyJsonIfApplicable(text, { skipParseIfUnformattedOver }) : text
  return truncateResultText(minified, maxResultChars)
}

function isTextContentBlock(block) {
  return Boolean(block && typeof block === 'object' && !Array.isArray(block) && block.type === 'text' && typeof block.text === 'string')
}

/**
 * 对 MCP 返回的 content 数组按跨 text block 共享总字符预算执行瘦身，保留全部非文本块。
 */
function optimizeContentBlocks(content, { minifyJsonResult = true, maxResultChars = 0 } = {}) {
  if (!Array.isArray(content)) return { content, changed: false }
  const textIndices = []
  for (let i = 0; i < content.length; i += 1) {
    if (isTextContentBlock(content[i])) textIndices.push(i)
  }
  if (textIndices.length === 0) return { content, changed: false }
  if (textIndices.length === 1) {
    const idx = textIndices[0]
    const original = content[idx].text
    const nextText = optimizeResultText(original, { minifyJsonResult, maxResultChars })
    if (nextText === original) return { content, changed: false }
    const nextContent = [...content]
    nextContent[idx] = { ...content[idx], text: nextText }
    return { content: nextContent, changed: true }
  }

  const hasBudget = Number.isInteger(maxResultChars) && maxResultChars > 0
  const skipParseIfUnformattedOver = hasBudget
    ? Math.max(maxResultChars * 8, MAX_UNFORMATTED_JSON_PARSE_LENGTH)
    : 0
  const minifiedTexts = textIndices.map((idx) => (
    minifyJsonResult
      ? minifyJsonIfApplicable(content[idx].text, { skipParseIfUnformattedOver })
      : content[idx].text
  ))

  let totalTextChars = 0
  for (const text of minifiedTexts) totalTextChars += text.length

  if (!hasBudget || totalTextChars <= maxResultChars) {
    let changed = false
    const nextContent = [...content]
    for (let k = 0; k < textIndices.length; k += 1) {
      const idx = textIndices[k]
      if (minifiedTexts[k] !== content[idx].text) {
        changed = true
        nextContent[idx] = { ...content[idx], text: minifiedTexts[k] }
      }
    }
    return { content: changed ? nextContent : content, changed }
  }

  // 预计算后缀字符总数，用于在总预算耗尽时将剩余尾块折叠为单行省略提示。
  const suffixChars = new Array(textIndices.length + 1).fill(0)
  for (let k = textIndices.length - 1; k >= 0; k -= 1) {
    suffixChars[k] = suffixChars[k + 1] + minifiedTexts[k].length
  }

  const nextContent = []
  let remainingBudget = maxResultChars
  let textOrdinal = 0
  let omittedTrailing = false

  for (let i = 0; i < content.length; i += 1) {
    const block = content[i]
    if (!isTextContentBlock(block)) {
      nextContent.push(block)
      continue
    }
    const k = textOrdinal
    textOrdinal += 1
    if (omittedTrailing) continue

    const text = minifiedTexts[k]
    const trailingBlocks = textIndices.length - 1 - k
    const trailingChars = suffixChars[k + 1]

    if (text.length < remainingBudget || (text.length === remainingBudget && trailingBlocks === 0)) {
      nextContent.push(text === block.text ? block : { ...block, text })
      remainingBudget -= text.length
      continue
    }

    if (trailingBlocks === 0) {
      if (remainingBudget > 0) {
        const truncated = truncateResultText(text, remainingBudget)
        nextContent.push({ ...block, text: truncated })
        remainingBudget = 0
      }
      continue
    }

    const foldNote = formatOmittedBlocksMarker(trailingBlocks, trailingChars)
    if (remainingBudget > foldNote.length) {
      const currentBudget = remainingBudget - foldNote.length
      nextContent.push({ ...block, text: truncateResultText(text, currentBudget) })
      nextContent.push({ type: 'text', text: foldNote })
    } else if (remainingBudget > 0) {
      nextContent.push({ ...block, text: truncateResultText(text, remainingBudget) })
    }
    remainingBudget = 0
    omittedTrailing = true
  }

  return { content: nextContent, changed: true }
}

export {
  MINIFY_JSON_MIN_LENGTH,
  minifyJsonIfApplicable,
  optimizeContentBlocks,
  optimizeResultText,
  truncateDescription,
  truncateResultText
}
