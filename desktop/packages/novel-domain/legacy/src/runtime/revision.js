/**
 * 基于审阅报告的定向修订请求与结果校验。
 *
 * 两条契约：
 *
 * - {@link buildRevisionRequest} **不覆盖原文**，而是把原文摘要钉进请求里
 *   （`original_text_hash`），并给出自己的 `request_hash` 供留档比对；
 * - {@link validateRevisionResult} 校验修订结果仍携带原文身份，且没有删掉锁定事实。
 *
 * 移植说明：
 * - `_hash_text` 就是同目录 `./hashing.js` 的 `sha256Text`（**带** `sha256:` 前缀），
 *   不能换成 `lib/hashing.js` 的裸十六进制版本。
 * - `_hash_object` 用 `json.dumps(value, ensure_ascii=False, sort_keys=True,
 *   separators=(",", ":"))` 的规范形式。这里**不能**从 `../lib/dsh.js` 取
 *   `canonicalJson`：该名字在 barrel 里与 `json.js` 的同名导出冲突（ESM 会直接报
 *   `conflicting star exports`），因此改用等价的 `jsonDumps` 选项显式表达。
 * - Python 的 `value not in result` / `str(item)` 用深度比较与 `pyText` 复刻：
 *   `target_ranges` 是对象数组，按引用去重会让重复项留下来。
 *
 * @module runtime/revision
 */

import { jsonDumps } from '../lib/dsh.js'
import { sha256Text as _hashText } from './hashing.js'

/**
 * 源实现的 `__all__` 等价清单（源文件未声明 `__all__`，此处列出公开导出）。
 * @type {string[]}
 */
export const __all__ = ['build_revision_request', 'validate_revision_result']

/**
 * 规范 JSON 文本（`ensure_ascii=False, sort_keys=True, separators=(",", ":")`）。
 * @param {unknown} value - 任意值。
 * @returns {string} 规范 JSON 文本。
 */
function canonicalText(value) {
  return jsonDumps(value, { sortKeys: true, indent: null, separators: [',', ':'] })
}

/**
 * 对象的规范摘要（带 `sha256:` 前缀）。
 * @param {unknown} value - 任意值。
 * @returns {string} `sha256:<64 位小写十六进制>`。
 */
function hashObject(value) {
  return _hashText(canonicalText(value))
}

/**
 * Python `==` 的近似深度比较（只覆盖 JSON 形状的值）。
 * @param {unknown} left - 左值。
 * @param {unknown} right - 右值。
 * @returns {boolean} 按 Python 语义相等时为 true。
 */
function pyEquals(left, right) {
  if (left === right) return true
  if (typeof left === 'number' && typeof right === 'number') return false // NaN
  if (typeof left === 'boolean' || typeof right === 'boolean') {
    if (typeof left === 'number' || typeof right === 'number') {
      return Number(left) === Number(right)
    }
    return false
  }
  if (left === null || left === undefined || right === null || right === undefined) return false
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((item, index) => pyEquals(item, right[index]))
  }
  if (isMapping(left) && isMapping(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => Object.hasOwn(right, key) && pyEquals(left[key], right[key]))
  }
  return false
}

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义（`""` / `0` / `null` / `[]` / `{}` 为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` 的等价渲染（锁定事实要逐字进入请求，不能让 `None` 变成 `null`）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式（`None` → `None`，`true` → `True`）。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return value
  return String(value)
}

/**
 * 按 Python 的 `in` 语义去重（保留首次出现的顺序，用 `==` 比较）。
 * @param {unknown[]} values - 待去重的值。
 * @returns {unknown[]} 去重后的列表。
 */
function unique(values) {
  const result = []
  for (const value of values) {
    if (!result.some((item) => pyEquals(item, value))) result.push(value)
  }
  return result
}

/**
 * 构造不覆盖原文的修订请求，并固化原文 hash。
 *
 * @param {unknown} originalText - 原文（非字符串按 Python 的 `str` 语义处理）。
 * @param {unknown} reviewReport - 审阅报告；非对象按空报告处理（`hard_failures` /
 *   `soft_findings` 之外的字段被忽略）。
 * @param {object} [options] - 选项。
 * @param {string[]|null} [options.lockedFacts=null] - 锁定事实；空白项被丢弃。
 * @param {Array<{start: number, end: number}>|null} [options.lockedRanges=null] - 锁定的
 *   文本范围；给空数组时回落到从 `findings` 提取的 `range`。
 * @param {string} [options.reason=''] - 修订目的（非空时作为第一条指令）。
 * @returns {{version: number, original_text_hash: string, finding_ids: unknown[],
 *   target_ranges: unknown[], locked_facts: string[], instructions: string[], reason: string,
 *   request_hash: string}} 修订请求。
 * @remarks 纯函数：不读盘、不写盘、不读时钟、不含随机。`request_hash` 是**除去自身**
 *   的请求内容的规范摘要。
 */
export function buildRevisionRequest(originalText, reviewReport, options = {}) {
  const lockedFacts = options.lockedFacts === undefined ? null : options.lockedFacts
  const lockedRanges = options.lockedRanges === undefined ? null : options.lockedRanges
  const reason = options.reason === undefined ? '' : options.reason
  const report = isMapping(reviewReport) ? reviewReport : {}
  const findings = [
    ...(Array.isArray(report.hard_failures) ? report.hard_failures : []),
    ...(Array.isArray(report.soft_findings) ? report.soft_findings : []),
  ]
  const findingIds = unique(findings
    .filter((item) => isMapping(item))
    .map((item) => (Object.hasOwn(item, 'id')
      ? item.id
      : (Object.hasOwn(item, 'code') ? item.code : 'unknown'))))
  let targetRanges = Array.isArray(lockedRanges) && lockedRanges.length > 0 ? [...lockedRanges] : []
  if (targetRanges.length === 0) {
    targetRanges = findings
      .filter((item) => isMapping(item) && item.range)
      .map((item) => item.range)
  }
  targetRanges = unique(targetRanges)
  const facts = unique((Array.isArray(lockedFacts) ? lockedFacts : [])
    .map((item) => pyText(item))
    .filter((item) => item.trim() !== ''))
  const instructions = []
  for (const item of findings) {
    if (!isMapping(item)) continue
    const suggestion = pyTruthy(item.suggestion)
      ? item.suggestion
      : (pyTruthy(item.message) ? item.message : '处理该审阅发现。')
    const code = Object.hasOwn(item, 'code') ? item.code : 'finding'
    instructions.push(`[${pyText(code)}] ${pyText(suggestion)}`)
  }
  if (pyTruthy(reason)) {
    instructions.unshift(`修订目的：${pyText(reason)}`)
  }
  const request = {
    version: 1,
    original_text_hash: _hashText(pyText(originalText)),
    finding_ids: findingIds,
    target_ranges: targetRanges,
    locked_facts: facts,
    instructions,
    reason,
  }
  request.request_hash = hashObject(request)
  return request
}

/**
 * 校验修订仍携带原文身份，并未删除锁定事实。
 *
 * @param {unknown} request - {@link buildRevisionRequest} 的产物（非对象判为缺 hash）。
 * @param {unknown} revisedText - 修订后的正文（`null` 按空串处理）。
 * @param {object} [options] - 选项。
 * @param {string|null} [options.expectedOriginalText=null] - 期望的原文；给定时比对原文摘要。
 * @returns {{ok: boolean, errors: {code: string, message: string}[],
 *   original_text_hash: unknown, revised_text_hash: string}} 校验结果。
 *   `code` ∈ `missing_original_hash` / `original_hash_mismatch` / `locked_fact_missing`。
 * @remarks 纯函数：只比较文本与摘要，不读盘。`ok === false` 当且仅当 `errors` 非空；
 *   `revised_text_hash` 是修订结果的**带前缀**摘要（总是给出）。
 *   源实现里 `locked_facts` 是"可迭代即可"，本移植只接受数组（非数组按空处理）。
 */
export function validateRevisionResult(request, revisedText, options = {}) {
  const expectedOriginalText = options.expectedOriginalText === undefined
    ? null
    : options.expectedOriginalText
  const errors = []
  const originalHash = isMapping(request) ? request.original_text_hash : undefined
  if (!isMapping(request) || !String(originalHash === undefined ? '' : originalHash).startsWith('sha256:')) {
    errors.push({ code: 'missing_original_hash', message: '修订请求缺少原文 hash。' })
  } else if (expectedOriginalText !== null) {
    const expectedHash = _hashText(pyText(expectedOriginalText))
    if (originalHash !== expectedHash) {
      errors.push({ code: 'original_hash_mismatch', message: '修订请求的原文 hash 与输入原文不一致。' })
    }
  }

  const text = pyTruthy(revisedText) ? pyText(revisedText) : ''
  const lockedFacts = isMapping(request) && Array.isArray(request.locked_facts) ? request.locked_facts : []
  for (const fact of lockedFacts) {
    if (!text.includes(pyText(fact))) {
      errors.push({ code: 'locked_fact_missing', message: `修订结果缺少锁定事实：${pyText(fact)}` })
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    original_text_hash: isMapping(request)
      ? (request.original_text_hash === undefined ? null : request.original_text_hash)
      : null,
    revised_text_hash: _hashText(text),
  }
}
