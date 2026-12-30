/**
 * 世界书**激活引擎**：把「哪些书参加」变成「哪些条目入选」，并给出可解释的排除理由。
 *
 * 设计依据
 * --------
 * - 第 7.3 节（扫描输入必须有语义）：{@link compileScanInput} 产出两种模式的扫描输入。
 *   `tavern` 用 `Message[]`（保留角色、名字、正文、消息索引、生成类型），深度按**消息条数**；
 *   `novel` 用结构化 `NovelActivationContext`（章节任务、POV、出场角色、地点、已确认前情、
 *   最近正式正文片段、允许扫描的设计字段），每类来源有**显式启用配置与稳定顺序**。
 *   **知情边界过滤在关键词之前**：未来卷情节、当前角色未知的真相、未采纳候选默认不进扫描集合，
 *   否则敏感事实会通过激活别的条目间接泄露。
 * - 第 7.4 节（激活引擎的实现过程）：**顺序以本地酒馆源码的状态机为准，不按列表自行发明**。
 *   本模块逐阶段复刻 `world-info.js` 的 `checkWorldInfo`，每个阶段在代码里给出 `文件:行号`。
 * - 第 7.5 节（时间效果与候选分支）：每次预览/候选从同一基线状态复制局部快照
 *   （{@link snapshotActivationState}），候选 A 的时效变化不得影响候选 B；只有候选被采纳时
 *   才用 {@link applyTimedEffectDiff} 提交所选分支的时效差异。**单位必须显式**：
 *   `tavern` 模式按聊天消息，`novel` 模式按已采纳章节步。
 * - 第 7.6 节（冲突处理）：同一设定已被上下文编译器作为必要事实注入时，本模块用
 *   `objectId + section + digest` 去重并保留多个命中理由（{@link dedupeBySettingIdentity}），
 *   **不按内容字符串去重**；与已确认设定冲突的条目进入 `conflicts` 并默认不入选。
 * - 第 6.1 节：本模块达到 **C2（组装兼容）**——作用域、匹配、顺序、概率、分组、预算结果
 *   可与参考实现对齐；它不组装提示词、不发请求，因此不声称 C3。
 *
 * 与参考实现的顺序对照（阶段 → 源码行号）
 * ----------------------------------------
 * 1. 预算换算 4624-4629 → 2. 条目排序 `getSortedEntries` 4478-4532（`sortFn` 88 行）
 * → 3. 时效检查 4633-4635 → 4. 递归延迟层级 4642-4650 → 5. 循环 4654 起：
 * 递归步上限 4656-4659 → 已处理/已激活跳过 4685 → 禁用 4689 → 生成类型 4695-4701
 * → 角色名过滤 4704-4712 → 标签过滤 4714-4731 → 取时效状态 4733-4735 → delay 4737-4740
 * → cooldown 4742-4745 → delayUntilRecursion 4748-4756 → excludeRecursion 4758-4761
 * → 装饰器 4763-4772 → 外部激活 4774-4778 → 常驻 4781-4785 → sticky 4787-4791
 * → 无关键词 4793-4796 → 缓冲文本 4799 → 主关键词 4801-4810 → 辅助关键词 4812-4876
 * → sticky 优先排序 4882-4887 → 分组过滤 4893 → 概率与预算 4895-4958
 * → 递归候选 4960-4961 → 下一状态 4977-5014 → 递归缓冲 5016-5028。
 * 6. 循环后提交时效 5155。逐阶段行号见 {@link activate} 内的 `SRC` 注释与报告。
 *
 * 字段目录
 * --------
 * 所有酒馆键名逐字符照抄 `assets/compat/worldbook-fields.json` 的 `path`。
 * 常量经 {@link tavernConstant} 从目录读取；目录不可读时降级为与源码同值的字面量并报
 * `FIELD_CATALOG_UNAVAILABLE`，**不静默假装全知道**。注意该目录的 `constants` 是
 * **对象数组**（每项含 `path`），不是键值表，取值时必须按 `path` 查找。
 *
 * 插件新增字段（与酒馆字段分开命名，见 `boundary` 与 `_plugin` 前缀）
 * -----------------------------------------------------------------
 * `bookId` / `entryId` / `boundary` 是插件字段。酒馆的 `uid` **仅在所属书内解释**
 * （源码去重键是 `${world}.${uid}`，4685、4956），本模块用 `bookId + entryId` 作稳定键，
 * 导入两本同样从 uid 0 开始的书不会互相覆盖。
 *
 * @module compat/worldbook-activate
 */

import { loadCatalog as realLoadCatalog } from './field-catalog.js'
// 装饰器解析与导入器**共用同一份**（审计 B-02）。此前它只活在本模块里，导入器的就绪度
// 启发式看不到它，于是 `@@activate` 条目在摘要里被判成「没有触发词」、实跑却每轮生效。
// 见 `compat/worldbook-decorators.js` 的模块说明。
import {
  DECORATOR_ACTIVATE,
  DECORATOR_DONT_ACTIVATE,
  parseDecorators,
} from './worldbook-decorators.js'

export { parseDecorators } from './worldbook-decorators.js'

// --------------------------------------------------------------------------
// 常量：模式、状态、排除原因、诊断码
// --------------------------------------------------------------------------

/**
 * 上下文模式（第 6.5 节）。
 *
 * @type {Readonly<{NOVEL: 'novel', TAVERN: 'tavern'}>}
 */
export const ACTIVATION_MODE = Object.freeze({
  /** 小说模式（默认）：结构化 `NovelActivationContext`，深度按已采纳章节步。 */
  NOVEL: 'novel',
  /** 酒馆消息兼容模式：`Message[]`，深度按聊天消息条数。 */
  TAVERN: 'tavern',
})

/** 缺省上下文模式。 */
export const DEFAULT_ACTIVATION_MODE = ACTIVATION_MODE.NOVEL

/**
 * 扫描循环状态机，逐值照抄 `world-info.js:43` 的 `scan_state`。
 *
 * @type {Readonly<{NONE: 0, INITIAL: 1, RECURSION: 2, MIN_ACTIVATIONS: 3}>}
 */
export const SCAN_STATE = Object.freeze({
  /** 不再扫描（源码里的假值 0，`while (scanState)` 用它退出，4654）。 */
  NONE: 0,
  /** 初始扫描。 */
  INITIAL: 1,
  /** 本轮由递归触发。 */
  RECURSION: 2,
  /** 本轮由「最小激活数」深度外扩触发。 */
  MIN_ACTIVATIONS: 3,
})

/**
 * 辅助关键词布尔逻辑，逐值照抄 `world-info.js:33` 的 `world_info_logic`。
 *
 * **枚举声明顺序不是 UI 顺序**（UI 为 AND ANY / AND ALL / NOT ALL / NOT ANY），
 * 按 value 解析，不按顺序。
 *
 * @type {Readonly<{AND_ANY: 0, NOT_ALL: 1, NOT_ANY: 2, AND_ALL: 3}>}
 */
export const SELECTIVE_LOGIC = Object.freeze({
  /** 任一辅助关键词命中即通过。 */
  AND_ANY: 0,
  /** 任一辅助关键词未命中即通过。 */
  NOT_ALL: 1,
  /** 全部辅助关键词都未命中才通过。 */
  NOT_ANY: 2,
  /** 全部辅助关键词都命中才通过。 */
  AND_ALL: 3,
})

/**
 * 插入位置，逐值照抄 `world-info.js:855` 的 `world_info_position`。
 *
 * 本模块只负责**分配**目标槽位（第 7.4 节第 8 步），不组装提示词。
 *
 * @type {Readonly<{before: 0, after: 1, ANTop: 2, ANBottom: 3, atDepth: 4, EMTop: 5, EMBottom: 6, outlet: 7}>}
 */
export const WORLD_INFO_POSITION = Object.freeze({
  /** 角色定义前。 */
  before: 0,
  /** 角色定义后。 */
  after: 1,
  /** 作者注释前。 */
  ANTop: 2,
  /** 作者注释后。 */
  ANBottom: 3,
  /** 按 depth 插入聊天历史。 */
  atDepth: 4,
  /** 示例消息前。 */
  EMTop: 5,
  /** 示例消息后。 */
  EMBottom: 6,
  /** 命名 outlet，不自动进提示词。 */
  outlet: 7,
})

/**
 * 位置枚举名 → 值，供 `_plugin.positionName` 回写。
 *
 * 也导出给消费方（`host/compilation-service.js`）在报告"未放置的位置"时使用：
 * 一个只有数字的位置对作者没有意义，`atDepth` / `ANTop` 这样的名字才有。
 *
 * @type {Readonly<Record<number, string>>}
 */
export const POSITION_NAME_BY_VALUE = Object.freeze(
  Object.fromEntries(Object.entries(WORLD_INFO_POSITION).map(([name, value]) => [value, name])),
)

/**
 * 条目的 `role` 取值，逐值照抄 `public/script.js:493` 的 `extension_prompt_roles`。
 *
 * **这是数字枚举，不是角色名。** 把 `0` 直接当字符串用会产出 role `"0"`，那不是
 * `system` / `user` / `assistant` 中的任何一个——消息会带着一个谁也不认识的角色
 * 进到请求里。
 *
 * @type {Readonly<{SYSTEM: number, USER: number, ASSISTANT: number}>}
 */
export const EXTENSION_PROMPT_ROLES = Object.freeze({ SYSTEM: 0, USER: 1, ASSISTANT: 2 })

/**
 * 数字 role → 角色名。未知取值回落 `system`，与源码 `:5124` 的
 * `entry.role ?? extension_prompt_roles.SYSTEM` 同一方向。
 *
 * @type {Readonly<Record<number, string>>}
 */
export const ROLE_NAME_BY_VALUE = Object.freeze({
  [EXTENSION_PROMPT_ROLES.SYSTEM]: 'system',
  [EXTENSION_PROMPT_ROLES.USER]: 'user',
  [EXTENSION_PROMPT_ROLES.ASSISTANT]: 'assistant',
})

/**
 * `tavernConstant` 失败时的降级字面量，全部与冻结版源码同值。
 *
 * 键是目录 `path`，值是源码默认值；`line` 是目录里记录的定义行。
 *
 * @type {Readonly<Record<string, unknown>>}
 */
export const TAVERN_CONSTANT_FALLBACKS = Object.freeze({
  MAX_SCAN_DEPTH: 1000,
  DEFAULT_DEPTH: 4,
  DEFAULT_WEIGHT: 100,
  world_info_depth: 2,
  world_info_min_activations: 0,
  world_info_min_activations_depth_max: 0,
  world_info_budget: 25,
  world_info_budget_cap: 0,
  world_info_include_names: true,
  world_info_recursive: false,
  world_info_max_recursion_steps: 0,
  world_info_character_strategy: 1,
  world_info_case_sensitive: false,
  world_info_match_whole_words: false,
  world_info_use_group_scoring: false,
  world_info_insertion_strategy: 1,
})

/**
 * 本模块抛出的稳定诊断码。全部通过 `error.code` 暴露，`message` 形如
 * `` `${code}: 中文说明` ``。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const ACTIVATE_ERROR_CODES = Object.freeze({
  /** `options` 不是对象。 */
  INPUT_INVALID: 'INPUT_INVALID',
  /** `mode` 不是 `novel` / `tavern`。 */
  MODE_UNKNOWN: 'MODE_UNKNOWN',
  /** `books` 不是数组。 */
  BOOKS_INVALID: 'BOOKS_INVALID',
  /** 书缺少可用的稳定 `bookId`。 */
  BOOK_ID_MISSING: 'BOOK_ID_MISSING',
  /** 同一批书里出现重复 `bookId`（会导致条目键互相覆盖）。 */
  BOOK_ID_DUPLICATE: 'BOOK_ID_DUPLICATE',
  /** 书缺少 `entries`。 */
  BOOK_ENTRIES_INVALID: 'BOOK_ENTRIES_INVALID',
  /** `context` 缺失或形状不对。 */
  CONTEXT_INVALID: 'CONTEXT_INVALID',
  /** `random` 不是返回 `[0,1)` 的函数。 */
  RANDOM_INVALID: 'RANDOM_INVALID',
  /** `state` 缺失或形状不对。 */
  STATE_INVALID: 'STATE_INVALID',
  /**
   * 书是 **raw-only**：原件存下来了，但一条可运行条目也没转换出来。
   *
   * 与 `BOOK_ENTRIES_INVALID` 的区别是**责任方不同**：这一条不是调用方把 `books`
   * 传错了，而是这份来源文件本身没有可映射的字段。返回同一个 `SOURCE_FORMAT_NOT_CONVERTED`
   * 码让 UI 能直接说"已保存原件、尚未转换、不能激活"，而不是让激活悄悄返回零命中
   * ——零命中与"这本书没有关键词"在结果里长得一模一样。
   */
  SOURCE_FORMAT_NOT_CONVERTED: 'SOURCE_FORMAT_NOT_CONVERTED',
})

/**
 * `result.warnings` 里会用到的稳定告警码。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const ACTIVATE_WARNING_CODES = Object.freeze({
  /** 字段目录不可读，常量已降级为与源码同值的字面量。 */
  FIELD_CATALOG_UNAVAILABLE: 'FIELD_CATALOG_UNAVAILABLE',
  /** 未给 `random`，已用 `seed` 派生可复现的种子流。 */
  RANDOM_SEEDED: 'RANDOM_SEEDED',
  /** 未给 `budget.maxContext`，预算按 `world_info_budget` 的绝对值解释。 */
  MAX_CONTEXT_MISSING: 'MAX_CONTEXT_MISSING',
  /** 单条正文为空，不入选（源码 5088-5091 在组装阶段跳过，本模块提前拒绝）。 */
  EMPTY_CONTENT: 'EMPTY_CONTENT',
  /** 达到 `maxRecursionSteps` 硬上限，强制结束递归（插件新增保护，见 `recursion.limitSource`）。 */
  RECURSION_STEP_LIMIT: 'RECURSION_STEP_LIMIT',
  /** 同一设定已由上下文编译器注入，按 `objectId + section + digest` 去重（第 7.6 节）。 */
  SETTING_DEDUPE: 'SETTING_DEDUPE',
  /** 条目与已确认设定冲突，默认不入选，等待作者裁决（第 7.6 节）。 */
  SETTING_CONFLICT: 'SETTING_CONFLICT',
  /** `bookId` 缺失，已用 `book.name` 兜底。 */
  BOOK_ID_DERIVED_FROM_NAME: 'BOOK_ID_DERIVED_FROM_NAME',
  /**
   * 有条目配了 `characterFilter.names`，但调用方只给了显示名、没给头像键。
   *
   * 酒馆的 `characterFilter.names` 存的是**头像文件名基名**
   * （`world-info.js:1411` 写入、`:4705` 比对，值来自 `getCharaFilename()`）。
   * 用显示名去比对可能误过滤或漏过滤；调用方提供 `context.characterKey` 即可消除
   * 这个偏差，因此这里把它报出来而不是静默降级。
   */
  CHARACTER_KEY_MISSING: 'CHARACTER_KEY_MISSING',
  /**
   * 本轮**确实按显示名做了降级比对**，且有条目因此被判定（审计 B-01）。
   *
   * {@link CHARACTER_KEY_MISSING} 说的是「这个偏差可能存在」；本码说的是「它已经发生了，
   * 而且影响了这些条目」—— 两者都要有，因为前者在一条名字对得上的书上是噪音，后者才是
   * 作者能据以行动的事实。受影响的条目在 `result.characterFilter.affectedEntries` 里逐条点名，
   * 排除掉的在 `filteredEntries` 里。**降级比对的结果绝不会静默**：`character_filtered`
   * 这条排除理由旁边永远有一条降级说明。
   */
  CHARACTER_FILTER_DEGRADED: 'CHARACTER_FILTER_DEGRADED',
  /**
   * `world_info_overflow_alert` 为真且预算已用尽。
   *
   * 这个设置此前**被解析但从未被读取**——审计把它记为死设置。酒馆在预算溢出时弹
   * 提示（`world-info.js:4569`）；本模块把它落成一条告警，这是本插件实际拥有的通道。
   */
  WORLD_INFO_OVERFLOW: 'WORLD_INFO_OVERFLOW',
})

/**
 * `excluded[].reason` 的稳定取值。测试断言这些码，不断言中文散文。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const EXCLUSION_REASONS = Object.freeze({
  /** 已在本轮更早的扫描里判定过（源码 4685）。 */
  ALREADY_PROCESSED: 'already_processed',
  /** `disable === true`（源码 4689-4692）。 */
  DISABLED: 'disabled',
  /** `triggers` 非空且不含当前生成类型（源码 4695-4701）。 */
  TRIGGER_NOT_MATCHED: 'trigger_not_matched',
  /** `characterFilter.names` 判定排除（源码 4704-4712）。 */
  CHARACTER_FILTERED: 'character_filtered',
  /** `characterFilter.tags` 判定排除（源码 4714-4731）。 */
  TAG_FILTERED: 'tag_filtered',
  /** 被 delay 压制（源码 4737-4740）。 */
  DELAY: 'delay',
  /** 被 cooldown 压制且不处于 sticky（源码 4742-4745）。 */
  COOLDOWN: 'cooldown',
  /** `delayUntilRecursion` 但当前不是递归轮（源码 4748-4751）。 */
  DELAY_UNTIL_RECURSION: 'delay_until_recursion',
  /** 递归层级还没轮到该条目（源码 4753-4756）。 */
  DELAY_UNTIL_RECURSION_LEVEL: 'delay_until_recursion_level',
  /** 递归轮里被 `excludeRecursion` 排除（源码 4758-4761）。 */
  EXCLUDE_RECURSION: 'exclude_recursion',
  /** 命中 `@@dont_activate`（源码 4769-4772）。 */
  DECORATOR_DONT_ACTIVATE: 'decorator_dont_activate',
  /** `key` 为空数组或非数组（源码 4793-4796）。 */
  NO_KEYS: 'no_keys',
  /** 主关键词一个都没命中（源码 4807-4810）。 */
  PRIMARY_KEY_MISS: 'primary_key_miss',
  /** 辅助关键词逻辑不满足（源码 4869-4872）。 */
  SECONDARY_KEY_MISS: 'secondary_key_miss',
  /** 组内落选（源码 5200-5206、5233、5245、5253、5288-5297）。 */
  GROUP_LOSER: 'group_loser',
  /** 概率未通过（源码 4928、4933-4936）。 */
  PROBABILITY_FAILED: 'probability_failed',
  /** 超预算被丢弃（源码 4902-4907、4942-4954）。 */
  BUDGET_DROP: 'budget_drop',
  /** 正文为空（源码 5088-5091；本模块提前拒绝）。 */
  EMPTY_CONTENT: 'empty_content',
  /** 小说模式：条目不适用于当前卷（第 7.3 节）。 */
  BOUNDARY_FUTURE_VOLUME: 'boundary_future_volume',
  /** 小说模式：POV 尚不知道该真相（第 7.3 节）。 */
  BOUNDARY_UNKNOWN_TO_POV: 'boundary_unknown_to_pov',
  /** 小说模式：未采纳候选默认不进扫描集合（第 7.3 节）。 */
  BOUNDARY_UNADOPTED: 'boundary_unadopted',
  /** 小说模式：候选存在但未确认。 */
  BOUNDARY_UNCONFIRMED: 'boundary_unconfirmed',
  /** 与已确认设定冲突，默认不入选（第 7.6 节）。 */
  SETTING_CONFLICT: 'setting_conflict',
  /** 同一设定已由编译器注入，去重落选（第 7.6 节）。 */
  SETTING_DEDUPE: 'setting_dedupe',
  /** 书级启停：不在本次绑定的作用域集合里。 */
  SCOPE_EXCLUDED: 'scope_excluded',
})

/**
 * `trace[]` 的稳定阶段名（第 7.4 节要求「每阶段前后的集合」）。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const TRACE_PHASES = Object.freeze({
  INIT: 'init',
  SCOPE: 'scan_scope',
  TIMED_EFFECTS: 'timed_effects',
  LOOP_COLLECT: 'loop_collect',
  LOOP_ORDER: 'loop_order',
  LOOP_GROUPS: 'loop_groups',
  LOOP_PROBABILITY: 'loop_probability',
  LOOP_BUDGET: 'loop_budget',
  LOOP_RECURSION: 'loop_recursion',
  LOOP_STATE: 'loop_state',
  COMMIT: 'commit',
})

/** 时间效果类型，逐字照抄 `world-info.js:502-506` 的 `#buffer` 键。 */
export const TIMED_EFFECT_TYPES = Object.freeze(['sticky', 'cooldown', 'delay'])

/**
 * 插件新增的递归硬上限。
 *
 * 源码的循环终止条件依赖「每轮至少产出一个**新**条目」这一不变式
 * （`successfulNewEntriesForRecursion` 只含未激活条目，4978-4981），因此
 * A→B→A 这类环会因「已激活跳过」（4685）自然退出。但
 * `world_info_max_recursion_steps` 默认 0 = 不限（942），内容链很长时没有天花板。
 * 本模块默认取该值作为**兜底**，并在 `recursion.limitSource` 里说明它来自哪里。
 *
 * @type {number}
 */
export const DEFAULT_MAX_RECURSION_STEPS = 100

/**
 * 递归缓冲的字符上限（插件新增）。源码的 `#recurseBuffer` 只增不减
 * （`addRecurse` 只 push，372-374），长链会线性增长。超出即截断并记 trace。
 *
 * @type {number}
 */
export const DEFAULT_MAX_RECURSE_BUFFER_CHARS = 200000

// --------------------------------------------------------------------------
// 目录读取
// --------------------------------------------------------------------------

/** 目录读取失败后置位，供 `warnings` 回报。 */
let catalogUnavailable = false

/**
 * 目录当前是否不可用。`activate` 用它决定要不要报 `FIELD_CATALOG_UNAVAILABLE`。
 * @returns {boolean} 不可用返回 `true`。
 */
export function isCatalogUnavailable() {
  return catalogUnavailable
}

/**
 * 从字段目录读一个常量，失败时降级为源码同值字面量。
 *
 * 目录的 `constants` 是**对象数组**（每项 `{path, default, source, line, ...}`），
 * 不是键值表；也容忍将来改成键值表的形状。
 *
 * @param {string} name - 常量名，逐字符照抄源码（例如 `MAX_SCAN_DEPTH`）。
 * @returns {unknown} 常量值；目录与降级表都没有时返回 `undefined`。
 */
export function tavernConstant(name) {
  try {
    const constants = (loadCatalogImpl ?? realLoadCatalog)('worldbook').constants
    if (Array.isArray(constants)) {
      const found = constants.find((item) => item && item.path === name)
      // 目录里的 `default` 是**源码字面量的文本形式**（例如 "1000"、"true"），
      // 不是 JSON 值；直接返回会让 `Number` 比较静默走偏，所以在这里归一。
      if (found) return coerceCatalogDefault(found.default)
    } else if (constants && typeof constants === 'object' && name in constants) {
      return coerceCatalogDefault(constants[name])
    }
  } catch {
    catalogUnavailable = true
  }
  return TAVERN_CONSTANT_FALLBACKS[name]
}

/**
 * 把目录里的 `default` 文本归一成可比较的值。
 *
 * 目录由前置任务从源码文本提取，数值与布尔一律是字符串（`"1000"`、`"true"`）；
 * 枚举文本（`"character_first(1)"`）**不做猜测**，原样返回。
 *
 * @param {unknown} value - 目录里的默认值。
 * @returns {unknown} 归一后的值。
 */
function coerceCatalogDefault(value) {
  if (typeof value !== 'string') return value
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10)
  if (/^-?\d+\.\d+$/.test(value)) return Number.parseFloat(value)
  if (value === 'true') return true
  if (value === 'false') return false
  return value
}

/**
 * 读一个**数字**常量。
 * @param {string} name - 常量名。
 * @param {number} fallback - 目录与降级表都缺时的最终回退。
 * @returns {number} 数值常量。
 */
function constantNumber(name, fallback) {
  const value = tavernConstant(name)
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : fallback
}

/**
 * 读一个**布尔**常量。
 * @param {string} name - 常量名。
 * @param {boolean} fallback - 目录与降级表都缺时的最终回退。
 * @returns {boolean} 布尔常量。
 */
function constantBoolean(name, fallback) {
  const value = tavernConstant(name)
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/**
 * 目录加载器。默认是 `field-catalog` 的真实实现；测试可换成桩件来验证降级路径。
 *
 * 之所以留成可替换的引用而不是直接调 `loadCatalog`，是为了让「目录不可读 → 常量
 * 降级 + `FIELD_CATALOG_UNAVAILABLE`」这条路径**可被测试**，而不是只能靠删文件来碰运气。
 *
 * @type {(area: string) => object}
 */
let loadCatalogImpl = null

/**
 * 注入目录加载器。
 *
 * @param {(area: string) => object|null} loader - 加载函数；传 `null` 恢复真实实现。
 * @returns {void}
 */
export function setCatalogLoader(loader) {
  loadCatalogImpl = typeof loader === 'function' ? loader : realLoadCatalog
  catalogUnavailable = false
  try {
    loadCatalogImpl('worldbook')
  } catch {
    catalogUnavailable = true
  }
}

/**
 * 用真实的 `field-catalog` 读一次世界书目录，确认它存在且可解析。
 *
 * 失败**不抛**：把 `FIELD_CATALOG_UNAVAILABLE` 记进模块级标志，所有常量退回
 * {@link TAVERN_CONSTANT_FALLBACKS} 里与源码同值的字面量。
 *
 * @returns {boolean} 目录可用返回 `true`。
 */
export function warmCatalog() {
  setCatalogLoader(null)
  return !catalogUnavailable
}

// 模块加载即预热；失败时常量走降级字面量，行为仍与源码同值。
warmCatalog()

// --------------------------------------------------------------------------
// 随机源
// --------------------------------------------------------------------------

/**
 * 把种子字符串散列成 32 位无符号整数（FNV-1a）。
 *
 * @param {string} seed - 种子文本。
 * @returns {number} 32 位无符号散列值。
 */
function hashSeed(seed) {
  let hash = 0x811c9dc5
  const text = String(seed)
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * 建立一条**可复现**的随机流。同一 seed 在同一调用序列下产出同一序列。
 *
 * 这是插件新增能力（第 7.5 节要求预览可复现、候选可重放），不是酒馆语义：
 * 酒馆直接用 `Math.random()`（4922、5334），本模块**从不**直接调用它。
 *
 * 实现是 mulberry32，够快够稳，且不依赖任何外部依赖。
 *
 * @param {string|number} [seed] - 种子；缺省 `0`。
 * @returns {() => number} 返回 `[0,1)` 的函数，签名与 `Math.random` 一致。
 */
export function createSeededRandom(seed = 0) {
  let state = hashSeed(seed) >>> 0
  return function seededRandom() {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 建立一条**可记录**的随机流，用于 trace 回放。
 *
 * @param {() => number} source - 底层随机源。
 * @returns {{next: () => number, draws: number[]}} `next()` 取值并记账。
 */
export function createRecordingRandom(source) {
  const draws = []
  return {
    draws,
    next() {
      const value = source()
      draws.push(value)
      return value
    },
  }
}

// --------------------------------------------------------------------------
// 稳定标识与条目规范化
// --------------------------------------------------------------------------

/**
 * 条目的**稳定键**：`bookId + entryId`（第 7.2 / 7.4 节）。
 *
 * 酒馆源码的去重键是 `` `${entry.world}.${entry.uid}` ``（4685、4956），
 * `uid` 只在所属书内解释；本模块把书标识换成插件内稳定的 `bookId`，语义相同、
 * 但两本都从 uid 0 开始的书不会互相覆盖。
 *
 * @param {string} bookId - 插件内稳定的书标识。
 * @param {number|string} entryId - 书内条目 ID（对应酒馆 `uid`）。
 * @returns {string} 形如 `bookId::entryId` 的稳定键。
 */
export function entryKey(bookId, entryId) {
  return `${bookId}::${entryId}`
}

/**
 * 从条目对象里取书内条目 ID。
 *
 * 优先级：`entryId`（插件规范化名）→ `uid`（酒馆内部名，`world-info.js:4065`）→ `id`
 * （CharacterBook 顶层名，`spec-v2.d.ts:33`）→ 数组下标由调用方补。
 *
 * @param {object} entry - 条目对象。
 * @param {number|string} fallback - 三者都缺时的兜底 ID。
 * @returns {number|string} 书内条目 ID。
 */
export function entryIdOf(entry, fallback) {
  if (entry && entry.entryId !== undefined && entry.entryId !== null) return entry.entryId
  if (entry && entry.uid !== undefined && entry.uid !== null) return entry.uid
  if (entry && entry.id !== undefined && entry.id !== null) return entry.id
  return fallback
}

/**
 * 规范化一本书：建立稳定 `bookId`、条目键与排序。
 *
 * 副作用：**无**。入参不被修改，返回全新对象。
 *
 * @param {object} book - `{ bookId?, name?, scope?, entries }`。`entries` 可以是
 *   `uid→entry` 的对象映射（独立 world JSON）或数组（CharacterBook v2）。
 * @param {number} index - 书在 `books` 里的下标，用于兜底 ID。
 * @returns {{bookId: string, name: string, scope: string, entries: object[]}} 规范化结果。
 * @throws {Error} `entries` 形状非法时抛 `BOOK_ENTRIES_INVALID`。
 */
export function normalizeBook(book, index) {
  if (book === null || typeof book !== 'object') {
    throw activateError(ACTIVATE_ERROR_CODES.BOOK_ENTRIES_INVALID, `第 ${index} 本书不是对象`)
  }
  // raw-only 是**拒绝**，不是"零命中"。`importWorldbook` 对产不出可运行条目的来源
  // 会给出 `rawOnly: true` / `activationSupported: false`（见 worldbook-import.js），
  // 这份书没有关键词可扫：让它参与扫描只会得到"成功但什么都没有"，与"这本书本来
  // 就没有关键词"无从区分。所以在这里挡住，并把转换缺口一起报出来。
  if (book.rawOnly === true || book.activationSupported === false) {
    const gap = typeof book.conversionGap === 'string' && book.conversionGap !== ''
      ? book.conversionGap
      : '这条来源没有产出任何可运行条目'
    throw activateError(
      ACTIVATE_ERROR_CODES.SOURCE_FORMAT_NOT_CONVERTED,
      `第 ${index} 本书（bookId ${JSON.stringify(book.bookId ?? book.name ?? '')}，`
      + `sourceFormat ${JSON.stringify(book.sourceFormat ?? 'unknown')}）只能存档、不能激活：${gap}`,
    )
  }
  const raw = book.entries
  /** @type {{entry: object, id: number|string}[]} */
  let pairs = []
  if (Array.isArray(raw)) {
    pairs = raw.map((entry, i) => ({ entry, id: entryIdOf(entry, i) }))
  } else if (raw && typeof raw === 'object') {
    pairs = Object.entries(raw).map(([key, entry]) => ({ entry, id: entryIdOf(entry, key) }))
  } else {
    throw activateError(
      ACTIVATE_ERROR_CODES.BOOK_ENTRIES_INVALID,
      `第 ${index} 本书缺少 entries（独立 world JSON 是 uid→entry 对象，CharacterBook v2 是数组）`,
    )
  }
  const name = typeof book.name === 'string' ? book.name : ''
  let bookId = typeof book.bookId === 'string' && book.bookId ? book.bookId : ''
  if (!bookId && name) bookId = name
  if (!bookId) {
    throw activateError(
      ACTIVATE_ERROR_CODES.BOOK_ID_MISSING,
      `第 ${index} 本书既没有 bookId 也没有 name，无法建立稳定标识（第 7.2 节）`,
    )
  }
  return {
    bookId,
    name,
    scope: typeof book.scope === 'string' && book.scope ? book.scope : 'global',
    entries: pairs.map(({ entry, id }) => ({ ...entry, __entryId: id })),
  }
}

/**
 * 把条目规范化成扫描期内部形状，键名逐字符照抄酒馆内部名。
 *
 * 默认值全部来自字段目录的 `default` 列；`null` 型三态字段保持 `null`
 * （源码用 `?? 全局设置` 回退，269 / 347 / 5194）。
 *
 * @param {object} entry - 原条目（已带 `__entryId`）。
 * @param {string} bookId - 所属书的稳定标识。
 * @param {string} bookScope - 所属书的作用域标签。
 * @returns {object} 扫描期条目对象（含 `_plugin` 元数据）。
 */
export function normalizeEntry(entry, bookId, bookScope) {
  const entryId = entryIdOf(entry, entry.__entryId)
  const rawKey = entry.key
  const rawSecondary = entry.keysecondary
  return {
    uid: entryId,
    world: bookId,
    // 基础条目（world-info.js:4003-4014）
    key: Array.isArray(rawKey) ? rawKey : [],
    keysecondary: Array.isArray(rawSecondary) ? rawSecondary : [],
    comment: typeof entry.comment === 'string' ? entry.comment : '',
    content: typeof entry.content === 'string' ? entry.content : '',
    disable: entry.disable === true,
    constant: entry.constant === true,
    order: Number.isFinite(Number(entry.order)) ? Number(entry.order) : 100,
    // 匹配（4009-4034）
    selective: entry.selective !== false,
    selectiveLogic: entry.selectiveLogic ?? SELECTIVE_LOGIC.AND_ANY,
    caseSensitive: entry.caseSensitive ?? null,
    matchWholeWords: entry.matchWholeWords ?? null,
    scanDepth: entry.scanDepth ?? null,
    matchPersonaDescription: entry.matchPersonaDescription === true,
    matchCharacterDescription: entry.matchCharacterDescription === true,
    matchCharacterPersonality: entry.matchCharacterPersonality === true,
    matchCharacterDepthPrompt: entry.matchCharacterDepthPrompt === true,
    matchScenario: entry.matchScenario === true,
    matchCreatorNotes: entry.matchCreatorNotes === true,
    characterFilter: entry.characterFilter ?? null,
    // 位置（4013-4028）
    position: entry.position ?? WORLD_INFO_POSITION.before,
    depth: entry.depth ?? null,
    role: entry.role ?? null,
    outletName: typeof entry.outletName === 'string' ? entry.outletName : '',
    // 递归（4016-4024）
    excludeRecursion: entry.excludeRecursion === true,
    preventRecursion: entry.preventRecursion === true,
    delayUntilRecursion: entry.delayUntilRecursion ?? false,
    // 概率与组（4025-4035）
    useProbability: entry.useProbability !== false,
    probability: Number.isFinite(Number(entry.probability)) ? Number(entry.probability) : 100,
    group: typeof entry.group === 'string' ? entry.group : '',
    groupWeight: Number.isFinite(Number(entry.groupWeight)) ? Number(entry.groupWeight) : null,
    groupOverride: entry.groupOverride === true,
    useGroupScoring: entry.useGroupScoring ?? null,
    // 时间效果（4038-4040）
    sticky: entry.sticky ?? null,
    cooldown: entry.cooldown ?? null,
    delay: entry.delay ?? null,
    // 特殊能力（4036-4044、4015）
    automationId: typeof entry.automationId === 'string' ? entry.automationId : '',
    triggers: Array.isArray(entry.triggers) ? entry.triggers : [],
    vectorized: entry.vectorized === true,
    ignoreBudget: entry.ignoreBudget === true,
    vector: entry.vector === undefined ? null : entry.vector,
    // 插件字段（与酒馆字段分开）
    boundary: entry.boundary && typeof entry.boundary === 'object' ? entry.boundary : null,
    _plugin: {
      key: entryKey(bookId, entryId),
      bookId,
      entryId,
      scope: typeof entry._plugin?.scope === 'string' ? entry._plugin.scope : bookScope,
      positionName: POSITION_NAME_BY_VALUE[entry.position ?? WORLD_INFO_POSITION.before] ?? 'before',
      /** 多个命中理由都保留（第 7.4 / 7.6 节）。 */
      reasons: [],
      settingIdentity: entry.settingIdentity && typeof entry.settingIdentity === 'object' ? entry.settingIdentity : null,
      conflictsWith: Array.isArray(entry.conflictsWith) ? entry.conflictsWith : [],
    },
  }
}

// --------------------------------------------------------------------------
// 装饰器
// --------------------------------------------------------------------------
//
// `parseDecorators` 已迁到 `compat/worldbook-decorators.js` 并在本模块顶部**再导出**
// （审计 B-02）：导入器的「内容就绪度」必须与激活器用同一份判据，否则摘要与实跑会给出
// 相反的结论。本模块保留同名导出，调用方与既有测试的 import 路径不变。
//
// 本模块内部按顺序用到的两个装饰器写法来自该模块的常量：
//   - {@link DECORATOR_ACTIVATE}     → 源码 4763-4767，直接激活；
//   - {@link DECORATOR_DONT_ACTIVATE} → 源码 4769-4772，直接排除。

// --------------------------------------------------------------------------
// 排序
// --------------------------------------------------------------------------

/**
 * 条目排序：`world-info.js:88` 的 `sortFn = (a,b) => b.order - a.order`（order 越大越靠前）。
 *
 * **有意偏差（已被测试固定）**：同 order 时源码不再比较，靠 `Array.prototype.sort`
 * 的稳定性保持 `getSortedEntries` 的拼接顺序；本模块补一个 `uid` 升序末键，使顺序不
 * 依赖上游数组的构造顺序。源码 2160-2161 是**编辑器** `sortWorldInfoEntries` 的末键，
 * 不是扫描期 `sortFn`。该行为由 `tests/compat-worldbook-activate.test.js:1140` 固定，
 * 见 `docs/compat-matrix.md` 的「顺序」一行。
 *
 * @param {object} a - 条目。
 * @param {object} b - 条目。
 * @returns {number} 比较结果。
 */
export function sortFn(a, b) {
  const byOrder = b.order - a.order
  if (byOrder) return byOrder
  // 末键必须**恒返回一个数**：`a.uid - b.uid` 在 `uid` 不是数字时是 `NaN`，
  // 而 `NaN` 既不小于也不大于 0——比较器返回它就不再是全序，`sort` 的结果随实现
  // 而定（V8 在元素较多时还会抛 `RangeError`）。`uid` 确实可能是字符串：对象形状的
  // `entries` 里条目缺 `uid` 时，兜底 ID 就是那个 JSON 键（`normalizeBook` 的对象分支）。
  // 数字 `uid` 走原来的数值比较，逐位不变；其余一律按字符串比较，保证顺序确定。
  const aNumeric = typeof a.uid === 'number'
  const bNumeric = typeof b.uid === 'number'
  if (aNumeric && bNumeric) return a.uid - b.uid
  return String(a.uid) < String(b.uid) ? -1 : String(a.uid) > String(b.uid) ? 1 : 0
}

/**
 * 按插入策略合并各作用域的条目，逐行复刻 `getSortedEntries`（4478-4532）。
 *
 * 源码顺序：`chatLore` → `personaLore` → 按 `world_info_character_strategy`
 * 合并的 `characterLore` / `globalLore`（4496-4513）。**同一个条目经多个作用域
 * 进入时按 `${world}.${uid}` 去重**（4685、4956 的去重键），并保留全部排序来源。
 *
 * @param {{bookId: string, name: string, scope: string, entries: object[]}[]} books - 规范化后的书。
 * @param {number} strategy - `world_info_character_strategy` 取值。
 * @returns {{entries: object[], scopes: Record<string, string[]>}} 有序条目与来源记录。
 */
export function sortEntriesByScope(books, strategy) {
  const byScope = { chat: [], persona: [], character: [], global: [] }
  for (const book of books) {
    const bucket = byScope[book.scope] ?? byScope.global
    for (const entry of book.entries) {
      bucket.push(normalizeEntry(entry, book.bookId, book.scope))
    }
  }
  const evenly = (a, b) => [...a].sort(sortFn).concat([...b].sort(sortFn))
  let merged
  switch (Number(strategy)) {
    case 0:
      merged = [...byScope.global, ...byScope.character].sort(sortFn)
      break
    case 2:
      merged = [...byScope.global.sort(sortFn), ...byScope.character.sort(sortFn)]
      break
    case 1:
    default:
      merged = [...byScope.character.sort(sortFn), ...byScope.global.sort(sortFn)]
      break
  }
  const ordered = [
    ...byScope.chat.sort(sortFn),
    ...byScope.persona.sort(sortFn),
    ...merged,
  ]
  const scopes = {}
  const deduped = []
  for (const entry of ordered) {
    const key = entry._plugin.key
    if (!scopes[key]) {
      scopes[key] = []
      deduped.push(entry)
    }
    // 同一本书经多个作用域进入：条目只留一份，但排序来源全部记录（第 7.4 节）。
    if (!scopes[key].includes(entry._plugin.scope)) scopes[key].push(entry._plugin.scope)
  }
  return { entries: deduped, scopes }
}

// --------------------------------------------------------------------------
// 扫描输入（第 7.3 节）
// --------------------------------------------------------------------------

/**
 * 小说模式的扫描来源 id 与**稳定顺序**（第 7.3 节）。
 *
 * 顺序即数组顺序，`compileScanInput` 按它拼接；每类来源有独立启用开关。
 *
 * @type {readonly string[]}
 */
export const NOVEL_SCAN_SOURCES = Object.freeze([
  'chapterTask',
  'pov',
  'sceneCharacters',
  'location',
  'confirmedFacts',
  'recentSegments',
  'designFields',
])

/**
 * 各扫描来源的缺省启用状态。
 *
 * `tavern` 模式的对应项来自源码 299-316 的六个 `match*` 开关（默认全 `false`）
 * 与 `world_info_include_names`（默认 `true`，926）。
 *
 * @type {Readonly<Record<string, boolean>>}
 */
export const DEFAULT_NOVEL_SOURCE_ENABLED = Object.freeze({
  chapterTask: true,
  pov: true,
  sceneCharacters: true,
  location: true,
  confirmedFacts: true,
  recentSegments: true,
  designFields: true,
})

/**
 * 构造 `tavern` 模式的扫描缓冲，复刻 `WorldInfoBuffer` 的深度语义。
 *
 * 深度计数照抄源码：`#depthBuffer[0]` 是**最近一条**消息（250-260），
 * `messages` 必须是**倒序**（最近在前，与 `checkWorldInfo(chat, ...)` 的约定一致，
 * 4589-4590）。`world_info_include_names`（926）为真时把发言者名字并进每条消息。
 *
 * @param {object[]} messages - `{role?, name?, content?, is_user?, index?, generationType?}[]`，**倒序**。
 * @param {object} settings - `{includeNames, caseSensitive}` 等。
 * @returns {{depthBuffer: string[], globalScanData: object, messageCount: number, unit: string}} 扫描缓冲。
 */
export function buildTavernScanBuffer(messages, settings = {}) {
  const includeNames = settings.includeNames !== false
  const list = Array.isArray(messages) ? messages : []
  const depthBuffer = list.map((message) => {
    const content = typeof message?.content === 'string'
      ? message.content
      : (typeof message?.mes === 'string' ? message.mes : '')
    const name = typeof message?.name === 'string' ? message.name : ''
    const text = includeNames && name ? `${name}: ${content}` : content
    return text.trim()
  })
  return {
    depthBuffer,
    globalScanData: settings.globalScanData ?? {},
    messageCount: list.length,
    unit: 'chat_message',
  }
}

/**
 * 构造 `novel` 模式的扫描缓冲（第 7.3 节）。
 *
 * 结构化 `NovelActivationContext` 的每一类来源按 {@link NOVEL_SCAN_SOURCES} 的
 * 稳定顺序拼接；`sources[id].enabled === false` 的来源整段不参与扫描。
 * `recentSegments` 对应酒馆的深度缓冲：**倒序**（最近一段在前），深度按段数计。
 *
 * @param {object} context - 小说激活上下文。
 * @param {object} [options] - `{sources, scanDepth, globalScanData}`。
 * @returns {{depthBuffer: string[], globalScanData: object, messageCount: number, unit: string,
 *   sources: {id: string, label: string, enabled: boolean, text: string, chars: number}[]}} 扫描缓冲。
 */
export function buildNovelScanBuffer(context, options = {}) {
  const enabled = { ...DEFAULT_NOVEL_SOURCE_ENABLED }
  if (options.sources && typeof options.sources === 'object') {
    for (const [id, value] of Object.entries(options.sources)) {
      if (id in enabled) enabled[id] = value !== false
    }
  }
  const segments = Array.isArray(context?.recentSegments) ? context.recentSegments : []
  const reversed = enabled.recentSegments?[...segments].reverse():[]
  const depth = Number.isFinite(Number(options.scanDepth)) ? Number(options.scanDepth) : null
  const windowed = depth === null ? reversed : reversed.slice(0, Math.max(0, depth))

  const texts = {
    chapterTask: stringifySource(context?.chapterTask),
    pov: stringifySource(context?.pov),
    sceneCharacters: joinList(context?.sceneCharacters),
    location: stringifySource(context?.location),
    confirmedFacts: joinList(context?.confirmedFacts),
    recentSegments: windowed
      .map((segment) => (typeof segment === 'string' ? segment : String(segment?.text ?? '')))
      .join('\n'),
    designFields: joinList(context?.designFields),
  }
  const sources = NOVEL_SCAN_SOURCES.map((id) => ({
    id,
    label: id,
    enabled: enabled[id],
    text: enabled[id] ? texts[id] : '',
    chars: enabled[id] ? texts[id].length : 0,
  }))
  // `recentSegments` 对应酒馆的深度缓冲，按段数计深度；其余来源对应酒馆的
  // `#globalScanData`（源码 299-316 的六个 match* 开关），不随深度收缩。
  // 两者在 `getScanText` 里按「深度缓冲 → 全局源」的顺序拼接，与源码一致。
  const contextSources = NOVEL_SCAN_SOURCES
    .filter((id) => id !== 'recentSegments')
    .map((id) => (enabled[id] ? texts[id] : ''))
    .filter(Boolean)
    .join('\n')
  return {
    depthBuffer: reversed.map((segment) => (typeof segment === 'string' ? segment : String(segment?.text ?? '')).trim()),
    globalScanData: {
      personaDescription: context?.personaDescription ?? '',
      characterDescription: context?.characterDescription ?? '',
      characterPersonality: context?.characterPersonality ?? '',
      characterDepthPrompt: context?.characterDepthPrompt ?? '',
      scenario: context?.scenario ?? '',
      creatorNotes: context?.creatorNotes ?? '',
      ...(options.globalScanData ?? {}),
    },
    contextSources,
    messageCount: reversed.length,
    unit: 'adopted_chapter_step',
    sources,
  }
}

/**
 * 编译扫描输入，按 `mode` 分派到两种构造器（第 7.3 节）。
 *
 * @param {'novel'|'tavern'} mode - 上下文模式。
 * @param {object} context - `tavern` 模式是 `{messages, ...}`；`novel` 模式是 `NovelActivationContext`。
 * @param {object} [options] - `{scanDepth, sources, globalScanData, includeNames}`。
 * @returns {{depthBuffer: string[], globalScanData: object, messageCount: number, unit: string,
 *   sources?: object[], mode: string}} 扫描缓冲，带 `mode` 标签。
 * @throws {Error} `mode` 未知时抛 `MODE_UNKNOWN`。
 */
export function compileScanInput(mode, context, options = {}) {
  if (mode === ACTIVATION_MODE.TAVERN) {
    const buffer = buildTavernScanBuffer(context?.messages, {
      includeNames: options.includeNames,
      globalScanData: options.globalScanData,
    })
    return { ...buffer, mode }
  }
  if (mode === ACTIVATION_MODE.NOVEL) {
    const buffer = buildNovelScanBuffer(context, options)
    return { ...buffer, mode }
  }
  throw activateError(ACTIVATE_ERROR_CODES.MODE_UNKNOWN, `未知的上下文模式：${String(mode)}`)
}

/**
 * 把任意来源压成一行可扫描文本。
 * @param {unknown} value - 来源值。
 * @returns {string} 文本。
 */
function stringifySource(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return joinList(value)
  if (typeof value === 'object') {
    return Object.entries(value)
      .filter(([, item]) => item !== null && item !== undefined && item !== '')
      .map(([key, item]) => `${key}: ${Array.isArray(item) ? item.join('、') : item}`)
      .join('\n')
  }
  return String(value)
}

/**
 * 把列表拼成换行分隔文本。
 * @param {unknown} value - 列表或单值。
 * @returns {string} 文本。
 */
function joinList(value) {
  if (value === null || value === undefined) return ''
  if (Array.isArray(value)) return value.map((item) => stringifySource(item)).filter(Boolean).join('\n')
  return stringifySource(value)
}

// --------------------------------------------------------------------------
// 文本匹配（WorldInfoBuffer.matchKeys 的纯函数版本）
// --------------------------------------------------------------------------

/**
 * 把关键词解析成正则，逐行复刻 `world-info.js:2821-2846` 的 `parseRegexFromString`。
 *
 * 酒馆**没有**独立的 `useRegex` 字段：正则能力由关键词字符串本身承载，
 * 命中即 `test` 并**覆盖其它所有匹配选项**（339-342）。
 *
 * 三个容易漏掉的判据（缺一个就会把普通关键词误当正则）：
 * 1. 模式用**懒量词** `([\w\W]+?)`，flag 只认 `[gimsuy]`，外层正则**不带** `i`（2823）；
 * 2. 模式里出现**未转义的 `/`** 时一律返回 `null`（2833-2835）——酒馆靠这条让
 *    `/策略/对抗/` 这类关键词继续走普通子串匹配，而不是被当成「策略或对抗」的正则；
 * 3. `replace('\\/', '/')` 只替换**第一个** `\/`（2838，字符串参数而非正则）。
 *
 * @param {string} input - 关键词。
 * @returns {RegExp|null} 正则对象；不是合法 `/pattern/flags` 时返回 `null`。
 */
export function parseRegexFromString(input) {
  if (typeof input !== 'string') return null
  const match = input.match(/^\/([\w\W]+?)\/([gimsuy]*)$/)
  if (!match) return null
  const flags = match[2]
  let pattern = match[1]
  // 2833-2835：模式里有未转义的 `/` 就判定「不是正则」。
  if (pattern.match(/(^|[^\\])\//)) return null
  // 2838：与源码一致，只替换第一个 `\/`。
  pattern = pattern.replace('\\/', '/')
  try {
    return new RegExp(pattern, flags)
  } catch {
    return null
  }
}

/**
 * 转义正则元字符。
 * @param {string} text - 原文。
 * @returns {string} 转义后的文本。
 */
function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 关键词匹配，逐行复刻 `world-info.js:337-366` 的 `WorldInfoBuffer.matchKeys`。
 *
 * 顺序：正则字面量优先（339-342）→ 大小写转换（345-346，条目 `caseSensitive`
 * 缺省回退 `world_info_case_sensitive`，269）→ 整词匹配（347-360，条目
 * `matchWholeWords` 缺省回退全局，347；**仅当关键词为单字时才加词边界**，
 * 多词关键词直接子串匹配）→ 普通子串匹配（362）。
 *
 * @param {string} haystack - 被扫描文本。
 * @param {string} needle - 关键词（已 trim）。
 * @param {object} entry - 扫描期条目（读 `caseSensitive` / `matchWholeWords`）。
 * @param {{caseSensitive?: boolean, matchWholeWords?: boolean}} globals - 全局回退。
 * @returns {boolean} 命中返回 `true`。
 */
export function matchKeys(haystack, needle, entry, globals = {}) {
  if (typeof haystack !== 'string' || typeof needle !== 'string') return false
  const keyRegex = parseRegexFromString(needle)
  if (keyRegex) return keyRegex.test(haystack)

  const caseSensitive = entry?.caseSensitive ?? globals.caseSensitive ?? false
  const transform = (text) => (caseSensitive ? text : text.toLowerCase())
  const hay = transform(haystack)
  const needleText = transform(needle)
  const matchWholeWords = entry?.matchWholeWords ?? globals.matchWholeWords ?? false

  if (matchWholeWords) {
    const words = needleText.split(/\s+/)
    if (words.length > 1) return hay.includes(needleText)
    const regex = new RegExp(`(?:^|\\W)(${escapeRegex(needleText)})(?:$|\\W)`)
    if (regex.test(hay)) return true
    return false
  }
  return hay.includes(needleText)
}

/**
 * 取一个条目的组内匹配评分，逐行复刻 `world-info.js:428-473` 的 `getScore`。
 *
 * @param {string} text - 该条目的扫描文本（`buffer.get(entry, scanState)` 的结果）。
 * @param {object} entry - 扫描期条目。
 * @param {{caseSensitive?: boolean, matchWholeWords?: boolean}} globals - 全局回退。
 * @returns {number} 命中关键词数；主关键词为空时恒为 0（456-458）。
 */
export function getScore(text, entry, globals = {}) {
  let numberOfPrimaryKeys = 0
  let numberOfSecondaryKeys = 0
  let primaryScore = 0
  let secondaryScore = 0
  if (Array.isArray(entry.key)) {
    numberOfPrimaryKeys = entry.key.length
    for (const key of entry.key) {
      if (matchKeys(text, key, entry, globals)) primaryScore += 1
    }
  }
  if (Array.isArray(entry.keysecondary)) {
    numberOfSecondaryKeys = entry.keysecondary.length
    for (const key of entry.keysecondary) {
      if (matchKeys(text, key, entry, globals)) secondaryScore += 1
    }
  }
  if (!numberOfPrimaryKeys) return 0
  if (numberOfSecondaryKeys > 0) {
    switch (entry.selectiveLogic) {
      case SELECTIVE_LOGIC.AND_ANY:
        return primaryScore + secondaryScore
      case SELECTIVE_LOGIC.AND_ALL:
        return secondaryScore === numberOfSecondaryKeys ? primaryScore + secondaryScore : primaryScore
      default:
        break
    }
  }
  return primaryScore
}

// --------------------------------------------------------------------------
// 扫描缓冲（WorldInfoBuffer.get 的纯函数版本）
// --------------------------------------------------------------------------

/**
 * 取一个条目当前可扫描的文本，逐行复刻 `world-info.js:279-328` 的 `get`。
 *
 * 关键语义：
 * - `depth = entry.scanDepth ?? 当前深度`（280）；`depth <= startDepth` 返回空串（281-283）；
 *   负值报错返回空串（285-288）；超 `MAX_SCAN_DEPTH` 截断（290-293）。
 * - 全局扫描源按**固定顺序**追加：persona → character description → personality →
 *   depth prompt → scenario → creator notes（299-316）。
 * - `injectBuffer` 追加在全局源之后（318-320）。
 * - `recurseBuffer` 在 `MIN_ACTIVATIONS` 轮**不参与**（322-325）——这是「最小激活
 *   外扩时不看递归缓冲」的源码依据。
 * - **深度短路**（281-283）：酒馆模式的 `#startDepth` 恒为 0（233），`depth <= 0`
 *   时源码连全局源一起丢掉；小说模式例外，见函数内注释。
 *
 * @param {object} entry - 扫描期条目。
 * @param {number} scanState - 当前扫描状态。
 * @param {object} ctx - `{depthBuffer, globalScanData, startDepth, currentDepth, mode,
 *   recurseBuffer, injectBuffer, contextSources}`；`mode` 等于
 *   {@link ACTIVATION_MODE}.TAVERN 时才复刻源码的深度短路。
 * @param {{caseSensitive?: boolean, matchWholeWords?: boolean}} globals - 全局回退。
 * @returns {string} 扫描文本。
 */
export function getScanText(entry, scanState, ctx, globals = {}) {
  const maxScanDepth = constantNumber('MAX_SCAN_DEPTH', 1000)
  const startDepth = Number.isFinite(ctx.startDepth) ? ctx.startDepth : 0
  let depth = entry.scanDepth ?? ctx.currentDepth ?? 0
  // 281-283 的短路：窗口为空时源码**整条返回空串**，连全局源也不放进扫描文本。
  // `#startDepth` 恒为 0（233），所以条目的 `scanDepth: 0`、或
  // `world_info_depth + skew <= 0` 都会命中该分支，源码此时一个字符都不扫。
  // 只在调用方**声明了酒馆模式**时复刻它；见下方小说模式的偏差说明。
  if (depth <= startDepth && ctx.mode === ACTIVATION_MODE.TAVERN) return ''
  if (depth < 0) return ''
  if (depth > maxScanDepth) depth = maxScanDepth
  const JOINT = '\n'
  // 小说模式的**有意偏差**（第 7.3 节）：结构化来源（章节任务 / POV / 出场角色 /
  // 地点 / 已确认前情 / 设计字段）是全局的，深度窗口只约束 `recentSegments`。
  // 若在这里一并短路，没有近期段落时每条目都会报 `primary_key_miss`，即使章节任务
  // 明确含有关键词——世界书会因为与该条目无关的原因显得失效。早先的实现把这层偏差
  // 写成了「对任何模式都不短路」，于是酒馆模式在 `scanDepth: 0` 下也比源码多扫了
  // 全局源；现在按 `ctx.mode` 分流。
  const depthBuffer = Array.isArray(ctx.depthBuffer) ? ctx.depthBuffer : []
  const parts = depth > startDepth
    ? depthBuffer.slice(startDepth, depth).map((text) => (typeof text === 'string' ? text.trim() : ''))
    : []
  const globalScanData = ctx.globalScanData ?? {}
  if (entry.matchPersonaDescription && globalScanData.personaDescription) parts.push(globalScanData.personaDescription)
  if (entry.matchCharacterDescription && globalScanData.characterDescription) parts.push(globalScanData.characterDescription)
  if (entry.matchCharacterPersonality && globalScanData.characterPersonality) parts.push(globalScanData.characterPersonality)
  if (entry.matchCharacterDepthPrompt && globalScanData.characterDepthPrompt) parts.push(globalScanData.characterDepthPrompt)
  if (entry.matchScenario && globalScanData.scenario) parts.push(globalScanData.scenario)
  if (entry.matchCreatorNotes && globalScanData.creatorNotes) parts.push(globalScanData.creatorNotes)
  if (Array.isArray(ctx.injectBuffer) && ctx.injectBuffer.length > 0) parts.push(...ctx.injectBuffer)
  // 小说模式的结构化来源（插件新增，第 7.3 节）：顺序即 `NOVEL_SCAN_SOURCES` 的顺序。
  // 它们是**全局源**，与 `#globalScanData` 同类，不随深度窗口收缩。
  if (ctx.contextSources) parts.push(ctx.contextSources)
  if (Array.isArray(ctx.recurseBuffer) && ctx.recurseBuffer.length > 0 && scanState !== SCAN_STATE.MIN_ACTIVATIONS) {
    parts.push(...ctx.recurseBuffer)
  }
  return parts.join(JOINT)
}

// --------------------------------------------------------------------------
// 角色/标签过滤与知情边界过滤
// --------------------------------------------------------------------------

/**
 * 角色/标签过滤，逐行复刻 `world-info.js:4704-4731`。
 *
 * `filtered = isExclude ? included : !included`（4706、4723）。
 * 标签分支只在 `tagMapEntry` 是数组时生效（4720）——这是源码的行为，不是遗漏。
 *
 * **比对用头像键，不是显示名。** 源码比的是 `getCharaFilename()`（4705），它的值是
 * **角色卡头像文件名去掉扩展名**（`public/scripts/utils.js:1343-1348`），编辑器写入
 * `characterFilter.names` 用的也是同一形式（`world-info.js:1411`）。
 *
 * 本函数优先用 `ctx.characterKey`（头像基名）；只在它缺失时回落到 `ctx.characterName`
 * （宏环境的焦点角色显示名）。回落是**有意的降级**而不是等价：两者对同一个角色不是
 * 同一个字符串，因此调用方应当提供 `characterKey`，`activate()` 也会在只能用显示名
 * 时记一条告警，让这个偏差可见而不是静默误过滤。
 *
 * @param {object} entry - 扫描期条目。
 * @param {object} ctx - `{characterKey, characterName, characterTagKey, tagMap}`。
 * @returns {{filtered: boolean, reason: string|null}} 过滤结果与原因码。
 */
export function applyCharacterFilter(entry, ctx) {
  const filter = entry.characterFilter
  if (!filter || typeof filter !== 'object') return { filtered: false, reason: null }
  const isExclude = filter.isExclude === true
  if (Array.isArray(filter.names) && filter.names.length > 0) {
    // The avatar key when the caller has one; the display name only as a fallback.
    const identity = typeof ctx.characterKey === 'string' && ctx.characterKey !== ''
      ? ctx.characterKey
      : ctx.characterName
    const included = filter.names.includes(identity)
    if (isExclude ? included : !included) {
      return { filtered: true, reason: EXCLUSION_REASONS.CHARACTER_FILTERED }
    }
  }
  if (Array.isArray(filter.tags) && filter.tags.length > 0) {
    const tagMapEntry = ctx.tagMap?.[ctx.characterTagKey]
    if (Array.isArray(tagMapEntry)) {
      const included = tagMapEntry.some((tag) => filter.tags.includes(tag))
      if (isExclude ? included : !included) {
        return { filtered: true, reason: EXCLUSION_REASONS.TAG_FILTERED }
      }
    }
  }
  return { filtered: false, reason: null }
}

/**
 * 小说模式的**知情边界过滤**（第 7.3 节）。
 *
 * 必须在关键词匹配**之前**执行：否则未来卷情节、POV 未知的真相、未采纳候选
 * 会通过激活别的条目间接泄露。本函数只看条目的插件字段 `boundary`，不改酒馆语义。
 *
 * `boundary` 形状（插件新增）：
 * ```js
 * {
 *   volumeId: 'volume-03',        // 条目不早于该卷才可用
 *   requiresKnown: ['真相-主角身世'], // POV 必须知道的事实 id
 *   adopted: false,               // 是否已被采纳
 *   confirmed: false,             // 是否已确认
 * }
 * ```
 *
 * @param {object} entry - 扫描期条目。
 * @param {object} ctx - `{volumeId, knownFacts, adoptedCandidates, allowUnadopted, allowUnconfirmed}`。
 * @returns {{allowed: boolean, reason: string|null}} 是否允许进入扫描集合与原因码。
 */
export function applyKnowledgeBoundary(entry, ctx) {
  const boundary = entry.boundary
  if (!boundary || typeof boundary !== 'object') return { allowed: true, reason: null }

  if (boundary.volumeId && ctx.volumeId && String(boundary.volumeId) > String(ctx.volumeId)) {
    return { allowed: false, reason: EXCLUSION_REASONS.BOUNDARY_FUTURE_VOLUME }
  }

  const known = new Set(Array.isArray(ctx.knownFacts) ? ctx.knownFacts.map(String) : [])
  if (Array.isArray(boundary.requiresKnown)) {
    const missing = boundary.requiresKnown.some((fact) => !known.has(String(fact)))
    if (missing) return { allowed: false, reason: EXCLUSION_REASONS.BOUNDARY_UNKNOWN_TO_POV }
  }

  if (boundary.adopted === false && ctx.allowUnadopted !== true) {
    const allowed = new Set(Array.isArray(ctx.adoptedCandidates) ? ctx.adoptedCandidates.map(String) : [])
    const id = entry._plugin?.entryId ?? entry.uid
    if (!allowed.has(String(id)) && !allowed.has(entry._plugin?.key)) {
      return { allowed: false, reason: EXCLUSION_REASONS.BOUNDARY_UNADOPTED }
    }
  }

  if (boundary.confirmed === false && ctx.allowUnconfirmed !== true) {
    return { allowed: false, reason: EXCLUSION_REASONS.BOUNDARY_UNCONFIRMED }
  }

  return { allowed: true, reason: null }
}

// --------------------------------------------------------------------------
// 时间效果状态（WorldInfoTimedEffects 的纯函数版本）
// --------------------------------------------------------------------------

/**
 * 建立一份**空的**时效状态。
 *
 * `sticky` / `cooldown` 是持久化效果（源码 `chat_metadata.timedWorldInfo`，559-577），
 * `delay` **不持久化**，每次扫描现算（564 只初始化 sticky 与 cooldown 两个容器，
 * 666-677 是纯函数式的判定）。
 *
 * @param {{unit?: string, position?: number}} [options] - `unit` 显式单位（第 7.5 节）。
 * @returns {{unit: string, position: number, sticky: object, cooldown: object}} 时效状态。
 */
export function createActivationState(options = {}) {
  return {
    unit: options.unit ?? 'chat_message',
    position: Number.isFinite(options.position) ? options.position : 0,
    sticky: {},
    cooldown: {},
  }
}

/**
 * 从基线状态复制**局部快照**（第 7.5 节）。
 *
 * 快照是深拷贝：候选 A 激活的条目不得改变候选 B 的冷却状态。
 *
 * @param {object} state - 基线时效状态。
 * @returns {object} 独立快照。
 */
export function snapshotActivationState(state) {
  return {
    unit: state?.unit ?? 'chat_message',
    position: Number.isFinite(state?.position) ? state.position : 0,
    sticky: structuredCloneSafe(state?.sticky ?? {}),
    cooldown: structuredCloneSafe(state?.cooldown ?? {}),
  }
}

/**
 * 深拷贝小对象（只用 `node:` 内置能力，不依赖 `structuredClone` 的宿主可用性）。
 * @param {object} value - 待拷贝值。
 * @returns {object} 拷贝。
 */
function structuredCloneSafe(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => structuredCloneSafe(item))
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = structuredCloneSafe(item)
  return out
}

/**
 * 计算一次时效检查的**差异**（不修改状态），复刻 `checkTimedEffects`（682-688）
 * 与 `#checkTimedEffectOfType`（619-660）。
 *
 * 判定顺序与源码一致：
 * 1. 位置没前进且非 protected → 删除记录（626-630）；
 * 2. 条目找不到且区间已过 → 删除记录（633-639）；
 * 3. 条目已不配置该效果 → 删除记录（642-646）；
 * 4. 位置 >= `end` → 删除记录，并触发 `onEnded`（648-655）；sticky 结束时若
 *    有条目 `cooldown`，**立刻**排上 cooldown（518-529）；
 * 5. 否则进入本轮生效缓冲（657）。
 *
 * `delay` 是纯函数：`position < entry.delay` 才压制（672-675）。
 *
 * @param {object} state - 时效状态（**只读**，本函数不改它）。
 * @param {object[]} entries - 全部扫描期条目。
 * @param {{isDryRun?: boolean, position?: number}} [options] - 位置与干跑开关。
 * @returns {{active: {sticky: object[], cooldown: object[], delay: object[]}, ops: object[],
 *   decisions: object[]}} 生效集合、待提交操作与逐条决策记录。
 */
export function diffTimedEffects(state, entries, options = {}) {
  const position = Number.isFinite(options.position) ? options.position : (state?.position ?? 0)
  const isDryRun = options.isDryRun === true
  const byHash = new Map()
  for (const entry of entries) byHash.set(entryKey(entry.world, entry.uid), entry)

  const active = { sticky: [], cooldown: [], delay: [] }
  const ops = []
  const decisions = []
  const stickyEnded = []

  if (!isDryRun) {
    for (const type of ['sticky', 'cooldown']) {
      const bucket = state?.[type] ?? {}
      for (const [key, value] of Object.entries(bucket)) {
        if (!value || typeof value !== 'object') {
          ops.push({ op: 'delete', type, key })
          continue
        }
        const entry = byHash.get(key) ?? entries.find((item) => String(item.uid) === String(value.entryId))
        if (position <= Number(value.start) && !value.protected) {
          decisions.push({ key, type, decision: 'remove_not_advanced' })
          ops.push({ op: 'delete', type, key })
          continue
        }
        if (!entry) {
          if (position >= Number(value.end)) ops.push({ op: 'delete', type, key })
          decisions.push({ key, type, decision: entry ? 'active' : 'remove_missing_entry' })
          continue
        }
        if (!entry[type]) {
          decisions.push({ key, type, decision: 'remove_not_configured' })
          ops.push({ op: 'delete', type, key })
          continue
        }
        if (position >= Number(value.end)) {
          decisions.push({ key, type, decision: 'expired' })
          ops.push({ op: 'delete', type, key })
          if (type === 'sticky') stickyEnded.push(entry)
          continue
        }
        decisions.push({ key, type, decision: 'active' })
        active[type].push(entry)
      }
    }
    // sticky 结束时立刻排上 cooldown（源码 518-529）。
    for (const entry of stickyEnded) {
      if (!entry.cooldown) continue
      const key = entryKey(entry.world, entry.uid)
      const effect = {
        hash: entry.uid,
        start: position,
        end: position + Number(entry.cooldown),
        protected: true,
      }
      ops.push({ op: 'set', type: 'cooldown', key, effect })
      active.cooldown.push(entry)
      decisions.push({ key, type: 'cooldown', decision: 'queued_on_sticky_end' })
    }
  }

  // delay：纯函数判定，不写状态（666-677）。
  for (const entry of entries) {
    if (!entry.delay) continue
    if (position < Number(entry.delay)) {
      active.delay.push(entry)
      decisions.push({ key: entryKey(entry.world, entry.uid), type: 'delay', decision: 'suppressed' })
    }
  }

  return { active, ops, decisions }
}

/**
 * 把一份 `diffTimedEffects` 的 `ops` 提交回状态对象（第 7.5 节：仅采纳时提交）。
 *
 * @param {object} state - 目标时效状态（就地修改）。
 * @param {{ops: object[]}} diff - `diffTimedEffects` 的结果。
 * @returns {object} 同一个 `state` 引用，便于链式调用。
 */
export function applyTimedEffectDiff(state, diff) {
  for (const op of diff?.ops ?? []) {
    if (op.op === 'delete') {
      if (state[op.type] && op.key in state[op.type]) delete state[op.type][op.key]
    } else if (op.op === 'set') {
      state[op.type] = state[op.type] ?? {}
      state[op.type][op.key] = structuredCloneSafe(op.effect)
    }
  }
  return state
}

/**
 * 收集一次激活**应当提交**的时效变化（不修改任何状态）。
 *
 * 对应源码 5155 的 `timedEffects.setTimedEffects(Array.from(allActivatedEntries.values()))`：
 * 只在 `sticky` / `cooldown` 已配置且尚未记录时新增（710-724）。
 *
 * @param {object[]} activatedEntries - 本轮全部入选条目。
 * @param {object} state - 时效状态（只读）。
 * @param {{position?: number, isDryRun?: boolean}} [options] - 位置与干跑开关。
 * @returns {{ops: object[], decisions: object[]}} 待提交操作与决策记录。
 */
export function collectTimedEffectCommit(activatedEntries, state, options = {}) {
  const position = Number.isFinite(options.position) ? options.position : (state?.position ?? 0)
  const ops = []
  const decisions = []
  if (options.isDryRun === true) return { ops, decisions }
  for (const entry of activatedEntries) {
    for (const type of ['sticky', 'cooldown']) {
      if (!entry[type]) continue
      const key = entryKey(entry.world, entry.uid)
      if (state?.[type]?.[key]) continue
      const effect = {
        hash: entry.uid,
        start: position,
        end: position + Number(entry[type]),
        protected: false,
      }
      ops.push({ op: 'set', type, key, effect })
      decisions.push({ key, type, decision: 'set', start: effect.start, end: effect.end })
    }
  }
  return { ops, decisions }
}

// --------------------------------------------------------------------------
// 设置解析
// --------------------------------------------------------------------------

/**
 * 解析全局激活设置，缺省值全部来自字段目录。
 *
 * @param {object} [overrides] - 本次覆盖（键名与酒馆字段同名）。
 * @returns {object} 完整设置。
 */
export function resolveSettings(overrides = {}) {
  const settings = {
    world_info_depth: constantNumber('world_info_depth', 2),
    world_info_min_activations: constantNumber('world_info_min_activations', 0),
    world_info_min_activations_depth_max: constantNumber('world_info_min_activations_depth_max', 0),
    world_info_budget: constantNumber('world_info_budget', 25),
    world_info_budget_cap: constantNumber('world_info_budget_cap', 0),
    world_info_include_names: constantBoolean('world_info_include_names', true),
    world_info_recursive: constantBoolean('world_info_recursive', false),
    world_info_max_recursion_steps: constantNumber('world_info_max_recursion_steps', 0),
    world_info_character_strategy: constantNumber('world_info_character_strategy', 1),
    world_info_case_sensitive: constantBoolean('world_info_case_sensitive', false),
    world_info_match_whole_words: constantBoolean('world_info_match_whole_words', false),
    world_info_use_group_scoring: constantBoolean('world_info_use_group_scoring', false),
    world_info_overflow_alert: constantBoolean('world_info_overflow_alert', false),
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) settings[key] = value
  }
  return settings
}

/**
 * 换算 token 预算，逐行复刻 `world-info.js:4624-4629`。
 *
 * `budget = round(world_info_budget * maxContext / 100) || 1`，再由
 * `world_info_budget_cap` 封顶（`cap > 0 && budget > cap` 时取 cap）。
 *
 * @param {number} maxContext - 上下文上限（token）。
 * @param {object} settings - 已解析设置。
 * @param {number} [absoluteBudget] - 显式预算；给了就跳过百分比换算。
 * @returns {{total: number, source: string, percent: number, cap: number, maxContext: number}} 预算明细。
 */
export function computeBudget(maxContext, settings, absoluteBudget) {
  if (Number.isFinite(absoluteBudget)) {
    return {
      total: absoluteBudget,
      source: 'explicit',
      percent: settings.world_info_budget,
      cap: settings.world_info_budget_cap,
      maxContext,
    }
  }
  const raw = Math.round((settings.world_info_budget * maxContext) / 100) || 1
  const cap = settings.world_info_budget_cap
  if (cap > 0 && raw > cap) {
    return { total: cap, source: 'cap', percent: settings.world_info_budget, cap, maxContext }
  }
  return { total: raw, source: 'percent', percent: settings.world_info_budget, cap, maxContext }
}

/**
 * 估算一段文本的 token 数。
 *
 * 本模块**不**内置任何模型分词器：默认实现按「CJK 字符逐字计、拉丁字母与数字按
 * 连续段计、其它字符按 1/4 计」的确定性近似。调用方要用真实分词器时通过
 * `budget.countTokens` 注入，注入后本近似不再参与。
 *
 * @param {string} text - 文本。
 * @returns {number} 估算 token 数（非负整数）。
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || !text) return 0
  let tokens = 0
  let latinRun = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    const isLatinWord = (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
    if (isLatinWord) {
      latinRun += 1
      continue
    }
    if (latinRun > 0) {
      tokens += 1
      latinRun = 0
    }
    if (code > 0x2e80) tokens += 1
    else if (!/\s/.test(char)) tokens += 0.25
  }
  if (latinRun > 0) tokens += 1
  return Math.ceil(tokens)
}

// --------------------------------------------------------------------------
// 去重与冲突（第 7.6 节）
// --------------------------------------------------------------------------

/**
 * 按 `objectId + section + digest` 去重（第 7.6 节）。
 *
 * **不按内容字符串去重**：恰好写得相同但作用不同的提示词不能被误删。
 * 去重落选者仍进 `excluded`，并把全部命中理由记进 `_plugin.reasons`。
 *
 * @param {object[]} entries - 已入选条目。
 * @param {{objectId: string, section: string, digest: string}[]} [injectedFacts] - 编译器已作为必要事实注入的设定。
 * @returns {{kept: object[], dropped: object[]}} 去重结果。
 */
export function dedupeBySettingIdentity(entries, injectedFacts = []) {
  const injected = new Set(
    (Array.isArray(injectedFacts) ? injectedFacts : [])
      .map((fact) => `${fact?.objectId ?? ''}|${fact?.section ?? ''}|${fact?.digest ?? ''}`),
  )
  const kept = []
  const dropped = []
  for (const entry of entries) {
    const identity = entry._plugin?.settingIdentity
    if (identity) {
      const key = `${identity.objectId ?? ''}|${identity.section ?? ''}|${identity.digest ?? ''}`
      if (injected.has(key)) {
        dropped.push(entry)
        continue
      }
    }
    kept.push(entry)
  }
  return { kept, dropped }
}

// --------------------------------------------------------------------------
// 主入口
// --------------------------------------------------------------------------

/**
 * 执行一次世界书激活。
 *
 * **顺序以本地酒馆源码为准**（第 7.4 节）。函数是纯的：不读文件、不写状态、
 * 不调用 `Math.random`；时效变化以 `timedEffectDiff.ops` 返回，由调用方在候选
 * **被采纳时**才用 {@link applyTimedEffectDiff} 提交（第 7.5 节）。
 *
 * @param {object} options - 激活入参。
 * @param {object[]} options.books - 书数组，每项 `{bookId?, name?, scope?, entries}`。
 *   `scope` ∈ `global` / `character` / `chat` / `persona`。
 * @param {object} options.context - `tavern` 模式为 `{messages, trigger, characterName, tagMap, characterTagKey}`；
 *   `novel` 模式为 `NovelActivationContext`。
 * @param {object} [options.state] - 基线时效状态（{@link createActivationState}）；缺省为空状态。
 * @param {() => number} [options.random] - 随机源；缺省用 `seed` 派生种子流。
 * @param {object} [options.budget] - `{maxContext, absoluteBudget, countTokens}`。
 * @param {string} [options.mode] - `novel`（默认）/ `tavern`。
 * @param {string|number} [options.seed] - 随机种子。
 * @param {object} [options.settings] - 覆盖全局激活设置。
 * @param {object} [options.scan] - `{scanDepth, sources}`，仅 `novel` 模式。
 * @param {object} [options.scopeFilter] - `{scopes: string[]}`，书级启停（第 7.4 节第 3 步）。
 * @param {object} [options.injectedFacts] - 编译器已注入的设定身份（第 7.6 节）。
 * @param {boolean} [options.isDryRun] - 干跑：不产出任何时效提交。
 * @returns {{
 *   entries: object[], excluded: object[], recursion: object, budgetDetail: object,
 *   timedEffectDiff: object, trace: object[], warnings: object[],
 *   scanInput: object, settings: object, mode: string, unit: string
 * }} 激活结果。
 * @throws {Error} 入参形状非法时抛 {@link ACTIVATE_ERROR_CODES} 里的稳定码。
 */
export function activate(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw activateError(ACTIVATE_ERROR_CODES.INPUT_INVALID, 'activate 的入参必须是对象')
  }
  const mode = options.mode ?? DEFAULT_ACTIVATION_MODE
  if (mode !== ACTIVATION_MODE.NOVEL && mode !== ACTIVATION_MODE.TAVERN) {
    throw activateError(ACTIVATE_ERROR_CODES.MODE_UNKNOWN, `未知的上下文模式：${String(mode)}`)
  }
  if (!Array.isArray(options.books)) {
    throw activateError(ACTIVATE_ERROR_CODES.BOOKS_INVALID, 'books 必须是数组')
  }
  const warnings = []
  if (catalogUnavailable) warnings.push(warning(ACTIVATE_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE, '字段目录不可读，常量已降级为源码同值字面量'))

  // 随机源必须可注入（测试要固定随机流验证 winner 一致）。
  // **一次激活共用一条记账流**：概率与组抽取按源码顺序依次取值，因此同一 seed 的
  // 重放会得到同一 winner（第 7.5 节要求候选可重放）。
  let randomSource = options.random
  if (typeof randomSource !== 'function') {
    randomSource = createSeededRandom(options.seed ?? 0)
    warnings.push(warning(ACTIVATE_WARNING_CODES.RANDOM_SEEDED, `未注入 random，已用 seed=${String(options.seed ?? 0)} 派生种子流`))
  }
  const recorder = createRecordingRandom(randomSource)
  const random = () => recorder.next()

  const state = options.state ?? createActivationState({ unit: mode === ACTIVATION_MODE.TAVERN ? 'chat_message' : 'adopted_chapter_step' })
  if (state === null || typeof state !== 'object' || typeof state.sticky !== 'object') {
    throw activateError(ACTIVATE_ERROR_CODES.STATE_INVALID, 'state 形状非法（需要 sticky / cooldown 两个对象容器）')
  }
  const settings = resolveSettings(options.settings)

  // ---- 阶段 1：书与绑定（源码 getSortedEntries 4478-4532） ------------------
  const normalizedBooks = []
  const seenBookIds = new Set()
  options.books.forEach((book, index) => {
    const normalized = normalizeBook(book, index)
    if (seenBookIds.has(normalized.bookId)) {
      throw activateError(
        ACTIVATE_ERROR_CODES.BOOK_ID_DUPLICATE,
        `bookId 重复：${normalized.bookId}（第 7.2 节要求书 ID 在插件内稳定且唯一）`,
      )
    }
    if (!book.bookId && book.name) {
      warnings.push(warning(ACTIVATE_WARNING_CODES.BOOK_ID_DERIVED_FROM_NAME, `书 ${normalized.bookId} 缺 bookId，已用 name 兜底`))
    }
    seenBookIds.add(normalized.bookId)
    normalizedBooks.push(normalized)
  })
  const { entries: sortedEntries, scopes } = sortEntriesByScope(normalizedBooks, settings.world_info_character_strategy)
  // 装饰器在扫描前解析（源码 4516-4518）。
  for (const entry of sortedEntries) {
    const parsed = parseDecorators(entry.content)
    entry.decorators = parsed.decorators
    entry.content = parsed.content
  }

  const trace = []
  const excluded = []
  const excludeEntry = (entry, reason, phase, detail) => {
    excluded.push({
      key: entry._plugin?.key ?? entryKey(entry.world, entry.uid),
      uid: entry.uid,
      world: entry.world,
      comment: entry.comment,
      reason,
      phase,
      ...(detail ? { detail } : {}),
    })
    record(trace, phase, {
      action: 'exclude',
      key: entry._plugin?.key ?? entryKey(entry.world, entry.uid),
      reason,
      ...(detail ? { detail } : {}),
    })
  }

  // ---- 阶段 2：作用域 / 启停 / 角色过滤 / 知情边界 -------------------------
  const scopeFilter = options.scopeFilter?.scopes
  const scanCandidates = []
  const boundaryRejected = new Set()
  for (const entry of sortedEntries) {
    if (Array.isArray(scopeFilter) && scopeFilter.length > 0 && !scopeFilter.includes(entry._plugin.scope)) {
      excludeEntry(entry, EXCLUSION_REASONS.SCOPE_EXCLUDED, TRACE_PHASES.SCOPE)
      continue
    }
    if (mode === ACTIVATION_MODE.NOVEL) {
      const boundary = applyKnowledgeBoundary(entry, {
        volumeId: options.context?.volumeId,
        knownFacts: options.context?.knownFacts,
        adoptedCandidates: options.context?.adoptedCandidates,
        allowUnadopted: options.context?.allowUnadopted,
        allowUnconfirmed: options.context?.allowUnconfirmed,
      })
      if (!boundary.allowed) {
        // 知情边界过滤发生在关键词之前（第 7.3 节），且被拒条目**永不**进入扫描集合。
        boundaryRejected.add(entry._plugin.key)
        excludeEntry(entry, boundary.reason, TRACE_PHASES.SCOPE)
        continue
      }
    }
    scanCandidates.push(entry)
  }
  record(trace, TRACE_PHASES.SCOPE, {
    action: 'set',
    total: sortedEntries.length,
    kept: scanCandidates.map((entry) => entry._plugin.key),
    dropped: excluded.filter((item) => item.phase === TRACE_PHASES.SCOPE).map((item) => item.key),
    boundaryRejected: [...boundaryRejected],
    scopes,
  })

  // ---- 阶段 3：扫描输入（第 7.3 节） ---------------------------------------
  // 小说模式的「扫描深度」= 参与扫描的最近正式正文段数；缺省与 `world_info_depth`
  // 同值（2），这样「最小激活数」在两种模式下都能做有界外扩。
  const novelBaseDepth = mode === ACTIVATION_MODE.NOVEL
    ? (Number.isFinite(Number(options.scan?.scanDepth)) ? Number(options.scan.scanDepth) : settings.world_info_depth)
    : null
  const scanInput = compileScanInput(mode, options.context, {
    scanDepth: mode === ACTIVATION_MODE.NOVEL ? novelBaseDepth : options.scan?.scanDepth,
    sources: options.scan?.sources,
    includeNames: settings.world_info_include_names,
    globalScanData: options.context?.globalScanData,
  })

  // ---- 阶段 4：预算换算（源码 4624-4629） ----------------------------------
  const maxContext = options.budget?.maxContext
  if (!Number.isFinite(maxContext)) {
    warnings.push(warning(ACTIVATE_WARNING_CODES.MAX_CONTEXT_MISSING, '未给 budget.maxContext，预算按 world_info_budget 的绝对值解释'))
  }
  const budgetInfo = computeBudget(Number.isFinite(maxContext) ? maxContext : 100, settings, options.budget?.absoluteBudget)
  const countTokens = typeof options.budget?.countTokens === 'function' ? options.budget.countTokens : estimateTokens

  // ---- 阶段 5：时效检查（源码 4633-4635） ----------------------------------
  const initialDiff = diffTimedEffects(state, scanCandidates, {
    position: state.position,
    isDryRun: options.isDryRun === true,
  })
  const activeSticky = new Set(initialDiff.active.sticky.map((entry) => entry._plugin.key))
  const activeCooldown = new Set(initialDiff.active.cooldown.map((entry) => entry._plugin.key))
  const activeDelay = new Set(initialDiff.active.delay.map((entry) => entry._plugin.key))
  record(trace, TRACE_PHASES.TIMED_EFFECTS, {
    action: 'set',
    active: { sticky: [...activeSticky], cooldown: [...activeCooldown], delay: [...activeDelay] },
    decisions: initialDiff.decisions,
  })

  // ---- 阶段 6：递归延迟层级（源码 4642-4650） ------------------------------
  const availableRecursionDelayLevels = [...new Set(
    scanCandidates
      .filter((entry) => entry.delayUntilRecursion)
      .map((entry) => (entry.delayUntilRecursion === true ? 1 : entry.delayUntilRecursion)),
  )].sort((a, b) => a - b)
  let currentRecursionDelayLevel = availableRecursionDelayLevels.shift() ?? 0

  // ---- 阶段 7：扫描循环（源码 4654-5068） ----------------------------------
  const maxScanDepth = constantNumber('MAX_SCAN_DEPTH', 1000)
  const allActivatedEntries = new Map()
  const failedProbabilityChecks = new Set()
  const processedKeys = new Set()
  const recurseBuffer = []
  let allActivatedText = ''
  let tokenBudgetOverflowed = false
  let count = 0
  let scanState = SCAN_STATE.INITIAL
  let skew = 0
  let loopGuarded = false
  // 递归步上限：`world_info_max_recursion_steps` 非 0 时以它为准（源码 4656-4659），
  // 否则用插件硬兜底。注意必须读**合并后的 settings**，不是目录默认值——覆盖项
  // 只存在于 settings 里。
  const configuredSteps = Number(settings.world_info_max_recursion_steps) || 0
  const hardStepLimit = configuredSteps > 0 ? configuredSteps : DEFAULT_MAX_RECURSION_STEPS
  const stepLimitSource = configuredSteps > 0 ? 'world_info_max_recursion_steps' : 'plugin_default'
  let maxRecurseBufferChars = DEFAULT_MAX_RECURSE_BUFFER_CHARS
  const loopTrail = []

  // ---- 角色过滤身份（审计 B-01）---------------------------------------------
  //
  // 头像键（`context.characterKey`）与显示名（`context.characterName`）是**两种不同的
  // 字符串**：酒馆的 `characterFilter.names` 存的是头像文件基名（`world-info.js:1411` /
  // `:4705`，值来自 `getCharaFilename()`）。调用方给了头像键就用它；只给显示名时比对**仍然
  // 照做**（保持既有行为），但整轮结果会被标成降级，并把受影响的条目逐条点名 ——
  // 一条被静默过滤掉的条目，作者在界面上只会看到"没有命中"。
  //
  // 状态声明在循环**外面**：递归轮会重复走到同一段判定，降级是这一整轮的属性，不是某一轮的。
  const effectiveCharacterKey = typeof options.context?.characterKey === 'string' && options.context.characterKey !== ''
    ? options.context.characterKey
    : ''
  const effectiveCharacterName = typeof options.context?.characterName === 'string'
    ? options.context.characterName
    : ''
  /** 用于比对的键：有头像键就是它，否则（降级）是显示名。 */
  const characterFilterIdentity = effectiveCharacterKey !== '' ? effectiveCharacterKey : effectiveCharacterName
  const characterFilterDegraded = effectiveCharacterKey === ''
  const characterFilterAffected = []
  const characterFilterFiltered = []
  const characterFilterMode = effectiveCharacterKey !== ''
    ? 'avatar_key'
    : (effectiveCharacterName !== '' ? 'display_name' : 'none')

  while (scanState !== SCAN_STATE.NONE) {
    // 递归步上限（源码 4656-4659）。插件另加硬兜底，防 A→B→C→… 长链无界（见模块 JSDoc）。
    if (count >= hardStepLimit) {
      if (!loopGuarded) {
        loopGuarded = true
        warnings.push(warning(
          ACTIVATE_WARNING_CODES.RECURSION_STEP_LIMIT,
          `达到递归步上限 ${hardStepLimit}（来源：${stepLimitSource}），强制结束递归`,
        ))
      }
      record(trace, TRACE_PHASES.LOOP_STATE, {
        action: 'set',
        loop: count,
        reason: 'max_recursion_steps',
        limit: hardStepLimit,
        limitSource: stepLimitSource,
      })
      break
    }
    count += 1
    let nextScanState = SCAN_STATE.NONE
    const activatedNow = new Set()

    const bufferCtx = {
      depthBuffer: scanInput.depthBuffer,
      globalScanData: scanInput.globalScanData,
      // `getScanText` 用它决定是否复刻源码 281-283 的深度短路（酒馆模式复刻）。
      mode,
      // 小说模式的结构化来源（章节任务 / POV / 出场角色 / 地点 / 已确认前情 / 设计字段）
      // 在 `getScanText` 里追加在全局源之后，顺序稳定且随来源开关变化。
      contextSources: scanInput.contextSources ?? '',
      startDepth: 0,
      // 未夹取的深度：源码 `getDepth()`（402-404）不按 MAX_SCAN_DEPTH 夹取，
      // 最小激活的 `over_max` 判定（4995-4998）用的就是它。
      depthRaw: mode === ACTIVATION_MODE.TAVERN
        ? settings.world_info_depth + skew
        : novelBaseDepth + skew,
      currentDepth: mode === ACTIVATION_MODE.TAVERN
        // 源码 `getDepth()` = `world_info_depth + skew`（402-404）。
        ? Math.min(settings.world_info_depth + skew, maxScanDepth)
        // 小说模式的「深度」是已采纳章节步数：基准窗口 + 最小激活外扩的步数。
        : Math.min(novelBaseDepth + skew, scanInput.depthBuffer.length),
      recurseBuffer,
      injectBuffer: Array.isArray(options.scan?.injectBuffer) ? options.scan.injectBuffer : [],
    }

    // 7.1 收集：源码 4673-4877 的 `for (const entry of sortedEntries)`。
    //
    // Before the loop: if any entry filters on character names and the caller gave
    // only a display name, the comparison is against the wrong kind of string. Say
    // so once, rather than letting the mismatch look like a key that did not match.
    const wantsCharacterFilter = scanCandidates.some((entry) => (
      entry.characterFilter !== null
      && typeof entry.characterFilter === 'object'
      && Array.isArray(entry.characterFilter.names)
      && entry.characterFilter.names.length > 0
    ))
    const hasCharacterKey = typeof options.context?.characterKey === 'string' && options.context.characterKey !== ''
    if (wantsCharacterFilter && !hasCharacterKey && !warnings.some(item=>item.code===ACTIVATE_WARNING_CODES.CHARACTER_KEY_MISSING)) {
      warnings.push(warning(
        ACTIVATE_WARNING_CODES.CHARACTER_KEY_MISSING,
        '有条目按角色名过滤，但调用方只给了显示名（context.characterKey 缺失）；'
        + '酒馆的 characterFilter.names 存的是头像文件基名，用显示名比对可能误过滤或漏过滤',
      ))
    }
    for (const entry of scanCandidates) {
      const key = entry._plugin.key
      // 4685：已判定过概率失败，或已激活 → 跳过。
      if (failedProbabilityChecks.has(key) || allActivatedEntries.has(key)) continue
      // 4689-4692：禁用。
      if (entry.disable === true) {
        excludeEntry(entry, EXCLUSION_REASONS.DISABLED, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4695-4701：生成类型过滤。
      const trigger = options.context?.trigger
      if (Array.isArray(entry.triggers) && entry.triggers.length > 0) {
        if (!entry.triggers.includes(trigger)) {
          excludeEntry(entry, EXCLUSION_REASONS.TRIGGER_NOT_MATCHED, TRACE_PHASES.LOOP_COLLECT, { trigger })
          continue
        }
      }
      // 4704-4731：角色名与标签过滤。
      const filterResult = applyCharacterFilter(entry, {
        characterKey: options.context?.characterKey,
        characterName: options.context?.characterName ?? '',
        characterTagKey: options.context?.characterTagKey,
        tagMap: options.context?.tagMap,
      })
      // 降级比对**留下痕迹**：判过名的条目逐条点名，被判排除的另记一份。这样
      // `character_filtered` 这条理由旁边永远有一条"它是拿显示名比出来的"。
      if (characterFilterDegraded && Array.isArray(entry.characterFilter?.names) && entry.characterFilter.names.length > 0) {
        if (!characterFilterAffected.includes(key)) characterFilterAffected.push(key)
        if (filterResult.filtered && !characterFilterFiltered.includes(key)) characterFilterFiltered.push(key)
      }
      if (filterResult.filtered) {
        excludeEntry(entry, filterResult.reason, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4733-4735：取三种时效状态。
      const isSticky = activeSticky.has(key)
      const isCooldown = activeCooldown.has(key)
      const isDelay = activeDelay.has(key)
      // 4737-4740：delay 压制。
      if (isDelay) {
        excludeEntry(entry, EXCLUSION_REASONS.DELAY, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4742-4745：cooldown 压制（sticky 例外）。
      if (isCooldown && !isSticky) {
        excludeEntry(entry, EXCLUSION_REASONS.COOLDOWN, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4748-4751 / 4753-4756：delayUntilRecursion。
      if (scanState !== SCAN_STATE.RECURSION && entry.delayUntilRecursion && !isSticky) {
        excludeEntry(entry, EXCLUSION_REASONS.DELAY_UNTIL_RECURSION, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      if (scanState === SCAN_STATE.RECURSION && entry.delayUntilRecursion
        && entry.delayUntilRecursion > currentRecursionDelayLevel && !isSticky) {
        excludeEntry(entry, EXCLUSION_REASONS.DELAY_UNTIL_RECURSION_LEVEL, TRACE_PHASES.LOOP_COLLECT, {
          currentLevel: currentRecursionDelayLevel,
        })
        continue
      }
      // 4758-4761：递归轮里的 excludeRecursion。
      if (scanState === SCAN_STATE.RECURSION && settings.world_info_recursive && entry.excludeRecursion && !isSticky) {
        excludeEntry(entry, EXCLUSION_REASONS.EXCLUDE_RECURSION, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4763-4767：@@activate。
      if (entry.decorators.includes(DECORATOR_ACTIVATE)) {
        entry._plugin.reasons.push('decorator_activate')
        activatedNow.add(entry)
        continue
      }
      // 4769-4772：@@dont_activate。
      if (entry.decorators.includes(DECORATOR_DONT_ACTIVATE)) {
        excludeEntry(entry, EXCLUSION_REASONS.DECORATOR_DONT_ACTIVATE, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4781-4785：常驻。
      if (entry.constant) {
        entry._plugin.reasons.push('constant')
        activatedNow.add(entry)
        continue
      }
      // 4787-4791：sticky 直接激活。
      if (isSticky) {
        entry._plugin.reasons.push('sticky')
        activatedNow.add(entry)
        continue
      }
      // 4793-4796：没有关键词。
      if (!Array.isArray(entry.key) || !entry.key.length) {
        excludeEntry(entry, EXCLUSION_REASONS.NO_KEYS, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4799：缓存扫描文本。
      const textToScan = getScanText(entry, scanState, bufferCtx, settings)
      // 4801-4810：主关键词。
      const primaryKeyMatch = entry.key.find((key2) => {
        const substituted = String(key2 ?? '').trim()
        return substituted && matchKeys(textToScan, substituted, entry, settings)
      })
      if (!primaryKeyMatch) {
        excludeEntry(entry, EXCLUSION_REASONS.PRIMARY_KEY_MISS, TRACE_PHASES.LOOP_COLLECT)
        continue
      }
      // 4812-4816：辅助关键词是否存在。
      const hasSecondaryKeywords = (
        entry.selective
        && Array.isArray(entry.keysecondary)
        && entry.keysecondary.length > 0
      )
      if (!hasSecondaryKeywords) {
        entry._plugin.reasons.push('primary_key')
        activatedNow.add(entry)
        continue
      }
      // 4827-4868：四种 selectiveLogic。
      const selectiveLogic = entry.selectiveLogic ?? SELECTIVE_LOGIC.AND_ANY
      const secondaryMatched = matchSecondaryKeys(entry, textToScan, selectiveLogic, settings)
      if (!secondaryMatched) {
        excludeEntry(entry, EXCLUSION_REASONS.SECONDARY_KEY_MISS, TRACE_PHASES.LOOP_COLLECT, {
          selectiveLogic,
          keysecondary: entry.keysecondary,
        })
        continue
      }
      entry._plugin.reasons.push('secondary_key')
      activatedNow.add(entry)
    }

    for (const entry of activatedNow) processedKeys.add(entry._plugin.key)
    record(trace, TRACE_PHASES.LOOP_COLLECT, {
      action: 'set',
      loop: count,
      scanState: scanStateName(scanState),
      before: [...allActivatedEntries.keys()],
      now: [...activatedNow].map((entry) => entry._plugin.key),
      after: [...new Set([...allActivatedEntries.keys(), ...[...activatedNow].map((entry) => entry._plugin.key)])],
    })

    // 7.2 排序：源码 4882-4887（sticky 优先，其次按 sortedEntries 位置）。
    const newEntries = [...activatedNow].sort((a, b) => {
      const isASticky = activeSticky.has(a._plugin.key) ? 1 : 0
      const isBSticky = activeSticky.has(b._plugin.key) ? 1 : 0
      return isBSticky - isASticky || sortedEntries.indexOf(a) - sortedEntries.indexOf(b)
    })
    record(trace, TRACE_PHASES.LOOP_ORDER, {
      action: 'set',
      loop: count,
      before: [...activatedNow].map((entry) => entry._plugin.key),
      after: newEntries.map((entry) => entry._plugin.key),
    })

    // 7.3 分组过滤：源码 4893 → filterByInclusionGroups 5269-5356。
    const groupLosers = []
    const groupResult = filterByInclusionGroups(newEntries, allActivatedEntries, {
      getScore: (entry) => getScore(getScanText(entry, scanState, bufferCtx, settings), entry, settings),
      activeSticky,
      activeCooldown,
      activeDelay,
      random,
      // 源码在组过滤里直接把落选者从 newEntries 移除（5287）；本模块把落选原因
      // 先攒在 `groupLosers` 里，循环结束后**一次性**记进 trace 与 excluded，
      // 保证每轮只有一条 `loop_groups` 记录（阶段记录可被 `find` 稳定取到）。
      onRemove: (entry) => groupLosers.push(entry),
    }, scanState, settings)
    for (const entry of groupLosers) {
      excludeEntry(entry, EXCLUSION_REASONS.GROUP_LOSER, TRACE_PHASES.LOOP_GROUPS)
    }
    record(trace, TRACE_PHASES.LOOP_GROUPS, {
      action: 'set',
      loop: count,
      before: groupResult.before,
      after: groupResult.after,
      winners: groupResult.winners,
      losers: groupResult.losers,
      groupWinners: groupResult.groupWinners,
    })

    // 7.4 概率与预算：源码 4895-4958。
    const textToScanTokens = countTokens(allActivatedText)
    let ignoresBudget = newEntries.filter((entry) => entry.ignoreBudget).length
    let newContent = ''
    for (const entry of newEntries) {
      ignoresBudget -= entry.ignoreBudget ? 1 : 0
      // 4902-4907：预算已触顶时，先放行剩余的豁免条目，再 break。
      if (tokenBudgetOverflowed && !entry.ignoreBudget) {
        if (ignoresBudget > 0) {
          excludeEntry(entry, EXCLUSION_REASONS.BUDGET_DROP, TRACE_PHASES.LOOP_BUDGET, { phase: 'skip_while_ignores_remain' })
          continue
        }
        excludeEntry(entry, EXCLUSION_REASONS.BUDGET_DROP, TRACE_PHASES.LOOP_BUDGET, { phase: 'break' })
        break
      }
      // 4909-4930：概率。
      const probability = verifyProbability(entry, activeSticky, recorder)
      record(trace, TRACE_PHASES.LOOP_PROBABILITY, {
        action: 'set',
        loop: count,
        key: entry._plugin.key,
        useProbability: entry.useProbability,
        probability: entry.probability,
        sticky: activeSticky.has(entry._plugin.key),
        roll: probability.roll,
        passed: probability.passed,
      })
      if (!probability.passed) {
        failedProbabilityChecks.add(entry._plugin.key)
        excludeEntry(entry, EXCLUSION_REASONS.PROBABILITY_FAILED, TRACE_PHASES.LOOP_PROBABILITY, {
          roll: probability.roll,
          probability: entry.probability,
        })
        continue
      }
      // 4939-4940：宏替换由编译器负责；这里只累计预算用量。
      if (!entry.content) {
        warnings.push(warning(ACTIVATE_WARNING_CODES.EMPTY_CONTENT, `条目 ${entry._plugin.key} 正文为空，不入选`))
        excludeEntry(entry, EXCLUSION_REASONS.EMPTY_CONTENT, TRACE_PHASES.LOOP_BUDGET)
        continue
      }
      const candidateContent = newContent + `${entry.content}\n`
      // 4942-4954：预算检查。
      if (!entry.ignoreBudget && (textToScanTokens + countTokens(candidateContent)) >= budgetInfo.total) {
        if (!tokenBudgetOverflowed) {
          tokenBudgetOverflowed = true
          record(trace, TRACE_PHASES.LOOP_BUDGET, {
            action: 'set',
            loop: count,
            event: 'budget_overflow',
            budget: budgetInfo.total,
            afterEntries: allActivatedEntries.size,
          })
        }
        excludeEntry(entry, EXCLUSION_REASONS.BUDGET_DROP, TRACE_PHASES.LOOP_BUDGET, {
          used: textToScanTokens + countTokens(candidateContent),
          budget: budgetInfo.total,
        })
        continue
      }
      newContent=candidateContent
      // 4956：入选。
      allActivatedEntries.set(entry._plugin.key, entry)
      record(trace, TRACE_PHASES.LOOP_BUDGET, {
        action: 'set',
        loop: count,
        key: entry._plugin.key,
        used: textToScanTokens + countTokens(candidateContent),
        budget: budgetInfo.total,
        ignored: entry.ignoreBudget === true,
      })
    }

    // 7.5 递归候选：源码 4960-4961。
    allActivatedText+=newContent
    const successfulNewEntries = newEntries.filter((entry) => allActivatedEntries.has(entry._plugin.key))
    const successfulNewEntriesForRecursion = successfulNewEntries.filter((entry) => !entry.preventRecursion)
    record(trace, TRACE_PHASES.LOOP_RECURSION, {
      action: 'set',
      loop: count,
      before: newEntries.map((entry) => entry._plugin.key),
      successful: successfulNewEntries.map((entry) => entry._plugin.key),
      forRecursion: successfulNewEntriesForRecursion.map((entry) => entry._plugin.key),
      processed: [...processedKeys],
    })

    // 7.6 下一状态：源码 4977-5014。
    if (settings.world_info_recursive && !tokenBudgetOverflowed && successfulNewEntriesForRecursion.length) {
      nextScanState = SCAN_STATE.RECURSION
    }
    if (settings.world_info_recursive && !tokenBudgetOverflowed && scanState === SCAN_STATE.MIN_ACTIVATIONS && recurseBuffer.length > 0) {
      nextScanState = SCAN_STATE.RECURSION
    }
    const minActivationsNotSatisfied = settings.world_info_min_activations > 0
      && allActivatedEntries.size < settings.world_info_min_activations
    if (!nextScanState && !tokenBudgetOverflowed && minActivationsNotSatisfied) {
      // 4995-4998：深度上限判定。源码比的是 `buffer.getDepth()`（402-404 =
      // `world_info_depth + skew`，不做夹取），而 `advanceScan()`（5003）在**判定之后**
      // 才把 skew 加 1——所以这里比的是本轮已经用过的深度，不是下一轮的深度。
      // 旧实现写成 `currentDepth + 1`，会比源码**早一轮触顶**（少扫一轮）。
      const judgedDepth = bufferCtx.depthRaw
      const overMax = (
        settings.world_info_min_activations_depth_max > 0
        && judgedDepth > settings.world_info_min_activations_depth_max
      ) || judgedDepth > scanInput.messageCount
      if (!overMax) {
        nextScanState = SCAN_STATE.MIN_ACTIVATIONS
        skew += 1
      }
    }
    if (settings.world_info_recursive && !tokenBudgetOverflowed && nextScanState === SCAN_STATE.NONE && availableRecursionDelayLevels.length) {
      nextScanState = SCAN_STATE.RECURSION
      currentRecursionDelayLevel = availableRecursionDelayLevels.shift()
    }

    // 7.7 递归缓冲：源码 5016-5028。
    const curScanState = scanState
    scanState = nextScanState
    if (scanState !== SCAN_STATE.NONE) {
      const text = successfulNewEntriesForRecursion.map((entry) => entry.content).join('\n')
      if (text) {
        recurseBuffer.push(text)
        const totalChars = recurseBuffer.reduce((sum, item) => sum + item.length, 0)
        if (totalChars > maxRecurseBufferChars) {
          // 源码的 #recurseBuffer 只增不减（372-374）；插件加字符上限，超出即截断。
          recurseBuffer.splice(0, recurseBuffer.length, recurseBuffer.join('\n').slice(0, maxRecurseBufferChars))
        }
      }
    }
    loopTrail.push({ loop: count, from: scanStateName(curScanState), to: scanStateName(scanState) })
    record(trace, TRACE_PHASES.LOOP_STATE, {
      action: 'set',
      loop: count,
      from: scanStateName(curScanState),
      to: scanStateName(scanState),
      activatedSize: allActivatedEntries.size,
      overflowed: tokenBudgetOverflowed,
      recursionDelayLevel: currentRecursionDelayLevel,
      remainingDelayLevels: [...availableRecursionDelayLevels],
    })
  }

  // ---- 阶段 8：槽位分配（源码 5070-5144 的位置分发） ------------------------
  const activated = [...allActivatedEntries.values()].sort(sortFn)
  for (const entry of activated) {
    entry._plugin.slot = slotOf(entry, settings)
  }

  // ---- 阶段 9：设定去重与冲突（第 7.6 节） ---------------------------------
  const deduped = dedupeBySettingIdentity(activated, options.injectedFacts)
  for (const entry of deduped.dropped) {
    warnings.push(warning(ACTIVATE_WARNING_CODES.SETTING_DEDUPE, `条目 ${entry._plugin.key} 的设定已由编译器注入，去重落选`))
    excludeEntry(entry, EXCLUSION_REASONS.SETTING_DEDUPE, TRACE_PHASES.COMMIT)
  }
  const conflicted = []
  const finalEntries = []
  for (const entry of deduped.kept) {
    if (entry._plugin.conflictsWith.length > 0) {
      // 与已确认设定冲突：显示两份来源并阻塞，直到作者禁用条目或采纳设定变更（第 7.6 节）。
      warnings.push(warning(ACTIVATE_WARNING_CODES.SETTING_CONFLICT, `条目 ${entry._plugin.key} 与已确认设定冲突，默认不入选`))
      excludeEntry(entry, EXCLUSION_REASONS.SETTING_CONFLICT, TRACE_PHASES.COMMIT, {
        conflictsWith: entry._plugin.conflictsWith,
      })
      conflicted.push(entry)
      continue
    }
    finalEntries.push(entry)
  }

  // ---- 阶段 10：时效提交（源码 5155；第 7.5 节：仅候选被采纳时提交） --------
  const commit = collectTimedEffectCommit(finalEntries, state, {
    position: state.position,
    isDryRun: options.isDryRun === true,
  })
  const timedEffectDiff = {
    unit: state.unit,
    position: state.position,
    ops: [...initialDiff.ops, ...commit.ops],
    decisions: [...initialDiff.decisions, ...commit.decisions],
    /** 预览/候选用的局部快照（第 7.5 节）：候选之间互不影响。 */
    baseSnapshot: snapshotActivationState(state),
  }
  record(trace, TRACE_PHASES.COMMIT, {
    action: 'set',
    entries: finalEntries.map((entry) => entry._plugin.key),
    ops: timedEffectDiff.ops.length,
    warnings: warnings.map((item) => item.code),
  })

  // `world_info_overflow_alert` was parsed and never read (audit P2-4 called it a
  // dead setting). SillyTavern raises a toast when the world-info budget overflows
  // (`world-info.js:4569`); this is the same information on the channel this plugin
  // has. It is a warning rather than a silent flag because the whole point of the
  // setting is that the author finds out.
  if (settings.world_info_overflow_alert === true && tokenBudgetOverflowed
    && !warnings.some((item) => item.code === ACTIVATE_WARNING_CODES.WORLD_INFO_OVERFLOW)) {
    warnings.push(warning(
      ACTIVATE_WARNING_CODES.WORLD_INFO_OVERFLOW,
      `世界书预算已用尽（${budgetInfo.total} token），后续条目被按预算丢弃；`
      + '提高 world_info_budget / world_info_budget_cap，或减少命中条目',
    ))
  }

  // 降级**已经发生**（不只是"可能发生"）时再报一条：它点名了受影响的条目，因此是作者
  // 能据以行动的那一条。判据是"这次扫描真的拿显示名比过名"，不是"有条目配了 names"——
  // 一条名字恰好对得上的书在降级模式下也能命中，但作者仍然该知道这个比对不是酒馆语义。
  //
  // 放在扫描**之后**：受影响条目是在收集循环里累积的，循环之前那段只能报"可能有偏差"
  // （{@link ACTIVATE_WARNING_CODES.CHARACTER_KEY_MISSING}）。
  if (characterFilterDegraded && characterFilterAffected.length > 0
    && !warnings.some(item=>item.code===ACTIVATE_WARNING_CODES.CHARACTER_FILTER_DEGRADED)) {
    warnings.push(warning(
      ACTIVATE_WARNING_CODES.CHARACTER_FILTER_DEGRADED,
      `角色名过滤${effectiveCharacterName === '' ? '（既没有头像键、也没有显示名）' : `按显示名「${effectiveCharacterName}」`}降级比对：`
      + `受影响 ${characterFilterAffected.length} 条，其中 ${characterFilterFiltered.length} 条被判为 character_filtered。`
      + '提供 context.characterKey（头像基名）可消除这个偏差',
    ))
  }

  return {
    mode,
    unit: state.unit,
    entries: finalEntries.map((entry) => publicEntry(entry)),
    excluded,
    recursion: {
      loops: count,
      limit: hardStepLimit,
      limitSource: stepLimitSource,
      guardTripped: loopGuarded,
      trail: loopTrail,
      processed: [...processedKeys],
      recurseBufferEntries: recurseBuffer.length,
      recurseBufferChars: recurseBuffer.reduce((sum, item) => sum + item.length, 0),
      recursionDelayLevel: currentRecursionDelayLevel,
      remainingDelayLevels: [...availableRecursionDelayLevels],
    },
    budgetDetail: {
      total: budgetInfo.total,
      source: budgetInfo.source,
      percent: budgetInfo.percent,
      cap: budgetInfo.cap,
      maxContext: budgetInfo.maxContext,
      used: countTokens(allActivatedText),
      overflowed: tokenBudgetOverflowed,
      dropped: excluded.filter((item) => item.reason === EXCLUSION_REASONS.BUDGET_DROP).map((item) => item.key),
      ignored: finalEntries.filter((entry) => entry.ignoreBudget).map((entry) => entry._plugin.key),
    },
    timedEffectDiff,
    conflicts: conflicted.map((entry) => publicEntry(entry)),
    trace,
    warnings,
    // ---- 角色过滤身份（审计 B-01）--------------------------------------------
    //
    // 「这一轮是拿什么去比对 characterFilter.names 的」是生成记录必须能回答的问题：
    // 同一条 `character_filtered`，在 `avatar_key` 模式下是酒馆的语义，在 `display_name`
    // 模式下是**降级**——两者对作者的意义完全不同，只报一个排除计数会把它们混成一件。
    characterFilter: {
      characterKey: effectiveCharacterKey,
      characterName: effectiveCharacterName,
      /** 实际用于比对的字符串（头像键，或降级时的显示名）。 */
      identity: characterFilterIdentity,
      /** `avatar_key` / `display_name` / `none`。 */
      mode: characterFilterMode,
      /** `true` 表示本轮没有头像键，比对是降级的。 */
      degraded: characterFilterDegraded,
      /** 被这次降级比对判定过的条目（`entryKey`）。 */
      affectedEntries: [...characterFilterAffected],
      /** 其中被判成 `character_filtered` 的条目（`entryKey`）。 */
      filteredEntries: [...characterFilterFiltered],
    },
    scanInput: {
      mode,
      unit: scanInput.unit,
      messageCount: scanInput.messageCount,
      sources: scanInput.sources ?? null,
      depthBufferSize: scanInput.depthBuffer.length,
    },
    settings,
    randomDraws: recorder.draws,
  }
}

/**
 * 辅助关键词匹配，逐行复刻 `world-info.js:4831-4866` 的 `matchSecondaryKeys`。
 *
 * @param {object} entry - 扫描期条目。
 * @param {string} textToScan - 扫描文本。
 * @param {number} selectiveLogic - 已解析的逻辑值。
 * @param {object} settings - 全局回退设置。
 * @returns {boolean} 通过返回 `true`。
 */
function matchSecondaryKeys(entry, textToScan, selectiveLogic, settings) {
  let hasAnyMatch = false
  let hasAllMatch = true
  for (const secondary of entry.keysecondary) {
    const substituted = String(secondary ?? '').trim()
    const hasSecondaryMatch = Boolean(substituted) && matchKeys(textToScan, substituted, entry, settings)
    if (hasSecondaryMatch) hasAnyMatch = true
    if (!hasSecondaryMatch) hasAllMatch = false
    // 4843-4850：AND ANY / NOT ALL 的短路返回。
    if (selectiveLogic === SELECTIVE_LOGIC.AND_ANY && hasSecondaryMatch) return true
    if (selectiveLogic === SELECTIVE_LOGIC.NOT_ALL && !hasSecondaryMatch) return true
  }
  if (selectiveLogic === SELECTIVE_LOGIC.NOT_ANY && !hasAnyMatch) return true
  if (selectiveLogic === SELECTIVE_LOGIC.AND_ALL && hasAllMatch) return true
  return false
}

/**
 * 概率判定，逐行复刻 `world-info.js:4909-4930` 的 `verifyProbability`。
 *
 * 顺序：`!useProbability || probability === 100` → 必定通过（4911-4914）；
 * sticky 不重掷（4916-4920）；否则 `rollValue = random() * 100`，
 * `rollValue <= probability` 通过（4922-4926），失败者进入 `failedProbabilityChecks`，
 * **本轮后续轮次永久跳过**（4685）。
 *
 * @param {object} entry - 扫描期条目。
 * @param {Set<string>} activeSticky - 生效中的 sticky 条目键集合。
 * @param {{next: () => number}} recorder - 记账随机流。
 * @returns {{passed: boolean, roll: number|null}} 判定结果。
 */
function verifyProbability(entry, activeSticky, recorder) {
  if (!entry.useProbability || entry.probability === 100) return { passed: true, roll: null }
  if (activeSticky.has(entry._plugin.key)) return { passed: true, roll: null }
  const rollValue = recorder.next() * 100
  return { passed: rollValue <= entry.probability, roll: rollValue }
}

/**
 * 组过滤，逐行复刻 `world-info.js:5269-5356` 的 `filterByInclusionGroups`。
 *
 * 顺序：按源码 5273 的 `item.group.split` 切分组名（分隔正则为「逗号 + 零或多个空白」）
* → `filterGroupsByTimedEffects`（5299，5218-5259）
 * → `filterGroupsByScoring`（5300，5173-5209）→ 逐组：sticky 组跳过（5306-5310）、
 * 已激活过的组强制清空其余（5312-5317）、单成员跳过（5319-5322）、
 * `groupOverride` 取 order 最大者（5324-5330）、否则加权随机
 * （`groupWeight ?? DEFAULT_WEIGHT`，5333-5346）。
 *
 * @param {object[]} newEntries - 本轮候选（**就地修改**）。
 * @param {Map<string, object>} allActivatedEntries - 已激活表。
 * @param {{getScore: (entry: object) => number, activeSticky: Set<string>,
 *   activeCooldown: Set<string>, activeDelay: Set<string>, random: () => number,
 *   onRemove?: (entry: object) => void}} ctx - 依赖注入；`random` 必须是记账流，
 *   这样组抽取也会进 `randomDraws`，候选可重放。
 * @param {number} scanState - 当前扫描状态。
 * @param {object} settings - 全局回退设置。
 * @returns {{before: string[], after: string[], winners: object[], losers: object[],
 *   groupWinners: object[]}} 过滤结果。
 */
function filterByInclusionGroups(newEntries, allActivatedEntries, ctx, scanState, settings) {
  const before = newEntries.map((entry) => entry._plugin.key)
  const winners = []
  const losers = []
  const groupWinners = []

  // 组名来自用户数据（条目 `group` 字段，编辑器里是自由文本，可含逗号分隔的多个组）。
  // 累加器必须是**无原型**的对象：`{}` 会继承 `Object.prototype`，于是
  // `grouped['constructor']` 命中 `Object` 构造函数、`grouped['toString']` 命中函数，
  // `if (!grouped[group])` 的真值判断被继承成员骗过，紧接着 `grouped[group].push(...)`
  // 抛 `TypeError: grouped[group].push is not a function`——一次畸形组名让整轮激活崩掉，
  // 且抛的是裸 `TypeError`，没有 `ACTIVATE_ERROR_CODES` 稳定码、没有告警。
  // 源码 `world-info.js:5272-5280` 的 `reduce(..., {})` 有同样的洞；这里按加固处理，
  // 组名一律当作普通字符串键，行为对非原型名逐字不变。
  const grouped = Object.create(null)
  for (const entry of newEntries.filter((item) => item.group)) {
    entry.group.split(/,\s*/).filter((item) => item).forEach((group) => {
      if (!grouped[group]) grouped[group] = []
      grouped[group].push(entry)
    })
  }
  if (Object.keys(grouped).length === 0) {
    return { before, after: before, winners, losers, groupWinners }
  }

  const removeEntry = (entry) => {
    const index = newEntries.indexOf(entry)
    if (index >= 0) newEntries.splice(index, 1)
    losers.push(entry)
    if (typeof ctx.onRemove === 'function') ctx.onRemove(entry)
  }
  const removeAllBut = (group, chosen) => {
    for (const entry of group) {
      if (entry === chosen) continue
      removeEntry(entry)
    }
  }

  // 5218-5259：时效过滤，并算出「组内是否有 sticky」。
  const hasStickyMap = new Map()
  for (const [key, group] of Object.entries(grouped)) {
    hasStickyMap.set(key, false)
    const stickyEntries = group.filter((entry) => ctx.activeSticky.has(entry._plugin.key))
    if (stickyEntries.length) {
      for (const entry of group) {
        if (stickyEntries.includes(entry)) continue
        removeEntry(entry)
      }
      hasStickyMap.set(key, true)
    }
    for (const entry of group.filter((item) => ctx.activeCooldown.has(item._plugin.key))) removeEntry(entry)
    for (const entry of group.filter((item) => ctx.activeDelay.has(item._plugin.key))) removeEntry(entry)
  }

  // 5173-5209：组评分，只保留命中关键词数最多者。
  for (const [key, group] of Object.entries(grouped)) {
    const stillIn = group.filter((entry) => newEntries.includes(entry))
    if (!settings.world_info_use_group_scoring && !group.some((entry) => entry.useGroupScoring)) continue
    if (hasStickyMap.get(key)) continue
    const scores = stillIn.map((entry) => ctx.getScore(entry))
    const maxScore = scores.length ? Math.max(...scores) : 0
    for (let i = 0; i < stillIn.length; i += 1) {
      const isScored = stillIn[i].useGroupScoring ?? settings.world_info_use_group_scoring
      if (!isScored) continue
      if (scores[i] < maxScore) {
        removeEntry(stillIn[i])
        stillIn.splice(i, 1)
        scores.splice(i, 1)
        i -= 1
      }
    }
  }

  // 5302-5355：逐组选 winner。
  for (const [key, group] of Object.entries(grouped)) {
    const stillIn = group.filter((entry) => newEntries.includes(entry))
    if (hasStickyMap.get(key)) {
      for (const entry of stillIn) winners.push(entry)
      continue
    }
    if ([...allActivatedEntries.values()].some((entry) => entry.group === key)) {
      removeAllBut(stillIn, null)
      continue
    }
    if (stillIn.length <= 1) {
      if (stillIn.length === 1) winners.push(stillIn[0])
      continue
    }
    const prios = stillIn.filter((entry) => entry.groupOverride).sort(sortFn)
    if (prios.length) {
      removeAllBut(stillIn, prios[0])
      winners.push(prios[0])
      groupWinners.push({ group: key, winner: prios[0]._plugin.key, method: 'group_override' })
      continue
    }
    const totalWeight = stillIn.reduce((sum, entry) => sum + (entry.groupWeight ?? constantNumber('DEFAULT_WEIGHT', 100)), 0)
    const rollValue = ctx.random ? ctx.random() * totalWeight : 0
    let currentWeight = 0
    let winner = null
    for (const entry of stillIn) {
      currentWeight += (entry.groupWeight ?? constantNumber('DEFAULT_WEIGHT', 100))
      if (rollValue <= currentWeight) {
        winner = entry
        break
      }
    }
    if (!winner) {
      // 5348-5351：源码在这里**什么都不删**，继续下一组。
      groupWinners.push({ group: key, winner: null, method: 'no_winner', roll: rollValue, totalWeight })
      continue
    }
    removeAllBut(stillIn, winner)
    winners.push(winner)
    groupWinners.push({ group: key, winner: winner._plugin.key, method: 'weighted_random', roll: rollValue, totalWeight })
  }

  return {
    before,
    after: newEntries.map((entry) => entry._plugin.key),
    winners: winners.map((entry) => entry._plugin.key),
    losers: losers.map((entry) => entry._plugin.key),
    groupWinners,
  }
}

/**
 * 把扫描期条目转成对外形状（去掉内部 `__entryId`，补 `_plugin` 元数据）。
 *
 * @param {object} entry - 扫描期条目。
 * @returns {object} 对外条目。
 */
function publicEntry(entry) {
  const { __entryId, decorators, ...rest } = entry
  void __entryId
  return {
    ...rest,
    decorators,
    _plugin: {
      ...entry._plugin,
      reasons: [...entry._plugin.reasons],
    },
  }
}

/**
 * 分配目标槽位（第 7.4 节第 8 步），位置语义照抄 `world-info.js:5093-5143`。
 *
 * @param {object} entry - 扫描期条目。
 * @param {object} settings - 设置（本函数暂不消费，保留给后续策略）。
 * @returns {{position: number, positionName: string, depth: number|null, role: number|null, outletName: string}} 槽位。
 */
function slotOf(entry, settings) {
  void settings
  const defaultDepth = constantNumber('DEFAULT_DEPTH', 4)
  const isAtDepth = entry.position === WORLD_INFO_POSITION.atDepth
  return {
    position: entry.position,
    positionName: POSITION_NAME_BY_VALUE[entry.position] ?? 'before',
    depth: isAtDepth ? (entry.depth ?? defaultDepth) : null,
    role: isAtDepth ? (entry.role ?? 0) : null,
    outletName: entry.position === WORLD_INFO_POSITION.outlet ? entry.outletName : '',
  }
}

/**
 * 把状态值翻成名字，供 trace 阅读。
 * @param {number} state - 状态值。
 * @returns {string} 状态名。
 */
function scanStateName(state) {
  const found = Object.entries(SCAN_STATE).find(([, value]) => value === state)
  return found ? found[0].toLowerCase() : String(state)
}

/**
 * 追加一条 trace 记录，带单调递增序号。
 * @param {object[]} trace - trace 数组。
 * @param {string} phase - 阶段名（{@link TRACE_PHASES}）。
 * @param {object} payload - 记录内容。
 * @returns {void}
 */
function record(trace, phase, payload) {
  trace.push({ seq: trace.length + 1, phase, ...payload })
}

/**
 * 构造一条告警。
 * @param {string} code - 稳定告警码。
 * @param {string} message - 中文说明。
 * @returns {{code: string, message: string}} 告警对象。
 */
function warning(code, message) {
  return { code, message }
}

/**
 * 构造一个带稳定码的错误。
 * @param {string} code - {@link ACTIVATE_ERROR_CODES} 里的码。
 * @param {string} reason - 中文说明。
 * @returns {Error} 错误对象，`code` 已置位。
 */
function activateError(code, reason) {
  const error = new Error(`${code}: ${reason}`)
  error.code = code
  return error
}
