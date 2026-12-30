/**
 * 世界书的**导入与规范化**：把来源文件的形状收束成插件内的稳定数据模型。
 *
 * 设计依据
 * --------
 * - 第 7.2 节（数据模型与稳定标识）：
 *   1. **书 ID 在插件内稳定，条目键使用 `bookId + entryId`**。酒馆的 `uid`
 *      **仅在所属书内解释**（源码去重键是 `` `${entry.world}.${entry.uid}` ``，
 *      `world-info.js:4685`、`:4956`），因此导入两本同样从 uid 0 开始的书
 *      **不能互相覆盖**。本模块把条目键固定为 {@link bookEntryKey} 的
 *      `` `${bookId}::${entryId}` ``，{@link collectEntryIndex} 是这条约束的可执行检查。
 *   2. 导入器必须分别标记 `world_json`、`character_book_v2`、其他明确版本的
 *      CharacterBook、`native_story_bible`。**不能用同一个数组索引代替所有 uid**：
 *       - 独立世界书的顶层 `entries` 是 **uid→entry 对象**（`src/endpoints/worldinfo.js:116-118`
 *         以 `'entries' in payload` 作为唯一硬校验）；
 *       - Tavern V2 角色卡内 `character_book.entries` 是 **数组**
 *         （`src/types/spec-v2.d.ts:32`），书层还有 `scan_depth` / `token_budget` /
 *         `recursive_scanning`（`:28-30`）。
 *       本模块在 {@link classifyWorldbook} 里按**形状 + 特征键**区分，并在
 *       {@link importWorldbook} 里对数组元素按 `entry.id` 取值、缺 id 才用下标兜底
 *       （与 `world-info.js:5503-5505` 同规则），因此 uid 与数组下标不是同一个概念。
 *   3. 同时保存 `rawOriginal` 与规范化字段：原始文件用于**未修改导出**及诊断
 *      （{@link exportRaw}），修改后导出使用**明确的字段映射**回写并保留未知字段
 *      （{@link exportNormalized}）。**两者不是一个保证**，所以也由两组不同的检查覆盖：
 *      原件导出断言逐字节相等，编辑后导出断言**语义等价**（重新导入后规范字段一致）。
 *
 * - 第 8.4 节（不移动原项目的迁移策略）：迁移流程是
 *   「枚举 → 原件备份 → 识别格式 → 生成规范化副本 → 输出兼容报告 → 确认导入 → 增量索引」。
 *   {@link importWorldbook} 一次做完「原件备份 + 识别 + 规范化副本 + 报告」四步，
 *   并且**无法识别的文件仍然可导入**（`sourceFormat: 'unknown'`）——第 8.4 节要求
 *   「无法识别的文件留在导入记录中，不猜格式后覆盖」。
 *
 * 字段名与字段目录
 * ----------------
 * 条目上的**酒馆键名逐字符照抄** `assets/compat/worldbook-fields.json` 的 `path`。
 * {@link entryFieldNames} 直接从目录里取 `entries[uid].*` 的字段名，只保留
 * `area` 为「基础条目 / 匹配 / 位置 / 递归 / 概率和组 / 时间效果 / 特殊能力」的条目
 * （{@link ENTRY_FIELD_AREAS}），**不改名、不缩写**。目录不可读时降级为与
 * `world-info.js:4002-4045` 的 `newWorldInfoEntryDefinition` 同名的字面量清单，
 * 并记 `FIELD_CATALOG_UNAVAILABLE`，不静默假装全认识。
 *
 * 不落盘的运行时字段
 * ------------------
 * 目录登记了三个**运行时字段**：`entries[uid].decorators`（`world-info.js:4516-4522`
 * 每次扫描前从 `content` 解析）、`entries[uid].hash`（同处，由整条条目序列化后取哈希）、
 * `entries[uid].world`（`:4403` 加载时注入）。源码明确它们**不落盘**，所以本模块
 * **不凭空生成**这三个字段；文件里真出现了就原样保留并记进
 * `_plugin.runtimeOnlyKeys`（{@link RUNTIME_ONLY_ENTRY_FIELDS}）。
 *
 * 书层与条目字段分开
 * ------------------
 * 书层的 `scan_depth` / `token_budget` / `recursive_scanning` 等键一律进
 * {@link importWorldbook} 返回值的 `bookLevel`，**不与条目字段混在一起**。
 * 注意酒馆 1.18.0 的 `convertCharacterBook`（`world-info.js:5498-5555`）**从不读取**
 * 这三个书层键（目录 WB-I-07/08/09 标为 medium），本模块照实保留并记
 * `CHARACTER_BOOK_BOOK_LEVEL_IGNORED_BY_TAVERN`，不假装酒馆会用它们。
 *
 * 保留未知字段
 * ------------
 * 规范化**不按白名单裁剪**：条目级未知键、未知的 `extensions.*` 键、书层未知键
 * 全部原样搬运，只把「最外层未知路径」登记进 `unknownFields` 供报告使用。
 * `extensions` 对象按目录 WB-S-08 的说明**完整保留**，用于无损回写。
 *
 * 三种外部格式的字段级转换（WB-01 / WB-02）
 * -----------------------------------------
 * Novel Lorebook、Agnai Memory Book、Risu Lorebook 的条目字段名与酒馆内部名**完全不同**，
 * 酒馆对这三种**都调用转换器**（`world-info.js:5448-5496` Novel、`:5358-5401` Agnai、
 * `:5403-5446` Risu）。本模块同样实现它们（{@link convertNovelLorebook} /
 * {@link convertAgnaiMemoryBook} / {@link convertRisuLorebook}），把来源条目先映射成
 * **酒馆运行时内部名**的对象，再走统一的 {@link normalizeEntry}：
 *
 * - Risu 的条目在**顶层 `data`**（不是 `entries`），`key` 按逗号拆分并 trim，
 *   `activationPercent` 同时落到 `probability` 与 `useProbability`；
 * - Novel 读 `keys` / `text` / `displayName` / `enabled` / `contextConfig.budgetPriority`；
 * - Agnai 读 `keywords` / `entry` / `name` / `weight` / `enabled`。
 *
 * 转换器**不认识的键一律原样保留**（走 {@link normalizeEntry} 的未知字段通道），
 * 并把 `sourceFormat` / `converter` 记进条目的 `_plugin`，UI 才说得清"这条是从哪种
 * 文件来的"。容器键（`data` / `entries`）**不进 `bookLevel`**，否则整份原件会被
 * 存两遍。
 *
 * 只能存档、不能激活的书（raw-only）
 * ----------------------------------
 * 有些来源**一条可运行条目也产不出来**（元素不是对象、字段名一个都不认识）。
 * 这种书不再伪装成"导入成功 + 空条目"，而是显式标成：
 *
 * - `rawOnly: true`、`activationSupported: false`、`conversionGap` 说明缺什么；
 * - `entries`（可运行）为**空数组**，原件逐条进 `rawEntries`；
 * - `activate`（`worldbook-activate.js`）对这类书抛稳定码 `SOURCE_FORMAT_NOT_CONVERTED`，
 *   而不是扫一遍空关键词后返回零命中。
 *
 * 兼容等级
 * --------
 * 本模块达到 **C1（编辑兼容）**：世界书可导入、保存、重载与导出，未知字段不丢。
 * 它不做扫描与组装（C2 由 `worldbook-activate.js` 承担），也不执行任何后端调用。
 *
 * @module compat/worldbook-import
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { sha256Text } from '../lib/hashing.js'
import { atomicWriteJson, atomicWriteText, readBytesIfExists, readTextIfExists } from '../lib/fsx.js'
import { isSafeRelativePath } from '../lib/paths.js'
import { fieldsOf } from './field-catalog.js'
// 正文装饰器（`@@activate` / `@@dont_activate`）与激活器**共用同一份解析**（审计 B-02）。
// 就绪度此前只看 `constant` 与非空 `key`，于是 `@@activate` 条目被摘要判成「没有触发词」，
// 而激活器在关键词判定**之前**就把它激活了 —— 摘要与实跑给出相反的结论。
import {
  DECORATOR_ACTIVATE,
  DECORATOR_DONT_ACTIVATE,
  decoratorsOf,
  isBodyEmpty,
} from './worldbook-decorators.js'

// --------------------------------------------------------------------------
// 判据来源（逐条可回源复核）
// --------------------------------------------------------------------------

/**
 * 判据来源表：键是证据码，值是 `文件:行号`。
 *
 * 行号来自冻结版本 SillyTavern-release 1.18.0，与 `worldbook-fields.json` 的
 * `generatedFrom` 同一版本。行号只用于人工回源，**不参与任何判断逻辑**。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const SOURCES = Object.freeze({
  /** 独立世界书导入接口以 `'entries' in payload` 作为唯一硬校验，缺失返回 400。 */
  STANDALONE_ENTRIES_REQUIRED: 'src/endpoints/worldinfo.js:116-118',
  /** 独立世界书的 `name` / `extensions` 是可选书层字段。 */
  STANDALONE_BOOK_LEVEL: 'src/endpoints/worldinfo.js:51,55',
  /** 空书模板是 `{ entries: {} }`。 */
  STANDALONE_EMPTY_TEMPLATE: 'public/scripts/world-info.js:4337',
  /** CharacterBook 的规范定义（entries 是数组，书层有三个额外键）。 */
  CHARACTER_BOOK_SPEC: 'src/types/spec-v2.d.ts:25-52',
  /** 角色卡 V2 的内嵌书位置：`data.character_book`。 */
  CARD_V2_CHARACTER_BOOK: 'src/types/spec-v2.d.ts:16',
  /** `convertCharacterBook`：数组 → uid→entry 映射，并挂上 `originalData`。 */
  CHARACTER_BOOK_CONVERT: 'public/scripts/world-info.js:5498-5555',
  /** 缺 id 时用数组下标补齐。 */
  CHARACTER_BOOK_ID_FALLBACK: 'public/scripts/world-info.js:5503-5505',
  /** 逐字段映射（规范名 → 运行时内部名）。 */
  CHARACTER_BOOK_FIELD_MAP: 'public/scripts/world-info.js:5511-5550',
  /** 原始 extensions 完整保留在条目上，供无损回写。 */
  CHARACTER_BOOK_ROUND_TRIP_BAG: 'public/scripts/world-info.js:5548',
  /** 反向导出：uid → id。 */
  CHARACTER_BOOK_EXPORT_ID: 'src/endpoints/characters.js:671',
  /** 反向导出：position 被压成二值，完整值只存在 extensions.position。 */
  CHARACTER_BOOK_EXPORT_POSITION: 'src/endpoints/characters.js:680',
  /** 反向导出硬编码 use_regex: true，全仓库无读取点。 */
  CHARACTER_BOOK_EXPORT_USE_REGEX: 'src/endpoints/characters.js:681',
  /** 反向导出的 extensions 键全集。 */
  CHARACTER_BOOK_EXPORT_EXTENSIONS: 'src/endpoints/characters.js:682-715',
  /** useProbability 是唯一的驼峰例外键。 */
  CHARACTER_BOOK_USE_PROBABILITY_CAMEL: 'src/endpoints/characters.js:688',
  /** 运行时内部名 → 落盘/导出名 的权威映射表（36 条）。 */
  ORIGINAL_WI_DATA_KEY_MAP: 'public/scripts/world-info.js:2607-2643',
  /** 条目字段定义与默认值。 */
  ENTRY_DEFINITION: 'public/scripts/world-info.js:4002-4045',
  /** 新条目模板 = 定义里未标 excludeFromTemplate 的项的默认值。 */
  ENTRY_TEMPLATE: 'public/scripts/world-info.js:4047-4049',
  /** `key` 非数组时被强制修正为空数组。 */
  KEY_FORCED_ARRAY: 'public/scripts/world-info.js:2114-2117',
  /** `keysecondary` 非数组时被强制修正为空数组。 */
  KEYSECONDARY_FORCED_ARRAY: 'public/scripts/world-info.js:2120-2123',
  /** `characterFilter` 结构非法时整体重置为默认。 */
  CHARACTER_FILTER_DEFAULT: 'public/scripts/world-info.js:2126-2132',
  /** 条目去重键是 `${world}.${uid}`，证明 uid 只在书内解释。 */
  UID_SCOPED_DEDUPE: 'public/scripts/world-info.js:4685,4956',
  /** 新 uid 的分配算法（从 0 起找第一个空位）。 */
  UID_ASSIGN: 'public/scripts/world-info.js:4283-4297',
  /** 运行时字段不落盘：decorators / hash。 */
  RUNTIME_ONLY_FIELDS: 'public/scripts/world-info.js:4516-4522',
  /** 运行时字段不落盘：world。 */
  RUNTIME_WORLD_INJECT: 'public/scripts/world-info.js:4403',
  /** Novel Lorebook 的识别键。 */
  NOVEL_LOREBOOK_DETECT: 'public/scripts/world-info.js:5756',
  /** Novel Lorebook 的转换器。 */
  NOVEL_LOREBOOK_CONVERT: 'public/scripts/world-info.js:5448-5496',
  /** Agnai Memory Book 的识别键。 */
  AGNAI_DETECT: 'public/scripts/world-info.js:5762',
  /** Agnai Memory Book 的转换器。 */
  AGNAI_CONVERT: 'public/scripts/world-info.js:5358-5401',
  /** Risu Lorebook 的识别键。 */
  RISU_DETECT: 'public/scripts/world-info.js:5768',
  /** Risu Lorebook 的转换器。 */
  RISU_CONVERT: 'public/scripts/world-info.js:5403-5446',
  /** PNG 内嵌数据先取出 JSON 再走上面的判定分支。 */
  PNG_DETECT: 'public/scripts/world-info.js:5742-5744',
  /** 书层三键在规范里存在，但 1.18.0 的导入转换器从不读取。 */
  BOOK_LEVEL_V2_IGNORED: 'src/types/spec-v2.d.ts:28-30；world-info.js:5498-5555 无读取点',
})

// --------------------------------------------------------------------------
// 常量：格式、置信度、问题级别、诊断码
// --------------------------------------------------------------------------

/**
 * 来源格式取值。
 *
 * 前四项是第 7.2 节点名要求的；其余为「其他明确版本」与插件新增取值，
 * 逐条见 {@link describeWorldbookFormat}。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const WORLDBOOK_SOURCE_FORMAT = Object.freeze({
  /** 独立世界书：顶层 `entries` 是 **uid→entry 对象**。 */
  WORLD_JSON: 'world_json',
  /** Tavern V2 角色卡内 `character_book`：`entries` 是**数组**，书层带 V2 三键。 */
  CHARACTER_BOOK_V2: 'character_book_v2',
  /** CharacterBook 形状但**没有** V2 书层三键（其他明确版本）。 */
  CHARACTER_BOOK_LEGACY: 'character_book_legacy',
  /** 插件自己导出的格式，带 {@link NATIVE_FORMAT_MARKER} 标记。 */
  NATIVE_STORY_BIBLE: 'native_story_bible',
  /** 数组化的独立世界书（酒馆运行时内部形状的数组），uid 来自元素自身。 */
  WORLD_JSON_ARRAY: 'world_json_array',
  /** Novel Lorebook（顶层 `lorebookVersion`）。 */
  NOVEL_LOREBOOK: 'novel_lorebook',
  /** Agnai Memory Book（顶层 `kind === 'memory'`）。 */
  AGNAI_MEMORY_BOOK: 'agnai_memory_book',
  /** Risu Lorebook（顶层 `type === 'risu'`）。 */
  RISU_LOREBOOK: 'risu_lorebook',
  /** 无法识别，只能原件保存与人工查看。 */
  UNKNOWN: 'unknown',
})

/**
 * 全部可返回的格式取值。
 * @type {Readonly<string[]>}
 */
export const ALL_WORLDBOOK_SOURCE_FORMATS = Object.freeze(Object.values(WORLDBOOK_SOURCE_FORMAT))

/**
 * 已识别、但**不做字段级转换**的格式。
 *
 * **本列表现在是空的。** Novel / Agnai / Risu 三种格式在 0.2.0-rc.1 里已经各自
 * 实现酒馆同款转换器（见 {@link convertNovelLorebook} / {@link convertAgnaiMemoryBook} /
 * {@link convertRisuLorebook}），不再落到"只保留原件"这条路。
 *
 * 保留这个导出是为了让调用方的 `NOT_CONVERTED_FORMATS.includes(format)` 判定继续可用；
 * 它表达的是"**格式级**没有字段映射路径"，与"这份文件没产出可运行条目"
 * （{@link importWorldbook} 返回值的 `rawOnly`）是两件事。
 *
 * @type {Readonly<string[]>}
 */
export const NOT_CONVERTED_FORMATS = Object.freeze([])

/**
 * **有**字段级转换器、且转换器逐字对齐酒馆的外部格式 → 转换器出处。
 *
 * 键是 {@link WORLDBOOK_SOURCE_FORMAT} 的取值，值是 `文件:行号`。
 * 只用于报告与人工回源，不参与判断逻辑。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CONVERTED_FORMATS = Object.freeze({
  [WORLDBOOK_SOURCE_FORMAT.NOVEL_LOREBOOK]: SOURCES.NOVEL_LOREBOOK_CONVERT,
  [WORLDBOOK_SOURCE_FORMAT.AGNAI_MEMORY_BOOK]: SOURCES.AGNAI_CONVERT,
  [WORLDBOOK_SOURCE_FORMAT.RISU_LOREBOOK]: SOURCES.RISU_CONVERT,
})

/**
 * 第 7.2 节点名要求的四种格式（本模块必须能区分的最小集合）。
 * @type {Readonly<string[]>}
 */
export const DESIGN_WORLDBOOK_SOURCE_FORMATS = Object.freeze([
  WORLDBOOK_SOURCE_FORMAT.WORLD_JSON,
  WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_V2,
  WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_LEGACY,
  WORLDBOOK_SOURCE_FORMAT.NATIVE_STORY_BIBLE,
])

/**
 * 条目形状：数组/映射里单个元素用的是哪一套键名。
 *
 * @type {Readonly<{INTERNAL: 'internal', CHARACTER_BOOK: 'character_book'}>}
 */
export const ENTRY_SHAPE = Object.freeze({
  /** 酒馆运行时内部名（`uid` / `key` / `keysecondary` …）。 */
  INTERNAL: 'internal',
  /** CharacterBook 规范名（`keys` / `secondary_keys` / `insertion_order` …）。 */
  CHARACTER_BOOK: 'character_book',
})

/**
 * 标记「这份书已经过 {@link importWorldbook} 规范化」。
 *
 * 调用方**不得**用 `Array.isArray(book.entries)` 之类的形状猜测来判断：
 * 原始 SillyTavern CharacterBook 的 `entries` **也是数组**，猜法会把它当成内部结构，
 * 于是 `keys` / `secondary_keys` / `insertion_order` 原样进入激活器，主关键词永远匹配不上。
 * 判别式必须是一个显式标记，不能是输入形状的副产品。
 *
 * @type {string}
 */
export const NORMALIZED_FORMAT = 'normalized'

/**
 * 判断一个书对象是否已经规范化（可直接送入 {@link activate}）。
 *
 * @param {unknown} book - 待判断的书对象。
 * @returns {boolean} 已规范化返回 `true`。
 */
export function isNormalizedBook(book) {
  return book !== null && typeof book === 'object' && book.format === NORMALIZED_FORMAT
}

/** 置信度取值。 */
export const CONFIDENCE = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
})

/** 问题级别。 */
export const ISSUE_LEVEL = Object.freeze({
  /** 导入被拒绝，或数据无法使用。 */
  ERROR: 'error',
  /** 可导入，但内容会被改写或与酒馆行为不同。 */
  WARNING: 'warning',
  /** 仅为说明。 */
  INFO: 'info',
})

/**
 * 本模块**抛出**的稳定诊断码。全部通过 `error.code` 暴露，
 * `message` 形如 `` `${code}: 中文说明` ``。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const WORLDBOOK_ERROR_CODES = Object.freeze({
  /** 顶层不是 JSON 对象。 */
  ROOT_NOT_OBJECT: 'ROOT_NOT_OBJECT',
  /** 顶层没有 `entries`（独立世界书的唯一硬校验，`worldinfo.js:116-118`）。 */
  ENTRIES_MISSING: 'ENTRIES_MISSING',
  /** **`entries` 既不是对象也不是数组** —— 稳定拒绝码。 */
  ENTRIES_NOT_OBJECT_NOR_ARRAY: 'ENTRIES_NOT_OBJECT_NOR_ARRAY',
  /** `sourceName` 给了但不是字符串。 */
  SOURCE_NAME_INVALID: 'SOURCE_NAME_INVALID',
  /** `rawText` 给了但不是字符串。 */
  RAW_TEXT_NOT_STRING: 'RAW_TEXT_NOT_STRING',
  /** `rawText` 与同时提供的解析对象不是同一个 JSON 值。 */
  RAW_TEXT_JSON_MISMATCH: 'RAW_TEXT_JSON_MISMATCH',
  /** 没有 `json` 也没有 `rawText`，无从导入。 */
  INPUT_MISSING: 'INPUT_MISSING',
  /** 只给了 `rawText` 且它不是合法 JSON。 */
  RAW_TEXT_NOT_JSON: 'RAW_TEXT_NOT_JSON',
  /** 传给 {@link normalizeEntry} 的条目不是对象。 */
  ENTRY_NOT_OBJECT: 'ENTRY_NOT_OBJECT',
  /**
   * Risu Lorebook 的 `data` 缺失或不是数组。
   *
   * **不能**退回 `ENTRIES_MISSING`：Risu 的条目根本不在 `entries` 下
   * （`world-info.js:5406` 读的是 `inputObj.data`），报那条码会把调用方引到错误的
   * 字段上去修。
   */
  RISU_DATA_NOT_ARRAY: 'RISU_DATA_NOT_ARRAY',
  /** Novel Lorebook 的 `entries` 缺失或不是数组（转换器按数组遍历，`:5453`）。 */
  NOVEL_ENTRIES_NOT_ARRAY: 'NOVEL_ENTRIES_NOT_ARRAY',
  /** Agnai Memory Book 的 `entries` 缺失或不是数组（转换器按数组遍历，`:5361`）。 */
  AGNAI_ENTRIES_NOT_ARRAY: 'AGNAI_ENTRIES_NOT_ARRAY',
  /** {@link exportRaw} 拿到的记录没有 `rawOriginal`。 */
  RAW_ORIGINAL_MISSING: 'RAW_ORIGINAL_MISSING',
})

/**
 * `warnings` 里会用到的稳定告警码。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const WORLDBOOK_WARNING_CODES = Object.freeze({
  /** 未给 `sourceFormat`，已用 {@link classifyWorldbook} 自动判定。 */
  SOURCE_FORMAT_AUTO: 'SOURCE_FORMAT_AUTO',
  /** 格式未识别，未做形状相关的字段映射。 */
  SOURCE_FORMAT_UNKNOWN: 'SOURCE_FORMAT_UNKNOWN',
  /**
   * 该格式的条目字段**没有被转换**，规范化结果的 `key` / `content` 会是空的。
   *
   * 0.2.0-rc.1 之后 Novel / Agnai / Risu 都实现了转换器，这条告警只在
   * **raw-only**（一条可运行条目也没产出）时出现，见
   * {@link WORLDBOOK_WARNING_CODES.RAW_ONLY_NO_RUNNABLE_ENTRIES}。
   */
  SOURCE_FORMAT_NOT_CONVERTED: 'SOURCE_FORMAT_NOT_CONVERTED',
  /** Novel / Agnai / Risu 的条目已按酒馆同款转换器映射成内部名条目。 */
  SOURCE_FORMAT_CONVERTED: 'SOURCE_FORMAT_CONVERTED',
  /**
   * 这本书**一条可运行条目也产不出来**：`entries` 为空，原件进 `rawEntries`。
   *
   * 旧行为是把这些元素照旧放进 `entries`，得到空 `key` / 空 `content` 的条目——
   * "导入成功"于是与"内容去哪了"同时成立，拿去激活就是静默零命中。
   */
  RAW_ONLY_NO_RUNNABLE_ENTRIES: 'RAW_ONLY_NO_RUNNABLE_ENTRIES',
  /** 格式是字符串但不在取值清单里。 */
  SOURCE_FORMAT_UNRECOGNIZED: 'SOURCE_FORMAT_UNRECOGNIZED',
  /** 字段目录不可读，条目字段名清单已降级为与源码同名的字面量。 */
  FIELD_CATALOG_UNAVAILABLE: 'FIELD_CATALOG_UNAVAILABLE',
  /** 没给 `sourceName`，书 ID 改由内容派生（重复导入同一文件仍是同一本书）。 */
  BOOK_ID_FROM_CONTENT: 'BOOK_ID_FROM_CONTENT',
  /** 没给 `rawText`，`rawOriginal` 是规范化 JSON 的再序列化，不保证逐字节等于原文件。 */
  RAW_ORIGINAL_RESERIALIZED: 'RAW_ORIGINAL_RESERIALIZED',
  /** 书里一个条目都没有。 */
  EMPTY_ENTRIES: 'EMPTY_ENTRIES',
  /** 条目缺 id，已用数组下标兜底（`world-info.js:5503-5505`）。 */
  ENTRY_ID_FROM_INDEX: 'ENTRY_ID_FROM_INDEX',
  /** 同书内出现重复 uid；酒馆会后者覆盖前者，本模块改为加后缀去重并保留两条。 */
  ENTRY_ID_DUPLICATE_DISAMBIGUATED: 'ENTRY_ID_DUPLICATE_DISAMBIGUATED',
  /** 数组元素不是对象，已跳过。 */
  ENTRY_NOT_OBJECT: 'ENTRY_NOT_OBJECT',
  /** `key` / `keysecondary` 不是数组，已按源码强制为空数组。 */
  KEY_FORCED_ARRAY: 'KEY_FORCED_ARRAY',
  /** 字段值与目录登记的类型不符，**原值保留**，不静默改写。 */
  FIELD_TYPE_UNEXPECTED: 'FIELD_TYPE_UNEXPECTED',
  /** CharacterBook 的书层三键在 1.18.0 不被读取，只作保留。 */
  CHARACTER_BOOK_BOOK_LEVEL_IGNORED_BY_TAVERN: 'CHARACTER_BOOK_BOOK_LEVEL_IGNORED_BY_TAVERN',
  /** CharacterBook 顶层 `case_sensitive` / `name` / `priority` 不被转换器读取，原样保留。 */
  CHARACTER_BOOK_TOP_LEVEL_KEY_UNUSED: 'CHARACTER_BOOK_TOP_LEVEL_KEY_UNUSED',
  /** CharacterBook 条目缺 `enabled`，按源码 `disable = !enabled` 视为禁用。 */
  CHARACTER_BOOK_ENABLED_MISSING: 'CHARACTER_BOOK_ENABLED_MISSING',
  /** 书层带 `entries` 以外的未知键，已原样保留在 `bookLevel`。 */
  BOOK_LEVEL_UNKNOWN_KEYS: 'BOOK_LEVEL_UNKNOWN_KEYS',
})

/** 本模块达到的兼容等级（第 6.1 节）。 */
export const WORLDBOOK_IMPORT_CAPABILITY = 'C1'

/** 稳定书 ID 的哈希命名空间；改它等于让全部既有书 ID 失效，只能随大版本改。 */
export const WORLDBOOK_ID_NAMESPACE = 'novel-workshop/worldbook/v1'

/** 稳定书 ID 的前缀。 */
export const BOOK_ID_PREFIX = 'wb-'

/** 稳定书 ID 保留的十六进制位数（与 `preset-revision.js` 的 16 位一致）。 */
export const BOOK_ID_HEX_LENGTH = 16

/** 条目键的分隔符，与 `worldbook-activate.js` 的 `entryKey` 保持一致。 */
export const ENTRY_KEY_SEPARATOR = '::'

/**
 * 插件新增格式的标记键（顶层）。**故意不用酒馆的键名**，
 * 避免与 `name` / `extensions` / `entries` 等既有键冲突。
 * @type {string}
 */
export const NATIVE_FORMAT_MARKER = 'novelWorkshopWorldbook'

/** {@link NATIVE_FORMAT_MARKER} 里的格式标识。 */
export const NATIVE_FORMAT_ID = 'novel_workshop_worldbook'

/** 插件自有格式的当前版本号。 */
export const NATIVE_FORMAT_VERSION = 1

/**
 * 条目字段的 `area` 白名单（第 7.2 节的字段分层）。
 *
 * 「仅展示」「书层」「全局设置」「导入格式」「装饰器」「引擎常量」等 area
 * **不在**条目对象上materialize：它们要么属于书层，要么是纯前端状态，
 * 要么是运行时字段。文件里出现了仍然原样保留，只是不参与默认值填充。
 *
 * @type {Readonly<string[]>}
 */
export const ENTRY_FIELD_AREAS = Object.freeze([
  '基础条目',
  '匹配',
  '位置',
  '递归',
  '概率和组',
  '时间效果',
  '特殊能力',
])

/**
 * 运行时字段：源码明确**不落盘**，本模块不凭空生成。
 * @type {Readonly<string[]>}
 */
export const RUNTIME_ONLY_ENTRY_FIELDS = Object.freeze(['decorators', 'hash', 'world'])

/**
 * 条目字段的默认值，逐条取自 `world-info.js:4002-4045` 的
 * `newWorldInfoEntryDefinition[].default`（也就是 `newWorldInfoEntryTemplate`
 * 的取值，`:4047-4049`），与字段目录 `default` 列同值。
 *
 * `characterFilter` 不在模板里（它由 `:2126-2132` 单独兜底），此处按该处字面量登记。
 *
 * @type {Readonly<Record<string, unknown>>}
 */
export const ENTRY_FIELD_DEFAULTS = Object.freeze({
  uid: 0,
  key: Object.freeze([]),
  keysecondary: Object.freeze([]),
  comment: '',
  content: '',
  disable: false,
  constant: false,
  selectiveLogic: 0,
  order: 100,
  position: 0,
  depth: 4,
  role: 0,
  outletName: '',
  excludeRecursion: false,
  preventRecursion: false,
  delayUntilRecursion: 0,
  useProbability: true,
  probability: 100,
  group: '',
  groupWeight: 100,
  groupOverride: false,
  useGroupScoring: null,
  scanDepth: null,
  caseSensitive: null,
  matchWholeWords: null,
  selective: true,
  matchPersonaDescription: false,
  matchCharacterDescription: false,
  matchCharacterPersonality: false,
  matchCharacterDepthPrompt: false,
  matchScenario: false,
  matchCreatorNotes: false,
  characterFilter: Object.freeze({ isExclude: false, names: Object.freeze([]), tags: Object.freeze([]) }),
  sticky: null,
  cooldown: null,
  delay: null,
  automationId: '',
  triggers: Object.freeze([]),
  vectorized: false,
  ignoreBudget: false,
  extensions: Object.freeze({}),
})

/**
 * 目录不可读时的条目字段名清单（顺序与 `newWorldInfoEntryDefinition` 一致）。
 * @type {Readonly<string[]>}
 */
export const FALLBACK_ENTRY_FIELDS = Object.freeze([
  'uid', 'key', 'keysecondary', 'comment', 'content', 'disable', 'constant',
  'selectiveLogic', 'order', 'position', 'depth', 'role', 'outletName',
  'excludeRecursion', 'preventRecursion', 'delayUntilRecursion',
  'useProbability', 'probability', 'group', 'groupWeight', 'groupOverride', 'useGroupScoring',
  'scanDepth', 'caseSensitive', 'matchWholeWords', 'selective',
  'matchPersonaDescription', 'matchCharacterDescription', 'matchCharacterPersonality',
  'matchCharacterDepthPrompt', 'matchScenario', 'matchCreatorNotes', 'characterFilter',
  'sticky', 'cooldown', 'delay', 'automationId', 'triggers', 'vectorized', 'ignoreBudget',
  'extensions',
])

/**
 * CharacterBook 条目的规范键（`spec-v2.d.ts:35-52`）。
 * @type {Readonly<string[]>}
 */
export const CHARACTER_BOOK_ENTRY_KEYS = Object.freeze([
  'keys', 'content', 'extensions', 'enabled', 'insertion_order', 'case_sensitive',
  'name', 'priority', 'id', 'comment', 'selective', 'secondary_keys', 'constant', 'position',
])

/**
 * CharacterBook 顶层键里**转换器实际读取**的部分（`world-info.js:5511-5550`）。
 * @type {Readonly<string[]>}
 */
export const CHARACTER_BOOK_USED_ENTRY_KEYS = Object.freeze([
  'keys', 'secondary_keys', 'comment', 'content', 'constant', 'selective',
  'insertion_order', 'enabled', 'position', 'id', 'extensions',
])

/**
 * CharacterBook 顶层键里**转换器不读取**的部分：原样保留并记警告。
 *
 * `case_sensitive` 只在规范里存在（`spec-v2.d.ts:41`），转换器只认
 * `extensions.case_sensitive`（`:5533`）；`name` / `priority` 同理。
 *
 * @type {Readonly<string[]>}
 */
export const CHARACTER_BOOK_UNUSED_ENTRY_KEYS = Object.freeze(['case_sensitive', 'name', 'priority'])

/**
 * CharacterBook 的书层键（`spec-v2.d.ts:26-31`）。这些键**单独保存**在
 * `bookLevel` 里，不与条目字段混在一起。
 * @type {Readonly<string[]>}
 */
export const CHARACTER_BOOK_BOOK_LEVEL_KEYS = Object.freeze([
  'name', 'description', 'scan_depth', 'token_budget', 'recursive_scanning', 'extensions',
])

/**
 * 书层里酒馆 1.18.0 **不读取**的 V2 三键（目录 WB-I-07/08/09）。
 * @type {Readonly<string[]>}
 */
export const CHARACTER_BOOK_IGNORED_BOOK_LEVEL_KEYS = Object.freeze([
  'scan_depth', 'token_budget', 'recursive_scanning',
])

/**
 * 独立世界书的书层键（`worldinfo.js:51,55`，目录 WB-I-02/03）。
 * @type {Readonly<string[]>}
 */
export const STANDALONE_BOOK_LEVEL_KEYS = Object.freeze(['name', 'extensions'])

/**
 * `extensions.<键>` → 条目内部字段名，逐条取自 `world-info.js:2608-2643` 的
 * `originalWIDataKeyMap`，并补上该表 `caveats` 点名的三个例外：
 * `outlet_name`（编辑器单独写，`:3617`）、`useProbability`（唯一驼峰例外，
 * `characters.js:688`）、`character_filter`（由 `...entry.extensions` 透传）。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const EXTENSION_KEY_TO_FIELD = Object.freeze({
  display_index: 'displayIndex',
  exclude_recursion: 'excludeRecursion',
  prevent_recursion: 'preventRecursion',
  delay_until_recursion: 'delayUntilRecursion',
  depth: 'depth',
  probability: 'probability',
  position: 'position',
  role: 'role',
  match_whole_words: 'matchWholeWords',
  use_group_scoring: 'useGroupScoring',
  case_sensitive: 'caseSensitive',
  match_persona_description: 'matchPersonaDescription',
  match_character_description: 'matchCharacterDescription',
  match_character_personality: 'matchCharacterPersonality',
  match_character_depth_prompt: 'matchCharacterDepthPrompt',
  match_scenario: 'matchScenario',
  match_creator_notes: 'matchCreatorNotes',
  scan_depth: 'scanDepth',
  automation_id: 'automationId',
  vectorized: 'vectorized',
  group_override: 'groupOverride',
  group_weight: 'groupWeight',
  sticky: 'sticky',
  cooldown: 'cooldown',
  delay: 'delay',
  triggers: 'triggers',
  ignore_budget: 'ignoreBudget',
  outlet_name: 'outletName',
  useProbability: 'useProbability',
  character_filter: 'characterFilter',
})

/**
 * 条目内部字段名 → `extensions.<键>`，即 {@link EXTENSION_KEY_TO_FIELD} 的反表。
 * @type {Readonly<Record<string, string>>}
 */
export const FIELD_TO_EXTENSION_KEY = Object.freeze(
  Object.fromEntries(Object.entries(EXTENSION_KEY_TO_FIELD).map(([key, field]) => [field, key])),
)

/**
 * 条目内部字段名 → CharacterBook 顶层键，取自 `originalWIDataKeyMap`
 * 与 `characters.js:670-681` 的导出体。
 * @type {Readonly<Record<string, string>>}
 */
export const FIELD_TO_CHARACTER_BOOK_KEY = Object.freeze({
  key: 'keys',
  keysecondary: 'secondary_keys',
  comment: 'comment',
  content: 'content',
  constant: 'constant',
  selective: 'selective',
  order: 'insertion_order',
  uid: 'id',
})

/** 未知键登记时，条目路径的统一写法（用条目 ID 而不是数组下标）。 */
const ENTRY_PATH_PREFIX = 'entries'

// --------------------------------------------------------------------------
// 小工具
// --------------------------------------------------------------------------

/**
 * 是否为普通对象（排除 `null` 与数组）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象返回 `true`。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 对象是否有该自有键。
 * @param {unknown} object - 任意值。
 * @param {string} key - 键名。
 * @returns {boolean} 有返回 `true`。
 */
function hasOwn(object, key) {
  return isPlainObject(object) && Object.prototype.hasOwnProperty.call(object, key)
}

/**
 * 写一个**自有**属性：`__proto__` 也走数据属性，而不是原型 setter。
 *
 * 条目字段名与书层键名都来自输入文件。`target[key] = value` 在 `key` 是
 * `__proto__` 时不会新建自有属性，而是调用 `Object.prototype.__proto__` 的
 * setter：值被静默丢掉，`target` 的 `[[Prototype]]` 反被换成用户可控对象
 * —— 于是「未知字段原样保留」变成「字段消失 + 该对象上所有属性读取都可能
 * 命中攻击者给的值」。`JSON.parse` 会把 `"__proto__"` 解析成**自有键**
 * （`Object.keys` 能枚举到），所以这不是理论输入。
 *
 * `Object.defineProperty` 创建的是数据属性，`JSON.stringify` 与 `Object.keys`
 * 都照常看到它，导出因此能逐字保留这个字段名。
 *
 * @param {Record<string, unknown>} target - 目标对象。
 * @param {string} key - 键名。
 * @param {unknown} value - 值。
 * @returns {void}
 */
function defineOwn(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
    return
  }
  target[key] = value
}

/**
 * 纯 JSON 深拷贝（只处理 JSON 值，不做引用图遍历）。
 * @param {unknown} value - 任意 JSON 值。
 * @returns {unknown} 深拷贝。
 */
function deepCopyJson(value) {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value))
}

/**
 * 深比较两个 JSON 值（键序无关）。
 * @param {unknown} a - 左值。
 * @param {unknown} b - 右值。
 * @returns {boolean} 相等返回 `true`。
 */
function deepEqualJson(a, b) {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, index) => deepEqualJson(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const left = Object.keys(a)
    const right = Object.keys(b)
    if (left.length !== right.length) return false
    return left.every((key) => hasOwn(b, key) && deepEqualJson(a[key], b[key]))
  }
  return false
}

/**
 * 去掉字符串开头的 BOM（`JSON.parse` 遇到 BOM 会抛错，酒馆导出的文件可能带 BOM）。
 * **只用于解析**：`rawOriginal` 与哈希用的仍是未剥的原始文本。
 * @param {string} text - 原始文本。
 * @returns {string} 去掉开头 BOM 的文本。
 */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 文件名的 id 规范化：去首尾空白 + Unicode NFC + 小写。
 *
 * 与 `preset-revision.js` 的 `normalizeName` 同规则、同理由：Windows 文件系统
 * 大小写不敏感，`Book.json` 与 `book.json` 实际是同一个文件，按大小写敏感取 ID
 * 会生成两个只差大小写的书目录。
 *
 * @param {string} sourceName - 原始文件名。
 * @returns {string} 规范化后的名字。
 */
function normalizeName(sourceName) {
  return sourceName.trim().normalize('NFC').toLowerCase()
}

/**
 * 把 `now` 归一成 ISO 8601 字符串。
 * @param {string|Date|undefined} now - 时间；`Date` 取 `toISOString()`，字符串原样返回。
 * @returns {string} ISO 8601 时间戳。
 */
function toIsoTimestamp(now) {
  if (now instanceof Date) return now.toISOString()
  if (typeof now === 'string' && now !== '') return now
  return new Date().toISOString()
}

/**
 * 构造一个带稳定码的错误。
 * @param {string} code - 见 {@link WORLDBOOK_ERROR_CODES}。
 * @param {string} reason - 中文说明。
 * @returns {Error} 带 `code` 的错误对象。
 */
function worldbookError(code, reason) {
  const error = new Error(`${code}: ${reason}`)
  error.code = code
  return error
}

/**
 * 构造一条证据记录。
 * @param {string} code - 稳定证据码。
 * @param {string} detail - 中文说明。
 * @param {string} [source] - `文件:行号`。
 * @returns {{code: string, detail: string, source: string|null}} 证据记录。
 */
function evidence(code, detail, source = undefined) {
  return { code, detail, source: source ?? null }
}

/**
 * 构造一条问题记录。
 * @param {string} code - 稳定诊断码。
 * @param {string} level - 见 {@link ISSUE_LEVEL}。
 * @param {string} detail - 中文说明。
 * @param {string} [source] - `文件:行号`。
 * @returns {{code: string, level: string, detail: string, source: string|null}} 问题记录。
 */
function issue(code, level, detail, source = undefined) {
  return { code, level, detail, source: source ?? null }
}

/**
 * 内容就绪度问题的四个类别（审计 DOMAIN-03）。
 *
 * 这四个是**原因**，不是结论：作者看到「这一条没有触发词」能立刻知道下一步做什么，
 * 而看到「0 条就绪」只能看到一个数字。每一个都对应 `worldbook-activate.js` 里一条真实
 * 的排除判据（见 `normalizeWorldbook` 里那张对照表）。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const WORLDBOOK_READINESS_REASONS = Object.freeze({
  /** `disable === true`（激活器 4689-4692）。 */
  DISABLED: 'disabled',
  /** 正文为空且有关键词路径（激活器 4939-4940 / 5088-5091）。 */
  EMPTY_CONTENT: 'emptyContent',
  /** 常驻条目正文为空 —— 它不需要触发词，别让作者去补一个他并不需要的词。 */
  CONSTANT_EMPTY_CONTENT: 'constantEmptyContent',
  /** 非常驻、非 sticky 且 `key` 为空（激活器 4793-4796）。 */
  NO_TRIGGER: 'noTrigger',
  /**
   * `@@activate` 条目剥离装饰器之后正文为空（审计 B-02）。
   *
   * 与 {@link CONSTANT_EMPTY_CONTENT} 同类：这条**不需要**触发词（激活器 4763-4767 直接
   * 激活），缺的是正文；把它归到 `noTrigger` 会让作者去补一个他并不需要的词。
   */
  DECORATOR_EMPTY_CONTENT: 'decoratorEmptyContent',
  /**
   * `@@dont_activate` 条目：**显式压制**，不是「格式不支持」。
   *
   * 激活器 4769-4772 直接排除它。这是一条作者写下的决定，界面必须把它说成「你让它别
   * 生效」，而不是「这份格式我们看不懂」——后者会把一个可用的书描述成坏的。
   */
  DECORATOR_SUPPRESSED: 'decoratorSuppressed',
})

/**
 * 造一条内容就绪度说明。
 *
 * 带上 `entryKey` 与 `label`：一本混合书里"哪几条不ready"才是可行动的信息，
 * 一句总数只能让人去逐条翻。`label` 在被截断时加省略号，因为它会显示在摘要行里。
 *
 * @param {object} entry - 规范化后的条目。
 * @param {string} reason - {@link WORLDBOOK_READINESS_REASONS} 之一。
 * @returns {{entryKey: string, label: string, reason: string, detail: string}} 说明。
 */
function readinessWarning(entry, reason) {
  const rawLabel = typeof entry.comment === 'string' && entry.comment !== ''
    ? entry.comment
    : (Array.isArray(entry.key) && entry.key.length > 0 ? String(entry.key[0]) : '')
  const label = rawLabel.length > 40 ? `${rawLabel.slice(0, 40)}…` : rawLabel
  const detail = {
    [WORLDBOOK_READINESS_REASONS.DISABLED]: '这一条被停用了，激活器会直接跳过它。',
    [WORLDBOOK_READINESS_REASONS.EMPTY_CONTENT]: '这一条有关键词但正文为空：命中之后没有任何内容可注入。',
    [WORLDBOOK_READINESS_REASONS.CONSTANT_EMPTY_CONTENT]: '这一条是常驻的，但正文为空：它会被直接激活，却没有任何内容可注入。',
    [WORLDBOOK_READINESS_REASONS.NO_TRIGGER]: '这一条既没有触发词、也不是常驻：激活器无从判断何时该选它。',
    [WORLDBOOK_READINESS_REASONS.DECORATOR_EMPTY_CONTENT]: '这一条写了 @@activate，但装饰器之后的正文为空：它每轮都会被选中，却没有任何内容可注入。',
    [WORLDBOOK_READINESS_REASONS.DECORATOR_SUPPRESSED]: '这一条写了 @@dont_activate：作者显式要求它不生效，激活器会直接排除它（不是格式问题）。',
  }[reason]
  return { entryKey: String(entry._plugin?.key ?? ''), label, reason, detail }
}

/**
 * Summarize the static readiness of normalized entries using activation's own gates.
 * @param {object[]} entries - normalized entries.
 * @param {boolean} rawOnly - whether activation is unsupported for this book.
 * @returns {{potentiallyActivatableEntryCount: number, readinessWarnings: object[]}} the readiness summary.
 */
function summarizeWorldbookReadiness(entries, rawOnly) {
  const readinessWarnings = []
  let potentiallyActivatableEntryCount = 0
  if (!rawOnly) {
    for (const entry of entries) {
      const content = typeof entry.content === 'string' ? entry.content : ''
      const hasContent = content !== ''
      const keys = Array.isArray(entry.key) ? entry.key.filter((item) => String(item ?? '').trim() !== '') : []
      if (entry.disable === true) {
        readinessWarnings.push(readinessWarning(entry, WORLDBOOK_READINESS_REASONS.DISABLED))
        continue
      }
      const decorators = decoratorsOf(content)
      if (decorators.includes(DECORATOR_DONT_ACTIVATE)) {
        readinessWarnings.push(readinessWarning(entry, WORLDBOOK_READINESS_REASONS.DECORATOR_SUPPRESSED))
        continue
      }
      if (decorators.includes(DECORATOR_ACTIVATE)) {
        if (isBodyEmpty(content)) {
          readinessWarnings.push(readinessWarning(entry, WORLDBOOK_READINESS_REASONS.DECORATOR_EMPTY_CONTENT))
          continue
        }
        potentiallyActivatableEntryCount += 1
        continue
      }
      if (entry.constant !== true && keys.length === 0) {
        readinessWarnings.push(readinessWarning(entry, WORLDBOOK_READINESS_REASONS.NO_TRIGGER))
        continue
      }
      if (!hasContent) {
        readinessWarnings.push(readinessWarning(
          entry,
          entry.constant === true
            ? WORLDBOOK_READINESS_REASONS.CONSTANT_EMPTY_CONTENT
            : WORLDBOOK_READINESS_REASONS.EMPTY_CONTENT,
        ))
        continue
      }
      potentiallyActivatableEntryCount += 1
    }
  }
  return { potentiallyActivatableEntryCount, readinessWarnings }
}

// --------------------------------------------------------------------------
// 字段目录：条目字段名与类型
// --------------------------------------------------------------------------

/** 缓存：`{names, types, degraded}`。 */
let entryFieldCache = null

/**
 * 从目录路径取条目字段名：`entries[uid].characterFilter.names` → `characterFilter`。
 *
 * @param {string} path - 目录里的 `path`。
 * @returns {string|null} 字段名，路径不匹配返回 `null`。
 */
function entryFieldNameFromPath(path) {
  if (typeof path !== 'string') return null
  const match = /^entries\[uid\]\.([A-Za-z_][A-Za-z0-9_]*)/.exec(path)
  return match === null ? null : match[1]
}

/**
 * 把目录的 `type` 列粗略归一成检查用的类别。
 *
 * 目录里的类型写法有 `number` / `string` / `boolean` / `string[]` / `enum{...}` /
 * `number|boolean` / `{isExclude:boolean,...}` 等；这里只区分
 * `array` / `boolean` / `number` / `string`，其余返回 `null`（不检查）。
 *
 * @param {string} type - 目录里的 `type`。
 * @returns {string|null} 类别，或 `null`。
 */
function typeCategory(type) {
  if (typeof type !== 'string') return null
  if (type.includes('[]')) return 'array'
  if (type.startsWith('enum{')) return 'number'
  if (type.startsWith('{')) return null
  if (type === 'boolean' || type.startsWith('boolean')) return 'boolean'
  if (type === 'number' || type.startsWith('number')) return 'number'
  if (type === 'string' || type.startsWith('string')) return 'string'
  return null
}

/**
 * 条目字段名与类型（来自字段目录，`area` 过滤见 {@link ENTRY_FIELD_AREAS}）。
 *
 * 结果按目录里的出现顺序返回，因此同一份输入永远得到同一份字段顺序。
 * 目录不可读或过滤后为空时降级为 {@link FALLBACK_ENTRY_FIELDS} 并把
 * `degraded` 置 `true`。
 *
 * @returns {{names: string[], types: Record<string, string|null>, degraded: boolean}} 索引。
 */
function entryFieldIndex() {
  if (entryFieldCache !== null) return entryFieldCache
  /** @type {string[]} */
  const names = []
  /** @type {Record<string, string|null>} */
  const types = {}
  let degraded = false
  try {
    for (const field of fieldsOf('worldbook')) {
      if (!ENTRY_FIELD_AREAS.includes(field.area)) continue
      const name = entryFieldNameFromPath(field.path)
      if (name === null) continue
      if (RUNTIME_ONLY_ENTRY_FIELDS.includes(name)) continue
      if (!names.includes(name)) names.push(name)
      const category = typeCategory(field.type)
      if (category !== null && types[name] === undefined) types[name] = category
    }
  } catch {
    degraded = true
  }
  if (names.length === 0) {
    degraded = true
    for (const name of FALLBACK_ENTRY_FIELDS) names.push(name)
  }
  entryFieldCache = { names, types, degraded }
  return entryFieldCache
}

/**
 * 条目对象上按目录登记名映射的字段名清单。
 *
 * 这是 {@link normalizeEntry} 会materialize的字段全集（含 `uid`、含 `extensions`），
 * 顺序与字段目录一致。运行时字段（{@link RUNTIME_ONLY_ENTRY_FIELDS}）**不在其中**。
 *
 * @returns {string[]} 字段名。
 */
export function entryFieldNames() {
  return [...entryFieldIndex().names]
}

/**
 * 字段目录的可用状态，供报告显式标注降级。
 * @returns {{degraded: boolean, count: number, areas: string[]}} 状态。
 */
export function entryFieldCatalogStatus() {
  const index = entryFieldIndex()
  return { degraded: index.degraded, count: index.names.length, areas: [...ENTRY_FIELD_AREAS] }
}

/**
 * 取某字段的默认值（深拷贝，调用方随便改）。
 * @param {string} name - 字段名。
 * @returns {unknown} 默认值，未登记返回 `undefined`。
 */
function defaultFor(name) {
  const value = ENTRY_FIELD_DEFAULTS[name]
  return value === undefined ? undefined : deepCopyJson(value)
}

/**
 * 值是否等于该字段的目录默认值。
 * @param {string} name - 字段名。
 * @param {unknown} value - 待比较值。
 * @returns {boolean} 等于默认值返回 `true`。
 */
function isDefaultValue(name, value) {
  return deepEqualJson(value, ENTRY_FIELD_DEFAULTS[name])
}

// --------------------------------------------------------------------------
// 稳定标识
// --------------------------------------------------------------------------

/**
 * 由来源文件名与作品 id 计算**稳定书 ID**。
 *
 * 幂等且与内容无关：同一 `(sourceName, projectId)` 永远得到同一个 ID，
 * 因此同一份世界书文件重复导入不会新建书，只会新增修订
 * （第 8.2 节的 `WorldbookRevision` 有 `id` + `revision`）。
 *
 * 文件名只以**规范化形式**参与（{@link normalizeName}），并且只出现在 ID 里：
 * 给人看的名字始终是记录里的 `sourceName`，改展示名不会改 ID。
 *
 * @param {string} sourceName - 原始文件名（如 `My Book.json`）。
 * @param {string} [projectId] - 作品 id；缺省按空串参与哈希。
 * @returns {string} `wb-` + 16 位十六进制。
 */
export function bookIdOf(sourceName, projectId) {
  const material = [WORLDBOOK_ID_NAMESPACE, projectId ?? '', normalizeName(sourceName)].join('\u0000')
  return `${BOOK_ID_PREFIX}${sha256Text(material).slice(0, BOOK_ID_HEX_LENGTH)}`
}

/**
 * 由**内容**计算稳定书 ID（没给 `sourceName` 时的兜底）。
 *
 * 与 {@link bookIdOf} 分开命名，因为两者的稳定性来源不同：按文件名派生的 ID
 * 在同一文件改名后会变（这是「同名 = 同一本书」的另一面），按内容派生的 ID
 * 与文件名无关、只与内容有关。
 *
 * @param {string} rawText - 原始文本。
 * @param {string} [projectId] - 作品 id。
 * @returns {string} `wb-` + 16 位十六进制。
 */
export function contentBookIdOf(rawText, projectId) {
  const material = [WORLDBOOK_ID_NAMESPACE, 'content', projectId ?? '', rawText].join('\u0000')
  return `${BOOK_ID_PREFIX}${sha256Text(material).slice(0, BOOK_ID_HEX_LENGTH)}`
}

/**
 * 条目的**稳定键**：`bookId + entryId`（第 7.2 节硬要求）。
 *
 * 酒馆源码的去重键是 `` `${entry.world}.${entry.uid}` ``（`world-info.js:4685`、`:4956`），
 * `uid` 只在所属书内解释。本函数把书标识换成插件内稳定的 `bookId`，语义相同，
 * 但**两本都从 uid 0 开始的书不会互相覆盖**。
 *
 * @param {string} bookId - 稳定书 ID。
 * @param {number|string} entryId - 书内条目 ID（对应酒馆 `uid`）。
 * @returns {string} 形如 `wb-xxxxxxxx::0` 的稳定键。
 */
export function bookEntryKey(bookId, entryId) {
  return `${bookId}${ENTRY_KEY_SEPARATOR}${entryId}`
}

/**
 * 把多本书的条目合并成一个按稳定键索引的视图，并报告键冲突。
 *
 * 这是第 7.2 节约束的**可执行检查**：只要每本书的 `bookId` 不同，
 * 即使它们的 `entryId` 全部从 0 开始，`collisions` 也必然为空。
 * 反过来说，`collisions` 非空就意味着有两本书共用了 `bookId`——
 * 那种情况下条目确实会互相覆盖，调用方必须先解决 ID 冲突。
 *
 * @param {object[]} books - {@link importWorldbook} 的返回值数组。
 * @returns {{index: Record<string, object>, collisions: Array<{key: string, bookIds: string[]}>, count: number, bookCount: number}} 索引结果。
 */
export function collectEntryIndex(books) {
  /** @type {Record<string, object>} */
  const index = {}
  /** @type {Map<string, string[]>} */
  const owners = new Map()
  let count = 0
  const list = Array.isArray(books) ? books : []
  for (const book of list) {
    const bookId = typeof book?.bookId === 'string' ? book.bookId : ''
    const entries = Array.isArray(book?.entries) ? book.entries : []
    for (const entry of entries) {
      const entryId = entry?.entryId ?? entry?.uid ?? 0
      const key = bookEntryKey(bookId, entryId)
      index[key] = entry
      const seen = owners.get(key)
      if (seen === undefined) owners.set(key, [bookId])
      else if (!seen.includes(bookId)) seen.push(bookId)
      count += 1
    }
  }
  /** @type {Array<{key: string, bookIds: string[]}>} */
  const collisions = []
  for (const [key, bookIds] of owners) {
    if (bookIds.length > 1) collisions.push({ key, bookIds })
  }
  return { index, collisions, count, bookCount: list.length }
}

// --------------------------------------------------------------------------
// 分类
// --------------------------------------------------------------------------

/**
 * 取顶层 `entries` 的形状。
 *
 * @param {unknown} entries - 顶层 `entries` 值。
 * @returns {'object'|'array'|'invalid'|'missing'} 形状。
 */
function entriesShapeOf(entries) {
  if (entries === undefined) return 'missing'
  if (Array.isArray(entries)) return 'array'
  if (isPlainObject(entries)) return 'object'
  return 'invalid'
}

/**
 * 单个元素是否像 CharacterBookEntry（规范名）。
 *
 * 判据是规范里**必填**的两个键之一：`keys`（`spec-v2.d.ts:36`）或
 * `insertion_order`（`:40`），外加 `content`（`:37`）。只看这三个，
 * 避免把普通内部条目误判成规范条目。
 *
 * @param {unknown} entry - 单个条目。
 * @returns {boolean} 像规范条目返回 `true`。
 */
function looksLikeCharacterBookEntry(entry) {
  if (!isPlainObject(entry)) return false
  return hasOwn(entry, 'keys') || hasOwn(entry, 'insertion_order') || hasOwn(entry, 'secondary_keys')
}

/**
 * 单个元素是否像酒馆运行时内部条目。
 * @param {unknown} entry - 单个条目。
 * @returns {boolean} 像内部条目返回 `true`。
 */
function looksLikeInternalEntry(entry) {
  if (!isPlainObject(entry)) return false
  return hasOwn(entry, 'uid') || hasOwn(entry, 'key') || hasOwn(entry, 'keysecondary')
}

/**
 * 这份文件是不是「**已经规范化**的内部条目书」。
 *
 * 判据是**条目容器的形状**，不是单个顶层标记键：Novel / Agnai / Risu 三个标记键
 * （`lorebookVersion` / `kind` / `type`）都是**书层字段**，{@link toNormalizedObject}
 * 按「条目容器以外的一切原样搬进 bookLevel」的约定会把它们**原样写回导出文件**。
 * 于是"Risu 的规范化导出"长这样：
 *
 * ```json
 * { "type": "risu", "entries": [ { "uid": 0, "key": ["dragon"], "content": "DRAGON" } ] }
 * ```
 *
 * 只看 `type === 'risu'` 会把它判回 Risu 源文件，然后去顶层找 `data` —— 找不到就报
 * `RISU_DATA_NOT_ARRAY`。那正是 WB-01 的同一类错误（格式已识别却导入不了）在导出侧
 * 的翻版：**语义等价的往返导出会失败**。
 *
 * 所以三个外部格式分支都要先问一句「条目是不是已经是内部名了」。空容器也算：
 * 一份 0 条目的规范化导出没有任何元素能证明它是源文件，按内部书继续判定更安全。
 *
 * @param {Record<string, unknown>} json - 顶层对象。
 * @returns {boolean} 像规范化内部书返回 `true`。
 */
function looksLikeNormalizedInternalBook(json) {
  const shape = entriesShapeOf(json.entries)
  if (shape === 'missing' || shape === 'invalid') return false
  const list = shape === 'array' ? json.entries : Object.values(json.entries)
  const sample = list.find((item) => isPlainObject(item))
  return sample === undefined || looksLikeInternalEntry(sample)
}

/**
 * 一次世界书分类的完整结果。
 *
 * **键序固定为四个键**，便于上层做快照比对。
 *
 * @typedef {object} WorldbookClassification
 * @property {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @property {string} confidence - 见 {@link CONFIDENCE}。
 * @property {Array<{code: string, detail: string, source: string|null}>} evidence - 判据逐条回报。
 * @property {Array<{code: string, level: string, detail: string, source: string|null}>} issues - 问题列表。
 */

/**
 * 判定一份世界书 JSON 的**来源格式**。
 *
 * 判据顺序与依据（每一步都写进 `evidence`）：
 *
 * 1. 顶层不是对象 → `unknown`，`ROOT_NOT_OBJECT`（error）。
 * 2. 顶层有 {@link NATIVE_FORMAT_MARKER} 对象 → `native_story_bible`。
 * 3. `lorebookVersion !== undefined` → `novel_lorebook`（`world-info.js:5756`）。
 * 4. `kind === 'memory'` → `agnai_memory_book`（`:5762`）。
 * 5. `type === 'risu'` → `risu_lorebook`（`:5768`）。
 *    三步顺序与酒馆导入分派器一致（`:5756` → `:5762` → `:5768`），
 *    因为三个判定在源码里是**依次 if**、后者可覆盖前者的 formData 字段。
 *    **但三个分支都先排除"已经规范化的内部条目书"**（见
 *    {@link looksLikeNormalizedInternalBook}）：这三个标记键都是书层字段，
 *    {@link toNormalizedObject} 会把它们原样写回导出文件，只看标记键会让
 *    "导入 → 导出 → 再导入"的语义等价往返失败。
 * 6. `spec === 'chara_card_v2'` 且 `data.character_book` 是对象 → 按该内嵌书继续判定，
 *    记 `CARD_V2_WRAPPER`。
 * 7. `entries` 缺失 → `unknown` + `ENTRIES_MISSING`（error，`worldinfo.js:116-118`）。
 * 8. `entries` 既不是对象也不是数组 → `unknown` + `ENTRIES_NOT_OBJECT_NOR_ARRAY`（error）。
 * 9. `entries` 是数组：
 *    - 书层带 {@link CHARACTER_BOOK_IGNORED_BOOK_LEVEL_KEYS} 任一 → `character_book_v2`（high）；
 *    - **空数组 + 顶层显式声明 `spec === 'chara_card_v2'` 的内嵌书** → `character_book_v2`
 *      （medium，记 `CHARACTER_BOOK_V2_EMPTY_DECLARED_SPEC`）：没有元素可作形状证据时，
 *      显式声明是唯一剩下的判据，且 V2 的三个书层键在规范里都是可选的；
 *    - 元素像 CharacterBookEntry → `character_book_legacy`（medium）；
 *    - 元素像内部条目 → `world_json_array`（medium，插件新增取值）；
 *    - 其他 → `unknown`（low）。
 * 10. `entries` 是对象：
 *    - 元素像 CharacterBookEntry → 仍是 `world_json`（形状就是独立世界书），
 *      但置信度降为 medium 并记 `ENTRY_KEYS_CHARACTER_BOOK`；
 *    - 否则 → `world_json`（high）。
 *
 * **副作用**：无。不读盘（除字段目录的类型查询）、不写盘、不改动入参。
 *
 * @param {unknown} json - 解析后的 JSON 值。
 * @returns {WorldbookClassification} 分类结果（恰好四个键）。
 */
export function classifyWorldbook(json) {
  /** @type {Array<{code: string, detail: string, source: string|null}>} */
  const evidenceList = []
  /** @type {Array<{code: string, level: string, detail: string, source: string|null}>} */
  const issues = []

  if (!isPlainObject(json)) {
    evidenceList.push(evidence(
      'ROOT_NOT_OBJECT',
      `顶层不是 JSON 对象（${json === null ? 'null' : typeof json}）`,
      SOURCES.STANDALONE_ENTRIES_REQUIRED,
    ))
    issues.push(issue('ROOT_NOT_OBJECT', ISSUE_LEVEL.ERROR, '顶层不是 JSON 对象，无法识别格式', SOURCES.STANDALONE_ENTRIES_REQUIRED))
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.UNKNOWN, confidence: CONFIDENCE.LOW, evidence: evidenceList, issues }
  }

  // ---- 1. 插件自有格式 ----
  if (isPlainObject(json[NATIVE_FORMAT_MARKER])) {
    const marker = json[NATIVE_FORMAT_MARKER]
    evidenceList.push(evidence(
      'NATIVE_MARKER_PRESENT',
      `顶层存在插件标记 ${NATIVE_FORMAT_MARKER}，format = ${JSON.stringify(marker.format ?? NATIVE_FORMAT_ID)}，formatVersion = ${JSON.stringify(marker.formatVersion ?? null)}`,
    ))
    if (marker.format !== undefined && marker.format !== NATIVE_FORMAT_ID) {
      issues.push(issue(
        'NATIVE_FORMAT_ID_UNEXPECTED',
        ISSUE_LEVEL.WARNING,
        `${NATIVE_FORMAT_MARKER}.format = ${JSON.stringify(marker.format)}，而本模块写出的标识是 ${JSON.stringify(NATIVE_FORMAT_ID)}`,
      ))
    }
    if (marker.formatVersion !== undefined && marker.formatVersion !== NATIVE_FORMAT_VERSION) {
      issues.push(issue(
        'NATIVE_FORMAT_VERSION_UNEXPECTED',
        ISSUE_LEVEL.WARNING,
        `${NATIVE_FORMAT_MARKER}.formatVersion = ${JSON.stringify(marker.formatVersion)}，当前版本是 ${NATIVE_FORMAT_VERSION}`,
      ))
    }
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.NATIVE_STORY_BIBLE, confidence: CONFIDENCE.HIGH, evidence: evidenceList, issues }
  }

  // ---- 2. 酒馆的三个显式版本判定（顺序照抄 5756 → 5762 → 5768） ----
  //
  // **每个分支都先排除"已经规范化的内部条目书"**：那三个标记键是书层字段，导出时会被
  // 原样写回，只看标记键会让往返导出被误判回源格式，然后去错误的位置找条目。
  if (json.lorebookVersion !== undefined && !looksLikeNormalizedInternalBook(json)) {
    evidenceList.push(evidence(
      'NOVEL_LOREBOOK_VERSION',
      `顶层存在 lorebookVersion = ${JSON.stringify(json.lorebookVersion)}，酒馆按 Novel Lorebook 处理`,
      SOURCES.NOVEL_LOREBOOK_DETECT,
    ))
    if (!Array.isArray(json.entries)) {
      issues.push(issue(
        'NOVEL_LOREBOOK_ENTRIES_NOT_ARRAY',
        ISSUE_LEVEL.WARNING,
        `Novel Lorebook 的转换器按数组遍历 entries（${SOURCES.NOVEL_LOREBOOK_CONVERT}），当前不是数组`,
        SOURCES.NOVEL_LOREBOOK_CONVERT,
      ))
    }
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.NOVEL_LOREBOOK, confidence: CONFIDENCE.HIGH, evidence: evidenceList, issues }
  }
  if (json.lorebookVersion !== undefined) {
    evidenceList.push(evidence(
      'NOVEL_LOREBOOK_MARKER_SKIPPED',
      `顶层有 lorebookVersion，但 entries 已经是运行时内部名条目（这份文件是插件的规范化导出），不再按 Novel 源文件处理`,
      SOURCES.NOVEL_LOREBOOK_DETECT,
    ))
  }

  if (json.kind === 'memory' && !looksLikeNormalizedInternalBook(json)) {
    evidenceList.push(evidence(
      'AGNAI_KIND_MEMORY',
      "顶层 kind === 'memory'，酒馆按 Agnai Memory Book 处理",
      SOURCES.AGNAI_DETECT,
    ))
    if (!Array.isArray(json.entries)) {
      issues.push(issue(
        'AGNAI_ENTRIES_NOT_ARRAY',
        ISSUE_LEVEL.WARNING,
        `Agnai 的转换器按数组遍历 entries（${SOURCES.AGNAI_CONVERT}），当前不是数组`,
        SOURCES.AGNAI_CONVERT,
      ))
    }
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.AGNAI_MEMORY_BOOK, confidence: CONFIDENCE.HIGH, evidence: evidenceList, issues }
  }
  if (json.kind === 'memory') {
    evidenceList.push(evidence(
      'AGNAI_MARKER_SKIPPED',
      "顶层有 kind === 'memory'，但 entries 已经是运行时内部名条目（这份文件是插件的规范化导出），不再按 Agnai 源文件处理",
      SOURCES.AGNAI_DETECT,
    ))
  }

  if (json.type === 'risu' && !looksLikeNormalizedInternalBook(json)) {
    evidenceList.push(evidence(
      'RISU_TYPE',
      "顶层 type === 'risu'，酒馆按 Risu Lorebook 处理（转换器读的是 data 数组）",
      SOURCES.RISU_DETECT,
    ))
    if (!Array.isArray(json.data)) {
      issues.push(issue(
        'RISU_DATA_NOT_ARRAY',
        ISSUE_LEVEL.WARNING,
        `Risu 的转换器按 inputObj.data.forEach 遍历（${SOURCES.RISU_CONVERT}），当前 data 不是数组`,
        SOURCES.RISU_CONVERT,
      ))
    }
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.RISU_LOREBOOK, confidence: CONFIDENCE.HIGH, evidence: evidenceList, issues }
  }
  if (json.type === 'risu') {
    evidenceList.push(evidence(
      'RISU_MARKER_SKIPPED',
      "顶层有 type === 'risu'，但 entries 已经是运行时内部名条目（这份文件是插件的规范化导出），不再按 Risu 源文件处理",
      SOURCES.RISU_DETECT,
    ))
  }

  // ---- 3. 整张 V2 角色卡：下钻到 data.character_book ----
  let book = json
  let bookPath = ''
  if (json.spec === 'chara_card_v2' && isPlainObject(json.data) && isPlainObject(json.data.character_book)) {
    book = json.data.character_book
    bookPath = 'data.character_book'
    evidenceList.push(evidence(
      'CARD_V2_WRAPPER',
      `顶层 spec === 'chara_card_v2'，世界书在 data.character_book（角色卡 V2 的内嵌位置）`,
      SOURCES.CARD_V2_CHARACTER_BOOK,
    ))
  } else if (isPlainObject(json.data) && isPlainObject(json.data.character_book) && !hasOwn(json, 'entries')) {
    // 没有 spec 标记但形状就是「卡里带书」：按内嵌书判定，但置信度不会高于 medium。
    book = json.data.character_book
    bookPath = 'data.character_book'
    evidenceList.push(evidence(
      'CARD_EMBEDDED_BOOK',
      '顶层没有 entries，但 data.character_book 是对象；按内嵌世界书判定',
      SOURCES.CARD_V2_CHARACTER_BOOK,
    ))
    issues.push(issue(
      'CARD_SPEC_NOT_DECLARED',
      ISSUE_LEVEL.INFO,
      "顶层没有 spec === 'chara_card_v2' 标记，内嵌书的判定依据只是形状",
      SOURCES.CARD_V2_CHARACTER_BOOK,
    ))
  }

  const shape = entriesShapeOf(book.entries)

  // ---- 4. entries 缺失 / 形状非法 ----
  if (shape === 'missing') {
    evidenceList.push(evidence(
      'ENTRIES_MISSING',
      bookPath === '' ? '顶层没有 entries 键' : `${bookPath} 里没有 entries 键`,
      SOURCES.STANDALONE_ENTRIES_REQUIRED,
    ))
    issues.push(issue(
      WORLDBOOK_ERROR_CODES.ENTRIES_MISSING,
      ISSUE_LEVEL.ERROR,
      '缺少 entries；酒馆的世界书导入接口以「entries 键存在」作为唯一硬校验，缺失直接 400',
      SOURCES.STANDALONE_ENTRIES_REQUIRED,
    ))
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.UNKNOWN, confidence: CONFIDENCE.LOW, evidence: evidenceList, issues }
  }

  if (shape === 'invalid') {
    evidenceList.push(evidence(
      'ENTRIES_SHAPE_INVALID',
      `entries 既不是对象也不是数组，而是 ${book.entries === null ? 'null' : typeof book.entries}`,
      SOURCES.STANDALONE_ENTRIES_REQUIRED,
    ))
    issues.push(issue(
      WORLDBOOK_ERROR_CODES.ENTRIES_NOT_OBJECT_NOR_ARRAY,
      ISSUE_LEVEL.ERROR,
      `entries 必须是 uid→entry 对象（独立世界书）或数组（CharacterBook），实际是 ${book.entries === null ? 'null' : typeof book.entries}`,
      SOURCES.STANDALONE_ENTRIES_REQUIRED,
    ))
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.UNKNOWN, confidence: CONFIDENCE.LOW, evidence: evidenceList, issues }
  }

  const cardPenalty = bookPath === 'data.character_book' && json.spec !== 'chara_card_v2'

  if (shape === 'array') {
    const v2Keys = CHARACTER_BOOK_IGNORED_BOOK_LEVEL_KEYS.filter((key) => hasOwn(book, key))
    if (v2Keys.length > 0) {
      evidenceList.push(evidence(
        'CHARACTER_BOOK_V2_BOOK_LEVEL',
        `entries 是数组，且书层带 ${v2Keys.join(' / ')}，符合 Tavern V2 的 CharacterBook 定义`,
        SOURCES.CHARACTER_BOOK_SPEC,
      ))
      issues.push(issue(
        WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_BOOK_LEVEL_IGNORED_BY_TAVERN,
        ISSUE_LEVEL.INFO,
        `书层的 ${v2Keys.join(' / ')} 在酒馆 1.18.0 的 convertCharacterBook 里从不被读取，实际深度与预算一律取全局设置；本插件照实保留在 bookLevel 里`,
        SOURCES.BOOK_LEVEL_V2_IGNORED,
      ))
      return {
        sourceFormat: WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_V2,
        confidence: cardPenalty ? CONFIDENCE.MEDIUM : CONFIDENCE.HIGH,
        evidence: evidenceList,
        issues,
      }
    }
    // 空数组：没有任何元素可以作形状证据，唯一剩下的证据是**显式声明**。
    // V2 规范里 scan_depth / token_budget / recursive_scanning 全是可选键，
    // 所以「声明了 chara_card_v2 的卡带一本空书」是合法输入；不认这条声明
    // 就会把它报成 unknown/low 并附一条 SOURCE_FORMAT_UNKNOWN，而判据列表里
    // 明明已经有 CARD_V2_WRAPPER。
    if (book.entries.length === 0 && bookPath === 'data.character_book' && json.spec === 'chara_card_v2') {
      evidenceList.push(evidence(
        'CHARACTER_BOOK_V2_EMPTY_DECLARED_SPEC',
        "entries 是空数组，元素形状无从取证；顶层显式声明 spec === 'chara_card_v2'，按该声明判定",
        SOURCES.CARD_V2_CHARACTER_BOOK,
      ))
      return {
        sourceFormat: WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_V2,
        // 只有声明、没有书层键也没有元素证据，置信度不上 high。
        confidence: CONFIDENCE.MEDIUM,
        evidence: evidenceList,
        issues,
      }
    }
    const sample = book.entries.find((entry) => isPlainObject(entry))
    if (looksLikeCharacterBookEntry(sample)) {
      evidenceList.push(evidence(
        'CHARACTER_BOOK_ENTRY_KEYS',
        'entries 是数组，元素带 keys / insertion_order / secondary_keys 等规范名，但书层没有 V2 三键',
        SOURCES.CHARACTER_BOOK_SPEC,
      ))
      return {
        sourceFormat: WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_LEGACY,
        confidence: cardPenalty ? CONFIDENCE.LOW : CONFIDENCE.MEDIUM,
        evidence: evidenceList,
        issues,
      }
    }
    if (looksLikeInternalEntry(sample)) {
      evidenceList.push(evidence(
        'RUNTIME_ENTRY_ARRAY',
        'entries 是数组，元素带 uid / key 等酒馆运行时内部名；这不是独立世界书的对象形状，uid 必须从元素自身取，不能用数组下标代替',
        SOURCES.UID_ASSIGN,
      ))
      return {
        sourceFormat: WORLDBOOK_SOURCE_FORMAT.WORLD_JSON_ARRAY,
        confidence: cardPenalty ? CONFIDENCE.LOW : CONFIDENCE.MEDIUM,
        evidence: evidenceList,
        issues,
      }
    }
    evidenceList.push(evidence(
      'ARRAY_ENTRIES_UNRECOGNIZED',
      'entries 是数组，但元素既不像 CharacterBook 条目也不像酒馆内部条目',
      SOURCES.CHARACTER_BOOK_SPEC,
    ))
    issues.push(issue(
      'ARRAY_ENTRIES_UNRECOGNIZED',
      ISSUE_LEVEL.WARNING,
      'entries 是数组但元素形状无法识别，只能按数组下标兜底取 ID',
    ))
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.UNKNOWN, confidence: CONFIDENCE.LOW, evidence: evidenceList, issues }
  }

  // ---- 5. entries 是对象：独立世界书 ----
  evidenceList.push(evidence(
    'STANDALONE_ENTRY_MAP',
    'entries 是 uid→entry 的对象映射，符合独立世界书（酒馆以「entries 键存在」作为唯一硬校验）',
    SOURCES.STANDALONE_ENTRIES_REQUIRED,
  ))
  const cbLike = Object.values(book.entries).find((entry) => looksLikeCharacterBookEntry(entry))
  if (cbLike !== undefined) {
    evidenceList.push(evidence(
      'ENTRY_KEYS_CHARACTER_BOOK',
      '对象映射里的元素用的是 CharacterBook 规范名（keys / insertion_order / secondary_keys）；容器形状仍是独立世界书',
      SOURCES.CHARACTER_BOOK_SPEC,
    ))
    issues.push(issue(
      'MAP_ENTRIES_USE_CHARACTER_BOOK_KEYS',
      ISSUE_LEVEL.INFO,
      '容器是独立世界书的 uid→entry 对象，但条目本身用 CharacterBook 规范名；导入会按元素各自的形状分别映射',
      SOURCES.CHARACTER_BOOK_SPEC,
    ))
    return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.WORLD_JSON, confidence: CONFIDENCE.MEDIUM, evidence: evidenceList, issues }
  }
  const nonObject = Object.values(book.entries).find((entry) => !isPlainObject(entry))
  if (nonObject !== undefined) {
    issues.push(issue(
      'MAP_ENTRY_NOT_OBJECT',
      ISSUE_LEVEL.WARNING,
      '对象映射里存在不是对象的元素，导入时会跳过它们',
    ))
  }
  return { sourceFormat: WORLDBOOK_SOURCE_FORMAT.WORLD_JSON, confidence: CONFIDENCE.HIGH, evidence: evidenceList, issues }
}

/**
 * 某个格式的只读说明：标签、兼容等级与注意事项。
 *
 * 这里是**能力声明**，不是能力实现：本模块只做识别、规范化与导出，
 * `capability` 说明的是这一层达到的兼容等级（第 6.1 节）。
 *
 * @param {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @returns {{sourceFormat: string, label: string, capability: string, note: string}} 说明。
 */
export function describeWorldbookFormat(sourceFormat) {
  switch (sourceFormat) {
    case WORLDBOOK_SOURCE_FORMAT.WORLD_JSON:
      return {
        sourceFormat,
        label: '独立世界书（uid→entry 对象）',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: '顶层 entries 是对象映射；条目用酒馆运行时内部名。导入导出按内部名原样往返。',
      }
    case WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_V2:
      return {
        sourceFormat,
        label: 'Tavern V2 CharacterBook（数组 entries）',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: 'entries 是数组，条目 id 缺省才用下标兜底；书层的 scan_depth / token_budget / recursive_scanning 单独保存，酒馆 1.18.0 不消费它们。',
      }
    case WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_LEGACY:
      return {
        sourceFormat,
        label: 'CharacterBook（其他明确版本，无 V2 书层键）',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: '数组 entries + 规范名条目，但没有 scan_depth / token_budget / recursive_scanning；按规范名映射，置信度 medium。',
      }
    case WORLDBOOK_SOURCE_FORMAT.NATIVE_STORY_BIBLE:
      return {
        sourceFormat,
        label: '插件自有格式（native_story_bible）',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: `顶层带 ${NATIVE_FORMAT_MARKER} 标记；条目键为 bookId + entryId，导出保留 _plugin 之外的规范字段。`,
      }
    case WORLDBOOK_SOURCE_FORMAT.WORLD_JSON_ARRAY:
      return {
        sourceFormat,
        label: '数组化的独立世界书（插件新增取值）',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: 'entries 是数组但元素用运行时内部名；uid 从元素自身取，缺失才用下标兜底。',
      }
    case WORLDBOOK_SOURCE_FORMAT.NOVEL_LOREBOOK:
      return {
        sourceFormat,
        label: 'Novel Lorebook',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: '酒馆按 lorebookVersion 识别，读 keys / text / displayName / enabled / contextConfig.budgetPriority；本模块用 convertNovelLorebook 做同一套字段转换（order 缺省为 0，与酒馆一致）。',
      }
    case WORLDBOOK_SOURCE_FORMAT.AGNAI_MEMORY_BOOK:
      return {
        sourceFormat,
        label: 'Agnai Memory Book',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: '酒馆按 kind === "memory" 识别，读 keywords / entry / name / weight / enabled；本模块用 convertAgnaiMemoryBook 做同一套字段转换。',
      }
    case WORLDBOOK_SOURCE_FORMAT.RISU_LOREBOOK:
      return {
        sourceFormat,
        label: 'Risu Lorebook',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: '酒馆按 type === "risu" 识别，条目在顶层 data 数组里；本模块用 convertRisuLorebook 映射 data[].key / secondkey / comment / content / alwaysActive / selective / insertorder / activationPercent。',
      }
    default:
      return {
        sourceFormat: WORLDBOOK_SOURCE_FORMAT.UNKNOWN,
        label: '未识别',
        capability: WORLDBOOK_IMPORT_CAPABILITY,
        note: '未命中任何已知特征；按第 8.4 节只做原件保存与人工查看，不猜格式后覆盖。',
      }
  }
}

// --------------------------------------------------------------------------
// 外部格式的字段级转换器（逐字对齐酒馆 world-info.js）
// --------------------------------------------------------------------------

/**
 * 三个转换器消费掉的来源键。它们已经映射到内部名，**不再**作为未知字段重复带回。
 *
 * @type {Readonly<string[]>}
 */
export const RISU_SOURCE_KEYS = Object.freeze([
  'key', 'secondkey', 'comment', 'content', 'alwaysActive', 'selective', 'insertorder', 'activationPercent',
])

/** Novel 转换器消费掉的来源键（`world-info.js:5453-5492`）。 */
export const NOVEL_SOURCE_KEYS = Object.freeze([
  'keys', 'text', 'displayName', 'enabled', 'contextConfig',
])

/** Agnai 转换器消费掉的来源键（`world-info.js:5361-5397`）。 */
export const AGNAI_SOURCE_KEYS = Object.freeze([
  'keywords', 'entry', 'name', 'weight', 'enabled',
])

/**
 * 逗号分隔的关键词串 → 数组。
 *
 * 逐字对齐 `world-info.js:5410-5411` 的 `entry.key.split(',').map(x => x.trim())`：
 * **不过滤空项**（`'a,,b'` → `['a', '', 'b']`），因为酒馆不过滤，而空关键词在匹配
 * 阶段本来就匹配不上任何文本。非字符串输入返回空数组——源码在这里会抛
 * `TypeError`（`undefined.split` 不是函数），本模块改为稳定空数组，由
 * {@link normalizeEntry} 的 `KEY_FORCED_ARRAY` 告警如实记下来。
 *
 * @param {unknown} value - 源里的关键词字段。
 * @returns {string[]} 关键词数组。
 */
function splitCsvKeys(value) {
  if (typeof value !== 'string') return []
  return value.split(',').map((item) => item.trim())
}

/**
 * 三个转换器**逐字相同**的那批固定字段（`world-info.js:5363-5397` / `:5416-5442` /
 * `:5458-5492`）。常量的取值出处：`DEFAULT_WEIGHT = 100`（`:97`）、
 * `world_info_logic.AND_ANY = 0`、`world_info_position.before = 0`、
 * `extension_prompt_roles.SYSTEM = 0`。
 *
 * @returns {Record<string, unknown>} 固定字段。
 */
function converterFixedFields() {
  return {
    vectorized: false,
    selectiveLogic: 0,
    outletName: '',
    group: '',
    groupOverride: false,
    groupWeight: 100,
    scanDepth: null,
    caseSensitive: null,
    matchWholeWords: null,
    useGroupScoring: null,
    automationId: '',
    role: 0,
    sticky: null,
    cooldown: null,
    delay: null,
    triggers: [],
    ignoreBudget: false,
    excludeRecursion: false,
    delayUntilRecursion: false,
  }
}

/**
 * 转换 Risu Lorebook，逐字对齐 `world-info.js:5403-5446` 的 `convertRisuLorebook`。
 *
 * 字段映射：
 *
 * | Risu | 内部名 | 说明 |
 * |---|---|---|
 * | `data[].key` | `key` | 按逗号拆分并 trim（`:5410`） |
 * | `data[].secondkey` | `keysecondary` | 缺失为 `[]`（`:5411`） |
 * | `data[].comment` | `comment` | |
 * | `data[].content` | `content` | |
 * | `data[].alwaysActive` | `constant` | |
 * | `data[].selective` | `selective` | |
 * | `data[].insertorder` | `order` | |
 * | `data[].activationPercent` | `probability` / `useProbability` | 缺省分别是 `100` / `true`（`:5425-5426`） |
 *
 * 其余字段取 {@link converterFixedFields} 的固定值；**源里其它键一个都不丢**——
 * 它们会作为未知字段进入规范化条目（`_plugin.unknownFields`）。
 *
 * @param {unknown} inputObj - 解析后的 Risu 文件（顶层对象）。
 * @returns {object[]} 与 `inputObj.data` 同序同长的内部名条目。
 * @throws {Error} `RISU_DATA_NOT_ARRAY`（`data` 缺失或不是数组）。
 */
export function convertRisuLorebook(inputObj) {
  const data = isPlainObject(inputObj) ? inputObj.data : undefined
  if (!Array.isArray(data)) {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.RISU_DATA_NOT_ARRAY,
      `Risu Lorebook 的条目在顶层 data 数组里（${SOURCES.RISU_CONVERT}），`
      + `但 data ${data === undefined ? '缺失' : `是 ${data === null ? 'null' : typeof data}`}`,
    )
  }
  return data.map((source, index) => {
    const entry = isPlainObject(source) ? source : {}
    const out = {
      uid: index,
      key: splitCsvKeys(entry.key),
      keysecondary: entry.secondkey === undefined || entry.secondkey === null
        ? []
        : splitCsvKeys(entry.secondkey),
      comment: typeof entry.comment === 'string' ? entry.comment : '',
      content: typeof entry.content === 'string' ? entry.content : '',
      // 真值判定，与本模块 CharacterBook 分支的 `Boolean(rawEntry.constant)` 同一约定，
      // 也与酒馆的 `if (entry.constant)` 消费方式一致。
      constant: Boolean(entry.alwaysActive),
      selective: Boolean(entry.selective),
      order: Number.isFinite(Number(entry.insertorder)) ? Number(entry.insertorder) : 100,
      position: 0,
      disable: false,
      addMemo: true,
      displayIndex: index,
      ...converterFixedFields(),
    }
    if (entry.activationPercent !== undefined && entry.activationPercent !== null) {
      out.probability = entry.activationPercent
      // 源码写的是 `useProbability: entry.activationPercent ?? true` —— 给的是**数字**，
      // 不是布尔。消费方一律做真值判定（`useProbability !== false`），所以行为一致；
      // 这里照抄，测试也照抄断言。
      out.useProbability = entry.activationPercent
    }
    // 源里的其它键原样带回：它们随后走 normalizeEntry 的未知字段通道，一条不丢。
    for (const key of Object.keys(entry)) {
      if (RISU_SOURCE_KEYS.includes(key)) continue
      defineOwn(out, key, deepCopyJson(entry[key]))
    }
    return out
  })
}

/**
 * 转换 Novel Lorebook，逐字对齐 `world-info.js:5448-5496` 的 `convertNovelLorebook`。
 *
 * | Novel | 内部名 | 说明 |
 * |---|---|---|
 * | `entries[].keys` | `key` | |
 * | `entries[].text` | `content` | |
 * | `entries[].displayName` | `comment` | 缺失为 `''`（`:5462`） |
 * | `entries[].enabled` | `disable` | 取反（`:5470`） |
 * | `entries[].contextConfig.budgetPriority` | `order` | **缺省是 `0`**，不是模板的 100（`:5468`） |
 *
 * `keysecondary` 在源码里硬编码为 `[]`（`:5461`），本模块照抄。
 *
 * @param {unknown} inputObj - 解析后的 Novel 文件（顶层对象）。
 * @returns {object[]} 与 `inputObj.entries` 同序同长的内部名条目。
 * @throws {Error} `NOVEL_ENTRIES_NOT_ARRAY`（`entries` 缺失或不是数组）。
 */
export function convertNovelLorebook(inputObj) {
  const entries = isPlainObject(inputObj) ? inputObj.entries : undefined
  if (!Array.isArray(entries)) {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.NOVEL_ENTRIES_NOT_ARRAY,
      `Novel Lorebook 的转换器按数组遍历 entries（${SOURCES.NOVEL_LOREBOOK_CONVERT}），`
      + `但 entries ${entries === undefined ? '缺失' : `是 ${entries === null ? 'null' : typeof entries}`}`,
    )
  }
  return entries.map((source, index) => {
    const entry = isPlainObject(source) ? source : {}
    const displayName = entry.displayName
    const budgetPriority = isPlainObject(entry.contextConfig) ? entry.contextConfig.budgetPriority : undefined
    const out = {
      uid: index,
      key: Array.isArray(entry.keys) ? [...entry.keys] : [],
      keysecondary: [],
      comment: typeof displayName === 'string' ? displayName : '',
      content: typeof entry.text === 'string' ? entry.text : '',
      constant: false,
      selective: false,
      order: Number.isFinite(Number(budgetPriority)) ? Number(budgetPriority) : 0,
      position: 0,
      disable: entry.enabled !== true,
      addMemo: typeof displayName === 'string' && displayName.trim() !== '',
      displayIndex: index,
      ...converterFixedFields(),
    }
    for (const key of Object.keys(entry)) {
      if (NOVEL_SOURCE_KEYS.includes(key)) continue
      defineOwn(out, key, deepCopyJson(entry[key]))
    }
    return out
  })
}

/**
 * 转换 Agnai Memory Book，逐字对齐 `world-info.js:5358-5401` 的 `convertAgnaiMemoryBook`。
 *
 * | Agnai | 内部名 | 说明 |
 * |---|---|---|
 * | `entries[].keywords` | `key` | |
 * | `entries[].entry` | `content` | |
 * | `entries[].name` | `comment` | |
 * | `entries[].weight` | `order` | |
 * | `entries[].enabled` | `disable` | 取反（`:5375`） |
 *
 * `keysecondary` / `constant` / `selective` 在源码里是硬编码的 `[]` / `false` / `false`。
 *
 * @param {unknown} inputObj - 解析后的 Agnai 文件（顶层对象）。
 * @returns {object[]} 与 `inputObj.entries` 同序同长的内部名条目。
 * @throws {Error} `AGNAI_ENTRIES_NOT_ARRAY`（`entries` 缺失或不是数组）。
 */
export function convertAgnaiMemoryBook(inputObj) {
  const entries = isPlainObject(inputObj) ? inputObj.entries : undefined
  if (!Array.isArray(entries)) {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.AGNAI_ENTRIES_NOT_ARRAY,
      `Agnai Memory Book 的转换器按数组遍历 entries（${SOURCES.AGNAI_CONVERT}），`
      + `但 entries ${entries === undefined ? '缺失' : `是 ${entries === null ? 'null' : typeof entries}`}`,
    )
  }
  return entries.map((source, index) => {
    const entry = isPlainObject(source) ? source : {}
    const out = {
      uid: index,
      key: Array.isArray(entry.keywords) ? [...entry.keywords] : [],
      keysecondary: [],
      comment: typeof entry.name === 'string' ? entry.name : '',
      content: typeof entry.entry === 'string' ? entry.entry : '',
      constant: false,
      selective: false,
      order: Number.isFinite(Number(entry.weight)) ? Number(entry.weight) : 100,
      position: 0,
      disable: entry.enabled !== true,
      addMemo: typeof entry.name === 'string' && entry.name !== '',
      displayIndex: index,
      ...converterFixedFields(),
    }
    for (const key of Object.keys(entry)) {
      if (AGNAI_SOURCE_KEYS.includes(key)) continue
      defineOwn(out, key, deepCopyJson(entry[key]))
    }
    return out
  })
}

/**
 * 某个格式的外部转换器描述符；没有转换器时返回 `null`。
 *
 * `container` 是**条目所在的顶层键**（Risu 是 `data`，Novel / Agnai 是 `entries`），
 * 它同时决定了两件事：从哪里取条目、以及**哪个键不进 `bookLevel`**
 * （否则整份原件会在记录里存两遍）。
 *
 * @param {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @returns {{container: string, errorCode: string, name: string, source: string, convert: (input: unknown) => object[]}|null} 描述符。
 */
function foreignConverterFor(sourceFormat) {
  switch (sourceFormat) {
    case WORLDBOOK_SOURCE_FORMAT.NOVEL_LOREBOOK:
      return {
        container: 'entries',
        errorCode: WORLDBOOK_ERROR_CODES.NOVEL_ENTRIES_NOT_ARRAY,
        name: 'convertNovelLorebook',
        source: SOURCES.NOVEL_LOREBOOK_CONVERT,
        convert: convertNovelLorebook,
      }
    case WORLDBOOK_SOURCE_FORMAT.AGNAI_MEMORY_BOOK:
      return {
        container: 'entries',
        errorCode: WORLDBOOK_ERROR_CODES.AGNAI_ENTRIES_NOT_ARRAY,
        name: 'convertAgnaiMemoryBook',
        source: SOURCES.AGNAI_CONVERT,
        convert: convertAgnaiMemoryBook,
      }
    case WORLDBOOK_SOURCE_FORMAT.RISU_LOREBOOK:
      return {
        container: 'data',
        errorCode: WORLDBOOK_ERROR_CODES.RISU_DATA_NOT_ARRAY,
        name: 'convertRisuLorebook',
        source: SOURCES.RISU_CONVERT,
        convert: convertRisuLorebook,
      }
    default:
      return null
  }
}

/**
 * 某个格式的转换器消费掉的来源键清单。
 *
 * @param {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @returns {string[]} 来源键名；没有转换器时为空数组。
 */
function converterSourceKeysOf(sourceFormat) {
  switch (sourceFormat) {
    case WORLDBOOK_SOURCE_FORMAT.NOVEL_LOREBOOK:
      return [...NOVEL_SOURCE_KEYS]
    case WORLDBOOK_SOURCE_FORMAT.AGNAI_MEMORY_BOOK:
      return [...AGNAI_SOURCE_KEYS]
    case WORLDBOOK_SOURCE_FORMAT.RISU_LOREBOOK:
      return [...RISU_SOURCE_KEYS]
    default:
      return []
  }
}

/**
 * 说明「为什么这份书一条可运行条目也产不出来」。
 *
 * 文案要能直接给作者看：说清**缺什么**，而不是一句"转换失败"。
 *
 * @param {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @param {{name: string}|null} converter - 转换器描述符（没有则为 `null`）。
 * @param {unknown[]} sourceElements - 源容器里的原始元素。
 * @returns {string} 中文说明。
 */
function describeConversionGap(sourceFormat, converter, sourceElements) {
  const total = sourceElements.length
  const nonObject = sourceElements.filter((element) => !isPlainObject(element)).length
  if (nonObject === total) {
    return `${total} 个元素都不是对象，没有任何字段可以映射（需要 key/keys、content/text/entry 一类的条目字段）`;
  }
  if (converter !== null) {
    return `${sourceFormat} 的转换器 ${converter.name} 跑完了，但 ${total} 个元素里没有一个带可识别字段`
  }
  return `来源格式无法识别（${sourceFormat}），条目字段没有已知映射路径：`
    + '缺 key/keys（关键词）、content/text/entry（正文）这类字段，插件不能猜'
}

// --------------------------------------------------------------------------
// 条目规范化
// --------------------------------------------------------------------------

/**
 * 逐字段的轻量类型检查（只报告，不改值）。
 *
 * @param {object} entry - 已铺默认值的条目。
 * @param {string} name - 字段名。
 * @param {unknown} value - 原值。
 * @param {Record<string, string|null>} types - 目录类型索引。
 * @returns {string|null} 不符时返回中文说明，否则 `null`。
 */
function typeMismatch(entry, name, value, types) {
  const category = types[name]
  if (category === undefined || category === null) return null
  if (value === null) return null
  if (category === 'array' && !Array.isArray(value)) return `期望数组，实际 ${typeof value}`
  if (category === 'boolean' && typeof value !== 'boolean') return `期望布尔，实际 ${typeof value}`
  if (category === 'number' && typeof value !== 'number') return `期望数字，实际 ${typeof value}`
  if (category === 'string' && typeof value !== 'string') return `期望字符串，实际 ${typeof value}`
  void entry
  return null
}

/**
 * 规范化**一个条目**：按字段目录登记的名字铺开全部条目字段，再套用来源值。
 *
 * 契约：
 * - 输出对象包含 {@link entryFieldNames} 的全部字段（`extensions` 只在
 *   CharacterBook 形状或源里存在时保留），外加插件字段 `entryId` 与 `_plugin`；
 * - 未知键**原样保留**（不裁剪），并把最外层未知键名记进 `_plugin.unknownFields`；
 * - `_plugin.present` 记录源里**实际出现**的键，供 {@link exportNormalized}
 *   判断「该写回哪些键」，从而让未修改的书往返后语义等价；
 * - `key` / `keysecondary` 非数组时按源码强制为空数组并记 `KEY_FORCED_ARRAY`
 *   （`world-info.js:2114-2117`、`:2120-2123`）；
 * - 其余字段值**一律不改写**，类型不符只记 `FIELD_TYPE_UNEXPECTED`。
 *
 * **副作用**：无。入参不被修改，返回值是新对象树。
 *
 * @param {unknown} rawEntry - 原始条目（对象）。
 * @param {object} [options] - 入参。
 * @param {string} [options.shape] - 见 {@link ENTRY_SHAPE}；缺省按键名自动判定。
 * @param {number|string} [options.entryId] - 书内条目 ID；缺省从条目自身的 uid / id 取。
 * @param {number|string} [options.fallbackId] - 三者都缺时的兜底 ID（通常是数组下标）。
 * @param {string} [options.bookId] - 所属书的稳定 ID，用于生成 `_plugin.key`。
 * @param {string} [options.sourceFormat] - 来源格式（{@link WORLDBOOK_SOURCE_FORMAT}），写进 `_plugin.sourceFormat`。
 * @param {string|null} [options.converter] - 用到的外部转换器名字（`convertRisuLorebook` 等）；没转换时为 `null`。
 * @param {string[]} [options.convertedSourceKeys] - 转换器消费掉的**来源**键，并入 `_plugin.mappedSourceKeys`。
 * @param {string[]} [options.warnings] - 收集告警码的数组（会被就地 push）。
 * @returns {object} 规范化条目。
 * @throws {Error} `ENTRY_NOT_OBJECT`（条目不是对象）。
 */
export function normalizeEntry(rawEntry, options = {}) {
  if (!isPlainObject(rawEntry)) {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.ENTRY_NOT_OBJECT,
      `normalizeEntry 需要对象，实际是 ${rawEntry === null ? 'null' : typeof rawEntry}`,
    )
  }
  const warnings = Array.isArray(options.warnings) ? options.warnings : []
  const index = entryFieldIndex()
  const types = index.types
  const bookId = typeof options.bookId === 'string' ? options.bookId : ''
  const shape = options.shape === ENTRY_SHAPE.CHARACTER_BOOK || options.shape === ENTRY_SHAPE.INTERNAL
    ? options.shape
    : (looksLikeCharacterBookEntry(rawEntry) ? ENTRY_SHAPE.CHARACTER_BOOK : ENTRY_SHAPE.INTERNAL)

  if (index.degraded && !warnings.includes(WORLDBOOK_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)) {
    warnings.push(WORLDBOOK_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)
  }

  /** 源里实际出现的键（用于导出的「写不写」判定）。 @type {Set<string>} */
  const present = new Set()
  /** 被映射消费掉的来源键。 @type {string[]} */
  const mappedSourceKeys = []
  /** 原样保留的未知键。 @type {string[]} */
  const unknownFields = []
  /** 运行时字段（源码不落盘）在文件里出现了。 @type {string[]} */
  const runtimeOnlyKeys = []
  /** 源 extensions 里实际出现的键。 @type {string[]} */
  const presentExtensions = []
  /** extensions 里未被映射的键。 @type {string[]} */
  const unknownExtensionKeys = []

  /** @type {Record<string, unknown>} */
  const out = {}
  for (const name of index.names) out[name] = defaultFor(name)

  /** 记录类型告警。 @param {string} name - 字段名。 @param {unknown} value - 原值。 */
  const checkType = (name, value) => {
    const detail = typeMismatch(out, name, value, types)
    if (detail !== null && !warnings.includes(WORLDBOOK_WARNING_CODES.FIELD_TYPE_UNEXPECTED)) {
      warnings.push(WORLDBOOK_WARNING_CODES.FIELD_TYPE_UNEXPECTED)
    }
  }

  /** 强制数组（源码行为）。 @param {string} name - 字段名。 @param {unknown} value - 原值。 @returns {unknown[]} 数组。 */
  const forcedArray = (name, value) => {
    if (Array.isArray(value)) return [...value]
    if (!warnings.includes(WORLDBOOK_WARNING_CODES.KEY_FORCED_ARRAY)) {
      warnings.push(WORLDBOOK_WARNING_CODES.KEY_FORCED_ARRAY)
    }
    void name
    return []
  }

  let entryId = options.entryId

  if (shape === ENTRY_SHAPE.CHARACTER_BOOK) {
    // ---- CharacterBook 规范名 → 运行时内部名（world-info.js:5511-5550） ----
    const extensions = isPlainObject(rawEntry.extensions) ? rawEntry.extensions : null
    if (hasOwn(rawEntry, 'extensions')) {
      present.add('extensions')
      if (extensions !== null) {
        for (const key of Object.keys(extensions)) presentExtensions.push(key)
      }
    }
    out.extensions = extensions === null ? {} : deepCopyJson(extensions)

    if (hasOwn(rawEntry, 'keys')) {
      present.add('keys')
      mappedSourceKeys.push('keys')
      out.key = forcedArray('key', rawEntry.keys)
    }
    if (hasOwn(rawEntry, 'secondary_keys')) {
      present.add('secondary_keys')
      mappedSourceKeys.push('secondary_keys')
      out.keysecondary = forcedArray('keysecondary', rawEntry.secondary_keys)
    }
    if (hasOwn(rawEntry, 'comment')) {
      present.add('comment')
      mappedSourceKeys.push('comment')
      if (typeof rawEntry.comment === 'string') out.comment = rawEntry.comment
      else if (rawEntry.comment === undefined || rawEntry.comment === null) out.comment = ''
      else checkType('comment', rawEntry.comment)
    }
    if (hasOwn(rawEntry, 'content')) {
      present.add('content')
      mappedSourceKeys.push('content')
      out.content = rawEntry.content
      checkType('content', rawEntry.content)
    }
    if (hasOwn(rawEntry, 'constant')) {
      present.add('constant')
      mappedSourceKeys.push('constant')
      // 源码 5514：`entry.constant || false`，即真值判定。
      out.constant = Boolean(rawEntry.constant)
    }
    if (hasOwn(rawEntry, 'selective')) {
      present.add('selective')
      mappedSourceKeys.push('selective')
    }
    // 源码 5515：`selective: entry.selective || false` —— 与条目模板默认 true 不同。
    // 无论源里有没有这个键，CharacterBook 侧都要按真值判定写死，否则会把
    // 模板默认的 true 当成本书的取值，与酒馆导入结果不一致。
    out.selective = Boolean(rawEntry.selective)
    if (hasOwn(rawEntry, 'insertion_order')) {
      present.add('insertion_order')
      mappedSourceKeys.push('insertion_order')
      out.order = rawEntry.insertion_order
      checkType('order', rawEntry.insertion_order)
    }
    if (hasOwn(rawEntry, 'enabled')) {
      present.add('enabled')
      mappedSourceKeys.push('enabled')
      out.disable = !rawEntry.enabled
    } else {
      // 源码 5521：`disable: !entry.enabled` —— 缺 enabled 即视为禁用。
      out.disable = true
      if (!warnings.includes(WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_ENABLED_MISSING)) {
        warnings.push(WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_ENABLED_MISSING)
      }
    }
    if (hasOwn(rawEntry, 'id')) {
      present.add('id')
      mappedSourceKeys.push('id')
      if (entryId === undefined) entryId = rawEntry.id
    }
    if (entryId === undefined) {
      entryId = options.fallbackId ?? 0
      if (!warnings.includes(WORLDBOOK_WARNING_CODES.ENTRY_ID_FROM_INDEX)) {
        warnings.push(WORLDBOOK_WARNING_CODES.ENTRY_ID_FROM_INDEX)
      }
    }

    // extensions.* → 内部字段（含 position 的优先级，源码 5517）
    for (const [key, field] of Object.entries(EXTENSION_KEY_TO_FIELD)) {
      if (extensions === null || !hasOwn(extensions, key)) continue
      // 映射键可能落在白名单之外（例如 displayIndex 属「仅展示」area）：
      // 目录只决定「默认值填充」，**不决定要不要保留**，所以一律写回。
      out[field] = deepCopyJson(extensions[key])
      checkType(field, extensions[key])
    }
    // 源码 5517：`entry.extensions?.position ?? (entry.position === 'before_char' ? before : after)`
    // 注意顶层 position 只有两个值，**缺省时回退 after(1)** 而不是模板默认的 before(0)。
    if (extensions !== null && hasOwn(extensions, 'position')) {
      out.position = deepCopyJson(extensions.position)
    } else {
      out.position = rawEntry.position === 'before_char' ? 0 : 1
      if (hasOwn(rawEntry, 'position')) {
        present.add('position')
        mappedSourceKeys.push('position')
      }
    }
    if (extensions !== null) {
      for (const key of presentExtensions) {
        if (!hasOwn(EXTENSION_KEY_TO_FIELD, key)) unknownExtensionKeys.push(key)
      }
    }

    // 转换器不读取的规范键：原样保留 + 警告（不静默丢，也不假装有语义）
    for (const key of CHARACTER_BOOK_UNUSED_ENTRY_KEYS) {
      if (!hasOwn(rawEntry, key)) continue
      out[key] = deepCopyJson(rawEntry[key])
      unknownFields.push(key)
      if (!warnings.includes(WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_TOP_LEVEL_KEY_UNUSED)) {
        warnings.push(WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_TOP_LEVEL_KEY_UNUSED)
      }
    }
    for (const key of Object.keys(rawEntry)) {
      if (CHARACTER_BOOK_ENTRY_KEYS.includes(key)) continue
      if (unknownFields.includes(key)) continue
      defineOwn(out, key, deepCopyJson(rawEntry[key]))
      unknownFields.push(key)
    }
  } else {
    // ---- 内部名：按目录登记的名字直接取 ----
    for (const name of index.names) {
      if (!hasOwn(rawEntry, name)) continue
      present.add(name)
      if (name === 'key' || name === 'keysecondary') out[name] = forcedArray(name, rawEntry[name])
      else out[name] = deepCopyJson(rawEntry[name])
      checkType(name, rawEntry[name])
    }
    if (hasOwn(rawEntry, 'uid')) {
      present.add('uid')
      if (entryId === undefined) entryId = rawEntry.uid
    } else if (hasOwn(rawEntry, 'entryId')) {
      present.add('entryId')
      if (entryId === undefined) entryId = rawEntry.entryId
    }
    if (entryId === undefined) {
      entryId = options.fallbackId ?? 0
      if (!warnings.includes(WORLDBOOK_WARNING_CODES.ENTRY_ID_FROM_INDEX)) {
        warnings.push(WORLDBOOK_WARNING_CODES.ENTRY_ID_FROM_INDEX)
      }
    }
    // 运行时字段：文件里出现了就保留，但不凭空生成
    for (const name of RUNTIME_ONLY_ENTRY_FIELDS) {
      if (!hasOwn(rawEntry, name)) continue
      out[name] = deepCopyJson(rawEntry[name])
      runtimeOnlyKeys.push(name)
    }
    // 未知键原样保留
    const recognized = new Set([...index.names, ...RUNTIME_ONLY_ENTRY_FIELDS, 'uid', 'entryId', 'extensions'])
    for (const key of Object.keys(rawEntry)) {
      if (recognized.has(key)) continue
      defineOwn(out, key, deepCopyJson(rawEntry[key]))
      unknownFields.push(key)
    }
    if (hasOwn(rawEntry, 'extensions') && !present.has('extensions')) present.add('extensions')
  }

  out.uid = entryId
  out.entryId = entryId
  const sourceFormat = typeof options.sourceFormat === 'string' && options.sourceFormat !== ''
    ? options.sourceFormat
    : null
  const converter = typeof options.converter === 'string' && options.converter !== ''
    ? options.converter
    : null
  const convertedSourceKeys = Array.isArray(options.convertedSourceKeys) ? options.convertedSourceKeys : []
  out._plugin = {
    key: bookEntryKey(bookId, entryId),
    bookId,
    entryId,
    shape,
    // 「这条是从哪种文件来的」——转换器跑过之后，源文件形状已经看不出来了，
    // 所以来源格式必须显式记在条目上，UI 与报告都靠它。
    sourceFormat,
    converter,
    present: [...present],
    presentExtensions: [...presentExtensions],
    mappedSourceKeys: [...new Set([...convertedSourceKeys, ...mappedSourceKeys])],
    unknownFields: [...unknownFields],
    unknownExtensionKeys: [...unknownExtensionKeys],
    runtimeOnlyKeys: [...runtimeOnlyKeys],
  }

  return out
}

// --------------------------------------------------------------------------
// 导入
// --------------------------------------------------------------------------

/**
 * 一次世界书导入的**完整结果**（也落盘为 `.novel-workshop/worldbooks/<id>/r<NNN>.json`）。
 *
 * @typedef {object} WorldbookRecord
 * @property {string} bookId - 插件内稳定的书 ID（见 {@link bookIdOf}）。
 * @property {string} bookIdSource - `'source_name'` 或 `'content'`。
 * @property {string} sourceName - 原始文件名，仅用于展示。
 * @property {string} projectId - 作品 id。
 * @property {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @property {string} formatConfidence - 见 {@link CONFIDENCE}。
 * @property {Array<{code: string, detail: string, source: string|null}>} formatEvidence - 分类判据。
 * @property {number} revision - 修订号，导入时为 1。
 * @property {string} importedAt - ISO 8601 时间戳。
 * @property {string} rawOriginal - **原件文本**，未给 `rawText` 时是规范化 JSON 的再序列化。
 * @property {boolean} rawOriginalExact - `rawOriginal` 是否逐字节等于调用方给的原始文本。
 * @property {string} rawHash - `rawOriginal` 的 sha256（裸十六进制，无 `sha256:` 前缀）。
 * @property {number} rawBytes - `rawOriginal` 的 UTF-8 字节数。
 * @property {string} rawEncoding - 固定为 `'utf8'`。
 * @property {'object'|'array'} entriesContainer - 源里 `entries` 的容器形状。
 * @property {Record<string, unknown>} bookLevel - **书层字段**（含未知键），与条目字段分开。
 * @property {string[]} bookLevelKeys - `bookLevel` 的键名（源顺序）。
 * @property {object[]} entries - 规范化条目数组（每条带 `entryId` 与 `_plugin`）；raw-only 时为空数组。
 * @property {string[]} entryKeys - 与 `entries` 同序的稳定键（`bookId::entryId`）。
 * @property {Record<string, object>} entryIndex - 稳定键 → 条目。
 * @property {string[]} unknownFields - 未识别字段路径（含书层与条目级，已排序）。
 * @property {boolean} rawOnly - **一条可运行条目也产不出来**：只能存档，不能激活。
 * @property {boolean} activationSupported - 能否参与 `activate`；raw-only 时为 `false`。
 * @property {boolean} convertible - 该**来源格式**是否存在字段级转换路径（`unknown` 为 `false`）。
 * @property {string} conversionGap - raw-only 的具体原因；没有缺口时是空串。
 * @property {unknown[]} rawEntries - 源容器里的**原件条目**；只在 raw-only 时物化，其余情况为空数组。
 * @property {object|null} wrapperContext - 整卡导入时的外层上下文，否则 `null`。
 * @property {string[]} warnings - 稳定告警码列表。
 * @property {Array<{code: string, level: string, detail: string, source: string|null}>} issues - 问题列表。
 * @property {string} capability - 本模块达到的兼容等级。
 */

/**
 * 导入一份世界书：识别格式、保存原件、生成规范化副本。
 *
 * 一次做完第 8.4 节迁移流程里的四步：原件备份（`rawOriginal`）、识别格式
 * （`sourceFormat` + `formatEvidence`）、生成规范化副本（`entries` + `bookLevel`）、
 * 输出兼容报告（`issues` + `warnings`）。**不落盘**：写文件由调用方经
 * `../lib/fsx.js` 的 `atomicWriteJson` 完成。
 *
 * 拒绝条件（稳定码，见 {@link WORLDBOOK_ERROR_CODES}）：
 * - `json` 与 `rawText` 都没给 → `INPUT_MISSING`；
 * - 顶层不是对象 → `ROOT_NOT_OBJECT`；
 * - 顶层（或内嵌书）没有 `entries` → `ENTRIES_MISSING`；
 * - **`entries` 既不是对象也不是数组 → `ENTRIES_NOT_OBJECT_NOR_ARRAY`**；
 * - **Risu 的 `data` 缺失或不是数组 → `RISU_DATA_NOT_ARRAY`**（不再误报 `ENTRIES_MISSING`）；
 * - Novel / Agnai 的 `entries` 缺失或不是数组 → `NOVEL_ENTRIES_NOT_ARRAY` / `AGNAI_ENTRIES_NOT_ARRAY`；
 * - `sourceName` 给了但不是字符串 → `SOURCE_NAME_INVALID`；
 * - `rawText` 给了但不是字符串 → `RAW_TEXT_NOT_STRING`；
 * - 只给 `rawText` 且它不是合法 JSON → `RAW_TEXT_NOT_JSON`。
 *
 * 三种外部格式（Novel / Agnai / Risu）先经酒馆同款转换器映射成内部名条目
 * （{@link convertNovelLorebook} / {@link convertAgnaiMemoryBook} / {@link convertRisuLorebook}），
 * 再走统一的 {@link normalizeEntry}。**转换器消费掉的来源键记进 `_plugin.mappedSourceKeys`，
 * 没消费的键原样保留**。
 *
 * 条目的 **uid 只在书内解释**：条目键一律是 {@link bookEntryKey} 的
 * `` `${bookId}::${entryId}` ``，因此两本都从 uid 0 开始的书导入后
 * {@link collectEntryIndex} 不会报冲突。
 *
 * 同一本书内出现重复 uid 时（数组形状才可能），酒馆会在
 * `world-info.js:5507` 让后者覆盖前者；本模块改为给后续重复项加 `#<下标>`
 * 后缀并记 `ENTRY_ID_DUPLICATE_DISAMBIGUATED`，**两条都保留**——这是有意的
 * 行为差异，已在报告「已知行为差异」登记。
 *
 * @param {unknown} json - 解析后的 JSON 值；为 `undefined`/`null` 时必须给 `rawText`。
 * @param {object} [options] - 入参。
 * @param {string} [options.sourceName] - 原始文件名；缺省时书 ID 由内容派生。
 * @param {string} [options.rawText] - 原始文件文本，逐字节保留为 `rawOriginal`。
 * @param {string|Date} [options.now] - 导入时间；缺省取当前时间。
 * @param {string} [options.projectId] - 作品 id，参与书 ID 计算。
 * @param {string} [options.sourceFormat] - 指定格式；缺省自动判定并记 `SOURCE_FORMAT_AUTO`。
 * @param {number} [options.revision] - 修订号；缺省 1。
 * @returns {WorldbookRecord} 导入结果。
 * @throws {Error} 见上方拒绝条件。
 */
export function importWorldbook(json, options = {}) {
  const { sourceName, rawText, now, projectId, sourceFormat, revision } = options

  if (sourceName !== undefined && typeof sourceName !== 'string') {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.SOURCE_NAME_INVALID,
      `sourceName 必须是字符串（实际 ${sourceName === null ? 'null' : typeof sourceName}）`,
    )
  }
  if (rawText !== undefined && typeof rawText !== 'string') {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.RAW_TEXT_NOT_STRING,
      `rawText 必须是字符串（实际 ${rawText === null ? 'null' : typeof rawText}）`,
    )
  }

  let parsed = json
  if (typeof rawText === 'string') {
    let rawParsed
    try {
      rawParsed = JSON.parse(stripBom(rawText))
    } catch (error) {
      throw worldbookError(WORLDBOOK_ERROR_CODES.RAW_TEXT_NOT_JSON, `rawText 不是合法 JSON：${error.message}`)
    }
    if (parsed === undefined || parsed === null) parsed = rawParsed
    else if (!deepEqualJson(parsed, rawParsed)) {
      throw worldbookError(
        WORLDBOOK_ERROR_CODES.RAW_TEXT_JSON_MISMATCH,
        'rawText 解析出的 JSON 与 json 参数不一致；拒绝把一份内容的原件配到另一份规范化记录上',
      )
    }
  } else if (parsed === undefined || parsed === null) {
    throw worldbookError(WORLDBOOK_ERROR_CODES.INPUT_MISSING, 'importWorldbook 需要 json 或 rawText 之一')
  }

  /** @type {string[]} */
  const warnings = []
  const classification = classifyWorldbook(parsed)
  /** @type {Array<{code: string, level: string, detail: string, source: string|null}>} */
  const issues = [...classification.issues]

  for (const item of issues) {
    if (item.level === ISSUE_LEVEL.ERROR) {
      throw worldbookError(item.code, item.detail)
    }
  }

  let format = classification.sourceFormat
  if (sourceFormat === undefined || sourceFormat === null || sourceFormat === '') {
    warnings.push(WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_AUTO)
  } else if (typeof sourceFormat !== 'string') {
    throw worldbookError(
      WORLDBOOK_ERROR_CODES.SOURCE_NAME_INVALID,
      `sourceFormat 必须是字符串或缺省（实际 ${typeof sourceFormat}）`,
    )
  } else {
    format = sourceFormat
    if (!ALL_WORLDBOOK_SOURCE_FORMATS.includes(sourceFormat)) {
      warnings.push(WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_UNRECOGNIZED)
    }
  }
  if (format === WORLDBOOK_SOURCE_FORMAT.UNKNOWN) {
    warnings.push(WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_UNKNOWN)
  }
  if (entryFieldCatalogStatus().degraded && !warnings.includes(WORLDBOOK_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)) {
    warnings.push(WORLDBOOK_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)
  }

  // ---- 书 ID：有文件名按文件名派生，没有才按内容派生 ----
  const hasName = typeof sourceName === 'string' && sourceName.trim() !== ''
  if (!hasName) warnings.push(WORLDBOOK_WARNING_CODES.BOOK_ID_FROM_CONTENT)

  // ---- 原件 ----
  const rawOriginalExact = typeof rawText === 'string'
  if (!rawOriginalExact) warnings.push(WORLDBOOK_WARNING_CODES.RAW_ORIGINAL_RESERIALIZED)
  const rawOriginal = rawOriginalExact ? rawText : `${JSON.stringify(parsed, null, 2)}\n`
  const bookId = hasName ? bookIdOf(sourceName, projectId) : contentBookIdOf(rawOriginal, projectId)

  // ---- 定位书体：整卡导入时下钻到 data.character_book ----
  let book = parsed
  /** @type {object|null} */
  let wrapperContext = null
  if (isPlainObject(parsed.data) && isPlainObject(parsed.data.character_book)
    && (parsed.spec === 'chara_card_v2' || !hasOwn(parsed, 'entries'))) {
    book = parsed.data.character_book
    wrapperContext = {
      kind: 'character_card_v2',
      spec: typeof parsed.spec === 'string' ? parsed.spec : null,
      spec_version: typeof parsed.spec_version === 'string' ? parsed.spec_version : null,
      character_name: typeof parsed.data.name === 'string' ? parsed.data.name : null,
    }
  }

  // ---- 外部格式：先把来源条目映射成内部名条目，再进统一的规范化 ----
  //
  // **这一步必须在书层字段之前**：Risu 的条目容器是顶层 `data`，Novel / Agnai 的
  // 是 `entries`；容器键本身既不是书层字段，也不该被存两遍。
  const converter = foreignConverterFor(format)
  if (converter !== null) {
    warnings.push(WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_CONVERTED)
    issues.push(issue(
      WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_CONVERTED,
      ISSUE_LEVEL.INFO,
      `已按酒馆同款转换器 ${converter.name} 把 ${converter.container} 里的条目映射成运行时内部名条目（${converter.source}）`,
      converter.source,
    ))
  }
  const containerKey = converter === null ? 'entries' : converter.container

  // ---- 书层字段：条目容器以外的一切原样搬进 bookLevel，不与条目混在一起 ----
  /** @type {Record<string, unknown>} */
  const bookLevel = {}
  for (const key of Object.keys(book)) {
    if (key === containerKey) continue
    // 书层键名同样来自输入文件：`"__proto__"` 作为顶层键时，
    // `bookLevel[key] = ...` 会把 bookLevel 的原型换掉，这个书层字段既进不了
    // `bookLevelKeys`，也进不了导出结果。
    defineOwn(bookLevel, key, deepCopyJson(book[key]))
  }
  const bookLevelKeys = Object.keys(bookLevel)
  const unknownBookLevel = bookLevelKeys.filter((key) => !isKnownBookLevelKey(format, key))
  if (unknownBookLevel.length > 0) warnings.push(WORLDBOOK_WARNING_CODES.BOOK_LEVEL_UNKNOWN_KEYS)
  if (format === WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_V2
    && CHARACTER_BOOK_IGNORED_BOOK_LEVEL_KEYS.some((key) => hasOwn(bookLevel, key))
    && !warnings.includes(WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_BOOK_LEVEL_IGNORED_BY_TAVERN)) {
    warnings.push(WORLDBOOK_WARNING_CODES.CHARACTER_BOOK_BOOK_LEVEL_IGNORED_BY_TAVERN)
  }

  // ---- 条目槽位：外部格式先转换，其余按容器形状取 ----
  //
  // `entries` is the one hard requirement a world book has (`worldinfo.js:116-118`
  // treats `'entries' in payload` as its only structural check) — but **only for
  // the formats whose entries really live there**. A Risu lorebook keeps them under
  // `data` (`world-info.js:5406`), so demanding `entries` from it threw a stable but
  // wrong `ENTRIES_MISSING` that pointed the caller at the wrong field.
  /**
   * 源容器里的原始元素（与 `slots` 同序同长）。
   * 只在 raw-only 时物化进 `rawEntries`——否则整份原件会在记录里存两遍。
   * @type {unknown[]}
   */
  const sourceElements = []
  /** @type {Array<{raw: unknown, id: number|string|undefined, fallback: number|string}>} */
  const slots = []
  let container = 'object'

  if (converter !== null) {
    // 转换器自己校验容器形状并抛**该格式专属**的稳定码（RISU_DATA_NOT_ARRAY 等）。
    const converted = converter.convert(parsed)
    const sourceContainer = parsed[containerKey]
    container = 'array'
    sourceContainer.forEach((original, index) => {
      sourceElements.push(original)
      // 转换器保证同序同长；非对象元素会被映射成空对象（present 为空 → 不可运行）。
      slots.push({ raw: converted[index], id: undefined, fallback: index })
    })
  } else {
    if (!isPlainObject(book.entries) && !Array.isArray(book.entries)) {
      throw worldbookError(
        WORLDBOOK_ERROR_CODES.ENTRIES_MISSING,
        `世界书缺少 entries（独立 world JSON 是 uid→entry 对象，CharacterBook v2 是数组）；`
        + `实际是 ${book.entries === null ? 'null' : typeof book.entries}`,
      )
    }
    container = Array.isArray(book.entries) ? 'array' : 'object'
    if (container === 'array') {
      book.entries.forEach((raw, index) => {
        const id = isPlainObject(raw)
          ? (hasOwn(raw, 'id') ? raw.id : (hasOwn(raw, 'uid') ? raw.uid : (hasOwn(raw, 'entryId') ? raw.entryId : undefined)))
          : undefined
        sourceElements.push(raw)
        slots.push({ raw, id, fallback: index })
      })
    } else {
      for (const key of Object.keys(book.entries)) {
        sourceElements.push(book.entries[key])
        slots.push({ raw: book.entries[key], id: undefined, fallback: key })
      }
    }
  }

  /** @type {object[]} */
  const entries = []
  /** @type {string[]} */
  const entryKeys = []
  /** @type {Record<string, object>} */
  const entryIndex = {}
  /** @type {string[]} */
  const unknownFields = []
  /** 已被占用的 entryId（字符串形式），用于重复 uid 去重。 @type {Set<string>} */
  const takenIds = new Set()

  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index]
    if (!isPlainObject(slot.raw)) {
      if (!warnings.includes(WORLDBOOK_WARNING_CODES.ENTRY_NOT_OBJECT)) {
        warnings.push(WORLDBOOK_WARNING_CODES.ENTRY_NOT_OBJECT)
      }
      issues.push(issue(
        WORLDBOOK_WARNING_CODES.ENTRY_NOT_OBJECT,
        ISSUE_LEVEL.WARNING,
        `第 ${index} 个条目不是对象（${slot.raw === null ? 'null' : typeof slot.raw}），已跳过`,
      ))
      continue
    }
    const entry = normalizeEntry(slot.raw, {
      entryId: slot.id,
      fallbackId: slot.fallback,
      bookId,
      warnings,
      sourceFormat: format,
      converter: converter === null ? null : converter.name,
      convertedSourceKeys: converter === null ? [] : converterSourceKeysOf(format),
    })
    // 同书内重复 uid：酒馆让后者覆盖前者（world-info.js:5507），本模块两条都保留。
    let entryId = entry.entryId
    const token = String(entryId)
    if (takenIds.has(token)) {
      const disambiguated = `${token}#${index}`
      entryId = disambiguated
      entry.entryId = disambiguated
      entry._plugin.entryId = disambiguated
      entry._plugin.key = bookEntryKey(bookId, disambiguated)
      entry._plugin.disambiguatedFrom = token
      if (!warnings.includes(WORLDBOOK_WARNING_CODES.ENTRY_ID_DUPLICATE_DISAMBIGUATED)) {
        warnings.push(WORLDBOOK_WARNING_CODES.ENTRY_ID_DUPLICATE_DISAMBIGUATED)
      }
      issues.push(issue(
        WORLDBOOK_WARNING_CODES.ENTRY_ID_DUPLICATE_DISAMBIGUATED,
        ISSUE_LEVEL.WARNING,
        `第 ${index} 个条目的 uid ${token} 在同一本书里已出现；酒馆会让后者覆盖前者，本模块改为保留两条（后者记为 ${disambiguated}）`,
        SOURCES.CHARACTER_BOOK_CONVERT,
      ))
    }
    takenIds.add(String(entryId))
    entries.push(entry)
    entryKeys.push(bookEntryKey(bookId, entryId))
    entryIndex[bookEntryKey(bookId, entryId)] = entry
    for (const name of entry._plugin.unknownFields) {
      unknownFields.push(`${ENTRY_PATH_PREFIX}[${entryId}].${name}`)
    }
    for (const name of entry._plugin.unknownExtensionKeys) {
      unknownFields.push(`${ENTRY_PATH_PREFIX}[${entryId}].extensions.${name}`)
    }
  }

  if (entries.length === 0) warnings.push(WORLDBOOK_WARNING_CODES.EMPTY_ENTRIES)

  // ---- raw-only：一条可运行条目也产不出来 ----
  //
  // "可运行"的判据是**这条条目真的承载了字段**（`_plugin.present` 非空）。一个
  // `{"weird": 1}` 元素会被规范化成 key / content 全空的条目——它进不了任何一次
  // 激活（`no_keys` / `empty_content`），却和真条目一起躺在 `entries` 里，看起来
  // 像"导入成功"。这种书必须显式标成只能存档。
  //
  // **已经声明过 raw-only 的规范化记录不再重新判定**：raw-only 书的 `entries` 是空
  // 数组，再导入一次会看到"0 个源元素"，于是状态被静默清成 `rawOnly: false`——
  // 那条"不能激活"的结论就消失了，接着激活返回零命中。状态必须跟着记录走。
  const declaredRawOnly = parsed.format === NORMALIZED_FORMAT && parsed.rawOnly === true
  const runnable = entries.filter((entry) => entry._plugin.present.length > 0)
  const rawOnly = declaredRawOnly || (sourceElements.length > 0 && runnable.length === 0)
  /** 转换缺口的说明；空串表示没有缺口。 */
  let conversionGap = declaredRawOnly && typeof parsed.conversionGap === 'string' ? parsed.conversionGap : ''
  /** @type {unknown[]} */
  let rawEntries = []
  if (rawOnly) {
    warnings.push(WORLDBOOK_WARNING_CODES.RAW_ONLY_NO_RUNNABLE_ENTRIES)
    if (!warnings.includes(WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_NOT_CONVERTED)) {
      warnings.push(WORLDBOOK_WARNING_CODES.SOURCE_FORMAT_NOT_CONVERTED)
    }
    rawEntries = declaredRawOnly && Array.isArray(parsed.rawEntries)
      ? parsed.rawEntries.map((element) => deepCopyJson(element))
      : sourceElements.map((element) => deepCopyJson(element))
    if (conversionGap === '') conversionGap = describeConversionGap(format, converter, sourceElements)
    issues.push(issue(
      WORLDBOOK_WARNING_CODES.RAW_ONLY_NO_RUNNABLE_ENTRIES,
      ISSUE_LEVEL.WARNING,
      `${rawEntries.length} 个源条目里没有任何一个能映射成可运行条目：${conversionGap}`,
    ))
    // 可运行条目为空：原件进 rawEntries，`entries` 不留"看起来像条目"的空壳。
    entries.length = 0
    entryKeys.length = 0
    for (const key of Object.keys(entryIndex)) delete entryIndex[key]
    unknownFields.length = 0
  }

  for (const key of unknownBookLevel) unknownFields.push(key)
  const activationSupported = !rawOnly

  // -------------------------------------------------------------------------
  // 内容就绪度：把「格式支持」与「现在能触发」分开（审计 DOMAIN-03）
  // -------------------------------------------------------------------------
  //
  // ## 它修的是什么
  //
  // `activationSupported` 只回答「**这个格式**能不能交给激活器」。而 UI 把它读成了
  // 「这份书能生效」—— 于是一本只有 `comment`、只有 `key`、只有 `content`，或者
  // `constant` 配空正文的书，会显示 `activationSupported: true` 而激活结果是空的。
  //
  // **那个输出本身不是兼容 BUG**：格式受支持确实不等于内容当前能触发，酒馆也允许用户
  // 编辑空条目。要改的是界面不该把「可交给激活器」翻译成「内容就绪且会生效」。
  //
  // ## 判据来自激活器自己，**顺序也照着它来**
  //
  // 下面几类逐条复用 `worldbook-activate.js` 的语义，这里不另立一套规则。顺序不是随意的：
  // 激活器先判 `disable`（4689），再判正文装饰器（4763-4772），然后判常驻（4781），
  // 再判"没有关键词"（4793），最后才在预算阶段拒绝空正文（4939）。**一条既无触发词又无
  // 正文的条目，激活器给出的第一个理由是"没有触发词"** —— 诊断跟着同一个顺序，作者看到的
  // 才是他会遇到的那一关。
  //
  // | 就绪度问题 | 激活器的对应判据 | 源码位置 |
  // |---|---|---|
  // | `disabled` | `entry.disable === true` | 4689-4692 |
  // | `decoratorSuppressed` | `@@dont_activate` 直接排除 | 4769-4772 |
  // | `decoratorEmptyContent` | `@@activate` 直接激活，仍要过空正文那一关 | 4763-4767 + 5088 |
  // | `noTrigger` | 非 constant 且 `key` 为空数组 | 4793-4796 |
  // | `constantEmptyContent` | constant 走"直接激活"，仍要过空正文那一关 | 4777-4782 + 5088 |
  // | `emptyContent` | `!entry.content` | 4939-4940 / 5088-5091 |
  //
  // **装饰器解析与激活器共用同一份实现**（`compat/worldbook-decorators.js`，审计 B-02）。
  // 此前这里只看 `constant` 与非空 `key`，于是 `@@activate` 条目被摘要判成「没有触发词」，
  // 而激活器在关键词判定之前就把它激活了 —— 同一份书，摘要说不会生效，实跑却每轮生效。
  //
  // **它承诺的是"静态潜在就绪度"**，不是本轮概率、预算或冷却一定命中 —— 那三件事取决于
  // 调用时的 `context`，在导入这一刻无从知晓。所以字段名是 `potentiallyActivatable…`，
  // 而不是 `willActivate…`。
  const { potentiallyActivatableEntryCount: potentiallyActivatable, readinessWarnings } = summarizeWorldbookReadiness(entries, rawOnly)

  return {
    bookId,
    bookIdSource: hasName ? 'source_name' : 'content',
    sourceName: hasName ? sourceName : '',
    projectId: projectId ?? '',
    sourceFormat: format,
    // Explicit discriminator for "this object has already been normalized".
    //
    // Callers used to infer it from `Array.isArray(book.entries)`, which is wrong:
    // a raw SillyTavern CharacterBook also carries an `entries` **array**, so the
    // guess matched it and the raw `keys` / `secondary_keys` / `insertion_order`
    // fields went straight into the activator, where no primary key could ever
    // match. A marker cannot be confused with an input shape.
    format: NORMALIZED_FORMAT,
    formatConfidence: classification.confidence,
    formatEvidence: classification.evidence,
    revision: Number.isInteger(revision) && revision >= 1 ? revision : 1,
    importedAt: toIsoTimestamp(now),
    rawOriginal,
    rawOriginalExact,
    rawHash: sha256Text(rawOriginal),
    rawBytes: Buffer.byteLength(rawOriginal, 'utf8'),
    rawEncoding: 'utf8',
    entriesContainer: container,
    bookLevel,
    bookLevelKeys,
    entries,
    entryKeys,
    entryIndex,
    unknownFields: [...new Set(unknownFields)].sort(),
    // ---- raw-only 三态（UI 契约，见 docs/compat-matrix 与交付报告） ----
    //
    // 这三个字段回答的是**三个不同的问题**，UI 必须分开显示，不能合成一个绿色兼容标识：
    //   rawOnly              这份书是不是"只能存档"
    //   activationSupported  能不能拿去 activate（raw-only 一律 false）
    //   convertible          这个**格式**有没有字段级转换路径（unknown 才是 false）
    rawOnly,
    activationSupported,
    convertible: format !== WORLDBOOK_SOURCE_FORMAT.UNKNOWN,
    conversionGap,
    // ---- 内容就绪度（审计 DOMAIN-03） ----
    //
    // `activationSupported` 说的是**格式**可交给激活器；这两个字段说的是**内容**现在
    // 有没有机会被触发。UI 应当把它们分开显示（「格式支持；当前 0 条就绪」），并在
    // `0 条就绪但格式支持` 时给出**去编辑**的入口，而不是一个绿色兼容标识。
    potentiallyActivatableEntryCount: potentiallyActivatable,
    readinessWarnings,
    rawEntries,
    wrapperContext,
    warnings: [...new Set(warnings)],
    issues,
    capability: WORLDBOOK_IMPORT_CAPABILITY,
  }
}

/**
 * 某个书层键在该格式下是否「已知」。
 *
 * 已知不等于「酒馆会用」：`character_book_v2` 的 `scan_depth` / `token_budget` /
 * `recursive_scanning` 是**规范里的已知键但 1.18.0 不读取**（目录 WB-I-07/08/09），
 * 所以它们既算已知、又会单独记一条「酒馆不消费」的说明。
 *
 * @param {string} sourceFormat - 见 {@link WORLDBOOK_SOURCE_FORMAT}。
 * @param {string} key - 书层键名。
 * @returns {boolean} 已知返回 `true`。
 */
function isKnownBookLevelKey(sourceFormat, key) {
  switch (sourceFormat) {
    case WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_V2:
      return CHARACTER_BOOK_BOOK_LEVEL_KEYS.includes(key)
    case WORLDBOOK_SOURCE_FORMAT.CHARACTER_BOOK_LEGACY:
      return CHARACTER_BOOK_BOOK_LEVEL_KEYS.includes(key)
    case WORLDBOOK_SOURCE_FORMAT.NATIVE_STORY_BIBLE:
      return key === NATIVE_FORMAT_MARKER
        || STANDALONE_BOOK_LEVEL_KEYS.includes(key)
        || CHARACTER_BOOK_BOOK_LEVEL_KEYS.includes(key)
    case WORLDBOOK_SOURCE_FORMAT.WORLD_JSON:
    case WORLDBOOK_SOURCE_FORMAT.WORLD_JSON_ARRAY:
      // 独立世界书是**开放容器**：酒馆只硬校验 entries，其余键原样落盘
      // （worldinfo.js:116-146 整份 payload 直接写入），所以这里不做未知判定。
      return true
    default:
      return true
  }
}

// --------------------------------------------------------------------------
// 导出
// --------------------------------------------------------------------------

/**
 * 导出**原件**：返回导入时的原始文本。
 *
 * 保证是**逐字节相等**，但只对 `rawOriginalExact === true` 的记录成立——
 * 也就是调用 {@link importWorldbook} 时给了 `rawText`。没给 `rawText` 时
 * `rawOriginal` 是规范化 JSON 的再序列化，此时函数仍返回它，但
 * `rawOriginalExact` 为 `false` 且 `warnings` 里有 `RAW_ORIGINAL_RESERIALIZED`，
 * 调用方必须先看这个标志再承诺「未修改导出」。
 *
 * 本函数**不经过任何字段映射，也不重新序列化**。
 *
 * @param {WorldbookRecord} book - {@link importWorldbook} 的返回值。
 * @returns {string} 原始文本。
 * @throws {Error} `RAW_ORIGINAL_MISSING`（记录里没有 `rawOriginal`）。
 */
export function exportRaw(book) {
  if (!isPlainObject(book) || typeof book.rawOriginal !== 'string') {
    throw worldbookError(WORLDBOOK_ERROR_CODES.RAW_ORIGINAL_MISSING, 'exportRaw 需要带 rawOriginal 的导入结果')
  }
  return book.rawOriginal
}

/**
 * 把一条规范化条目写回**内部名**形状（独立世界书 / 插件自有格式）。
 *
 * 写不写某个键的规则（两条之一成立就写）：
 * 1. 源里实际出现过这个键（`_plugin.present`）；
 * 2. 当前值不等于字段目录登记的默认值（说明被编辑过或本来就非默认）。
 *
 * 未知键按原样写回。`_plugin` 是派生元数据，**不导出**。
 *
 * @param {object} entry - 规范化条目。
 * @returns {Record<string, unknown>} 内部名形状的条目。
 */
function entryToInternalObject(entry) {
  const plugin = isPlainObject(entry._plugin) ? entry._plugin : {}
  const present = new Set(Array.isArray(plugin.present) ? plugin.present : [])
  const names = entryFieldIndex().names
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const name of names) {
    if (name === 'uid') continue
    const value = entry[name]
    if (value === undefined) continue
    if (name === 'extensions') {
      if (!present.has('extensions') && Object.keys(value).length === 0) continue
    } else if (!present.has(name) && isDefaultValue(name, value)) {
      continue
    }
    out[name] = deepCopyJson(value)
  }
  for (const name of RUNTIME_ONLY_ENTRY_FIELDS) {
    if (entry[name] !== undefined) out[name] = deepCopyJson(entry[name])
  }
  for (const name of (Array.isArray(plugin.unknownFields) ? plugin.unknownFields : [])) {
    if (entry[name] !== undefined) defineOwn(out, name, deepCopyJson(entry[name]))
  }
  if (present.has('entryId')) out.entryId = entry.entryId
  // uid 放最前，与酒馆落盘文件的可读顺序一致
  return { uid: entry.uid, ...out }
}

/**
 * 把一条规范化条目写回 **CharacterBook 规范名**形状。
 *
 * 映射依据 `characters.js:663-722`（ST 的反向导出）与 `world-info.js:2608-2643`
 * 的 `originalWIDataKeyMap`。三个必须知道的细节：
 * 1. `id` 取 `uid`（`characters.js:671`），本函数**总是写出** `id`，
 *    因为条目在数组里的位置可能变，没有 id 就无法对应回源；
 * 2. 顶层 `position` 只有 `'before_char'` / `'after_char'` 两个值，
 *    `position == 0` 才是 `before_char`，其余一律 `after_char`（`:680`），
 *    **完整位置信息只能靠 `extensions.position` 保全**；
 * 3. `enabled = !disable`（`:679`）。
 *
 * `use_regex` 是 ST 导出时硬编码 `true` 的键（`:681`），全仓库没有读取点，
 * 因此本函数**只在源里出现过时才写出**，不凭空生成。
 *
 * @param {object} entry - 规范化条目。
 * @returns {Record<string, unknown>} CharacterBook 形状的条目。
 */
function entryToCharacterBookObject(entry) {
  const plugin = isPlainObject(entry._plugin) ? entry._plugin : {}
  const present = new Set(Array.isArray(plugin.present) ? plugin.present : [])
  const presentExtensions = new Set(Array.isArray(plugin.presentExtensions) ? plugin.presentExtensions : [])
  /** @type {Record<string, unknown>} */
  const out = { id: entry.uid }

  if (present.has('keys') || !isDefaultValue('key', entry.key)) out.keys = deepCopyJson(entry.key)
  if (present.has('content') || !isDefaultValue('content', entry.content)) out.content = entry.content
  if (present.has('comment') || !isDefaultValue('comment', entry.comment)) out.comment = entry.comment
  if (present.has('constant') || !isDefaultValue('constant', entry.constant)) out.constant = entry.constant
  if (present.has('selective') || !isDefaultValue('selective', entry.selective)) out.selective = entry.selective
  if (present.has('secondary_keys') || !isDefaultValue('keysecondary', entry.keysecondary)) {
    out.secondary_keys = deepCopyJson(entry.keysecondary)
  }
  if (present.has('insertion_order') || !isDefaultValue('order', entry.order)) out.insertion_order = entry.order
  if (present.has('enabled') || !isDefaultValue('disable', entry.disable)) out.enabled = !entry.disable
  if (present.has('position') || !isDefaultValue('position', entry.position)) {
    out.position = entry.position === 0 ? 'before_char' : 'after_char'
  }
  if (present.has('use_regex')) out.use_regex = true

  // extensions：先原样搬回，再用内部字段覆盖「源里出现过或非默认」的映射键。
  const extensions = isPlainObject(entry.extensions) ? deepCopyJson(entry.extensions) : {}
  for (const [key, field] of Object.entries(EXTENSION_KEY_TO_FIELD)) {
    // `hasOwn` 而不是 `field in entry`：`in` 会走原型链，而条目对象上可能有
    // 用户可控的原型（`__proto__` 曾能替换它）。原型链一旦成为判据来源，
    // `entry[field]` 读到的就不是条目自己的字段，而是攻击者给的值，
    // 它会被原样写进导出结果的 `extensions`。
    if (!hasOwn(entry, field)) continue
    const value = entry[field]
    if (value === undefined) continue
    const knownDefault = Object.prototype.hasOwnProperty.call(ENTRY_FIELD_DEFAULTS, field)
    if (!presentExtensions.has(key) && knownDefault && isDefaultValue(field, value)) continue
    extensions[key] = deepCopyJson(value)
  }
  if (Object.keys(extensions).length > 0) out.extensions = extensions

  // 转换器不读取的规范键与未知键：原样写回
  for (const key of (Array.isArray(plugin.unknownFields) ? plugin.unknownFields : [])) {
    if (key === 'extensions') continue
    if (entry[key] !== undefined) defineOwn(out, key, deepCopyJson(entry[key]))
  }
  return out
}

/**
 * 把一条规范化条目按**它自己的源形状**写回。
 *
 * @param {object} entry - 规范化条目。
 * @returns {Record<string, unknown>} 可序列化的条目。
 */
function entryToExportObject(entry) {
  const shape = entry._plugin?.shape === ENTRY_SHAPE.CHARACTER_BOOK ? ENTRY_SHAPE.CHARACTER_BOOK : ENTRY_SHAPE.INTERNAL
  return shape === ENTRY_SHAPE.CHARACTER_BOOK ? entryToCharacterBookObject(entry) : entryToInternalObject(entry)
}

/**
 * 生成**规范化导出对象**：按明确的字段映射回写，保留未知字段。
 *
 * 容器形状跟随源（`entriesContainer`）：独立世界书写回 uid→entry 对象，
 * CharacterBook 写回数组。单条条目按它**各自的源形状**写回
 * （{@link ENTRY_SHAPE}），因此即使一本书里混了两种形状的条目也能往返。
 *
 * 书层字段（`bookLevel`）原样带回顶层，包括 `scan_depth` / `token_budget` /
 * `recursive_scanning` 与所有未知书层键；整卡导入时导出的是**书本身**，
 * 不是外层角色卡。
 *
 * 幂等：对同一份记录反复调用得到同一个对象（纯函数，不改动入参）。
 *
 * @param {WorldbookRecord} book - {@link importWorldbook} 的返回值。
 * @returns {Record<string, unknown>} 规范化对象（可交给 `atomicWriteJson`）。
 * @throws {Error} `ROOT_NOT_OBJECT`（入参不是导入结果）。
 */
export function toNormalizedObject(book) {
  if (!isPlainObject(book) || !Array.isArray(book.entries)) {
    throw worldbookError(WORLDBOOK_ERROR_CODES.ROOT_NOT_OBJECT, 'toNormalizedObject 需要 importWorldbook 的返回值')
  }
  /** @type {Record<string, unknown>} */
  const out = isPlainObject(book.bookLevel) ? deepCopyJson(book.bookLevel) : {}
  const container = book.entriesContainer === 'array' ? 'array' : 'object'
  if (container === 'array') {
    out.entries = book.entries.map((entry) => entryToExportObject(entry))
  } else {
    /** @type {Record<string, unknown>} */
    const map = {}
    // 条目 uid 来自输入文件，可以是 `__proto__`（对象容器下条目键即 uid）。
    // 直接 `map[uid] = ...` 会让这条条目在导出里**静默消失**：赋值被原型
    // setter 吃掉，`JSON.stringify` 看不到它。导入记录里还在，导出却少一条。
    for (const entry of book.entries) defineOwn(map, String(entry.uid), entryToExportObject(entry))
    out.entries = map
  }
  return out
}

/**
 * 导出**规范化副本**：按字段映射回写的 JSON 文本，**未知字段一并保留**。
 *
 * 序列化是确定性的（2 空格缩进 + 末尾换行，与 `preset-revision.js` 的
 * `exportNormalized` 同风格），所以同一条记录每次导出得到同一段文本。
 *
 * **与 {@link exportRaw} 是两个不同的保证**：本函数保证「编辑后语义等价」——
 * 把导出结果重新 {@link importWorldbook} 回来，条目的规范字段与书层字段都与
 * 导出前一致；它**不保证**逐字节等于原件。
 *
 * @param {WorldbookRecord} book - {@link importWorldbook} 的返回值。
 * @returns {string} 规范化后的 JSON 文本。
 * @throws {Error} 见 {@link toNormalizedObject}。
 */
export function exportNormalized(book) {
  return `${JSON.stringify(toNormalizedObject(book), null, 2)}\n`
}

/**
 * 比较两份导入结果的**语义等价性**：书层字段与逐条规范字段是否一致。
 *
 * 这是第 7.2 节「编辑后语义等价导出」的检查入口。比较时忽略：
 * `_plugin`（派生元数据）、`bookId` / `rawHash` 等标识与摘要、
 * 以及条目顺序（数组顺序在 CharacterBook 里无语义，语义由 `id` 承载）。
 *
 * `extensions` 按**语义**比较而不是逐字节比较：`extensions` 是源对象的
 * 无损副本（目录 WB-S-08），导出时会把「源里出现过或非默认」的映射键补写进去
 * （例如编辑过 `probability` 就会补 `extensions.probability`），这些键的值
 * 已经由条目上的内部字段承载，所以比较时跳过
 * {@link EXTENSION_KEY_TO_FIELD} 覆盖的键，只比未知扩展键。
 *
 * @param {WorldbookRecord} left - 左记录。
 * @param {WorldbookRecord} right - 右记录。
 * @returns {{equivalent: boolean, bookLevelDiff: string[], entryDiffs: Array<{entryId: number|string, fields: string[]}>, missing: Array<number|string>}} 比较结果。
 */
export function compareNormalized(left, right) {
  const bookLevelDiff = []
  const leftBook = isPlainObject(left?.bookLevel) ? left.bookLevel : {}
  const rightBook = isPlainObject(right?.bookLevel) ? right.bookLevel : {}
  for (const key of new Set([...Object.keys(leftBook), ...Object.keys(rightBook)])) {
    if (!deepEqualJson(leftBook[key], rightBook[key])) bookLevelDiff.push(key)
  }

  /** 扩展袋的语义比较：只比未被映射的键。 @param {unknown} a - 左袋。 @param {unknown} b - 右袋。 @returns {boolean} 等价返回 `true`。 */
  const extensionsEqual = (a, b) => {
    const leftBag = isPlainObject(a) ? a : {}
    const rightBag = isPlainObject(b) ? b : {}
    const keys = [...new Set([...Object.keys(leftBag), ...Object.keys(rightBag)])]
      .filter((key) => !Object.prototype.hasOwnProperty.call(EXTENSION_KEY_TO_FIELD, key))
    return keys.every((key) => deepEqualJson(leftBag[key], rightBag[key]))
  }

  /** @param {WorldbookRecord} record - 记录。 @returns {Map<string, object>} id → 条目。 */
  const byId = (record) => {
    const map = new Map()
    for (const entry of Array.isArray(record?.entries) ? record.entries : []) map.set(String(entry.entryId), entry)
    return map
  }
  const leftEntries = byId(left)
  const rightEntries = byId(right)
  /** @type {Array<{entryId: number|string, fields: string[]}>} */
  const entryDiffs = []
  /** @type {Array<number|string>} */
  const missing = []
  for (const [id, entry] of leftEntries) {
    const other = rightEntries.get(id)
    if (other === undefined) {
      missing.push(entry.entryId)
      continue
    }
    /** @type {string[]} */
    const fields = []
    for (const name of entryFieldNames()) {
      if (name === 'uid') continue
      if (name === 'extensions') {
        if (!extensionsEqual(entry.extensions, other.extensions)) fields.push(name)
        continue
      }
      if (!deepEqualJson(entry[name], other[name])) fields.push(name)
    }
    for (const name of RUNTIME_ONLY_ENTRY_FIELDS) {
      if (!deepEqualJson(entry[name], other[name])) fields.push(name)
    }
    for (const name of (entry._plugin?.unknownFields ?? [])) {
      if (!deepEqualJson(entry[name], other[name])) fields.push(name)
    }
    if (fields.length > 0) entryDiffs.push({ entryId: entry.entryId, fields })
  }
  for (const [id, entry] of rightEntries) {
    if (!leftEntries.has(id)) missing.push(entry.entryId)
  }

  return {
    equivalent: bookLevelDiff.length === 0 && entryDiffs.length === 0 && missing.length === 0,
    bookLevelDiff,
    entryDiffs,
    missing,
  }
}

// --------------------------------------------------------------------------
// 落盘（可选）
// --------------------------------------------------------------------------

/** 世界书仓库根相对于作品根的路径（第 8.1 节的 `.novel-workshop/worldbooks/`）。 */
export const WORLDBOOK_DIR_RELATIVE = '.novel-workshop/worldbooks'

/** 修订号在文件名里的最少位数（`r001`）。 */
export const WORLDBOOK_REVISION_DIGITS = 3

/**
 * 本模块在落盘路径上抛出的稳定码。
 * @type {Readonly<Record<string, string>>}
 */
export const WORLDBOOK_STORE_ERROR_CODES = Object.freeze({
  /** 该 `bookId` 下没有任何修订。 */
  WORLDBOOK_NOT_FOUND: 'WORLDBOOK_NOT_FOUND',
  /** 指定修订号不存在。 */
  REVISION_NOT_FOUND: 'REVISION_NOT_FOUND',
  /** 修订文件存在但读不出或不是合法 JSON。 */
  WORLDBOOK_UNREADABLE: 'WORLDBOOK_UNREADABLE',
  /** 传给 {@link saveWorldbook} 的对象不是导入结果。 */
  WORLDBOOK_INVALID: 'WORLDBOOK_INVALID',
  /** `bookId` 不是单一安全的目录名，拼进仓库路径会越界。 */
  WORLDBOOK_ID_UNSAFE: 'WORLDBOOK_ID_UNSAFE',
})

/**
 * 世界书仓库根目录：`<root>/.novel-workshop/worldbooks`。
 * @param {string} root - 作品根目录。
 * @returns {string} 仓库根目录。
 */
export function worldbooksDir(root) {
  return join(root, ...WORLDBOOK_DIR_RELATIVE.split('/'))
}

/**
 * 单本书的目录：`<root>/.novel-workshop/worldbooks/<bookId>`。
 *
 * **这个函数只算路径，不做任何校验，也从不抛**——{@link saveWorldbook} 的公开
 * 契约里它是"路径计算"而不是"入口"。真正的门在 {@link assertSafeBookId}，
 * 由三个落盘入口在**任何 IO 之前**调用。
 *
 * @param {string} root - 作品根目录。
 * @param {string} bookId - 稳定书 ID。
 * @returns {string} 书目录。
 */
export function worldbookDir(root, bookId) {
  return join(worldbooksDir(root), bookId)
}

/**
 * 拒绝一个会把自己拼出世界书仓库的 `bookId`，返回它。
 *
 * 为什么这个门必须存在：`bookId` 在插件内是**稳定 ID**，但它在几个入口上直接来自
 * 调用方——`loadWorldbook(root, bookId)` 的 `bookId`、`saveWorldbook` 的
 * `book.bookId`、以及 `resolveBookReferences` 里跨线过来的 `{bookId, revision}`。
 * `worldbookDir` 只是一次 `path.join`，于是 `'../../victim'` 会被 `join` 老老实实
 * 归一化到仓库外：`loadWorldbook` 会读出那个目录下的 `r001.json` + `r001.raw.txt`
 * （任意文件读），`saveWorldbook` 会在那里**新建** `r001.json` / `r001.raw.txt`
 * （任意文件写）。`readdirSync` 的 `r\d+.json` 过滤只限制文件**名**，不限制目录。
 *
 * 判据直接复用 `lib/paths.js` 的 {@link isSafeRelativePath}——那是本包唯一一套
 * "一个字符串能不能安全地当路径分量"的规则，它同时挡掉上跳、盘符、UNC、`\\?\`、
 * NTFS ADS 的 `:`、尾点尾空格、以及 `CON` / `NUL` 一类设备名。不在这里另写一份：
 * 两套规则一定会漂移。
 *
 * **另加一条**：`isSafeRelativePath` 接受**多分量**相对路径（`a/b` 是合法的项目内
 * 相对路径），而 `bookId` 必须是**单一**目录名。少了这一条，`saveWorldbook` 会把
 * 书写到 `worldbooks/a/b/r001.json`——`listWorldbooks` 只枚举仓库的**直接**子项，
 * 于是那本书再也列不出来（静默丢书），而 `listWorldbookRevisions('a')` 又在
 * `a/` 下找不到 `r\d+.json`，读回来是 `WORLDBOOK_NOT_FOUND`。所以这里额外要求
 * 没有分隔符。
 *
 * @param {unknown} bookId - 待检查的书 ID。
 * @returns {string} 原样的 `bookId`（已确认安全）。
 * @throws {Error} `WORLDBOOK_ID_UNSAFE`（{@link WORLDBOOK_STORE_ERROR_CODES}）。
 */
export function assertSafeBookId(bookId) {
  const single = typeof bookId === 'string' && !bookId.includes('/') && !bookId.includes('\\')
  if (!single || bookId === '' || !isSafeRelativePath(bookId)) {
    throw worldbookError(
      WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_ID_UNSAFE,
      `bookId 必须是单一安全的目录名（不得为空、不得含分隔符 / 盘符 / 上跳 / . 分量 / NTFS 数据流冒号 / Windows 设备名）：${JSON.stringify(bookId)}`,
    )
  }
  return bookId
}

/**
 * 修订号 → 文件名里的数字段。
 * @param {number} revision - 修订号。
 * @returns {string} 例如 `001`。
 */
function revisionToken(revision) {
  return String(revision).padStart(WORLDBOOK_REVISION_DIGITS, '0')
}

/**
 * 列出某个书 ID 下的全部修订号（升序）。
 *
 * **直接扫目录**，不依赖任何索引文件：索引写坏不影响读取。
 *
 * @param {string} root - 作品根目录。
 * @param {string} bookId - 稳定书 ID。
 * @returns {number[]} 升序修订号；目录不存在返回 `[]`。
 */
export function listWorldbookRevisions(root, bookId) {
  assertSafeBookId(bookId)
  const dir = worldbookDir(root, bookId)
  if (!existsSync(dir)) return []
  /** @type {number[]} */
  const numbers = []
  for (const entry of readdirSync(dir)) {
    const match = /^r(\d+)\.json$/.exec(entry)
    if (match !== null) numbers.push(Number.parseInt(match[1], 10))
  }
  return numbers.sort((a, b) => a - b)
}

/**
 * Resolve book **references** into whole records.
 *
 * A caller that holds a library listing has `{bookId, revision}` — an id, not the
 * entries. Shipping every book's contents to the browser just to activate one
 * would be slower and a wider surface than needed, so the reference form is what
 * crosses the wire and this is where it is resolved.
 *
 * Anything that is not a reference (a whole record, a raw book object) passes
 * through untouched, so the two forms can be mixed in one array.
 *
 * @param {string} root - 作品根目录.
 * @param {unknown[]} books - the books and/or references.
 * @returns {{books: unknown[], failures: {bookId: string, reason: string}[]}} the resolved books and the references that could not be read.
 */
export function resolveBookReferences(root, books) {
  const list = Array.isArray(books) ? books : []
  const isReference = (item) => item !== null && typeof item === 'object' && !Array.isArray(item)
    && !isNormalizedBook(item)
    && item.entries === undefined
    && typeof item.bookId === 'string' && item.bookId !== ''
  const resolved = []
  const failures = []
  for (const item of list) {
    if (item === null || item === undefined) continue
    if (!isReference(item)) { resolved.push(item); continue }
    try {
      resolved.push(loadWorldbook(root, item.bookId, Number.isInteger(item.revision) ? item.revision : undefined))
    } catch (error) {
      // A stale id must not blank the whole activation: the readable books still
      // run, and the failure is reported beside them.
      failures.push({ bookId: item.bookId, reason: String(error?.message ?? error) })
    }
  }
  return { books: resolved, failures }
}

/**
 * 列出作品根下已落盘的世界书。
 *
 * 仓库一直是「可写但没人写」的状态——{@link saveWorldbook} 有完整实现却零调用方，
 * 因此也不存在读取方。这个函数把 {@link worldbooksDir} 从一次路径计算变成一座库：
 * 有了它，界面才可能列出「有哪些书」。
 *
 * 每本书读的是它**最新一条**修订的规范化副本；读不出来的书不会被静默跳过，而是以
 * `unreadable: true` + `reason` 出现在结果里——"看不见的坏数据"比"看得见的坏数据"
 * 更难排查。
 *
 * **能力状态随行返回**（`rawOnly` / `activationSupported` / `convertible` /
 * `conversionGap`）。它们在规范化副本里本来就有，只是此前没被投影出来——结果是**库列表**
 * 上的三枚徽标永远不亮：界面只能退回「没有可运行条目」这种**由事实推导**的说法，而那不是
 * `rawOnly` 的等价物（一本真正为空的书同样没有条目）。作者从列表上分不出「原件存着但没转换」
 * 与「这本书就是空的」，而这两件事的下一步动作完全不同。
 *
 * @param {string} root - 作品根目录。
 * @returns {{bookId: string, revision: number|null, sourceName: string, sourceFormat: string, entryCount: number, rawOnly: boolean, activationSupported: boolean, convertible: boolean, conversionGap: string, potentiallyActivatableEntryCount: number, readinessWarnings: object[], unreadable: boolean, reason: string}[]} 已落盘的书，按 `bookId` 升序。
 */
export function listWorldbooks(root) {
  const dir = worldbooksDir(root)
  if (!existsSync(dir)) return []
  const books = []
  for (const entry of readdirSync(dir)) {
    const numbers = listWorldbookRevisions(root, entry)
    if (numbers.length === 0) continue
    const revision = numbers[numbers.length - 1]
    try {
      const record = loadWorldbook(root, entry, revision)
      const rawOnly = record.rawOnly === true
      const readiness = summarizeWorldbookReadiness(Array.isArray(record.entries) ? record.entries : [], rawOnly)
      books.push({
        bookId: entry,
        revision,
        sourceName: typeof record.sourceName === 'string' ? record.sourceName : entry,
        sourceFormat: typeof record.sourceFormat === 'string' ? record.sourceFormat : 'unknown',
        entryCount: Array.isArray(record.entries) ? record.entries.length : 0,
        // 三项都从规范化副本读，**不从 `entryCount` 推**：条目数为 0 既可能是 raw-only，
        // 也可能是一本真的空书，把两者合成一个结论就是这份投影此前的问题。
        rawOnly,
        activationSupported: record.activationSupported === true,
        convertible: record.convertible === true,
        conversionGap: typeof record.conversionGap === 'string' ? record.conversionGap : '',
        ...readiness,
        unreadable: false,
        reason: '',
      })
    } catch (error) {
      books.push({
        bookId: entry,
        revision,
        sourceName: entry,
        sourceFormat: 'unknown',
        entryCount: 0,
        // **读不出来不等于可激活。** 这三项在失败行上全部取否定的保守值：一份读不出来的
        // 书不可能被激活，而 `activationSupported: true` 会让界面把一个坏文件画成可用。
        rawOnly: false,
        activationSupported: false,
        convertible: false,
        conversionGap: '',
        potentiallyActivatableEntryCount: 0,
        readinessWarnings: [],
        unreadable: true,
        reason: String(error?.message ?? error),
      })
    }
  }
  return books.sort((left, right) => left.bookId.localeCompare(right.bookId))
}

/**
 * 写入一条世界书修订：规范化副本与**原件**分开落盘。
 *
 * 契约（不可变性）：**永不覆盖**已存在的修订号。请求的号被占用时改用
 * `max + 1`，返回值的 `revision` 是**实际落盘的号**（与
 * `preset-revision.js:saveRevision` 同一约定，第 8.2 节的
 * `WorldbookRevision` 也要求「旧任务引用不可变修订」）。
 *
 * 两个文件都经 `../lib/fsx.js` 的 `atomicWriteJson` / `atomicWriteText` 原子写：
 * 中断只会留下「旧文件」或「完整新文件」，不会留下半写的文件被下游当合法输入。
 *
 * ```text
 * <root>/.novel-workshop/worldbooks/<bookId>/r001.json      # 规范化副本（不含原件文本）
 * <root>/.novel-workshop/worldbooks/<bookId>/r001.raw.txt   # 原件：逐字节可导出
 * ```
 *
 * @param {string} root - 作品根目录。
 * @param {WorldbookRecord} book - {@link importWorldbook} 的返回值。
 * @param {object} [options] - 可选项。
 * @param {number} [options.revision] - 指定修订号；被占用时改用下一个空号。
 * @returns {WorldbookRecord & {files: {normalized: string, raw: string}}} 实际落盘的记录。
 * @throws {Error} `WORLDBOOK_INVALID`（记录形状不对）。
 */
export function saveWorldbook(root, book, options = {}) {
  if (!isPlainObject(book) || typeof book.bookId !== 'string' || book.bookId === '') {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_INVALID, 'saveWorldbook 需要带 bookId 的导入结果')
  }
  if (typeof book.rawOriginal !== 'string') {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_INVALID, '记录缺少 rawOriginal，无法保存原件')
  }
  assertSafeBookId(book.bookId)

  const dir = worldbookDir(root, book.bookId)
  const taken = listWorldbookRevisions(root, book.bookId)
  const requested = Number.isInteger(options.revision) && options.revision >= 1
    ? options.revision
    : (Number.isInteger(book.revision) && book.revision >= 1 ? book.revision : 1)
  const revision = taken.includes(requested) ? (taken.length === 0 ? 1 : Math.max(...taken) + 1) : requested

  const normalizedPath = join(dir, `r${revisionToken(revision)}.json`)
  const rawPath = join(dir, `r${revisionToken(revision)}.raw.txt`)

  // 原件与规范化副本分开写：JSON 里不放原件文本，避免同一份内容存两遍。
  const { rawOriginal, ...rest } = book
  atomicWriteText(rawPath, rawOriginal)
  atomicWriteJson(normalizedPath, {
    ...rest,
    revision,
    rawFile: `r${revisionToken(revision)}.raw.txt`,
    normalizedFile: `r${revisionToken(revision)}.json`,
  })

  return { ...book, revision, files: { normalized: normalizedPath, raw: rawPath } }
}

/**
 * 读取一条世界书修订（含**逐字节**的原件文本）。
 *
 * 原件从 `r<NNN>.raw.txt` 按**字节**读回后解码，因此 BOM 与 CRLF 都原样保留，
 * 读回后可以直接交给 {@link exportRaw} 做未修改导出。
 *
 * @param {string} root - 作品根目录。
 * @param {string} bookId - 稳定书 ID。
 * @param {number} [revision] - 修订号；缺省取最新一条。
 * @returns {WorldbookRecord & {files: {normalized: string, raw: string}}} 记录。
 * @throws {Error} `WORLDBOOK_NOT_FOUND` / `REVISION_NOT_FOUND` / `WORLDBOOK_UNREADABLE`。
 */
export function loadWorldbook(root, bookId, revision) {
  // 显式再挡一次，而不是依赖 `listWorldbookRevisions` 的副作用：这个函数的
  // 第一句是"用 bookId 定位目录"，门必须在它之前。
  assertSafeBookId(bookId)
  const numbers = listWorldbookRevisions(root, bookId)
  if (numbers.length === 0) {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_NOT_FOUND, `世界书不存在或没有修订：${bookId}`)
  }
  const target = revision === undefined || revision === null ? numbers[numbers.length - 1] : revision
  if (!numbers.includes(target)) {
    throw worldbookError(
      WORLDBOOK_STORE_ERROR_CODES.REVISION_NOT_FOUND,
      `世界书 ${bookId} 没有修订 r${revisionToken(target)}；现有修订：${numbers.join(', ')}`,
    )
  }

  const dir = worldbookDir(root, bookId)
  const normalizedPath = join(dir, `r${revisionToken(target)}.json`)
  const rawPath = join(dir, `r${revisionToken(target)}.raw.txt`)
  const text = readTextIfExists(normalizedPath)
  if (text === undefined) {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_UNREADABLE, `修订文件缺失：${normalizedPath}`)
  }
  let record
  try {
    record = JSON.parse(text)
  } catch (error) {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_UNREADABLE, `修订文件不是合法 JSON：${normalizedPath}（${error.message}）`)
  }
  if (!isPlainObject(record)) {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_UNREADABLE, `修订文件不是对象：${normalizedPath}`)
  }
  const bytes = readBytesIfExists(rawPath)
  if (bytes === undefined) {
    throw worldbookError(WORLDBOOK_STORE_ERROR_CODES.WORLDBOOK_UNREADABLE, `原件缺失：${rawPath}`)
  }

  return {
    ...record,
    rawOriginal: bytes.toString('utf8'),
    rawOriginalExact: true,
    files: { normalized: normalizedPath, raw: rawPath },
  }
}
