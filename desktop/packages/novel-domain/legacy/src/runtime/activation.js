/**
 * Story Bible 动态激活器。
 *
 * 本模块只负责确定性地从已经解析的 Story Bible 条目中选择上下文，
 * 不读取文件、不写入项目，也不改变条目本身。旧条目没有 `activation`
 * 时不会参与动态匹配，但仍可通过显式 ID 或已激活条目的依赖链进入结果。
 *
 * 七项能力（全部确定性、向后兼容）：
 * - 主键门 + 次键门控（`selective_logic`）：主键提召回、次键提精度；
 * - `activation_score`：同 priority 下的稳定排序次键；
 * - 互斥组（`inclusion_group` / `group_override`）：同组变体只出一条；
 * - 递归细化（`prevent_recursion` / `exclude_recursion` /
 *   `recursion_delay` / `recursion_max_depth`）；
 * - 行内指令（正文中的 `@@always` / `@@never` / `@@only-volume-N`），
 *   解析规则照抄 SillyTavern `parseDecorators` 的 `fallbacked` 防吞正文设计；
 * - 注入位点（`placement` / `slot_name`）映射到 L0–L3 既有 tier 体系。
 *
 * 所有遍历使用排序，不使用随机，保证同输入两次运行逐字节一致。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/activation.py`。
 *
 * 移植层差异（不影响任何可见文案与条目字段）：
 *
 * - Python 的关键字参数在这里收进第二个 options 对象（见 {@link activate}）；
 *   跨批次调用方 `compiler-sources.js` 正是按 `activate(entries, context)` 调用。
 * - `str.casefold()` → `toLowerCase()`（PORTING.md §5.7）。
 * - Python `\d` 接受 Unicode 十进制数字，这里按本仓库既有约定写成 `[0-9]`
 *   （与设定侧 `object-paths.js` 的 `VOLUME_TOKEN_RE` 一致）。
 * - 排序一律经 {@link compareCodePoints}：JS 默认 `sort()` 按 UTF-16 码元比较，
 *   遇到星平面字符（emoji 等）会与 Python 的码点序不同。
 * - 源实现遇到非法 `max_depth` 直接 `raise ValueError`，这里抛同名形状的
 *   {@link ActivationError}（JS 无 `ValueError`），`message` 逐字照抄。
 *
 * @module runtime/activation
 */

import { compareCodePoints } from '../lib/dsh.js'

/** 源实现的导出清单（`__all__`），按本包命名规则映射为 camelCase。 */
export const __all__ = [
  'ACTIVATION_FIELDS_INERT',
  'ACTIVATION_FIELDS_READ',
  'activate',
  'activateStoryBible',
  'parseDecorators',
  'selectActiveEntries',
]

const ENTITY_FIELDS = ['characters', 'locations', 'events']
const RANGE_FIELDS = ['volume_range', 'chapter_range']

/** select_logic：主键命中后如何评估次键。 */
const SELECTIVE_LOGIC = ['AND_ANY', 'ALL', 'NOT_ANY', 'NOT_ALL']

/**
 * 创作侧**实际读取**的 activation 字段全集。
 *
 * 这份声明存在的唯一理由是让"设定侧登记了什么"和"创作侧读什么"能被机械比对：
 * 少一个 = 作者按文档写下的键运行时不读（`never` 曾是反向问题、`scan_span` 是正向问题）；
 * 多一个 = 运行时有分支、设定侧却拒绝登记。两边漂移过一次，靠人眼比对没抓住。
 *
 * 守卫：`novel-setting-skill/tests/unit/test_contract_schema_alignment.py` 会
 *   ① 断言本集合 ∪ {@link ACTIVATION_FIELDS_INERT} == 设定侧 `ACTIVATION_KNOWN_FIELDS`；
 *   ② 用 AST 扫描 runtime/ 下所有 `activation.get("x")` / `activation["x"]` 读取点，
 *      断言它们全在本集合里 —— 新增读取点不更新这里就过不了测试。
 *
 * @type {ReadonlySet<string>}
 */
export const ACTIVATION_FIELDS_READ = Object.freeze(new Set([
  // 选择条件
  'keywords', 'aliases', 'characters', 'locations', 'events',
  'volume_range', 'chapter_range', 'always_on', 'never', 'priority',
  // 精度
  'secondary_keywords', 'selective_logic',
  // 互斥
  'inclusion_group', 'group_override',
  // 递归
  'recursive', 'recursion_max_depth', 'recursion_delay',
  'prevent_recursion', 'exclude_recursion',
  // 章级时效
  'sticky_chapters', 'cooldown_chapters', 'delay_until_chapter',
  // 上下文装配
  'ignore_budget', 'placement', 'slot_name',
]))

/**
 * 设定侧登记、但创作侧**刻意不读**的字段。
 *
 * 每一条都必须同时满足：设定侧校验给出显式提醒（不能静默忽略）+ 文档写明它是哪个层级的字段。
 * 目前只有 `scan_span`：它是 ContextRequest 的请求级开关，一次编译只有一份扫描文本，
 * 无法按条目区分；设定侧会以 `ACTIVATION_SCAN_SPAN_INERT`（warning）点名。
 *
 * @type {ReadonlySet<string>}
 */
export const ACTIVATION_FIELDS_INERT = Object.freeze(new Set(['scan_span']))

/**
 * Python `\s` 的等价字符类（不带括号）。
 *
 * JS 的 `\s` 少了 Python 认的那几个控制字符（`\x1c`–`\x1f`、`\x85`），而本模块用
 * `keepends` 逐行匹配行尾，差一个字符就会让"行尾有分隔符的装饰器行"掉进正文。
 * @type {string}
 */
const PY_SPACE = '\\s\\u001c-\\u001f\\u0085'

/**
 * 行内指令：`@@always` / `@@never` / `@@only-volume-3`。
 *
 * 参照 SillyTavern parseDecorators 的 fallbacked 防吞正文设计——遇到未知 `@@`
 * 行立即停止收集，并把该行归入正文，避免作者正文里出现 `@@` 时静默丢内容。
 * @type {RegExp}
 */
const DECORATOR_RE = new RegExp(
  `^[${PY_SPACE}]*@@([A-Za-z0-9_-]+)(?:[${PY_SPACE}]*[:：][${PY_SPACE}]*(.*))?[${PY_SPACE}]*$`,
  'u',
)

/** `@@only-volume-3` 的数字部分（Python 侧是 `\d`，这里按仓库约定用 `[0-9]`）。 */
const ONLY_VOLUME_RE = /^only[_-]?volume[_-]?([0-9]+)$/i

/** Python `str.splitlines(keepends=True)` 认的全部换行符。 */
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/gu

/**
 * 非法参数（源实现直接 `raise ValueError`，这里保留"按类型分支"的错误类）。
 */
export class ActivationError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'ActivationError'
  }
}

/**
 * `isinstance(value, Mapping)` 的近似判定。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象（非 null、非数组）时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * `dict.get(key, fallback)`：只在键**不存在**时才用 fallback
 * （与 JS 的 `??` 不同，后者会把显式的 `null` 也替换掉）。
 * @param {unknown} object - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function getOr(object, key, fallback) {
  if (!isMapping(object)) return fallback
  return Object.hasOwn(object, key) ? object[key] : fallback
}

/**
 * `dict.get(key)`：缺键与显式 `null` 统一按"没有值"处理（本模块的所有读取点都如此等价）。
 * @param {unknown} object - 映射。
 * @param {string} key - 键。
 * @returns {unknown} 取值结果（缺键为 `null`）。
 */
function get(object, key) {
  if (!isMapping(object)) return null
  const value = object[key]
  return value === undefined ? null : value
}

/**
 * 可迭代判定（Python `isinstance(x, Iterable)`）。
 * 字符串与普通对象（JS 里不是可迭代对象）另按各自的语义处理。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是否可迭代。
 */
function isIterable(value) {
  return value !== null && value !== undefined
    && typeof value[Symbol.iterator] === 'function'
}

/**
 * Python `str.splitlines(keepends=True)`：按全部换行符切分并保留行尾。
 * @param {string} text - 文本。
 * @returns {string[]} 每行（含行尾换行符）。
 */
function splitLinesKeepEnds(text) {
  const lines = []
  let start = 0
  for (const match of text.matchAll(LINE_BREAK_RE)) {
    const end = match.index + match[0].length
    lines.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) lines.push(text.slice(start))
  return lines
}

/**
 * 码点序升序排序（Python `sorted()` 的等价物），不改动入参。
 * @param {Iterable<string>} values - 待排序的字符串。
 * @returns {string[]} 新数组。
 */
function sortedStrings(values) {
  return [...values].sort(compareCodePoints)
}

/**
 * 把 ID 集合或带 id 的对象集合规范化为字符串集合。
 * @param {unknown} value - 字符串、可迭代的 ID / 对象，或其它。
 * @returns {Set<string>} 字符串集合（无法解释的输入给空集合）。
 */
function asStrings(value) {
  if (typeof value === 'string') return value !== '' ? new Set([value]) : new Set()
  // Python 的 `Mapping`（以及 bytes）一律不算 ID 集合；JS 里普通对象本来就不可迭代，
  // 需要显式排除的只有 `Map`（它可迭代，但语义是映射而不是序列）。
  if (!isIterable(value) || value instanceof Map) return new Set()
  const result = new Set()
  for (const item of value) {
    if (typeof item === 'string') {
      if (item !== '') result.add(item)
    } else if (isMapping(item)) {
      const itemId = get(item, 'id')
      if (typeof itemId === 'string' && itemId !== '') result.add(itemId)
    }
  }
  return result
}

/**
 * Python `isinstance(value, int) and not isinstance(value, bool)` 的等价取值。
 * @param {unknown} value - 任意值。
 * @returns {number|null} 整数，或 `null`（布尔与非整数一律无效）。
 */
function asInt(value) {
  if (typeof value === 'boolean') return null
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

/**
 * `[start, end]` 闭区间命中判定（Python 的 `list`/`tuple` 两元组语义）。
 * @param {unknown} value - 当前值（如章节号）。
 * @param {unknown} expected - 期望区间（长度为 2 的数组）。
 * @returns {boolean} 命中时为 true；区间非法或当前值非整数时为 false。
 */
function rangeMatches(value, expected) {
  const current = asInt(value)
  if (!Array.isArray(expected) || expected.length !== 2) return false
  const start = asInt(expected[0])
  const end = asInt(expected[1])
  if (current === null || start === null || end === null || start > end) return false
  return start <= current && current <= end
}

/**
 * `context.get(key, fallback)`：显式 `null` 也按 fallback 处理（照抄源实现的 `_context_value`）。
 * @param {unknown} context - 激活上下文。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function contextValue(context, key, fallback) {
  const value = getOr(context, key, fallback)
  return value === null || value === undefined ? fallback : value
}

/**
 * 把关键词/别名列表规范化为保序字符串列表（去空、去非字符串）。
 * @param {unknown} value - 字符串或字符串列表。
 * @returns {string[]} 保序短语列表。
 */
function textPhrases(value) {
  if (typeof value === 'string') return value !== '' ? [value] : []
  if (!isIterable(value) || value instanceof Map) return []
  const phrases = []
  for (const item of value) {
    if (typeof item === 'string' && item !== '') phrases.push(item)
  }
  return phrases
}

/**
 * Python `int(...)` 的宽容等价物（只用于互斥组排序权重）。
 *
 * 源实现写的是 `int(entry.get("activation_priority", 0))`，对非整数会抛 `ValueError`；
 * 这两个字段由 {@link activate} 的 `add()` 写入，真实路径上必为整数。为了不让手工构造的
 * 输入把整轮激活打崩，这里对其它取值退化为 `0`（与 `activation_priority` 的缺省值一致）。
 * @param {unknown} value - 任意值。
 * @returns {number} 整数排序权重。
 */
function intWeight(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && /^[+-]?[0-9](?:_?[0-9])*$/.test(value.trim())) {
    return Number(value.trim().replace(/_/gu, ''))
  }
  return 0
}

/**
 * 解析正文里的 `@@` 行内指令，返回 `[decorators, fallbackText]`。
 *
 * 照抄 SillyTavern `parseDecorators` 的 `fallbacked` 语义：只消费位于正文
 * **开头**的连续已知装饰器；一旦遇到未知 `@@` 行（或首个非装饰行），立即停止
 * 收集，并把停止位置起的**全部**剩余文本（含该未知行）原样归入 fallback。
 * 这样作者正文里偶现的 `@@` 绝不会被静默吞掉。
 *
 * 支持的装饰器：
 * - `@@always` → `{"always_on": true}`
 * - `@@never` → `{"never": true}`
 * - `@@only-volume-3` → `{"only_volume": 3}`
 *
 * @param {unknown} text - 条目正文。
 * @returns {[Record<string, unknown>, string]} 装饰器（蛇形键）与未被消费的剩余正文；
 *   `text` 不是字符串时返回 `[{}, ""]`。
 */
export function parseDecorators(text) {
  if (typeof text !== 'string' || text === '') {
    return [{}, typeof text === 'string' ? text : '']
  }
  const decorators = {}
  let consumed = 0
  for (const line of splitLinesKeepEnds(text)) {
    const match = DECORATOR_RE.exec(line)
    if (match === null) break
    const name = match[1]
    const lower = name.toLowerCase()
    if (lower === 'always') {
      decorators.always_on = true
    } else if (lower === 'never') {
      decorators.never = true
    } else {
      const only = ONLY_VOLUME_RE.exec(name)
      if (only !== null) {
        decorators.only_volume = Number(only[1])
      } else {
        break // 未知 @@：停止收集，该行归入正文（防吞正文）
      }
    }
    consumed += line.length
  }
  return [decorators, text.slice(consumed)]
}

/** 源实现的同名 snake_case 别名。 */
export const parse_decorators = parseDecorators

/**
 * 取条目正文字符串（无则空串）。
 * @param {unknown} entry - Story Bible 条目。
 * @returns {string} 正文。
 */
function entryText(entry) {
  const value = get(entry, 'text')
  return typeof value === 'string' ? value : ''
}

/**
 * 四种 select_logic 的确定性判定。
 * @param {string} logic - `AND_ANY` / `ALL` / `NOT_ANY` / `NOT_ALL`（其它值按 `AND_ANY`）。
 * @param {{total: number, hits: number}} counts - 次键总数与命中数。
 * @returns {boolean} 是否通过次键门控；`total <= 0` 时恒为 true。
 */
function secondaryPass(logic, counts) {
  let kind = logic
  if (!SELECTIVE_LOGIC.includes(kind)) kind = 'AND_ANY'
  const { total, hits } = counts
  if (total <= 0) return true
  if (kind === 'ALL') return hits === total
  if (kind === 'NOT_ANY') return hits === 0
  if (kind === 'NOT_ALL') return hits < total
  return hits >= 1 // AND_ANY（默认）
}

/**
 * 条目的 `activation.priority`（非整数一律 0）。
 * @param {unknown} entry - Story Bible 条目。
 * @returns {number} 排序优先级。
 */
function priorityOf(entry) {
  const activation = get(entry, 'activation')
  const value = get(activation, 'priority')
  return asInt(value) ?? 0
}

/**
 * `activation.recursive === true`。
 * @param {unknown} entry - Story Bible 条目。
 * @returns {boolean} 是否参与递归展开。
 */
function isRecursive(entry) {
  return isMapping(get(entry, 'activation')) && get(entry, 'activation').recursive === true
}

/**
 * `activation[key] === true` 的布尔开关读取。
 * @param {unknown} entry - Story Bible 条目。
 * @param {string} key - 字段名。
 * @returns {boolean} 是否为 `true`。
 */
function flag(entry, key) {
  const activation = get(entry, 'activation')
  return isMapping(activation) && activation[key] === true
}

/**
 * `activation[key]` 的整数读取（布尔与非整数一律 `null`）。
 * @param {unknown} entry - Story Bible 条目。
 * @param {string} key - 字段名。
 * @returns {number|null} 整数值或 `null`。
 */
function activationInt(entry, key) {
  const activation = get(entry, 'activation')
  return asInt(get(activation, key))
}

/**
 * `inclusion_group` 规范化为保序去重的字符串列表（支持单串与数组）。
 * @param {unknown} entry - Story Bible 条目。
 * @returns {string[]} 组名列表。
 */
function inclusionGroups(entry) {
  const value = get(get(entry, 'activation'), 'inclusion_group')
  if (typeof value === 'string') return value !== '' ? [value] : []
  if (!isIterable(value) || value instanceof Map) return []
  const groups = []
  for (const item of value) {
    if (typeof item === 'string' && item !== '' && !groups.includes(item)) groups.push(item)
  }
  return groups
}

/**
 * `activation.group_override === true`。
 * @param {unknown} entry - Story Bible 条目。
 * @returns {boolean} 是否带组覆盖权。
 */
function groupOverride(entry) {
  const activation = get(entry, 'activation')
  return isMapping(activation) && activation.group_override === true
}

/**
 * 组内裁决：前三项（override/priority/score）取**最大**，ID 取**字典序最小**。
 *
 * 契约见 `story_bible/references/contracts.md`：同组裁决顺序为
 * `group_override` → `priority` → 命中所占权重 → ID 字典序。
 *
 * 为什么不能直接 `max(members, key=...)`：`max` 对元组是逐元素比较，第四项要"最小"
 * 就得反号，而旧实现用的是「码点反码字符串」——反码保持逐字符比较，但字符串相等前缀下
 * **仍按长度后决**，于是"短 ID 是长 ID 前缀"时反而选出长的那条：
 * `SB-1 / SB-10 / SB-100` 选中 `SB-100`、`CHAR-A / CHAR-A2` 选中 `CHAR-A2`，
 * 与契约相反。这里分成两步（先取前三项最大值，再在同分者里取 ID 最小），
 * 并用 `min`/`max` 而非排序，结果与输入顺序无关。
 *
 * @param {string[]} members - 同组成员 ID。
 * @param {(entryId: string) => [number, number, number]} rank - 排序权重（override/priority/score）。
 * @returns {string} 胜出的 ID。
 */
function rankAscending(members, rank) {
  let head = null
  for (const member of members) {
    const value = rank(member)
    if (head === null || compareRank(value, head) > 0) head = value
  }
  const tied = members.filter((member) => compareRank(rank(member), head) === 0)
  return tied.reduce((best, member) => (compareCodePoints(member, best) < 0 ? member : best))
}

/**
 * 三元组权重的字典序比较（Python 元组比较）。
 * @param {[number, number, number]} left - 左值。
 * @param {[number, number, number]} right - 右值。
 * @returns {number} 负数 / 0 / 正数。
 */
function compareRank(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

/**
 * 同组变体只保留一条（就地修改 `selected`）；裁决完全确定、禁止随机。
 *
 * 裁决规则（同组内两两比较，取胜者）：
 * 1. `group_override=true` 者优先（多个则 priority 最高）；
 * 2. 否则 priority 最高；
 * 3. 平手 → activation_score 最高；
 * 4. 仍平手 → ID 字典序最小。
 * 显式 ID 选中的条目优先，不参与组裁决（沿用"直接 ID 优先于动态条件"原则）。
 *
 * @param {Record<string, Record<string, unknown>>} selected - ID → 选中条目；**就地修改**
 *   （对应 Python 的 `dict`，所以是普通对象而不是 `Map`），败者连同
 *   `activation_reasons` 上的 `dropped_by_group:<组名>` 标记一起移除。
 * @param {Set<string>} explicitIds - 显式点名的 ID 集合。
 * @returns {void}
 */
export function applyInclusionGroups(selected, explicitIds) {
  const groups = {}
  for (const entryId of sortedStrings(Object.keys(selected))) {
    const entry = selected[entryId]
    for (const group of inclusionGroups(entry)) {
      if (!Object.hasOwn(groups, group)) groups[group] = []
      groups[group].push(entryId)
    }
  }

  const rank = (entryId) => {
    const entry = selected[entryId]
    return [
      groupOverride(entry) ? 1 : 0,
      intWeight(get(entry, 'activation_priority')),
      intWeight(get(entry, 'activation_score')),
    ]
  }

  for (const group of sortedStrings(Object.keys(groups))) {
    const members = groups[group]
    if (members.length < 2) continue
    const explicitMembers = members.filter((member) => explicitIds.has(member))
    let losers
    if (explicitMembers.length > 0) {
      // 显式条目不动；非显式成员全部让位。
      losers = members.filter((member) => !explicitIds.has(member))
    } else {
      const winner = rankAscending(members, rank)
      losers = members.filter((member) => member !== winner)
    }
    for (const loser of losers) {
      const entry = selected[loser]
      if (!Array.isArray(entry.activation_reasons)) entry.activation_reasons = []
      const reasons = entry.activation_reasons
      const marker = `dropped_by_group:${group}`
      if (!reasons.includes(marker)) reasons.push(marker)
      delete selected[loser]
    }
  }
}

/** 源实现的同名 snake_case 别名。 */
export const _apply_inclusion_groups = applyInclusionGroups
/** 保留源实现的私有名下划线拼写（跨批次调用方按此名引用）。 */
export const _applyInclusionGroups = applyInclusionGroups

/**
 * 判定单条条目是否命中，返回 `[matched, reasons, score]`。
 *
 * 规则：
 * - 显式 ID：最高优先级，直接命中（score 记 0，不参与同 priority 排序竞争）；
 * - `@@never` / `activation.never`：无条件压制，直接出局；
 * - 主键门：正文关键词/别名任一命中，或 always_on，或 `@@always`；
 * - 范围门：已声明范围必须全部命中；
 * - 次键门控（`secondary_keywords` + `selective_logic`）：仅当本次由主键
 *   门通过（非 always_on）时评估，四种逻辑见 {@link secondaryPass}。
 *
 * 两个门的关系：
 *
 * - 条目**声明了**主键字段（`characters` / `locations` / `events` /
 *   `keywords` / `aliases`）却一个都没命中 → 完全出局，**范围命中不能救回**。
 *   否则作者写下的关键词门会被范围门静默旁路：条目在整个区间里每章都被注入，
 *   而 `activation_reasons` 只显示 `chapter_range`，看不出关键词被忽略。
 * - 条目**没有声明任何主键字段**时，范围（`volume_range` / `chapter_range`）
 *   本身就是该条目的激活条件——这是"本卷/本章区间内始终生效"的合法写法，
 *   也是设定侧文档推荐给单元卡的按章激活方式。此时范围未命中仍然出局。
 *
 * @param {Record<string, unknown>} entry - Story Bible 条目。
 * @param {{context: Record<string, unknown>, explicitIds: Set<string>}} options - 激活上下文与显式 ID。
 * @returns {[boolean, string[], number]} 是否命中、命中原因（保序去重前的原始顺序）、activation_score。
 */
export function matches(entry, options) {
  const { context, explicitIds } = options
  const entryId = get(entry, 'id')
  if (typeof entryId !== 'string' || entryId === '') return [false, [], 0]
  if (explicitIds.has(entryId)) return [true, ['explicit_id'], 0]

  const activation = get(entry, 'activation')
  if (!isMapping(activation)) return [false, [], 0]

  const [decorators, _fallback] = parseDecorators(entryText(entry))
  if (decorators.never === true || activation.never === true) return [false, [], 0]

  const reasons = []
  if (activation.always_on === true || decorators.always_on === true) reasons.push('always_on')

  const rawText = contextValue(context, 'text', '')
  const text = typeof rawText === 'string' ? rawText.toLowerCase() : ''

  // 实体主键：characters / locations / events 任一命中即通过（实体门）。
  let entityHit = false
  for (const field of ENTITY_FIELDS) {
    const configured = asStrings(get(activation, field))
    const current = asStrings(getOr(context, field, []))
    for (const matched of sortedStrings(configured)) {
      if (!current.has(matched)) continue
      reasons.push(`${field.slice(0, -1)}:${matched}`)
      entityHit = true
    }
  }

  // 文本主键：keywords 与 aliases 任一命中即通过（文本门）。
  let textHit = false
  for (const [field, label] of [['keywords', 'keyword'], ['aliases', 'alias']]) {
    for (const phrase of textPhrases(get(activation, field))) {
      if (phrase !== '' && text.includes(phrase.toLowerCase())) {
        reasons.push(`${label}:${phrase}`)
        textHit = true
      }
    }
  }

  const rangeReasons = []
  for (const field of RANGE_FIELDS) {
    if (!Object.hasOwn(activation, field)) continue
    const suffix = '_range'
    const contextKey = field.endsWith(suffix) ? field.slice(0, -suffix.length) : field
    if (!rangeMatches(get(context, contextKey), activation[field])) return [false, [], 0]
    rangeReasons.push(field)
  }
  reasons.push(...rangeReasons)

  // 主键门：实体门 / 文本门 / always_on 任一通过即本条候选。
  const primaryGate = entityHit || textHit
    || decorators.always_on === true || activation.always_on === true
  if (!primaryGate) {
    // 声明了主键却没命中 → 完全出局（范围命中也不能救回，否则关键词门被静默旁路）。
    const declaresPrimary = asStrings(get(activation, 'characters')).size > 0
      || asStrings(get(activation, 'locations')).size > 0
      || asStrings(get(activation, 'events')).size > 0
      || textPhrases(get(activation, 'keywords')).length > 0
      || textPhrases(get(activation, 'aliases')).length > 0
    // 未声明主键时，理由只可能来自范围门；范围一个都没命中同样出局。
    if (declaresPrimary || reasons.length === 0) return [false, [], 0]
  }

  // 次键门控：只在本条由主键门（非 always_on）通过时收窄精度。
  const secondary = textPhrases(get(activation, 'secondary_keywords'))
  if (secondary.length > 0 && (entityHit || textHit)) {
    const hitSecondary = secondary.filter((phrase) => text.includes(phrase.toLowerCase()))
    const logic = String(getOr(activation, 'selective_logic', 'AND_ANY'))
    if (!secondaryPass(logic, { total: secondary.length, hits: hitSecondary.length })) {
      return [false, [], 0]
    }
    for (const phrase of hitSecondary) reasons.push(`secondary:${phrase}`)
  }

  // 行内指令：@@only-volume-N 仅在第 N 卷允许激活；缺省 volume 时不压制。
  const onlyVolume = decorators.only_volume
  if (onlyVolume !== undefined) {
    const currentVolume = asInt(get(context, 'volume'))
    if (currentVolume !== null && currentVolume !== onlyVolume) return [false, [], 0]
  }

  let score = reasons.filter((reason) => reason.startsWith('keyword:') || reason.startsWith('alias:')).length
  score += reasons.filter((reason) => reason.startsWith('secondary:')).length
  return [true, reasons, score]
}

/** 源实现的私有名 snake_case 别名。 */
export const _matches = matches

/**
 * 选择当前章节需要激活的 Story Bible 条目。
 *
 * 条件字段采用“任一选择器命中，所有已声明范围必须命中”的规则；
 * `volume_range` 与 `chapter_range` 均为包含边界。结果按 priority
 * 降序、activation_score 降序、ID 升序稳定排序，并携带命中原因与递归深度。
 * 互斥组（`inclusion_group`）在直接命中与递归扩展全部完成后统一裁决，
 * 显式 ID 条目不参与组裁决。
 *
 * @param {Iterable<Record<string, unknown>>} entries - 已解析的 Story Bible 条目。
 * @param {Record<string, unknown>|null} [context] - 激活上下文（`characters` / `locations` /
 *   `events` / `volume` / `chapter` / `text` / `explicit_ids`，另可携带任意自定义键）。
 * @param {Record<string, unknown>|null} [options] - 对应源实现的**关键字参数**：与 `context`
 *   同名时以本对象为准（源实现的规则是"关键字参数为真时覆盖上下文"）；
 *   支持 `characters` / `locations` / `events` / `volume` / `chapter` / `text` /
 *   `explicit_ids`（或 `explicitIds`）/ `max_depth`（或 `maxDepth`）。
 * @returns {Record<string, unknown>[]} 选中条目（浅拷贝 + `activation_reasons` /
 *   `activation_depth` / `activation_priority` / `activation_score`）。
 * @throws {ActivationError} `max_depth` 不是非负整数时（源实现 `raise ValueError`）。
 * @remarks 不读文件、不写文件；同输入两次调用结果逐字段一致。
 */
export function activate(entries, context = null, options = null) {
  // 源实现是 `source_context = dict(context); source_context.update({...})`，每一项都是
  // "关键字参数为真时覆盖上下文，否则沿用上下文（再否则取空值）"。由于各关键字参数的
  // 缺省值都是空值，这里的合并（options 覆盖 context）与逐项覆盖等价。
  const sourceContext = {
    ...(isMapping(context) ? context : {}),
    ...(isMapping(options) ? options : {}),
  }

  const rawMaxDepth = getOr(sourceContext, 'max_depth', getOr(sourceContext, 'maxDepth', 3))
  const maxDepth = rawMaxDepth === undefined ? 3 : rawMaxDepth
  if (typeof maxDepth === 'boolean' || !Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new ActivationError('max_depth 必须是非负整数')
  }

  const rawExplicit = getOr(
    sourceContext,
    'explicit_ids',
    getOr(sourceContext, 'explicitIds', []),
  )
  const chosenIds = asStrings(rawExplicit)

  const byId = new Map()
  for (const entry of entries) {
    const entryId = isMapping(entry) ? get(entry, 'id') : null
    if (typeof entryId === 'string' && entryId !== '' && !byId.has(entryId)) byId.set(entryId, entry)
  }

  const selected = {}
  const queue = []

  const add = (entry, depth, reasons, score) => {
    const entryId = String(entry.id)
    const existing = Object.hasOwn(selected, entryId) ? selected[entryId] : undefined
    if (existing === undefined) {
      const result = { ...entry }
      result.activation_reasons = [...new Set(reasons)]
      result.activation_depth = depth
      result.activation_priority = priorityOf(entry)
      result.activation_score = score
      selected[entryId] = result
    } else {
      existing.activation_reasons = [...new Set([...existing.activation_reasons, ...reasons])]
      if (depth < existing.activation_depth) existing.activation_depth = depth
      // 直接命中（score 更高）优先保留其排序权重。
      if (score > existing.activation_score) existing.activation_score = score
    }
  }

  // 先收集所有直接命中项，确保一条直接命中不会因依赖遍历顺序得到较深深度。
  for (const entry of byId.values()) {
    const [matched, reasons, score] = matches(entry, { context: sourceContext, explicitIds: chosenIds })
    if (matched) {
      add(entry, 0, reasons, score)
      queue.push([entry.id, 0])
    }
  }

  let index = 0
  while (index < queue.length) {
    const [sourceId, depth] = queue[index]
    index += 1
    const source = byId.get(sourceId)
    // 出队节点若 prevent_recursion：不展开其 depends_on（自身仍保留）。
    if (depth >= maxDepth || !isRecursive(source) || flag(source, 'prevent_recursion')) continue
    // recursion_max_depth 覆盖全局 max_depth（取两者较小值，更严者胜）。
    const sourceCap = activationInt(source, 'recursion_max_depth')
    const effectiveCap = sourceCap === null ? maxDepth : Math.min(maxDepth, sourceCap)
    if (depth >= effectiveCap) continue
    const dependencies = getOr(source, 'depends_on', [])
    if (typeof dependencies === 'string' || !isIterable(dependencies)) continue
    for (const dependencyId of dependencies) {
      if (typeof dependencyId !== 'string' || !byId.has(dependencyId)) continue
      const dependency = byId.get(dependencyId)
      // exclude_recursion：禁止因依赖被选中（直接命中阶段已单独处理）。
      if (flag(dependency, 'exclude_recursion')) continue
      const dependencyDepth = depth + 1
      // recursion_delay：只有依赖自身到达深度 >= N 才允许因依赖被选中。
      const delay = activationInt(dependency, 'recursion_delay')
      if (delay !== null && dependencyDepth < delay) continue
      const wasNew = !Object.hasOwn(selected, dependencyId)
      add(dependency, dependencyDepth, [`dependency:${sourceId}`], 0)
      if (wasNew) queue.push([dependencyId, dependencyDepth])
    }
  }

  // 互斥组裁决：直接命中与递归扩展全部完成后统一执行一次。
  applyInclusionGroups(selected, chosenIds)

  return Object.values(selected).sort((left, right) => (
    (right.activation_priority - left.activation_priority)
    || (right.activation_score - left.activation_score)
    || compareCodePoints(String(left.id), String(right.id))
  ))
}

/** 源实现的等价别名 `activate_story_bible`（`compiler-sources.js` 按此名接线）。 */
export const activateStoryBible = activate
/** 源实现的等价别名 `activate_story_bible` 的 snake_case 拼写。 */
export const activate_story_bible = activate
/** 源实现的等价别名 `select_active_entries`。 */
export const selectActiveEntries = activate
/** 源实现的等价别名 `select_active_entries` 的 snake_case 拼写。 */
export const select_active_entries = activate

export default {
  activate,
  activateStoryBible,
  selectActiveEntries,
  parseDecorators,
}
