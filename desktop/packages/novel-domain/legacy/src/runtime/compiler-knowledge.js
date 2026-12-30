/**
 * 编译器知识解析层：knowledge 分区、truth 关联与 POV 可见性的纯解析。
 *
 * 本模块是 `compiler.py` 拆分出来的**下层**：只做文本解析与判定，**不读文件、不扫目录**。
 * 因此 `compiler-sources.js` 可以安全地 import 它，而它绝不 import 那两个模块
 * （避免循环依赖——`canon_recall` 与 `frontmatter` 的注释里记录过同一个坑）。
 *
 * 边界（整理时冻结，不得顺手改动）：
 *
 * - **POV 安全**：未知桶只产出**脱敏指针**（主题词 + 不揭示提示），绝不携带真相原文；
 *   名单存在但未点名当前 POV 时保守归入 `does_not_know`。
 * - 注解括号（`（已知者：…；truth: …）`）在注入前剥离，元信息不外泄。
 * - `topicOf` 的降级与截断规则原样保留：切不动时退化为『存在隐藏事实』，
 *   绝不把整句真相当作主题词。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/compiler_knowledge.py`。
 *
 * 移植层差异（不影响任何可见文案与返回值形状）：
 *
 * - Python 的 `str.strip(" ，,；;")` 是**字符集**语义（去掉两端任意属于该集合的字符），
 *   JS 的 `trim()` 做不到，因此本文件用 {@link stripChars} 复刻。
 * - `str.startswith(("a","b"))` 用 {@link startsWithAny} 复刻。
 * - `tuple[str, ...]` / `set[str]` 直接用 JS 数组与 `Set`：**顺序敏感**的地方（
 *   `KNOWN_ANNOTATORS`、`UNKNOWN_ANNOTATORS`、`_QUESTION_TAILS`、`UNKNOWN_MARKERS`
 *   的迭代）保持源实现的数组顺序，因为第一个命中的标记决定结果。
 * - `re.split(..., maxsplit=1)[0]` → `String.prototype.split` + `[0]`；
 *   `str.split(sep, 1)[0]` → `indexOf` 截断（含 `sep` 时的行为完全一致）。
 * - 源实现只在 `__all__` 里导出 8 个名字，但 `compiler-sources.py` 需要
 *   `ID_LINE_RE` 这一**私有名**：见 {@link idLineMatches}。
 *
 * @module runtime/compiler-knowledge
 */

/** 源实现的 `__all__`。 */
export const __all__ = [
  'KNOWN_ANNOTATORS',
  'UNKNOWN_ANNOTATORS',
  'stripAnnotations',
  'annotatedNames',
  'topicOf',
  'knowledgeEntries',
  'knowledgeTruthLinks',
  'truthIdOf',
]

/**
 * knowledge 条目的 ID 行：`- K-001 正文` / `## F-001 线索名`。
 *
 * 与 `compiler.py` / `compiler-sources.py` 共用同一模式；本模块是**唯一来源**，
 * `compiler-sources.js` 通过 {@link idLineMatches} 转发使用。
 */
export const ID_LINE_PATTERN = '^[-*]?\\s*([A-Z]{1,6}-\\d{3,}|[A-Z]{2,}-[A-Z0-9\\u4e00-\\u9fff-]+)\\s*(?:[:：]\\s*)?(.*)$'

/** `ID_LINE_PATTERN` 的已编译形式（无 `u` 标志，与 Python 的默认字符类语义一致）。 */
export const ID_LINE_RE = new RegExp(ID_LINE_PATTERN)

export const KNOWN_MARKERS = ['已知者', '已知', '知道', '知晓']
export const UNKNOWN_MARKERS = ['未知者', '不知道', '未被告知', '不知', '误解者', '未确认']

export const KNOWN_ANNOTATORS = ['已知者', '已知', '知道', '知晓']
export const UNKNOWN_ANNOTATORS = ['未知者', '不知道', '未被告知', '不知', '误解者', '未确认']

/**
 * 括号注解关键字：命中后整段括号在注入前被剥离（元信息不外泄给写作模型）。
 * @type {string[]}
 */
const ANNOTATION_KEYWORDS = [
  '已知者', '未知者', '误解者', '未确认', '不知道', '未被告知',
  'truth:', 'truth：', 'TRUTH', '公共常识', '公开', '未公开',
]

/** 括号注解模式：不含嵌套的括号对（与源实现逐字符相同）。 */
const ANNOTATION_PAREN_RE = /[（(]([^（()）]*)[）)]/

/** 散文行 knowledge 的行首视角桶（兼容真实项目写法）。 */
export const PROSE_KNOWLEDGE_RE = /^(?<who>[^：:]{0,10}?)(?<status>已知者|未知者|知道|知晓|不知道|未被告知|误解者|未确认|已知|未知|误解|信息差)[：:]/

const PROSE_KNOWN = new Set(['已知', '已知者', '知道', '知晓', '已确认'])
const PROSE_UNKNOWN = new Set(['未知', '未知者', '不知道', '未被告知', '误解', '误解者', '未确认'])

const CLAUSE_SPLIT_RE = /[；;。]/

/** `(?:truth|TRUTH|真相)\s*[:：]\s*(SB-TRUTH-[A-Z0-9_-]+)`。 */
export const TRUTH_ANNOTATION_RE = /(?:truth|TRUTH|真相)\s*[:：]\s*(SB-TRUTH-[A-Z0-9_-]+)/

/** @type {string[]} */
const QUESTION_TAILS = [
  '的来源', '的成因', '的原因', '的由来', '的真相', '的底细', '的来历',
  '由谁', '是谁', '为何', '为什么', '怎么回事', '在哪里', '在何处',
  '是否', '有没有', '会不会', '怎样', '怎么',
  '的内容', '的流程', '的后半部', '的前半部', '的真实流程', '的操作',
  '后半部内容', '前半部内容', '后续内容', '具体内容',
]

/** 掩码指针的固定后缀：不携带真相内容本身。 */
export const MASKED_SUFFIX = '（存在未向本视角公开的真相，本章不得主动揭示）'
export const GAP_POINTER = '角色间存在信息差（相关细节不注入，写作时按各视角已知范围处理）'
export const FALLBACK_TOPIC = '存在隐藏事实'

// --------------------------------------------------------------------------
// 通用小工具（复刻 Python 字符串语义）
// --------------------------------------------------------------------------

/**
 * Python `str.strip(chars)` 的等价物：去掉**两端**任意属于 `chars` 的字符。
 * @param {string} text - 原始文本。
 * @param {string} chars - 字符集合（不是子串）。
 * @returns {string} 去掉两端集合内字符后的文本。
 */
function stripChars(text, chars) {
  const set = new Set(chars)
  let start = 0
  let end = text.length
  while (start < end && set.has(text[start])) start += 1
  while (end > start && set.has(text[end - 1])) end -= 1
  return text.slice(start, end)
}

/**
 * Python `str.strip()` 的等价物（Unicode 空白，含全角空格）。
 * @param {string} text - 原始文本。
 * @returns {string} 结果。
 */
function pyStrip(text) {
  return text.replace(/^[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/u, '')
    .replace(/[\s\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$/u, '')
}

/**
 * Python `str.startswith(prefixes)` 的等价物（元组形式：命中任意一个即为真）。
 * @param {string} text - 待判定文本。
 * @param {string[]|string} prefixes - 前缀或前缀集合。
 * @returns {boolean} 是否以其中之一开头。
 */
function startsWithAny(text, prefixes) {
  const list = typeof prefixes === 'string' ? [prefixes] : prefixes
  return list.some((prefix) => text.startsWith(prefix))
}

/**
 * Python `text.split(sep, 1)[0]` 的等价物：只切第一刀，取前半段。
 * @param {string} text - 原始文本。
 * @param {string} sep - 分隔符。
 * @returns {string} 第一个分隔符之前的文本（无分隔符时为原文）。
 */
function splitFirst(text, sep) {
  const index = text.indexOf(sep)
  return index < 0 ? text : text.slice(0, index)
}

/**
 * Python `re.split(pattern, text, maxsplit=1)[0]` 的等价物：按模式切一刀取前半段。
 *
 * 源实现用它做 `re.split(r"[（(]", raw, maxsplit=1)[0]`；`y` 标志会破坏 `lastIndex`
 * 语义，因此这里统一去掉 `g`/`y` 后自带 `g`。
 * @param {string} text - 原始文本。
 * @param {RegExp} pattern - 分隔模式。
 * @returns {string} 第一处匹配之前的文本（无匹配时为原文）。
 */
function splitOnceHead(text, pattern) {
  const flags = pattern.flags.replace(/[gy]/gu, '')
  const match = new RegExp(pattern.source, `${flags}g`).exec(text)
  return match === null ? text : text.slice(0, match.index)
}

/**
 * Python `pattern.match(raw)`：从**行首**按 `^` 匹配，返回捕获组数组或 `null`。
 *
 * 源实现把 `ID_LINE_RE` 当私有名转发给 `compiler_sources`（`compiler_sources.py:50`）。
 * @param {string} raw - 待匹配文本。
 * @returns {RegExpExecArray|null} 匹配结果（含 `match[0..2]`）或 `null`。
 */
export function idLineMatches(raw) {
  return ID_LINE_RE.exec(raw)
}

// --------------------------------------------------------------------------
// 注解剥离与名单提取
// --------------------------------------------------------------------------

/**
 * 去掉事实行里"（已知者：…；truth: …）"这类注解括号，只留事实正文。
 *
 * 只剥离内容含注解关键字的括号（含嵌套中英文括号）；不含注解的括号（如
 * "（她叫他阿夜）"）可能是正文一部分，原样保留。
 *
 * 实现与源实现同为"循环 + 首个命中即删 + 重扫"：每删掉一处就从头重扫，
 * 因此嵌套括号是**自内向外**被消费的，剥离结果与 Python 逐字符相同。
 *
 * @param {string} raw - 事实行原文。
 * @returns {string} 剥离注解后的正文（两端可能被再 strip 一次）。
 */
export function stripAnnotations(raw) {
  let text = raw
  let changed = true
  while (changed) {
    changed = false
    const pattern = new RegExp(ANNOTATION_PAREN_RE.source, 'g')
    let match = pattern.exec(text)
    while (match !== null) {
      if (ANNOTATION_KEYWORDS.some((keyword) => match[1].includes(keyword))) {
        text = text.slice(0, match.index) + text.slice(match.index + match[0].length)
        text = stripChars(text, ' ，,；;')
        changed = true
        break
      }
      match = pattern.exec(text)
    }
  }
  return text
}

/**
 * 提取括号标注中的名单，例如（已知者：苏璃、陈长老）-> `{苏璃, 陈长老}`。
 *
 * 迭代顺序敏感：`annotators` 的**数组顺序**决定命中哪个标注词，
 * 因此调用方必须传源实现同序的常量（{@link KNOWN_ANNOTATORS} / {@link UNKNOWN_ANNOTATORS}）。
 *
 * @param {string} raw - 含标注的原文。
 * @param {string[]} annotators - 标注词（按源实现顺序）。
 * @returns {Set<string>} 名单集合（不含以 未知/已知/未告知 开头的残片）。
 */
export function annotatedNames(raw, annotators) {
  const names = new Set()
  for (const segment of raw.split(/[（(]/u).slice(1)) {
    for (const annotator of annotators) {
      const at = segment.indexOf(annotator)
      if (at < 0) continue
      const after = segment.slice(at + annotator.length)
      const chopped = pyStrip(pyLstripChars(after, '：: '))
      for (const rawChunk of chopped.split(/[）)、，,;；\s]/u)) {
        const chunk = pyStrip(rawChunk)
        if (chunk && !startsWithAny(chunk, ['未知', '已知', '未告知'])) names.add(chunk)
      }
    }
  }
  return names
}

/**
 * Python `str.lstrip(chars)`：去掉**左侧**任意属于 `chars` 的字符。
 * @param {string} text - 原始文本。
 * @param {string} chars - 字符集合。
 * @returns {string} 结果。
 */
function pyLstripChars(text, chars) {
  const set = new Set(chars)
  let start = 0
  while (start < text.length && set.has(text[start])) start += 1
  return text.slice(start)
}

/**
 * 从 knowledge 行括号注释里提取（truth: SB-TRUTH-XXX）关联；无则 `null`。
 * @param {string} raw - knowledge 行原文。
 * @returns {string|null} truth ID 或 `null`。
 */
export function truthIdOf(raw) {
  const match = TRUTH_ANNOTATION_RE.exec(raw)
  return match ? match[1] : null
}

// --------------------------------------------------------------------------
// 脱敏主题词
// --------------------------------------------------------------------------

/**
 * 从未知条目中提取不泄漏真相的主题词。
 *
 * 把括号注释、已知者/未知者标注剥离后，取"…是/为/来自/出身…"之前的主语；
 * 无法可靠拆分时退化为『该事实』（{@link FALLBACK_TOPIC}），绝不保留完整真相文本。
 *
 * @param {string} raw - 未知条目原文。
 * @returns {string} `"<主语>的真相"`，或无法切分时的 {@link FALLBACK_TOPIC}。
 */
export function topicOf(raw) {
  let text = splitOnceHead(raw, /[（(]/u).trim()
  for (const marker of UNKNOWN_MARKERS) {
    text = splitFirst(text, marker).trim()
  }
  for (const connector of ['是', '为', '来自', '出身', '就是', '等于']) {
    if (text.includes(connector)) {
      text = splitFirst(text, connector).trim()
      break
    }
  }
  text = stripChars(text, '，。、：: ')
  // 散文疑问句尾巴（"X的来源/成因/由谁…"）：只保留对象主语，不把追问细节当主题。
  for (const tail of QUESTION_TAILS) {
    if (text.includes(tail)) {
      text = splitFirst(text, tail).trim()
      break
    }
  }
  // 仍切不动的主语化长句（无连接词/疑问尾的陈述，如"主家连夜转移了石料"）：
  // 截断到首个谓语动词（了/在/把/给/被/往/向/到…），避免整句真相进入保密指针。
  for (const verbMarker of ['了', '在', '把', '给', '被', '往', '向', '进', '去', '是', '有']) {
    const index = text.indexOf(verbMarker)
    if (index > 0 && index < 10) {
      text = text.slice(0, index).trim()
      break
    }
  }
  if (!text) return FALLBACK_TOPIC
  return `${text}的真相`
}

// --------------------------------------------------------------------------
// knowledge 条目解析
// --------------------------------------------------------------------------

/**
 * 把散文 knowledge 行按分号/句号切成独立短句，去掉空壳与括号注解。
 * @param {string} text - 散文正文（不含视角桶前缀）。
 * @returns {string[]} 短句列表（保序）。
 */
export function splitProseClauses(text) {
  const clauses = []
  for (const rawChunk of text.split(CLAUSE_SPLIT_RE)) {
    const chunk = stripChars(stripAnnotations(rawChunk), ' ，,、：:；;。')
    if (chunk) clauses.push(chunk)
  }
  return clauses
}

/**
 * 尝试把一行散文 knowledge 解析进 `knows` / `does_not_know`。
 *
 * 返回 `true` 表示该行已被散文桶逻辑消费（调用方不要再走 ID 条目逻辑）。
 * 规则（POV 安全）：
 * - 未知桶且视角=当前 POV（或无视角）→ 逐短句只进脱敏指针；
 * - 未知桶但视角是"别人"→ 该短句不注入（防把他人秘密当成本视角信息）；
 * - 已知桶且视角=当前 POV（或无视角）→ 逐短句进 knows（剥注解）；
 * - 信息差桶 → 只给通用指针，不携带具体内容；
 * - 已知桶视角是"别人"→ 保守不注入（本视角未必知道，宁缺勿泄）。
 *
 * 副作用：直接**原地追加**到传入的 `knows` / `does_not_know` 数组（与源实现一致）。
 *
 * @param {string} body - 去掉列表符号后的行正文。
 * @param {Set<string>|null} povLabels - 当前 POV 标签集合（`null` 表示旧调用，只按标记词分流）。
 * @param {Array<{id: string, text: string}>} knows - 已知条目累加器。
 * @param {Array<{id: string, text: string}>} doesNot - 未知/信息差条目累加器。
 * @returns {boolean} 该行是否已被散文桶消费。
 */
export function parseProseKnowledgeLine(body, povLabels, knows, doesNot) {
  const match = PROSE_KNOWLEDGE_RE.exec(body)
  if (!match) return false
  const who = match.groups.who.trim()
  const status = match.groups.status
  const rest = body.slice(match[0].length).trim()
  if (!rest) return true // 空桶行：已消费但无内容
  const perspectiveApplies = (!who)
    || (povLabels !== null && povLabels !== undefined && povLabels.has(who))
    || (who === '主角' && povLabels !== null && povLabels !== undefined
      && (povLabels.has('主角') || povLabels.has('我')))
  const clauses = splitProseClauses(rest)
  const base = Math.max(doesNot.length + knows.length + 1, 1)

  /**
   * 追加一条脱敏指针（只带主题词 + 固定后缀，绝不带真相原文）。
   * @param {string} clause - 待脱敏短句。
   * @param {number} index - 短句下标（决定 `K-###` 编号）。
   * @returns {void}
   */
  const emitMasked = (clause, index) => {
    const topic = topicOf(clause)
    doesNot.push({
      id: `K-${String(base + index).padStart(3, '0')}`,
      text: `${topic}${MASKED_SUFFIX}`,
    })
  }

  for (let index = 0; index < clauses.length; index += 1) {
    const clause = clauses[index]
    if (PROSE_KNOWN.has(status)) {
      if (perspectiveApplies) {
        knows.push({ id: `K-${String(base + index).padStart(3, '0')}`, text: clause })
      }
      // 别人已知而本视角未必知道：不注入，防止把他人视角知识当作本视角事实。
    } else if (PROSE_UNKNOWN.has(status)) {
      if (perspectiveApplies) emitMasked(clause, index)
      // 别人未知：与本视角知情无关，不注入。
    } else { // 信息差
      doesNot.push({
        id: `K-${String(base + index).padStart(3, '0')}`,
        text: GAP_POINTER,
      })
    }
  }
  return true
}

/**
 * 把 `knowledge/character-knowledge.md` 的列表项按当前 POV 分为 knows / does_not_know。
 *
 * 支持两种写法：
 * A. 契约单行（见 memory 模板）：
 *      `- K-001 林夜是魔尊转世（已知者：陈长老；未知者：苏璃）`
 * B. 真实项目散文行（兼容）：
 *      `- 主角已知：…；…`
 *      `- 主角未知：…的成因；…的来源`
 *      `- 信息差：验收处知晓"另一本账"，主角只有局部证据`
 *
 * 判定规则（按"世界真相 ≠ 角色所知"过滤）：
 * - 若 POV 出现在"未知者/未被告知/误解者"名单或散文"未知"桶 → 真相进入
 *   `does_not_know`，且只保留脱敏指针（主题词），绝不携带真相内容本身；
 * - 否则若 POV 出现在"已知者"名单 / 散文"已知"桶 → 真相可注入 `knows`；
 * - 条目带名单但未点名 POV → 保守归入 `does_not_know`（脱敏）；
 * - 条目无任何名单 → 视为公共事实进入 `knows`。
 *
 * `povLabels` 缺省为 `null` 时退化为仅按标记词分流（兼容旧调用）。
 *
 * @param {string} content - 文件全文。
 * @param {Set<string>|null} [povLabels] - 当前 POV 的标签集合（角色 ID 与别名），或 `null`。
 * @returns {{knows: Array<{id: string, text: string}>, does_not_know: Array<{id: string, text: string}>}}
 *   分组结果；字段名照抄源实现（落盘/入 packet 的形状不变）。
 */
export function knowledgeEntries(content, povLabels = null) {
  const knows = []
  const doesNot = []
  for (const line of content.split(/\r\n|\r|\n/u)) {
    const stripped = line.trim()
    if (!stripped.startsWith('-') && !stripped.startsWith('*')) continue
    const body = pyLstripChars(stripped, '-* ').trim()
    if (!body) continue
    // 散文桶写法优先；消费掉就不再走 ID 条目逻辑。
    if (parseProseKnowledgeLine(body, povLabels, knows, doesNot)) continue
    const match = idLineMatches(body)
    const itemId = match ? match[1] : ''
    const raw = ((match ? match[2] : body).trim()) || body

    const knownNames = annotatedNames(raw, KNOWN_ANNOTATORS)
    const unknownNames = annotatedNames(raw, UNKNOWN_ANNOTATORS)
    const entryId = itemId || `K-${String(doesNot.length + knows.length + 1).padStart(3, '0')}`

    /**
     * 追加本条目的脱敏指针（闭包捕获 `entryId` 与 `raw`，与源实现闭包同形）。
     * @returns {void}
     */
    const masked = () => {
      const topic = topicOf(raw)
      doesNot.push({ id: entryId, text: `${topic}${MASKED_SUFFIX}` })
    }

    if (povLabels === null || povLabels === undefined) {
      if (UNKNOWN_MARKERS.some((marker) => raw.includes(marker))) masked()
      else knows.push({ id: entryId, text: stripAnnotations(raw) })
      continue
    }

    const hitUnknown = [...povLabels].some((label) => unknownNames.has(label))
    const hitKnown = [...povLabels].some((label) => knownNames.has(label))
    if (hitUnknown) {
      masked()
    } else if (hitKnown) {
      knows.push({ id: entryId, text: stripAnnotations(raw) })
    } else if (knownNames.size > 0 || unknownNames.size > 0) {
      // 名单存在但未点名当前 POV：保守视为不知道（不泄漏给他人真相）。
      masked()
    } else {
      knows.push({ id: entryId, text: stripAnnotations(raw) })
    }
  }
  return { knows, does_not_know: doesNot }
}

/**
 * knowledge 台账中带 truth 关联的条目 -> 该 truth 的已知/未知者名单。
 *
 * 返回 `{truthId: {known: Set, unknown: Set}}`，供 A2 判断"某个真相是否对当前 POV 可见"。
 * 只读解析，不写文件。
 *
 * @param {string} content - 文件全文。
 * @returns {Map<string, {known: Set<string>, unknown: Set<string>}>} truth 关联表（保持首次出现顺序）。
 */
export function knowledgeTruthLinks(content) {
  const links = new Map()
  for (const line of content.split(/\r\n|\r|\n/u)) {
    const stripped = line.trim()
    if (!stripped.startsWith('-') && !stripped.startsWith('*')) continue
    const body = pyLstripChars(stripped, '-* ').trim()
    if (!body) continue
    const truthId = truthIdOf(body)
    if (!truthId) continue
    let entry = links.get(truthId)
    if (entry === undefined) {
      entry = { known: new Set(), unknown: new Set() }
      links.set(truthId, entry)
    }
    for (const name of annotatedNames(body, KNOWN_ANNOTATORS)) entry.known.add(name)
    for (const name of annotatedNames(body, UNKNOWN_ANNOTATORS)) entry.unknown.add(name)
  }
  return links
}
