/**
 * 兼容报告：逐项标注「支持 / 采用小说语义 / 仅保留 / 阻塞」。
 *
 * 为什么需要
 * ----------
 * 设计文档第 6.1 节：兼容不是一句「兼容」，而是四件可验证的事，并且
 * **一个预设的不同功能可以处于不同等级**：
 *
 * | 等级 | 具体保证 |
 * |---|---|
 * | C0 格式兼容 | 文件能识别，原字段保留，不支持项有报告 |
 * | C1 编辑兼容 | 支持的设置可编辑、保存、重载与导出 |
 * | C2 组装兼容 | 作用域、宏、顺序、角色、位置、预算结果可对齐 |
 * | C3 运行兼容 | 参数透传、继续/重生成、状态效果按指定后端契约执行 |
 *
 * 同节最后一句是硬要求：**页面应展示每项「支持、采用小说语义、仅保留、阻塞」，
 * 不要只有一个笼统绿色「兼容」标签。** 本模块把这个要求变成可执行的数据与检查：
 *
 * 1. 遍历四份字段目录（`preset-prompts` / `preset-sampling` / `worldbook-fields` /
 *    `macro-environment`）的**每一个 area**，逐项产出一行；
 * 2. 每行的等级是**实际达到**的等级，不是期望等级；
 * 3. 每行的 `reason` 必须点名一个**已实现模块**（预设侧的 `preset-formats` /
 *    `preset-revision` / `preset-compile`，世界书侧的 `worldbook-import` /
 *    `worldbook-activate`，宏侧的 `macros`），不允许凭空标 `supported`；
 * 4. 每行的 `evidence` 回指字段目录里的 `source` 与 `line`，判断可以回源复核；
 * 5. {@link assertNoBlanketClaim} 把「禁止笼统结论」变成一条会失败的断言。
 *
 * 判断规则（都在代码里，不是一张 area→status 的死表）
 * --------------------------------------------------
 * 规则按固定顺序求值，**首个命中者胜出**：
 *
 * 1. `text-completion`（第 6.2 节）：本 area 里凡是 `backend` 含 “text completion”、
 *    路径含 `instruct` / `story_string`、或来源文件是 `instruct-macros.js` 的字段，
 *    都属于文本补全。全部命中 → `blocked`；部分命中 → `preserved-only`
 *    （按最弱一环标注）。第 6.2 节要求「只有实现了 Context Template、Instruct 序列、
 *    停止词以及相应文本后端后，才允许标为可运行」，本插件没有文本后端，因此
 *    这些 area **不得**标 `supported`。
 * 2. `novel-semantics`（第 6.5 节）：本 area 被设定侧登记表
 *    `story-bible/tavern-preset/divergences.js` 里的条目命中时，标 `novel-semantics`。
 *    登记表是单一来源，本模块只做「条目 → area」的链接，不改写条目。
 * 3. `assembly-partial`：组装层（C2 模块）只覆盖了本 area 的一部分字段时，标
 *    `preserved-only`——能被识别的都保留，但整块不能声称可组装。
 * 4. `uncovered`：没有任何已实现模块覆盖，或只有 C0 识别层覆盖时，标 `preserved-only`。
 * 5. `supported`：由已实现模块完整覆盖，等级取覆盖模块里最高的那个。
 *
 * 覆盖判定是**运行期验证**的：本模块动态 import 每个兄弟模块，确认它导出
 * 登记表里声明的符号；符号缺失或模块不可读时该模块的覆盖记为失效并给出告警码，
 * 相关 area 自动降级——不会因为「模块加载失败」而虚报支持。
 *
 * 差异登记表（第 6.5 节）
 * --------------------
 * 第 6.5 节要求「现有五类已登记差异应逐条改进或保留说明，不能在迁移时删除登记表来
 * 制造『兼容完成』」。因此报告带一个 `divergences` 字段：能找到登记表就逐条并入
 * （一条都不丢），找不到就如实写「未找到登记表」，**绝不编造条目**。
 *
 * @module compat/capability-report
 */

import { existsSync } from 'node:fs'
import { TEXT_TEMPLATE_FIELDS } from '../runtime/text-completion.js'
import { fileURLToPath } from 'node:url'

import { areasOf, catalogSummary, fieldsOf, loadCatalog } from './field-catalog.js'

// --------------------------------------------------------------------------
// 公开常量
// --------------------------------------------------------------------------

/**
 * 一个 area 的兼容状态（第 6.1 节的四个枚举，逐字使用设计文档的措辞）。
 * @type {Readonly<Record<string, string>>}
 */
export const AREA_STATUS = Object.freeze({
  /** 已实现模块完整覆盖。 */
  SUPPORTED: 'supported',
  /** 采用小说语义，与酒馆原生行为有意不同（第 6.5 节）。 */
  NOVEL_SEMANTICS: 'novel-semantics',
  /** 只能识别与保存，不能编辑或运行。 */
  PRESERVED_ONLY: 'preserved-only',
  /** 有明确缺失能力，不得声称可运行（第 6.2 节）。 */
  BLOCKED: 'blocked',
})

/** 四种状态的稳定顺序，供界面排序与图例使用。 */
export const STATUS_ORDER = Object.freeze([
  AREA_STATUS.SUPPORTED,
  AREA_STATUS.NOVEL_SEMANTICS,
  AREA_STATUS.PRESERVED_ONLY,
  AREA_STATUS.BLOCKED,
])

/** 状态的中文标签（页面直接显示这一列）。 */
export const STATUS_LABELS = Object.freeze({
  [AREA_STATUS.SUPPORTED]: '支持',
  [AREA_STATUS.NOVEL_SEMANTICS]: '采用小说语义',
  [AREA_STATUS.PRESERVED_ONLY]: '仅保留',
  [AREA_STATUS.BLOCKED]: '阻塞',
})

/** 四个兼容等级，从低到高（第 6.1 节的表）。 */
export const COMPAT_LEVELS = Object.freeze(['C0', 'C1', 'C2', 'C3'])

/** 等级的中文标签。 */
export const LEVEL_LABELS = Object.freeze({
  C0: 'C0 格式兼容',
  C1: 'C1 编辑兼容',
  C2: 'C2 组装兼容',
  C3: 'C3 运行兼容',
})

/** 稳定诊断码。报告里的 `warnings` 只用这些值。 */
export const CAPABILITY_REPORT_CODES = Object.freeze({
  /** 兄弟模块无法 import（未组装进 `src/`，或文件缺失）。 */
  IMPLEMENTATION_UNAVAILABLE: 'IMPLEMENTATION_UNAVAILABLE',
  /** 模块存在但没有导出登记表里声明的符号。 */
  IMPLEMENTATION_SYMBOL_MISSING: 'IMPLEMENTATION_SYMBOL_MISSING',
  /** 找不到差异登记表（第 6.5 节）。 */
  DIVERGENCE_REGISTRY_MISSING: 'DIVERGENCE_REGISTRY_MISSING',
  /** 差异登记表里的条目没有被链接到任何 area。 */
  DIVERGENCE_UNLINKED: 'DIVERGENCE_UNLINKED',
  /** 链接表里出现了登记表中不存在的条目 id（登记表被改名或删条）。 */
  DIVERGENCE_LINK_UNKNOWN: 'DIVERGENCE_LINK_UNKNOWN',
  /** 字段目录无法读取。 */
  CATALOG_UNAVAILABLE: 'CATALOG_UNAVAILABLE',
})

/** 判定「完整覆盖」的字段命中比例下限。 */
export const FIELD_COVERAGE_THRESHOLD = 0.7

/** 判定「文本补全相关」的路径关键字。 */
export const TEXT_COMPLETION_PATH_PATTERN = /instruct|story_string/i

/** 判定「文本补全相关」的来源文件关键字（`instruct-macros.js` 等）。 */
export const TEXT_COMPLETION_SOURCE_PATTERN = /instruct/i

/** 判定「文本补全相关」的后端条件关键字。 */
export const TEXT_COMPLETION_BACKEND_PATTERN = /text\s*completion/i

/** 差异登记表相对本模块的位置（`src/compat/` → `src/story-bible/tavern-preset/`）。 */
export const DIVERGENCE_REGISTRY_SPECIFIER = '../story-bible/tavern-preset/divergences.js'

/**
 * **兼容策略登记表**：有意的行为取舍，逐条给出策略、理由与可回源的出处。
 *
 * 与 `divergences`（`story-bible/tavern-preset/divergences.js` 里的**语义差异**）不同，
 * 这里登记的是**边界策略**：同样是"和酒馆不一样"或"比酒馆更严/更宽"的地方，但它们不是
 * 领域语义差异，而是"在酒馆自己都不校验的地方，插件选哪一边"。
 *
 * 为什么必须登记：这些策略藏在代码分支里，报告里不写，读者就会把"兼容酒馆"理解成
 * "每一个边界都字节级相同"。{@link buildCapabilityReport} 会把整张表放进
 * `report.policies`，UI 可以直接展示。
 *
 * @type {ReadonlyArray<{id: string, title: string, policy: string, reason: string, source: string}>}
 */
export const COMPAT_POLICIES = Object.freeze([
  Object.freeze({
    id: 'card_v3_array_data',
    title: 'V3 角色卡的 `data` 是数组时按空对象兼容',
    policy: '兼容优先：V3 的规格判定与酒馆逐字对齐（只要求 `data` 非空且 `typeof` 是 object），数组放行；字段读取走安全路径，原始数组保留在 `extra_fields.data_original`。',
    reason: '酒馆 `TavernCardValidator.js:159-167` 只做 `typeof` 判定，`data: []` 会通过。插件原先用 `isPlainObject` 拒绝它，等于"酒馆能打开的卡插件打不开"，破坏逐项兼容。数组没有字段可读，所以按空对象归一化，同时留档原件——兼容不等于静默丢结构。V2 侧仍逐项校验，因为酒馆在 V2 侧也逐项校验。',
    source: 'src/story-bible/character-cards-decode.js:282-330（`_validateSpecV3`）、SillyTavern-release/src/validator/TavernCardValidator.js:159-167',
  }),
  Object.freeze({
    id: 'worldbook_raw_only',
    title: '世界书 raw-only：只存档、不激活',
    policy: '一条可运行条目也产不出来的书标成 `rawOnly: true` / `activationSupported: false`：`entries`（可运行）为空数组，原件进 `rawEntries`，`conversionGap` 说明缺什么；`activate` 对这类书抛稳定码 `SOURCE_FORMAT_NOT_CONVERTED`。',
    reason: '旧行为把不可映射的元素照旧放进 `entries`，得到空 `key` / 空 `content` 的条目——"导入成功 + warning"与"内容去哪了"同时成立，拿去激活就是静默零命中，与"这本书本来就没有关键词"无从区分。raw-only 把两个结论分开：可存档是事实，可激活是另一个事实。',
    source: 'src/compat/worldbook-import.js（`importWorldbook` 的 raw-only 分支）、src/compat/worldbook-activate.js（`normalizeBook` 的 SOURCE_FORMAT_NOT_CONVERTED 门）',
  }),
  Object.freeze({
    id: 'preset_runnable_gate',
    title: '预设 `runnable` 以"能否进管线"为准',
    policy: '`runnable = 格式可跑 && 酒馆校验没拒绝 && 没有 error 级问题`；"酒馆的 validateObject 会放行"单独由 `sourceValid` 表达。三个状态 `recognizable` / `importable` / `runnable` 分开给出。',
    reason: '`data.prompts` 是普通对象时酒馆的 `validateObject` 只看 `typeof`、会放行，但 `PromptManager.js:1018/:1023` 的 `prompts.length` 与 `prompts.forEach` 都要求数组，管线下一步就崩。旧实现把这种 bundle 同时标成"校验放行"和"可运行"，两个结论互相矛盾；一个字段不能同时回答两个问题。',
    source: 'src/compat/preset-formats.js（`buildResult` 的 runnable 门槛）、SillyTavern-release/public/scripts/PromptManager.js:1018-1033、:1842-1845',
  }),
  Object.freeze({
    id: 'worldbook_foreign_converters',
    title: 'Novel / Agnai / Risu 用酒馆同款转换器',
    policy: '三种外部格式先经 `convertNovelLorebook` / `convertAgnaiMemoryBook` / `convertRisuLorebook` 映射成运行时内部名条目，再走统一的 `normalizeEntry`；转换器没消费的来源键原样保留。',
    reason: '酒馆对这三种格式**都调用转换器**（`world-info.js:5358-5401` / `:5448-5496` / `:5403-5446`）。只保留原件会让"格式已识别"与"条目可用"之间留一个静默缺口：调用方看到导入成功，却激活不到任何内容。',
    source: 'src/compat/worldbook-import.js（三个导出转换器 + `foreignConverterFor`）',
  }),
])

// --------------------------------------------------------------------------
// 已实现模块登记表
// --------------------------------------------------------------------------

/**
 * @typedef {object} ImplementationSpec
 * @property {string} id - 模块 id，也是 `reason` 里点名的名字。
 * @property {string[]} catalogs - 本模块负责的字段目录 id；{@link specCoversCatalog} 据此
 *   决定是否对它跑覆盖判定。**这一项必须显式写**：漏写会让该模块的所有覆盖判定被跳过，
 *   相关 area 全部降级成「仅保留 / C0」，`supported` 永远不可达（见下方各条登记项）。
 * @property {string} specifier - 相对本模块的 import 说明符。
 * @property {string} level - 模块自述达到的等级（C0/C1/C2/C3）。
 * @property {string} [levelSymbol] - 模块导出的等级常量名；存在时以运行期取值为准。
 * @property {string[]} symbols - 必须导出的符号，缺失即视为覆盖失效。
 * @property {string} header - 模块自述等级的位置；随命中（`rows[].hits[].header`）
 *   一起输出供回源复核，不拼进 `reason`。
 * @property {(ctx: AreaContext, impl: Record<string, unknown>) => (CoverageHit|null)} coverage
 *   - 该模块对本 area 的覆盖判定；返回 `null` 表示不覆盖。
 */

/**
 * @typedef {object} CoverageHit
 * @property {number} matched - 被覆盖的字段数。
 * @property {number} total - 该 area 的字段总数。
 * @property {string} via - 具体是哪几个导出函数/常量做的。
 * @property {string} [declared] - 人工声明覆盖的理由（仅当确实无法逐字段推导时使用）。
 */

/**
 * 已实现模块登记表。
 *
 * 每一条都对应一个真实存在、可 import、并且**导出被点名符号**的兄弟模块；
 * 等级取自模块自己的自述（文件头注释或导出常量），不是这里凭空写的。
 * 新增模块时只往这张表里加一行——规则本身不用改。
 *
 * @type {ReadonlyArray<ImplementationSpec>}
 */
export const IMPLEMENTATION_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'preset-formats',
    catalogs: Object.freeze(['prompts', 'sampling']),
    specifier: './preset-formats.js',
    level: 'C0',
    symbols: ['classifyPreset', 'validateBundle', 'detectTextCompletionPreset', 'SOURCE_FORMAT'],
    header: 'src/compat/preset-formats.js:46-47（模块自述 C0）',
    coverage: (ctx) => (ctx.catalog === 'prompts' || ctx.catalog === 'sampling'
      ? { matched: ctx.fields.length, total: ctx.fields.length, via: 'classifyPreset / validateBundle（文件识别与导入校验）' }
      : null),
  }),
  Object.freeze({
    id: 'preset-revision',
    catalogs: Object.freeze(['prompts', 'sampling']),
    specifier: './preset-revision.js',
    level: 'C1',
    symbols: ['createRevision', 'loadRevision', 'listRevisions', 'normalizePreset'],
    header: 'src/compat/preset-revision.js:53（模块自述不做 C2/C3）',
    coverage: (ctx) => (ctx.catalog === 'prompts' || ctx.catalog === 'sampling'
      ? { matched: ctx.fields.length, total: ctx.fields.length, via: 'normalizePreset / createRevision / listRevisions（规范化、原件保存、重载与导出）' }
      : null),
  }),
  Object.freeze({
    id: 'preset-compile',
    catalogs: Object.freeze(['prompts', 'sampling']),
    specifier: './preset-compile.js',
    level: 'C2',
    symbols: ['compileMessages', 'resolveParameters', 'buildMacroEnvironment', 'COMPILE_MODE', 'PARAMETER_SPECS'],
    header: 'src/compat/preset-compile.js:19-20（模块自述 C2）',
    /**
     * 采样目录里无法逐字段推导、但确实由本模块实现的 area（理由随行给出）。
     *
     * **归因必须是可回源的调用点。** `tools/check-compat-claims.mjs` 会断言这里
     * 提到的每个函数都有调用方——「生成类型」原先归因于 `toWireParameters`，而那个
     * 函数全仓库零调用方（真实行为在 `resolveParameters` 的 `PARAMETER_CONDITIONS`
     * 里），这正是那条检查要挡住的漂移。
     */
    declaredAreas: Object.freeze({
      sampling: Object.freeze({
        '生成类型': 'resolveParameters 的 PARAMETER_CONDITIONS 按生成类型分支（quiet 强制非流式、noMultiSwipeTypes 不发送 n），常量 NO_MULTI_SWIPE_TYPES 与酒馆 openai.js:2726 对齐。',
      }),
    }),
    coverage: (ctx, impl) => {
      if (ctx.catalog === 'prompts') {
        return { matched: ctx.fields.length, total: ctx.fields.length, via: 'compileMessages / buildMacroEnvironment / resolveParameters（作用域、宏、顺序、角色、位置、预算）' }
      }
      if (ctx.catalog !== 'sampling') return null
      const declared = ctx.spec.declaredAreas?.sampling?.[ctx.area]
      if (declared !== undefined) {
        return { matched: ctx.fields.length, total: ctx.fields.length, via: 'resolveParameters', declared }
      }
      const specs = impl?.PARAMETER_SPECS ?? {}
      const matched = ctx.fields.filter((field) => parameterSpecOf(leafOf(field.path), specs) !== null).length
      return matched === 0
        ? null
        : { matched, total: ctx.fields.length, via: 'resolveParameters（按 PARAMETER_SPECS 与连接能力过滤）' }
    },
  }),
  Object.freeze({
    id: 'worldbook-import',
    catalogs: Object.freeze(['worldbook']),
    specifier: './worldbook-import.js',
    level: 'C1',
    levelSymbol: 'WORLDBOOK_IMPORT_CAPABILITY',
    symbols: ['importWorldbook', 'classifyWorldbook', 'ENTRY_FIELD_AREAS', 'exportNormalized'],
    header: 'src/compat/worldbook-import.js:425（WORLDBOOK_IMPORT_CAPABILITY = "C1"）',
    coverage: (ctx, impl) => {
      if (ctx.catalog !== 'worldbook') return null
      const areas = Array.isArray(impl?.ENTRY_FIELD_AREAS) ? impl.ENTRY_FIELD_AREAS : []
      if (!areas.includes(ctx.area)) return null
      return { matched: ctx.fields.length, total: ctx.fields.length, via: 'importWorldbook / normalizeEntry / exportNormalized（条目字段的规范化、保存与导出）' }
    },
  }),
  Object.freeze({
    id: 'worldbook-activate',
    catalogs: Object.freeze(['worldbook']),
    specifier: './worldbook-activate.js',
    level: 'C2',
    symbols: ['activate', 'ACTIVATION_MODE', 'NOVEL_SCAN_SOURCES', 'applyKnowledgeBoundary', 'computeBudget'],
    header: 'src/compat/worldbook-activate.js:21-22（模块自述 C2）',
    /** 本模块实现的 area 白名单。 */
    areas: Object.freeze(['全局设置', '匹配', '概率和组', '基础条目', '位置', '递归', '时间效果', '特殊能力']),
    /** 本模块在小说模式下**有意不同于酒馆**的 area 及理由（第 6.5 节）。 */
    novelModeAreas: Object.freeze({
      '匹配': 'NOVEL_SCAN_SOURCES 增加 chapterTask / pov / sceneCharacters / location / confirmedFacts / recentSegments / designFields 七类结构化扫描来源（第 7.3 节），酒馆只有聊天文本与角色卡字段；applyKnowledgeBoundary 另按 POV 执行禁知过滤。',
    }),
    coverage: (ctx, impl) => {
      if (ctx.catalog !== 'worldbook') return null
      const areas = Array.isArray(impl?.areas) ? impl.areas : Object.freeze(['全局设置', '匹配', '概率和组', '基础条目', '位置', '递归', '时间效果', '特殊能力'])
      if (!areas.includes(ctx.area)) return null
      return { matched: ctx.fields.length, total: ctx.fields.length, via: 'activate（关键词、递归、概率、分组、时效、预算）' }
    },
  }),
  Object.freeze({
    id: 'macros',
    catalogs: Object.freeze(['macros']),
    specifier: './macros.js',
    level: 'C2',
    symbols: ['expand', 'requiredMacros', 'isImplementedMacro', 'macroGroupOf', 'MISSING_BEHAVIOR', 'VariableScope', 'runPreProcessors', 'runPostProcessors', 'tokenize'],
    header: 'src/compat/macros.js:69（模块自述 C2）',
    /** 非 `macros.*` 路径按前缀归属到已实现的求值阶段。 */
    prefixCoverage: Object.freeze([
      Object.freeze({ prefix: 'order.', via: 'runPreProcessors / parse / runPostProcessors（求值顺序按 MacroEngine 的 pre → parse → CST → post 四阶段实现）' }),
      // 归因必须指对函数：`MISSING_BEHAVIOR` 只是**已实现宏**的固定空值表
      // （`macros.js:1479`，键由 DETERMINISTIC/STATEFUL 宏名构造），
      // 未知宏与脚本/扩展宏的「原文保留 + 诊断」由 `notImplemented` 承担
      // （`macros.js:2618-2637`）。原先写成 `expand + MISSING_BEHAVIOR` 是把两件事
      // 归到了一个只做前者一半的表上。行号由 `tools/check-compat-claims.mjs` 的
      // header 溯源校验钉住——写错行号曾是这条注释自己的毛病。
      Object.freeze({ prefix: 'behavior.', via: 'expand + notImplemented（未知宏与脚本/扩展宏原样保留并进 diagnostics；MISSING_BEHAVIOR 只覆盖已实现宏的空值行为）' }),
      Object.freeze({ prefix: 'escaping.', via: 'tokenize / parse（`\\{\\{` 不构成宏起始符）、readRandomList（`\\,` 是转义逗号）、parse 的输出修饰符切分（`\\|` 不启动修饰符）' }),
      Object.freeze({ prefix: 'featureSwitch.', via: 'expand（兼容层以新引擎语义为准，第 6.4 节）' }),
      Object.freeze({ prefix: 'variables.', via: 'VariableScope / VARIABLE_OPERATORS（变量简写与运算符全集）' }),
      Object.freeze({ prefix: 'extension_settings.variables.', via: 'VariableScope（全局层存储）' }),
      Object.freeze({ prefix: 'chat_metadata.variables', via: 'VariableScope（聊天层存储）' }),
    ]),
    coverage: (ctx, impl) => {
      if (ctx.catalog !== 'macros') return null
      const isImplemented = impl?.isImplementedMacro
      if (typeof isImplemented !== 'function') return null
      const prefixes = ctx.spec.prefixCoverage ?? []
      const matched = ctx.fields.filter((field) => {
        const path = String(field.path ?? '')
        if (path.startsWith('macros.')) return isImplemented(leafOf(path)) === true
        return prefixes.some((entry) => path.startsWith(entry.prefix))
      }).length
      return matched === 0
        ? null
        : { matched, total: ctx.fields.length, via: 'expand / requiredMacros（宏展开、必填宏检查与未实现宏诊断）' }
    },
  }),
])

/**
 * 「条目 → area」链接表。
 *
 * 登记表（`divergences.js`）的条目是散文，没有结构化的 area 字段，而它是设定侧
 * 的冻结文件，本模块不能改。所以链接规则写在这里，并且**只认登记表里真实存在的
 * 条目 id**：链接表里出现了登记表没有的 id，只报 `DIVERGENCE_LINK_UNKNOWN` 告警，
 * 不产生任何链接。除了这张表，还有一条通用兜底：把每条差异正文里出现的**字段名**
 * 反查到所属 area（见 {@link linkDivergences}），这样以后新增条目即使没人更新这张表，
 * 也能被自动链接。
 *
 * @type {Readonly<Record<string, ReadonlyArray<RegExp>>>}
 */
export const DIVERGENCE_AREA_MATCHERS = Object.freeze({
  'marker-absence-fallback': Object.freeze([/位置/, /顺序/]),
  'missing-system-prompt-key': Object.freeze([/提示词目录/]),
  'injection-depth-granularity': Object.freeze([/位置/]),
  'notchar-speaker-not-modelled': Object.freeze([/名字与参与者/, /名称行为/]),
  'no-independent-persona-name': Object.freeze([/名字与参与者/, /名称行为/]),
  // 该偏差讲的是「sysprompt 类预设没有 ``prompts`` 数组，其顶层 ``content`` 被补成
  // 第一条预设正文」—— 即**这条正文在提示词列表里没有位置骨架**，归属提示词目录。
  // 通用兜底（按字段名反查）链不上它：正文里没有长度 ≥8 或含大写且 ≥6 的字段名。
  'sysprompt-has-no-order-skeleton': Object.freeze([/提示词目录/]),
})

// --------------------------------------------------------------------------
// 主入口
// --------------------------------------------------------------------------

/**
 * 构建兼容报告：遍历四份字段目录的每个 area，逐项给出状态、等级、理由与出处。
 *
 * 契约：
 * - **完整性**：四份目录的每个 area 恰好产出一行；顺序是目录顺序 × area 首现顺序。
 * - **不猜**：`reason` 只引用已实现模块里真实存在、且运行期验证过导出的函数/常量。
 * - **降级而非虚报**：兄弟模块不可读、或字段目录不可读时，相关 area 降到
 *   `preserved-only` 并在 `warnings` 里给出稳定诊断码，绝不静默标 `supported`。
 * - **策略也如实登记**：{@link COMPAT_POLICIES} 会随报告一起返回（`report.policies`），
 *   避免"兼容酒馆"被读成"每个边界都字节级相同"。
 * - **无副作用**：只读文件与 import 模块，不写盘。
 * - 本函数是 `async`，因为要动态 import 兄弟模块与差异登记表。
 *
 * @param {object} [options] - 选项。
 * @param {boolean} [options.loadImplementations=true] - 是否动态 import 兄弟模块做运行期验证。
 * @param {Record<string, unknown>} [options.implementations] - 直接注入的模块导出表（测试用；给了就不 import）。
 * @param {{DIVERGENCES?: Record<string, readonly [string, string]>}} [options.divergences] - 直接注入的差异登记表（测试用；给了就不读文件）。
 * @param {boolean} [options.loadDivergences=true] - 是否尝试读取差异登记表。
 * @param {number} [options.threshold=FIELD_COVERAGE_THRESHOLD] - 完整覆盖的字段命中比例下限。
 * @returns {Promise<CapabilityReport>} 兼容报告。
 */
export async function buildCapabilityReport(options = {}) {
  const threshold = typeof options.threshold === 'number' ? options.threshold : FIELD_COVERAGE_THRESHOLD
  const warnings = []
  const catalogs = []
  const rows = []

  const implementations = await loadImplementations(options, warnings)
  const divergenceState = await loadDivergences(options, warnings)
  const linkage = linkDivergences(divergenceState.entries, warnings)
  const links = linkage.links
  // 把链接结果**写回报告**。`divergenceReport` 造的是条目副本，`linkDivergences` 就地改的是
  // 原条目 —— 不在这里回填，报告里的 `unlinked` 与 `entries[].areas` 就永远是空的
  // （见 `linkDivergences` 的 JSDoc）。
  divergenceState.report.unlinked = [...linkage.unlinked]
  for (const entry of divergenceState.report.entries) {
    entry.areas = [...(linkage.areasById.get(String(entry.id)) ?? [])]
  }

  for (const summary of catalogSummary()) {
    catalogs.push(summary)
    if (summary.error !== undefined) {
      warnings.push({ code: CAPABILITY_REPORT_CODES.CATALOG_UNAVAILABLE, catalog: summary.area, detail: summary.error })
      continue
    }
    let fields
    try {
      fields = fieldsOf(summary.area)
    } catch (error) {
      warnings.push({ code: CAPABILITY_REPORT_CODES.CATALOG_UNAVAILABLE, catalog: summary.area, detail: String(error?.message ?? error) })
      continue
    }
    for (const area of areasOf(summary.area)) {
      const areaFields = fields.filter((field) => field.area === area)
      const ctx = buildAreaContext({
        catalog: summary.area,
        area,
        fields: areaFields,
        implementations,
        links,
        threshold,
      })
      rows.push(classifyArea(ctx))
    }
  }

  const report = {
    execution: {
      protocol: options.protocol === 'text-completion' ? 'text-completion' : 'chat-completion',
      textCompletion: { implemented: true, enabled: options.protocol === 'text-completion', level: 'C1',
        endpoint: '/v1/completions', formats: ['OpenAI-compatible text', 'bounded Context Template', 'bounded Instruct Template'],
        templateFields: [...TEXT_TEMPLATE_FIELDS],
        unsupported: ['arbitrary template macros', 'names_behavior', 'first/last sequence overrides', 'provider-specific TextGen samplers'],
        evidence: 'tests/text-completion.test.mjs' },
    },
    rows,
    catalogs,
    divergences: divergenceState.report,
    // 边界策略（V3 数组 data、raw-only 世界书、预设 runnable 门槛、外部格式转换器）。
    // 与 `divergences` 分开：那是领域语义差异，这是"酒馆自己不校验的地方插件选哪边"。
    policies: COMPAT_POLICIES.map((policy) => ({ ...policy })),
    warnings,
    threshold,
  }
  report.summary = summarizeReport(report)
  return report
}

/**
 * 汇总报告，供界面顶栏显示。
 *
 * 接受完整报告对象或裸的行数组；两种入参都返回同样的形状。
 *
 * @param {{rows?: CapabilityRow[]}|CapabilityRow[]} report - 报告对象或行数组。
 * @returns {{total: number, byStatus: Record<string, number>, byLevel: Record<string, number>, blockedAreas: string[], novelSemanticsAreas: string[]}}
 *   `total` 是 area 总数；`byStatus` / `byLevel` 四个键恒定存在（无命中时为 0）；
 *   `blockedAreas` 与 `novelSemanticsAreas` 的元素形如 `catalog/area`
 *   （area 名在四份目录间会重复，例如 `提示词目录`，所以带上目录前缀）。
 */
export function summarizeReport(report) {
  const rows = rowsOf(report)
  const byStatus = {}
  for (const status of STATUS_ORDER) byStatus[status] = 0
  const byLevel = {}
  for (const level of COMPAT_LEVELS) byLevel[level] = 0
  const blockedAreas = []
  const novelSemanticsAreas = []
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(byStatus, row.status)) byStatus[row.status] += 1
    if (Object.prototype.hasOwnProperty.call(byLevel, row.level)) byLevel[row.level] += 1
    if (row.status === AREA_STATUS.BLOCKED) blockedAreas.push(`${row.catalog}/${row.area}`)
    if (row.status === AREA_STATUS.NOVEL_SEMANTICS) novelSemanticsAreas.push(`${row.catalog}/${row.area}`)
  }
  return { total: rows.length, byStatus, byLevel, blockedAreas, novelSemanticsAreas }
}

/**
 * 把报告渲染成一张人类可读的四栏表（area / status / level / reason）。
 *
 * 契约：
 * - 换行一律用 `\n`（不依赖平台）；
 * - 第 1 行是中文表头，之后**每个 area 恰好一行**，因此
 *   `renderReportText(report).split('\n').length === report.rows.length + 1`；
 * - 表格里不额外插分隔线，行数才好和 area 数对账；
 * - 过长的 `reason` 在表格里截断（默认 120 字），完整理由仍在 `report.rows[].reason`。
 *
 * @param {{rows?: CapabilityRow[]}|CapabilityRow[]} report - 报告对象或行数组。
 * @param {{maxReasonLength?: number, maxAreaLength?: number}} [options] - 渲染选项；
 *   `maxReasonLength` 传 `0` 或负数表示不截断。
 * @returns {string} 表格文本，以 `\n` 分隔。
 */
export function renderReportText(report, options = {}) {
  const rows = rowsOf(report)
  const maxReason = options.maxReasonLength === undefined ? 120 : options.maxReasonLength
  const maxArea = options.maxAreaLength === undefined ? 24 : options.maxAreaLength
  const header = ['area', 'status', 'level', 'reason'].map((cell) => pad(cell, cell === 'reason' ? 8 : 0))
  const body = rows.map((row) => {
    const status = STATUS_LABELS[row.status] ?? row.status
    const level = row.level ?? 'C0'
    const reason = truncate(String(row.reason ?? ''), maxReason)
    return [
      pad(`${row.area}（${row.catalog}）`, maxArea + 12),
      pad(`${status}`, 12),
      pad(level, 6),
      reason,
    ].join('  ')
  })
  return [header.join('  ').trimEnd(), ...body].join('\n')
}

/**
 * 自检：报告是否出现了第 6.1 节禁止的笼统结论。
 *
 * 触发 `ok: false` 的条件：
 * 1. 报告为空（没有 area 就没有判断，不能算通过）；
 * 2. **所有 area 都是 `supported`**——那正是「一个笼统绿色『兼容』标签」；
 * 3. **所有 area 都是同一个等级**——第 6.1 节明确「一个预设的不同功能可以处于
 *    不同等级」，全都同一级说明等级根本没在起作用；
 * 4. 任一行缺 `reason` 或 `evidence`——没有出处的判断不算判断。
 *
 * @param {{rows?: CapabilityRow[]}|CapabilityRow[]} report - 报告对象或行数组。
 * @returns {{ok: boolean, reason: string, codes: string[]}} 检查结果；
 *   `ok` 为 `true` 时 `reason` 是一句通过说明，`codes` 为空数组。
 */
export function assertNoBlanketClaim(report) {
  const rows = rowsOf(report)
  if (rows.length === 0) {
    return { ok: false, reason: '报告没有任何 area，无法证明兼容结论不是笼统的。', codes: ['EMPTY_REPORT'] }
  }
  const bare = rows.filter((row) => String(row.reason ?? '').trim() === '' || row.evidence === null || row.evidence === undefined)
  if (bare.length > 0) {
    const names = bare.slice(0, 5).map((row) => `${row.catalog}/${row.area}`).join('、')
    return {
      ok: false,
      reason: `${bare.length} 个 area 缺少 reason 或 evidence（例如 ${names}）：没有出处的判断不算判断。`,
      codes: ['MISSING_JUSTIFICATION'],
    }
  }
  const statuses = new Set(rows.map((row) => row.status))
  if (statuses.size === 1 && statuses.has(AREA_STATUS.SUPPORTED)) {
    return {
      ok: false,
      reason: `第 6.1 节禁止笼统的「兼容」结论：报告里全部 ${rows.length} 个 area 都被标为 supported，没有任何一项是「采用小说语义」「仅保留」或「阻塞」。`,
      codes: ['BLANKET_SUPPORTED'],
    }
  }
  const levels = new Set(rows.map((row) => row.level))
  if (levels.size === 1) {
    const only = [...levels][0]
    return {
      ok: false,
      reason: `第 6.1 节要求「一个预设的不同功能可以处于不同等级」：报告里全部 ${rows.length} 个 area 都是 ${only}，等级没有区分度。`,
      codes: ['SINGLE_LEVEL'],
    }
  }
  const counted = STATUS_ORDER
    .filter((status) => statuses.has(status))
    .map((status) => `${STATUS_LABELS[status]} ${rows.filter((row) => row.status === status).length}`)
    .join('、')
  return {
    ok: true,
    reason: `${rows.length} 个 area 分布在 ${levels.size} 个等级上（${counted}），每行都带 reason 与 evidence。`,
    codes: [],
  }
}

// --------------------------------------------------------------------------
// 上下文与规则
// --------------------------------------------------------------------------

/**
 * @typedef {object} AreaContext
 * @property {'prompts'|'sampling'|'worldbook'|'macros'} catalog - 目录 id。
 * @property {string} area - area 名。
 * @property {object[]} fields - 该 area 的字段目录条目。
 * @property {ImplementationSpec} spec - 该目录的模块登记表（按目录取；见 {@link specsOfCatalog}）。
 * @property {object[]} textCompletionFields - 判定为文本补全相关的字段。
 * @property {object[]} nonEditableFields - UI 为只读/不暴露的字段。
 * @property {object[]} unimplementedMacros - 未实现的宏字段（带宏分组）。
 * @property {{id: string, level: string, matched: number, total: number, via: string, declared?: string, complete: boolean}[]} hits - 覆盖命中。
 * @property {object[]} fullHits - 命中比例达到阈值的覆盖。
 * @property {object[]} partialHits - 命中但未达阈值的覆盖。
 * @property {object[]} divergences - 链接到本 area 的登记表条目。
 * @property {number} threshold - 完整覆盖阈值。
 */

/**
 * 汇总一个 area 的判定上下文。
 *
 * @param {object} input - 输入。
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} input.catalog - 目录 id。
 * @param {string} input.area - area 名。
 * @param {object[]} input.fields - 该 area 的字段。
 * @param {Map<string, {id: string, exports: Record<string, unknown>, level: string, ok: boolean}>} input.implementations - 已加载的模块。
 * @param {Map<string, object[]>} input.links - area 键 → 登记表条目。
 * @param {number} input.threshold - 完整覆盖阈值。
 * @returns {AreaContext} 上下文。
 */
function buildAreaContext({ catalog, area, fields, implementations, links, threshold }) {
  const textCompletionFields = fields.filter(isTextCompletionField)
  const nonEditableFields = fields.filter((field) => isNonEditable(field))
  const unimplementedMacros = []
  const hits = []

  for (const spec of IMPLEMENTATION_REGISTRY) {
    if (!specCoversCatalog(spec, catalog)) continue
    const impl = implementations.get(spec.id)
    if (impl === undefined || !impl.ok) continue
    const hit = spec.coverage({ catalog, area, fields, spec }, impl.exports)
    if (hit === null || hit === undefined || hit.matched <= 0) continue
    const level = impl.level ?? spec.level
    hits.push({
      id: spec.id,
      level,
      matched: hit.matched,
      total: hit.total,
      via: hit.via,
      declared: hit.declared,
      header: spec.header,
      complete: hit.total > 0 && (hit.matched === hit.total || hit.matched / hit.total >= threshold),
    })
  }

  if (catalog === 'macros') {
    const impl = implementations.get('macros')
    const isImplemented = impl?.ok ? impl.exports.isImplementedMacro : null
    const groupOf = impl?.ok ? impl.exports.macroGroupOf : null
    if (typeof isImplemented === 'function') {
      for (const field of fields) {
        const path = String(field.path ?? '')
        if (!path.startsWith('macros.')) continue
        const leaf = leafOf(path)
        if (isImplemented(leaf) === true) continue
        unimplementedMacros.push({
          path,
          name: leaf,
          group: typeof groupOf === 'function' ? (groupOf(leaf) ?? 'unknown') : 'unknown',
        })
      }
    }
  }

  hits.sort((left, right) => levelRank(right.level) - levelRank(left.level))

  return {
    catalog,
    area,
    fields,
    spec: specsOfCatalog(catalog),
    textCompletionFields,
    nonEditableFields,
    unimplementedMacros,
    hits,
    fullHits: hits.filter((hit) => hit.complete),
    partialHits: hits.filter((hit) => !hit.complete),
    divergences: links.get(`${catalog}/${area}`) ?? [],
    threshold,
  }
}

/**
 * 判定一个字段是否属于文本补全（第 6.2 节）。
 *
 * 三个判据任一命中即可，全部来自字段目录自身的 `backend` / `path` / `source`：
 * 后端条件写了 text completion、路径带 `instruct` / `story_string`、
 * 或来源文件是 instruct 相关的酒馆文件（例如 `instruct-macros.js`）。
 *
 * @param {object} field - 字段目录条目。
 * @returns {boolean} 是否属于文本补全。
 */
function isTextCompletionField(field) {
  const backend = String(field?.backend ?? '')
  const path = String(field?.path ?? '')
  const source = String(field?.source ?? '')
  return TEXT_COMPLETION_BACKEND_PATTERN.test(backend)
    || TEXT_COMPLETION_PATH_PATTERN.test(path)
    || TEXT_COMPLETION_SOURCE_PATTERN.test(source)
}

/**
 * 判定一个字段的 UI 是否不可编辑（只读、不暴露、或没有 UI）。
 * @param {object} field - 字段目录条目。
 * @returns {boolean} 是否不可编辑。
 */
function isNonEditable(field) {
  const ui = String(field?.ui ?? '').trim()
  if (ui === '') return true
  if (ui === '无' || ui.startsWith('无（')) return true
  if (ui.startsWith('只读')) return true
  if (ui.startsWith('不暴露')) return true
  return false
}

/**
 * 规则 1：文本补全相关（第 6.2 节）。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {(object|null)} 命中时返回判定，否则 `null`。
 */
function ruleTextCompletion(ctx) {
  const related = ctx.textCompletionFields
  if (related.length === 0) return null
  const sample = related.slice(0, 4).map((field) => field.path).join('、')
  const more = related.length > 4 ? ` 等 ${related.length} 项` : ''
  if (related.length === ctx.fields.length) {
    return {
      rule: 'text-completion-blocked',
      status: AREA_STATUS.BLOCKED,
      level: 'C0',
      reason: `第 6.2 节：本 area 的 ${ctx.fields.length} 项全部属于文本补全（${sample}${more}）。`
        + '该节规定「只有实现了 Context Template、Instruct 序列、停止词以及相应文本后端后，才允许标为可运行」；'
        + '本表按完整字段目录的最弱能力列为阻塞；显式 text-completion 连接另支持有限 Context/Instruct 序列与停止词，见 execution。未覆盖的字段保留，但不能把整块标为可运行。',
    }
  }
  const note = ctx.catalog === 'sampling'
    ? '字段目录 preset-sampling.json 的 gaps 也明确要求这类字段「只保留、chat completion 不发送」。'
    : ''
  return {
    rule: 'text-completion-preserved',
    status: AREA_STATUS.PRESERVED_ONLY,
    level: 'C0',
    reason: `第 6.2 节：本 area 的 ${ctx.fields.length} 项中 ${related.length} 项仅 text completion（${sample}${more}），其余属于聊天补全。`
      + `整块按最弱一环标注为「仅保留」；显式 text-completion 连接支持 execution 列出的有限模板，其余字段不能直接执行。${note}`,
  }
}

/**
 * 规则 2：采用小说语义（第 6.5 节）。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {(object|null)} 命中时返回判定，否则 `null`。
 */
function ruleNovelSemantics(ctx) {
  if (ctx.divergences.length === 0) return null
  const level = coverageLevel(ctx)
  const ids = ctx.divergences.map((entry) => entry.id)
  const first = ctx.divergences[0]
  const modules = ctx.fullHits.map((hit) => hit.id).join(' / ') || '无（只有识别层）'
  const tail = ctx.divergences.length > 1 ? `（另有 ${ctx.divergences.length - 1} 条：${ids.slice(1).join('、')}）` : ''
  return {
    rule: 'novel-semantics',
    status: AREA_STATUS.NOVEL_SEMANTICS,
    level,
    reason: `第 6.5 节要求小说模式（默认）与酒馆消息兼容模式并存，差异通过显式策略参数选择并在登记表里维护。`
      + `登记表条目「${first.id}」命中本 area：${first.what} 保留理由：${first.why}${tail}`
      + `覆盖模块：${modules}；实际达到 ${level}（${LEVEL_LABELS[level]}）。`,
  }
}

/**
 * 规则 3：组装层只覆盖了一部分字段。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {(object|null)} 命中时返回判定，否则 `null`。
 */
function ruleAssemblyPartial(ctx) {
  const assembly = ctx.partialHits.filter((hit) => hit.level === 'C2')
  if (assembly.length === 0) return null
  const top = assembly[0]
  const missed = ctx.fields.length - top.matched
  const note = ctx.catalog === 'sampling'
    ? '其余字段是提供方与连接设置（端点、代理、密钥、图片与工具开关等）：第 6.2 节把这类能力放在 C3 运行兼容，而本插件不发起任何网络请求，没有生成后端。'
    : '其余字段没有进入任何已实现的求值路径。'
  return {
    rule: 'assembly-partial',
    status: AREA_STATUS.PRESERVED_ONLY,
    level: 'C0',
    reason: `组装层 ${top.id} 只覆盖了 ${top.matched}/${top.total} 项（${top.via}），另有 ${missed} 项无法组装。${note}`
      + '因此整块标「仅保留」：字段能被识别、保存与导出，但不能声称组装结果与参考引擎对齐。',
  }
}

/**
 * 规则 4：没有任何已实现模块覆盖，或只有 C0 识别层覆盖。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {(object|null)} 命中时返回判定，否则 `null`。
 */
function ruleUncovered(ctx) {
  const aboveFormat = ctx.fullHits.filter((hit) => hit.level !== 'C0')
  if (aboveFormat.length > 0) return null
  if (ctx.unimplementedMacros.length > 0 && ctx.unimplementedMacros.length === ctx.fields.length) {
    const groups = [...new Set(ctx.unimplementedMacros.map((entry) => entry.group))].join(' / ')
    return {
      rule: 'uncovered-script-macros',
      status: AREA_STATUS.PRESERVED_ONLY,
      level: 'C0',
      reason: `本 area 的 ${ctx.fields.length} 项宏全部属于宏分组的 ${groups} 类（macros.macroGroupOf 判定），`
        + '第 6.4 节第 3 组规定「脚本、扩展或外部动作宏：保留原文和诊断，未实现时不执行」。'
        + 'macros.js 保留原文并给出诊断，因此标「仅保留」；出现必需但未实现的宏时，兼容运行应阻塞而不是把宏文本当提示词发出去。',
    }
  }
  if (ctx.hits.length > 0) {
    const ids = ctx.hits.map((hit) => `${hit.id}(${hit.matched}/${hit.total})`).join('、')
    return {
      rule: 'uncovered-format-only',
      status: AREA_STATUS.PRESERVED_ONLY,
      level: 'C0',
      reason: `本 area 只有 C0 识别层覆盖（${ids}）：文件能识别、原字段保留，但没有任何模块能编辑、组装或运行它。`
        + '按第 6.1 节，C1 要求「支持的设置可编辑、保存、重载与导出」，本 area 的字段不满足，故标「仅保留」。',
    }
  }
  return {
    rule: 'uncovered-none',
    status: AREA_STATUS.PRESERVED_ONLY,
    level: 'C0',
    reason: '没有任何已实现模块声明覆盖本 area（已检查 preset-formats / preset-revision / preset-compile / '
      + 'worldbook-import / worldbook-activate / macros 六个模块）。字段目录能识别并保留原字段，'
      + '因此按第 6.1 节的 C0 标「仅保留」，不能声称可编辑或可运行。',
  }
}

/**
 * 规则 5：由已实现模块完整覆盖。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {object} 判定。
 */
function ruleSupported(ctx) {
  const level = coverageLevel(ctx)
  const ids = ctx.fullHits.map((hit) => hit.id)
  const vias = ctx.fullHits.map((hit) => `${hit.id} → ${hit.via}`).join('；')
  const declared = ctx.fullHits.filter((hit) => hit.declared !== undefined)
  // 等级不是本模块编的：把每个命中模块的**自述出处**一并写进 reason，
  // 读者按行号即可回源复核（第 6.1 节禁止只有一个笼统标签）。
  const citations = [...new Set(ctx.fullHits
    .map((hit) => hit.header)
    .filter((header) => typeof header === 'string' && header !== ''))]
  const total = ctx.fullHits.length > 0 ? ctx.fullHits[0].total : ctx.fields.length
  const matched = ctx.fullHits.length > 0 ? Math.max(...ctx.fullHits.map((hit) => hit.matched)) : 0

  const parts = [
    `第 6.1 节的 ${level}（${LEVEL_LABELS[level]}）：本 area 的 ${matched}/${total} 项由已实现模块覆盖——${vias}。`,
  ]
  if (citations.length > 0) {
    parts.push(`等级出处：${citations.join('；')}。`)
  }
  if (declared.length > 0) {
    parts.push(`人工声明的覆盖理由：${declared.map((hit) => `${hit.id} 对「${ctx.area}」：${hit.declared}`).join('；')}`)
  }
  if (ctx.unimplementedMacros.length > 0) {
    const names = ctx.unimplementedMacros.slice(0, 4).map((entry) => entry.name).join('、')
    const more = ctx.unimplementedMacros.length > 4 ? ' 等' : ''
    parts.push(`未实现项 ${ctx.unimplementedMacros.length} 个（${names}${more}）：按第 6.4 节第 3 组保留原文与诊断，不执行。`)
  }
  if (level === 'C2') {
    parts.push('不声称 C3：第 6.1 节的 C3 要求参数透传、继续/重生成与状态效果按后端契约执行，本插件不发起网络请求，没有生成后端。')
  } else if (level === 'C1') {
    const assembly = ctx.hits.filter((hit) => hit.level === 'C2')
    const gap = assembly.length > 0
      ? `组装层 ${assembly[0].id} 只命中 ${assembly[0].matched}/${assembly[0].total} 项，未达 C2`
      : '没有任何 C2 模块声明覆盖本 area'
    parts.push(`未达 C2：${gap}，因此不声称作用域、宏、顺序、角色、位置与预算结果可对齐。`)
  } else if (level === 'C0') {
    parts.push('未达 C1：没有模块能编辑、保存、重载或导出本 area 的设置。')
  }
  return {
    rule: 'supported',
    status: AREA_STATUS.SUPPORTED,
    level,
    reason: parts.join(' '),
  }
}

/** 规则表，按顺序求值，首个命中者胜出。 */
const RULES = Object.freeze([ruleTextCompletion, ruleNovelSemantics, ruleAssemblyPartial, ruleUncovered, ruleSupported])

/** 规则 id，按求值顺序；`reason` 之外也可据此排查。 */
export const RULE_IDS = Object.freeze([
  'text-completion',
  'novel-semantics',
  'assembly-partial',
  'uncovered',
  'supported',
])

/**
 * 把一个 area 的上下文跑成一行报告。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {CapabilityRow} 报告行。
 */
function classifyArea(ctx) {
  let verdict = null
  for (const rule of RULES) {
    verdict = rule(ctx)
    if (verdict !== null) break
  }
  const first = ctx.fields[0] ?? {}
  const sources = []
  for (const field of ctx.fields) {
    const source = String(field?.source ?? '')
    if (source !== '' && !sources.includes(source)) sources.push(source)
  }
  return {
    area: ctx.area,
    catalog: ctx.catalog,
    fields: ctx.fields.length,
    status: verdict.status,
    level: verdict.level,
    reason: verdict.reason,
    rule: verdict.rule,
    evidence: {
      source: String(first.source ?? ''),
      line: Number(first.line ?? 0),
      path: String(first.path ?? ''),
      confidence: String(first.confidence ?? ''),
      sources,
    },
  }
}

// --------------------------------------------------------------------------
// 覆盖与等级
// --------------------------------------------------------------------------

/**
 * 该 area 实际达到的等级：完整覆盖的模块里最高的那个；一个都没有时退到 C0。
 * @param {AreaContext} ctx - area 上下文。
 * @returns {string} `C0` / `C1` / `C2` / `C3`。
 */
function coverageLevel(ctx) {
  let best = 'C0'
  for (const hit of ctx.fullHits) {
    if (levelRank(hit.level) > levelRank(best)) best = hit.level
  }
  return best
}

/**
 * 等级排序权重。
 * @param {string} level - 等级。
 * @returns {number} 权重，未知等级按 C0。
 */
function levelRank(level) {
  const index = COMPAT_LEVELS.indexOf(level)
  return index < 0 ? 0 : index
}

/**
 * 模块登记表是否负责该目录。
 * @param {ImplementationSpec} spec - 模块登记项。
 * @param {string} catalog - 目录 id。
 * @returns {boolean} 是否负责。
 */
function specCoversCatalog(spec, catalog) {
  return Array.isArray(spec.catalogs) && spec.catalogs.includes(catalog)
}

/**
 * 目录 → 模块登记项的查找表（供 `reason` 里的 `declaredAreas` 等使用）。
 * @param {string} catalog - 目录 id。
 * @returns {ImplementationSpec} 负责该目录的登记项；找不到时返回一个空壳。
 */
function specsOfCatalog(catalog) {
  return IMPLEMENTATION_REGISTRY.find((spec) => specCoversCatalog(spec, catalog)) ?? { declaredAreas: {}, prefixCoverage: [] }
}

/**
 * 在 `PARAMETER_SPECS` 里找一个字段对应的参数规格。
 *
 * 匹配顺序：键名完全相同 → `presetKey` 完全相同 → 字段名以 `presetKey` 开头
 * （`top_k_openai` ← `top_k`）→ 规格的 `note` 里逐字提到该字段名
 * （`temp_openai` 只出现在 temperature 的 note 里）。全部按去除非字母数字字符后
 * 的小写形式比较，所以 `openai_max_tokens` 与 `openai_max_tokens` 这种逐字符照抄的
 * 键名一定能命中。
 *
 * @param {string} leaf - 字段名（路径最后一段）。
 * @param {Record<string, {presetKey?: string, requestKey?: string, note?: string}>} specs - `PARAMETER_SPECS`。
 * @returns {(string|null)} 命中的规格键，未命中返回 `null`。
 */
function parameterSpecOf(leaf, specs) {
  if (leaf === '') return null
  const needle = normalizeName(leaf)
  if (needle.length < 2) return null
  for (const [key, spec] of Object.entries(specs ?? {})) {
    if (normalizeName(key) === needle) return key
    const presetKey = spec?.presetKey
    if (typeof presetKey === 'string' && presetKey !== '') {
      const normalizedPreset = normalizeName(presetKey)
      if (normalizedPreset === needle) return key
      if (normalizedPreset.length >= 4 && needle.startsWith(normalizedPreset)) return key
    }
    if (typeof spec?.note === 'string' && spec.note.includes(leaf)) return key
  }
  return null
}

/**
 * 把名字归一化成只含小写字母与数字的形式，用于跨命名风格比较
 * （`NO_MULTI_SWIPE_TYPES` ↔ `noMultiSwipeTypes`）。
 * @param {string} value - 原始名字。
 * @returns {string} 归一化结果。
 */
function normalizeName(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9]/g, '').toLowerCase()
}

/**
 * 取字段路径的最后一段作为字段名。
 * 会先剥掉路径里的括号注释（`entries[uid].key[] （内嵌正则字面量）` → `key`）。
 * @param {string} path - 字段路径。
 * @returns {string} 字段名。
 */
function leafOf(path) {
  const text = String(path ?? '').replace(/[（(][^()（）]*[）)]/g, ' ').trim()
  const parts = text.split(/[.[\]\s]+/).filter((part) => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : text
}

// --------------------------------------------------------------------------
// 模块加载
// --------------------------------------------------------------------------

/**
 * 动态加载并验证全部已实现模块。
 *
 * 每个模块都必须导出登记表里声明的全部符号，否则视为覆盖失效（记
 * `IMPLEMENTATION_SYMBOL_MISSING`）；模块无法 import 时记
 * `IMPLEMENTATION_UNAVAILABLE`。两种情况都让相关 area 自动降级，
 * 不会因为模块不可用而虚报支持。
 *
 * @param {object} options - 见 {@link buildCapabilityReport}。
 * @param {object[]} warnings - 告警收集数组（会被就地追加）。
 * @returns {Promise<Map<string, {id: string, exports: Record<string, unknown>, level: string, ok: boolean}>>} 模块 id → 加载结果。
 */
async function loadImplementations(options, warnings) {
  const loaded = new Map()
  const injected = options.implementations
  for (const spec of IMPLEMENTATION_REGISTRY) {
    if (injected !== undefined && injected !== null) {
      const exports = injected[spec.id]
      if (exports === undefined || exports === null) {
        loaded.set(spec.id, { id: spec.id, exports: {}, level: spec.level, ok: false })
        warnings.push({ code: CAPABILITY_REPORT_CODES.IMPLEMENTATION_UNAVAILABLE, module: spec.id, detail: '注入的 implementations 里没有这个模块' })
        continue
      }
      loaded.set(spec.id, { id: spec.id, exports, level: declaredLevelOf(spec, exports), ok: true })
      continue
    }
    if (options.loadImplementations === false) {
      loaded.set(spec.id, { id: spec.id, exports: {}, level: spec.level, ok: false })
      continue
    }
    try {
      const exports = await import(spec.specifier)
      const missing = spec.symbols.filter((symbol) => exports[symbol] === undefined)
      if (missing.length > 0) {
        warnings.push({
          code: CAPABILITY_REPORT_CODES.IMPLEMENTATION_SYMBOL_MISSING,
          module: spec.id,
          detail: `缺少导出：${missing.join('、')}`,
        })
        loaded.set(spec.id, { id: spec.id, exports, level: spec.level, ok: false })
        continue
      }
      loaded.set(spec.id, { id: spec.id, exports, level: declaredLevelOf(spec, exports), ok: true })
    } catch (error) {
      warnings.push({
        code: CAPABILITY_REPORT_CODES.IMPLEMENTATION_UNAVAILABLE,
        module: spec.id,
        detail: String(error?.message ?? error),
      })
      loaded.set(spec.id, { id: spec.id, exports: {}, level: spec.level, ok: false })
    }
  }
  return loaded
}

/**
 * 取模块实际声明的等级：优先读它导出的等级常量，否则用登记表里的自述值。
 * @param {ImplementationSpec} spec - 模块登记项。
 * @param {Record<string, unknown>} exports - 模块导出。
 * @returns {string} 等级。
 */
function declaredLevelOf(spec, exports) {
  if (spec.levelSymbol !== undefined) {
    const value = exports?.[spec.levelSymbol]
    if (typeof value === 'string' && COMPAT_LEVELS.includes(value)) return value
  }
  return spec.level
}

// --------------------------------------------------------------------------
// 差异登记表（第 6.5 节）
// --------------------------------------------------------------------------

/**
 * 读取设定侧的差异登记表。
 *
 * 契约：找不到登记表时**如实报告**，绝不编造条目。返回对象的 `report.entries`
 * 只包含登记表里真实存在的条目，顺序与登记表一致，一条都不丢。
 *
 * @param {object} options - 见 {@link buildCapabilityReport}。
 * @param {object[]} warnings - 告警收集数组（会被就地追加）。
 * @returns {Promise<{entries: {id: string, what: string, why: string}[], report: object}>} 条目与报告片段。
 */
async function loadDivergences(options, warnings) {
  const target = fileURLToPath(new URL(DIVERGENCE_REGISTRY_SPECIFIER, import.meta.url))
  if (options.divergences !== undefined && options.divergences !== null) {
    const entries = entriesOf(options.divergences.DIVERGENCES ?? options.divergences)
    return { entries, report: divergenceReport(target, entries, 'injected') }
  }
  if (options.loadDivergences === false) {
    return { entries: [], report: divergenceReport(target, [], 'disabled') }
  }
  if (!existsSync(target)) {
    warnings.push({ code: CAPABILITY_REPORT_CODES.DIVERGENCE_REGISTRY_MISSING, detail: target })
    return { entries: [], report: divergenceReport(target, [], 'missing') }
  }
  try {
    const module = await import(DIVERGENCE_REGISTRY_SPECIFIER)
    const entries = entriesOf(module.DIVERGENCES)
    if (entries.length === 0) {
      warnings.push({ code: CAPABILITY_REPORT_CODES.DIVERGENCE_REGISTRY_MISSING, detail: `${target} 里没有 DIVERGENCES 条目` })
      return { entries, report: divergenceReport(target, entries, 'empty') }
    }
    return { entries, report: divergenceReport(target, entries, 'loaded') }
  } catch (error) {
    warnings.push({ code: CAPABILITY_REPORT_CODES.DIVERGENCE_REGISTRY_MISSING, detail: String(error?.message ?? error) })
    return { entries: [], report: divergenceReport(target, [], 'error') }
  }
}

/**
 * 把登记表的 `DIVERGENCES` 字面量摊成条目数组。
 *
 * 源实现里每条是 `[一句话说明「与酒馆哪里不同」, 为什么保留]` 二元组；
 * 这里也接受 `{what, why}` 形状，方便调用方注入。
 *
 * @param {unknown} table - `DIVERGENCES` 表。
 * @returns {{id: string, what: string, why: string}[]} 条目。
 */
function entriesOf(table) {
  if (table === null || typeof table !== 'object') return []
  const entries = []
  for (const [id, value] of Object.entries(table)) {
    if (Array.isArray(value)) {
      entries.push({ id, what: String(value[0] ?? ''), why: String(value[1] ?? '') })
    } else if (value !== null && typeof value === 'object') {
      entries.push({ id, what: String(value.what ?? ''), why: String(value.why ?? '') })
    } else {
      entries.push({ id, what: String(value ?? ''), why: '' })
    }
  }
  return entries
}

/**
 * 组装报告里的 `divergences` 片段。
 * @param {string} target - 登记表绝对路径。
 * @param {{id: string, what: string, why: string}[]} entries - 条目。
 * @param {'loaded'|'injected'|'disabled'|'missing'|'empty'|'error'} state - 读取结果。
 * @returns {object} 报告片段。
 */
function divergenceReport(target, entries, state) {
  const found = state === 'loaded' || state === 'injected'
  return {
    found,
    state,
    source: target,
    reason: found
      ? `已并入设定侧登记表 ${target} 的全部 ${entries.length} 条差异，一条都没有丢弃。`
      : '未找到差异登记表：第 6.5 节要求的已登记差异无法并入本报告，此处如实说明，不编造条目。',
    entries: entries.map((entry) => ({ ...entry, areas: [] })),
    unlinked: [],
  }
}

/**
 * 把登记表条目链接到字段目录的 area。
 *
 * 两种链接方式并用，结果取并集：
 * 1. **链接表**（{@link DIVERGENCE_AREA_MATCHERS}）：把条目 id 映射到 area 名正则。
 *    只认登记表里真实存在的 id——表里有、登记表里没有的 id 记
 *    `DIVERGENCE_LINK_UNKNOWN` 告警，不产生链接。
 * 2. **通用兜底**：把每条差异正文里出现的字段名（长度 ≥ 8，或含大写字母且长度 ≥ 6）
 *    反查回它所属的 area。以后新增条目即使没人更新链接表，也能被自动链接。
 *
 * 链接不上的条目不会被丢掉，而是记进 `report.divergences.unlinked`。
 *
 * **返回三个值，因为调用方需要把它们写回报告。** `{@link divergenceReport}` 造的是
 * 条目**副本**（`{...entry, areas: []}`），而本函数就地改的是**原条目** —— 两者不是
 * 同一批对象。此前调用方只取了 `links`，于是报告里的 `unlinked` 与 `entries[].areas`
 * **永远是空的**，唯一活下来的信号是 `DIVERGENCE_UNLINKED` 告警；而
 * `tests/compat-capability-report.test.js` 里那条「`unlinked` 必须为空」的断言
 * 因此**永远不可能失败**。
 *
 * @param {{id: string, what: string, why: string}[]} entries - 登记表条目。
 * @param {object[]} warnings - 告警收集数组（会被就地追加）。
 * @returns {{links: Map<string, object[]>, unlinked: string[], areasById: Map<string, string[]>}}
 *   `catalog/area` → 条目数组、链接不上的条目 id、条目 id → 它链接到的 area 键。
 */
function linkDivergences(entries, warnings) {
  const links = new Map()
  /** @type {string[]} */
  const unlinked = []
  /** @type {Map<string, string[]>} */
  const areasById = new Map()
  if (entries.length === 0) return { links, unlinked, areasById }
  const knownIds = new Set(entries.map((entry) => entry.id))
  const index = areaNameIndex()

  for (const [id, patterns] of Object.entries(DIVERGENCE_AREA_MATCHERS)) {
    if (!knownIds.has(id)) {
      warnings.push({ code: CAPABILITY_REPORT_CODES.DIVERGENCE_LINK_UNKNOWN, detail: id })
    }
  }

  for (const entry of entries) {
    const text = `${entry.what}\n${entry.why}`
    const keys = new Set()
    for (const [id, patterns] of Object.entries(DIVERGENCE_AREA_MATCHERS)) {
      if (id !== entry.id) continue
      for (const [key, area] of index) {
        if (patterns.some((pattern) => pattern.test(area))) keys.add(key)
      }
    }
    for (const [key, area] of index) {
      for (const token of tokensOfArea(key)) {
        if (matchesToken(text, token)) {
          keys.add(key)
          break
        }
      }
      void area
    }
    entry.areas = [...keys]
    areasById.set(String(entry.id), [...keys])
    for (const key of keys) {
      if (!links.has(key)) links.set(key, [])
      links.get(key).push(entry)
    }
    if (keys.size === 0) {
      unlinked.push(String(entry.id))
      warnings.push({ code: CAPABILITY_REPORT_CODES.DIVERGENCE_UNLINKED, detail: entry.id })
    }
  }
  return { links, unlinked, areasById }
}

/**
 * `catalog/area` → area 名的索引。
 * @returns {Map<string, string>} 索引。
 */
function areaNameIndex() {
  const index = new Map()
  for (const [catalog] of Object.entries({ prompts: 1, sampling: 1, worldbook: 1, macros: 1 })) {
    for (const area of areasOf(catalog)) index.set(`${catalog}/${area}`, area)
  }
  return index
}

/** 每个 area 的字段名令牌缓存（避免每条差异都重新扫目录）。 */
const tokenCache = new Map()

/**
 * 一个 area 里所有可用作匹配令牌的字段名。
 * @param {string} key - `catalog/area`。
 * @returns {string[]} 令牌数组。
 */
function tokensOfArea(key) {
  if (tokenCache.has(key)) return tokenCache.get(key)
  const slash = key.indexOf('/')
  const catalog = key.slice(0, slash)
  const area = key.slice(slash + 1)
  const tokens = []
  try {
    for (const field of fieldsOf(catalog)) {
      if (field.area !== area) continue
      const leaf = leafOf(field.path)
      if (isUsableToken(leaf) && !tokens.includes(leaf)) tokens.push(leaf)
    }
  } catch {
    // 目录不可读时没有令牌；area 仍然会出现在报告里（由 catalogSummary 记录）。
  }
  tokenCache.set(key, tokens)
  return tokens
}

/**
 * 令牌是否足够特别，可以拿去做正文反查。
 * 太短的令牌（例如 `n`、`persona`）会带来大量误命中。
 * @param {string} token - 令牌。
 * @returns {boolean} 是否可用。
 */
function isUsableToken(token) {
  if (token.length >= 8) return true
  return token.length >= 6 && /[A-Z]/.test(token)
}

/**
 * 正文里是否出现了某个令牌（要求两侧不是标识符字符，避免子串误命中）。
 * @param {string} text - 差异正文。
 * @param {string} token - 令牌。
 * @returns {boolean} 是否出现。
 */
function matchesToken(text, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(text)
}

// --------------------------------------------------------------------------
// 渲染与形状工具
// --------------------------------------------------------------------------

/**
 * 从报告对象或裸数组里取出行数组。
 * @param {{rows?: CapabilityRow[]}|CapabilityRow[]} report - 报告对象或行数组。
 * @returns {CapabilityRow[]} 行数组。
 */
function rowsOf(report) {
  if (Array.isArray(report)) return report
  if (report !== null && typeof report === 'object' && Array.isArray(report.rows)) return report.rows
  return []
}

/**
 * 按显示宽度补空格（中文按两个宽度计）。
 * @param {string} value - 文本。
 * @param {number} width - 目标宽度。
 * @returns {string} 补齐后的文本。
 */
function pad(value, width) {
  const text = String(value ?? '')
  if (width <= 0) return text
  const display = displayWidth(text)
  return display >= width ? text : text + ' '.repeat(width - display)
}

/**
 * 估算文本的显示宽度：CJK 与全角字符按 2，其余按 1。
 * @param {string} text - 文本。
 * @returns {number} 显示宽度。
 */
function displayWidth(text) {
  let width = 0
  for (const char of String(text)) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(char) ? 2 : 1
  }
  return width
}

/**
 * 截断过长文本，超出时以省略号收尾。
 * @param {string} text - 文本。
 * @param {number} max - 最大长度；`<= 0` 表示不截断。
 * @returns {string} 截断后的文本。
 */
function truncate(text, max) {
  if (typeof max !== 'number' || max <= 0 || text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

// --------------------------------------------------------------------------
// 类型声明
// --------------------------------------------------------------------------

/**
 * @typedef {object} CapabilityRow
 * @property {string} area - area 名。
 * @property {'prompts'|'sampling'|'worldbook'|'macros'} catalog - 所属字段目录。
 * @property {number} fields - 该 area 的字段数。
 * @property {'supported'|'novel-semantics'|'preserved-only'|'blocked'} status - 兼容状态。
 * @property {'C0'|'C1'|'C2'|'C3'} level - 实际达到的等级。
 * @property {string} reason - 中文说明，点名已实现模块或缺失能力。
 * @property {string} rule - 命中的规则 id，见 {@link RULE_IDS}。
 * @property {{source: string, line: number, path: string, confidence: string, sources: string[]}} evidence
 *   - 字段目录里的出处：代表性字段的 `source` 与 `line`，外加本 area 用到的全部源文件。
 */

/**
 * @typedef {object} CapabilityReport
 * @property {CapabilityRow[]} rows - 每个 area 一行。
 * @property {object[]} catalogs - `catalogSummary()` 的逐目录统计。
 * @property {{found: boolean, state: string, source: string, reason: string, entries: object[], unlinked: string[]}} divergences
 *   - 第 6.5 节的差异登记表（未找到时 `found: false` 且 `reason` 明说未找到）。
 * @property {object[]} warnings - 稳定诊断码告警。
 * @property {number} threshold - 使用的完整覆盖阈值。
 * @property {{total: number, byStatus: Record<string, number>, byLevel: Record<string, number>, blockedAreas: string[], novelSemanticsAreas: string[]}} summary
 *   - {@link summarizeReport} 的结果，方便顶栏直接取用。
 */

// 目录读取失败时也要能产出报告：`loadCatalog` 抛错会被 catalogSummary 捕获，
// 这里只需要保证模块顶层不因为目录问题而抛。
void loadCatalog
