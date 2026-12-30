/**
 * 把酒馆预设的顺序骨架与项目内容合成"和酒馆一样位置"的 Prompt 编排。
 *
 * 酒馆的投放逻辑（`openai.js:populateChatCompletion`）
 * ------------------------------------------------------
 * 酒馆把顺序块里的每个条目按索引投进消息列表（`chatCompletion.add(collection,
 * prompts.index(source))`），索引就是它在**宏求值后的顺序集合**里的位置。因此最终
 * 消息顺序 == `prompt_order` 的顺序，其中：
 *
 * - `marker: true` 的条目（`worldInfoBefore` / `charDescription` / `chatHistory` …）
 *   由运行时把世界书、人物卡、前文填进该位置；
 * - `{{setvar}}` 之类求值为空的块仍然占一个位置（所以 `jailbreak` 变量块在
 *   `enhanceDefinitions` 之前 → 破限文本能读到变量）；
 * - `enhanceDefinitions`（破限）位置在资料区之前；
 * - 顺序块尾部的条目（选项 / 格式姬 / 快速模式）排在创作准则之后。
 *
 * 本模块把这套顺序还原成 `plan`：一个有序的 `items` 列表，每项要么是预设正文
 * （`type="preset"`），要么是项目内容投放到某个酒馆标记（`type="injected"`）。
 * 按 zone 归类（`pre` / `material` / `history` / `instruction`）；
 * 没有对应标记的项目内容走兜底投放，保证项目上下文永远不丢。
 *
 * @module story-bible/tavern-preset/plan
 */

import {
  HISTORY_MARKERS,
  INJECTION_POSITION_ABSOLUTE,
  SQUASH_EXCLUDE_IDENTIFIERS,
} from './preset.js'

/** 本模块导出的全部名字（对照源实现的 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'ZONES',
  'buildPlan',
  'planMessages',
  'summarizePlan',
  'zoneTexts',
  'MARKER_TO_SECTION_KINDS',
  'TASK_MARKER_PREFERENCE',
])

/** 四个分区，顺序即提示词里的先后顺序。 */
export const ZONES = ['pre', 'material', 'history', 'instruction']

/** 分区 → 序号（兜底投放的定位用）。 */
const ZONE_RANK = new Map(ZONES.map((zone, index) => [zone, index]))

/** 项目 Prompt 区块类型 → 酒馆标记的默认映射（best-effort；缺标记时走兜底投放）。 */
export const MARKER_TO_SECTION_KINDS = {
  worldInfoBefore: ['system_rules', 'canon'],
  charDescription: ['character_state'],
  charPersonality: ['character_state'],
  personaDescription: [],
  scenario: ['chapter_contract', 'location_and_resources'],
  worldInfoAfter: ['pov_knowledge', 'active_threads'],
  dialogueExamples: ['style_samples'],
  chatHistory: ['recent_continuity'],
  summary: [],
}

/** 项目"任务侧"内容默认投放的标记顺序（酒馆里对应 User 的最新互动）。 */
export const TASK_MARKER_PREFERENCE = ['chatHistory']

/**
 * Python `str()` 的等价物（只处理 `None` → `"None"` 这一处差异）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形态。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * 取映射里的值；不存在时返回 `undefined`（对应 `dict.get` 的缺省 `None`）。
 * @param {object|Map<string, unknown>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {unknown} 值。
 */
function getKey(mapping, key) {
  if (mapping instanceof Map) return mapping.get(key)
  return Object.prototype.hasOwnProperty.call(mapping, key) ? mapping[key] : undefined
}

/**
 * 把任意取值归一成"非空文本列表"（源实现的 `_texts`）。
 *
 * @param {unknown} value - 字符串 / 数组 / 其它。
 * @returns {string[]} 文本列表。
 */
function texts(value) {
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return value.trim() ? [value] : []
  if (Array.isArray(value)) return value.map((item) => pyStr(item)).filter((item) => item.trim())
  const single = pyStr(value)
  return single.trim() ? [single] : []
}

/**
 * 读一个编排项的正文列表，**永远返回数组**。
 *
 * `buildPlan` 产出的 `texts` 一定是数组，但 `planMessages` / `zoneTexts` /
 * `summarizePlan` 是对外导出的，调用方可以自己拼一个 plan。非数组的 `texts`
 * 有两种坏结局，都在这里挡掉：
 *
 * - 字符串会被 `for…of` 按**码点**拆开，一段正文变成几十条单字符消息；
 * - 函数/对象不可迭代，`for…of` 直接抛 `TypeError`。
 *
 * 语义与 {@link texts} 一致：非数组一律当"一段文本"。
 *
 * @param {Record<string, unknown>} item - 编排项。
 * @returns {unknown[]} 正文列表。
 */
function textsOf(item) {
  const value = getKey(item, 'texts')
  if (Array.isArray(value)) return value
  if (value === null || value === undefined) return []
  return [value]
}

/**
 * 按酒馆标记位置给每个顺序条目分区。
 *
 * @param {Array<Record<string, unknown>>} segments - 顺序骨架。
 * @returns {string[]} 与 segments 等长的分区名列表。
 */
function annotateZones(segments) {
  const markerIndexes = []
  const historyIndexes = []
  segments.forEach((segment, index) => {
    if (getKey(segment, 'kind') !== 'marker') return
    markerIndexes.push(index)
    if (HISTORY_MARKERS.includes(getKey(segment, 'identifier'))) historyIndexes.push(index)
  })
  const firstMarker = markerIndexes.length > 0 ? markerIndexes[0] : segments.length
  const lastHistory = historyIndexes.length > 0 ? historyIndexes[historyIndexes.length - 1] : null

  /** @type {string[]} */
  const zones = []
  segments.forEach((_segment, index) => {
    if (index < firstMarker) {
      zones.push('pre')
    } else if (lastHistory !== null && index > lastHistory) {
      zones.push('instruction')
    } else if (lastHistory !== null && historyIndexes.includes(index)) {
      zones.push('history')
    } else {
      zones.push('material')
    }
  })
  return zones
}

/**
 * 把 `item` 放到该分区的末尾；该分区为空时退到**更靠后的分区之前**。
 *
 * 退到分区之前而不是列表末尾很关键：预设没有声明任何资料区标记时，
 * 兜底资料必须仍然排在任务/创作准则之前，否则剧情设定会被放到写作指令之后。
 *
 * @param {Array<Record<string, unknown>>} items - 编排项（就地修改）。
 * @param {string} zone - 目标分区。
 * @param {Record<string, unknown>} item - 待插入项。
 * @returns {void}
 */
function insertAtZoneEnd(items, zone, item) {
  // DIVERGENCE: marker-absence-fallback — 酒馆在标记缺失时不注入运行时内容
  const positions = []
  items.forEach((existing, index) => {
    if (getKey(existing, 'zone') === zone) positions.push(index)
  })
  if (positions.length > 0) {
    items.splice(positions[positions.length - 1] + 1, 0, item)
    return
  }
  const rank = ZONE_RANK.get(zone)
  const later = []
  items.forEach((existing, index) => {
    const existingRank = ZONE_RANK.get(pyStr(getKey(existing, 'zone')))
    if ((existingRank ?? ZONES.length) > rank) later.push(index)
  })
  items.splice(later.length > 0 ? later[0] : items.length, 0, item)
}

/**
 * 把 `injection_position: 1`（In-chat）的条目插进**历史区**（就地修改 `items`）。
 *
 * 对齐 `openai.js:populationInjectionPrompts`（:801-860）与 `:1189-1192`：
 *
 * - 绝对注入**不进主流程**（`addToChatCompletion` 在 :1189-1192 直接 return），
 *   因此不能按顺序位置投放（改前就是这么放的，会错位）；
 * - 深度**从尾部计数**：`index.html:7337`
 *   `0 = after the last message, 1 = before the last message`；
 * - 同一深度内先按 `injection_order` **降序**（:833 `sort((a, b) => +b - +a)`），
 *   再按 role 顺序 `system → user → assistant`（:838），
 *   同组同 role 用 `\n` 合并成**一条**（:841-843）。
 *
 * **粒度声明**：本地没有"聊天消息数组"，历史区由 plan 的历史项承载（通常就是
 * `chatHistory` 标记那一项）。因此深度在**历史项粒度**上解释，而不是历史里的
 * 每句文本：`depth 0` → 插在历史区之后，`depth n` → 插在倒数第 n 个历史项之前。
 * 深度超过历史项数时退化到历史区最前，与酒馆"深度大于历史长度即插在最前"一致。
 *
 * @param {Array<Record<string, unknown>>} items - 编排项（就地修改）。
 * @param {Array<Record<string, unknown>>} segments - 顺序骨架。
 * @returns {void}
 */
function applyAbsoluteInjections(items, segments) {
  // DIVERGENCE: injection-depth-granularity — depth 按历史项计数，酒馆按消息条数
  const absolute = segments.filter((segment) => Number(getKey(segment, 'injection_position') || 0) === INJECTION_POSITION_ABSOLUTE
    && String(getKey(segment, 'rendered') || '').trim())
  if (absolute.length === 0) return

  const historyIndexes = []
  items.forEach((item, index) => {
    if (getKey(item, 'zone') === 'history') historyIndexes.push(index)
  })
  let zoneStart
  let zoneEnd
  if (historyIndexes.length > 0) {
    zoneStart = historyIndexes[0]
    zoneEnd = historyIndexes[historyIndexes.length - 1] + 1
  } else {
    // 预设没有历史标记：绝对注入无处可插，落到资料区末尾（与兜底投放一致，不丢内容）。
    zoneStart = items.length
    zoneEnd = items.length
  }

  /** @type {Map<string, {depth: number, order: number, segments: Array<Record<string, unknown>>}>} */
  const grouped = new Map()
  for (const segment of absolute) {
    const depth = Number(getKey(segment, 'injection_depth') || 0)
    const order = Number(getKey(segment, 'injection_order') || 100)
    const key = `${depth}\u0000${order}`
    const bucket = grouped.get(key)
    if (bucket === undefined) grouped.set(key, { depth, order, segments: [segment] })
    else bucket.segments.push(segment)
  }

  // 顺序 = 酒馆**最终输出**的顺序：深度降序（越深越靠前）→ order **升序** →
  // role **assistant → user → system**，同组同 role 用 "\n" 合并成一条。
  //
  // ⚠️ 组内那两轴曾经是反的。酒馆 `openai.js:833` 按 order **降序**分组、`:838` 按
  // `['system','user','assistant']` push 进 `roleMessages`、`:859` 整块 splice —— 那是
  // **内部数组**的顺序；而 `:864` 最后对整个 `messages` 做了一次 `reverse()`，
  // 把块内顺序也翻了过来。本地只照抄了 `:833`/`:838`，没有任何地方做 `:864` 那次反转，
  // 于是同一深度内 order 轴与 role 轴**两轴都与酒馆相反**。depth 轴一直是对的。
  const keys = [...grouped.values()].sort((left, right) => (right.depth - left.depth) || (left.order - right.order))

  /**
   * @param {number} depth - 深度。
   * @param {number} order - 排序号。
   * @param {string} role - 角色。
   * @param {string[]} texts_ - 合并后的正文。
   * @returns {Record<string, unknown>} 编排项。
   */
  const item = (depth, order, role, texts_) => {
    const bucket = grouped.get(`${depth}\u0000${order}`)
    return {
      type: 'preset',
      identifier: `in_chat:${depth}:${order}:${role}`,
      role,
      zone: 'history',
      texts: [texts_.join('\n')],
      source: {
        injection_position: INJECTION_POSITION_ABSOLUTE,
        injection_depth: depth,
        injection_order: order,
        identifiers: (bucket?.segments ?? []).map((segment) => pyStr(getKey(segment, 'identifier'))),
      },
    }
  }

  /**
   * @param {(depth: number) => boolean} predicate - 深度筛选。
   * @returns {Array<Record<string, unknown>>} 该组编排项。
   */
  const block = (predicate) => {
    /** @type {Array<Record<string, unknown>>} */
    const produced = []
    for (const { depth, order, segments: bucket } of keys) {
      if (!predicate(depth)) continue
      // role 也按**酒馆最终输出**的顺序：`openai.js:864` 的整体 reverse 让块内变成
      // assistant → user → system（改前这里是 system → user → assistant，是内部数组的顺序）。
      for (const role of ['assistant', 'user', 'system']) {
        const collected = bucket
          .filter((segment) => String(getKey(segment, 'role') || 'system') === role
            && String(getKey(segment, 'rendered') || '').trim())
          .map((segment) => String(getKey(segment, 'rendered') || ''))
        if (collected.length > 0) produced.push(item(depth, order, role, collected))
      }
    }
    return produced
  }

  // depth 0 与 depth ≥ 1 分两组插入：depth 0 = **最后一条消息之后**，
  // depth ≥ 1 = 倒数第 n 条历史项之前。两者锚点不同，合成一块会把 depth 0 也推到历史之前。
  const deeper = block((depth) => depth >= 1)
  const shallow = block((depth) => depth === 0)

  if (deeper.length > 0) {
    const maxDepth = Math.max(...absolute.map((segment) => Number(getKey(segment, 'injection_depth') || 0)))
    const offset = Math.min(maxDepth, historyIndexes.length)
    const position = historyIndexes.length > 0 ? Math.max(zoneStart, zoneEnd - offset) : zoneEnd
    items.splice(position, 0, ...deeper)
    zoneEnd += deeper.length
  }
  if (shallow.length > 0) {
    // depth 0 → 历史区之后（无历史区时退化到末尾，与兜底投放一致）。
    items.splice(zoneEnd, 0, ...shallow)
  }
}

/**
 * sysprompt 预设的顶层 `content` 作为一条独立编排项。
 *
 * 为什么要有这条：{@link buildPlan} 只遍历 `resolution.prompt_segments`，而
 * prompt_segments 来自 `prompts` 数组——**sysprompt 预设没有这个数组**（它的正文在
 * 顶层 `content`）。于是设定侧编排里完全没有该预设的正文：`system_prefix` 与
 * `ordered_text` 都是空的，而 `enabled=true` 让调用方以为正文已经进来了。这条把它补上。
 *
 * `identifier` 固定（不使用随机值）：{@link buildPlan} 的结果参与摘要与留档，
 * 一条随机的编排项标识会让同一份输入每次产出不同的东西。
 *
 * **已登记的偏差**：`sysprompt-has-no-order-skeleton` —— 酒馆的 PromptManager
 * 没有 sysprompt 类预设，其 `content` 是整段替换系统提示的；本管线把它当作第一条预设
 * 正文（system 角色），位置与"注入位置最前"一致，且只在预设**没有**任何可投放块时追加，
 * 避免重复投放。
 *
 * 这一条已经写进 `divergences.js` 的 `DIVERGENCES`，并在
 * `src/compat/capability-report.js` 的 `DIVERGENCE_AREA_MATCHERS` 里链接到「提示词目录」
 * （通用兜底链不上它：正文里没有长度 ≥8 或含大写且 ≥6 的字段名）。
 * 下面的 `DIVERGENCE:` 标签是**必须**的：标签集合与登记表键集合被
 * `tests/tavern-preset-hardening.test.mjs` 断言为**双向相等** ——
 * 打了标签却不登记、或登记了却没标签，两个方向都会失败。
 *
 * @param {object} resolution - 预设解析结果。
 * @returns {Record<string, unknown>|null} 编排项；无正文时 `null`。
 */
// DIVERGENCE: sysprompt-has-no-order-skeleton — 本管线把 sysprompt 的顶层 content 补成第一条预设正文，酒馆是整段替换系统提示
function syspromptItem(resolution) {
  const rendered = String((resolution?.explicit_rendered ?? '') || '')
  if (!rendered.trim()) return null
  return {
    type: 'preset',
    identifier: 'sysprompt:content',
    role: 'system',
    zone: 'pre',
    texts: [rendered],
    source: {
      preset_block: 'content',
      block_name: String((resolution?.preset_name ?? '') || ''),
      system_prompt: true,
      sysprompt: true,
    },
  }
}

/**
 * 合成酒馆顺序的 Prompt 编排。
 *
 * - `slots`：`{酒馆标记 identifier: 文本或文本列表}`，按标记位置投放；
 * - `fallback`：`{"material": [...], "history": [...], "instruction": [...]}`，
 *   标记缺失/未启用时的兜底投放；
 * - `task`：项目自己的任务侧内容（章节设计 + 写作指令），优先投放到
 *   `chatHistory`（酒馆里 User 最新互动所在的位置），否则落在历史区、资料区末端。
 *
 * @param {object} resolution - 预设解析结果（{@link module:story-bible/tavern-preset/preset.PresetResolution} 形状）。
 * @param {{slots?: object|Map<string, unknown>|null, fallback?: object|Map<string, unknown>|null,
 *   task?: unknown, variable_snapshot?: object|Map<string, unknown>|null}} [options]
 *   源实现的 keyword-only 参数。
 * @returns {Record<string, unknown>} 编排计划。
 */
export function buildPlan(resolution, options = {}) {
  const { slots = null, fallback = null, task = null, variable_snapshot = null } = options ?? {}
  // **无原型**字典：`identifier` 来自预设文件（`prompt_order[].order[].identifier`
  // 是第三方预设里的自由字符串），而下面按标记取文本时用的是 `slotMap[identifier]`。
  // 普通对象字面量会沿原型链命中 `Object.prototype` 的成员，于是预设里一个
  // `identifier: "constructor"`（或 `hasOwnProperty` / `__defineGetter__` … 共 8 个
  // 带 `.length > 0` 的成员）会让"这张表没有这个标记"变成"取到了一个函数"：
  // `collected.length > 0` 成立 → 函数被当成 `texts` 塞进编排项 → 下游
  // `planMessages` 的 `for…of` 抛 `TypeError: … is not iterable`，
  // `summarizePlan` 的 `.reduce` 抛 `is not a function`。预设是用户下载的第三方文件，
  // 它不该能让渲染整条崩掉。
  // 同一处理也修掉写入侧：`slotMap['__proto__'] = [...]` 在普通对象上触发的是原型
  // setter 而不是写自有键，那个槽位既不会被消费、也不会进兜底投放——静默丢内容。
  /** @type {Record<string, string[]>} */
  const slotMap = Object.create(null)
  if (slots !== null && slots !== undefined) {
    const entries = slots instanceof Map ? [...slots.entries()] : Object.entries(slots)
    for (const [key, value] of entries) slotMap[String(key)] = texts(value)
  }
  /** @type {Record<string, string[]>} */
  const fallbackMap = {}
  for (const zone of ZONES) fallbackMap[zone] = texts(fallback === null || fallback === undefined ? null : getKey(fallback, zone))
  const taskTexts = texts(task)

  const segments = [...(resolution.prompt_segments ?? [])]
  const zones = annotateZones(segments)

  /** @type {Array<Record<string, unknown>>} */
  const items = []
  const consumed = new Set()
  /** @type {[number, string]|null} */
  let taskAnchor = null

  segments.forEach((segment, index) => {
    const zone = zones[index]
    const identifier = pyStr(getKey(segment, 'identifier'))
    const role = pyStr(getKey(segment, 'role') || 'system')
    // 绝对注入不参与主流程：酒馆 `addToChatCompletion` 在 openai.js:1189-1192
    // 对 `injection_position === ABSOLUTE` 直接 return，它们只由
    // `populationInjectionPrompts` 插进历史。漏掉这条会让同一条被投放两次。
    if (Number(getKey(segment, 'injection_position') || 0) === INJECTION_POSITION_ABSOLUTE) return
    if (getKey(segment, 'kind') === 'marker') {
      // 酒馆用 `promptCollection.index(identifier)` 定位——**首次出现**的位置，
      // 且每个 identifier 只投放一次。所以同一标记在顺序里出现多次时，正文只进
      // 第一次，后续重复条目不产生内容（否则项目资料会被重复注入）。
      //
      // 取槽位走 `hasOwnProperty`：`slotMap` 已经是无原型字典，这里显式写出这层
      // 意图，免得日后有人把它改回对象字面量时又引入原型链误判。
      const collected = consumed.has(identifier) || !Object.prototype.hasOwnProperty.call(slotMap, identifier)
        ? []
        : slotMap[identifier]
      if (collected.length > 0) {
        consumed.add(identifier)
        items.push({
          type: 'injected',
          identifier,
          role,
          zone,
          texts: collected,
          source: { preset_marker: identifier },
        })
      }
      // 任务侧内容的锚点：即使该标记没有内容（预设里没人给它文本），位置本身
      // 仍然存在——酒馆的 chatHistory 就是 User 最新互动所在处，任务落在它之后。
      if (taskAnchor === null && TASK_MARKER_PREFERENCE.includes(identifier)) {
        taskAnchor = [items.length, zone]
      }
      return
    }
    if (getKey(segment, 'kind') !== 'text') {
      // 求值为空的块（例如纯 {{setvar}}）：酒馆仍占位，但不产生正文。
      return
    }
    items.push({
      type: 'preset',
      identifier,
      role,
      zone,
      texts: [String(getKey(segment, 'rendered') || '')],
      source: {
        preset_block: identifier,
        block_name: getKey(segment, 'name') || '',
        system_prompt: Boolean(getKey(segment, 'system_prompt')),
      },
    })
  })

  // --- 任务侧内容（对应酒馆里 User 的最新互动） -------------------------
  if (taskTexts.length > 0) {
    if (taskAnchor === null) {
      for (const zone of ['history', 'material']) {
        const positions = []
        items.forEach((existing, index) => {
          if (getKey(existing, 'zone') === zone) positions.push(index)
        })
        if (positions.length > 0) {
          taskAnchor = [positions[positions.length - 1] + 1, zone]
          break
        }
      }
    }
    if (taskAnchor === null) taskAnchor = [items.length, 'instruction']
    items.splice(taskAnchor[0], 0, {
      type: 'injected',
      identifier: 'task',
      role: 'user',
      zone: taskAnchor[1],
      texts: taskTexts,
      source: { project: 'chapter_design+generation_instruction' },
    })
  }

  // --- 未被任何启用标记消费的 slots：兜底进资料区 -----------------------
  for (const [identifier, collected] of Object.entries(slotMap)) {
    if (consumed.has(identifier) || collected.length === 0) continue
    insertAtZoneEnd(items, 'material', {
      type: 'injected',
      identifier: `material:${identifier}`,
      role: 'user',
      zone: 'material',
      texts: collected,
      source: { project_fallback_marker: identifier },
    })
  }

  // --- 分区兜底 ----------------------------------------------------------
  for (const zone of ZONES) {
    const collected = fallbackMap[zone]
    if (collected.length === 0) continue
    insertAtZoneEnd(items, zone, {
      type: 'injected',
      identifier: `fallback:${zone}`,
      role: 'user',
      zone,
      texts: collected,
      source: { project_fallback_zone: zone },
    })
  }

  // --- 绝对注入：插进历史区，而不是按顺序位置投放 -------------------------
  applyAbsoluteInjections(items, segments)

  // --- sysprompt 顶层正文：没有顺序骨架时补在最前 -------------------------
  // `enabled=true` 不能替代"正文已进入输出"的检查：sysprompt 预设没有 `prompts`
  // 数组，上面整段编排会产出**零条**预设正文，而设定侧的 prefix / prompt / messages
  // 与阶段提示词包全都要消费到同一份渲染结果。
  if (segments.length === 0) {
    const sysprompt = syspromptItem(resolution)
    if (sysprompt !== null) items.unshift(sysprompt)
  }

  return {
    enabled: true,
    preset_file: resolution.preset_file,
    preset_name: resolution.preset_name,
    preset_type: resolution.preset_type,
    order_id: resolution.prompt_order_used,
    digest: resolution.digest,
    variables: { ...(variable_snapshot !== null && variable_snapshot !== undefined
      ? variable_snapshot
      : (resolution.variables ?? {})) },
    items,
  }
}

/**
 * 把 plan 展开成消息列表；一项一条消息（与酒馆的投放粒度一致）。
 *
 * 三处对齐酒馆 `openai.js` 的实现：
 *
 * 1. **role 原样透传**：酒馆 `Message.fromPromptAsync` = `createAsync(prompt.role, …)`
 *    （openai.js:3697），不做白名单校验。预设里存在 `role: "model"`（Gemini 风格）
 *    这类取值，本地早先会把它强改成 `system`，那会改变端点行为。现在原样保留。
 * 2. **`names_behavior == "completion"` 时才带 `name`**（openai.js:948、1315-1319），
 *    且空 `name` 不带（openai.js:3734、4043 —— 与 1.17.15 修的 `name: null` 同一件事）。
 * 3. **`squash_system_messages`**（openai.js:3827-3859）：
 *    - 丢弃内容为空的 `system` 消息（`if (role === 'system' && !content) continue`）；
 *    - 相邻的 `system` 消息（无 `name`、且 identifier 不在排除名单
 *      `newMainChat` / `newChat` / `groupNudge`）用 `\n` 合并成一条。
 *
 * @param {object} plan - 编排计划。
 * @param {{squash_system_messages?: boolean, names_behavior?: string|null}} [options]
 *   源实现的 keyword-only 参数。
 * @returns {Array<Record<string, string>>} 消息列表。
 */
export function planMessages(plan, options = {}) {
  const { squash_system_messages = false, names_behavior = null } = options ?? {}
  /** @type {Array<Record<string, string>>} */
  let messages = []
  const completionNames = String(names_behavior || '').toLowerCase() === 'completion'
  for (const item of plan.items ?? []) {
    const role = String(getKey(item, 'role') || 'system')
    const name = String(getKey(item, 'name') || '')
    for (const text of textsOf(item)) {
      if (!String(text).trim()) continue
      /** @type {Record<string, string>} */
      const message = { role, content: String(text) }
      if (completionNames && name) message.name = name
      messages.push(message)
    }
  }
  if (squash_system_messages) messages = squashSystemMessages(messages, plan)
  return messages
}

/**
 * 酒馆 `ChatCompletion.squashSystemMessages`（openai.js:3827-3859）。
 *
 * identifier 在 {@link planMessages} 里已经丢掉了，这里按"消息顺序 ↔ item 顺序"
 * 重建排除判断：只要该消息所属的 item identifier 在排除名单内，就不参与合并。
 *
 * @param {Array<Record<string, string>>} messages - 消息列表。
 * @param {object} plan - 编排计划。
 * @returns {Array<Record<string, string>>} 合并后的消息列表。
 */
function squashSystemMessages(messages, plan) {
  /** @type {string[]} */
  const order = []
  for (const item of plan.items ?? []) {
    for (const text of textsOf(item)) {
      if (String(text).trim()) order.push(String(getKey(item, 'identifier') || ''))
    }
  }
  /** @type {Array<Record<string, string>>} */
  const squashed = []
  /** @type {Record<string, string>|null} */
  let last = null
  let lastExcluded = true
  messages.forEach((message, index) => {
    const identifier = index < order.length ? order[index] : ''
    const excluded = SQUASH_EXCLUDE_IDENTIFIERS.has(identifier)
    if (message.role === 'system' && !message.content) return
    const shouldSquash = message.role === 'system' && !message.name && !excluded
    if (shouldSquash && last !== null && !lastExcluded
      && last.role === 'system' && !last.name) {
      last.content = `${last.content}\n${message.content}`
      return
    }
    squashed.push(message)
    last = message
    lastExcluded = excluded
  })
  return squashed
}

/**
 * 取某个分区里的全部正文（审计用）。
 *
 * @param {object} plan - 编排计划。
 * @param {string} zone - 分区名。
 * @returns {string[]} 正文列表。
 */
export function zoneTexts(plan, zone) {
  /** @type {string[]} */
  const out = []
  for (const item of plan.items ?? []) {
    if (getKey(item, 'zone') !== zone) continue
    for (const text of textsOf(item)) out.push(String(text))
  }
  return out
}

/**
 * 不含正文的编排摘要（可写进生成记录）。
 *
 * @param {object} plan - 编排计划。
 * @returns {Record<string, unknown>} 摘要对象。
 */
export function summarizePlan(plan) {
  return {
    enabled: Boolean(plan.enabled ?? false),
    preset_file: plan.preset_file ?? '',
    preset_name: plan.preset_name ?? '',
    preset_type: plan.preset_type ?? '',
    order_id: plan.order_id ?? null,
    items: (plan.items ?? []).map((item) => ({
      type: getKey(item, 'type') ?? null,
      identifier: getKey(item, 'identifier') ?? null,
      role: getKey(item, 'role') ?? null,
      zone: getKey(item, 'zone') ?? null,
      // 字符数是**码点**计数（Python `len`）；`[...s].length` 与之等价。
      chars: textsOf(item).reduce((total, text) => total + [...String(text)].length, 0),
    })),
  }
}