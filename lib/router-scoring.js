// SPDX-License-Identifier: LicenseRef-MITNC-1.0
const CJK_RUN = /\p{Script=Han}+/gu
const LATIN_RUN = /[a-z0-9][a-z0-9_-]*/gi
const TOKEN_SPLIT = /[^\p{L}\p{N}_-]+/u
const MAX_TOOL_NAME_SCORE = 32
const MAX_DESCRIPTION_SCORE = 12
const MAX_AVAILABLE_SUMMARY = 20

function canonicalText(value) {
  return String(value ?? '').normalize('NFKC')
}

function normalized(value) {
  return canonicalText(value).toLowerCase()
}

/**
 * 提取普通词元与连续 CJK 2-gram（含首尾单字低权兜底），
 * 无需第三方分词库即可匹配中文自然语言查询。
 */
function extractQueryTokens(needle) {
  const tokens = []
  const fallbackChars = []
  const rawParts = needle.split(TOKEN_SPLIT).filter(Boolean)

  for (const part of rawParts) {
    if (!/^[a-z0-9]$/i.test(part) || needle.length === 1) {
      tokens.push(part)
    }
    const latinRuns = part.match(LATIN_RUN)
    if (latinRuns) {
      for (const rawRun of latinRuns) {
        const run = rawRun.toLowerCase()
        if (run.length >= 2 || needle.length === 1) tokens.push(run)
        else fallbackChars.push(run)
        // 同步拆分 _ / - 连接的复合标识符（如 create-pull-request / list_issues），过滤单字符噪声。
        if (run.includes('_') || run.includes('-')) {
          for (const sub of run.split(/[_-]+/)) {
            if (sub.length >= 2 && sub !== run) tokens.push(sub)
          }
        }
      }
    }
    const cjkRuns = part.match(CJK_RUN)
    if (!cjkRuns) continue
    for (const run of cjkRuns) {
      if (run.length === 1) {
        tokens.push(run)
        continue
      }
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.push(run.slice(i, i + 2))
      }
      fallbackChars.push(run[0])
      if (run[run.length - 1] !== run[0]) fallbackChars.push(run[run.length - 1])
    }
  }

  return {
    terms: [...new Set(tokens)],
    fallbackChars: [...new Set(fallbackChars)]
  }
}

function scoreField(value, needle, terms, fallbackChars, weights) {
  if (!value) return 0
  let score = 0
  if (value === needle && weights.exact) score += weights.exact
  else if (needle.length >= 2 && value.includes(needle)) score += weights.phrase
  for (const term of terms) {
    if (value.includes(term)) score += weights.term
  }
  if (score === 0 && fallbackChars.length > 0) {
    for (const ch of fallbackChars) {
      if (value.includes(ch)) score += weights.fallback
    }
  }
  return score
}

function scoreEntry(query, entry) {
  const needle = normalized(query).trim()
  if (!needle) return 0
  const { terms, fallbackChars } = extractQueryTokens(needle)

  // 1. serverName 权重最高
  let total = scoreField(
    normalized(entry.serverName),
    needle,
    terms,
    fallbackChars,
    { exact: 100, phrase: 40, term: 8, fallback: 0.5 }
  )

  // 2. routingHints 支持双向包含（hint 包含查询词，或查询句包含整个 hint）
  for (const rawHint of entry.routingHints ?? []) {
    const hint = normalized(rawHint).trim()
    if (!hint) continue
    if (hint === needle) {
      total += 60
      continue
    }
    if (hint.length >= 2 && (hint.includes(needle) || needle.includes(hint))) {
      total += 24
    }
    for (const term of terms) {
      if (term.length >= 2 && (hint.includes(term) || term.includes(hint))) {
        total += 6
      }
    }
  }

  // 3. 工具名（剥离 mcp__<serverName>__ 前缀）与工具描述分层计分，并各自封顶，避免大服噪声淹没小服精确匹配
  const serverPrefix = `mcp__${normalized(entry.serverName)}__`
  let toolNameScore = 0
  let descriptionScore = 0
  for (const tool of entry.getCatalog()) {
    const fullToolName = normalized(tool.name)
    const rawToolName = fullToolName.startsWith(serverPrefix)
      ? fullToolName.slice(serverPrefix.length)
      : fullToolName
    const toolDesc = normalized(tool.description ?? '')
    if (toolNameScore < MAX_TOOL_NAME_SCORE) {
      toolNameScore += scoreField(rawToolName, needle, terms, fallbackChars, { exact: 0, phrase: 12, term: 4, fallback: 0.25 })
    }
    if (descriptionScore < MAX_DESCRIPTION_SCORE) {
      descriptionScore += scoreField(toolDesc, needle, terms, fallbackChars, { exact: 0, phrase: 4, term: 1, fallback: 0.2 })
    }
  }
  total += Math.min(toolNameScore, MAX_TOOL_NAME_SCORE)
  total += Math.min(descriptionScore, MAX_DESCRIPTION_SCORE)
  return total
}

function selectRoute(entries, { query, serverName } = {}) {
  const sorted = [...entries].sort((left, right) => left.serverName.localeCompare(right.serverName))
  if (serverName) {
    const matched = sorted.find((item) => item.serverName === serverName)
    return {
      entry: matched,
      candidates: [],
      available: sorted,
      ...(matched === undefined ? { invalidServerName: serverName } : {})
    }
  }

  const trimmedQuery = canonicalText(query).trim()
  if (!trimmedQuery) {
    return { entry: undefined, candidates: [], available: sorted }
  }

  // 非贪婪且禁止跨越连续 __，确保 mcp__foo__bar__baz 准确提取 foo；未命中任何已注册服务器时回退常规词法打分。
  const prefixes = [...new Set([...trimmedQuery.matchAll(/mcp__((?:(?!__)[a-z0-9_-]){1,32})__/gi)].map((match) => match[1]))]
  if (prefixes.length > 0) {
    const matched = new Map()
    for (const prefix of prefixes) {
      const exact = sorted.find((item) => item.serverName === prefix)
      if (exact !== undefined) {
        matched.set(exact.serverName, exact)
        continue
      }
      for (const item of sorted) {
        if (normalized(item.serverName) === normalized(prefix)) {
          matched.set(item.serverName, item)
        }
      }
    }
    const matchedEntries = [...matched.values()].sort((left, right) => left.serverName.localeCompare(right.serverName))
    if (matchedEntries.length > 0) {
      return {
        entry: matchedEntries.length === 1 ? matchedEntries[0] : undefined,
        candidates: matchedEntries.length === 1 ? [] : matchedEntries.slice(0, 5),
        available: sorted
      }
    }
  }

  const ranked = sorted
    .map((entry) => ({ entry, score: scoreEntry(trimmedQuery, entry) }))
    .sort((a, b) => b.score - a.score || a.entry.serverName.localeCompare(b.entry.serverName))
  const top = ranked[0]?.score ?? 0
  const candidates = ranked.filter((item) => item.score === top && top > 0).map((item) => item.entry)
  return {
    entry: candidates.length === 1 ? candidates[0] : undefined,
    candidates: candidates.slice(0, 5),
    available: sorted
  }
}

function formatEntryWithHints(entry) {
  const hints = (entry.routingHints ?? []).slice(0, 3)
  return hints.length > 0
    ? `${entry.serverName}（提示：${hints.join('、')}）`
    : entry.serverName
}

function candidateSummary(candidates, available = [], { invalidServerName, query } = {}) {
  if (candidates.length > 0) {
    const names = candidates.map(formatEntryWithHints)
    return `匹配到多个 MCP 服务器，请提供更具体的查询或指定 serverName：${names.join('、')}。`
  }

  const listed = available.slice(0, MAX_AVAILABLE_SUMMARY).map(formatEntryWithHints)
  const suffix = available.length > MAX_AVAILABLE_SUMMARY ? ` 等共 ${available.length} 个` : ''
  const availableText = listed.length > 0
    ? `当前可用 MCP 服务器：${listed.join('、')}${suffix}。`
    : '当前没有已接管的可用 MCP 服务器。'

  if (invalidServerName) {
    return `未找到名为 "${invalidServerName}" 的 MCP 服务器。${availableText}`
  }
  if (!canonicalText(query).trim()) {
    return availableText
  }
  return `未找到匹配的 MCP 服务器。请提供更具体的查询，或指定 serverName。${availableText}`
}

function stripServerPrefix(serverName, toolName) {
  const prefix = `mcp__${serverName}__`
  return toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName
}

function selectServerTools(serverEntry, { query, toolNames, topK, all, defaultLimit = 8 } = {}) {
  const serverName = serverEntry?.serverName ?? ''
  const catalog = [...(serverEntry?.getCatalog?.() ?? [])]
  if (catalog.length === 0) {
    return { selected: [], remaining: [], mode: 'all', unknownToolNames: [] }
  }

  if (Array.isArray(toolNames) && toolNames.length > 0) {
    const selected = []
    const selectedNames = new Set()
    const unknownToolNames = []
    for (const rawTarget of toolNames) {
      if (typeof rawTarget !== 'string') continue
      const target = rawTarget.trim()
      if (!target) continue
      const matched = catalog.find((tool) => (
        tool.name === target || stripServerPrefix(serverName, tool.name) === target
      ))
      if (matched === undefined) {
        unknownToolNames.push(target)
        continue
      }
      if (!selectedNames.has(matched.name)) {
        selectedNames.add(matched.name)
        selected.push(matched)
      }
    }
    const remaining = catalog.filter((tool) => !selectedNames.has(tool.name))
    return { selected, remaining, mode: 'explicit', unknownToolNames }
  }

  const effectiveLimit = Number.isInteger(topK) && topK > 0
    ? topK
    : (Number.isInteger(defaultLimit) && defaultLimit >= 0 ? defaultLimit : 8)

  if (all === true || effectiveLimit === 0 || catalog.length <= effectiveLimit) {
    return { selected: catalog, remaining: [], mode: 'all', unknownToolNames: [] }
  }

  const lowerPrefix = `mcp__${normalized(serverName)}__`
  const rawNeedle = normalized(query).trim()
  const strippedNeedle = serverName && rawNeedle ? rawNeedle.replaceAll(lowerPrefix, '').trim() : rawNeedle
  const needle = strippedNeedle || rawNeedle
  const { terms, fallbackChars } = needle ? extractQueryTokens(needle) : { terms: [], fallbackChars: [] }

  const ranked = catalog.map((tool) => {
    const shortName = stripServerPrefix(serverName, tool.name)
    const fullLower = normalized(tool.name)
    const rawLower = fullLower.startsWith(lowerPrefix) ? fullLower.slice(lowerPrefix.length) : fullLower
    const descLower = normalized(tool.description ?? '')
    let score = 0
    if (needle) {
      score += scoreField(rawLower, needle, terms, fallbackChars, { exact: 40, phrase: 18, term: 6, fallback: 0.5 })
      score += scoreField(descLower, needle, terms, fallbackChars, { exact: 0, phrase: 6, term: 2, fallback: 0.25 })
    }
    return { tool, shortName, score }
  }).sort((left, right) => right.score - left.score || left.shortName.localeCompare(right.shortName))

  return {
    selected: ranked.slice(0, effectiveLimit).map((item) => item.tool),
    remaining: ranked.slice(effectiveLimit).map((item) => item.tool),
    mode: 'top-k',
    unknownToolNames: []
  }
}

export {
  candidateSummary,
  canonicalText,
  extractQueryTokens,
  normalized,
  scoreEntry,
  selectRoute,
  selectServerTools,
  stripServerPrefix
}
