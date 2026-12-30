/**
 * 章节设计的确定性前置门禁。
 *
 * 这里校验的是结构化的章节设计，不尝试从任意文学文本推断完整的戏剧结构。
 *
 * 除单个对象的**局部**校验（{@link reviewChapterDesign}）外，本模块还提供
 * {@link reviewRequestConsistency}：章节请求与章节设计**之间**的一致性门。
 * 两项分别合法、合起来矛盾时，必须在使用之前拦住——否则上下文包按请求的第 N 章
 * 组装、设计却写着第 M 章，当前章、历史窗口与知情过滤彼此错位。
 *
 * 移植说明（与源实现的差异，均为"垃圾进垃圾出"范畴）：
 * - `{value!r}` 的 `repr()` 用本模块的 {@link _pyRepr} 复刻：字符串按 Python 规则选引号，
 *   容器逐项递归。整数值的 `float`（`99.0`）在 JS 里无法与 `99` 区分，repr 会渲染成
 *   `99`；这是 `RawNumber` 之外的既有移植差异（见 `PORTING.md` §9.1）。
 * - `str.isdigit()` 是 Unicode 数字类：本移植按 `[0-9\p{Nd}]` 判定，转换时只认 ASCII 与
 *   全角数字，其余（如阿拉伯-印度数字）按结构不受支持处理（与 `compiler.js` 的取值同策略）。
 * - `type(value).__name__` 由 {@link _pyTypeName} 复刻（`dict` / `list` / `bool` …）。
 *
 * @module runtime/chapter-design
 */

/**
 * 源实现的 `__all__`（逐项照抄）。
 * @type {string[]}
 */
export const __all__ = [
  'request_pov_aliases',
  'request_pov_ids',
  'review_chapter_design',
  'review_request_consistency',
  'validate_chapter_design',
  'validate_request_design_types',
]

/** 泛化「状态变化」写法的黑名单（`_state_change_is_verifiable` 用）。 */
const GENERIC_STATE_CHANGES = new Set([
  '有所变化',
  '局势变化',
  '局势有所推进',
  '推进剧情',
  '更加紧张',
  '有所推进',
])

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义：`[]` / `{}` / `""` / `0` / `None` 为假，其余为真。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 按 Python 的 `bool(value)` 判定的结果。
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
 * `type(value).__name__` 的等价类型名（只用于拼中文诊断）。
 * @param {unknown} value - 任意值。
 * @returns {string} `NoneType` / `bool` / `int` / `float` / `str` / `list` / `tuple` / `dict`。
 */
function _pyTypeName(value) {
  if (value === null || value === undefined) return 'NoneType'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (typeof value === 'string') return 'str'
  if (Array.isArray(value)) return 'list'
  if (isMapping(value)) return 'dict'
  return typeof value
}

/**
 * 复刻 Python `repr()` 的字符串字面量形状。
 * @param {string} value - 待渲染的字符串。
 * @returns {string} 形如 `'abc'` 或 `"it's"` 的字面量文本。
 * @remarks 引号按 Python 规则选择：内容含单引号但不含双引号时用双引号，否则用单引号。
 *   控制字符按 `\xNN` / `\n` / `\r` / `\t` 转义，不做 `\N{...}` 这类完整 repr 复刻。
 */
function reprString(value) {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/gu, (char) => `\\x${char.codePointAt(0).toString(16).padStart(2, '0')}`)
  if (escaped.includes("'") && !escaped.includes('"')) {
    return `"${escaped}"`
  }
  return `'${escaped.replaceAll("'", "\\'")}'`
}

/**
 * `repr(value)` 的等价渲染（数值、字符串、布尔、None、list、dict）。
 * @param {unknown} value - 任意值。
 * @returns {string} repr 文本。
 * @remarks 整数值的 `float` 无法与 `int` 区分，二者都渲染成整数字面量（源实现渲染 `99.0`）。
 */
function _pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
    return String(value)
  }
  if (typeof value === 'string') return reprString(value)
  if (Array.isArray(value)) return `[${value.map((item) => _pyRepr(item)).join(', ')}]`
  if (isMapping(value)) {
    const parts = Object.keys(value).map((key) => `${reprString(key)}: ${_pyRepr(value[key])}`)
    return `{${parts.join(', ')}}`
  }
  return String(value)
}

/**
 * Python `str.isdigit()` 的近似判定（ASCII 与全角数字；`\p{Nd}` 全类只用于判定）。
 * @param {string} text - 待判定的文本（不含符号）。
 * @returns {boolean} 全是数字字符时为 true。
 */
function isDigitRun(text) {
  if (text.length === 0) return false
  return /^[0-9\p{Nd}]+$/u.test(text)
}

/**
 * 把纯数字串转成整数（只认 ASCII 与全角数字）。
 * @param {string} text - 已确认是数字串的文本。
 * @returns {number|null} 整数值；含无法转换的数字字符（如阿拉伯-印度数字）时为 `null`。
 */
function digitsToInt(text) {
  let normalized = ''
  for (const character of text) {
    const code = character.codePointAt(0)
    if (code >= 0x30 && code <= 0x39) normalized += character
    else if (code >= 0xff10 && code <= 0xff19) normalized += String(code - 0xff10)
    else return null
  }
  return Number.parseInt(normalized, 10)
}

/**
 * 构造一条 hard 级诊断（`source` 固定为 `chapter_design`）。
 * @param {string} code - 稳定诊断码。
 * @param {string} message - 中文说明（逐字照抄源实现）。
 * @param {unknown} valueRange - 出问题的字段或范围。
 * @param {string} suggestion - 修复建议。
 * @returns {Record<string, unknown>} 诊断对象，字段顺序与源实现一致。
 */
export function _finding(code, message, valueRange, suggestion) {
  return {
    code,
    severity: 'hard',
    message,
    range: valueRange,
    evidence: '',
    source: 'chapter_design',
    suggestion,
  }
}

/**
 * 把章节号正规化成正整数；**区分省略、合法、存在但非法**三种情况。
 *
 * 旧实现把所有非法值都折成 `None`，而一致性门"两侧都有值才比较"——于是
 * `chapter=99.0`（浮点）、`chapter=-99`、`pov=[{"id":…}]`（POV 写成对象数组）
 * 都被当成"没声明"，原始矛盾内容照样进入提示词。
 *
 * 要求：布尔、非正数、无法**无损**解释的数字与文本一律拒绝。`99.0` 与 `"99"`
 * 这类可无损解释的仍按整数处理（保留既有兼容），但 `99.5` 不行——截断成 99
 * 会悄悄改掉作者写下的东西。
 *
 * @param {unknown} value - 待正规化的值。
 * @param {object} options - 选项。
 * @param {string} options.field - 诊断里的 `range` 字段名。
 * @param {string} options.source - 诊断文案前缀（`"章节请求"` / `"章节设计"`）。
 * @returns {[number|null, Record<string, unknown>|null]} `[章号, 诊断]`；省略时为 `[null, null]`。
 * @remarks 源实现在字符串分支里用 `lstrip("-")` 判定、用 `int(value.strip())` 转换：
 *   `"--5"` 这类多前导负号的输入在 Python 侧会抛 `ValueError`，本移植改为报
 *   `invalid_chapter_number` 结构诊断（不新增异常类型，也不会漏过检查）。
 */
export function _chapterField(value, { field, source }) {
  if (value === null || value === undefined) return [null, null]
  if (typeof value === 'boolean') {
    return [null, _finding('invalid_chapter_number',
      `${source}的章节号是布尔值，必须是正整数。`, field,
      '把章节号写成整数（例如 2）。')]
  }
  let number
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      return [null, _finding('invalid_chapter_number',
        `${source}的章节号 ${_pyRepr(value)} 不是整数，不能无损解释为章号。`,
        field, '把章节号写成整数。')]
    }
    number = value
  } else if (typeof value === 'string' && isDigitRun(value.trim().replace(/^-/, ''))) {
    const parsed = digitsToInt(value.trim().replace(/^-/, ''))
    if (parsed === null) {
      return [null, _finding('invalid_chapter_number',
        `${source}的章节号结构不受支持：${_pyRepr(value)}。`, field,
        '章节号必须是正整数（或可无损解释为整数的字符串）。')]
    }
    number = value.trim().startsWith('-') ? -parsed : parsed
  } else {
    return [null, _finding('invalid_chapter_number',
      `${source}的章节号结构不受支持：${_pyRepr(value)}。`, field,
      '章节号必须是正整数（或可无损解释为整数的字符串）。')]
  }
  if (number < 1) {
    return [null, _finding('invalid_chapter_number',
      `${source}的章节号必须为正整数，实际 ${number}。`, field,
      '改成 ≥ 1 的整数。')]
  }
  return [number, null]
}

/**
 * 兼容旧调用：只取值，不体检。新代码请用 {@link _chapterField}。
 * @param {unknown} value - 任意值。
 * @returns {number|null} 章号，或 `null`（省略或非法）。
 */
export function _asChapterNumber(value) {
  return _chapterField(value, { field: 'chapter', source: '' })[0]
}

/**
 * 解析 `pov` 支持的结构，返回 `[实体 ID 列表, 结构诊断]`。
 *
 * 支持三种写法：`[{"id": "CHAR-A", "alias": "甲"}]`、`["CHAR-A"]`、`"CHAR-A"`。
 * **不认识的元素一律报结构错误**，不静默滤掉——静默过滤会把"矛盾的设计"变成
 * "没声明视角"，随后照样生成。
 *
 * @param {unknown} value - `pov` 字段的值。
 * @param {object} options - 选项。
 * @param {string} options.source - 诊断文案前缀（`"章节请求"` / `"章节设计"`）。
 * @returns {[string[], Record<string, unknown>[]]} `[去重后的实体 ID 列表, 诊断列表]`。
 */
export function _povEntryIds(value, { source }) {
  if (value === null || value === undefined) return [[], []]
  let candidates
  if (typeof value === 'string') {
    candidates = [value]
  } else if (Array.isArray(value)) {
    candidates = [...value]
  } else {
    return [[], [_finding('invalid_pov',
      `${source}的 pov 结构不受支持：${_pyTypeName(value)}。`, 'pov',
      '用实体 ID 数组、ID 字符串，或 [{id, alias}] 数组。')]]
  }
  const ids = []
  const errors = []
  for (const [index, item] of candidates.entries()) {
    let entity
    if (isMapping(item)) {
      const candidate = item.id
      if (typeof candidate !== 'string' || candidate.trim() === '') {
        errors.push(_finding(
          'invalid_pov',
          `${source}的 pov[${index}] 对象缺少非空 id。`, `pov[${index}]`,
          '为每个 POV 条目补上稳定实体 ID。'))
        continue
      }
      entity = candidate
    } else if (typeof item === 'string' && item.trim() !== '') {
      entity = item
    } else {
      errors.push(_finding(
        'invalid_pov',
        `${source}的 pov[${index}] 既不是实体 ID 字符串，也不是含 id 的对象。`,
        `pov[${index}]`, '改成实体 ID 字符串或 {id: …} 对象。'))
      continue
    }
    const text = entity.trim()
    if (!ids.includes(text)) ids.push(text)
  }
  if (candidates.length === 0) {
    errors.push(_finding('invalid_pov', `${source}的 pov 是空数组，无法判断视角。`,
      'pov', '至少给一个允许的 POV 实体 ID，或省略该字段。'))
  }
  return [ids, errors]
}

/**
 * 请求声明的 POV 实体 ID 列表（按声明顺序、去重、保留原大小写）。
 *
 * `pov` 允许三种写法：`[{"id": "CHAR-A", "alias": "甲"}]`、`["CHAR-A"]`、`"CHAR-A"`（单值简写）。
 *
 * @param {unknown} request - 章节请求（非对象按空请求处理）。
 * @returns {string[]} 实体 ID 列表（结构非法时为 `[]`）。
 */
export function requestPovIds(request) {
  if (!isMapping(request)) return []
  return _povEntryIds(request.pov, { source: '章节请求' })[0]
}

/**
 * 请求里声明的 `{别名: 实体ID}` 映射。
 *
 * 它只是**补充**给请求自身的 POV 集合用的：允许设计侧用作者习惯的显示名指代
 * 同一个实体。实体身份仍然是 ID——比较的主键永远优先取 ID。
 *
 * @param {unknown} request - 章节请求（非对象按空请求处理）。
 * @returns {Record<string, string>} 别名 → 实体 ID；重复别名保留**首次**出现的那条。
 */
export function requestPovAliases(request) {
  if (!isMapping(request)) return {}
  const raw = request.pov
  let items = []
  if (typeof raw === 'string' || isMapping(raw)) items = [raw]
  else if (Array.isArray(raw)) items = [...raw]
  const aliases = {}
  for (const item of items) {
    if (!isMapping(item)) continue
    const entity = item.id
    const alias = item.alias
    if (typeof entity === 'string' && entity.trim() !== ''
      && typeof alias === 'string' && alias.trim() !== '') {
      const key = alias.trim()
      if (!Object.hasOwn(aliases, key)) aliases[key] = entity.trim()
    }
  }
  return aliases
}

/**
 * 设计侧声明的视角 ID 列表与结构诊断（与请求侧同一套结构校验）。
 * @param {Record<string, unknown>} design - 章节设计。
 * @returns {[string[], Record<string, unknown>[]]} `[实体 ID 列表, 诊断列表]`。
 * @remarks 源实现先判 `"pov" not in design`：字段缺失时**不做任何结构校验**。
 */
export function _designPovIds(design) {
  if (!Object.hasOwn(design, 'pov')) return [[], []]
  return _povEntryIds(design.pov, { source: '章节设计' })
}

/**
 * 在跨对象一致性检查**之前**校验字段结构。
 *
 * 与 {@link reviewRequestConsistency} 分开，是为了让"结构坏了"与"两侧矛盾"
 * 两种失败在诊断上可区分：前者说明输入本身不合法，后者说明两个合法输入对不上。
 * 两者都必须在调用模型与创建记录之前拦住。
 *
 * @param {Record<string, unknown>} request - 章节请求。
 * @param {Record<string, unknown>} design - 章节设计。
 * @returns {{ok: boolean, errors: Record<string, unknown>[]}} 结构校验报告。
 */
export function validateRequestDesignTypes(request, design) {
  const errors = []
  if (isMapping(request) && Object.hasOwn(request, 'chapter')) {
    const problem = _chapterField(request.chapter, { field: 'chapter', source: '章节请求' })[1]
    if (problem) errors.push(problem)
  }
  if (isMapping(design) && Object.hasOwn(design, 'chapter')) {
    const problem = _chapterField(design.chapter, { field: 'chapter', source: '章节设计' })[1]
    if (problem) errors.push(problem)
  }
  if (isMapping(request)) {
    errors.push(..._povEntryIds(request.pov, { source: '章节请求' })[1])
  }
  if (isMapping(design)) {
    errors.push(..._designPovIds(design)[1])
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 章节请求与章节设计的一致性门；失败时返回诊断，调用方**不得**调用模型。
 *
 * 只比较**明确声明**的字段：两侧都没写章号时不做任何推断，也不顺带要求
 * `objective` 与 `immediate_goal` 文本一致——两者的粒度本来就可能不同。
 *
 * 结构不合法的字段在这里**算失败**，不算"没声明"。
 *
 * 可接受的设计视角 = 请求的 POV 实体 ID ∪ 请求声明的别名 ∪ 调用方显式给的
 * `povAlias` 映射。别名只是让作者能用习惯的称呼指代同一个实体；实体身份本身
 * 仍按 ID 比较，不会拿别名字符串去当身份。
 *
 * @param {unknown} request - 章节请求。
 * @param {unknown} design - 章节设计。
 * @param {object} [options] - 选项。
 * @param {Record<string, unknown>|null} [options.povAlias=null] - 调用方显式提供的别名映射。
 * @returns {{ok: boolean, errors: Record<string, unknown>[]}} 一致性报告（只读，无副作用）。
 */
export function reviewRequestConsistency(request, design, options = {}) {
  const povAlias = options.povAlias === undefined ? null : options.povAlias
  const errors = []
  if (!isMapping(request) || !isMapping(design)) {
    return { ok: true, errors: [] }
  }

  // 先做结构校验：非法结构在此终结，不再进入比较。
  const structural = validateRequestDesignTypes(request, design)
  if (!structural.ok) return structural

  const alias = { ...requestPovAliases(request) }
  for (const [key, value] of Object.entries(isMapping(povAlias) ? povAlias : {})) {
    alias[_pyStr(key)] = _pyStr(value)
  }
  const requestIds = requestPovIds(request)
  const allowed = [...requestIds]
  for (const [aliasName, entity] of Object.entries(alias)) {
    // 请求里写的是别名的，也要把该实体的 ID 视为允许；反向同理。
    if (requestIds.includes(aliasName) || requestIds.includes(entity)) {
      for (const candidate of [aliasName, entity]) {
        if (!allowed.includes(candidate)) allowed.push(candidate)
      }
    }
  }

  const requestChapter = _asChapterNumber(request.chapter)
  const designChapter = _asChapterNumber(design.chapter)
  if (requestChapter !== null && designChapter !== null && requestChapter !== designChapter) {
    errors.push(_finding(
      'request_design_chapter_mismatch',
      `章节请求声明第 ${requestChapter} 章，章节设计却是第 ${designChapter} 章。`,
      'chapter',
      '让 request.chapter 与 chapter_design.chapter 一致，再重新生成；'
      + '不要让其中一方静默覆盖另一方。',
    ))
  }

  const designPov = _designPovIds(design)[0]
  if (allowed.length > 0 && designPov.length > 0) {
    const outside = designPov.filter((item) => !allowed.includes(item))
    if (outside.length > 0) {
      errors.push(_finding(
        'request_design_pov_mismatch',
        `章节设计选定视角 ${outside.join('、')}，不在请求允许的 POV 内`
        + `（允许：${allowed.join('、')}）。`,
        'pov',
        '让设计视角属于请求的 POV 集合，或修正请求的 POV 列表。',
      ))
    }
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Python `str()` 的等价渲染（只用于别名映射的键值归一）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式（`None` → `None`，`true` → `True`）。
 * @remarks 整数值的 `float` 渲染成整数字面量（见模块头说明）。
 */
function _pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/**
 * `value` 是否"有内容"（`None`、空串、空容器为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 字符串按 `strip()` 后判空，其余按 Python 真值。
 */
export function _present(value) {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') return value.trim().length > 0
  return pyTruthy(value)
}

/**
 * Python `!=` 的近似深度比较（只覆盖 JSON 形状的值）。
 * @param {unknown} left - 左值。
 * @param {unknown} right - 右值。
 * @returns {boolean} 按 Python 语义不相等时为 true。
 * @remarks 布尔与数字按 `True == 1` 的规则比较；`NaN != NaN` 也照抄。
 */
function pyNotEqual(left, right) {
  if (left === right) return false
  if (typeof left === 'number' && typeof right === 'number') return true
  if (typeof left === 'boolean' || typeof right === 'boolean') {
    if (typeof left === 'number' || typeof right === 'number') {
      return Number(left) !== Number(right)
    }
    return true
  }
  if (left === null || left === undefined || right === null || right === undefined) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return true
    return left.some((item, index) => pyNotEqual(item, right[index]))
  }
  if (isMapping(left) && isMapping(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return true
    return leftKeys.some((key) => !Object.hasOwn(right, key) || pyNotEqual(left[key], right[key]))
  }
  return true
}

/**
 * 判断"章节结束状态变化"是否可验证。
 * @param {unknown} value - `required_state_change` 的值。
 * @returns {boolean} 可验证时为 true。
 * @remarks 对象形状要求 `entity` / `field` / `before` / `after` / `verification` 齐全且
 *   `before != after`；字符串形状要求不是泛化套话且（按码点）长度 ≥ 8。
 */
export function _stateChangeIsVerifiable(value) {
  if (isMapping(value)) {
    const required = ['entity', 'field', 'before', 'after', 'verification']
    if (!required.every((key) => _present(value[key]))) return false
    return pyNotEqual(value.before, value.after)
  }
  if (typeof value !== 'string' || value.trim() === '') return false
  const text = value.trim()
  return !GENERIC_STATE_CHANGES.has(text) && [...text].length >= 8
}

/**
 * 返回章节设计门禁报告；失败时只返回诊断，不生成正文。
 * @param {unknown} design - 章节设计。
 * @returns {{ok: boolean, errors: Record<string, unknown>[]}} 报告（只读，无副作用）。
 */
export function reviewChapterDesign(design) {
  const errors = []
  if (!isMapping(design)) {
    return {
      ok: false,
      errors: [_finding('invalid_design', '章节设计必须是对象。', '$', '提供结构化章节设计。')],
    }
  }

  const requiredText = [
    ['immediate_goal', 'missing_immediate_goal', '即时目标'],
    ['opposition', 'missing_opposition', '阻力'],
    ['choice', 'missing_choice', '人物选择'],
    ['cost', 'missing_cost', '选择代价'],
    ['reader_expectation', 'missing_reader_expectation', '读者预期'],
    ['ending_effect', 'missing_ending_effect', '章尾效果'],
  ]
  for (const [field, code, label] of requiredText) {
    if (!_present(design[field])) {
      errors.push(_finding(code, `${label}不可为空。`, field, `补充可验证的${label}。`))
    }
  }

  if (!_present(design.forbidden_revelations)) {
    errors.push(
      _finding(
        'missing_forbidden_revelations',
        '必须列出本章不得提前泄露的信息。',
        'forbidden_revelations',
        '至少列出一个秘密、真相或禁知事实。',
      ),
    )
  }

  const stateChange = design.required_state_change
  if (!_stateChangeIsVerifiable(stateChange)) {
    errors.push(
      _finding(
        'unverifiable_state_change',
        '章节结束状态变化必须包含前后状态和验证依据，不能只写泛化的推进。',
        'required_state_change',
        '写明实体、字段、before、after 和 verification。',
      ),
    )
  }

  const beats = design.scene_beats
  if (!Array.isArray(beats) || beats.length === 0) {
    errors.push(
      _finding('missing_scene_beats', '至少需要一个场景节拍。', 'scene_beats', '用有因果关系的节拍拆分章节。'),
    )
  } else {
    for (const [index, beat] of beats.entries()) {
      if (!isMapping(beat) || !_present(beat.purpose) || !_present(beat.turn)) {
        errors.push(
          _finding(
            'invalid_scene_beat',
            '场景节拍必须说明目的和转折。',
            `scene_beats[${index}]`,
            '补充 purpose 和 turn。',
          ),
        )
        continue
      }
      if (!_present(beat.cause)) {
        errors.push(
          _finding(
            'non_causal_beat',
            '场景节拍不能只是事件清单，必须说明该节拍为何发生。',
            `scene_beats[${index}]`,
            '补充 cause，并说明它如何承接上一节拍。',
          ),
        )
      }
    }
  }

  return { ok: errors.length === 0, errors }
}

/**
 * 源实现里的模块级别名 `validate_chapter_design = review_chapter_design`。
 * @type {typeof reviewChapterDesign}
 */
export const validateChapterDesign = reviewChapterDesign
