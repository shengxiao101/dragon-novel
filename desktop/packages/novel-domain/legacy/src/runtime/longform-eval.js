/**
 * Deterministic 10/50/200 chapter regression harness (eval-only).
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/longform_eval.py`。
 *
 * 与源实现逐条一致的行为要点：
 * - `case.json` 用**纯 utf-8** 读取（不剥 BOM，与 `delta.py` / `generation_eval.py`
 *   的 `utf-8-sig` 不同）；读不了或不是合法 JSON → `LONGFORM_CASE_INVALID: <case_dir>`；
 * - 六个必填键缺失 → `LONGFORM_CASE_MISSING: <逗号连接的键名>`（键名按 UTF-8 码点序排序）；
 * - `summary_ranges` 必须**恰好**覆盖 1..chapter_count；`start < 1` 或 `end < start` → 直接 False；
 * - 夹具**只读**：本模块不写任何文件。
 *
 * 跨批次协作者三个，都按 `runtime/commit.js` 的既有约定惰性解析同目录模块，并暴露
 * `dependencies` 注入点（键 `compileContext` / `auditLongArcs` / `reviewContinuity`）。
 * 注入的替身一律是**归一化签名**：`compileContext(root, request)`、
 * `auditLongArcs(threads, options)`、`reviewContinuity(text, facts)`——与源实现的调用点逐字对应。
 *
 * @module runtime/longform-eval
 */

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { errorMessage } from '../lib/dsh.js'

/** 跨批次模块的相对 specifier。 */
export const COMPILER_SPECIFIER = './compiler.js'
/** 长线审计模块的相对 specifier。 */
export const LONG_ARC_SPECIFIER = './long-arc.js'
/** 连续性审查模块的相对 specifier。 */
export const CONTINUITY_REVIEW_SPECIFIER = './continuity-review.js'

/** 跨批次协作者缺失时的稳定诊断码。 */
export const LONGFORM_EVAL_DEPENDENCY_MISSING = 'LONGFORM_EVAL_DEPENDENCY_MISSING'

/**
 * 长线夹具不合法（源实现 `class LongformCaseError(ValueError): pass`）。
 *
 * 源实现只 `raise` 三种固定文案，不携带额外信息；本移植照抄文案，并把 `code`
 * 设为类名以便上层寻址。
 *
 * @extends Error
 */
export class LongformCaseError extends Error {
  /**
   * @param {string} message - 中文/英文诊断文案，逐字符照抄源实现。
   */
  constructor(message) {
    super(message)
    this.name = 'LongformCaseError'
    this.code = 'LongformCaseError'
  }
}

/**
 * 跨批次协作者无法加载时的**大声失败**（无 Python 对应物，见 `compiler-eval.js` 的同名类）。
 *
 * @extends Error
 */
export class LongformEvalDependencyError extends Error {
  /**
   * @param {string} code - 稳定诊断码。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文。
   */
  constructor(code, reason, details = {}) {
    super(`${code}: ${reason}`)
    this.name = 'LongformEvalDependencyError'
    this.code = code
    this.details = details
  }
}

const require = createRequire(import.meta.url)

/**
 * 跨批次协作者注入点。
 *
 * 三个键都必须提供**归一化签名**：
 * - `compileContext`: `(root, request) => packet`
 * - `auditLongArcs`: `(threads, {currentChapter, staleAfter, recentChapters, payoffWarningWindow}) => findings`
 * - `reviewContinuity`: `(text, facts) => {hard_failures: [{code, ...}]}`
 *
 * 生产运行时三者都保持 `null`（由惰性加载解析）；测试可临时替换为替身，替换后请复原。
 *
 * @type {{compileContext: Function|null, auditLongArcs: Function|null, reviewContinuity: Function|null}}
 */
export const dependencies = {
  compileContext: null,
  auditLongArcs: null,
  reviewContinuity: null,
}

/** 已加载的跨批次模块（按 specifier 记忆化）。 @type {Map<string, Record<string, unknown>>} */
const lazyModules = new Map()

/**
 * 惰性加载同目录模块。
 * @param {string} specifier - 相对 specifier。
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {LongformEvalDependencyError} 加载失败。
 */
function loadModule(specifier) {
  let loaded = lazyModules.get(specifier)
  if (loaded === undefined) {
    try {
      loaded = require(specifier)
    } catch (error) {
      throw new LongformEvalDependencyError(
        LONGFORM_EVAL_DEPENDENCY_MISSING,
        `依赖模块无法加载：${specifier}：${errorMessage(error)}`,
        { specifier, cause: error },
      )
    }
    lazyModules.set(specifier, loaded)
  }
  return loaded
}

/**
 * 取归一化的 `compileContext`。
 * @returns {Function} `(root, request) => packet`。
 * @throws {LongformEvalDependencyError} 注入点与惰性模块都取不到时。
 */
function compileContextFn() {
  if (typeof dependencies.compileContext === 'function') return dependencies.compileContext
  const candidate = loadModule(COMPILER_SPECIFIER).compile_context
  if (typeof candidate !== 'function') {
    throw new LongformEvalDependencyError(
      LONGFORM_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 compile_context：${COMPILER_SPECIFIER}`,
      { specifier: COMPILER_SPECIFIER },
    )
  }
  return candidate
}

/**
 * 取归一化的 `auditLongArcs`。
 * @returns {Function} `(threads, options) => findings`。
 * @throws {LongformEvalDependencyError} 注入点与惰性模块都取不到时。
 */
function auditLongArcsFn() {
  if (typeof dependencies.auditLongArcs === 'function') return dependencies.auditLongArcs
  // 命名注意：`long-arc.js`（G 批次）导出 camelCase `auditLongArcs`，不是 `audit_long_arcs`。
  const loaded = loadModule(LONG_ARC_SPECIFIER)
  const candidate = loaded.auditLongArcs ?? loaded.audit_long_arcs
  if (typeof candidate !== 'function') {
    throw new LongformEvalDependencyError(
      LONGFORM_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 audit_long_arcs：${LONG_ARC_SPECIFIER}`,
      { specifier: LONG_ARC_SPECIFIER },
    )
  }
  return (threads, options) => candidate(threads, {
    currentChapter: options.current_chapter,
    staleAfter: options.stale_after,
    recentChapters: options.recent_chapters,
    payoffWarningWindow: options.payoff_warning_window,
  })
}

/**
 * 取归一化的 `reviewContinuity`。
 * @returns {Function} `(text, facts) => report`。
 * @throws {LongformEvalDependencyError} 注入点与惰性模块都取不到时。
 */
function reviewContinuityFn() {
  if (typeof dependencies.reviewContinuity === 'function') return dependencies.reviewContinuity
  // 命名注意：`continuity-review.js`（G 批次）导出 camelCase `reviewContinuity`。
  const loaded = loadModule(CONTINUITY_REVIEW_SPECIFIER)
  const candidate = loaded.reviewContinuity ?? loaded.review_continuity
  if (typeof candidate !== 'function') {
    throw new LongformEvalDependencyError(
      LONGFORM_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 review_continuity：${CONTINUITY_REVIEW_SPECIFIER}`,
      { specifier: CONTINUITY_REVIEW_SPECIFIER },
    )
  }
  return candidate
}

/**
 * `isinstance(value, dict)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python `int(value)` 的常用类型等价：布尔按 0/1，整数原样，浮点截断，字符串按数字前缀。
 * @param {unknown} value - 任意值。
 * @returns {number} 整数（无法解析时按 Python 抛错的语义返回 `NaN`）。
 */
function pyInt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const match = /^[ \t]*([+-]?\d+)/u.exec(value)
    return match === null ? Number.NaN : Number.parseInt(match[1], 10)
  }
  return Number.NaN
}

/**
 * 按 UTF-8 码点序比较（等价 Python 的字符串排序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数 / 0 / 正数。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const diff = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/** `LONGFORM_CASE_INVALID` / 缺失键集合的稳定文案前缀（供上层断言）。 */
export const LONGFORM_CASE_INVALID = 'LONGFORM_CASE_INVALID'
/** 见 {@link LONGFORM_CASE_INVALID}。 */
export const LONGFORM_CASE_MISSING = 'LONGFORM_CASE_MISSING'

/**
 * `summary_ranges` 里某一段（或 `chapter_count`）不是有限数时的稳定诊断码。
 *
 * `end: 1e999` 经 `JSON.parse` 得到 `Infinity`，`for (chapter = start; chapter <= Infinity; ...)`
 * 是**死循环**，同时往 Set 里无限累加 → 进程挂死 + 内存耗尽。
 */
export const LONGFORM_RANGE_NOT_FINITE = 'LONGFORM_RANGE_NOT_FINITE'

/**
 * 单段区间跨度过大时的稳定诊断码（见 {@link MAX_RANGE_SPAN}）。
 */
export const LONGFORM_RANGE_TOO_LARGE = 'LONGFORM_RANGE_TOO_LARGE'

/**
 * 单段 `[start, end]` 允许的最大长度（元素个数）。
 *
 * `_rangesCover` 的实现是**按 end 逐章展开**（与源实现一致），所以区间长度直接决定时间与内存：
 * `end: 1e12` 实测挂死、`1e999 → Infinity` 死循环 + Set OOM。合法夹具的 `chapter_count`
 * 是 10 / 50 / 200 量级，1e6 已经比任何真实用例高三个数量级，因此这个上限只可能拦住畸形输入。
 */
export const MAX_RANGE_SPAN = 1e6

/**
 * 造一个 {@link LongformCaseError}（`runLongformCli` 已按类捕获 → 退出码 2 + stderr），
 * 但把 `code` 换成更精确的稳定诊断码。
 *
 * @param {string} code - {@link LONGFORM_RANGE_NOT_FINITE} 或 {@link LONGFORM_RANGE_TOO_LARGE}。
 * @param {string} reason - 中文原因。
 * @returns {LongformCaseError} 带精确 `code` 的错误。
 */
function rangeFault(code, reason) {
  const error = new LongformCaseError(`${code}: ${reason}`)
  error.code = code
  return error
}

/** `case.json` 的六个必填键。 @type {ReadonlyArray<string>} */
export const REQUIRED_CASE_KEYS = Object.freeze([
  'chapter_count', 'request', 'required_canon_ids', 'forbidden_secrets', 'summary_ranges', 'threads',
])

/**
 * 读取并校验一个长线夹具目录里的 `case.json`。
 *
 * @param {string} caseDir - 夹具目录。
 * @returns {Record<string, unknown>} case 对象（原样，未做类型规范化）。
 * @throws {LongformCaseError} 读不了 / JSON 非法 → `LONGFORM_CASE_INVALID: <caseDir>`；
 *   缺键 → `LONGFORM_CASE_MISSING: <键名用 , 连接>`。
 */
export function _loadCase(caseDir) {
  const casePath = join(String(caseDir), 'case.json')
  let data
  try {
    data = JSON.parse(readFileSync(casePath, 'utf8'))
  } catch (error) {
    void error
    throw new LongformCaseError(`LONGFORM_CASE_INVALID: ${caseDir}`)
  }
  const required = ['chapter_count', 'request', 'required_canon_ids', 'forbidden_secrets',
    'summary_ranges', 'threads']
  const missing = required
    .filter((key) => !Object.hasOwn(data, key))
    .sort(compareCodePoints)
  if (missing.length > 0) {
    throw new LongformCaseError(`LONGFORM_CASE_MISSING: ${missing.join(',')}`)
  }
  return data
}

/** 源实现里私有函数的公开别名。 */
export const loadCase = _loadCase
export const _load_case = _loadCase

/**
 * `summary_ranges` 是否**恰好**覆盖 `1..chapter_count`。
 *
 * 逐条口径：任一段 `start < 1` 或 `end < start` → 立即 False（不再看后面的段）；
 * 否则把每段的整数区间并起来，与 `1..chapter_count` 全等才为 True。
 *
 * **展开前先设界**（源实现在这里无上限，是 EVAL-06）：非有限数（`1e999` → `Infinity`）
 * 与超过 {@link MAX_RANGE_SPAN} 的单段一律以稳定错误码拒绝，而不是进死循环 / 无界累加。
 * 这个界只可能拦住畸形输入 —— 合法 `chapter_count` 是 10/50/200 量级。
 *
 * @param {Array<Record<string, unknown>>} ranges - 区间数组。
 * @param {number} chapterCount - 章数。
 * @returns {boolean} 覆盖完整时为 true。
 * @throws {LongformCaseError} `code: 'LONGFORM_RANGE_NOT_FINITE'` 或 `'LONGFORM_RANGE_TOO_LARGE'`。
 */
export function _rangesCover(ranges, chapterCount) {
  const covered = new Set()
  for (const item of ranges) {
    const start = pyInt(isMapping(item) ? (item.start === undefined ? 0 : item.start) : 0)
    const end = pyInt(isMapping(item) ? (item.end === undefined ? 0 : item.end) : 0)
    if (!Number.isFinite(start) || !Number.isFinite(end)) {
      throw rangeFault(
        LONGFORM_RANGE_NOT_FINITE,
        `summary_ranges 含非有限数：start=${JSON.stringify(start)} end=${JSON.stringify(end)}`
        + '（1e999 这类字面量会被 JSON 解析成 Infinity，逐章展开会死循环）',
      )
    }
    if (start < 1 || end < start) return false
    const span = end - start + 1
    if (span > MAX_RANGE_SPAN) {
      throw rangeFault(
        LONGFORM_RANGE_TOO_LARGE,
        `summary_ranges 单段跨度 ${span} 超过上限 ${MAX_RANGE_SPAN}（start=${start} end=${end}）；`
        + '本函数按 end 逐章展开，超大区间会挂死并耗尽内存',
      )
    }
    for (let chapter = start; chapter <= end; chapter += 1) covered.add(chapter)
  }
  const target = new Set()
  if (!Number.isFinite(chapterCount)) {
    throw rangeFault(
      LONGFORM_RANGE_NOT_FINITE,
      `chapter_count 不是有限数：${JSON.stringify(chapterCount)}（同样会让 1..chapter_count 展开死循环）`,
    )
  }
  if (chapterCount > MAX_RANGE_SPAN) {
    throw rangeFault(
      LONGFORM_RANGE_TOO_LARGE,
      `chapter_count=${chapterCount} 超过上限 ${MAX_RANGE_SPAN}`,
    )
  }
  for (let chapter = 1; chapter <= chapterCount; chapter += 1) target.add(chapter)
  if (covered.size !== target.size) return false
  return [...target].every((chapter) => covered.has(chapter))
}

/** 源实现里私有函数的公开别名。 */
export const rangesCover = _rangesCover
export const _ranges_cover = _rangesCover

/**
 * 编译夹具并审计其长线；**绝不修改夹具**。
 *
 * 字段口径（照抄源实现）：
 * - `packet` 是**整包原样**放在返回值里（会非常大）；
 * - `missing_canon` = `required_canon_ids` 去重后减去包里 `canon` 的 id 集合，排序；
 * - `secret_leaks` = `forbidden_secrets` 里在 `json.dumps(packet)` 文本中出现过的项（**保序**）；
 * - `arc_audit_completed` 恒为 `true`（源实现只表示"这步跑过了"）；
 * - `hard_conflicts_detected` 是"期望码 ∩ 实际码"的**总数**（各 case 累加）；
 * - `undetected_hard_conflicts` 只收 `expected - actual` 非空的 case。
 *
 * @param {string} caseDir - 夹具目录。
 * @param {{compileContext?: Function, auditLongArcs?: Function, reviewContinuity?: Function}} [options]
 *   注入点（缺省走惰性模块）。
 * @returns {Record<string, unknown>} 报告对象。
 * @throws {LongformCaseError} 见 {@link _loadCase}。
 */
export function runLongformCase(caseDir, options = {}) {
  // 协作者在**用到时**才解析：源实现先 `_load_case` 再 `compile_context`，夹具不合法时
  // 抛的是 `LongformCaseError` 而不是"依赖模块加载失败"。三个 getter 因此都是惰性的。
  const pick = (key, resolver) => () => options[key] ?? resolver()

  const root = String(caseDir)
  const case_ = _loadCase(root)
  const packet = pick('compileContext', compileContextFn)()(root, { ...case_.request })
  const canonIds = new Set(
    (Array.isArray(packet.canon) ? packet.canon : []).map((item) => String(isMapping(item) && item.id !== undefined ? item.id : '')),
  )
  const requiredCanon = new Set((Array.isArray(case_.required_canon_ids) ? case_.required_canon_ids : []).map((item) => String(item)))
  const missingCanon = [...requiredCanon].filter((item) => !canonIds.has(item)).sort(compareCodePoints)
  const packetText = JSON.stringify(packet)
  const leaks = (Array.isArray(case_.forbidden_secrets) ? case_.forbidden_secrets : [])
    .filter((secret) => packetText.includes(String(secret)))
  const request = isMapping(case_.request) ? case_.request : {}
  const findings = pick('auditLongArcs', auditLongArcsFn)()(Array.isArray(case_.threads) ? case_.threads : [], {
    current_chapter: pyInt(request.chapter),
    stale_after: pyInt(case_.stale_after === undefined ? 12 : case_.stale_after),
    recent_chapters: Array.isArray(case_.recent_chapters) ? case_.recent_chapters : [],
    payoff_warning_window: pyInt(case_.payoff_warning_window === undefined ? 5 : case_.payoff_warning_window),
  })
  /** @type {Array<Record<string, unknown>>} */
  const undetected = []
  let hardDetected = 0
  const conflictCases = Array.isArray(case_.hard_conflict_cases) ? case_.hard_conflict_cases : []
  for (const conflictCase of conflictCases) {
    const source = isMapping(conflictCase) ? conflictCase : {}
    const report = pick('reviewContinuity', reviewContinuityFn)()(String(source.text === undefined ? '' : source.text), { ...(isMapping(source.facts) ? source.facts : {}) })
    const actual = new Set(
      (Array.isArray(report.hard_failures) ? report.hard_failures : [])
        .map((item) => String(isMapping(item) && item.code !== undefined ? item.code : '')),
    )
    const expected = new Set((Array.isArray(source.expected_codes) ? source.expected_codes : []).map((item) => String(item)))
    hardDetected += [...expected].filter((code) => actual.has(code)).length
    const missing = [...expected].filter((code) => !actual.has(code)).sort(compareCodePoints)
    if (missing.length > 0) undetected.push({ case_id: source.id, codes: missing })
  }
  return {
    chapter_count: pyInt(case_.chapter_count),
    missing_canon: missingCanon,
    secret_leaks: leaks,
    summary_coverage_complete: _rangesCover(
      Array.isArray(case_.summary_ranges) ? case_.summary_ranges : [],
      pyInt(case_.chapter_count),
    ),
    arc_audit_completed: true,
    arc_findings: findings,
    hard_conflicts_detected: hardDetected,
    undetected_hard_conflicts: undetected,
    packet,
  }
}

/** 源实现的 camelCase 别名。 */
export const run_longform_case = runLongformCase

/**
 * 除 `packet` 之外的报告字段（便于直接落盘/断言，避免整包噪音）。
 *
 * 源实现没有这个函数——它只是把 `run_longform_case` 的 `packet` 键去掉，
 * 供本包的测试与命令行摘要使用。
 *
 * @param {string} caseDir - 夹具目录。
 * @param {{compileContext?: Function, auditLongArcs?: Function, reviewContinuity?: Function}} [options] - 注入点。
 * @returns {Record<string, unknown>} 去掉 `packet` 的报告。
 */
export function runLongformReport(caseDir, options = {}) {
  const report = runLongformCase(caseDir, options)
  const { packet, ...rest } = report
  void packet
  return rest
}

/**
 * 把报告渲染成 CLI 摘要文本（源实现没有对应函数，仅用于本包的 `runLongformCli`）。
 * @param {Record<string, unknown>} report - 去掉 `packet` 的报告。
 * @returns {string} 文本。
 */
function summarize(report) {
  return [
    `chapter_count=${report.chapter_count}`,
    `missing_canon=${JSON.stringify(report.missing_canon)}`,
    `secret_leaks=${JSON.stringify(report.secret_leaks)}`,
    `summary_coverage_complete=${report.summary_coverage_complete ? 'True' : 'False'}`,
    `arc_audit_completed=${report.arc_audit_completed ? 'True' : 'False'}`,
    `arc_findings=${JSON.stringify(report.arc_findings)}`,
    `hard_conflicts_detected=${report.hard_conflicts_detected}`,
    `undetected_hard_conflicts=${JSON.stringify(report.undetected_hard_conflicts)}`,
  ].join('\n')
}

/**
 * CLI 入口（源实现**没有** `__main__`：`longform_eval.py` 只是一个可导入的库模块）。
 *
 * 因此这里不移植任何参数解析，只提供 DSH 工具需要的包壳：`<case_dir> [--json]`。
 * 报告的 `packet` 极大，默认只输出去掉 `packet` 的摘要；`--json` 输出完整 JSON。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）。
 * @param {{cwd?: string}} [io] - 注入点：`cwd` 用于解析相对路径。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 * @todo 源实现未实现（无 `argparse`/`__main__`），本入口是本移植新增的包壳，行为仅限上述说明。
 */
export function runLongformCli(argv = null, io = {}) {
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  if (args.length === 0) {
    return { ok: false, exitCode: 2, stdout: '', stderr: '用法：longform_eval.py <case_dir> [--json]\n', data: null }
  }
  const asJson = args.includes('--json')
  const caseDir = args.find((token) => !token.startsWith('-'))
  if (caseDir === undefined) {
    return { ok: false, exitCode: 2, stdout: '', stderr: '用法：longform_eval.py <case_dir> [--json]\n', data: null }
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const target = resolve(cwd, caseDir)
  try {
    if (asJson) {
      const report = runLongformCase(target)
      return { ok: true, exitCode: 0, stdout: `${JSON.stringify(report, null, 2)}\n`, stderr: '', data: report }
    }
    const summary = runLongformReport(target)
    return { ok: true, exitCode: 0, stdout: `${summarize(summary)}\n`, stderr: '', data: summary }
  } catch (error) {
    if (error instanceof LongformCaseError) {
      return { ok: false, exitCode: 2, stdout: '', stderr: `${errorMessage(error)}\n`, data: null }
    }
    throw error
  }
}

export default {
  LONGFORM_CASE_INVALID,
  LONGFORM_CASE_MISSING,
  LongformCaseError,
  LongformEvalDependencyError,
  REQUIRED_CASE_KEYS,
  dependencies,
  runLongformCase,
  runLongformCli,
  runLongformReport,
}
