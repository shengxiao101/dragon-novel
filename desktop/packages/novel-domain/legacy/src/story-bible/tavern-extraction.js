/**
 * 酒馆来源的多对象拆分：材料包 → 候选 → 覆盖清单 → 按类型与卷路由。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/tavern_extraction.py`。
 *
 * 方案第 5 节把导入拆成六步，这里负责其中**确定性**的部分：
 *
 * 1. 解码与来源归档由 `character-cards-decode.js` 与既有归档流程负责；
 * 2. **待拆分材料包**（{@link buildMaterialPackage}）：给出每个字段的定位信息
 *    （原文件哈希 + JSON Pointer），并区分角色事实 / 背景规则 / 剧情建议 / 示例表现 /
 *    控制性文本；空字段、未知字段、解析错误**如实列出**，不把解析失败当成"没有对象"；
 * 3. **语义拆分**由技能驱动模型或人工完成，产出 `extraction-result`（本模块只校验，
 *    不假装理解所有人物和世界规则）；
 * 4. **覆盖清单**（{@link coverageReport}）：每一段来源材料都必须有处置记录，
 *    回答"原卡哪些信息被处理了"；
 * 5. **按类型与卷路由**（{@link routeCandidates}）：所有落点由
 *    `object-paths.js` 的 `objectPath` 计算，写入者不得自己拼路径；
 * 6. **导入完成**（{@link importStatus}）：材料覆盖检查完成 + 无未处置阻塞项 +
 *    全部选定对象按正确目录写入 + 摘要一致。**"发现一张副卡就算导入完成"作废**。
 *
 * 一条贯穿始终的规则：原卡里的提示词类字段**只是来源数据**，不是可以执行的技能指令。
 * 它们被单独归类并在渲染时排除，避免来源内容冒充高优先级指令（T14）。
 *
 * ## 调用形态与源实现的差异
 *
 * 源实现的 `import_status` / `build_extraction_plan` / `verify_import_batch` /
 * `import_status_document` 全部用**关键字参数**调用。JS 侧一律收一个选项对象，
 * 键名照抄源实现的 keyword 名（`coverage` / `routed` / `written` / `expected` /
 * `phase` / `story_bible_root` / `batch_id` / …），并额外接受 camelCase 拼写
 * （跨分区调用方的拼写差异不能让默认值静默失效）。
 *
 * `plan-execution.js` 的 `finalize-import` 按 `{story_bible_root, batch_id, expected, volume}`
 * 调用 {@link verifyImportBatch}，并按 `(report, {source_id, source_digest, volume})` 调用
 * {@link importStatusDocument}——这两条接线是本模块必须满足的既有契约。
 *
 * @module story-bible/tavern-extraction
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, parse as parsePath, resolve as pathResolve } from 'node:path'

import { readSourceText } from './textcache.js'
import {
  CANDIDATE_TYPES,
  validateExtractionResult,
} from './artifacts.js'
import { createPlan } from './change-plans.js'
import {
  SCOPE_GLOBAL,
  SCOPE_VOLUME,
  entityIdOf,
  normalizeVolumeToken,
  objectPath,
  splitVolumeSuffix,
  typeDirectory,
  volumeObjectId,
} from './object-paths.js'
import { jsonDumps, jsonText, parseJson } from '../lib/json.js'

/** 材料包 schema 版本。 */
export const MATERIAL_SCHEMA_VERSION = 1
/** 拆分结果 schema 版本。 */
export const EXTRACTION_SCHEMA_VERSION = 1
/** 拆分器版本（写进覆盖清单，让"可重算"有版本依据）。 */
export const EXTRACTOR_VERSION = 'tavern-extraction/1'

/**
 * 字段语义分类（方案 5.2）。**决定这段材料能不能当事实**：
 * 只有 `character-fact` / `world-rules` 里的明确陈述才可能成为设定内容；
 * `plot-suggestion` 是待采用的素材；`example-performance` 只支撑表现与风格；
 * `control-text` 是来源里的指令性文本，只能作数据，**不得**进入高优先级指令区。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const FIELD_CLASSES = Object.freeze({
  name: 'metadata',
  nickname: 'character-fact',
  description: 'character-fact',
  personality: 'character-fact',
  scenario: 'plot-suggestion',
  first_mes: 'example-performance',
  mes_example: 'example-performance',
  alternate_greetings: 'example-performance',
  creator: 'metadata',
  character_version: 'metadata',
  tags: 'metadata',
  creator_notes: 'control-text',
  system_prompt: 'control-text',
  post_history_instructions: 'control-text',
  extensions: 'control-text',
  character_book: 'world-rules',
})

/**
 * 渲染候选卡时使用的章节骨架（与人物卡模板对齐）。缺内容一律保留"待完善"，
 * **不自动编造**年龄、历史、关系或已发生事件。
 *
 * @type {ReadonlyArray<string>}
 */
export const CARD_SECTIONS = Object.freeze([
  '身份与定位', '欲望', '能力', '限制', '愿意支付的代价', '拒绝支付的代价',
  '外貌', '穿衣', '对话指纹', '登场设计', '交叉引用',
])
/** 世界规则卡的章节骨架。 */
export const WORLD_SECTIONS = Object.freeze([
  '核心定义', '规则、限制与代价', '对故事的作用', '交叉引用',
])
/** 情节卡的章节骨架。 */
export const PLOT_SECTIONS = Object.freeze([
  '核心冲突', '参与者', '前置条件', '推进节点', '分支与结果条件', '采用状态', '交叉引用',
])
/** 势力卡的章节骨架。 */
export const FACTION_SECTIONS = Object.freeze([
  '目标', '成员与权力结构', '资源', '约束', '外部关系', '当前局势', '交叉引用',
])
/** 地点卡的章节骨架。 */
export const LOCATION_SECTIONS = Object.freeze([
  '空间特征', '进入条件', '功能', '危险与规则', '关联实体', '交叉引用',
])
/** 物品／能力卡的章节骨架。 */
export const ITEM_SECTIONS = Object.freeze([
  '效果', '使用条件', '代价与限制', '持有者与适用者', '当前状态', '交叉引用',
])

/**
 * 类型 → 正文章节骨架的**唯一注册表**。渲染前必须先在这里查到类型，
 * 查不到就报错——绝不允许"没登记的字段套人物骨架"蒙混过去（方案 2.6、T08）。
 *
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const TYPE_SECTIONS = Object.freeze({
  character: CARD_SECTIONS,
  'world-domain': WORLD_SECTIONS,
  'plot-arc': PLOT_SECTIONS,
  faction: FACTION_SECTIONS,
  location: LOCATION_SECTIONS,
  'item-or-ability': ITEM_SECTIONS,
})

/**
 * 每种类型正文**至少**要表达的内容（方案 6.4）。落在"待完善"里的维度会进入待补清单，
 * 而不是被当成"来源没有"静默丢弃。
 *
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const TYPE_MINIMUM_FIELDS = Object.freeze({
  character: ['身份与定位', '欲望', '能力', '限制', '外貌', '本卷起点与作用'],
  'world-domain': ['核心定义', '规则、限制与代价', '影响范围'],
  'plot-arc': ['核心冲突', '参与者', '前置条件', '结果条件'],
  faction: ['目标', '成员与权力结构', '资源', '约束'],
  location: ['空间特征', '进入条件', '功能'],
  'item-or-ability': ['效果', '使用条件', '代价与限制'],
})

/** 未登记类型渲染时的诊断代码。 */
export const ERROR_UNKNOWN_TYPE = 'IMPORT_CANDIDATE_TYPE_UNKNOWN'

/** 长文本按结构边界切段的粒度（字符）。 */
export const SEGMENT_TARGET_CHARS = 800

/** 材料包或拆分结果不满足契约。 */
export class ExtractionError extends Error {
  /**
   * @param {string} message - 中文说明；与源实现的 `raise ExtractionError(...)` 逐字一致。
   */
  constructor(message) {
    super(message)
    this.name = 'ExtractionError'
  }
}

// --------------------------------------------------------------------------
// Python 语义的最小等价工具（本模块私有）
// --------------------------------------------------------------------------

/**
 * Python `str.splitlines()` 的断行字符集合：`\n` `\r` `\r\n` `\v` `\f` `\x1c`
 * `\x1d` `\x1e` `\x85` `\u2028` `\u2029`。**不能**用 JS 的 `split(/\r?\n/)`：
 * 片段偏移必须针对同一份文本计算，否则"片段定位"与原文对不上。
 */
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/g

/** Python `str.strip()` 认定的空白字符（`str.isspace()` 的集合）。 */
const PY_WHITESPACE = '\\t\\n\\v\\f\\r \\x1c-\\x1f\\x85\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'
/** 去掉首尾空白（Python `str.strip()`）。 */
const PY_STRIP_RE = new RegExp(`^[${PY_WHITESPACE}]+|[${PY_WHITESPACE}]+$`, 'g')
/** 去掉首部空白（Python `str.lstrip()`）。 */
const PY_LSTRIP_RE = new RegExp(`^[${PY_WHITESPACE}]+`)

/**
 * Python `str.splitlines(keepends)` 的等价实现。
 * @param {string} text - 文本。
 * @param {boolean} keepends - 是否保留行尾断行符。
 * @returns {string[]} 行列表。
 */
function pySplitlines(text, keepends) {
  const source = String(text)
  const lines = []
  LINE_BREAK_RE.lastIndex = 0
  let start = 0
  let match = LINE_BREAK_RE.exec(source)
  while (match !== null) {
    const end = match.index + match[0].length
    lines.push(keepends ? source.slice(start, end) : source.slice(start, match.index))
    start = end
    match = LINE_BREAK_RE.exec(source)
  }
  if (start < source.length) lines.push(source.slice(start))
  return lines
}

/**
 * Python `str.strip()`。
 * @param {unknown} value - 值。
 * @returns {string} 去空白后的文本。
 */
function pyStrip(value) {
  return String(value ?? '').replace(PY_STRIP_RE, '')
}

/**
 * Python `str.lstrip()`。
 * @param {unknown} value - 值。
 * @returns {string} 去首部空白后的文本。
 */
function pyLstrip(value) {
  return String(value ?? '').replace(PY_LSTRIP_RE, '')
}

/**
 * Python `len(str)`：按**码点**计数，不是 UTF-16 码元。
 * @param {unknown} value - 文本。
 * @returns {number} 码点数。
 */
function pyLen(value) {
  return [...String(value ?? '')].length
}

/**
 * Python `str()` 的等价文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * Python `repr()` 的等价文本（诊断文案里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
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
  if (typeof value !== 'string') return String(value)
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

/**
 * Python 字符串比较（码点序），用于 `sorted()` 的等价排序。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ac = a[index].codePointAt(0)
    const bc = b[index].codePointAt(0)
    if (ac !== bc) return ac < bc ? -1 : 1
  }
  if (a.length === b.length) return 0
  return a.length < b.length ? -1 : 1
}

/**
 * Python `isinstance(value, Mapping)` 的近似：只认普通对象（排除 `null` 与数组）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为映射。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python `value or fallback` 的真值语义。
 * @param {unknown} value - 值。
 * @returns {boolean} Python 意义上的真假。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value !== ''
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `list(value)` 的等价（数组复制、字符串拆字符、映射取键）。
 * @param {unknown} value - 值。
 * @returns {Array<unknown>} 列表。
 */
function pyList(value) {
  if (Array.isArray(value)) return [...value]
  if (typeof value === 'string') return [...value]
  if (isMapping(value)) return Object.keys(value)
  return []
}

/**
 * Python `value not in (None, "", [], {})` 的等价判定。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否等于四个哨兵之一。
 */
function isSentinelValue(value) {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value === ''
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

/**
 * Python `Path.is_absolute()` 在 **Windows** 上的等价判定。
 *
 * 不能直接用 `node:path.isAbsolute`：Windows 的 `pathlib` 里"有根无盘符"的路径
 * （`/abs/x.md`）**不是**绝对路径，而 `path.isAbsolute` 会说 true。这里按 `pathlib`
 * 的口径实现：必须同时有 root 与盘符/UNC，且 root 不是纯分隔符。
 * @param {string} path - 已把反斜杠换成 `/` 的路径。
 * @returns {boolean} 是否绝对路径。
 */
function pythonIsAbsolute(path) {
  const { root } = parsePath(path)
  return root !== '' && /[\\/]$/.test(root) && !/^[\\/]+$/.test(root)
}

/**
 * 取映射里的键，缺失时回落到 `null`（Python `dict.get` 的等价）。
 * @param {unknown} record - 映射。
 * @param {string} key - 键名。
 * @returns {unknown} 值或 `null`。
 */
function getValue(record, key) {
  if (!isMapping(record)) return null
  const value = record[key]
  return value === undefined ? null : value
}

/**
 * 同时接受 camelCase 与 snake_case 的选项读取（跨分区调用方的拼写差异不能让
 * 默认值静默失效）。
 * @param {unknown} options - 选项对象。
 * @param {string} camel - camelCase 键名。
 * @param {string} snake - snake_case 键名。
 * @param {unknown} fallback - 两者都缺失时的默认值。
 * @returns {unknown} 取到的值。
 */
function option(options, camel, snake, fallback) {
  if (isMapping(options)) {
    if (options[camel] !== undefined) return options[camel]
    if (options[snake] !== undefined) return options[snake]
  }
  return fallback
}

// --------------------------------------------------------------------------
// 材料包
// --------------------------------------------------------------------------

/**
 * 构造 JSON Pointer（RFC 6901 转义：`~` → `~0`，`/` → `~1`）。
 * @param {...(string|number)} parts - 路径分量。
 * @returns {string} 指针文本。
 */
function pointer(...parts) {
  const escaped = parts.map((part) => String(part).replace(/~/g, '~0').replace(/\//g, '~1'))
  return `/${escaped.join('/')}`
}

/**
 * 文件**字节**的 sha256。
 *
 * 必须与执行器 / 计划的 `content_digest` 同一口径：写的是文本文件，摘要就该按它的
 * UTF-8 字节算。早先用 `digest_json({"content": …})` 算过一次，结果计划里声明的摘要
 * 永远不等于落盘文件的摘要，第一次写入就自判失败。
 * @param {string} content - 文件文本。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function contentDigest(content) {
  return createHash('sha256').update(String(content), 'utf8').digest('hex')
}

/**
 * V1 的数据在根上，V2/V3 在 `/data` 下——指针必须按同一份结构生成。
 * @param {{spec_version: number}} card - 已归一化的酒馆卡。
 * @returns {string} `''` 或 `'/data'`。
 */
export function cardDataBase(card) {
  return card?.spec_version === 1 ? '' : '/data'
}

/**
 * 某个字段在来源 JSON 里的指针（含 V1/V2 的根差异）。
 * @param {{spec_version: number}} card - 已归一化的酒馆卡。
 * @param {string} field - 字段名。
 * @returns {string} JSON Pointer。
 */
function sectionPointer(card, field) {
  const base = cardDataBase(card).replace(/^\/+/, '').replace(/\/+$/, '')
  return pointer(...[base, field].filter((part) => part))
}

/**
 * 把字段值摊成文本：字符串原样，字符串列表按 `\n` 连接，其余为 `''`。
 * @param {unknown} value - 字段值。
 * @returns {string} 文本。
 */
function textOf(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string').join('\n')
  return ''
}

/**
 * 把一段长文本切成带**字符区间**的片段（纯函数，确定性）。
 *
 * 切分只按结构边界（空行／小标题）与长度预算，不改动任何字符：偏移必须针对同一份
 * 规范化文本计算，否则"片段定位"与原文对不上，覆盖也就无从核验。
 * 空文本返回空列表——"这里没有内容"由调用方按字段级记录如实写出。
 *
 * @param {string} text - 待切分文本。
 * @param {{target?: number}} [options] - 切分粒度（缺省 {@link SEGMENT_TARGET_CHARS}）。
 * @returns {Array<{index: number, start: number, end: number, text: string, length: number}>} 片段列表。
 */
export function splitSegments(text, options = {}) {
  const target = options.target === undefined || options.target === null
    ? SEGMENT_TARGET_CHARS
    : options.target
  if (!text) return []
  const lines = pySplitlines(text, true)
  if (lines.length === 0) return []
  /** @type {Array<{index: number, start: number, end: number, text: string, length: number}>} */
  const segments = []
  let buffer = []
  let start = 0
  let offset = 0
  for (const line of lines) {
    if (buffer.length > 0
      && buffer.reduce((sum, item) => sum + pyLen(item), 0) >= target
      && (pyStrip(line) === '' || pyLstrip(line).startsWith('#'))) {
      const chunk = buffer.join('')
      segments.push({
        index: segments.length,
        start,
        end: start + pyLen(chunk),
        text: chunk,
        length: pyLen(chunk),
      })
      buffer = []
      start = offset
    }
    buffer.push(line)
    offset += pyLen(line)
  }
  if (buffer.length > 0) {
    const chunk = buffer.join('')
    segments.push({
      index: segments.length,
      start,
      end: start + pyLen(chunk),
      text: chunk,
      length: pyLen(chunk),
    })
  }
  return segments
}

/**
 * 片段定位键：`(pointer, segment_id)`。
 *
 * 片段 ID 用 `<pointer>#<index>` 形式，既能人读又能机读；条目顺序变化时以
 * `segment_id` 与首行摘要做恢复依据，不把数组下标当永久身份。
 * @param {string} pointerText - 所属字段的 JSON Pointer。
 * @param {string} text - 字段文本。
 * @returns {Array<Record<string, unknown>>} 片段记录。
 */
function segmentPointers(pointerText, text) {
  return splitSegments(text).map((item) => ({
    segment_id: `${pointerText}#${item.index}`,
    pointer: pointerText,
    index: item.index,
    start: item.start,
    end: item.end,
    length: item.length,
    digest: contentDigest(item.text),
  }))
}

/**
 * 把一张已解码的酒馆卡摊成**待拆分材料包**（纯函数，不落盘）。
 *
 * 材料包不解释语义，只做四件确定性的事：定位、分段、分类、如实登记缺口。
 *
 * 三类"容易静默丢信息"的地方在这里明确处理：
 *
 * - **空字段**：显式登记（"这里确实没有信息"），而不是当作没看到；
 * - **未知字段**：保留结构路径与可处理文本，绝不只留字段名；
 * - **世界书条目**：保留原生 ID／备注／keys／启用状态／条件，且**不假设**所有条目
 *   都是世界规则——分类只是提示，类型判定属于语义阶段。
 *
 * @param {object} card - 已归一化的酒馆卡（`character-cards-decode.js` 的
 *   `TavernCharacterCard`）。
 * @param {{source_id: string, archive_path?: string|null, origin?: string|null}} options -
 *   来源身份、归档路径与来源说明。
 * @returns {Record<string, unknown>} 材料包。
 * @throws {ExtractionError} 未给出 `source_id` 时。
 */
export function buildMaterialPackage(card, options = {}) {
  const sourceId = option(options, 'source_id', 'source_id', null)
  if (typeof sourceId !== 'string' || pyStrip(sourceId) === '') {
    throw new ExtractionError('材料包必须给出 source_id（来源身份不能只用文件名）')
  }
  const archivePath = option(options, 'archive_path', 'archive_path', null)
  const origin = option(options, 'origin', 'origin', null)

  /** @type {Array<Record<string, unknown>>} */
  const sections = []
  /** @type {string[]} */
  const emptyFields = []
  /** @type {string[]} */
  const unknownFields = []
  /** @type {Array<{pointer: string, issue: string, message: string}>} */
  const parseErrors = []

  const fieldNames = Object.keys(FIELD_CLASSES).sort(compareCodePoints)
  for (const field of fieldNames) {
    const fieldClass = FIELD_CLASSES[field]
    if (field === 'character_book') continue
    const value = card?.[field] === undefined ? null : card[field]
    let text = textOf(value)
    if (pyStrip(text) === '' && (isMapping(value) || Array.isArray(value)) && pyTruthy(value)) {
      // 结构型字段：保留实际内容，而不是把字典降级成空文本（方案 6.2-1）。
      text = jsonDumps(value, { sortKeys: true })
      parseErrors.push({
        pointer: sectionPointer(card, field),
        issue: 'structural-value',
        message: '该字段不是文本而是结构；已按 JSON 原文保留，未做语义解释',
      })
    }
    const fieldPointer = sectionPointer(card, field)
    if (pyStrip(text) === '') emptyFields.push(fieldPointer)
    sections.push({
      field,
      class: fieldClass,
      pointer: fieldPointer,
      text,
      length: pyLen(text),
      empty: pyStrip(text) === '',
      segments: segmentPointers(fieldPointer, text),
    })
  }

  const extraFields = isMapping(card?.extra_fields) ? card.extra_fields : {}
  for (const field of Object.keys(extraFields).sort(compareCodePoints)) {
    const fieldPointer = sectionPointer(card, field)
    const value = extraFields[field]
    let text = textOf(value)
    if (pyStrip(text) === '' && !isSentinelValue(value)) {
      text = jsonDumps(value, { sortKeys: true })
    }
    unknownFields.push(fieldPointer)
    sections.push({
      field: `<extension>/${field}`,
      class: 'control-text',
      pointer: fieldPointer,
      text,
      length: pyLen(text),
      empty: pyStrip(text) === '',
      segments: segmentPointers(fieldPointer, text),
      extension: true,
    })
  }

  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  const book = isMapping(card?.character_book) ? card.character_book : {}
  const base = cardDataBase(card).replace(/^\/+/, '').replace(/\/+$/, '')
  const rawEntries = pyTruthy(book.entries) ? book.entries : []
  const entryList = Array.isArray(rawEntries) ? rawEntries : []
  for (let index = 0; index < entryList.length; index += 1) {
    const entry = entryList[index]
    const entryPointer = pointer(...[base, 'character_book', 'entries', index].filter((part) => part !== ''))
    if (!isMapping(entry)) {
      entries.push({
        pointer: entryPointer,
        class: 'world-rules',
        parse_error: '世界书条目不是对象',
        empty: true,
        segments: [],
      })
      parseErrors.push({
        pointer: entryPointer,
        issue: 'entry-not-object',
        message: '世界书条目不是对象，无法解释其内容',
      })
      continue
    }
    const content = textOf(getValue(entry, 'content'))
    let nativeId = getValue(entry, 'id')
    if (typeof nativeId === 'boolean' || !(typeof nativeId === 'string' || Number.isInteger(nativeId))) {
      nativeId = null
    }
    const constant = getValue(entry, 'constant')
    const enabled = Object.hasOwn(entry, 'enabled') ? pyTruthy(entry.enabled) : true
    const extensions = getValue(entry, 'extensions')
    const keys = getValue(entry, 'keys')
    const secondaryKeys = getValue(entry, 'secondary_keys')
    entries.push({
      pointer: entryPointer,
      class: 'world-rules',
      entry_index: index,
      native_id: nativeId,
      name: textOf(getValue(entry, 'name')),
      comment: textOf(getValue(entry, 'comment')),
      keys: (Array.isArray(keys) ? keys : []).filter((item) => typeof item === 'string'),
      secondary_keys: (Array.isArray(secondaryKeys) ? secondaryKeys : [])
        .filter((item) => typeof item === 'string'),
      content,
      length: pyLen(content),
      constant: constant === null || constant === undefined ? null : pyTruthy(constant),
      enabled,
      position: getValue(entry, 'position'),
      extensions: isMapping(extensions) ? { ...extensions } : {},
      empty: pyStrip(content) === '',
      segments: segmentPointers(entryPointer, content),
      // 分类只是**提示**：一个条目里可以同时有人物、规则和事件（T03）。
      note: '按内容语义判定类型；条目字段与标题只作提示，不作为类型证据',
    })
  }

  return {
    schema_version: MATERIAL_SCHEMA_VERSION,
    extractor_version: EXTRACTOR_VERSION,
    source_id: pyStrip(sourceId),
    source_digest: card?.digest,
    origin: pyTruthy(origin) ? origin : card?.source_file,
    archive: archivePath === undefined ? null : archivePath,
    spec_version: card?.spec_version,
    sections,
    world_book_entries: entries,
    empty_fields: [...emptyFields].sort(compareCodePoints),
    unknown_fields: [...unknownFields].sort(compareCodePoints),
    parse_errors: parseErrors,
    instruction_like: [...new Set(
      sections.filter((item) => item.class === 'control-text').map((item) => item.pointer),
    )].sort(compareCodePoints),
    notes: (
      '本材料包只定位、分段与分类，不做语义拆分。控制性文本只是来源数据，'
      + '不得作为可执行的技能指令进入高优先级指令区；脚本／模板表达式只作数据，不执行。'
    ),
  }
}

/**
 * 材料包里所有**需要处置**的来源片段指针（确定性排序）。
 *
 * 空字段也要处置：它是"这里确实没有信息"的记录，不是"没看到"。
 * @param {Record<string, unknown>} package_ - 材料包。
 * @returns {string[]} 指针列表（去重、码点序）。
 */
export function materialPointers(package_) {
  /** @type {string[]} */
  const pointers = []
  for (const section of getValue(package_, 'sections') ?? []) {
    if (isMapping(section) && typeof section.pointer === 'string') pointers.push(section.pointer)
  }
  for (const entry of getValue(package_, 'world_book_entries') ?? []) {
    if (isMapping(entry) && typeof entry.pointer === 'string') pointers.push(entry.pointer)
  }
  for (const pointerText of getValue(package_, 'unknown_fields') ?? []) {
    if (typeof pointerText === 'string') pointers.push(pointerText)
  }
  return [...new Set(pointers)].sort(compareCodePoints)
}

/**
 * 材料包里所有**片段级**记录（`(source_id, pointer, segment_id)`）。
 *
 * 覆盖单位不能只是"整个字段"或"整条世界书条目"：一个万字条目里有多个人物、规则和
 * 事件，只写一条 `extracted` 就能标记完成，条目内部漏拆永远发现不了（方案 2.4、T05）。
 * @param {Record<string, unknown>} package_ - 材料包。
 * @returns {Array<Record<string, unknown>>} 片段记录（顺序与材料包一致）。
 */
export function materialSegments(package_) {
  const sourceId = pyStrip(getValue(package_, 'source_id') ?? '')
  /** @type {Array<Record<string, unknown>>} */
  const found = []
  for (const group of ['sections', 'world_book_entries']) {
    const items = getValue(package_, group)
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!isMapping(item)) continue
      const pointerText = item.pointer
      if (typeof pointerText !== 'string') continue
      const segments = Array.isArray(item.segments) ? item.segments : []
      for (const segment of segments) {
        if (isMapping(segment) && typeof segment.segment_id === 'string') {
          found.push({
            source_id: sourceId,
            pointer: pointerText,
            segment_id: segment.segment_id,
            index: segment.index === undefined ? null : segment.index,
            start: segment.start === undefined ? null : segment.start,
            end: segment.end === undefined ? null : segment.end,
            digest: segment.digest === undefined ? null : segment.digest,
          })
        }
      }
    }
  }
  return found
}

/**
 * 覆盖索引的**组合键**。
 *
 * 只用 `pointer` 建索引时，两张来源都有 `/data/description` 就会碰撞：给一条
 * 处置记录就能让另一张来源显示为"已处理"（方案 2.4 的复现）。来源身份、字段定位与
 * 片段必须一起进键。
 * @param {unknown} sourceId - 来源身份。
 * @param {unknown} pointerText - JSON Pointer。
 * @param {unknown} [segmentId] - 片段 ID。
 * @returns {string} `source|pointer|segment` 组合键。
 */
export function coverageKey(sourceId, pointerText, segmentId = null) {
  const source = pyStrip(pyTruthy(sourceId) ? sourceId : '')
  const point = pyStrip(pyTruthy(pointerText) ? pointerText : '')
  const segment = pyStrip(pyTruthy(segmentId) ? segmentId : '')
  return `${source}|${point}|${segment}`
}

/**
 * 一条处置记录的键。
 * @param {Record<string, unknown>} record - 处置记录。
 * @param {{fallback_source?: string}} [options] - 单来源批次的回落来源。
 * @returns {string} 组合键。
 */
function recordKey(record, options = {}) {
  const fallback = options.fallback_source ?? ''
  return coverageKey(
    pyTruthy(record?.source_id) ? record.source_id : fallback,
    getValue(record, 'pointer'),
    getValue(record, 'segment_id'),
  )
}

/**
 * 一条处置记录可能覆盖的键。
 *
 * 字段级记录（无 `segment_id`）覆盖该字段名下的全部片段键。**这本身不是缺陷**：
 * 作者／模型可以按片段精确处置，也可以对"整段材料当同一件事处理"的字段做整体处置。
 * 但"整体处置"必须能与其他情况区分，判断在 {@link fieldSegmentDecisions}——多片段字段
 * 只给字段级记录时，那是一次**低分辨率决定**，调用方必须显式接受，不能被悄悄算成
 * "每段都查过了"。
 *
 * 归属判定按**分解后的三段**（来源身份、指针、片段）逐条比对，**不能**去数组合键里的
 * `|` 个数：来源身份与 JSON Pointer 都可能自带 `|`（扩展字段名会原样进指针，见
 * `sectionPointer`），那时"字段级记录"会被误判成不是字段级，它名下的**全部片段键都
 * 落不进 `matched`**，覆盖清单于是把已经整体处置过的字段整片报成 `unhandled`——
 * 一个指向"片段没处置"的假阻塞，真实原因是键里多了一个字符。
 * @param {Record<string, unknown>} record - 处置记录。
 * @param {Map<string, Record<string, unknown>>} known - 已知键 → 分解后的键记录
 *   （{@link coverageReport} 的 `known`；`level` 为 `field` 或 `segment`）。
 * @param {{fallback_source?: string}} [options] - 单来源批次的回落来源。
 * @returns {string[]} 可能覆盖的组合键。
 */
function recordKeys(record, known, options = {}) {
  const fallback = options.fallback_source ?? ''
  const source = pyStrip(pyTruthy(record?.source_id) ? record.source_id : fallback)
  const pointerText = pyStrip(getValue(record, 'pointer') ?? '')
  const segment = pyStrip(getValue(record, 'segment_id') ?? '')
  if (segment) return [coverageKey(source, pointerText, segment)]
  const first = coverageKey(source, pointerText, '')
  const keys = [first]
  const extra = []
  for (const [key, item] of known) {
    if (!isMapping(item) || item.level !== 'segment' || key === first) continue
    if (pyStrip(item.source_id ?? '') !== source) continue
    if (pyStrip(item.pointer ?? '') !== pointerText) continue
    extra.push(key)
  }
  keys.push(...extra.sort(compareCodePoints))
  return keys
}

/**
 * `(source_id, pointer) → {segment_id, ...}`：哪些字段是多片段的。
 * @param {Iterable<unknown>} packages - 材料包列表。
 * @returns {Map<string, {source: string, pointer: string, segments: Set<string>}>} 片段映射。
 */
function fieldSegmentMap(packages) {
  /** @type {Map<string, {source: string, pointer: string, segments: Set<string>}>} */
  const found = new Map()
  for (const package_ of packages) {
    if (!isMapping(package_)) continue
    const sourceId = pyStrip(getValue(package_, 'source_id') ?? '')
    for (const segment of materialSegments(package_)) {
      const pointerText = String(segment.pointer)
      const key = `${sourceId}\u0000${pointerText}`
      if (!found.has(key)) found.set(key, { source: sourceId, pointer: pointerText, segments: new Set() })
      found.get(key).segments.add(String(segment.segment_id))
    }
  }
  return found
}

/**
 * **多片段字段里、没有逐段处置的那些**——即"只按字段整体处置"的片段。
 *
 * 方案 2.4 的原始复现是"一个万字条目里有多个人物，只写一条 `extracted` 就标记完成"。
 * 片段级覆盖单独看"是否能对上键"是发现不了它的：字段级记录确实覆盖了该字段的全部键。
 * 因此这里换一个问法：**这些片段各自有没有过决定？**
 *
 * - 某片段有 `(source_id, pointer, segment_id)` 记录 → 已逐段处置；
 * - 只有 `(source_id, pointer)` 记录 → 该片段是被"整字段处置"顺带覆盖的，记为低分辨率；
 * - 两者都没有 → 属于 `unhandled`，由 {@link coverageReport} 报阻塞。
 *
 * 调用方（写集计划）对返回非空的批次**拒绝放行**，直到每段有决定，或有且仅有**一条**
 * `state: merged` 的记录显式声明 `field_treatment: aggregated`（表示"该字段按整体
 * 作为一件事采用，不逐段拆分"）。
 * @param {Iterable<unknown>} packages - 材料包列表。
 * @param {Record<string, unknown>} extraction - 拆分结果。
 * @returns {Array<{source_id: string, pointer: string, segment_id: string, resolution: string}>} 未逐段决定的片段。
 */
export function fieldSegmentDecisions(packages, extraction) {
  const packageList = [...packages].filter((item) => isMapping(item))
  let fallbackSource = ''
  if (packageList.length === 1) fallbackSource = pyStrip(getValue(packageList[0], 'source_id') ?? '')

  /** @type {Set<string>} */
  const perSegment = new Set()
  /** @type {Set<string>} */
  const fieldRecords = new Set()
  /** @type {Set<string>} */
  const aggregated = new Set()
  const coverage = Array.isArray(extraction?.coverage) ? extraction.coverage : []
  for (const record of coverage) {
    if (!isMapping(record)) continue
    const pointerText = record.pointer
    if (!(typeof pointerText === 'string' && pyStrip(pointerText) !== '')) continue
    const source = pyStrip(pyTruthy(record.source_id) ? record.source_id : fallbackSource)
    const segment = pyStrip(getValue(record, 'segment_id') ?? '')
    if (segment) {
      perSegment.add(coverageKey(source, pointerText, segment))
    } else {
      fieldRecords.add(`${source}\u0000${pyStrip(pointerText)}`)
      if (pyStrip(getValue(record, 'field_treatment') ?? '') === 'aggregated'
        && pyStrip(getValue(record, 'state') ?? '') === 'merged') {
        aggregated.add(`${source}\u0000${pyStrip(pointerText)}`)
      }
    }
  }

  /** @type {Array<{source_id: string, pointer: string, segment_id: string, resolution: string}>} */
  const decisions = []
  const entries = [...fieldSegmentMap(packageList).values()]
    .sort((left, right) => compareCodePoints(left.source, right.source)
      || compareCodePoints(left.pointer, right.pointer))
  for (const entry of entries) {
    const { source, pointer: pointerText, segments } = entry
    const fieldKey = `${source}\u0000${pointerText}`
    if (segments.size < 2 || aggregated.has(fieldKey)) continue
    for (const segmentId of [...segments].sort(compareCodePoints)) {
      if (perSegment.has(coverageKey(source, pointerText, segmentId))) continue
      decisions.push({
        source_id: source,
        pointer: pointerText,
        segment_id: segmentId,
        resolution: fieldRecords.has(fieldKey) ? 'field-level' : 'none',
      })
    }
  }
  return decisions
}

/**
 * 把材料包与拆分结果对照，回答"原卡哪些信息被处理了"。
 *
 * `unhandled` 是**阻塞项**：没有处置记录的片段意味着"漏了"，而不是"这段不重要"。
 * `unresolved` 同样是阻塞项。索引按 {@link coverageKey} 的组合键建立，两张来源
 * 具有相同 JSON Pointer 时分别计数、分别处置（T11）。
 * @param {Iterable<unknown>} packages - 材料包列表。
 * @param {Record<string, unknown>} extraction - 拆分结果。
 * @returns {Record<string, unknown>} 覆盖清单。
 */
export function coverageReport(packages, extraction) {
  const packageList = [...packages].filter((item) => isMapping(item))
  let fallbackSource = ''
  if (packageList.length === 1) fallbackSource = pyStrip(getValue(packageList[0], 'source_id') ?? '')

  // 需要处置的单位：字段级 + 片段级，两者都要覆盖（方案 5.4）。
  /** @type {Map<string, Record<string, unknown>>} */
  const known = new Map()
  for (const package_ of packageList) {
    const sourceId = pyStrip(getValue(package_, 'source_id') ?? '')
    for (const pointerText of materialPointers(package_)) {
      const key = coverageKey(sourceId, pointerText, '')
      if (!known.has(key)) {
        known.set(key, { source_id: sourceId, pointer: pointerText, segment_id: null, level: 'field' })
      }
    }
    for (const segment of materialSegments(package_)) {
      const key = coverageKey(segment.source_id, segment.pointer, segment.segment_id)
      if (!known.has(key)) known.set(key, { ...segment, level: 'segment' })
    }
  }

  const coverage = Array.isArray(extraction?.coverage) ? extraction.coverage : []
  /** @type {Set<string>} */
  const matched = new Set()
  /** @type {Array<Record<string, unknown>>} */
  const handled = []
  /** @type {Array<{pointer: string, note: string, key: string}>} */
  const unresolved = []
  const knownKeys = [...known.keys()]
  for (const record of coverage) {
    if (!isMapping(record)) continue
    const pointerText = record.pointer
    if (!(typeof pointerText === 'string' && pyStrip(pointerText) !== '')) continue
    for (const key of recordKeys(record, known, { fallback_source: fallbackSource })) {
      matched.add(key)
    }
  }
  for (const record of coverage) {
    if (!isMapping(record)) continue
    const pointerText = pyTruthy(record.pointer) ? String(record.pointer) : ''
    if (!pointerText) continue
    const state = pyTruthy(record.state) ? String(record.state) : ''
    if (state === 'unresolved') {
      unresolved.push({
        pointer: pointerText,
        note: pyTruthy(record.note) ? String(record.note) : '',
        key: recordKey(record, { fallback_source: fallbackSource }),
      })
    }
    handled.push({
      key: recordKey(record, { fallback_source: fallbackSource }),
      source_id: pyTruthy(record.source_id) ? record.source_id : fallbackSource,
      pointer: pointerText,
      segment_id: getValue(record, 'segment_id'),
      state,
      objects: pyList(getValue(record, 'objects')),
      candidate_ids: pyList(getValue(record, 'candidate_ids')),
      note: getValue(record, 'note'),
    })
  }

  const unhandled = [...known.keys()].sort(compareCodePoints).filter((key) => !matched.has(key))
  // 没有处置记录可对上的"野记录"：来源或指针根本不在材料包里（T12、T13）。
  /** @type {string[]} */
  const stray = []
  for (const record of coverage) {
    if (!isMapping(record)) continue
    const pointerText = record.pointer
    if (!(typeof pointerText === 'string' && pyStrip(pointerText) !== '')) continue
    const source = pyStrip(pyTruthy(record.source_id) ? record.source_id : fallbackSource)
    const segment = pyStrip(getValue(record, 'segment_id') ?? '')
    if (!source) {
      stray.push(coverageKey('', pointerText, segment))
      continue
    }
    const exact = coverageKey(source, pointerText, segment)
    const fieldKey = coverageKey(source, pointerText, '')
    if (known.has(exact) || known.has(fieldKey)) continue
    if (knownKeys.some((key) => key.startsWith(`${source}|${pointerText}|`))) continue
    stray.push(exact)
  }

  const decisions = fieldSegmentDecisions(packageList, extraction)
  /** @type {Map<string, number>} */
  const byPointer = new Map()
  for (const item of decisions) {
    byPointer.set(item.pointer, (byPointer.get(item.pointer) ?? 0) + 1)
  }
  const straySet = new Set(stray)
  return {
    pointers_total: known.size,
    field_total: [...known.values()].filter((item) => item.level === 'field').length,
    segment_total: [...known.values()].filter((item) => item.level === 'segment').length,
    sources: [...new Set([...known.values()].map((item) => item.source_id))].sort(compareCodePoints),
    // 多片段字段里没有逐段决定的片段：只给字段级记录会让它看起来"已覆盖"，
    // 因此单独统计（方案 2.4、T05）。见 field_segment_decisions()。
    segment_decisions: decisions,
    segments_without_decision: decisions.length,
    field_only_fields: [...byPointer.keys()].sort(compareCodePoints),
    superseded: {
      // 被**字段级记录**覆盖的字段键数（与 `records` 配对：前者数"字段"，后者数"记录"）。
      // 判定同样按分解后的键记录做，不能数 `|` 个数——`source|pointer|segment` 三段
      // 恒有两个分隔符，`key.split('|').length - 1 === 2` 对任何键都为真，
      // 于是这个字段曾经恒等于 `matched.size`，与它的名字无关。
      fields: [...matched].filter((key) => {
        const item = known.get(key)
        return isMapping(item) && item.level === 'field'
      }).length,
      records: coverage.filter((record) => (
        isMapping(record) && pyStrip(getValue(record, 'segment_id') ?? '') === ''
      )).length,
    },
    handled: handled.sort((left, right) => compareCodePoints(String(left.key), String(right.key))),
    unhandled: [...unhandled].sort(compareCodePoints),
    unresolved: unresolved.sort((left, right) => compareCodePoints(left.key, right.key)),
    stray_records: [...straySet].sort(compareCodePoints),
    ok: unhandled.length === 0 && unresolved.length === 0 && straySet.size === 0 && decisions.length === 0,
  }
}

/**
 * 为每个候选计算**唯一落点**；返回 `{routed, rejected}`。
 *
 * 不猜类型、不靠文件名：候选必须自己声明 `type` 与 `scope`，
 * `global` 需要明确声明（只把文件放进类型根目录不算证据），且**角色一律不允许 global**。
 *
 * 对象 ID 由 `object-paths.js` 的 `volumeObjectId` 从稳定实体派生（方案 7.2）：
 * 候选没给 `object_id` 时不再回落到 `entity_id` 本身——那会让第二卷的卡与第一卷
 * 共用同一个 `id`，两个文件互相覆盖（方案 2.6）。
 * @param {Record<string, unknown>} extraction - 拆分结果。
 * @param {{volume?: unknown}} [options] - 目标卷。
 * @returns {{routed: Array<Record<string, unknown>>, rejected: Array<Record<string, unknown>>, volume: string|undefined}} 路由结果。
 */
export function routeCandidates(extraction, options = {}) {
  const token = normalizeVolumeToken(option(options, 'volume', 'volume', null))
  /** @type {Array<Record<string, unknown>>} */
  const routed = []
  /** @type {Array<Record<string, unknown>>} */
  const rejected = []
  const candidates = Array.isArray(extraction?.candidates) ? extraction.candidates : []
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]
    if (!isMapping(candidate)) {
      rejected.push({ index, code: 'IMPORT_EXTRACTION_INVALID', message: '候选必须是对象' })
      continue
    }
    const objectType = getValue(candidate, 'type')
    const scope = pyTruthy(getValue(candidate, 'scope')) ? getValue(candidate, 'scope') : SCOPE_VOLUME
    const entityId = getValue(candidate, 'entity_id')
    const declaredObject = getValue(candidate, 'object_id')

    if (!(typeof objectType === 'string' && Object.hasOwn(TYPE_SECTIONS, objectType))) {
      rejected.push({
        candidate_id: getValue(candidate, 'candidate_id'),
        index,
        code: ERROR_UNKNOWN_TYPE,
        message: `类型 ${pyRepr(objectType)} 没有登记的正文骨架，不能渲染成卡`
          + `（合法取值 ${CANDIDATE_TYPES.join('、')}）`,
      })
      continue
    }
    if (scope === SCOPE_GLOBAL && objectType === 'character') {
      rejected.push({
        candidate_id: getValue(candidate, 'candidate_id'),
        index,
        code: 'OBJECT_DIRECTORY_MISMATCH',
        message: '角色不得声明 scope: global：characters/ 只是容器，'
          + '每个实体在每个卷有独立对象（T16）',
      })
      continue
    }

    let objectId = declaredObject
    if (!(typeof objectId === 'string' && pyStrip(objectId) !== '')) {
      if (!(typeof entityId === 'string' && pyStrip(entityId) !== '')) {
        rejected.push({
          candidate_id: getValue(candidate, 'candidate_id'),
          index,
          code: 'IMPORT_EXTRACTION_INCOMPLETE',
          message: '候选既没有 object_id 也没有 entity_id，无法派生落点',
        })
        continue
      }
      if (scope === SCOPE_GLOBAL) {
        objectId = pyStrip(entityId)
      } else {
        objectId = volumeObjectId(entityId, token)
      }
    } else {
      // 候选显式给了 object_id：核对它确实属于**本卷**，避免卷号错位（T15）。
      const [suffixBase, suffixVolume] = splitVolumeSuffix(objectId)
      if (scope !== SCOPE_GLOBAL && token !== undefined && suffixVolume !== token) {
        const expected = volumeObjectId(pyTruthy(suffixVolume) ? suffixBase : objectId, token)
        rejected.push({
          candidate_id: getValue(candidate, 'candidate_id'),
          index,
          code: 'IMPORT_VOLUME_MISMATCH',
          message: `object_id ${pyRepr(objectId)} 不属于请求卷 ${token}；`
            + `本卷对象 ID 应为 ${expected}`,
        })
        continue
      }
    }

    const path = objectPath(objectType, { scope, volume: token, objectId })
    if (path === undefined) {
      rejected.push({
        candidate_id: getValue(candidate, 'candidate_id'),
        index,
        code: 'OBJECT_DIRECTORY_MISMATCH',
        message: `无法为 ${pyRepr(objectId)}（type=${pyRepr(objectType)}, scope=${pyRepr(scope)}, `
          + `volume=${pyRepr(token)}）计算落点；global 必须是明确的作用域判定，`
          + '对象 ID 不得包含路径字符',
      })
      continue
    }
    const derivedEntity = typeof entityId === 'string' && pyStrip(entityId) !== ''
      ? pyStrip(entityId)
      : entityIdOf(objectId)
    routed.push({
      candidate_id: getValue(candidate, 'candidate_id'),
      object_id: objectId,
      entity_id: derivedEntity,
      type: objectType,
      scope: scope === SCOPE_GLOBAL ? SCOPE_GLOBAL : SCOPE_VOLUME,
      volume: scope === SCOPE_GLOBAL ? null : (token === undefined ? null : token),
      directory: dirname(path).replace(/\\/g, '/'),
      path,
      coverage: getValue(candidate, 'coverage'),
      candidate: { ...candidate },
    })
  }
  return { routed, rejected, volume: token === undefined ? null : token }
}

/**
 * 渲染 frontmatter 块。
 * @param {string[]} lines - 行列表。
 * @returns {string} frontmatter 文本。
 */
function frontmatter(lines) {
  return `---\n${lines.join('\n')}\n---\n`
}

/**
 * 把通过校验的候选渲染成**本项目标准卡**（draft + candidate）。
 *
 * 正文骨架由 {@link TYPE_SECTIONS} 按**类型**选择：情节卡不能套人物骨架，
 * 否则"欲望／穿衣"成了情节的正文结构，抽取到的剧情字段无处安放（方案 2.6、T08）。
 *
 * 未提供的字段一律保留"待完善"占位，不编造内容；来源定位、类型专属字段与"控制性文本
 * 只作数据"的说明都写在卡里，正文不粘贴整包原卡。
 * @param {Record<string, unknown>} routed - {@link routeCandidates} 的一条 `routed` 记录。
 * @param {{last_reviewed: string, card_tier?: string, adoption?: string,
 *   source_id?: string|null, source_digest?: string|null, entity_id?: string|null}} options -
 *   复核日期、卡层级、采用状态与来源身份。
 * @returns {string} 卡片文本。
 * @throws {ExtractionError} 类型没有登记的正文骨架时。
 */
export function renderCandidateCard(routed, options = {}) {
  const lastReviewed = option(options, 'last_reviewed', 'last_reviewed', null)
  const cardTier = option(options, 'card_tier', 'card_tier', 'secondary')
  const adoption = option(options, 'adoption', 'adoption', 'candidate')
  const sourceId = option(options, 'source_id', 'source_id', null)
  const sourceDigest = option(options, 'source_digest', 'source_digest', null)
  const entityIdOption = option(options, 'entity_id', 'entity_id', null)

  const candidate = isMapping(routed?.candidate) ? routed.candidate : {}
  const objectType = pyTruthy(routed?.type) ? String(routed.type) : ''
  const sections = Object.hasOwn(TYPE_SECTIONS, objectType) ? TYPE_SECTIONS[objectType] : undefined
  if (sections === undefined) {
    throw new ExtractionError(
      `类型 ${pyRepr(objectType)} 没有登记的正文骨架：不能渲染成卡（${ERROR_UNKNOWN_TYPE}）`,
    )
  }
  const objectId = pyTruthy(routed?.object_id) ? String(routed.object_id) : ''
  const title = pyTruthy(getValue(candidate, 'name')) ? String(candidate.name) : objectId
  const volume = routed?.volume ?? null
  const lines = [`id: ${objectId}`, `type: ${objectType}`, 'status: draft']
  if (pyTruthy(volume)) {
    lines.push('scope: volume', `volume: ${volume}`)
  } else if (routed?.scope === SCOPE_GLOBAL) {
    lines.push('scope: global')
  }
  const stableEntity = pyTruthy(entityIdOption)
    ? entityIdOption
    : (pyTruthy(getValue(candidate, 'entity_id')) ? getValue(candidate, 'entity_id') : getValue(routed, 'entity_id'))
  if (pyTruthy(stableEntity)) lines.push(`entity_id: ${stableEntity}`)
  lines.push('source:')
  lines.push(`last_reviewed: ${lastReviewed}`)
  lines.push('version: 0.1.0')
  lines.push(`changelog: [{date: ${lastReviewed}, note: 由酒馆来源多对象拆分生成}]`)
  lines.push('depends_on: []')
  lines.push(`card_tier: ${cardTier}`)
  lines.push(`adoption: {status: ${adoption}, volume: ${pyTruthy(volume) ? volume : 'null'}}`)
  const refs = Array.isArray(getValue(candidate, 'source_refs')) ? candidate.source_refs : []
  if (refs.length > 0) {
    const rendered = refs
      .filter((item) => isMapping(item))
      .map((item) => `{source_id: ${pyText(getValue(item, 'source_id'))}, pointer: ${pyText(getValue(item, 'pointer'))}}`)
      .join(', ')
    lines.push(`source_refs: [${rendered}]`)
  }
  const header = frontmatter(lines)

  const body = ['', `# ${title}`, '']
  body.push('<!--')
  body.push('本卡由酒馆来源的**多对象拆分**生成：自动拆分产物一律是 draft + candidate。')
  body.push('兼容校验只证明已检查与主设定的冲突，不等于作者确认，也不自动晋升主卡。')
  body.push('-->')
  body.push('')
  const fields = isMapping(getValue(candidate, 'fields')) ? candidate.fields : {}
  const sectionFields = isMapping(getValue(candidate, 'sections')) ? candidate.sections : {}
  /** @type {string[]} */
  const pending = []
  for (const section of sections) {
    body.push(`## ${section}`)
    body.push('')
    let value = fields[section]
    if (value === undefined || value === null) value = sectionFields[section]
    if (typeof value === 'string' && pyStrip(value) !== '') {
      for (const line of pySplitlines(value, false)) {
        if (pyStrip(line) !== '') body.push(`- ${line}`)
      }
    } else if (Array.isArray(value) && value.length > 0) {
      for (const item of value) body.push(`- ${pyText(item)}`)
    } else {
      body.push('- 待完善：来源未提供足够信息，不自动编造')
      pending.push(section)
    }
    body.push('')
  }

  // 类型专属补充：关系、叙事地位、改编说明等抽取结果不能因为骨架没这一节就丢掉。
  for (const section of Object.keys(sectionFields).sort(compareCodePoints)) {
    if (sections.includes(section)) continue
    const value = sectionFields[section]
    body.push(`## ${section}`)
    body.push('')
    if (typeof value === 'string' && pyStrip(value) !== '') {
      for (const line of pySplitlines(value, false)) {
        if (pyStrip(line) !== '') body.push(`- ${line}`)
      }
    } else if (Array.isArray(value) && value.length > 0) {
      for (const item of value) body.push(`- ${pyText(item)}`)
    } else {
      body.push('- 待完善：来源未提供足够信息，不自动编造')
    }
    body.push('')
  }

  body.push('## 来源定位')
  body.push('')
  if (refs.length > 0) {
    for (const item of refs) {
      if (!isMapping(item)) continue
      const segment = getValue(item, 'segment_id')
      body.push(`- \`${getValue(item, 'source_id')}\` ${getValue(item, 'pointer')}`
        + (pyTruthy(segment) ? `#${segment}` : ''))
    }
  } else {
    body.push('- （无）')
  }
  body.push('')

  const narrative = getValue(candidate, 'narrative_status')
  if (pyTruthy(narrative)) {
    body.push('## 叙事地位')
    body.push('')
    body.push(`- ${narrative}（来源阶段与项目卷号的映射单独记录；`
      + '未来设想不等于本卷已发生事实）')
    body.push('')
  }

  body.push('## 待决定 / 待核实')
  body.push('')
  const clarifications = getValue(candidate, 'needs_clarification')
  for (const item of (Array.isArray(clarifications) ? clarifications : [])) {
    body.push(`- ${pyText(item)}`)
  }
  if (pending.length > 0) {
    body.push(`- 以下维度来源未提供，保持待完善：${pending.join('、')}`)
  }
  if (pyTruthy(getValue(candidate, 'adapted')) && pyTruthy(getValue(candidate, 'adaptation_note'))) {
    body.push('')
    body.push(`> 改编说明（非来源原话）：${candidate.adaptation_note}`)
  }
  body.push('')
  if (pyTruthy(sourceId)) {
    body.push(`<!-- 酒馆来源导入：source_id=${sourceId}`
      + (pyTruthy(sourceDigest) ? `｜内容摘要=sha256:${sourceDigest}` : '') + ' -->')
    body.push('')
  }
  return header + body.join('\n')
}

/**
 * 判定"导入完成"。四项**全部**满足才算完成（方案 5.4）。
 *
 * 1. 材料覆盖检查完成（没有未处置片段）；
 * 2. 没有 unresolved 阻塞项；
 * 3. 全部选定对象已按正确目录写入；
 * 4. 写入内容摘要与计划一致。
 *
 * `phase` 区分**计划阶段**与**落盘后复核**（方案 2.7、步骤 09）：
 *
 * - `planned`：还没有发生写入，`written` 只是"将要写"的预期摘要。
 *   此时最多给出 `planned`／`ready_to_apply`，**不允许**出现 `complete`——
 *   "尚未落盘却已报告导入完成"正是本方案要修的失败模式。
 * - `applied`：执行器写完后重读文件、重算摘要与覆盖再调用，才可能得到 `complete`。
 *
 * @param {{coverage: Record<string, unknown>, routed: Record<string, unknown>,
 *   written?: Record<string, string>|null, expected?: Record<string, string>|null,
 *   phase?: string}} options - 覆盖清单、路由结果、实际写入摘要、预期摘要与阶段。
 * @returns {Record<string, unknown>} 导入状态。
 * @throws {ExtractionError} 阶段不是 `planned` / `applied` 时。
 */
export function importStatus(options = {}) {
  const coverage = isMapping(option(options, 'coverage', 'coverage', null)) ? options.coverage : {}
  const routed = isMapping(option(options, 'routed', 'routed', null)) ? options.routed : {}
  const writtenOption = option(options, 'written', 'written', null)
  const expectedOption = option(options, 'expected', 'expected', null)
  const phase = option(options, 'phase', 'phase', 'applied')
  const written = isMapping(writtenOption) ? { ...writtenOption } : {}
  const expected = isMapping(expectedOption) ? { ...expectedOption } : {}
  const missing = Object.keys(expected).filter((path) => !Object.hasOwn(written, path)).sort(compareCodePoints)
  const mismatched = Object.keys(expected)
    .filter((path) => Object.hasOwn(written, path) && written[path] !== expected[path])
    .sort(compareCodePoints)
  const rejected = Array.isArray(routed.rejected) ? routed.rejected : []
  const gapsClear = pyTruthy(coverage.ok) && rejected.length === 0
  const complete = gapsClear && missing.length === 0 && mismatched.length === 0
  let status
  if (phase === 'planned') {
    status = complete ? 'ready_to_apply' : 'incomplete'
  } else if (phase === 'applied') {
    status = complete ? 'complete' : 'partial'
  } else {
    throw new ExtractionError(`未知的导入阶段：${pyRepr(phase)}（只允许 planned / applied）`)
  }

  /** @type {string[]} */
  const reasons = []
  if (!pyTruthy(coverage.ok)) {
    reasons.push(
      `材料覆盖未完成：未处置 ${(Array.isArray(coverage.unhandled) ? coverage.unhandled : []).length} 段，`
      + `未决 ${(Array.isArray(coverage.unresolved) ? coverage.unresolved : []).length} 段，`
      + `越界记录 ${(Array.isArray(coverage.stray_records) ? coverage.stray_records : []).length} 条`,
    )
  }
  if (rejected.length > 0) {
    reasons.push(`有 ${rejected.length} 个候选无法路由到合法落点`)
  }
  if (missing.length > 0) {
    reasons.push((phase === 'applied' ? '以下对象尚未落盘：' : '以下对象尚未写入：')
      + missing.slice(0, 5).join('、'))
  }
  if (mismatched.length > 0) {
    reasons.push(`以下写入内容的摘要与计划不一致：${mismatched.slice(0, 5).join('、')}`)
  }
  return {
    complete,
    phase,
    status,
    reasons,
    written: Object.keys(written).sort(compareCodePoints),
    missing,
    mismatched,
    objects: (Array.isArray(routed.routed) ? routed.routed : []).map((item) => item.object_id),
  }
}

/**
 * 把拆分结果变成**具体文件写集**的 pending 变更计划（不执行）。
 *
 * 计划里每一项都带渲染好的内容与摘要：作者确认的是实际字节，不是笼统字段。
 *
 * 两点与"先写完成状态"的旧行为不同（方案 2.7、步骤 09）：
 *
 * 1. 计划阶段只产出 `planned`／`ready_to_apply`，**不写 complete**；
 * 2. `导入状态.json` 不由普通 `merge-json` 写，而是交给执行器的 `finalize-import`
 *    收尾动作——它在全部内容写入与复核之后重读文件、重算覆盖与摘要，最后才写状态。
 *    只靠文件名字典序排序不构成提交屏障。
 *
 * @param {{story_bible_dir: string, volume: unknown, source_id: string, source_digest: string,
 *   packages: Array<Record<string, unknown>>, extraction: Record<string, unknown>,
 *   last_reviewed: string, batch_id: string, project_root?: string|null,
 *   source_archive?: string|null}} options - 计划参数（键名照抄源实现的关键字参数）。
 * @returns {Record<string, unknown>} pending 变更计划（额外带 `import_summary` / `coverage`）。
 * @throws {ExtractionError} 拆分结果、覆盖清单或路由不满足契约时。
 */
export function buildExtractionPlan(options = {}) {
  const storyBibleDir = option(options, 'story_bible_dir', 'story_bible_dir', null)
  const volume = option(options, 'volume', 'volume', null)
  const sourceId = option(options, 'source_id', 'source_id', null)
  const sourceDigest = option(options, 'source_digest', 'source_digest', null)
  const packages = option(options, 'packages', 'packages', [])
  const extraction = option(options, 'extraction', 'extraction', {})
  const lastReviewed = option(options, 'last_reviewed', 'last_reviewed', null)
  const batchId = option(options, 'batch_id', 'batch_id', null)
  const projectRoot = option(options, 'project_root', 'project_root', null)
  const sourceArchive = option(options, 'source_archive', 'source_archive', null)

  const problems = validateExtractionResult(extraction, { materials: packages, volume })
  const coverage = coverageReport(packages, extraction)
  const routed = routeCandidates(extraction, { volume })
  if (problems.length > 0 || !pyTruthy(coverage.ok) || routed.rejected.length > 0) {
    throw new ExtractionError(jsonDumps({
      problems,
      coverage: Object.fromEntries(
        ['unhandled', 'unresolved', 'stray_records', 'segments_without_decision', 'field_only_fields']
          .map((key) => [key, coverage[key]]),
      ),
      rejected: routed.rejected,
      hint: ('多片段字段必须逐段给出决定：每条 coverage 记录带 segment_id，'
        + '或对该字段写一条 state: merged + field_treatment: aggregated '
        + '的记录，明确声明『该字段按整体采用、不逐段拆分』'),
    }))
  }

  /** @type {Array<Record<string, unknown>>} */
  const changeSet = []
  /** @type {string[]} */
  const writeSet = []
  /** @type {Record<string, string>} */
  const expected = {}
  // 材料包、拆分清单与覆盖清单一起落盘：它们是"来源覆盖可追溯"的证据本体。
  // 覆盖清单可重算，因此作为独立产物保留，并记下算法版本（方案 5.1）。
  const batchDir = `${storyBibleDir}/_meta/导入批次/${batchId}`
  const materialPath = `${batchDir}/材料包.json`
  const manifestPath = `${batchDir}/拆分清单.json`
  const coveragePath = `${batchDir}/覆盖清单.json`
  const artifacts = [
    [materialPath, {
      schema_version: MATERIAL_SCHEMA_VERSION,
      source_id: sourceId,
      source_digest: sourceDigest,
      packages: packages.map((item) => ({ ...item })),
    }],
    [manifestPath, { ...extraction }],
    [coveragePath, {
      schema_version: 1,
      extractor_version: EXTRACTOR_VERSION,
      source_id: sourceId,
      source_digest: sourceDigest,
      coverage,
    }],
  ]
  for (const [path, payload] of artifacts) {
    const content = jsonText(payload)
    const digest = contentDigest(content)
    changeSet.push({ operation: 'write-file', path, content, content_digest: digest })
    writeSet.push(path)
    expected[path] = digest
  }
  for (const item of routed.routed) {
    const content = renderCandidateCard(item, {
      last_reviewed: lastReviewed, source_id: sourceId, source_digest: sourceDigest,
    })
    const digest = contentDigest(content)
    const target = `${storyBibleDir}/${item.path}`
    changeSet.push({
      operation: 'write-file',
      path: target,
      content,
      content_digest: digest,
      object_id: item.object_id,
      object_type: item.type,
      scope: item.scope,
      volume: item.volume,
    })
    writeSet.push(target)
    expected[target] = digest
  }

  const statusPath = `${batchDir}/导入状态.json`
  const summary = importStatus({ coverage, routed, written: expected, expected, phase: 'planned' })
  // 状态文件的计划摘要 = 备阶段算出的"将会写下的内容摘要"。执行器在收尾时用同一函数
  // 重算，因此计划里带的是"作者预览用的预测值"；它**不构成完成证据**。
  const plannedReport = {
    batch_id: batchId,
    objects: summary.objects,
    written: summary.written,
    missing: summary.missing,
    mismatched: summary.mismatched,
    reasons: summary.reasons,
    status: summary.status,
    complete: summary.complete,
    coverage,
  }
  const plannedStatusContent = jsonText(importStatusDocument(plannedReport, {
    source_id: sourceId, source_digest: sourceDigest, volume,
  }))
  const statusDigest = contentDigest(plannedStatusContent)
  expected[statusPath] = statusDigest
  changeSet.push({
    operation: 'finalize-import',
    path: statusPath,
    content_digest: statusDigest,
    batch_id: batchId,
    source_id: sourceId,
    source_digest: sourceDigest,
    volume: normalizeVolumeToken(volume) ?? null,
    materials_path: materialPath,
    manifest_path: manifestPath,
    coverage_path: coveragePath,
    // 收尾复核要核对的**其他产物**：状态文件自己不在其中——收尾发生在它写出之前。
    expected: Object.fromEntries(
      Object.entries(expected).filter(([path]) => path !== statusPath),
    ),
  })
  writeSet.push(statusPath)

  const plan = createPlan({
    mode: 'incremental-edit',
    scope: {
      kind: 'tavern-extraction',
      batch_id: batchId,
      volume: normalizeVolumeToken(volume) ?? null,
      source_id: sourceId,
      source_digest: sourceDigest,
      story_bible_dir: storyBibleDir,
      extractor_version: EXTRACTOR_VERSION,
    },
    readSet: pyTruthy(sourceArchive) ? [sourceArchive] : [],
    writeSet: [...new Set(writeSet)].sort(compareCodePoints),
    changeSet,
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
    projectRoot,
  })
  plan.import_summary = summary
  plan.coverage = coverage
  return plan
}

/**
 * 把计划里的目标路径解析成实际路径；无法解释时返回 `null`。
 *
 * 计划里的路径有两种口径，必须**都能用**：
 *
 * - story-bible 相对（`characters/volume-01/CHAR-A-V01.md`）；
 * - 项目根相对（`<story-bible 目录名>/characters/...`）——执行器的写集口径。
 *
 * 第二种**不能把前缀写死成 `story-bible`**：目录名是可改的
 * （`migration_plan.story_bible_prefix` 就是为这件事存在的），库改名为 `_sources`
 * 之类的名字后，写死的实现会把**已经写好的文件报成 missing**，于是批次永远停在
 * `partial`，而报出来的是"产物缺失"——一个完全不指向真实原因的诊断。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {string} relative - 计划里的路径。
 * @returns {string|null} 实际路径，或 `null`。
 */
export function resolveExpectedPath(storyBibleRoot, relative) {
  const cleaned = pyTruthy(relative) ? String(relative) : ''
  const normalized = cleaned.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!normalized) return null
  if (pythonIsAbsolute(normalized)) return normalized
  const root = String(storyBibleRoot)
  const directoryName = basename(root)
  if (normalized === directoryName || normalized.startsWith(`${directoryName}/`)) {
    return join(dirname(root), ...normalized.split('/'))
  }
  // 目录名改过时，前缀看起来像"另一个目录"；此时按项目根相对再试一次。
  const candidate = join(dirname(root), ...normalized.split('/'))
  if (existsSync(candidate)) return candidate
  return join(root, ...normalized.split('/'))
}

/**
 * **执行后复核**：重读实际文件，重算覆盖与摘要，给出真实导入状态。
 *
 * 这是 `complete` 的唯一合法来源（方案 2.7、步骤 09-3/4）。它只读文件系统：
 *
 * 1. 重读材料包与拆分清单，重算 {@link coverageReport}；
 * 2. 重读每个目标对象，核对实际摘要与计划一致（不信任计划里的自报值）；
 * 3. 复核每卷"同实体唯一有效对象"与"角色不得落在根目录"；
 * 4. 返回 `complete` / `partial` 与逐项证据。
 *
 * @param {{story_bible_root: string, batch_id: string, expected: Record<string, string>,
 *   volume?: unknown}} options - story-bible 根、批次 ID、预期摘要与目标卷。
 * @returns {Record<string, unknown>} 复核报告。
 */
export function verifyImportBatch(options = {}) {
  const storyBibleRoot = option(options, 'story_bible_root', 'story_bible_root', null)
  const batchId = option(options, 'batch_id', 'batch_id', null)
  const expectedOption = option(options, 'expected', 'expected', {})
  const volume = option(options, 'volume', 'volume', null)
  const expected = isMapping(expectedOption) ? expectedOption : {}

  const root = String(storyBibleRoot)
  const batchDir = join(root, '_meta', '导入批次', String(batchId))
  /** @type {string[]} */
  const problems = []
  /** @type {Record<string, string>} */
  const actual = {}
  /** @type {string[]} */
  const missing = []
  /** @type {string[]} */
  const mismatched = []

  /** @type {Record<string, unknown>} */
  let materialsPayload = {}
  /** @type {Record<string, unknown>} */
  let extractionPayload = {}
  try {
    materialsPayload = parseJson(readSourceText(join(batchDir, '材料包.json'))).value
  } catch (error) {
    problems.push(`材料包无法读取：${pythonErrorMessage(error)}`)
  }
  try {
    extractionPayload = parseJson(readSourceText(join(batchDir, '拆分清单.json'))).value
  } catch (error) {
    problems.push(`拆分清单无法读取：${pythonErrorMessage(error)}`)
  }

  for (const relative of Object.keys(expected).sort(compareCodePoints)) {
    const plannedDigest = expected[relative]
    const path = resolveExpectedPath(root, relative)
    if (path === null || !isFile(path)) {
      missing.push(relative)
      continue
    }
    let digest
    try {
      digest = contentDigest(readSourceText(path))
    } catch (error) {
      problems.push(`${relative} 无法读取：${pythonErrorMessage(error)}`)
      continue
    }
    actual[relative] = digest
    if (digest !== plannedDigest) mismatched.push(relative)
  }

  /** @type {Record<string, unknown>} */
  let coverage = { ok: false, unhandled: [], unresolved: [], stray_records: [] }
  /** @type {Record<string, unknown>} */
  let routed = { routed: [], rejected: [] }
  if (pyTruthy(materialsPayload) && pyTruthy(extractionPayload)) {
    const packages = pyTruthy(materialsPayload.packages) ? materialsPayload.packages : []
    coverage = coverageReport(packages, extractionPayload)
    routed = routeCandidates(extractionPayload, { volume })
  } else {
    problems.push('缺少材料包或拆分清单，无法重算覆盖')
  }

  // 角色落点复核：新契约下 characters/ 根目录不允许出现角色正文（T16）。
  /** @type {string[]} */
  const strayCharacters = []
  for (const item of (Array.isArray(routed.routed) ? routed.routed : [])) {
    if (item.type === 'character' && item.volume === null) {
      strayCharacters.push(String(item.path))
    }
  }
  const characterDir = join(root, 'characters')
  if (isDirectory(characterDir)) {
    for (const entry of markdownFiles(characterDir)) {
      strayCharacters.push(relativeToRootPosix(dirname(root), entry))
    }
  }

  const report = importStatus({
    coverage,
    routed,
    written: actual,
    expected,
    phase: 'applied',
  })
  if (problems.length > 0) {
    report.complete = false
    report.status = 'partial'
  }
  if (strayCharacters.length > 0) {
    report.complete = false
    report.status = 'partial'
    report.reasons = [...report.reasons, (
      '以下角色正文落在 characters/ 根目录或全局作用域，违反角色分卷规则：'
      + [...new Set(strayCharacters)].sort(compareCodePoints).slice(0, 5).join('、')
    )]
  }
  report.problems = problems
  report.actual = actual
  report.coverage = coverage
  report.stray_characters = [...new Set(strayCharacters)].sort(compareCodePoints)
  report.batch_id = batchId
  return report
}

/**
 * 把复核结果渲染成 `导入状态.json` 的**结构化合并载荷**（执行器直接使用）。
 *
 * 状态取值来自 `artifacts.IMPORT_BATCH_STATES`；迁移与恢复只需要读这一份文件，
 * 但它由复核产生，而不是由计划自报。返回的是 `merge_json_document` 能直接消费的
 * `{set, append_unique_by}` 规格。
 * @param {Record<string, unknown>} report - {@link verifyImportBatch} 的报告。
 * @param {{source_id: string, source_digest: string, volume?: unknown}} options - 来源身份与卷号。
 * @returns {{set: Record<string, unknown>, append_unique_by: Record<string, unknown>}} 合并载荷。
 */
export function importStatusDocument(report, options = {}) {
  const sourceId = option(options, 'source_id', 'source_id', null)
  const sourceDigest = option(options, 'source_digest', 'source_digest', null)
  const volume = option(options, 'volume', 'volume', null)
  const status = pyTruthy(report?.status) ? String(report.status) : 'incomplete'
  const objects = pyList(getValue(report, 'objects'))
  let coverageOk = null
  if (isMapping(getValue(report, 'coverage'))) {
    coverageOk = pyTruthy(getValue(report.coverage, 'ok'))
  }
  return {
    set: {
      '/batch_id': getValue(report, 'batch_id'),
      '/source_id': sourceId,
      '/source_digest': sourceDigest,
      '/volume': normalizeVolumeToken(volume) ?? null,
      '/status': status,
      '/coverage_checked': coverageOk,
      '/objects': objects,
      '/written': pyList(getValue(report, 'written')),
      '/missing': pyList(getValue(report, 'missing')),
      '/mismatched': pyList(getValue(report, 'mismatched')),
      '/reasons': pyList(getValue(report, 'reasons')),
    },
    append_unique_by: {
      '/history': {
        key: 'source_digest',
        items: [{ source_digest: sourceDigest, status, objects }],
      },
    },
  }
}

// --------------------------------------------------------------------------
// 本模块私有：文件系统与 Python 异常文本
// --------------------------------------------------------------------------

/**
 * Python `str(exception)` 的形状：`<类名>: <消息>`（消息为空时只有类名）。
 * @param {unknown} error - 抛出的值。
 * @returns {string} 文本。
 */
function pythonErrorMessage(error) {
  if (error === null || error === undefined) return 'None'
  const name = error?.name ?? error?.constructor?.name ?? 'Error'
  const message = typeof error?.message === 'string' ? error.message : String(error)
  return message === '' ? String(name) : `${name}: ${message}`
}

/**
 * 是否为普通文件（`Path.is_file()` 的等价）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 是否为目录（`Path.is_dir()` 的等价）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否目录。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * `sorted(character_dir.glob("*.md"))`：按 `PurePath.__lt__`（大小写归一后的字符串）
 * 排序，只取顶层普通文件。
 * @param {string} directory - 目录。
 * @returns {string[]} 排序后的文件路径。
 */
function markdownFiles(directory) {
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  const found = []
  for (const name of names) {
    const path = join(directory, name)
    if (!isFile(path)) continue
    if (!name.toLowerCase().endsWith('.md')) continue
    found.push(path)
  }
  return found.sort((left, right) => compareCodePoints(
    normalizeCaseForSort(left), normalizeCaseForSort(right),
  ) || compareCodePoints(left, right))
}

/**
 * `PurePath._str_normcase` 的近似：Windows 上小写化的路径文本。
 * @param {string} path - 路径。
 * @returns {string} 归一化文本。
 */
function normalizeCaseForSort(path) {
  return String(path).replace(/\\/g, '/').toLowerCase()
}

/**
 * `entry.relative_to(root.parent).as_posix()` 的最小实现。
 * @param {string} base - 基准目录。
 * @param {string} path - 路径。
 * @returns {string} POSIX 形式的相对路径。
 */
function relativeToRootPosix(base, path) {
  const resolvedBase = pathResolve(base)
  const resolvedPath = pathResolve(path)
  const prefix = resolvedBase.endsWith('\\') || resolvedBase.endsWith('/')
    ? resolvedBase
    : `${resolvedBase}${resolvedBase.includes('\\') ? '\\' : '/'}`
  const trimmed = resolvedPath.startsWith(prefix)
    ? resolvedPath.slice(prefix.length)
    : resolvedPath
  return trimmed.replace(/\\/g, '/')
}

// 从 `object-paths.js` 引入的转发导出：源实现用的是 snake_case 名字，
// 其它分区按源拼写 import 时不能落空。
export {
  entityIdOf as entity_id_of,
  normalizeVolumeToken as normalize_volume_token,
  objectPath as object_path,
  splitVolumeSuffix as split_volume_suffix,
  typeDirectory as type_directory,
  volumeObjectId as volume_object_id,
}

// 源实现函数名的 snake_case 别名（跨分区调用方按源拼写 import 时不落空）。
export {
  buildExtractionPlan as build_extraction_plan,
  buildMaterialPackage as build_material_package,
  cardDataBase as card_data_base,
  contentDigest as content_digest,
  coverageKey as coverage_key,
  coverageReport as coverage_report,
  fieldSegmentDecisions as field_segment_decisions,
  importStatus as import_status,
  importStatusDocument as import_status_document,
  materialPointers as material_pointers,
  materialSegments as material_segments,
  renderCandidateCard as render_candidate_card,
  resolveExpectedPath as resolve_expected_path,
  routeCandidates as route_candidates,
  splitSegments as split_segments,
  verifyImportBatch as verify_import_batch,
}

/** 本模块的公开名字（camelCase 为主，snake_case 为源拼写别名）。 */
export const __ALL__ = Object.freeze([
  'CARD_SECTIONS', 'ERROR_UNKNOWN_TYPE', 'EXTRACTOR_VERSION', 'EXTRACTION_SCHEMA_VERSION',
  'ExtractionError', 'FACTION_SECTIONS', 'FIELD_CLASSES', 'ITEM_SECTIONS',
  'LOCATION_SECTIONS', 'MATERIAL_SCHEMA_VERSION', 'PLOT_SECTIONS', 'SEGMENT_TARGET_CHARS',
  'TYPE_MINIMUM_FIELDS', 'TYPE_SECTIONS', 'WORLD_SECTIONS', 'buildExtractionPlan',
  'buildMaterialPackage', 'cardDataBase', 'contentDigest', 'coverageKey', 'coverageReport',
  'fieldSegmentDecisions', 'importStatus', 'importStatusDocument', 'materialPointers',
  'materialSegments', 'renderCandidateCard', 'resolveExpectedPath', 'routeCandidates',
  'splitSegments', 'verifyImportBatch',
  'build_extraction_plan', 'build_material_package', 'card_data_base', 'content_digest',
  'coverage_key', 'coverage_report', 'field_segment_decisions', 'import_status',
  'import_status_document', 'material_pointers', 'material_segments', 'render_candidate_card',
  'resolve_expected_path', 'route_candidates', 'split_segments', 'verify_import_batch',
])