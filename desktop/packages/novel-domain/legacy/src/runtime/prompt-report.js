/**
 * Prompt 编排的可观测报告。
 *
 * 报告只承载**审计信息**（区块 id、类型、来源、理由、hash、token 估算、入选与否），
 * 不含任何区块正文——因此可以安全地落盘、回传或展示给作者。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/prompt_report.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）
 * ------------------------------------------
 *
 * - **`copy.deepcopy`**：用 {@link deepCopy} 复刻（JSON 形状的常用子集）。
 * - **`{"excluded_reason": ...} if section.get("excluded_reason") else {}`**：
 *   Python 的假值包括 `""`、`0`、`[]`，本移植用 {@link pyTruthy} 保持同等判断，
 *   避免 JS 把 `""` / `0` / `[]` 当成真值而多出一个空字段。
 * - **`dict.get(k, default)`**：只在键**不存在**时才用缺省值（与 JS `??` 不同，
 *   后者会把显式 `null` 一并替换），因此取值处一律走 `Object.hasOwn` 判定。
 * - **`str()` / f-string 插值**：Python 对字符串给原文、对容器给 `repr`
 *   （单引号、`True`/`False`、`None`）；本移植用 {@link pyStr} / {@link pyRepr}
 *   复刻到常见标量与容器，非可打印字符的转义细节（如 `\x00`）未逐一复刻。
 *   本函数在源实现里**没有任何调用点**（只有 `build_prompt_report` 被生产链路使用），
 *   移植保持一致：导出但不出现在 `__all__` 之外的行为。
 *
 * @module runtime/prompt-report
 */

import { formatFloat, formatInt } from '../lib/dsh.js'

/**
 * 判断值是否为映射（源实现的 `isinstance(x, dict)`）。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python 真值语义：`null` / `undefined` / `false` / `""` / `0` / `[]` / `{}` 为假。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 按 Python `bool(value)` 判定的结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 // NaN：Python 的 bool(nan) 为 True
  if (typeof value === 'bigint') return value !== 0n
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `dict.get(key, fallback)`：只在键不存在时用 fallback。
 * @param {Record<string, unknown>} object - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function getOr(object, key, fallback) {
  if (!isMapping(object)) return fallback
  return Object.hasOwn(object, key) ? object[key] : fallback
}

/**
 * `list(value)`：数组原样复制，其余（含缺省与 `None`）给空数组。
 * @param {unknown} value - 任意值。
 * @returns {unknown[]} 副本数组。
 */
function listOf(value) {
  return Array.isArray(value) ? [...value] : []
}

/**
 * JSON 形状的深拷贝（`copy.deepcopy` 的常用子集）。
 * @param {unknown} value - 任意值。
 * @returns {unknown} 独立副本；标量与函数原样返回。
 */
function deepCopy(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => deepCopy(item))
  if (value instanceof Date) return new Date(value.getTime())
  if (value instanceof Map) return new Map([...value.entries()].map(([k, v]) => [deepCopy(k), deepCopy(v)]))
  if (value instanceof Set) return new Set([...value.values()].map((item) => deepCopy(item)))
  /** @type {Record<string, unknown>} */
  const output = {}
  for (const [key, item] of Object.entries(value)) output[key] = deepCopy(item)
  return output
}

/**
 * 字符串的 Python `repr`：默认单引号，含 `'` 而不含 `"` 时改用双引号。
 * @param {string} value - 待渲染的字符串。
 * @returns {string} 带引号的字面量文本。
 */
function pyReprString(value) {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
    .replace(quote === "'" ? /'/g : /"/g, `\\${quote}`)
  return `${quote}${escaped}${quote}`
}

/**
 * Python `repr(value)` 的常用子集（标量、列表、字典）。
 * @param {unknown} value - 任意值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') return Number.isInteger(value) ? formatInt(value) : formatFloat(value)
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'string') return pyReprString(value)
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (isMapping(value)) {
    const body = Object.entries(value)
      .map(([key, item]) => `${pyReprString(key)}: ${pyRepr(item)}`)
      .join(', ')
    return `{${body}}`
  }
  return String(value)
}

/**
 * Python `str(value)` 的常用子集：字符串给原文，容器给 `repr`，`None` 给 `None`。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (typeof value === 'string') return value
  return pyRepr(value)
}

/**
 * 从 PromptEnvelope 提取不含正文的审计报告。
 *
 * 纯函数：输入不被修改（外传对象一律深拷贝），也不读时钟/随机数。
 * `sections` / `budget` / `tokenizer` / `risks` / `missing_dependencies` 缺省时
 * 按空容器处理，不会抛错。
 *
 * @param {Record<string, unknown>} envelope - PromptEnvelope（或任何同形对象）。
 * @returns {Record<string, unknown>} 报告：`{summary, sections, excluded, tokenizer, risks, missing_dependencies, context_hash, prompt_hash}`。
 */
export function buildPromptReport(envelope) {
  const source = isMapping(envelope) ? envelope : {}
  /** @type {Array<Record<string, unknown>>} */
  const sections = []
  for (const section of listOf(source.sections)) {
    const item = isMapping(section) ? section : {}
    /** @type {Record<string, unknown>} */
    const entry = {
      id: getOr(item, 'id', null),
      kind: getOr(item, 'kind', null),
      source: deepCopy(getOr(item, 'source', null)),
      reason: getOr(item, 'reason', null),
      hash: getOr(item, 'hash', getOr(item, 'content_hash', null)),
      estimated_tokens: getOr(item, 'estimated_tokens', 0),
      tier: getOr(item, 'tier', null),
      mandatory: Boolean(getOr(item, 'mandatory', false)),
      included: Boolean(getOr(item, 'included', false)),
    }
    if (pyTruthy(getOr(item, 'excluded_reason', null))) {
      entry.excluded_reason = item.excluded_reason
    }
    sections.push(entry)
  }
  const includedCount = sections.filter((section) => section.included).length
  const excludedCount = sections.length - includedCount
  const budgetRaw = getOr(source, 'budget', {})
  const budget = deepCopy(isMapping(budgetRaw) ? budgetRaw : {})
  const tokenizerRaw = getOr(source, 'tokenizer', {})
  return {
    summary: {
      included_count: includedCount,
      excluded_count: excludedCount,
      allocated_tokens: getOr(budget, 'allocated', 0),
      used_tokens: getOr(budget, 'used', 0),
      truncated: Boolean(getOr(budget, 'truncated', false)),
    },
    sections,
    excluded: sections.filter((section) => !section.included),
    tokenizer: deepCopy(isMapping(tokenizerRaw) ? tokenizerRaw : {}),
    risks: listOf(getOr(source, 'risks', [])),
    missing_dependencies: listOf(getOr(source, 'missing_dependencies', [])),
    context_hash: getOr(source, 'context_hash', null),
    prompt_hash: getOr(source, 'prompt_hash', null),
  }
}

/**
 * 输出适合作者快速查看的简洁报告文本。
 *
 * 逐行照抄源实现的排版（含全角冒号与顿号），行尾用 `\n` 连接、末尾不带换行。
 * 源实现里本函数没有调用点，移植保持一致；仅做函数名 camelCase 化。
 *
 * @param {Record<string, unknown>} report - {@link buildPromptReport} 的返回值。
 * @returns {string} 多行中文报告文本。
 */
export function formatPromptReport(report) {
  const source = isMapping(report) ? report : {}
  const summaryRaw = getOr(source, 'summary', {})
  const tokenizerRaw = getOr(source, 'tokenizer', {})
  const summary = isMapping(summaryRaw) ? summaryRaw : {}
  const tokenizer = isMapping(tokenizerRaw) ? tokenizerRaw : {}
  const allocatedRaw = getOr(summary, 'allocated_tokens', 0)
  const allocated = pyTruthy(allocatedRaw) ? allocatedRaw : '不限'
  const lines = [
    `Prompt 区块：入选 ${pyStr(getOr(summary, 'included_count', 0))}，排除 ${pyStr(getOr(summary, 'excluded_count', 0))}`,
    `Token：${pyStr(getOr(summary, 'used_tokens', 0))}/${pyStr(allocated)}`,
    `Tokenizer：${pyStr(getOr(tokenizer, 'backend', 'unknown'))}${pyTruthy(getOr(tokenizer, 'fallback', null)) ? '（fallback）' : ''}`,
  ]
  for (const sectionRaw of listOf(getOr(source, 'sections', []))) {
    const section = isMapping(sectionRaw) ? sectionRaw : {}
    const status = getOr(section, 'included', false) ? '入选' : '排除'
    lines.push(
      `- ${status} ${pyStr(getOr(section, 'id', null))} [${pyStr(getOr(section, 'estimated_tokens', 0))} tokens]：`
      + `${pyStr(getOr(section, 'reason', null))}；来源=${pyStr(getOr(section, 'source', null))}`,
    )
  }
  if (pyTruthy(getOr(source, 'risks', []))) {
    lines.push(`风险：${listOf(source.risks).map((item) => pyStr(item)).join('；')}`)
  }
  if (pyTruthy(getOr(source, 'missing_dependencies', []))) {
    lines.push(`缺失依赖：${listOf(source.missing_dependencies).map((item) => pyStr(item)).join('；')}`)
  }
  return lines.join('\n')
}
