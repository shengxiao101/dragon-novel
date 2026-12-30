/**
 * 基于结构化事实的连续性硬检查。
 *
 * 硬检查只相信调用方提供的结构化 `observations`。散文中的事实抽取应由外部审阅器
 * 完成，并通过 `reviewer` 注入，避免把启发式规则误称为可靠的文学理解。
 *
 * 移植说明：
 * - `_text_hash` 就是同目录 `./hashing.js` 的 `sha256Text`（**带** `sha256:` 前缀），
 *   不能换成 `lib/hashing.js` 的裸十六进制版本。
 * - Python 的 `dict` 语义（`in` / `.get` / `setdefault`）都用显式成员判断复刻：
 *   源实现里 `"id" in finding` 之外的所有缺省都用 `setdefault`，即"键存在就保留原值
 *   （哪怕是 `None`）"，不能用真值判断代替。
 * - `f"{value_range or 'none'}"` 是 `str(dict)`，容器按 `repr` 渲染（见 {@link pyRepr}），
 *   所以 `location_conflict` 的 `id` 形如
 *   `location_conflict:7:{'start': 0, 'end': 2}`——这是被断言过的稳定字符串。
 * - `observation.get("value") != character[field]` 是 Python `!=` 的**深度**比较，
 *   用 {@link pyEquals} 复刻（按引用比较会让相等的列表/对象被误判为冲突）。
 *
 * 已知行为差异：文本偏移（`range`、`evidence` 切片、`id` 里的长度）按 JS 的 UTF-16
 * 代码单元计，Python 按码点计；对 BMP 之内的文本（本项目的全部中文正文）两者完全一致，
 * 只有非 BMP 字符（emoji 等）会差 1。
 *
 * @module runtime/continuity-review
 */

import { sha256Text as _textHash } from './hashing.js'

/**
 * 源实现的 `__all__` 等价清单（源文件未声明 `__all__`，此处列出公开导出）。
 * @type {string[]}
 */
export const __all__ = ['review_continuity']

/**
 * 外部审阅器：接收 `(text, facts)`，返回 finding 可迭代对象。
 *
 * @typedef {(text: string, facts: Record<string, unknown>) => Iterable<Record<string, unknown>>} Reviewer
 */

/**
 * 把任意值规范化为整数（Python `int()` 的近似：`bool` 按 `0/1`，浮点截断）。
 * @param {unknown} value - 任意值。
 * @returns {number} 截断后的整数（无法解析时为 `NaN`）。
 */
function pyInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Math.trunc(value)
  return Math.trunc(Number(value))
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
  if (typeof value === 'number') return value !== 0 // NaN：Python 的 bool(nan) 为 True
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `repr(value)` 的等价渲染（`id` 里的 `value_range` 用它拼字符串）。
 * @param {unknown} value - 任意值。
 * @returns {string} repr 文本（`None` → `None`，`True`/`False` 首字母大写）。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
    return String(value)
  }
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = quote
    for (const character of value) {
      if (character === '\\') out += '\\\\'
      else if (character === '\n') out += '\\n'
      else if (character === '\r') out += '\\r'
      else if (character === '\t') out += '\\t'
      else if (character === quote) out += `\\${character}`
      else out += character
    }
    return `${out}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (isMapping(value)) {
    return `{${Object.keys(value).map((key) => `${pyRepr(key)}: ${pyRepr(value[key])}`).join(', ')}}`
  }
  return String(value)
}

/**
 * `str(value)` 的等价渲染：字符串**不加引号**，容器按 `repr` 递归。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
 */
function pyStr(value) {
  if (typeof value === 'string') return value
  return pyRepr(value)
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
 * `-` 切片（Python `text[start:end]` 的等价物）。
 * @param {string} text - 源文本。
 * @param {number} start - 起始下标（可为负）。
 * @param {number} end - 结束下标（可为负）。
 * @returns {string} 切片文本。
 */
function pySlice(text, start, end) {
  const length = text.length
  let from = start < 0 ? Math.max(length + start, 0) : Math.min(start, length)
  let to = end < 0 ? Math.max(length + end, 0) : Math.min(end, length)
  if (to < from) to = from
  return text.slice(from, to)
}

/**
 * `_range()`：把 observation 的 `range` 规范化为 `{start, end}`。
 * @param {unknown} value - `observation["range"]`。
 * @returns {{start: number, end: number}|null} 规范化范围；不可用时 `null`。
 */
function _range(value) {
  if (isMapping(value) && Object.hasOwn(value, 'start') && Object.hasOwn(value, 'end')) {
    return { start: pyInt(value.start), end: pyInt(value.end) }
  }
  if (Array.isArray(value) && value.length === 2) {
    return { start: pyInt(value[0]), end: pyInt(value[1]) }
  }
  return null
}

/**
 * `_make_finding()`：构造一条硬失败 finding（`severity` 恒为 `hard`）。
 * @param {string} code - 稳定诊断码。
 * @param {string} message - 中文说明。
 * @param {Record<string, unknown>|null} observation - 触发该失败的结构化观察。
 * @param {string} source - 事实来源路径（`facts.characters.x.y` 形式）。
 * @param {string} suggestion - 修改建议。
 * @param {string} text - 被审阅正文（用于按 `range` 截取证据）。
 * @returns {{id: string, code: string, severity: string, message: string,
 *   range: {start: number, end: number}|null, evidence: string, source: string,
 *   suggestion: string}} finding。
 * @remarks `id` 形如 `<code>:<证据长度>:<range 或 none>`（range 用 `str(dict)` 渲染）。
 */
function _makeFinding(code, message, observation, source, suggestion, text) {
  const observed = observation ?? {}
  const valueRange = _range(observed.range)
  let evidence = pyStr(observed.evidence === undefined ? '' : observed.evidence)
  if (!evidence && valueRange) {
    evidence = pySlice(text, valueRange.start, valueRange.end)
  }
  return {
    id: `${code}:${evidence.length}:${pyTruthy(valueRange) ? pyRepr(valueRange) : 'none'}`,
    code,
    severity: 'hard',
    message,
    range: valueRange,
    evidence,
    source,
    suggestion,
  }
}

/**
 * `_lookup()`：映射取值，取到的不是映射就当作没有。
 * @param {unknown} mapping - 映射。
 * @param {unknown} key - 键。
 * @returns {Record<string, unknown>|null} 值或 `null`。
 */
function _lookup(mapping, key) {
  if (isMapping(mapping)) {
    const value = mapping[key]
    return isMapping(value) ? value : null
  }
  return null
}

/**
 * `_observed_ids()`：收集正文里出现过的某类事件 ID。
 * @param {Record<string, unknown>[]} observations - 结构化观察列表。
 * @param {string} kind - `observation["kind"]`。
 * @returns {Set<string>} 出现过的 `event_id`（字符串形式）。
 */
function _observed_ids(observations, kind) {
  const found = new Set()
  for (const item of observations) {
    if (item.kind === kind && pyTruthy(item.event_id)) found.add(pyStr(item.event_id))
  }
  return found
}

/**
 * `_external_findings()`：给外部审阅器的 finding 补齐缺省字段。
 * @param {Iterable<Record<string, unknown>>} items - 外部审阅器返回值。
 * @returns {Record<string, unknown>[]} 补齐后的 finding 列表（保持输入顺序）。
 * @remarks 用 `setdefault` 语义：键**已存在**就保留原值（哪怕是 `None`）。
 */
function _externalFindings(items) {
  const result = []
  let index = 0
  for (const item of items ?? []) {
    const finding = { ...item }
    if (!Object.hasOwn(finding, 'id')) finding.id = `external:${index}`
    if (!Object.hasOwn(finding, 'code')) finding.code = 'external_finding'
    if (!Object.hasOwn(finding, 'severity')) finding.severity = 'external'
    if (!Object.hasOwn(finding, 'message')) finding.message = '外部审阅器发现问题。'
    if (!Object.hasOwn(finding, 'range')) finding.range = null
    if (!Object.hasOwn(finding, 'evidence')) finding.evidence = ''
    if (!Object.hasOwn(finding, 'source')) finding.source = 'external_reviewer'
    if (!Object.hasOwn(finding, 'suggestion')) finding.suggestion = '查看外部审阅器建议。'
    result.push(finding)
    index += 1
  }
  return result
}

/**
 * 检查正文观察结果与当前结构化事实是否冲突。
 *
 * 六类硬检查（`kind` → 诊断码）：`character_state` → `character_state_conflict`、
 * `location` → `location_conflict`、`resource_use` → `resource_overuse`、
 * `timeline` → `timeline_conflict`、`revelation` → `pov_forbidden_knowledge`、
 * `planned_fact` → `planned_fact_presented`；另有 `required_event_missing`。
 * 每条对应用户可见文案逐字照抄源实现。
 *
 * @param {string|null} text - 被审阅正文；假值按空串处理。
 * @param {Record<string, unknown>|null} facts - 结构化事实（非对象按空处理）。
 * @param {object} [options] - 选项。
 * @param {Reviewer|null} [options.reviewer=null] - 可选外部审阅器；返回的 finding 原样
 *   收进 `external_findings`（只补缺省字段），**不**改变 `ok`。
 * @returns {{ok: boolean, hard_failures: Record<string, unknown>[],
 *   soft_findings: unknown[], external_findings: Record<string, unknown>[],
 *   findings: Record<string, unknown>[], reviewed_text_hash: string}} 审阅报告。
 *   `ok` 当且仅当 `hard_failures` 为空；`soft_findings` 恒为空数组（源实现的软检查在
 *   `narrative_review`）；`reviewed_text_hash` 是**带 `sha256:` 前缀**的正文摘要。
 * @remarks 纯函数：不读盘、不写盘、不读时钟、不含随机。`reviewer` 抛出的异常原样上抛。
 */
export function reviewContinuity(text, facts, options = {}) {
  const reviewer = options.reviewer === undefined ? null : options.reviewer
  const documentText = typeof text === 'string' ? text : (pyTruthy(text) ? pyStr(text) : '')
  const structuredFacts = isMapping(facts) ? facts : {}
  const observations = (Array.isArray(structuredFacts.observations) ? structuredFacts.observations : [])
    .filter((item) => isMapping(item))
  /** @type {Record<string, unknown>[]} */
  const failures = []
  const characters = structuredFacts.characters === undefined ? {} : structuredFacts.characters

  for (const observation of observations) {
    const kind = observation.kind
    const character = _lookup(characters, observation.character)
    if (kind === 'character_state' && pyTruthy(character)) {
      const field = observation.field
      if (Object.hasOwn(character, field) && !pyEquals(observation.value, character[field])) {
        failures.push(_makeFinding(
          'character_state_conflict',
          `人物 ${pyStr(observation.character)} 的 ${pyStr(field)} 状态与当前事实冲突。`,
          observation,
          `facts.characters.${pyStr(observation.character)}.${pyStr(field)}`,
          '回到当前人物状态，或明确补充经过审阅的状态变化。',
          documentText,
        ))
      }
    } else if (kind === 'location' && pyTruthy(character)) {
      if (!pyEquals(observation.value, character.location)) {
        failures.push(_makeFinding(
          'location_conflict',
          `人物 ${pyStr(observation.character)} 的位置与当前事实冲突。`,
          observation,
          `facts.characters.${pyStr(observation.character)}.location`,
          '补充移动过程和时间依据，或修正正文地点。',
          documentText,
        ))
      }
    } else if (kind === 'resource_use' && pyTruthy(character)) {
      const resources = character.resources === undefined ? {} : character.resources
      const available = isMapping(resources) ? resources[observation.resource] : undefined
      const amount = observation.amount
      const numeric = (value) => typeof value === 'number' && !Number.isNaN(value)
      if (numeric(available) && numeric(amount) && amount > available) {
        failures.push(_makeFinding(
          'resource_overuse',
          `人物 ${pyStr(observation.character)} 消耗的 ${pyStr(observation.resource)} 超过可用数量。`,
          observation,
          `facts.characters.${pyStr(observation.character)}.resources.${pyStr(observation.resource)}`,
          '降低消耗，或先补充有证据的资源来源。',
          documentText,
        ))
      }
    } else if (kind === 'timeline') {
      const expected = _lookup(structuredFacts.timeline, observation.event_id)
      if (pyTruthy(expected)
        && (!pyEquals(observation.chapter, expected.chapter) || !pyEquals(observation.order, expected.order))) {
        failures.push(_makeFinding(
          'timeline_conflict',
          `事件 ${pyStr(observation.event_id)} 的章节或顺序与时间线冲突。`,
          observation,
          `facts.timeline.${pyStr(observation.event_id)}`,
          '按既有时间线重排事件，或提交明确的时间线修订。',
          documentText,
        ))
      }
    } else if (kind === 'revelation') {
      const pov = structuredFacts.pov === undefined ? {} : structuredFacts.pov
      const forbiddenRaw = isMapping(pov) && Array.isArray(pov.forbidden) ? pov.forbidden : []
      const forbidden = new Set(forbiddenRaw)
      const forbiddenTerms = (isMapping(pov) && Array.isArray(pov.forbidden_terms) ? pov.forbidden_terms : [])
        .map((item) => pyStr(item))
      const term = pyStr(observation.term === undefined ? '' : observation.term)
      if (forbidden.has(observation.fact_id)
        || forbiddenTerms.some((item) => pyTruthy(item) && term.includes(item))) {
        failures.push(_makeFinding(
          'pov_forbidden_knowledge',
          '正文让当前 POV 接触到了禁知事实。',
          observation,
          'facts.pov.forbidden',
          '改为可见线索、误判或当前 POV 合法知道的信息。',
          documentText,
        ))
      }
    } else if (kind === 'planned_fact') {
      const planned = _lookup(structuredFacts.planned_facts, observation.fact_id)
      const status = pyTruthy(planned) ? pyStr(planned.status === undefined ? '' : planned.status) : null
      if (pyTruthy(planned) && ['planned', 'draft', 'needs-review'].includes(status.toLowerCase())) {
        failures.push(_makeFinding(
          'planned_fact_presented',
          '正文把尚未确认的计划事实写成了已经发生的事实。',
          observation,
          `facts.planned_facts.${pyStr(observation.fact_id)}`,
          '保留为计划，或先完成设定确认并记录正文证据。',
          documentText,
        ))
      }
    }
  }

  const observedEvents = _observed_ids(observations, 'event')
  const requiredEvents = structuredFacts.required_events
  let requiredIds
  if (isMapping(requiredEvents)) {
    requiredIds = new Set(Object.keys(requiredEvents))
  } else if (Array.isArray(requiredEvents)) {
    requiredIds = new Set()
    for (const item of requiredEvents) {
      if (isMapping(item) && (item.required === undefined ? true : pyTruthy(item.required))) {
        requiredIds.add(pyStr(item.id))
      }
    }
  } else {
    requiredIds = new Set()
  }
  const missing = [...requiredIds].filter((eventId) => !observedEvents.has(eventId))
  missing.sort()
  for (const eventId of missing) {
    failures.push(_makeFinding(
      'required_event_missing',
      `必要事件 ${eventId} 没有在结构化观察结果中出现。`,
      null,
      `facts.required_events.${eventId}`,
      '补写该事件，或由作者确认移除/延期该必要事件。',
      documentText,
    ))
  }

  const external = reviewer ? _externalFindings(reviewer(documentText, structuredFacts)) : []
  return {
    ok: failures.length === 0,
    hard_failures: failures,
    soft_findings: [],
    external_findings: external,
    findings: failures.concat(external),
    reviewed_text_hash: _textHash(documentText),
  }
}

/** 源实现的同名 snake_case 别名。 */
export const review_continuity = reviewContinuity

export default {
  reviewContinuity,
  review_continuity,
}
