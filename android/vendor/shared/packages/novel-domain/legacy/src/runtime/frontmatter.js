/**
 * 创作侧**唯一**的 frontmatter 行式解析器。
 *
 * 为什么单独一个模块：这段逻辑原来在 `compiler.py` 和 `canon_recall.py` 各有一份实现，
 * 两边的取值语义已经漂移过。最典型的一条是 `canon_recall` 用裸 `str.split(",")` 拆内联列表，
 * 于是 ``keywords: ["灯油, 灯焰", 灯芯]`` 被拆成 ``['"灯油', '灯焰"', '灯芯']``；
 * 而它还不认内联映射，``activation: {volume_range: [1, 3]}`` 会整串变成字符串，
 * `_volume_of()` 只能退回 0——同一条卡片在编译层和召回层拿到的是不同的卷号。
 *
 * `canon_recall` 不能直接 ``from .compiler import ...``：`compiler` 在模块级就
 * ``from .canon_recall import recall_canon``，那是循环导入。把它抽到这里，
 * 两侧（以及 `illustration_tags`）共用同一份实现，漂移就不再可能。
 *
 * 与设定侧 `story_bible/contracts.py::parse_frontmatter` 的关系：那份是**契约层**实现，
 * 带 Issue 诊断、缓存与深拷贝，服务于结构校验；本模块是创作侧的读取实现，
 * 只求"取值与设定侧一致"，不做校验。两侧的取值一致性由
 * `tests/test_frontmatter_parser_parity.py` 钉住。
 *
 * **不要**复用设定侧 `src/story-bible/contracts.js` 的 `parseFrontmatter`：
 * 创作侧刻意更宽松（未闭合的 `---`、块标量、破折号数组都退化为"没有值"而不报错）。
 *
 * @module runtime/frontmatter
 */

/**
 * 按顶层逗号切分内联容器的内容，忽略方括号与引号内部的逗号。
 *
 * ``keywords: [灯油, 灯焰], priority: 3`` → ``["keywords: [灯油, 灯焰]", "priority: 3"]``
 * —— 直接在逗号上 split 会把列表拆坏。
 *
 * 尾部空串的处理逐字照抄源实现：`tail.strip()` 非空**或**已有切分结果时都会收尾
 * （因此 `"a,"` → `["a", ""]`），但空串项随后被整体过滤掉，输出永远是 `trim()` 后非空的项。
 * @param {string} body - 内联容器去掉最外层括号后的内容。
 * @returns {string[]} 切分后的项；已剔除空白项。
 */
export function splitInlineItems(body) {
  /** @type {string[]} */
  const items = []
  let depth = 0
  let quote = ''
  /** @type {string[]} */
  let current = []
  for (const char of body) {
    if (quote) {
      current.push(char)
      if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current.push(char)
      continue
    }
    if (char === '[' || char === '{') depth += 1
    else if (char === ']' || char === '}') depth -= 1
    if (char === ',' && depth === 0) {
      items.push(current.join(''))
      current = []
      continue
    }
    current.push(char)
  }
  const tail = current.join('')
  if (tail.trim() !== '' || items.length > 0) items.push(tail)
  return items.filter((item) => item.trim() !== '')
}

/** 纯整数标量：对应 Python `re.fullmatch(r"-?\d+", value)`。 */
const INTEGER = /^-?\d+$/

/**
 * 解析单个标量/内联容器，取值语义与设定侧 `contracts.parse_scalar` 对齐。
 * @param {string} raw - 冒号后未处理的原始片段。
 * @returns {unknown} `""`/布尔/整数/字符串，或内联映射（对象）/内联数组（数组）。
 */
export function parseScalar(raw) {
  const value = raw.trim()
  if (value.startsWith('{') && value.endsWith('}')) {
    // 内联映射：`activation: {keywords: [灯油], always_on: true}`。
    // 设定侧（story_bible.contracts.parse_frontmatter）本来就支持这种写法，
    // 而这里是**手工**解析器——不支持时会把整串当成字符串返回，
    // 于是注入门读不到 keywords/always_on，条目**静默地永远不被注入**。
    /** @type {Record<string, unknown>} */
    const mapping = {}
    for (const item of splitInlineItems(value.slice(1, -1))) {
      if (!item.includes(':')) continue
      const index = item.indexOf(':')
      const key = item.slice(0, index)
      const sub = item.slice(index + 1)
      mapping[key.trim().replace(/^['"]+|['"]+$/g, '')] = parseScalar(sub)
    }
    return mapping
  }
  if (value.startsWith('[') && value.endsWith(']')) {
    return splitInlineItems(value.slice(1, -1))
      .filter((item) => item.trim() !== '')
      .map((item) => parseScalar(item))
  }
  // 以下与设定侧 story_bible.contracts.parse_scalar 对齐（本仓库有 3 份 frontmatter
  // 解析器，取值语义漂移过一次，见 CHANGELOG 1.17.14）。
  // 空值 / null / ~ 是"没有值"，不是字面量字符串。
  if (value === '' || value === 'null' || value === '~') return ''
  // 块标量（| / >）的真实内容在后续行，本行式解析器表达不了：退化为"没有值"，
  // 免得标记被当成字段值。设定侧对同一种写法会明确报 FM_UNSUPPORTED。
  if (value[0] === '|' || value[0] === '>') return ''
  // 只有首尾是**同一个**引号字符时才去掉这一层。旧实现用 strip("'\""), 会把两端
  // 所有引号字符都削掉：`nature: 她叫他"阿夜"` 掉尾引号、`信物: 林夜的信物'` 掉尾引号、
  // `'a"` 退化成 `a`、`"'灯油'"` 退化成 `灯油`。
  if (value.length >= 2 && value[0] === value[value.length - 1] && (value[0] === "'" || value[0] === '"')) {
    return value.slice(1, -1)
  }
  const folded = value.toLowerCase()
  // 源实现用 `str.casefold()`；JS 的 `toLowerCase()` 在 `ß`/`ẞ`/`ﬀ` 等全大写映射字符上
  // 与 casefold 不同（casefold 会展开成多个字符）。这个位置只用于识别布尔字面量，
  // 差异只影响"用这些字符拼出的 true/false"这种输入，故保留 toLowerCase（见报告"已知行为差异"）。
  if (folded === 'true' || folded === 'false') return folded === 'true'
  if (INTEGER.test(value)) return Number.parseInt(value, 10)
  return value
}

/**
 * 按 Python `str.splitlines()` 的边界切分正文。
 *
 * Python 的行边界比 `\n` 宽：`\v`(0x0b)、`\f`(0x0c)、`\x1c`-`\x1e`、`\x85`(NEL)、
 * `\u2028`、`\u2029` 都算换行，且 `\r\n` 只算**一个**边界。frontmatter 正文里
 * 正常不会出现这些字符，但"取值与设定侧一致"是契约，所以逐条对齐。
 * @param {string} content - 原始文本。
 * @returns {string[]} 行列表（不含行尾符）。
 */
function splitLines(content) {
  /** @type {string[]} */
  const lines = []
  let current = ''
  let index = 0
  while (index < content.length) {
    const char = content[index]
    if (char === '\r') {
      if (content[index + 1] === '\n') index += 1
      lines.push(current)
      current = ''
    } else if (char === '\n' || char === '\v' || char === '\f' || char === '\u001c'
      || char === '\u001d' || char === '\u001e' || char === '\u0085'
      || char === '\u2028' || char === '\u2029') {
      lines.push(current)
      current = ''
    } else {
      current += char
    }
    index += 1
  }
  if (current !== '') lines.push(current)
  return lines
}

/** Python `str.isspace()` 覆盖的空白字符集合（JS `String.trim()` 的集合与之不同）。 */
const PY_WHITESPACE = /^[\t\n\v\f\r \u001c\u001d\u001e\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]$/

/**
 * 判定单个字符是否是 Python 语义的空白。
 * @param {string} char - 单字符。
 * @returns {boolean} 是否空白。
 */
function isPythonSpace(char) {
  return char !== '' && PY_WHITESPACE.test(char)
}

/**
 * 去掉首尾的 Python 空白（`str.strip()` 的单参形式）。
 * @param {string} value - 原始文本。
 * @returns {string} 去空白后的文本。
 */
function pythonStrip(value) {
  let start = 0
  let end = value.length
  while (start < end && isPythonSpace(value[start])) start += 1
  while (end > start && isPythonSpace(value[end - 1])) end -= 1
  return value.slice(start, end)
}

/**
 * 解析 ``---`` 包围的一级 frontmatter（含一级嵌套 section）。
 *
 * 只做行式解析：不支持的写法退化为空值或原串，绝不抛错——结构校验是设定侧的职责，
 * 创作侧拿到一个"读不到就是没有"的结果，比抛异常更适合降级写作流程。
 * @param {string} content - 完整文档文本（含 frontmatter 与正文）。
 * @returns {Record<string, unknown>} 解析出的键值对；无 frontmatter 时返回 `{}`。
 */
export function parseFrontmatter(content) {
  const lines = splitLines(content)
  if (lines.length === 0 || pythonStrip(lines[0]) !== '---') return {}
  let end = null
  for (let index = 1; index < lines.length; index += 1) {
    if (pythonStrip(lines[index]) === '---') {
      end = index
      break
    }
  }
  if (end === null) return {}
  /** @type {Record<string, unknown>} */
  const values = {}
  /** @type {Record<string, unknown>|null} */
  let section = null
  for (const line of lines.slice(1, end)) {
    if (!line.includes(':')) continue
    const splitAt = line.indexOf(':')
    let key = line.slice(0, splitAt)
    const raw = line.slice(splitAt + 1)
    if (isPythonSpace(line[0]) && section !== null) {
      section[pythonStrip(key)] = parseScalar(raw)
      continue
    }
    key = pythonStrip(key)
    if (pythonStrip(raw) === '') {
      section = {}
      values[key] = section
    } else {
      values[key] = parseScalar(raw)
      section = null
    }
  }
  return values
}
