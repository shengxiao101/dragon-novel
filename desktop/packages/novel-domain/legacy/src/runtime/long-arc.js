/**
 * 长线索（long arc）的确定性生命周期与只读审计。
 *
 * 两条契约：
 *
 * - {@link advanceThread} **不改调用方给的线索对象**：先深拷贝，再把本次迁移追加进
 *   迁移历史（线索自带 `lifecycle_status` 时写 `lifecycle_history`，否则写遗留的
 *   `history`），并把 `status` 一并同步；
 * - {@link auditLongArcs} **只读**：只产出建议性发现（`severity: 'warning'`），
 *   不改计划、不改故事状态、不写盘。
 *
 * 状态迁移表与全部诊断码逐字照抄源实现 `runtime/long_arc.py`。
 *
 * 移植说明：
 *
 * - Python 的 `_TRANSITIONS` 是 `dict[str, set[str]]`，此处落成 `Record<string, Set>`；
 *   成员判定用 `Object.hasOwn`，因此 `"constructor"` 这类原型链名字不会被误判成合法状态。
 * - `isinstance(x, int)` 落成 `typeof x === 'number' && Number.isInteger(x)`。差异：Python
 *   里 `True` 也是 `int`，本移植会把布尔值判为非整数——线索字段来自 JSON 整数，不受影响。
 * - `int(v)` 落成向零截断的 `Math.trunc(Number(v))`（与包内既有移植一致）；源实现在
 *   不可转换时抛 `TypeError`/`ValueError`，本移植会得到 `NaN`。
 *
 * @module runtime/long-arc
 */

/**
 * 线索迁移被拒绝（源实现的 `ArcTransitionError(ValueError)`）。
 *
 * `message` 逐字保留源实现的三种取值：
 * `ARC_INVALID_TRANSITION: <from>-><to>`、`ARC_EVIDENCE_REQUIRED`、
 * `ARC_CHAPTER_MUST_NOT_MOVE_BACKWARD`。
 */
export class ArcTransitionError extends Error {
  /**
   * @param {string} message - 源实现的错误文案（逐字）。
   */
  constructor(message) {
    super(message)
    this.name = 'ArcTransitionError'
  }
}

/**
 * 允许的状态迁移（源实现 `_TRANSITIONS`）。
 *
 * **只读**：集合本身可被修改，不要在调用方改动它。
 * @type {Record<string, Set<string>>}
 */
const TRANSITIONS = {
  introduced: new Set(['reinforced', 'transformed', 'dormant']),
  reinforced: new Set(['reinforced', 'transformed', 'dormant', 'reactivated']),
  transformed: new Set(['reinforced', 'dormant', 'reactivated', 'resolved']),
  dormant: new Set(['reactivated']),
  reactivated: new Set(['reinforced', 'transformed', 'dormant', 'resolved']),
  resolved: new Set(['aftermath']),
  aftermath: new Set(),
}

/**
 * `dict.get(key, fallback)`：只在键**不存在**时用 `fallback`（`null` 是合法值）。
 * @param {unknown} object - 映射（非对象时一律返回 `fallback`）。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function getOr(object, key, fallback) {
  if (object === null || typeof object !== 'object') return fallback
  const value = object[key]
  return value === undefined ? fallback : value
}

/**
 * Python `str(value)` 的等价渲染（`None` → `None`，`True` → `True`）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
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
 * `copy.deepcopy` 的 JSON 形状近似：容器递归复制，标量原样返回，其它对象按普通对象遍历。
 *
 * 线索对象只承载 JSON 数据（对象/数组/字符串/数字/布尔/null），因此该近似与
 * `copy.deepcopy` 等价。
 * @param {unknown} value - 任意值。
 * @returns {unknown} 独立副本。
 */
function deepCopy(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => deepCopy(item))
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = deepCopy(item)
  return out
}

/**
 * `int(value)` 的等价：向零截断（不可转换时为 `NaN`）。
 * @param {unknown} value - 任意值。
 * @returns {number} 截断后的整数。
 */
function pyInt(value) {
  return Math.trunc(Number(value))
}

/**
 * 推进一条线索的生命周期状态，并留下可追溯的迁移记录。
 *
 * @param {Record<string, unknown>} thread - 线索对象；**不会被修改**。
 *   状态取 `lifecycle_status`，没有该键时回落到遗留的 `status`。
 * @param {string} status - 目标状态；必须是迁移表允许的后继。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {number} options.chapter - 本次推进发生在第几章。
 * @param {string} options.evidence - 证据原文；**去空白后不能为空**。
 * @returns {Record<string, unknown>} 深拷贝后的新线索：`lifecycle_status` /
 *   `last_advanced_chapter` 已更新，历史（`lifecycle_history` 或 `history`）追加一条
 *   `{from, to, chapter, evidence}`；线索本来没有 `lifecycle_status` 时同时写 `status`。
 * @throws {ArcTransitionError} `ARC_INVALID_TRANSITION: <from>-><to>`（状态不在迁移表内）、
 *   `ARC_EVIDENCE_REQUIRED`（证据为空）、
 *   `ARC_CHAPTER_MUST_NOT_MOVE_BACKWARD`（章号倒退）。
 * @remarks 纯函数：不读盘、不写盘、不读时钟、不含随机；幂等性不适用（每次调用都追加历史）。
 */
export function advanceThread(thread, status, options) {
  const { chapter, evidence } = options
  const canonical = Object.hasOwn(thread, 'lifecycle_status')
  const current = pyText(getOr(thread, 'lifecycle_status', getOr(thread, 'status', '')))
  if (!Object.hasOwn(TRANSITIONS, current) || !TRANSITIONS[current].has(status)) {
    throw new ArcTransitionError(`ARC_INVALID_TRANSITION: ${current}->${status}`)
  }
  if (!evidence.trim()) {
    throw new ArcTransitionError('ARC_EVIDENCE_REQUIRED')
  }
  const previousChapter = pyInt(getOr(thread, 'last_advanced_chapter', 0))
  if (chapter < previousChapter) {
    throw new ArcTransitionError('ARC_CHAPTER_MUST_NOT_MOVE_BACKWARD')
  }
  const result = deepCopy(thread)
  result.lifecycle_status = status
  if (!canonical) {
    result.status = status
  }
  result.last_advanced_chapter = chapter
  const historyKey = canonical ? 'lifecycle_history' : 'history'
  // 源实现用 setdefault：键缺失才建空表，键存在但不是列表时由 append 自身报错。
  if (!Object.hasOwn(result, historyKey)) result[historyKey] = []
  result[historyKey].push({
    from: current,
    to: status,
    chapter,
    evidence: evidence.trim(),
  })
  return result
}

/**
 * 审计长线索与近章记录，产出建议性发现（源实现 `audit_long_arcs`）。
 *
 * @param {Array<Record<string, unknown>>} threads - 线索数组；`lifecycle_status`（或
 *   `status`）为 `resolved` / `aftermath` 的线索被跳过。**不会被修改**。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {number} options.currentChapter - 当前章号（源实现的 `current_chapter`，必填）。
 * @param {number} [options.staleAfter=12] - 闲置多少章算停滞（严格大于才报告）。
 * @param {Array<Record<string, unknown>>|null} [options.recentChapters=null] - 最近章节记录；
 *   只有长度 ≥ 3 时参与判定。
 * @param {number} [options.payoffWarningWindow=5] - 回收窗口的提前警告章数。
 * @returns {Array<Record<string, unknown>>} 发现数组（顺序：先逐线索，再近章级发现）。
 *   `code` ∈ `ARC_STALE` / `CHARACTER_ARC_NO_CHOICE` / `PAYOFF_UNDERPREPARED` /
 *   `CONFLICT_REPETITION` / `STATE_CHANGE_STALL`，`severity` 一律 `warning`。
 * @remarks 只读：不写盘、不读时钟、不含随机。同一输入总是产出同一结果。
 *   为了兼容跨批次调用方，`current_chapter` / `stale_after` / `recent_chapters` /
 *   `payoff_warning_window` 这些 snake_case 拼写同样被接受。
 */
export function auditLongArcs(threads, options = {}) {
  const currentChapter = options.currentChapter ?? options.current_chapter
  const staleAfter = options.staleAfter ?? options.stale_after ?? 12
  const recentChapters = options.recentChapters ?? options.recent_chapters ?? null
  const payoffWarningWindow = options.payoffWarningWindow ?? options.payoff_warning_window ?? 5

  /** @type {Array<Record<string, unknown>>} */
  const findings = []
  for (const thread of threads) {
    const status = pyText(getOr(thread, 'lifecycle_status', getOr(thread, 'status', '')))
    if (status === 'resolved' || status === 'aftermath') {
      continue
    }
    const last = pyInt(getOr(thread, 'last_advanced_chapter', 0))
    const idle = currentChapter - last
    if (idle > staleAfter) {
      findings.push({
        code: 'ARC_STALE',
        severity: 'warning',
        thread_id: pyText(getOr(thread, 'id', '')),
        status,
        idle_chapters: idle,
        message: `线索已连续 ${idle} 章未推进`,
      })
    }
    if (getOr(thread, 'kind', undefined) === 'character_arc') {
      const lastChoice = pyInt(getOr(thread, 'last_choice_chapter', 0))
      if (currentChapter - lastChoice > staleAfter) {
        findings.push({
          code: 'CHARACTER_ARC_NO_CHOICE',
          severity: 'warning',
          thread_id: pyText(getOr(thread, 'id', '')),
          idle_chapters: currentChapter - lastChoice,
          message: '人物成长弧长期没有新的主动选择与代价',
        })
      }
    }
    const payoffChapter = getOr(thread, 'payoff_chapter', undefined)
    const lead = payoffChapter - currentChapter
    if (typeof payoffChapter === 'number' && Number.isInteger(payoffChapter)
      && lead >= 0 && lead <= payoffWarningWindow) {
      const reinforced = []
      for (const item of getOr(thread, 'reinforcement_chapters', [])) {
        if (typeof item === 'number' && Number.isInteger(item) && item <= currentChapter) {
          reinforced.push(pyInt(item))
        }
      }
      if (reinforced.length === 0) {
        findings.push({
          code: 'PAYOFF_UNDERPREPARED',
          severity: 'warning',
          thread_id: pyText(getOr(thread, 'id', '')),
          payoff_chapter: payoffChapter,
          message: '关键承诺临近回收窗口，但尚无可追溯的强化证据',
        })
      }
    }
  }

  const recent = Array.isArray(recentChapters) ? [...recentChapters] : []
  if (recent.length >= 3) {
    const window = recent.slice(-3)
    const signatures = window.map((item) => pyText(getOr(item, 'conflict_signature', '')).trim())
    if (signatures[0] && new Set(signatures).size === 1) {
      findings.push({
        code: 'CONFLICT_REPETITION',
        severity: 'warning',
        chapters: window.map((item) => getOr(item, 'chapter', null)),
        message: '连续章节重复同类冲突，未形成升级或变形',
      })
    }
    if (window.every((item) => getOr(item, 'state_changed', undefined) === false)) {
      findings.push({
        code: 'STATE_CHANGE_STALL',
        severity: 'warning',
        chapters: window.map((item) => getOr(item, 'chapter', null)),
        message: '连续章节没有可验证的实质状态变化',
      })
    }
  }
  return findings
}
