/**
 * Prompt 区块的确定性模型。
 *
 * 区块是 Prompt 编排的最小审计单位：正文、来源、入选理由和内容 hash
 * 始终一起流转，预算层只能整块排除，不能静默截断文本。
 *
 * 保护哲学分两层，职责不同但同属一套"不可静默丢失"的原则：
 * - `mandatory`（本模块）：**区块级**保护——整个 Prompt 区块不可被排除；
 * - `ignore_budget`（budget 模块读取的条目字段）：**条目级**保护——单条 canon/
 *   上下文项不可被预算丢弃。二者可叠加使用：mandatory 保护"整块不缺席"，
 *   ignore_budget 保护"块内某条不缺席"。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/prompt_sections.py`。
 *
 * 移植层差异（不影响任何可见文案、落盘字段与摘要）
 * ------------------------------------------------
 *
 * - **`int(priority)`**：源实现用 Python 的 `int()`，能吞下 `True`（→1）、`"5"`、
 *   `1.9`（→1，向零截断）。本移植用 {@link pyInt} 复刻这些分支，非法输入照旧抛
 *   `PromptSectionError("Prompt 区块 priority 必须是整数")`。**未复刻** Python 的
 *   数字下划线字面量（`int("1_0")` → 10）与 `float('inf')`（Python 抛
 *   `OverflowError`，不属于被捕获的 `TypeError`/`ValueError` 之列）。
 * - **`json.dumps` 的浮点字面量**：JS 不区分 int/float，`canonicalJson` 默认按整数
 *   渲染数字，因此 `source` 里若出现 Python 侧的 `1.0`，摘要与 Python 不同
 *   （见 `PORTING.md` §9.1）。本模块的 source 实际只承载 id/kind/chapter/count 等
 *   整数与字符串，暂不触发该差异。
 * - **`except (TypeError, ValueError)`**：`json.dumps` 对不可序列化值抛 `TypeError`、
 *   对循环引用抛 `ValueError`，两者都转成
 *   `PromptSectionError("source 必须由 JSON 可序列化值组成")`；`canonicalJson` 对循环
 *   引用会先耗尽栈（`RangeError`），因此本移植把**全部**异常都归一成同一条文案。
 * - **`../lib/dsh.js` 的 `canonicalJson` 不能直接 import**：barrel 同时 star-export
 *   `python-json.js` 与 `json.js`，两者都定义 `canonicalJson` / `digestJson`，
 *   ES 模块的 star export 冲突会让**整个 barrel 导入失败**（`conflicting star
 *   exports`）。`canonicalJson` 由本地 {@link canonicalJsonOf} 用唯一的 `jsonDumps`
 *   按同一组选项拼出（与 `canon-recall.js` 同一处理由）。摘要走同目录
 *   `./hashing.js` 的 `sha256Hex`（裸十六进制，对应 `hashing.sha256_hex`）。
 *
 * @module runtime/prompt-sections
 */

import { jsonDumps, parseJson } from '../lib/dsh.js'
import { sha256Hex } from './hashing.js'

/**
 * 允许的 Prompt 区块类型，顺序即 {@link sortSections} 的同优先级排序键。
 *
 * `authoring_policy` 是**独立区块**，不是一张 always_on 副卡：副卡还要过状态筛选、
 * 激活规则与预算，承担不了全局配置职责（方案 7.6）。
 *
 * @type {readonly string[]}
 */
export const SECTION_KINDS = Object.freeze([
  'system_rules',
  'authoring_policy',
  'chapter_contract',
  'canon',
  'character_state',
  'pov_knowledge',
  'location_and_resources',
  'active_threads',
  'recent_continuity',
  'style_samples',
  'chapter_design',
  'generation_instruction',
])

/**
 * 区块类型 → 排序序号（`SECTION_KINDS` 的下标）。
 * @type {Map<string, number>}
 */
const KIND_ORDER = new Map(SECTION_KINDS.map((kind, index) => [kind, index]))

/**
 * 区块类型 → 默认层级（L0 最不可牺牲）。
 * @type {Readonly<Record<string, string>>}
 */
export const DEFAULT_TIERS = Object.freeze({
  system_rules: 'L0',
  authoring_policy: 'L0',
  chapter_contract: 'L0',
  pov_knowledge: 'L0',
  chapter_design: 'L0',
  generation_instruction: 'L0',
  canon: 'L1',
  character_state: 'L1',
  location_and_resources: 'L2',
  active_threads: 'L2',
  recent_continuity: 'L2',
  style_samples: 'L3',
})

/**
 * Prompt 区块不满足可审计契约。
 *
 * 源实现是 `class PromptSectionError(ValueError)`，`message` 就是中文原因本身
 * （不像 `NovelError` 那样带 `"<CODE>: "` 前缀），因此 `message` 保持原样。
 * `code` 是 JS 侧补的可寻址标识，不影响文案。
 */
export class PromptSectionError extends Error {
  /**
   * @param {string} message - 中文原因，逐字照抄源实现。
   */
  constructor(message) {
    super(message)
    this.name = 'PromptSectionError'
    this.code = 'PROMPT_SECTION_INVALID'
  }
}

/**
 * 判断值是否为 JSON 对象（源实现的 `isinstance(x, dict)`）。
 * 数组与 `null` 都不算。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 规范化 JSON 文本：`json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`。
 *
 * 用 `jsonDumps` + 显式选项复刻 `lib/json.js` 的 `canonicalJson`
 * （后者因 star export 冲突无法从 `../lib/dsh.js` 直接 import，见模块头）。
 * @param {unknown} value - 任意值。
 * @returns {string} 紧凑且键有序的 JSON 文本。
 */
function canonicalJsonOf(value) {
  return jsonDumps(value, { sortKeys: true, indent: null, separators: [',', ':'] })
}

/**
 * 段落级的 `_canonical`。
 * @param {unknown} value - 任意值。
 * @returns {string} 紧凑且键有序的 JSON 文本。
 * @throws {PromptSectionError} 值不可序列化（含循环引用）时抛出，文案逐字照抄源实现。
 */
function canonical(value) {
  try {
    return canonicalJsonOf(value)
  } catch (error) {
    throw new PromptSectionError('source 必须由 JSON 可序列化值组成')
  }
}

/**
 * `json.loads(json.dumps(v, ...))`：借 JSON 往返做一次"只保留可序列化内容"的深拷贝。
 * @param {unknown} value - 任意值。
 * @returns {unknown} 独立副本。
 * @throws {PromptSectionError} 值不可序列化时抛出。
 */
function cloneJson(value) {
  return parseJson(canonical(value)).value
}

/**
 * Python `int(x)` 的常用分支。
 *
 * 支持 `bool`（→ 1/0）、有限数字（向零截断）、可选符号的十进制字符串（先去空白）。
 * @param {unknown} value - 待转换的值。
 * @returns {number} 截断后的整数。
 * @throws {PromptSectionError} 无法按 Python `int()` 转换时抛出。
 */
function pyInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new PromptSectionError('Prompt 区块 priority 必须是整数')
    return Math.trunc(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^[+-]?\d+$/.test(trimmed)) throw new PromptSectionError('Prompt 区块 priority 必须是整数')
    return Number.parseInt(trimmed, 10)
  }
  throw new PromptSectionError('Prompt 区块 priority 必须是整数')
}

/**
 * 创建一个可序列化、可稳定排序的 Prompt 区块。
 *
 * 纯函数：不读盘、不写盘、不读时钟。相同 `(kind, text, source, section_id)` 一定得到
 * 相同的 `hash` / `content_hash` / 默认 `id`。
 *
 * @param {string} kind - 区块类型，必须是 {@link SECTION_KINDS} 之一。
 * @param {string} text - 区块正文；空白串被拒绝。
 * @param {unknown} source - 来源标注，必须是 JSON 可序列化值。
 * @param {string} reason - 入选理由；空白串被拒绝。
 * @param {object} [options] - 可选项。
 * @param {number|string|boolean} [options.priority=100] - 排序优先级（小者先出）。
 * @param {boolean} [options.mandatory=false] - 是否区块级不可排除。
 * @param {string|null} [options.sectionId=null] - 显式 id；缺省按内容派生。
 * @param {string|null} [options.tier=null] - 层级；缺省取 {@link DEFAULT_TIERS}。
 * @returns {Record<string, unknown>} 区块对象（落盘字段为 snake_case）。
 * @throws {PromptSectionError} 类型未知、text/reason 为空、priority 非整数或 source 不可序列化。
 */
export function makeSection(kind, text, source, reason, options = {}) {
  const { priority = 100, mandatory = false, sectionId = null, tier = null } = options

  if (!SECTION_KINDS.includes(kind)) {
    throw new PromptSectionError(`未知 Prompt 区块类型: ${kind}`)
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw new PromptSectionError('Prompt 区块 text 不能为空')
  }
  if (typeof reason !== 'string' || reason.trim() === '') {
    throw new PromptSectionError('Prompt 区块 reason 不能为空')
  }
  const priorityValue = pyInt(priority)

  const contentHash = sha256Hex(text)
  const stableSource = canonical(source)
  const stableId = sectionId || `${kind}:${sha256Hex(stableSource).slice(0, 12)}:${contentHash.slice(0, 12)}`
  /** @type {Record<string, unknown>} */
  const section = {
    id: String(stableId),
    kind,
    text,
    source: cloneJson(source),
    reason,
    priority: priorityValue,
    mandatory: Boolean(mandatory),
    hash: contentHash,
    content_hash: contentHash,
  }
  section.tier = String(tier || DEFAULT_TIERS[kind])
  return section
}

/**
 * 校验并复制一个区块，避免调用方修改编排中的原对象。
 *
 * 幂等：对已校验区块再次调用只会补默认字段。**不**校验收到的 `tier` / `priority` /
 * `mandatory` / `content_hash`（源实现只 `setdefault`）。
 *
 * @param {unknown} section - 待校验的区块。
 * @returns {Record<string, unknown>} 深拷贝后的区块。
 * @throws {PromptSectionError} 不是对象、缺字段、类型未知、text 为空或 hash 不匹配。
 */
export function validateSection(section) {
  if (!isMapping(section)) {
    throw new PromptSectionError('Prompt 区块必须是 dict')
  }
  const required = ['id', 'kind', 'text', 'source', 'reason', 'hash']
  const missing = required.filter((key) => !Object.hasOwn(section, key))
  if (missing.length > 0) {
    throw new PromptSectionError(`Prompt 区块缺少字段: ${missing.join(', ')}`)
  }
  if (!SECTION_KINDS.includes(section.kind)) {
    throw new PromptSectionError(`未知 Prompt 区块类型: ${section.kind}`)
  }
  if (typeof section.text !== 'string' || section.text.trim() === '') {
    throw new PromptSectionError('Prompt 区块 text 不能为空')
  }
  const expected = sha256Hex(section.text)
  if (section.hash !== expected) {
    throw new PromptSectionError(`Prompt 区块 hash 不匹配: ${section.id}`)
  }
  const result = deepCopy(section)
  if (!Object.hasOwn(result, 'content_hash')) result.content_hash = result.hash
  if (!Object.hasOwn(result, 'priority')) result.priority = 100
  if (!Object.hasOwn(result, 'mandatory')) result.mandatory = false
  return result
}

/**
 * 按 priority、区块类型和 id 稳定排序，不修改输入列表。
 *
 * 排序是稳定的（同键保持输入顺序），且先逐个 {@link validateSection}，
 * 因此任何非法区块都会在排序前抛出。
 *
 * @param {Iterable<unknown>} sections - 待排序的区块集合。
 * @returns {Array<Record<string, unknown>>} 排序后的**新**数组（元素亦为副本）。
 * @throws {PromptSectionError} 任一条目校验失败时抛出。
 */
export function sortSections(sections) {
  const validated = []
  for (const section of sections) validated.push(validateSection(section))
  return validated.sort((left, right) => {
    const leftPriority = pyInt(Object.hasOwn(left, 'priority') ? left.priority : 100)
    const rightPriority = pyInt(Object.hasOwn(right, 'priority') ? right.priority : 100)
    if (leftPriority !== rightPriority) return leftPriority - rightPriority
    const leftIndex = KIND_ORDER.get(left.kind) ?? 0
    const rightIndex = KIND_ORDER.get(right.kind) ?? 0
    if (leftIndex !== rightIndex) return leftIndex - rightIndex
    const leftId = String(left.id)
    const rightId = String(right.id)
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0
  })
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
