/**
 * 可解释的叙事软检查。
 *
 * 规则只检查明确的文本信号和设计契约；它们提供提示而非文学质量证明。
 * 更深的语义判断通过可插拔 `reviewer` 注入。
 *
 * 移植说明：
 * - `_hash` 就是同目录 `./hashing.js` 的 `sha256Text`（**带** `sha256:` 前缀）。
 * - 源实现里 `_terms(...)` 被**重复调用**（`missing_scene_goal` 分支一次判真值、
 *   一次遍历比对），本移植保持同样的两次求值——`_terms` 无副作用，结果相同。
 * - `"|".join(map(re.escape, _ACTION_WORDS))` 用 {@link reEscape} 复刻（Python 3.7+
 *   只转义 ASCII 特殊字符；本项目的中文动作词全部是原样字符，转义是恒等变换）。
 * - `_NEGATION` 的判据是 `word in prefix`（子串），不是词边界匹配，照抄。
 * - `setdefault` 语义（外部 finding 的缺省字段）用 {@link Object.hasOwn} 复刻：
 *   键**存在**就保留原值，哪怕是 `None`。
 *
 * 已知行为差异：所有文本偏移按 JS 的 UTF-16 代码单元计，Python 按码点计；BMP 之内的
 * 文本（本项目的全部中文正文）完全一致，只有非 BMP 字符（emoji 等）会差 1。
 *
 * @module runtime/narrative-review
 */

import { sha256Text as _hash } from './hashing.js'

/**
 * 源实现的 `__all__` 等价清单（源文件未声明 `__all__`，此处列出公开导出）。
 * @type {string[]}
 */
export const __all__ = ['review_narrative']

/**
 * 外部审阅器：接收 `(text, design)`，返回 finding 可迭代对象。
 *
 * @typedef {(text: string, design: Record<string, unknown>) => Iterable<Record<string, unknown>>} Reviewer
 */

/** 源实现的动作词表（逐字照抄，顺序影响 {@link _positiveChoice} 的短路）。 */
const _ACTION_WORDS = Object.freeze(
  ['决定', '选择', '拒绝', '答应', '冒险', '留下', '离开', '承认', '隐瞒', '冲向'],
)

/** 源实现的否定词表（逐字照抄）。 */
const _NEGATION = Object.freeze(['没有', '未', '不曾', '没能', '却不'])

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
 * `repr(value)` 的等价渲染（只用于把非字符串项拼进词表）。
 * @param {unknown} value - 任意值。
 * @returns {string} repr 文本（`None` → `None`）。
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
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (isMapping(value)) {
    return `{${Object.keys(value).map((key) => `'${key}': ${pyRepr(value[key])}`).join(', ')}}`
  }
  return String(value)
}

/**
 * `str(value)` 的等价渲染：字符串不加引号，其它值按描述渲染。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
 */
function pyStr(value) {
  if (typeof value === 'string') return value
  return pyRepr(value)
}

/**
 * `str.strip()` 的等价物（Python 的空白集合，含 `\x1c-\x1f` / `\x85` / `\xa0`，
 * **不含** JS `trim` 会剥掉的 `\ufeff`）。
 * @param {string} text - 待处理文本。
 * @returns {string} 两端去空白后的文本。
 */
function pyStrip(text) {
  return text
    .replace(/^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u, '')
    .replace(/[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u, '')
}

/**
 * `re.escape()` 的等价物（Python 3.7+ 的 ASCII 特殊字符集合）。
 * @param {string} text - 待转义文本。
 * @returns {string} 可安全嵌入正则的文本。
 */
function reEscape(text) {
  let out = ''
  for (const character of text) {
    if ('()[]{}?*+-|^$\\.&~# \t\n\r\v\f'.includes(character)) out += `\\${character}`
    else out += character
  }
  return out
}

/**
 * `_paragraphs()`：按行切段，丢掉纯空白段，返回 `[文本, 起, 止]`。
 * @param {string} text - 正文。
 * @returns {Array<[string, number, number]>} 段落三元组（文本已 `strip()`，偏移是原文偏移）。
 */
function _paragraphs(text) {
  const result = []
  for (const match of text.matchAll(/[^\n]+(?:\n|$)/g)) {
    const value = pyStrip(match[0])
    if (value) result.push([value, match.index, match.index + match[0].length])
  }
  return result
}

/**
 * `_terms()`：把设计字段归一为词表。
 * @param {unknown} value - `design` 的某一字段（字符串 / 对象 / 列表）。
 * @returns {string[]} 词表。
 * @remarks 对象形态读 `keywords`，其次 `terms`；对象里的**字符串**分支**不做**
 *   `strip()`（照抄源实现），列表与对象的数组分支都做。
 */
function _terms(value) {
  if (typeof value === 'string' && pyStrip(value)) return [pyStrip(value)]
  if (isMapping(value)) {
    const raw = Object.hasOwn(value, 'keywords') ? value.keywords : value.terms
    const values = raw === undefined ? [] : raw
    if (typeof values === 'string') return [values]
    if (!Array.isArray(values)) return []
    return values.map((item) => pyStrip(pyStr(item))).filter((item) => item !== '')
  }
  if (Array.isArray(value)) {
    return value.map((item) => pyStrip(pyStr(item))).filter((item) => item !== '')
  }
  return []
}

/**
 * `_finding()`：构造一条软 finding（`severity` 恒为 `soft`）。
 * @param {string} code - 稳定诊断码。
 * @param {string} message - 中文说明。
 * @param {number} start - 起始偏移。
 * @param {number} end - 结束偏移。
 * @param {string} evidence - 证据文本。
 * @param {string} suggestion - 修改建议。
 * @returns {{id: string, code: string, severity: string, message: string,
 *   range: {start: number, end: number}, evidence: string, source: string,
 *   suggestion: string}} finding；`id` 形如 `<code>:<start>`。
 */
function _finding(code, message, start, end, evidence, suggestion) {
  return {
    id: `${code}:${start}`,
    code,
    severity: 'soft',
    message,
    range: { start, end },
    evidence,
    source: 'narrative_rules',
    suggestion,
  }
}

/**
 * `_external()`：给外部审阅器的 finding 补齐缺省字段。
 * @param {Iterable<Record<string, unknown>>} items - 外部审阅器返回值。
 * @returns {Record<string, unknown>[]} 补齐后的 finding 列表（保持输入顺序）。
 */
function _external(items) {
  const result = []
  let index = 0
  for (const item of items ?? []) {
    const entry = { ...item }
    if (!Object.hasOwn(entry, 'id')) entry.id = `external:${index}`
    if (!Object.hasOwn(entry, 'code')) entry.code = 'external_finding'
    if (!Object.hasOwn(entry, 'severity')) entry.severity = 'external'
    if (!Object.hasOwn(entry, 'message')) entry.message = '外部审阅器发现问题。'
    if (!Object.hasOwn(entry, 'range')) entry.range = null
    if (!Object.hasOwn(entry, 'evidence')) entry.evidence = ''
    if (!Object.hasOwn(entry, 'source')) entry.source = 'external_reviewer'
    if (!Object.hasOwn(entry, 'suggestion')) entry.suggestion = '查看外部审阅器建议。'
    result.push(entry)
    index += 1
  }
  return result
}

/**
 * `_positive_choice()`：正文里是否存在**未被否定**的主动选择信号。
 * @param {string} text - 正文。
 * @returns {boolean} 找到即 true。
 * @remarks 判据是动作词前 5 个字符内**不含**任何否定词（子串包含）。
 */
function _positiveChoice(text) {
  const pattern = new RegExp(_ACTION_WORDS.map((word) => reEscape(word)).join('|'), 'g')
  for (const match of text.matchAll(pattern)) {
    const prefix = text.slice(Math.max(0, match.index - 5), match.index)
    if (!_NEGATION.some((word) => prefix.includes(word))) return true
  }
  return false
}

/**
 * 返回不阻断保存的软 finding 报告。
 *
 * 六条规则（诊断码 → 触发条件）：`opening_slow`（开头无目标/阻力词）、
 * `missing_scene_goal` / `missing_opposition`（全文无对应词）、
 * `missing_agency`（无正向选择动作）、`weak_cost_aftermath`（无代价/状态余波词）、
 * `weak_ending`（末段无后果词），外加 `repeated_sentence` 与 `cliche_expression`。
 * 对应用户可见文案逐字照抄源实现。
 *
 * @param {string|null} text - 被审阅正文；假值按空串处理。
 * @param {object} [options] - 选项。
 * @param {Record<string, unknown>|null} [options.design=null] - 章节设计（非对象按空处理）。
 * @param {Record<string, unknown>|null} [options.config=null] - 作者配置；读 `cliche_phrases`。
 * @param {Reviewer|null} [options.reviewer=null] - 可选外部审阅器。
 * @returns {{ok: boolean, hard_failures: unknown[], soft_findings: Record<string, unknown>[],
 *   external_findings: Record<string, unknown>[], findings: Record<string, unknown>[],
 *   reviewed_text_hash: string}} 审阅报告。
 *   `ok` **恒为 true**（软检查不阻断保存）；`hard_failures` 恒为空数组；
 *   `reviewed_text_hash` 是**带 `sha256:` 前缀**的正文摘要。
 * @remarks 纯函数：不读盘、不写盘、不读时钟、不含随机。`reviewer` 抛出的异常原样上抛。
 */
export function reviewNarrative(text, options = {}) {
  const design = options.design === undefined ? null : options.design
  const config = options.config === undefined ? null : options.config
  const reviewer = options.reviewer === undefined ? null : options.reviewer
  const documentText = typeof text === 'string' ? text : (pyTruthy(text) ? pyStr(text) : '')
  const chapterDesign = isMapping(design) ? design : {}
  const authorConfig = isMapping(config) ? config : {}
  const paragraphs = _paragraphs(documentText)
  /** @type {Record<string, unknown>[]} */
  const findings = []
  const first = paragraphs.length > 0 ? paragraphs[0] : ['', 0, 0]
  const last = paragraphs.length > 0 ? paragraphs[paragraphs.length - 1] : ['', 0, 0]

  const openingTerms = _terms(chapterDesign.immediate_goal).concat(_terms(chapterDesign.opposition))
  if (openingTerms.length > 0 && !openingTerms.some((term) => first[0].includes(term))) {
    findings.push(_finding(
      'opening_slow',
      '开头尚未出现章节目标或主要阻力，进入事件可能偏慢。',
      first[1],
      first[2],
      first[0],
      '在开头更早放入目标、阻力或一个改变局势的具体动作。',
    ))
  }

  if (_terms(chapterDesign.immediate_goal).length > 0
    && !_terms(chapterDesign.immediate_goal).some((term) => documentText.includes(term))) {
    findings.push(_finding(
      'missing_scene_goal',
      '正文中没有检测到结构化场景目标的文本信号。',
      0,
      documentText.length,
      documentText.slice(0, 80),
      '让人物明确追求一个可观察的目标。',
    ))
  }
  if (_terms(chapterDesign.opposition).length > 0
    && !_terms(chapterDesign.opposition).some((term) => documentText.includes(term))) {
    findings.push(_finding(
      'missing_opposition',
      '正文中没有检测到结构化阻力的文本信号。',
      0,
      documentText.length,
      documentText.slice(0, 80),
      '让阻力以行动、限制或反对者出现。',
    ))
  }
  if (_terms(chapterDesign.choice).length > 0 && !_positiveChoice(documentText)) {
    findings.push(_finding(
      'missing_agency',
      '尚未检测到人物主动选择的正向动作信号。',
      first[1],
      first[2],
      first[0],
      '让 POV 人物做出不可逆或有代价的选择。',
    ))
  }

  const costTerms = _terms(chapterDesign.cost).concat(_terms(chapterDesign.required_state_change))
  if (costTerms.length > 0 && !costTerms.some((term) => documentText.includes(term))) {
    findings.push(_finding(
      'weak_cost_aftermath',
      '尚未检测到选择代价或状态余波。',
      last[1],
      last[2],
      last[0],
      '让选择改变资源、关系、风险或下一步行动。',
    ))
  }

  const endingTerms = _terms(chapterDesign.ending_effect)
  if (endingTerms.length > 0 && !endingTerms.some((term) => last[0].includes(term))) {
    findings.push(_finding(
      'weak_ending',
      '章尾尚未检测到设计中的后果或继续阅读牵引。',
      last[1],
      last[2],
      last[0],
      '用新问题、代价、反转或行动承诺收束本章。',
    ))
  }

  /** @type {Map<string, [number, number]>} */
  const sentences = new Map()
  for (const match of documentText.matchAll(/[^。！？\n]+[。！？]?/g)) {
    const sentence = pyStrip(match[0])
    if (sentence.length < 6) continue
    if (sentences.has(sentence)) {
      findings.push(_finding(
        'repeated_sentence',
        '检测到完全重复的句子。',
        match.index,
        match.index + match[0].length,
        sentence,
        '保留一次，并让第二处承担新的信息或情绪功能。',
      ))
    } else {
      sentences.set(sentence, [match.index, match.index + match[0].length])
    }
  }

  const cliches = Array.isArray(authorConfig.cliche_phrases) ? authorConfig.cliche_phrases : []
  for (const raw of cliches) {
    const phrase = pyStr(raw)
    const position = documentText.indexOf(phrase)
    if (position >= 0) {
      findings.push(_finding(
        'cliche_expression',
        '命中了作者配置的套路化表达。',
        position,
        position + phrase.length,
        phrase,
        '改用更具体的感官、动作或人物化表达。',
      ))
    }
  }

  const external = reviewer ? _external(reviewer(documentText, chapterDesign)) : []
  return {
    ok: true,
    hard_failures: [],
    soft_findings: findings,
    external_findings: external,
    findings: findings.concat(external),
    reviewed_text_hash: _hash(documentText),
  }
}

/** 源实现的同名 snake_case 别名。 */
export const review_narrative = reviewNarrative

export default {
  reviewNarrative,
  review_narrative,
}
