/**
 * 预设**编译**：把一份不可变修订编译成最终请求。
 *
 * 设计依据
 * --------
 * - 第 6.4 节（宏环境必须成为正式数据）：{@link buildMacroEnvironment} 产出结构化
 *   `MacroEnvironment`，**不假定 `char = POV = 主角 = 当前发言者`**——这四个概念各有
 *   独立字段；
 * - 第 6.5 节（两种明确的上下文模式）：{@link compileMessages} 的 `mode` 是**显式策略
 *   参数**，`novel`（默认）缺 marker 时按已公开的小说兜底规则投放并在 `divergences`
 *   里标注，`tavern` 按参考实现处理、**不偷偷追加额外上下文**；
 * - 第 6.6 节（参数优先级与实际发送）：{@link resolveParameters} 按
 *   连接能力 → 作品默认 → 任务类型 → 选定预设 → 本次覆盖 解析，逐参数记录
 *   `requestedValue` / `effectiveValue` / `source` / `reason`，后端不支持的**不发送**，
 *   必要参数不支持则**停止**；
 * - 第 10.2 节（预算只结算一次）：{@link computeBudget} 满足
 *   `输入消息实际预算 + 输出预留 + 明确记录的模板开销 ≤ 上下文上限`，世界书预算是
 *   总输入预算的**子额度**（`used` 已含在 `inputActual` 里，不再二次扣减）；
 * - 第 6.1 节：本模块达到 **C2（组装兼容）**——作用域、宏、顺序、角色、位置、预算
 *   结果可对齐；它不发起网络请求，因此不声称 C3。
 *
 * 与参考实现的对照
 * ----------------
 * 行号来自冻结版本 SillyTavern-release 1.18.0。本模块复刻的每一条规则都在常量或函数
 * 的 JSDoc 里给出 `文件:行号`，调用方可以回源复核，不需要相信这里的结论。
 *
 * **不猜**：字段目录（`assets/compat/preset-*.json`）里没有的键不凭印象添加；目录不可读时
 * 降级到「与源码同值的字面量」并报 `FIELD_CATALOG_UNAVAILABLE`，不静默假装全知道。
 *
 * 已知行为差异（逐条在 `divergences` 里回报）
 * ------------------------------------------
 * 1. `marker-absence-fallback`（novel 模式）：预设没声明某个标记时，项目内容走兜底投放；
 *    酒馆在 `openai.js:1480-1482` 只替换**集合里存在**的标记，标记缺失即不注入。
 * 2. `missing-system-prompt-key`（novel 模式）：条目缺 `system_prompt` 键时本地按
 *    「可投放」处理；酒馆因严格 `false === prompt.system_prompt`（`openai.js:1234`）会丢掉它。
 *    `tavern` 模式**严格照搬**酒馆这条判据。
 * 3. `injection-depth-granularity`（两种模式）：绝对注入的深度按**历史区消息条数**计数，
 *    酒馆按整个聊天数组的消息条数计数（`openai.js:811-860`）。深度方向、分组与排序
 *    （深度从尾部计数、order **升序**、role `assistant → user → system`）与酒馆**最终输出**一致。
 * 4. `stateful-macro-snapshot`（**本模块新增**，登记在报告的「新增差异」里）：
 *    `{{setvar}}` 一类写入宏**不执行写入**（返回空串，与酒馆返回值一致，但酒馆确实改了
 *    `chat_metadata.variables`）；`{{random}}` / `{{pick}}` 用任务级种子快照
 *    （{@link buildMacroEnvironment} 的 `randomSeed`）而不是真随机，因此预览可复现。
 *
 * 差异 1–3 的 id 与理由**直接取自** `story-bible/tavern-preset/divergences.js` 的登记表
 * （第 6.5 节要求保留该表，不能在迁移时删掉），本模块不复制一份、也不删条目。
 *
 * @module compat/preset-compile
 */

import { sha256Text } from '../lib/hashing.js'
import { DEFAULT_USER, GROUP_SEPARATOR } from '../story-bible/tavern-preset/env.js'
import { DIVERGENCES } from '../story-bible/tavern-preset/divergences.js'
import { constantsOf, loadCatalog } from './field-catalog.js'
import { describeFormat, SOURCE_FORMAT } from './preset-formats.js'
import { promptOrderSelection } from './prompt-order.js'
import { createLocalDependencies } from './local-macro-dependencies.js'

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/**
 * 上下文模式（第 6.5 节）。
 *
 * @type {Readonly<{NOVEL: 'novel', TAVERN: 'tavern'}>}
 */
export const COMPILE_MODE = Object.freeze({
  /** 小说模式（默认）：保留 canon、POV 禁知、章节任务；缺 marker 时按已公开的兜底规则投放。 */
  NOVEL: 'novel',
  /** 酒馆消息兼容模式：复现选定酒馆行为；缺 marker 时不追加额外上下文。 */
  TAVERN: 'tavern',
})

/** 缺省上下文模式。 */
export const DEFAULT_MODE = COMPILE_MODE.NOVEL

/**
 * 本模块抛出的稳定诊断码。
 *
 * 全部通过 `error.code` 暴露，`error.message` 形如 `` `${code}: 中文说明` ``。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const COMPILE_ERROR_CODES = Object.freeze({
  /** `mode` 不是 `novel` / `tavern`。 */
  MODE_UNKNOWN: 'MODE_UNKNOWN',
  /** 入参不是对象。 */
  INPUT_INVALID: 'INPUT_INVALID',
  /** `revision.normalized` 缺失或不是对象。 */
  REVISION_INVALID: 'REVISION_INVALID',
  /** bundle 的 `data` 缺失或不是对象。 */
  BUNDLE_DATA_MISSING: 'BUNDLE_DATA_MISSING',
  /** 必要参数不被后端支持（第 6.6 节：必要参数不支持则停止）。 */
  REQUIRED_PARAMETER_UNSUPPORTED: 'REQUIRED_PARAMETER_UNSUPPORTED',
  /** 必要参数在所有层里都没有取值。 */
  REQUIRED_PARAMETER_MISSING: 'REQUIRED_PARAMETER_MISSING',
  /** 缺少上下文上限，无法结算预算（第 10.2 节）。 */
  CONTEXT_LIMIT_REQUIRED: 'CONTEXT_LIMIT_REQUIRED',
})

/**
 * `report.warnings` 里会用到的稳定告警码。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const COMPILE_WARNING_CODES = Object.freeze({
  /** 字段目录不可读，常量已降级为与源码同值的字面量。 */
  FIELD_CATALOG_UNAVAILABLE: 'FIELD_CATALOG_UNAVAILABLE',
  /** 顺序块既没有显式 `characterId`，也没有目录里的 dummyId 块，已退到第一个块。 */
  ORDER_BLOCK_FIRST_FALLBACK: 'ORDER_BLOCK_FIRST_FALLBACK',
  /** `prompt_order` 不可用，已退到 `prompts` 数组顺序（全部视为启用）。 */
  ORDER_FROM_PROMPTS_FALLBACK: 'ORDER_FROM_PROMPTS_FALLBACK',
  /** 顺序块里的 identifier 在 `prompts` 里不存在（酒馆 sanitize 会剔除，`PromptManager.js:1026-1033`）。 */
  DANGLING_REFERENCE: 'DANGLING_REFERENCE',
  /** `role` 不在 `roleEnum` 取值清单里（原样透传，只做标注，`openai.js:3697`）。 */
  ROLE_NOT_IN_ENUM: 'ROLE_NOT_IN_ENUM',
  /** 作者 Persona 名缺省，已回落为 `主角`（与 `tavern-preset/env.js` 的 `DEFAULT_USER` 同值）。 */
  AUTHOR_NAME_DEFAULTED: 'AUTHOR_NAME_DEFAULTED',
  /** 未给 `time`，已取当前时间；预览不可复现。 */
  TIME_DEFAULTED_TO_NOW: 'TIME_DEFAULTED_TO_NOW',
  /** 未给 `randomSeed`，已取 0；随机宏的取值每次相同。 */
  RANDOM_SEED_DEFAULTED: 'RANDOM_SEED_DEFAULTED',
  /** 连接没有声明能力清单，按「全部支持」处理（第 6.6 节要求显式声明才能声称过滤有效）。 */
  CAPABILITIES_UNKNOWN: 'CAPABILITIES_UNKNOWN',
  /** 连接只给了 `unsupported` 名单，没有 `supported` 白名单。 */
  CAPABILITY_DENYLIST_ONLY: 'CAPABILITY_DENYLIST_ONLY',
  /** 声明可由 Chat Completion 消费的格式，却组装出 0 条消息（见 {@link compileMessages} 的 `EMPTY_COMPILE_RESULT`）。 */
  EMPTY_COMPILE_RESULT: 'EMPTY_COMPILE_RESULT',
  /** 预设取值被连接边界夹取。 */
  VALUE_CLAMPED_TO_CONNECTION_BOUNDS: 'VALUE_CLAMPED_TO_CONNECTION_BOUNDS',
  /** 预设取值超出预设 UI 声明的范围（仍按酒馆行为原样发送，只做标注）。 */
  VALUE_OUTSIDE_UI_RANGE: 'VALUE_OUTSIDE_UI_RANGE',
  /** 预设里的 JSON 取值需要强制类型转换。 */
  VALUE_COERCED: 'VALUE_COERCED',
})

/**
 * 参数取值的来源层（第 6.6 节的解析顺序，**由低到高**）。
 *
 * 连接能力**不在此表里**：第 6.6 节明确「连接能力是验证条件，不是任意覆盖作者参数的
 * 优先值」，所以它只提供支持性、别名与边界，不提供取值。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const PARAMETER_SOURCE = Object.freeze({
  /** 作品默认。 */
  PROJECT_DEFAULT: 'project_default',
  /** 任务类型配置。 */
  TASK_KIND: 'task_kind',
  /** 选定预设。 */
  PRESET: 'preset',
  /** 本次明确覆盖。 */
  OVERRIDE: 'override',
})

/** 参数来源层由低到高的解析顺序。 */
export const PARAMETER_PRECEDENCE = Object.freeze([
  PARAMETER_SOURCE.PROJECT_DEFAULT,
  PARAMETER_SOURCE.TASK_KIND,
  PARAMETER_SOURCE.PRESET,
  PARAMETER_SOURCE.OVERRIDE,
])

/**
 * 消息 AST 节点的 `provenance.kind`。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const MESSAGE_KIND = Object.freeze({
  /** 预设里的字面文本块（`marker !== true`）。 */
  PRESET: 'preset',
  /** 预设里的 marker 槽位，内容由运行时（本项目 = 宏环境）填充。 */
  MARKER: 'marker',
  /** 绝对注入（`injection_position: 1`），插进历史区。 */
  INJECTION: 'injection',
  /** 小说模式的兜底投放。 */
  FALLBACK: 'fallback',
})

/** 分区顺序（与 `story-bible/tavern-preset/plan.js` 的 `ZONES` 同值）。 */
export const ZONES = Object.freeze(['pre', 'material', 'history', 'instruction'])

/** 分区 → 序号，兜底投放的定位用。 */
const ZONE_RANK = new Map(ZONES.map((zone, index) => [zone, index]))

/**
 * 历史区标记：决定「历史区」边界，也决定绝对注入的深度锚点。
 *
 * 与 `story-bible/tavern-preset/preset.js` 的 `HISTORY_MARKERS` 同值。
 *
 * @type {Readonly<string[]>}
 */
export const HISTORY_MARKERS = Object.freeze(['dialogueExamples', 'chatHistory'])

/**
 * 世界书标记：预算里「世界书子额度」的判定依据。
 *
 * 来源：`openai.js:1367-1368` 把世界书条目分别注入这两个系统提示。
 *
 * @type {Readonly<string[]>}
 */
export const WORLD_INFO_MARKERS = Object.freeze(['worldInfoBefore', 'worldInfoAfter'])

/**
 * 字段目录**未登记**、但源码里存在的 marker 标识符。
 *
 * 目录 `preset-prompts.json` 的 `identifiers` 只列了 12 条内置提示词，其中 8 条
 * `marker: true`；下面这 5 条来自 `story-bible/tavern-preset/preset.js:83-87`
 * （其依据是 `openai.js:1203-1220` 的显式投放名单）。它们不在目录里，所以在这里
 * 单独列出并标注来源，**不混进目录数据**。
 *
 * @type {Readonly<string[]>}
 */
export const EXTRA_MARKER_IDENTIFIERS = Object.freeze([
  'summary', 'authorsNote', 'vectorsMemory', 'vectorsDataBank', 'smartContext',
])

/**
 * 字段目录不可读时的 marker 兜底清单（8 条，逐字取自 `preset-prompts.json` 的
 * `identifiers[].marker === true` 项）。
 *
 * @type {Readonly<string[]>}
 */
export const FALLBACK_MARKER_IDENTIFIERS = Object.freeze([
  'dialogueExamples', 'chatHistory', 'worldInfoAfter', 'worldInfoBefore',
  'charDescription', 'charPersonality', 'scenario', 'personaDescription',
])

/**
 * 酒馆**显式逐个投放**的标识符（`openai.js:populateChatCompletion`）。
 *
 * 逐字取自 `story-bible/tavern-preset/preset.js:96-107`，其依据是
 * `openai.js:1203-1209`（人物与世界信息）、`:1232/1251/1254`（固定 system 提示词与
 * 顺序尾部）、`:1215-1220/1277-1283`（控制侧与相对扩展）、
 * `populateChatHistory` / `populateDialogueExamples`（历史与示例）。
 *
 * 其余 `system_prompt: true` 的条目酒馆**根本不投放**——它只把 `system_prompt === false`
 * 的收进 `userRelativePrompts`（`openai.js:1233-1238`），再补上这批写死的名字。
 *
 * @type {Readonly<string[]>}
 */
export const EXPLICIT_PROMPT_IDENTIFIERS = Object.freeze([
  'worldInfoBefore', 'main', 'worldInfoAfter', 'charDescription',
  'charPersonality', 'scenario', 'personaDescription',
  'nsfw', 'jailbreak', 'enhanceDefinitions', 'bias',
  'impersonate', 'quietPrompt', 'groupNudge',
  'summary', 'authorsNote', 'vectorsMemory', 'vectorsDataBank', 'smartContext',
  'chatHistory', 'dialogueExamples',
])

/**
 * `squash_system_messages` 的排除名单（`openai.js:3828`；同值见
 * `story-bible/tavern-preset/preset.js:110`）。
 *
 * @type {Readonly<string[]>}
 */
export const SQUASH_EXCLUDE_IDENTIFIERS = Object.freeze(['newMainChat', 'newChat', 'groupNudge'])

/**
 * 不发送多 swipe 参数 `n` 的生成类型（`openai.js:2726-2727`；同值见
 * `preset-sampling.json` 的「常量 noMultiSwipeTypes」条目）。
 *
 * @type {Readonly<string[]>}
 */
export const NO_MULTI_SWIPE_TYPES = Object.freeze(['quiet', 'impersonate', 'continue'])

/**
 * **不执行写入**的有状态宏名。
 *
 * 这 8 个名字逐字取自字段目录 `assets/compat/macro-environment.json` 的 `变量读写` 区
 * （源码为 `public/scripts/macros/definitions/variable-macros.js`）。这些宏在酒馆里会改写
 * `chat_metadata.variables`；本项目按第 6.4 节「预览不能改变正式变量」处理：**返回值与
 * 酒馆一致**（恒空串），但**不做写入**，并在 `report.unexecutedStatefulMacros` 里逐条登记。
 *
 * **目录里没有的变量宏名一律不加**：未登记的名字会走 {@link expandMacros} 的 `unresolved`
 * 分支（保留原文 + 诊断），而不是被静默当成空串——「不猜」的代价是可见的。
 *
 * @type {Readonly<string[]>}
 */
export const STATEFUL_WRITE_MACROS = Object.freeze([
  'setvar', 'addvar', 'setglobalvar', 'addglobalvar', 'incvar', 'decvar',
  'flushvar', 'flushglobalvar',
])

/**
 * 旧式名字宏的改写表（`MacroEngine.js:287-291` 的预处理器）。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const LEGACY_NAME_MACROS = Object.freeze({
  USER: 'user',
  BOT: 'char',
  CHAR: 'char',
  GROUP: 'group',
  CHARIFNOTGROUP: 'charIfNotGroup',
})

/**
 * 请求参数规格表。
 *
 * 每一项：
 * - `requestKey`：**请求体**里的键名；
 * - `presetKey`：预设文件里的键名（`settingsToUpdate` 的**键**，`openai.js:298-401`）。
 *   两者不同时（例如 `max_tokens` ← `openai_max_tokens`）必须逐字照抄；
 * - `type`：期望类型；
 * - `required`：**必要参数**，不支持时按第 6.6 节停止；
 * - `enumValues`：枚举取值；
 * - `uiRange`：预设 UI 声明的范围（`preset-sampling.json` 的 `ui` 字段），只做标注；
 * - `source`：`文件:行号`；
 * - `note`：中文说明。
 *
 * @type {Readonly<Record<string, Readonly<object>>>}
 */
export const PARAMETER_SPECS = Object.freeze({
  temperature: Object.freeze({
    requestKey: 'temperature', presetKey: 'temperature', type: 'number',
    uiRange: [0, 2], source: 'public/scripts/openai.js:2746',
    note: '预设键与请求键同名；设置对象里的键是 temp_openai（openai.js:300）。',
  }),
  frequency_penalty: Object.freeze({
    requestKey: 'frequency_penalty', presetKey: 'frequency_penalty', type: 'number',
    uiRange: [-2, 2], source: 'public/scripts/openai.js:2747',
    note: '设置对象里的键是 freq_pen_openai（openai.js:301）。',
  }),
  presence_penalty: Object.freeze({
    requestKey: 'presence_penalty', presetKey: 'presence_penalty', type: 'number',
    uiRange: [-2, 2], source: 'public/scripts/openai.js:2748',
    note: '设置对象里的键是 pres_pen_openai（openai.js:302）。',
  }),
  top_p: Object.freeze({
    requestKey: 'top_p', presetKey: 'top_p', type: 'number',
    uiRange: [0, 1], source: 'public/scripts/openai.js:2749',
    note: '设置对象里的键是 top_p_openai（openai.js:303）。',
  }),
  max_tokens: Object.freeze({
    requestKey: 'max_tokens', presetKey: 'openai_max_tokens', type: 'number',
    required: true, uiRange: [1, 128000], source: 'public/scripts/openai.js:2750',
    note: '**必要参数**：第 10.2 节的「输出预留」必须能被表达。o1/o3/o4 与 gpt-5 系会改名为 '
      + 'max_completion_tokens 并删除 max_tokens（openai.js:2983、3006）——这种「改名而非不支持」'
      + '用连接的 aliases 表达，不算缺失。',
  }),
  stream: Object.freeze({
    requestKey: 'stream', presetKey: 'stream_openai', type: 'boolean',
    source: 'public/scripts/openai.js:2751',
    note: 'quiet 类型强制非流式（openai.js:2724）。',
  }),
  n: Object.freeze({
    requestKey: 'n', presetKey: 'n', type: 'number',
    source: 'public/scripts/openai.js:2755',
    note: '多 swipe；n ≤ 1 或生成类型属于 noMultiSwipeTypes 时不发送（openai.js:2726-2727）。',
  }),
  seed: Object.freeze({
    requestKey: 'seed', presetKey: 'seed', type: 'number',
    uiRange: [-1, 2147483647], source: 'public/scripts/openai.js:2977',
    note: '仅 seed ≥ 0 时写入（openai.js:2977）。',
  }),
  top_k: Object.freeze({
    requestKey: 'top_k', presetKey: 'top_k', type: 'number',
    uiRange: [0, 500], source: 'public/scripts/openai.js:2812',
    note: '按后端条件写入（Claude / OpenRouter / Gemini / Cohere / …）；OpenAI 官方源本身不发送。',
  }),
  min_p: Object.freeze({
    requestKey: 'min_p', presetKey: 'min_p', type: 'number',
    uiRange: [0, 1], source: 'public/scripts/openai.js:2825',
    note: '仅 OpenRouter / Chutes / NanoGPT 发送。',
  }),
  top_a: Object.freeze({
    requestKey: 'top_a', presetKey: 'top_a', type: 'number',
    uiRange: [0, 1], source: 'public/scripts/openai.js:2827',
    note: '仅 OpenRouter / NanoGPT 发送。',
  }),
  repetition_penalty: Object.freeze({
    requestKey: 'repetition_penalty', presetKey: 'repetition_penalty', type: 'number',
    uiRange: [1, 2], source: 'public/scripts/openai.js:2826',
    note: '仅 OpenRouter / Chutes / Workers AI / NanoGPT 发送；OpenAI 官方源不发送。',
  }),
  reasoning_effort: Object.freeze({
    requestKey: 'reasoning_effort', presetKey: 'reasoning_effort', type: 'string',
    enumValues: ['auto', 'low', 'medium', 'high', 'min', 'max'],
    source: 'public/scripts/openai.js:2760',
    note: '经 getReasoningEffort 归一（openai.js:2544-2610）。',
  }),
  verbosity: Object.freeze({
    requestKey: 'verbosity', presetKey: 'verbosity', type: 'string',
    enumValues: ['auto', 'low', 'medium', 'high'],
    source: 'public/scripts/openai.js:2766',
    note: '经 getVerbosity 归一（openai.js:2621-2634）。',
  }),
  include_reasoning: Object.freeze({
    requestKey: 'include_reasoning', presetKey: 'show_thoughts', type: 'boolean',
    source: 'public/scripts/openai.js:2759',
    note: '预设键是 show_thoughts，请求键是 include_reasoning。',
  }),
  custom_prompt_post_processing: Object.freeze({
    requestKey: 'custom_prompt_post_processing', presetKey: 'custom_prompt_post_processing',
    type: 'string',
    enumValues: ['', 'claude', 'merge', 'merge_tools', 'semi', 'semi_tools', 'strict', 'strict_tools', 'single'],
    source: 'public/scripts/openai.js:2765',
    note: '枚举见 openai.js:218-229；claude 已废弃并迁移为 merge。',
  }),
  enable_web_search: Object.freeze({
    requestKey: 'enable_web_search', presetKey: 'enable_web_search', type: 'boolean',
    source: 'public/scripts/openai.js:2761',
    note: '工具类能力；小说默认纯文本任务，缺省关闭。',
  }),
  request_images: Object.freeze({
    requestKey: 'request_images', presetKey: 'request_images', type: 'boolean',
    source: 'public/scripts/openai.js:2762',
    note: '媒体类能力；内容保存与运行能力分开（第 6.3 节）。',
  }),
  request_image_resolution: Object.freeze({
    requestKey: 'request_image_resolution', presetKey: 'request_image_resolution', type: 'string',
    source: 'public/scripts/openai.js:2763',
    note: '发送前经 String(...) 归一。',
  }),
  request_image_aspect_ratio: Object.freeze({
    requestKey: 'request_image_aspect_ratio', presetKey: 'request_image_aspect_ratio', type: 'string',
    source: 'public/scripts/openai.js:2764',
    note: '发送前经 String(...) 归一。',
  }),
  assistant_prefill: Object.freeze({
    requestKey: 'assistant_prefill', presetKey: 'assistant_prefill', type: 'string',
    source: 'public/scripts/openai.js:2816',
    note: '仅 Claude 分支且 type !== "quiet" 时写入。',
  }),
  use_sysprompt: Object.freeze({
    requestKey: 'use_sysprompt', presetKey: 'use_sysprompt', type: 'boolean',
    source: 'public/scripts/openai.js:2813',
    note: '仅 Claude 与 Gemini/Vertex 写入请求体。',
  }),
})

/** 估算型 tokenizer 的稳定 id。 */
export const TOKEN_ESTIMATOR_ID = 'cjk-weighted-chars-per-4-v3'

/**
 * 估算型 tokenizer 的说明。
 *
 * 第 10.2 节要求「tokenizer 的准确度必须记录；估算值不能显示为服务端精确计数」，
 * 所以这个字符串会原样进入 `budget.tokenizer.method`。
 *
 * @type {string}
 */
export const TOKEN_ESTIMATOR_METHOD = '估算：中日韩文字按每字 0.8 token，其余 Unicode 码点按每 4 字符 1 token 向上取整（不是服务端精确计数）'

const CJK_CHARACTER_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

/**
 * 每条消息在请求体里的固定开销（token，估算）。
 *
 * OpenAI 兼容的 chat 消息各带 `role` / 分隔符等固定 token。这是**估算值**，会原样进入
 * `budget.messageOverheadPerMessage`，不冒充精确计数。
 *
 * @type {number}
 */
export const MESSAGE_TOKEN_OVERHEAD = 4

// --------------------------------------------------------------------------
// 内部小工具
// --------------------------------------------------------------------------

/**
 * 构造一个带稳定码的错误。
 *
 * @param {string} code - 见 {@link COMPILE_ERROR_CODES}。
 * @param {string} reason - 中文说明。
 * @returns {Error} 带 `code` 的错误对象。
 */
function compileError(code, reason) {
  const error = new Error(`${code}: ${reason}`)
  error.code = code
  return error
}

/**
 * 是否为普通对象（排除 `null` 与数组）。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象返回 `true`。
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值判定（`bool(x)`），与 `tavern-preset/preset.js` 的实现同语义。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === true) return true
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * 有限数值；布尔、空串、非数值字符串与 NaN / ±Infinity 一律返回 `null`。
 *
 * @param {unknown} value - 原始取值。
 * @returns {number|null} 有限数值。
 */
function finiteNumber(value) {
  if (typeof value === 'boolean') return null
  let result
  if (typeof value === 'number') result = value
  else if (typeof value === 'string' && value.trim()) result = Number(value.trim())
  else return null
  return Number.isFinite(result) ? result : null
}

/**
 * 取整数值；不合法时返回 `null`。
 *
 * @param {unknown} value - 原始取值。
 * @returns {number|null} 整数。
 */
function intOrNull(value) {
  const number = finiteNumber(value)
  return number === null ? null : Math.trunc(number)
}

/**
 * 把任意取值归一成「非空文本列表」。
 *
 * @param {unknown} value - 字符串 / 数组 / 其它。
 * @returns {string[]} 文本列表。
 */
function textList(value) {
  if (value === null || value === undefined) return []
  if (typeof value === 'string') return value.trim() ? [value] : []
  if (Array.isArray(value)) {
    return value
      .map((item) => (typeof item === 'string' ? item : String(item ?? '')))
      .filter((item) => item.trim())
  }
  const single = String(value)
  return single.trim() ? [single] : []
}

/**
 * 把「字符串 / 消息对象 / 数组」归一成消息列表。
 *
 * 接受三种形态：`string`、`{role?, name?, content}`、以及它们的数组。
 *
 * @param {unknown} value - 原始取值。
 * @param {string} defaultRole - 缺省角色。
 * @returns {Array<{role: string, content: string, name?: string}>} 消息列表。
 */
function messageList(value, defaultRole) {
  if (value === null || value === undefined) return []
  const items = Array.isArray(value) ? value : [value]
  /** @type {Array<{role: string, content: string, name?: string}>} */
  const out = []
  for (const item of items) {
    if (typeof item === 'string') {
      if (item.trim()) out.push({ role: defaultRole, content: item })
      continue
    }
    if (!isPlainObject(item)) continue
    const content = typeof item.content === 'string' ? item.content : ''
    if (!content.trim()) continue
    /** @type {{role: string, content: string, name?: string}} */
    const message = {
      role: typeof item.role === 'string' && item.role ? item.role : defaultRole,
      content,
    }
    if (typeof item.name === 'string' && item.name) message.name = item.name
    out.push(message)
  }
  return out
}

/**
 * 把 identifier 归一成可放进 provenance id 的片段。
 *
 * @param {unknown} identifier - 原始标识符。
 * @returns {string} 只含 `[A-Za-z0-9_-]` 的片段；全被过滤掉时返回 `msg`。
 */
function identifierSlug(identifier) {
  const slug = String(identifier ?? '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
  return slug === '' ? 'msg' : slug
}

/**
 * 确定性 PRNG（mulberry32）。
 *
 * 第 6.4 节要求随机宏「使用任务级快照与受控状态」：同一个 `randomSeed` 与同一处宏调用
 * 永远得到同一个值，因此**预览不改变正式变量，也不因重跑而漂移**。
 *
 * @param {number} seed - 32 位无符号种子。
 * @returns {() => number} 返回 `[0, 1)` 的函数。
 */
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 由字符串派生 32 位种子（确定性）。
 *
 * @param {string} text - 任意文本。
 * @returns {number} 32 位无符号整数。
 */
function seedFromText(text) {
  return Number.parseInt(sha256Text(text).slice(0, 8), 16) >>> 0
}

/**
 * 递归构造键序确定的普通对象，供 {@link envelopeHashOf} 做稳定序列化。
 *
 * 数组保序（顺序有意义），对象按键名排序（键序无语义）。`undefined` / 函数统一写成
 * `null`，避免 `JSON.stringify` 静默丢键造成「不同输入同哈希」。
 *
 * @param {unknown} value - 任意值。
 * @returns {unknown} 键序确定的值。
 */
function stableValue(value) {
  if (value === undefined || typeof value === 'function') return null
  if (Array.isArray(value)) return value.map((item) => stableValue(item))
  if (isPlainObject(value)) {
    /** @type {Record<string, unknown>} */
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key])
    return out
  }
  return value
}

// --------------------------------------------------------------------------
// 字段目录常量（不另写一份）
// --------------------------------------------------------------------------

/**
 * 读 `preset-prompts.json` 的 `constants` 表；目录不可读时返回 `{}`。
 *
 * @returns {Record<string, unknown>} 常量表。
 */
function promptConstants() {
  try {
    return constantsOf('prompts')
  } catch {
    return {}
  }
}

/**
 * 注入位置枚举（`PromptManager.js:37` 的 `INJECTION_POSITION`）。
 *
 * 从字段目录的 `constants` 读；目录不可读时降级为与源码同值的 `{RELATIVE: 0, ABSOLUTE: 1}`。
 *
 * @returns {{RELATIVE: number, ABSOLUTE: number, degraded: boolean}} 枚举与是否降级。
 */
export function injectionPosition() {
  const value = promptConstants().INJECTION_POSITION
  if (isPlainObject(value) && typeof value.RELATIVE === 'number' && typeof value.ABSOLUTE === 'number') {
    return { RELATIVE: value.RELATIVE, ABSOLUTE: value.ABSOLUTE, degraded: false }
  }
  return { RELATIVE: 0, ABSOLUTE: 1, degraded: true }
}

/**
 * 绝对注入的缺省深度（`PromptManager.js:31` 的 `DEFAULT_DEPTH`，值为 4）。
 *
 * @returns {{value: number, degraded: boolean}} 取值与是否降级。
 */
export function defaultInjectionDepth() {
  const value = promptConstants().DEFAULT_DEPTH
  if (isPlainObject(value) && typeof value.value === 'number') return { value: value.value, degraded: false }
  return { value: 4, degraded: true }
}

/**
 * 绝对注入的缺省排序号（`PromptManager.js:32` 的 `DEFAULT_ORDER`，值为 100）。
 *
 * @returns {{value: number, degraded: boolean}} 取值与是否降级。
 */
export function defaultInjectionOrder() {
  const value = promptConstants().DEFAULT_ORDER
  if (isPlainObject(value) && typeof value.value === 'number') return { value: value.value, degraded: false }
  return { value: 100, degraded: true }
}

/**
 * `prompt_order` 在 global 策略下使用的 dummyId（`PromptManager.js:336` 的
 * `promptOrder.dummyId`，值为 **100000**）。
 *
 * 对话补全来源使用 openai.js:687-690 覆盖后的 **100001**；未指定来源时仍返回
 * PromptManager 基类的 **100000**。不能把基类默认值当成对话补全的实际配置。
 *
 * @returns {{value: number, degraded: boolean}} 取值与是否降级。
 */
export function promptOrderDummyId(sourceFormat) {
  const chatCompletion = [SOURCE_FORMAT.OPENAI_API_PRESET, SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE, SOURCE_FORMAT.PROMPT_MANAGER_FLAT].includes(sourceFormat)
  const value = promptConstants()[chatCompletion ? 'chatCompletion.promptOrder.dummyId' : 'promptOrder.dummyId']
  if (isPlainObject(value) && typeof value.value === 'number') return { value: value.value, degraded: false }
  return { value: chatCompletion ? 100001 : 100000, degraded: true }
}

/**
 * 可被角色卡覆盖的提示词标识符（`PromptManager.js:320-323` 的 `overridablePrompts`）。
 *
 * @returns {string[]} 例如 `['main', 'jailbreak']`。
 */
export function overridablePrompts() {
  const value = promptConstants().overridablePrompts
  if (isPlainObject(value) && Array.isArray(value.value)) return [...value.value]
  return ['main', 'jailbreak']
}

/**
 * `role` 的合法取值（`public/index.html:7298-7300` 的 `roleEnum`）。
 *
 * @returns {string[]} 例如 `['system', 'user', 'assistant']`。
 */
export function roleEnum() {
  const value = promptConstants().roleEnum
  if (isPlainObject(value) && Array.isArray(value.values)) return [...value.values]
  return ['system', 'user', 'assistant']
}

/**
 * `injection_trigger` 的合法取值（`public/index.html:7309-7314` 的 `injectionTriggerEnum`）。
 *
 * @returns {string[]} 例如 `['normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet']`。
 */
export function injectionTriggerEnum() {
  const value = promptConstants().injectionTriggerEnum
  if (isPlainObject(value) && Array.isArray(value.values)) return [...value.values]
  return ['normal', 'continue', 'impersonate', 'swipe', 'regenerate', 'quiet']
}

/**
 * marker 标识符集合。
 *
 * 主来源是字段目录 `preset-prompts.json` 的 `identifiers[].marker === true`（8 条），
 * 再并上 {@link EXTRA_MARKER_IDENTIFIERS}（源码里有、目录里没有的 5 条）。
 *
 * @returns {{identifiers: string[], degraded: boolean}} 集合与是否降级。
 */
export function markerIdentifiers() {
  /** @type {string[]} */
  let fromCatalog = []
  let degraded = false
  try {
    const catalog = loadCatalog('prompts')
    const entries = Array.isArray(catalog.identifiers) ? catalog.identifiers : []
    fromCatalog = entries
      .filter((entry) => isPlainObject(entry) && entry.marker === true)
      .map((entry) => String(entry.identifier))
  } catch {
    degraded = true
  }
  if (fromCatalog.length === 0) {
    fromCatalog = [...FALLBACK_MARKER_IDENTIFIERS]
    degraded = true
  }
  return { identifiers: [...new Set([...fromCatalog, ...EXTRA_MARKER_IDENTIFIERS])], degraded }
}

// --------------------------------------------------------------------------
// 1. 宏环境（第 6.4 节）
// --------------------------------------------------------------------------

/**
 * 结构化宏环境。
 *
 * **不假定 `char = POV = 主角 = 当前发言者`**：`focusCharacter`（`char`）、`pov`、
 * `speaker`、`author` 四个字段互相独立，多视角章节必须显式指定 POV 与发言者。
 *
 * @typedef {object} MacroEnvironment
 * @property {number} version - 结构版本，当前为 1。
 * @property {{name: string, description: string}} author - 作者 Persona（`user` 宏）。
 * @property {{name: string, description: string}} persona - Persona 描述（`persona` 宏；与 `user` 不同：一个是描述，一个是名字）。
 * @property {{name: string, description: string, personality: string}} focusCharacter - 本次指定的焦点角色（`char` 宏）。
 * @property {{name: string, characterId: string|null}} pov - 视角角色（**独立字段**，不由 `char` 推导）。
 * @property {{name: string, role: string}} speaker - 当前发言者（**独立字段**，不由 `char` 推导）。
 * @property {string[]} groupMembers - 群组成员名（不含作者 Persona）。
 * @property {boolean} isGroup - 是否按群聊建模。
 * @property {string} scene - 场景（`scenario` 宏与 `scenario` 标记）。
 * @property {Array<{role: string, name?: string, content: string}>} examples - 示例对话（`dialogueExamples` 标记）。
 * @property {Array<{role: string, name?: string, content: string}>} recentMessages - 最近消息（`chatHistory` 标记）。
 * @property {Record<string, string>} localVariables - 局部变量（`{{getvar::}}`）。
 * @property {Record<string, string>} projectVariables - 项目变量（`{{getglobalvar::}}`）。
 * @property {{iso: string, text: string, date: string}} time - 时间快照（进入任务记录）。
 * @property {number} randomSeed - 随机种子（进入任务记录）。
 * @property {Record<string, string>} outlets - outlet 映射（`{{outlet::key}}`）。
 * @property {Array<{role: string, name?: string, content: string}>} worldbookBefore - 世界书前置内容。
 * @property {Array<{role: string, name?: string, content: string}>} worldbookAfter - 世界书后置内容。
 * @property {string} lastUserMessage - 本轮任务文本（`lastusermessage` 宏，插件新增）。
 * @property {Record<string, Array<{role: string, name?: string, content: string}>>} slots - 酒馆 marker 标识符 → 运行时消息。
 * @property {Record<string, string>} macroValues - 宏名 → 取值（{@link macroValuesOf} 的产物）。
 * @property {string[]} requiredSlots - 正式写作**必需**的标记槽位（缺失时的处理见 {@link compileMessages}）。
 * @property {string[]} requiredMacros - 正式写作**必需**的宏名（未实现时阻塞，第 6.4 节）。
 * @property {string[]} warnings - 稳定告警码。
 */

/**
 * 构造**正式数据结构**的宏环境（第 6.4 节）。
 *
 * 小说默认语义（设计文档第 6.4 节）：
 * - `user` = **作者 Persona 名**（不是主角名）；
 * - `char` = **本次指定的焦点角色**；
 * - **POV 另设独立字段** `pov`；**当前发言者另设独立字段** `speaker`。
 *
 * 因此本函数**从不**用 `char` 去填 `pov` 或 `speaker`，也从不从「第一张角色卡」猜当前
 * 发言者。缺省行为全部显式登记在 `warnings` 里。
 *
 * 入参（全部可选）：
 * - `author` / `persona`：字符串或 `{name, description}`；
 * - `focusCharacter`：字符串或 `{name, description, personality}`；
 * - `pov` / `speaker`：字符串或 `{name, ...}`；
 * - `groupMembers`：`string[]`；`groupMode`：`boolean|null`（缺省按成员数推断）；
 * - `scene`、`examples`、`recentMessages`、`localVariables`、`projectVariables`、
 *   `time`、`randomSeed`、`outlets`、`worldbookBefore`、`worldbookAfter`、
 *   `lastUserMessage`、`requiredSlots`、`requiredMacros`；
 * - `slots`：额外的 marker 槽位（在推导结果之上覆盖）。
 *
 * **副作用**：无。不读盘（除字段目录的常量查询）、不写盘、不改动入参。
 *
 * @param {object} [input] - 见上方说明。
 * @returns {MacroEnvironment} 结构化宏环境。
 * @throws {Error} `INPUT_INVALID`（`input` 既不是 `undefined` 也不是对象）。
 */
export function buildMacroEnvironment(input = {}) {
  const source = input === null || input === undefined ? {} : input
  if (!isPlainObject(source)) {
    throw compileError(COMPILE_ERROR_CODES.INPUT_INVALID, `buildMacroEnvironment 需要对象入参（实际 ${typeof source}）`)
  }

  /** @type {string[]} */
  const warnings = []

  // `authorName` is accepted as an alias for `author`.
  //
  // The tool surface and the Remote descriptor expose the parameter as
  // `authorName`, while this builder reads `author`. Without the alias the value
  // was silently discarded and the macro environment fell back to the default
  // persona — the author's own name never reached the prompt, and the warning that
  // said so was easy to miss. Accepting both spellings makes the two layers agree.
  const authorSource = source.author ?? source.authorName
  const authorIn = typeof authorSource === 'string'
    ? { name: authorSource }
    : (isPlainObject(authorSource) ? authorSource : {})
  const personaIn = typeof source.persona === 'string'
    ? { name: source.persona }
    : (isPlainObject(source.persona) ? source.persona : {})
  const focusIn = typeof source.focusCharacter === 'string'
    ? { name: source.focusCharacter }
    : (isPlainObject(source.focusCharacter) ? source.focusCharacter : {})
  const povIn = typeof source.pov === 'string'
    ? { name: source.pov }
    : (isPlainObject(source.pov) ? source.pov : {})
  const speakerIn = typeof source.speaker === 'string'
    ? { name: source.speaker }
    : (isPlainObject(source.speaker) ? source.speaker : {})

  let authorName = String(authorIn.name ?? personaIn.name ?? '').trim()
  if (authorName === '') {
    authorName = DEFAULT_USER
    warnings.push(COMPILE_WARNING_CODES.AUTHOR_NAME_DEFAULTED)
  }

  const groupMembers = textList(source.groupMembers)
  const isGroup = source.groupMode === null || source.groupMode === undefined
    ? groupMembers.length > 0
    : Boolean(source.groupMode)

  const time = normalizeTime(source.time, warnings)
  let randomSeed = intOrNull(source.randomSeed)
  if (randomSeed === null) {
    randomSeed = 0
    warnings.push(COMPILE_WARNING_CODES.RANDOM_SEED_DEFAULTED)
  }

  const examples = messageList(source.examples, 'system')
  const recentMessages = messageList(source.recentMessages, 'user')
  const scene = typeof source.scene === 'string' ? source.scene : ''

  /** @type {Record<string, Array<{role: string, content: string, name?: string}>>} */
  const slots = {
    worldInfoBefore: messageList(source.worldbookBefore, 'system'),
    worldInfoAfter: messageList(source.worldbookAfter, 'system'),
    charDescription: messageList(focusIn.description, 'system'),
    charPersonality: messageList(focusIn.personality, 'system'),
    scenario: messageList(scene, 'system'),
    personaDescription: messageList(personaIn.description, 'system'),
    dialogueExamples: examples,
    chatHistory: recentMessages,
  }
  if (isPlainObject(source.slots)) {
    for (const [key, value] of Object.entries(source.slots)) {
      const messages = messageList(value, 'system')
      if (messages.length > 0) slots[key] = messages
      else delete slots[key]
    }
  }

  /** @type {MacroEnvironment} */
  const environment = {
    version: 1,
    author: { name: authorName, description: String(authorIn.description ?? '') },
    persona: { name: String(personaIn.name ?? ''), description: String(personaIn.description ?? '') },
    focusCharacter: {
      name: String(focusIn.name ?? '').trim(),
      description: String(focusIn.description ?? ''),
      personality: String(focusIn.personality ?? ''),
    },
    pov: {
      name: String(povIn.name ?? '').trim(),
      characterId: povIn.characterId === undefined || povIn.characterId === null ? null : String(povIn.characterId),
    },
    speaker: {
      name: String(speakerIn.name ?? '').trim(),
      role: String(speakerIn.role ?? ''),
    },
    groupMembers,
    isGroup,
    scene,
    examples,
    recentMessages,
    localVariables: normalizeStringMap(source.localVariables),
    projectVariables: normalizeStringMap(source.projectVariables),
    time,
    randomSeed,
    outlets: normalizeStringMap(source.outlets),
    worldbookBefore: slots.worldInfoBefore,
    worldbookAfter: slots.worldInfoAfter,
    lastUserMessage: typeof source.lastUserMessage === 'string' ? source.lastUserMessage : '',
    slots,
    macroValues: {},
    requiredSlots: textList(source.requiredSlots),
    requiredMacros: textList(source.requiredMacros),
    warnings,
  }
  environment.macroValues = macroValuesOf(environment)
  return environment
}

/**
 * 归一 `time` 入参。
 *
 * 接受 ISO 字符串、`Date` 或 `{iso, text?, date?}`。缺省取当前时间，并记
 * `TIME_DEFAULTED_TO_NOW`（第 6.4 节要求时间进入任务记录；不固定的时间会让预览不可复现）。
 *
 * `text` / `date` 缺省由 ISO 串切出（`HH:MM` / `YYYY-MM-DD`）。这是**近似**：酒馆的
 * `{{time}}` 是 `moment().format('LT')`（`time-macros.js:28-38`，本地化格式），本项目
 * 没有 moment，因此用 ISO 的时间部分，且不随运行环境语言变化。
 *
 * @param {unknown} value - 原始时间入参。
 * @param {string[]} warnings - 就地追加告警码。
 * @returns {{iso: string, text: string, date: string}} 时间快照。
 */
function normalizeTime(value, warnings) {
  let iso = ''
  let text
  let date
  if (typeof value === 'string' && value.trim()) {
    iso = value.trim()
  } else if (value instanceof Date) {
    iso = value.toISOString()
  } else if (isPlainObject(value)) {
    if (typeof value.iso === 'string' && value.iso.trim()) iso = value.iso.trim()
    else if (value.date instanceof Date) iso = value.date.toISOString()
    if (typeof value.text === 'string') text = value.text
    if (typeof value.date === 'string') date = value.date
  }
  if (iso === '') {
    throw Object.assign(Error('提示词编译需要冻结的时间'),{code:'PROMPT_ENVIRONMENT_REQUIRED'})
  }
  return {
    iso,
    text: typeof text === 'string' ? text : iso.slice(11, 16),
    date: typeof date === 'string' ? date : iso.slice(0, 10),
  }
}

/**
 * 把任意取值归一成 `Record<string, string>`（非对象返回空表）。
 *
 * @param {unknown} value - 原始取值。
 * @returns {Record<string, string>} 字符串映射。
 */
function normalizeStringMap(value) {
  /** @type {Record<string, string>} */
  const out = {}
  if (!isPlainObject(value)) return out
  for (const [key, item] of Object.entries(value)) {
    out[String(key)] = item === null || item === undefined ? '' : String(item)
  }
  return out
}

/**
 * 由结构化环境推导宏名 → 取值（`MacroEnvironment.macroValues`）。
 *
 * 名字族语义**逐条对齐**酒馆 `MacroEnvBuilder`（`env-macros.js`）：
 *
 * | 宏 | 取值 | 依据 |
 * |---|---|---|
 * | `user` | 作者 Persona 名 | `env-macros.js:16`（`name1`） |
 * | `char` | **焦点角色**名 | `env-macros.js:23`（`name2`） |
 * | `group` | 群聊时 = 成员名（{@link GROUP_SEPARATOR} 分隔）；单聊时 = 当前角色名 | `env-macros.js:30`、`MacroEnvBuilder.js:194` |
 * | `charIfNotGroup` | 与 `group` 同值（`env-macros.js:31` 是它的别名） | `env-macros.js:31` |
 * | `groupNotMuted` | 本项目不建模 muted，与 `group` 同源 | `env-macros.js:38` |
 * | `notChar` | 群聊 = 作者 + 成员（滤掉 `char`）；单聊 = 作者名 | `env-macros.js:45`、`MacroEnvBuilder.js:137` |
 * | `persona` | Persona **描述**（不是名字） | `env-macros.js:91`，目录注「persona 与 user 不同」 |
 * | `description` / `charDescription` | 焦点角色描述 | `env-macros.js:67-68` |
 * | `personality` / `charPersonality` | 焦点角色性格 | `env-macros.js:75-76` |
 * | `scenario` / `charScenario` | 场景 | `env-macros.js:83-84` |
 * | `time` / `date` | 时间快照 | `time-macros.js:11`、`:41` |
 *
 * **插件新增的宏**（酒馆没有、本项目需要）：`pov`（视角角色名）、`speaker`（当前发言者名）、
 * `lastusermessage`（本轮任务文本）。三者都**不**从 `char` 推导——这是第 6.4 节的硬要求。
 *
 * @param {MacroEnvironment} environment - {@link buildMacroEnvironment} 的产物。
 * @returns {Record<string, string>} 宏名 → 取值。
 */
export function macroValuesOf(environment) {
  if (!isPlainObject(environment)) return {}
  const authorName = String(environment.author?.name ?? '') || DEFAULT_USER
  const charName = String(environment.focusCharacter?.name ?? '')
  const members = Array.isArray(environment.groupMembers) ? environment.groupMembers : []
  const isGroup = Boolean(environment.isGroup)

  // group：群聊时是成员；单聊时是当前角色名（MacroEnvBuilder.js:194）。
  const groupValue = isGroup && members.length > 0 ? members.join(GROUP_SEPARATOR) : charName
  // notChar：群聊时是「作者 + 成员」（getGroupValue(filterOutChar, includeUser)）；
  // 单聊时是作者名（env-macros.js:45）。
  const notCharValue = isGroup && members.length > 0
    ? [authorName, ...members.filter(member=>member!==charName)].join(GROUP_SEPARATOR)
    : authorName

  const description = String(environment.focusCharacter?.description ?? '')
  const personality = String(environment.focusCharacter?.personality ?? '')
  const scenario = String(environment.scene ?? '')

  return {
    user: authorName,
    char: charName,
    charIfNotGroup: groupValue,
    group: groupValue,
    groupNotMuted: groupValue,
    notChar: notCharValue,
    persona: String(environment.persona?.description ?? ''),
    description,
    charDescription: description,
    personality,
    charPersonality: personality,
    scenario,
    charScenario: scenario,
    time: String(environment.time?.text ?? ''),
    date: String(environment.time?.date ?? ''),
    // --- 插件新增（酒馆没有）：POV 与当前发言者独立于 char ---
    pov: String(environment.pov?.name ?? ''),
    speaker: String(environment.speaker?.name ?? ''),
    lastusermessage: String(environment.lastUserMessage ?? ''),
  }
}

/**
 * 一次宏展开的结果。
 *
 * @typedef {object} MacroExpansion
 * @property {string} text - 展开后的文本。
 * @property {string[]} resolved - 本次实际替换掉的宏名（去重、保序）。
 * @property {string[]} empty - 命中了已知宏但取值为空串的宏名（去重、保序）。
 * @property {string[]} unresolved - **保留原文**的未知宏（去重、保序）。
 * @property {Array<{macro: string, kind: string}>} unexecuted - 未执行的有状态宏。
 * @property {Array<{macro: string, index: number, value: string}>} draws - 随机宏的抽取记录。
 */

// Finish each expression before its next sibling. Replacing every innermost
// macro in one global pass would read x before {{setvar::x::{{time}}}} ran.
// A frame holds only the slices interrupted by nested expressions.
function expandOrderedMacros(text, expandOne) {
  if (!text.includes('{{')) return text
  const root = {parts: [], start: 0}
  const stack = [root]
  let frame = root
  for (let i = 0; i < text.length; i++) {
    if(text.startsWith('{{{',i)&&text[i+3]!=='{'){
      if(frame!==root&&!frame.comment)frame.braces++
      continue
    }
    if (text[i] === '{' && text[i + 1] === '{') {
      if (stack.length > 32) break
      frame.parts.push(text.slice(frame.start, i))
      const start = i + 2
      frame = {parts: [], start, braces: 0, comment: frame.comment || /^\s*\/\//.test(text.slice(start))}
      stack.push(frame)
      i++
    } else if (frame !== root) {
      if (!frame.comment && text[i] === '{') frame.braces++
      else if (text[i] === '}' && frame.braces > 0) frame.braces--
      else if (text[i] === '}' && text[i + 1] === '}') {
        frame.parts.push(text.slice(frame.start, i))
        const rendered=frame.parts.join('')
        const body = !frame.comment&&rendered.includes('{{')?rendered.replace(/(?:\r?\n)*\{\{\s*trim\s*\}\}(?:\r?\n)*/gi,''):rendered
        const literal = '{{' + body + '}}'
        stack.pop()
        frame = stack.at(-1)
        // Never run side effects inside comments or consume an unresolved argument.
        frame.parts.push(frame.comment || (!/^\s*\/\//.test(body) && body.includes('{{'))
          ? literal : expandOne(literal, body))
        frame.start = i + 2
        i++
      }
    }
  }
  while (stack.length > 1) {
    const pending = stack.pop()
    const parent = stack.at(-1)
    parent.parts.push('{{', pending.parts.join(''))
    parent.start = pending.start
  }
  root.parts.push(text.slice(root.start))
  return root.parts.join('')
}

/**
 * 展开一处文本里的宏。
 *
 * 这是**受控的最小解释器**，不是完整宏引擎（第 6.4 节要求「不能用单次正则替换充当完整
 * 解释器」，完整解释器属于 `compat/macros.js` 的职责）。本函数只做三件事：
 *
 * 1. **可确定替换**：名字族、角色卡字段、时间、变量读取、outlet；
 * 2. **有状态但有快照**：`{{random::…}}` / `{{pick::…}}` 用 `environment.randomSeed`
 *    派生的确定性 PRNG，**同输入同结果**；
 * 3. **变量写入**：默认只记录到 `unexecuted`。开启 executeVariableWrites 时，
 *    同一次编译中后续条目可读取已写入的变量。
 *
 * 其它未知宏**原样保留**并记进 `unresolved`——第 6.4 节：「未实现时不执行」，绝不把宏文本
 * 当提示词悄悄发出去而没有任何诊断。
 *
 * 旧式写法 `<USER>` / `<BOT>` / `<CHAR>` / `<GROUP>` / `<CHARIFNOTGROUP>` 按
 * `MacroEngine.js:287-291` 的预处理器改写后再求值。宏名**大小写不敏感**（酒馆的
 * MacroEngine 同样如此）。
 *
 * 变量写入和依赖追踪只作用于调用方提供的本次编译工作区。
 *
 * @param {string} text - 原始文本。
 * @param {MacroEnvironment} environment - 宏环境。
 * @param {ReturnType<typeof createLocalDependencies>} [dependencies] - 本次编译的局部变量来源。
 * @returns {MacroExpansion} 展开结果。
 */
export function expandMacros(text, environment, dependencies) {
  const source = typeof text === 'string' ? text : ''
  const values = isPlainObject(environment?.macroValues)
    ? environment.macroValues
    : macroValuesOf(environment ?? {})
  const local = isPlainObject(environment?.localVariables) ? environment.localVariables : {}
  const project = isPlainObject(environment?.projectVariables) ? environment.projectVariables : {}
  const outlets = isPlainObject(environment?.outlets) ? environment.outlets : {}
  const seed = intOrNull(environment?.randomSeed) ?? 0

  /** @type {string[]} */
  const resolved = []
  /** @type {string[]} */
  const empty = []
  /** @type {string[]} */
  const unresolved = []
  /** @type {Array<{macro: string, kind: string}>} */
  const unexecuted = []
  /** @type {Array<{macro: string, index: number, value: string}>} */
  const draws = []
  let drawIndex = 0

  /**
   * 记一次「已解析」。
   * @param {string} name - 宏名。
   * @param {string} value - 取值。
   * @returns {string} 取值。
   */
  const note = (name, value) => {
    if (!resolved.includes(name)) resolved.push(name)
    if (value === '' && !empty.includes(name)) empty.push(name)
    return value
  }

  const legacyNames = value => value.replace(/<([A-Za-z]+)>/g, (whole, name) => {
    const mapped = LEGACY_NAME_MACROS[String(name).toUpperCase()]
    return mapped === undefined ? whole : `{{${mapped}}}`
  })

  // Resolve inserted macro text before the next sibling reads its variables.
  // Keep the draw order and dependency tracking in this same evaluation.
  const activeReads = new Set()
  let insertedChars = 0
  function readValue(head, key, values) {
    if (!Object.hasOwn(values,key)) return note(head,'')
    if (head === 'outlet') environment.outletReads?.add(key)
    const value = note(head, String(values[key] ?? ''))
    insertedChars += value.length
    const id = head + '::' + key
    if (activeReads.has(id) || activeReads.size >= 32 || insertedChars > 32 * 1024 * 1024) {
      throw compileError(COMPILE_ERROR_CODES.INPUT_INVALID, '宏引用循环、嵌套过深或展开内容过大，请检查预设和世界书')
    }
    if (!value.includes('{{') && !(head === 'outlet' && value.includes('<'))) return value
    activeReads.add(id)
    try {
      return expandOrderedMacros(head === 'outlet' ? legacyNames(value) : value, expandOne)
    } finally {
      activeReads.delete(id)
    }
  }

  const expandOne = (whole, body) => {
    const parts = String(body).split('::')
    const head = parts[0].trim().toLowerCase()
    const args = parts.slice(1)
    if (head === '') return whole

    // Tavern core-macros.js:281-299: inline comments produce no model text.
    if (head.startsWith('//')) return note('//', '')
    // Keep the marker until all other macros have expanded. Tavern's engine
    // removes it and its surrounding newlines in a postprocessor (:310-315).
    if (head === 'trim' && args.length === 0) return whole
    dependencies?.observe(head, String(args[0] ?? '').trim())

    if (environment?.executeVariableWrites === true && [...STATEFUL_WRITE_MACROS, 'incglobalvar', 'decglobalvar'].includes(head)) {
      const variables = head.includes('global') ? project : local
      const name = String(args[0] ?? '').trim()
      if (name === '') { unexecuted.push({ macro: head, kind: 'variable_name_missing' }); return '' }
      if (head.startsWith('flush')) { delete variables[name]; return '' }
      const value = args.slice(1).join('::')
      if (head.startsWith('set')) variables[name] = value
      else if (head.startsWith('add')) {
        const current = Object.hasOwn(variables, name) ? variables[name] : ''
        let array = null
        try { const parsed = JSON.parse(current); if (Array.isArray(parsed)) array = parsed } catch {}
        variables[name] = array ? JSON.stringify([...array, value])
          : Number.isNaN(Number(current)) || Number.isNaN(Number(value)) ? String(current) + value : String(Number(current) + Number(value))
      } else {
        variables[name] = String((Number(variables[name]) || 0) + (head.startsWith('inc') ? 1 : -1))
        return variables[name]
      }
      return ''
    }
    if (STATEFUL_WRITE_MACROS.includes(head)) {
      // 返回值与酒馆一致（恒空串），但**不执行写入**（第 6.4 节：预览不能改变正式变量）。
      unexecuted.push({ macro: head, kind: 'variable_write' })
      return ''
    }
    if (head === 'getvar' || head === 'getglobalvar' || head === 'outlet') {
      return readValue(head, String(args[0] ?? '').trim(), head === 'getvar' ? local : head === 'getglobalvar' ? project : outlets)
    }
    if (head === 'random' || head === 'pick') {
      // 单参数时回退到按 `,` 切分（core-macros.js:349、410-422 的 readSingleArgsRandomList）。
      const options = (args.length === 1 ? args[0].split(',') : args).filter((item) => item !== '')
      if (options.length === 0) {
        unexecuted.push({ macro: head, kind: 'random_without_options' })
        return ''
      }
      // 任务级快照：种子 = f(randomSeed, 抽取序号, 选项内容)，因此预览可复现。
      const random = mulberry32(seedFromText(`${seed}\u0000${drawIndex}\u0000${options.join('\u0001')}`))
      const picked = options[Math.floor(random() * options.length)]
      drawIndex += 1
      draws.push({ macro: head, index: drawIndex, value: picked })
      return note(head, picked)
    }
    if (Object.prototype.hasOwnProperty.call(values, head)) {
      return note(head, String(values[head] ?? ''))
    }
    if (!unresolved.includes(head)) unresolved.push(head)
    return whole
  }

  // Tavern evaluates nested macro arguments from the inside out. Iterate only
  // while a pass changes the text; the bound prevents a macro value that itself
  // contains macro syntax from causing an unbounded expansion loop.
  let expanded = legacyNames(source)
  for (let depth = 0; depth < 32; depth += 1) {
    const next = expandOrderedMacros(expanded, expandOne)
    if (next === expanded) break
    expanded = next
  }
  expanded = expanded.replace(/(?:\r?\n)*\{\{\s*trim\s*\}\}(?:\r?\n)*/gi, () => note('trim', ''))
  // If an unknown inner macro prevents the outer expression from becoming a
  // complete innermost match, still disclose every remaining macro name.
  for (const match of expanded.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1].toLowerCase()
    if (!unresolved.includes(name)) unresolved.push(name)
  }

  return { text: expanded, resolved, empty, unresolved, unexecuted, draws }
}

// --------------------------------------------------------------------------
// 2. 预设数据与顺序块
// --------------------------------------------------------------------------

/**
 * 从修订记录里取出**提示词数据**与来源格式。
 *
 * bundle（`{version, type, data}`，`PromptManager.js:1793-1798`）的 `prompts` 在
 * **`data` 下面**；扁平体（OpenAI 预设、根级提示词表）的 `prompts` 在**根上**。判据是
 * 「键出现在哪一层」，与 `preset-formats.js` 的 `classifyPreset` 同一原则。
 *
 * @param {object} revision - 修订记录。
 * @returns {{data: object, format: string}} 提示词数据与来源格式。
 * @throws {Error} `REVISION_INVALID` / `BUNDLE_DATA_MISSING`。
 */
function presetDataOf(revision) {
  if (!isPlainObject(revision) || !isPlainObject(revision.normalized)) {
    throw compileError(COMPILE_ERROR_CODES.REVISION_INVALID, 'revision 需要 { normalized } 对象（createRevision 的产物）')
  }
  const normalized = revision.normalized
  const isBundle = revision.sourceFormat === SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE
    || (typeof normalized.version === 'number'
      && typeof normalized.type === 'string'
      && isPlainObject(normalized.data))
  if (isBundle) {
    if (!isPlainObject(normalized.data)) {
      throw compileError(COMPILE_ERROR_CODES.BUNDLE_DATA_MISSING, 'bundle 的 data 缺失或不是对象')
    }
    return { data: normalized.data, format: SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE }
  }
  return {
    data: normalized,
    format: typeof revision.sourceFormat === 'string' ? revision.sourceFormat : SOURCE_FORMAT.UNKNOWN,
  }
}

/**
 * `prompts` 数组按 identifier 建索引（**首次出现**优先，与
 * `tavern-preset/preset.js` 的 `catalog()` 同语义）。
 *
 * @param {unknown} prompts - `prompts` 数组。
 * @returns {Map<string, object>} identifier → 提示词条目。
 */
function indexPrompts(prompts) {
  /** @type {Map<string, object>} */
  const index = new Map()
  if (!Array.isArray(prompts)) return index
  for (const item of prompts) {
    if (!isPlainObject(item)) continue
    const identifier = item.identifier
    if (typeof identifier === 'string' && identifier.trim() && !index.has(identifier)) {
      index.set(identifier, item)
    }
  }
  return index
}

/**
 * 选择生效的 `prompt_order` 块并取出顺序条目。
 *
 * 选择顺序（第 6.3 节：不能把 100001 当成所有来源的固定值）：
 * 1. 显式 `characterId` → 取 `String(character_id) === String(characterId)` 的块
 *    （`PromptManager.js:1208/1226` 的字符串化比较）；
 * 2. 来源服务的 dummyId（对话补全 `openai.js:689` 为 **100001**，基类默认值为 **100000**）；
 *    对话补全缺少 100001 时兼容旧导出的 100000 块；
 * 3. `prompt_order` 的第一个块（记 `ORDER_BLOCK_FIRST_FALLBACK`）；
 * 4. 都没有 → 回退 `prompts` 数组顺序，全部视为启用（记 `ORDER_FROM_PROMPTS_FALLBACK`）。
 *
 * 条目的 `enabled` 缺省为 `true`（与 `tavern-preset/preset.js` 的 `selectPromptOrder` 同值：
 * 键不存在时取 `true`）。
 *
 * @param {object} data - 提示词数据。
 * @param {string|number|null|undefined} characterId - 显式顺序块 id。
 * @returns {{blockId: string|null, entries: Array<{identifier: string, enabled: boolean}>, reason: string, candidates: Array<string|null>}} 选择结果。
 */
function selectOrderEntries(data, characterId, sourceFormat) {
  const selected = promptOrderSelection(data, characterId, promptOrderDummyId(sourceFormat).value)
  const entries = selected.order.filter(item => isPlainObject(item) && typeof item.identifier === 'string' && item.identifier.trim())
    .map(item => ({identifier:item.identifier,enabled:Object.prototype.hasOwnProperty.call(item,'enabled') ? pyTruthy(item.enabled) : true}))
  return { blockId: selected.blockId, entries, reason: selected.reason, candidates: selected.candidates }
}

// --------------------------------------------------------------------------
// 3. 消息编排工具
// --------------------------------------------------------------------------

/**
 * 给每条消息标注分区（就地修改）。
 *
 * 分区规则与 `story-bible/tavern-preset/plan.js` 的 `annotateZones` 同源：
 * 第一个 marker 消息之前是 `pre`；最后一个历史 marker 之后是 `instruction`；
 * 历史 marker 本身是 `history`；其余是 `material`。没有任何 marker 消息时全部算 `pre`，
 * 于是资料区兜底会落到列表末尾（与 plan.js 的 `insertAtZoneEnd` 行为一致）。
 *
 * @param {MessageNode[]} items - 消息列表（就地修改）。
 * @returns {void}
 */
function annotateZones(items) {
  const markerIndexes = []
  const historyIndexes = []
  items.forEach((item, index) => {
    if (item.provenance.kind !== MESSAGE_KIND.MARKER) return
    markerIndexes.push(index)
    if (HISTORY_MARKERS.includes(item.provenance.identifier)) historyIndexes.push(index)
  })
  const firstMarker = markerIndexes.length > 0 ? markerIndexes[0] : items.length
  const lastHistory = historyIndexes.length > 0 ? historyIndexes[historyIndexes.length - 1] : null
  items.forEach((item, index) => {
    if (index < firstMarker) item.provenance.zone = 'pre'
    else if (lastHistory !== null && index > lastHistory) item.provenance.zone = 'instruction'
    else if (lastHistory !== null && historyIndexes.includes(index)) item.provenance.zone = 'history'
    else item.provenance.zone = 'material'
  })
}

/**
 * 把一项放到该分区的末尾；分区为空时退到**更靠后的分区之前**（就地修改）。
 *
 * 退到分区之前而不是列表末尾很关键：预设没有声明任何资料区标记时，兜底资料必须仍然排在
 * 任务/创作准则之前，否则剧情设定会被放到写作指令之后。与 plan.js 的 `insertAtZoneEnd`
 * 同语义。
 *
 * @param {MessageNode[]} items - 消息列表（就地修改）。
 * @param {string} zone - 目标分区。
 * @param {MessageNode} item - 待插入项。
 * @returns {number} 实际插入的下标。
 */
function insertAtZoneEnd(items, zone, item) {
  const positions = []
  items.forEach((existing, index) => {
    if (existing.provenance.zone === zone) positions.push(index)
  })
  if (positions.length > 0) {
    const at = positions[positions.length - 1] + 1
    items.splice(at, 0, item)
    return at
  }
  const rank = ZONE_RANK.get(zone) ?? ZONES.length
  const later = []
  items.forEach((existing, index) => {
    const existingRank = ZONE_RANK.get(existing.provenance.zone) ?? ZONES.length
    if (existingRank > rank) later.push(index)
  })
  const at = later.length > 0 ? later[0] : items.length
  items.splice(at, 0, item)
  return at
}

/**
 * 把 `injection_position: 1`（In-chat）的条目插进历史区（就地修改）。
 *
 * 对齐 `openai.js:populationInjectionPrompts`（`:801-860`）与 `:1189-1192`：
 * - 绝对注入**不进主流程**（`addToChatCompletion` 在 `:1189-1192` 直接 return）；
 * - 深度**从尾部计数**：`0` = 最后一条消息之后，`1` = 最后一条之前
 *   （`public/index.html:7337`）；
 * - 同一深度内按 `injection_order` **升序**、role `assistant → user → system`，
 *   同组同 role 用 `\n` 合并成**一条**（`:841-843`）。
 *
 *   ⚠️ 这两轴与 `:833` / `:838` 读起来是反的 —— 因为那两行描述的是酒馆的**内部数组**
 *   （`roleMessages` 按 order 降序、role `system→user→assistant` push），而 `:864` 的
 *   `messages.reverse()` 把块内顺序也翻了过来，**最终输出**才是这里写的顺序。
 *   本地曾经只照抄 `:833`/`:838`、漏掉 `:864`，于是两轴都与酒馆相反。
 *
 * 分组用 `(depth, order)` 作为键；处理顺序为**深度降序 → order 升序**，因此同一插入点上
 * 越深的组越靠前，与酒馆**最终输出**一致（depth 轴本来就是对的）。
 *
 * **差异**：深度按**历史区消息条数**计数，酒馆按整个聊天数组的消息条数计数
 * （见模块头的 `injection-depth-granularity`）。预设没有历史标记时无处可插，落到列表末尾
 * 并回报 `anchor: 'end_no_history'`（不丢内容）。
 *
 * role 不在 `system` / `user` / `assistant` 里的条目**不丢弃**：排在三个标准角色之后，
 * 按角色名升序，保证内容不静默消失。
 *
 * @param {MessageNode[]} items - 消息列表（就地修改）。
 * @param {Array<{identifier: string, role: string, rendered: string, depth: number, order: number}>} absolute - 绝对注入条目。
 * @returns {{inserted: number, anchor: string, groups: number}} 插入统计。
 */
function applyAbsoluteInjections(items, absolute) {
  if (absolute.length === 0) return { inserted: 0, anchor: 'none', groups: 0 }

  const historyIndexes = []
  items.forEach((item, index) => {
    if (item.provenance.zone === 'history') historyIndexes.push(index)
  })
  const hasHistory = historyIndexes.length > 0
  const historyEnd = hasHistory ? historyIndexes[historyIndexes.length - 1] : items.length - 1
  const historyLength = historyIndexes.length

  /** @type {Map<string, {depth: number, order: number, entries: Array<{identifier: string, role: string, rendered: string}>}>} */
  const grouped = new Map()
  for (const entry of absolute) {
    const key = `${entry.depth}\u0000${entry.order}`
    const bucket = grouped.get(key)
    if (bucket === undefined) {
      grouped.set(key, { depth: entry.depth, order: entry.order, entries: [entry] })
    } else {
      bucket.entries.push(entry)
    }
  }
  // 深度降序（越深越靠前）；同一深度内按 **order 升序** —— 这是酒馆**最终输出**的顺序。
  // ⚠️ 组内那两轴曾经是反的：`:833` 的降序分组与 `:838` 的 role 顺序都是**内部数组**的顺序，
  // 而 `:864` 的 `messages.reverse()` 把块内顺序也翻了过来。本地只照抄了前两处。
  const groups = [...grouped.values()].sort((left, right) => (right.depth - left.depth) || (left.order - right.order))

  /** @type {Map<number, MessageNode[]>} */
  const byIndex = new Map()
  for (const group of groups) {
    // 深度必须先**夹到 `[0, historyLength]` 并截断成整数**，下标才保证落在
    // `[0, items.length]` 内。原式只夹了左端（`Math.max(historyStart, …)`）：
    // 负深度会算出 `historyEnd + 1 + |depth|`，超过 `items.length` 的下标永远不会被
    // 下面的整数遍历命中；小数深度（世界书 `atDepth` 的 `depth` 未经归一即可到达这里）
    // 算出的下标是分数，同样永不命中。两种情况下节点都被静默丢掉——`entries` 里却仍写着
    // `action: 'injection' / reason: 'absolute_injection'`，报告与产物相互矛盾。
    const depth = Math.max(0, Math.min(Math.trunc(group.depth), historyLength))
    const index = depth === 0
      ? (hasHistory ? historyEnd + 1 : items.length)
      : (hasHistory ? historyEnd + 1 - depth : items.length)

    const roles = [...new Set(group.entries.map((entry) => entry.role))]
    const ordered = [
      // 最终输出的 role 顺序是 assistant → user → system（`:864` 的整体 reverse 翻了块内顺序）。
      ...['assistant', 'user', 'system'].filter((role) => roles.includes(role)),
      ...roles.filter((role) => !['assistant', 'user', 'system'].includes(role)).sort(),
    ]
    for (const role of ordered) {
      const texts = group.entries.filter((entry) => entry.role === role).map((entry) => entry.rendered)
      if (texts.length === 0) continue
      const node = /** @type {MessageNode} */ ({
        role,
        content: texts.join('\n'),
        provenance: {
          id: '',
          kind: MESSAGE_KIND.INJECTION,
          identifier: `in_chat:${group.depth}:${group.order}:${role}`,
          zone: 'history',
          reason: 'absolute_injection',
          source: {
            injection_position: 1,
            injection_depth: group.depth,
            injection_order: group.order,
            identifiers: group.entries.filter((entry) => entry.role === role).map((entry) => entry.identifier),
          },
        },
      })
      const list = byIndex.get(index)
      if (list === undefined) byIndex.set(index, [node])
      else list.push(node)
    }
  }

  const before = items.length
  /** @type {MessageNode[]} */
  const out = []
  for (let index = 0; index <= before; index += 1) {
    const list = byIndex.get(index)
    if (list !== undefined) out.push(...list)
    if (index < before) out.push(items[index])
  }
  items.length = 0
  items.push(...out)
  return {
    inserted: out.length - before,
    anchor: hasHistory ? 'history_region' : 'end_no_history',
    groups: groups.length,
  }
}

/**
 * 酒馆 `ChatCompletion.squashSystemMessages`（`openai.js:3827-3859`）。
 *
 * - 丢弃内容为空的 `system` 消息（`if (role === 'system' && !content) continue`）；
 * - 相邻的 `system` 消息（无 `name`、且 identifier 不在
 *   {@link SQUASH_EXCLUDE_IDENTIFIERS} 里）用 `\n` 合并成一条。
 *
 * @param {MessageNode[]} messages - 消息列表。
 * @param {boolean} [trackSources] - 合并时保留每个来源的标识和动态性。
 * @returns {MessageNode[]} 合并后的列表（新数组；被合并的节点内容会被就地追加）。
 */
function squashSystemMessages(messages, trackSources) {
  /** @type {MessageNode[]} */
  const out = []
  /** @type {MessageNode|null} */
  let last = null
  let lastExcluded = true
  for (const message of messages) {
    const excluded = SQUASH_EXCLUDE_IDENTIFIERS.includes(message.provenance.identifier)
    if (message.role === 'system' && !message.content) continue
    const shouldSquash = message.role === 'system' && !message.name && !excluded
    if (shouldSquash && last !== null && !lastExcluded && last.role === 'system' && !last.name) {
      last.content = `${last.content}\n${message.content}`
      if (trackSources) {
        const source = last.provenance.source
        source.identifiers ??= [last.provenance.identifier]
        source.identifiers.push(...(message.provenance.source.identifiers ?? [message.provenance.identifier]))
        source.constantLocal = source.constantLocal === true && message.provenance.source.constantLocal === true
        source.runtimeInjection ||= message.provenance.kind !== MESSAGE_KIND.PRESET
      }
      continue
    }
    out.push(message)
    last = message
    lastExcluded = excluded
  }
  return out
}

/**
 * 给最终顺序上的每条消息分配**唯一 provenance ID**（就地修改）。
 *
 * id 形如 `prov-007-chatHistory`，由最终下标与标识符共同确定，因此**同一输入两次编译得到
 * 同一批 id**——这是 `envelopeHash` 幂等的前提之一。
 *
 * @param {MessageNode[]} messages - 消息列表（就地修改）。
 * @returns {void}
 */
function assignProvenanceIds(messages) {
  messages.forEach((message, index) => {
    message.provenance.id = `prov-${String(index + 1).padStart(3, '0')}-${identifierSlug(message.provenance.identifier)}`
  })
}

/**
 * 把消息 AST 转成可发送的 wire 消息数组（丢掉 `provenance`）。
 *
 * 保留 `name`（仅当预设的 `names_behavior` 允许时 AST 上才有它，见
 * `openai.js:948`、`:1315-1319`）。
 *
 * @param {MessageNode[]} messages - 消息 AST。
 * @returns {Array<{role: string, content: string, name?: string}>} wire 消息。
 */
export function toWireMessages(messages) {
  if (!Array.isArray(messages)) return []
  return messages.map((message) => {
    /** @type {{role: string, content: string, name?: string}} */
    const wire = { role: String(message.role), content: String(message.content) }
    if (typeof message.name === 'string' && message.name) wire.name = message.name
    return wire
  })
}

// --------------------------------------------------------------------------
// 4. 消息编译（第 6.5 节）
// --------------------------------------------------------------------------

/**
 * 一条消息 AST 节点。
 *
 * `provenance` 是第 10.2 节要求的「每个片段记录唯一 provenance ID、入选原因、token 和
 * 所在消息」里的 ID、原因与位置；token 由 {@link computeBudget} 按最终位置补进
 * `budget.breakdown`。
 *
 * @typedef {object} MessageNode
 * @property {string} role - `system` / `user` / `assistant`（预设里出现其它取值时**原样透传**，`openai.js:3697`）。
 * @property {string} content - 正文。
 * @property {string} [name] - 仅当预设的 `names_behavior` 允许时出现。
 * @property {{id: string, kind: string, identifier: string, zone: string, reason: string, source: object}} provenance - 溯源。
 */

/**
 * {@link compileMessages} 的返回。
 *
 * @typedef {object} CompileResult
 * @property {string} mode - 实际使用的模式。
 * @property {MessageNode[]} messages - 消息 AST（按最终顺序）。
 * @property {object} report - 编译报告，键见 {@link compileMessages} 的说明。
 */

/**
 * 按 `prompts` + `prompt_order` 生成消息 AST（第 6.5 节）。
 *
 * 复刻的参考行为（逐条给出行号）：
 * 1. **顺序块选择**：`prompt_order[].character_id` 做**字符串化比较**
 *    （`PromptManager.js:1208/1226`）；缺省使用对应服务的 dummyId（对话补全 openai.js:689 为 100001）；
 *    都不可用时退到第一个块，再退到 `prompts` 数组顺序。
 * 2. **启用开关**：读的是 `prompt_order[].order[].enabled`（`PromptManager.js:1523`），
 *    **不是** `prompts[].enabled`（目录里标注该字段疑为历史遗留、编译路径不读它）。
 * 3. **相对位置与 marker 的替换语义**：`marker: true` 的条目 content 为空，位置由运行时内容
 *    填充（`PromptManager.js:575`、`openai.js:1367-1368`、`:1425`）；同一个 marker 标识符
 *    **只在首次出现处**投放一次（`openai.js` 用 `promptCollection.index(identifier)` 定位）。
 * 4. **`injection_position`**：`0 = RELATIVE` 跟随顺序位置；`1 = ABSOLUTE` 从常规序列里
 *    排除（`openai.js:1189-1192`），只由 `populationInjectionPrompts` 按 `injection_depth`
 *    注入（`openai.js:801-860`）。
 * 5. **同深度排序**：按 `injection_order` **升序**、role `assistant → user → system`
 *    （`openai.js:864` 的整体 `reverse()` 把 `:833`/`:838` 构造出的块内顺序翻了过来），
 *    同组同 role 用 `\n` 合并成**一条**
 *    （`openai.js:841-843`）。深度**从尾部计数**：`0` = 最后一条消息之后，`1` = 最后一条
 *    之前（`public/index.html:7337`）。
 * 6. **`injection_trigger`**：空数组恒真；非空时仅当生成类型命中才生效
 *    （`PromptManager.js:1549-1553` 的 `shouldTrigger`）。
 * 7. **`forbid_overrides`**：`true` 时角色卡覆盖不生效（`openai.js:1489`、`:1499`），
 *    只对 `overridablePrompts`（`main` / `jailbreak`）可见。
 * 8. **`squash_system_messages`**：丢弃空 `system` 消息、相邻 `system` 消息用 `\n` 合并
 *    （`openai.js:3827-3859`），排除名单见 {@link SQUASH_EXCLUDE_IDENTIFIERS}。
 *
 * **两种模式只在两处不同**（第 6.5 节），差异由**显式策略参数** `mode` 选择，共用同一套
 * 规范化数据与纯函数：
 *
 * | 情形 | `mode: 'novel'`（默认） | `mode: 'tavern'` |
 * |---|---|---|
 * | 运行时槽位没有任何启用 marker 消费 | 兜底投放到**资料区末尾**，并记 `marker-absence-fallback` | **丢弃**，记进 `droppedSlots`，不追加任何额外上下文 |
 * | 条目缺 `system_prompt` 键且标识符不在显式投放名单里 | 保守投放，并记 `missing-system-prompt-key` | 严格照搬酒馆（`false === system_prompt` 才收），记进 `entries` |
 *
 * `report` 的键：
 * - `mode`、`sourceFormat`、`orderBlockId`、`orderSelectionReason`、`orderCandidates`；
 * - `entries`：逐条顺序项的处置（`action` / `reason` / `role`）；
 * - `messages`：最终消息条数与按角色计数；
 * - `divergences`：差异清单（`{id, registered, detail}`，`registered` 表示该 id 已在
 *   `tavern-preset/divergences.js` 的登记表里）；
 * - `droppedSlots` / `fallbackInsertions` / `absoluteInjection`；
 * - `unresolvedMacros` / `emptyMacros` / `unexecutedStatefulMacros` / `randomDraws`；
 * - `overrides`：角色卡式覆盖的逐条结果；
 * - `blocked`：`null` 或 `{code, reason}`；
 * - `warnings`：稳定告警码。
 *
 * **副作用**：无。纯函数；同一输入两次调用得到逐字节相同的 `messages` 与 `report`
 * （`randomSeed` 与 `time` 由调用方固定时）。
 *
 * @param {object} params - 入参。
 * @param {object} params.revision - 修订记录（至少需要 `normalized`，可选 `sourceFormat`）。
 * @param {MacroEnvironment} params.environment - 宏环境（{@link buildMacroEnvironment} 的产物）。
 * @param {'novel'|'tavern'} [params.mode] - 上下文模式；缺省 `novel`。
 * @param {string|number} [params.characterId] - 显式指定 `prompt_order[].character_id`。
 * @param {string} [params.generationType] - 生成类型，缺省 `normal`（`openai.js:2743`）。
 * @param {Record<string, string>} [params.promptOverrides] - 角色卡式的提示词覆盖。
 * @returns {CompileResult} 消息 AST 与编译报告。
 * @throws {Error} `INPUT_INVALID` / `REVISION_INVALID` / `BUNDLE_DATA_MISSING` / `MODE_UNKNOWN`。
 */
export function compileMessages(params = {}) {
  if (!isPlainObject(params)) {
    throw compileError(COMPILE_ERROR_CODES.INPUT_INVALID, `compileMessages 需要对象入参（实际 ${typeof params}）`)
  }
  const mode = normalizeMode(params.mode)
  let environment = isPlainObject(params.environment) ? params.environment : buildMacroEnvironment({})
  if (environment.executeVariableWrites === true) {
    // Task-local scope survives ordered prompt blocks, but never mutates the frozen input.
    environment = { ...environment,
      localVariables: Object.assign(Object.create(null), environment.localVariables ?? {}),
      projectVariables: Object.assign(Object.create(null), environment.projectVariables ?? {}),
    }
  }
  if(params.macroResult){
    environment={...environment,outletReads:new Set()}
    Object.assign(params.macroResult,{localVariables:environment.localVariables,projectVariables:environment.projectVariables,outletReads:environment.outletReads})
  }
  const generationType = typeof params.generationType === 'string' && params.generationType
    ? params.generationType
    : 'normal'
  const promptOverrides = isPlainObject(params.promptOverrides) ? params.promptOverrides : {}

  const { data, format } = presetDataOf(params.revision)

  /** @type {string[]} */
  const warnings = []
  const position = injectionPosition()
  const depthDefault = defaultInjectionDepth()
  const orderDefault = defaultInjectionOrder()
  if (position.degraded || depthDefault.degraded || orderDefault.degraded) {
    warnings.push(COMPILE_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)
  }
  const markers = markerIdentifiers()
  if (markers.degraded) warnings.push(COMPILE_WARNING_CODES.FIELD_CATALOG_UNAVAILABLE)

  const explicitSet = new Set(EXPLICIT_PROMPT_IDENTIFIERS)
  const overridable = new Set(overridablePrompts())
  const roles = roleEnum()
  const slotMap = isPlainObject(environment.slots) ? environment.slots : {}
  const promptsIndex = indexPrompts(data.prompts)
  const selection = selectOrderEntries(data, params.characterId, format)
  if (selection.reason === 'first_block_fallback') warnings.push(COMPILE_WARNING_CODES.ORDER_BLOCK_FIRST_FALLBACK)
  if (selection.reason === 'prompts_array_fallback') warnings.push(COMPILE_WARNING_CODES.ORDER_FROM_PROMPTS_FALLBACK)

  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  /** @type {Set<string>} */
  const consumedSlots = new Set()
  /** @type {Set<string>} */
  const deliveredSlots = new Set()
  /** @type {MessageNode[]} */
  const items = []
  /** @type {Array<{identifier: string, role: string, rendered: string, depth: number, order: number}>} */
  const absolute = []
  /** @type {Map<string, string[]>} */
  const divergences = new Map()
  /** @type {string[]} */
  const unresolvedMacros = []
  /** @type {string[]} */
  const emptyMacros = []
  /** @type {Array<{macro: string, kind: string}>} */
  const unexecutedMacros = []
  /** @type {Array<{macro: string, index: number, value: string}>} */
  const randomDraws = []
  /** @type {Array<Record<string, unknown>>} */
  const overrideRecords = []

  /**
   * 记一条差异（按 id 去重，附加说明用「；」拼接）。
   * @param {string} id - 差异 id。
   * @param {string} extra - 附加说明。
   * @returns {void}
   */
  const noteDivergence = (id, extra) => {
    const current = divergences.get(id)
    if (current === undefined) divergences.set(id, [extra])
    else if (!current.includes(extra)) current.push(extra)
  }

  const dependencies = environment.trackLocalMacros === true && environment.executeVariableWrites === true
    ? createLocalDependencies() : null

  /**
   * 展开一处文本并收集诊断。
   * @param {string} text - 原始文本。
   * @returns {string} 展开后的文本。
   */
  const render = (text) => {
    dependencies?.begin()
    const expansion = expandMacros(text, environment, dependencies)
    for (const name of expansion.unresolved) if (!unresolvedMacros.includes(name)) unresolvedMacros.push(name)
    for (const name of expansion.empty) if (!emptyMacros.includes(name)) emptyMacros.push(name)
    for (const record of expansion.unexecuted) unexecutedMacros.push(record)
    for (const draw of expansion.draws) randomDraws.push(draw)
    return expansion.text
  }

  for (let index = 0; index < selection.entries.length; index += 1) {
    const orderEntry = selection.entries[index]
    const identifier = orderEntry.identifier
    /** @type {Record<string, unknown>} */
    const record = { index, identifier, action: 'skipped', reason: '', role: 'system' }

    if (!orderEntry.enabled) {
      record.reason = 'entry_disabled'
      entries.push(record)
      continue
    }
    const prompt = promptsIndex.get(identifier)
    if (prompt === undefined) {
      record.reason = 'dangling_reference'
      warnings.push(COMPILE_WARNING_CODES.DANGLING_REFERENCE)
      entries.push(record)
      continue
    }
    const trigger = prompt.injection_trigger
    if (Array.isArray(trigger) && trigger.length > 0 && !trigger.includes(generationType)) {
      record.reason = 'trigger_mismatch'
      entries.push(record)
      continue
    }

    const isMarker = prompt.marker === true
    const rawPosition = intOrNull(prompt.injection_position)
    const injectionPositionValue = rawPosition === null ? position.RELATIVE : rawPosition
    const isAbsolute = injectionPositionValue === position.ABSOLUTE
    const role = typeof prompt.role === 'string' && prompt.role !== '' ? prompt.role : 'system'
    record.role = role
    if (!roles.includes(role)) warnings.push(COMPILE_WARNING_CODES.ROLE_NOT_IN_ENUM)

    // system_prompt 门控（openai.js:1233-1238 + 显式投放名单）。
    const hasSystemPromptKey = Object.prototype.hasOwnProperty.call(prompt, 'system_prompt')
    let injectable
    if (hasSystemPromptKey) {
      injectable = prompt.system_prompt !== true || explicitSet.has(identifier) || isAbsolute
    } else if (mode === COMPILE_MODE.TAVERN) {
      // 严格照搬酒馆：只有 `system_prompt === false` 才收进 userRelativePrompts。
      injectable = false
      noteDivergence('missing-system-prompt-key', `tavern 模式下条目 ${identifier} 缺 system_prompt 键，按酒馆判据丢弃`)
    } else {
      // DIVERGENCE: missing-system-prompt-key — 缺键时保守注入，酒馆严格 === false 会丢
      injectable = true
      noteDivergence('missing-system-prompt-key', `条目 ${identifier} 缺 system_prompt 键，novel 模式保守投放`)
    }
    if (!injectable) {
      record.reason = 'system_prompt_gated'
      entries.push(record)
      continue
    }

    // 角色卡式覆盖：只对 overridablePrompts 生效，且 forbid_overrides !== true
    // （openai.js:1489、1499）。
    let content = typeof prompt.content === 'string' ? prompt.content : ''
    if (Object.prototype.hasOwnProperty.call(promptOverrides, identifier)) {
      if (!overridable.has(identifier)) {
        overrideRecords.push({ identifier, applied: false, reason: 'identifier_not_overridable' })
      } else if (prompt.forbid_overrides === true) {
        overrideRecords.push({ identifier, applied: false, reason: 'forbid_overrides' })
      } else {
        content = String(promptOverrides[identifier] ?? '')
        overrideRecords.push({ identifier, applied: true, reason: 'character_override' })
      }
    }

    if (isMarker) {
      const slotMessages = consumedSlots.has(identifier) || !Array.isArray(slotMap[identifier])
        ? []
        : slotMap[identifier]
      record.action = 'marker'
      if (slotMessages.length === 0) {
        record.reason = consumedSlots.has(identifier) ? 'marker_already_consumed' : 'marker_slot_empty'
        entries.push(record)
        continue
      }
      consumedSlots.add(identifier)
      deliveredSlots.add(identifier)
      record.reason = 'marker_substituted'
      for (const message of slotMessages) {
        /** @type {MessageNode} */
        const node = {
          role: typeof message.role === 'string' && message.role ? message.role : role,
          content: String(message.content ?? ''),
          provenance: {
            id: '', kind: MESSAGE_KIND.MARKER, identifier, zone: '', reason: 'marker_substituted',
            source: { preset_marker: identifier },
          },
        }
        if (typeof message.name === 'string' && message.name) node.name = message.name
        items.push(node)
      }
      entries.push(record)
      continue
    }

    const rendered = render(content)
    if (isAbsolute) {
      record.action = 'injection'
      if (!rendered.trim()) {
        record.reason = 'empty_after_macro_expansion'
        entries.push(record)
        continue
      }
      record.reason = 'absolute_injection'
      absolute.push({
        identifier,
        role,
        rendered,
        depth: intOrNull(prompt.injection_depth) ?? depthDefault.value,
        order: intOrNull(prompt.injection_order) ?? orderDefault.value,
      })
      entries.push(record)
      continue
    }

    if (!rendered.trim()) {
      // 酒馆仍占一个顺序位置，但不产生正文（`{{setvar}}` 这类变量块）。
      record.action = 'skipped'
      record.reason = 'empty_after_macro_expansion'
      entries.push(record)
      continue
    }
    record.action = 'message'
    record.reason = 'preset_text'
    items.push({
      role,
      content: rendered,
      provenance: {
        id: '', kind: MESSAGE_KIND.PRESET, identifier, zone: '', reason: 'preset_text',
        source: {
          preset_block: identifier,
          ...(dependencies ? {constantLocal: dependencies.constant && !rendered.includes('{{')} : {}),
          block_name: String(prompt.name ?? ''),
          system_prompt: prompt.system_prompt === true,
        },
      },
    })
    entries.push(record)
  }

  annotateZones(items)

  // --- 缺 marker 的两种模式行为（第 6.5 节的核心差异） --------------------
  /** @type {Array<Record<string, unknown>>} */
  const droppedSlots = []
  /** @type {Array<Record<string, unknown>>} */
  const fallbackInsertions = []
  for (const [identifier, slotMessages] of Object.entries(slotMap)) {
    if (consumedSlots.has(identifier) || !Array.isArray(slotMessages) || slotMessages.length === 0) continue
    if (mode === COMPILE_MODE.TAVERN) {
      // 酒馆只替换**集合里存在**的标记（openai.js:1480-1482）；不偷偷追加额外上下文。
      droppedSlots.push({ identifier, reason: 'marker_absent_tavern_mode' })
      continue
    }
    // DIVERGENCE: marker-absence-fallback — 标记缺失时兜底投放，酒馆不注入
    noteDivergence('marker-absence-fallback', `槽位 ${identifier} 没有启用标记消费，novel 模式兜底投放到资料区末尾`)
    for (const message of slotMessages) {
      /** @type {MessageNode} */
      const node = {
        role: typeof message.role === 'string' && message.role ? message.role : 'system',
        content: String(message.content ?? ''),
        provenance: {
          id: '', kind: MESSAGE_KIND.FALLBACK, identifier: `material:${identifier}`, zone: 'material',
          reason: 'marker_absent_novel_fallback',
          source: { project_fallback_marker: identifier },
        },
      }
      if (typeof message.name === 'string' && message.name) node.name = message.name
      const at = insertAtZoneEnd(items, 'material', node)
      fallbackInsertions.push({ identifier, index: at })
    }
    deliveredSlots.add(identifier)
  }

  const worldbookAtDepth = Array.isArray(environment.worldbookAtDepth) ? environment.worldbookAtDepth : []
  let asAbsolute=[]
  if (worldbookAtDepth.length > 0) {
    asAbsolute = worldbookAtDepth.map((entry, index) => ({
      identifier: `worldInfoAtDepth:${String(entry.key ?? index)}`,
      role: typeof entry.role === 'string' && entry.role ? entry.role : 'system',
      rendered: String(entry.content ?? ''),
      // 与预设条目走同一条归一（`intOrNull`，见上面的 `injection_depth` / `injection_order`）。
      // 原先用 `Number.isFinite`：数字字符串（`"3"`）被判为非法而静默退回缺省 4，小数
      // （`2.5`）则原样留下、在 `applyAbsoluteInjections` 里永远匹配不上整数下标而丢内容。
      // 世界书条目的 `depth` / `order` 未经归一即可到达这里（`worldbook-activate.js:2539`）。
      depth: intOrNull(entry.depth) ?? 4,
      order: intOrNull(entry.order) ?? 100,
    }))
  }
  // Both channels use the same immutable history coordinates.
  const combined=applyAbsoluteInjections(items,[...absolute,...asAbsolute])
  const stats=entries=>({inserted:new Set(entries.map(e=>JSON.stringify([e.depth,e.order,e.role]))).size,anchor:entries.length?combined.anchor:'none',groups:new Set(entries.map(e=>JSON.stringify([e.depth,e.order]))).size})
  const absoluteInjection=stats(absolute),worldbookAtDepthInjection=stats(asAbsolute)
  if(absolute.length)noteDivergence('injection-depth-granularity','绝对注入锚点 = '+combined.anchor+'，深度按历史区消息条数计数')

  let messages = items
  if (data.squash_system_messages === true) messages = squashSystemMessages(messages, Boolean(dependencies))

  if (unexecutedMacros.length > 0 || randomDraws.length > 0) {
    // DIVERGENCE: stateful-macro-snapshot — 写入宏不执行、随机宏用任务级种子快照
    noteDivergence('stateful-macro-snapshot', '有状态宏使用任务级快照：写入宏不执行、随机宏按 randomSeed 复现')
  }

  assignProvenanceIds(messages)

  // --- 阻塞条件（第 6.4 / 6.5 节） ---------------------------------------
  /** @type {{code: string, reason: string}|null} */
  let blocked = null
  // The format declaration is a claim about whether the Chat Completion path can
  // consume this file at all. Compiling an inapplicable format anyway produced a
  // "successful" envelope with zero messages, which reads as an empty preset
  // rather than an unsupported one — the design document requires the opposite
  // (§6.2: show the specific missing capability instead of implying it works).
  // This is the first gate because an inapplicable format makes every later
  // condition moot.
  const formatDeclaration = describeFormat(format)
  // Desktop supplies the sampler independently for a flat prompt list.
  const desktopList=params.unifiedVolume&&format===SOURCE_FORMAT.PROMPT_MANAGER_FLAT&&Array.isArray(data.prompts)
  if (formatDeclaration.runnable !== true&&!desktopList) {
    blocked = {
      code: 'FORMAT_NOT_RUNNABLE',
      reason: `${formatDeclaration.label}（${format}）当前不可运行：${formatDeclaration.note}`,
    }
  } else if (messages.length === 0) {
    // A format the Chat Completion path *can* consume, that nonetheless assembled
    // nothing. Not a rejection — a bare `system_prompt_template` legitimately has
    // no prompt list — but never silent: the caller has to be able to tell "this
    // preset contributes no messages" from "the compiler dropped them".
    warnings.push(COMPILE_WARNING_CODES.EMPTY_COMPILE_RESULT)
  }
  const requiredSlots = Array.isArray(environment.requiredSlots) ? environment.requiredSlots : []
  const missingRequired = requiredSlots.filter((identifier) => !deliveredSlots.has(identifier))
  if (blocked === null && missingRequired.length > 0) {
    blocked = {
      code: 'REQUIRED_CONTEXT_DROPPED',
      reason: `${mode} 模式下必需槽位未被投放：${missingRequired.join('、')}；第 6.5 节要求此时阻止正式写作启动`,
    }
  }
  const requiredMacros = Array.isArray(environment.requiredMacros) ? environment.requiredMacros : []
  const missingMacros = requiredMacros.filter((name) => unresolvedMacros.includes(String(name).toLowerCase()))
  if (blocked === null && missingMacros.length > 0) {
    blocked = {
      code: 'REQUIRED_MACRO_UNRESOLVED',
      reason: `必需宏未实现：${missingMacros.join('、')}；第 6.4 节要求此时阻塞而不是把宏文本当提示词发出`,
    }
  }

  /** @type {Record<string, number>} */
  const byRole = {}
  for (const message of messages) byRole[message.role] = (byRole[message.role] ?? 0) + 1

  const report = {
    mode,
    sourceFormat: format,
    orderBlockId: selection.blockId,
    orderSelectionReason: selection.reason,
    orderCandidates: selection.candidates,
    entries,
    messages: { count: messages.length, byRole },
    divergences: [...divergences.entries()].map(([id, extras]) => ({
      id,
      registered: Object.prototype.hasOwnProperty.call(DIVERGENCES, id),
      detail: [
        Object.prototype.hasOwnProperty.call(DIVERGENCES, id) ? DIVERGENCES[id][0] : '',
        ...extras,
      ].filter((part) => part !== '').join('；'),
    })),
    droppedSlots,
    fallbackInsertions,
    absoluteInjection,
    worldbookAtDepthInjection,
    unresolvedMacros,
    emptyMacros,
    unexecutedStatefulMacros: unexecutedMacros,
    randomDraws,
    overrides: overrideRecords,
    blocked,
    warnings: [...new Set(warnings)],
  }

  return { mode, messages, report }
}

/**
 * 归一 `mode` 入参。
 *
 * @param {unknown} mode - 原始取值。
 * @returns {string} `novel` 或 `tavern`。
 * @throws {Error} `MODE_UNKNOWN`。
 */
function normalizeMode(mode) {
  if (mode === undefined || mode === null || mode === '') return DEFAULT_MODE
  if (mode === COMPILE_MODE.NOVEL || mode === COMPILE_MODE.TAVERN) return mode
  throw compileError(COMPILE_ERROR_CODES.MODE_UNKNOWN, `未知上下文模式：${String(mode)}（可选 ${COMPILE_MODE.NOVEL} / ${COMPILE_MODE.TAVERN}）`)
}

// --------------------------------------------------------------------------
// 5. 参数解析（第 6.6 节）
// --------------------------------------------------------------------------

/**
 * 生成类型的缺省值（`openai.js:2743` 的 `type`，缺省由调用方传入；酒馆的默认是 `normal`）。
 */
const DEFAULT_GENERATION_TYPE = 'normal'

/**
 * 逐参数的「适用条件」。
 *
 * 不满足条件时该参数**不发送**，并记进 `omitted`，理由取自对应源码位置：
 * - `n`：`n ≤ 1` 或生成类型属于 `noMultiSwipeTypes`（`openai.js:2726-2727`）；
 * - `stream`：`quiet` 类型强制非流式（`openai.js:2724`）；
 * - `seed`：仅 `seed ≥ 0` 时写入（`openai.js:2977`）；
 * - `assistant_prefill`：仅 `type !== "quiet"` 时写入（`openai.js:2816`）。
 *
 * @type {Readonly<Record<string, (context: {value: unknown, generationType: string}) => {ok: boolean, reason: string}>>}
 */
const PARAMETER_CONDITIONS = Object.freeze({
  n: ({ value, generationType }) => {
    if (NO_MULTI_SWIPE_TYPES.includes(generationType)) {
      return { ok: false, reason: `生成类型 ${generationType} 属于 noMultiSwipeTypes，不发送多 swipe 参数（openai.js:2726-2727）` }
    }
    if (!(Number(value) > 1)) {
      return { ok: false, reason: 'n ≤ 1 时不发送多 swipe 参数（openai.js:2726-2727）' }
    }
    return { ok: true, reason: '' }
  },
  stream: ({ generationType }) => (generationType === 'quiet'
    ? { ok: false, reason: 'quiet 类型强制非流式（openai.js:2724）' }
    : { ok: true, reason: '' }),
  // 判据必须落在**已转换**的数值上：`coerceValue` 把一切不可解析的取值（`null`、`true`、
  // `''`、`[]`、`{}`、`"abc"`、`"Infinity"`）都收敛成 `null`，而 `Number(null) === 0`。
  // 原先写 `Number(value) >= 0` 时这条判据对上述全部输入**恒真**，于是 `seed: null`
  // 会被当成合法种子写进请求体（`toWireParameters` 原样发送），与
  // 「仅 seed ≥ 0 时写入（openai.js:2977）」的契约相反。
  seed: ({ value }) => (typeof value === 'number' && value >= 0
    ? { ok: true, reason: '' }
    : { ok: false, reason: 'seed 不是 ≥ 0 的数值时不写入（openai.js:2977）' }),
  assistant_prefill: ({ generationType }) => (generationType === 'quiet'
    ? { ok: false, reason: 'quiet 类型不写入 assistant_prefill（openai.js:2816）' }
    : { ok: true, reason: '' }),
})

/**
 * 后端能力视图（第 6.6 节的「模型连接提供的能力与边界」）。
 *
 * **它不提供取值**——第 6.6 节明确「连接能力是验证条件，不是任意覆盖作者参数的优先值」。
 * 它只回答三件事：某个请求键是否被支持、有没有别名、取值边界在哪。
 *
 * @typedef {object} CapabilityView
 * @property {Set<string>|null} supported - 支持白名单；`null` 表示「全部支持」。
 * @property {Set<string>} unsupported - 明确不支持的名单。
 * @property {Record<string, string>} aliases - 请求键 → 后端实际键名（例如 `max_tokens` → `max_completion_tokens`）。
 * @property {Record<string, {min?: number, max?: number}>} bounds - 取值边界。
 * @property {number|null} contextLimit - 上下文上限。
 * @property {string[]} warnings - 稳定告警码。
 */

/**
 * 由 `connection` 构造能力视图。
 *
 * 判定顺序：
 * 1. `capabilities.supported === '*'` → 全部支持；
 * 2. `capabilities.supported` 是数组 → 白名单；
 * 3. 只有 `capabilities.unsupported` → 除名单外全支持，并记 `CAPABILITY_DENYLIST_ONLY`；
 * 4. 都没有 → 全部支持，并记 `CAPABILITIES_UNKNOWN`（**必须显式声明才能声称过滤有效**）。
 *
 * @param {unknown} connection - 连接描述。
 * @returns {CapabilityView} 能力视图。
 */
function capabilityView(connection) {
  const caps = isPlainObject(connection?.capabilities) ? connection.capabilities : {}
  /** @type {string[]} */
  const warnings = []
  /** @type {Set<string>|null} */
  let supported = null
  /** @type {Set<string>} */
  const unsupported = new Set()

  if (caps.supported === '*') {
    supported = null
  } else if (Array.isArray(caps.supported)) {
    supported = new Set(caps.supported.map((item) => String(item)))
  } else if (Array.isArray(caps.unsupported)) {
    for (const item of caps.unsupported) unsupported.add(String(item))
    warnings.push(COMPILE_WARNING_CODES.CAPABILITY_DENYLIST_ONLY)
  } else {
    warnings.push(COMPILE_WARNING_CODES.CAPABILITIES_UNKNOWN)
  }

  /** @type {Record<string, {min?: number, max?: number}>} */
  const bounds = {}
  if (isPlainObject(caps.bounds)) {
    for (const [key, value] of Object.entries(caps.bounds)) {
      if (isPlainObject(value)) bounds[key] = { min: finiteNumber(value.min) ?? undefined, max: finiteNumber(value.max) ?? undefined }
      else if (Array.isArray(value) && value.length === 2) bounds[key] = { min: finiteNumber(value[0]) ?? undefined, max: finiteNumber(value[1]) ?? undefined }
    }
  }

  const contextLimit = finiteNumber(connection?.contextLimit) ?? finiteNumber(caps.contextLimit)
  return {
    supported,
    unsupported,
    aliases: isPlainObject(caps.aliases) ? { ...caps.aliases } : {},
    bounds,
    contextLimit,
    warnings,
  }
}

/**
 * 某个请求键是否被后端支持。
 *
 * @param {string} key - 请求键名。
 * @param {CapabilityView} caps - 能力视图。
 * @returns {boolean} 支持返回 `true`。
 */
function isSupported(key, caps) {
  if (caps.unsupported.has(key)) return false
  if (caps.supported === null) return true
  return caps.supported.has(key)
}

/**
 * 从修订记录里读**预设层的参数取值**（扁平预设键，即 `settingsToUpdate` 的键）。
 *
 * bundle 的 `prompts` 在 `data` 下面、没有采样键；这里把 `data` 合并进来只是为了让
 * 「同一份数据里既有根级键又有 data 级键」的情况也能取到值，不会凭空造键。
 *
 * @param {unknown} revision - 修订记录。
 * @returns {Record<string, unknown>} 预设键 → 取值。
 */
function presetSamplingValues(revision) {
  if (!isPlainObject(revision) || !isPlainObject(revision.normalized)) return {}
  const normalized = revision.normalized
  /** @type {Record<string, unknown>} */
  const values = { ...normalized }
  if (isPlainObject(normalized.data)) Object.assign(values, normalized.data)
  return values
}

/**
 * 从 `taskKind` 里取任务类型的参数配置。
 *
 * `taskKind` 可以是字符串（只表示任务 id，没有参数）或
 * `{id?, parameters?, required?, generationType?}`。
 *
 * @param {unknown} taskKind - 任务类型。
 * @returns {Record<string, unknown>} 参数取值；没有则空表。
 */
function taskKindValues(taskKind) {
  if (!isPlainObject(taskKind)) return {}
  return isPlainObject(taskKind.parameters) ? taskKind.parameters : {}
}

/**
 * 从 `taskKind` 里取生成类型。
 *
 * @param {unknown} taskKind - 任务类型。
 * @returns {string} 生成类型，缺省 `normal`。
 */
function generationTypeOf(taskKind) {
  if (!isPlainObject(taskKind)) return DEFAULT_GENERATION_TYPE
  const value = taskKind.generationType ?? taskKind.generation_type
  return typeof value === 'string' && value ? value : DEFAULT_GENERATION_TYPE
}

/**
 * 按 `type` 强制转换预设里的取值。
 *
 * JSON 导入的预设经常把数值写成字符串（`"0.8"`），布尔写成 `"true"`。转换发生时会记
 * `VALUE_COERCED`，让调用方知道「这不是预设里逐字节的取值」。
 *
 * @param {unknown} value - 原始取值。
 * @param {string} type - 期望类型。
 * @returns {{value: unknown, coerced: boolean}} 转换结果。
 */
function coerceValue(value, type) {
  if (type === 'number') {
    const number = finiteNumber(value)
    return { value: number, coerced: typeof value !== 'number' }
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return { value, coerced: false }
    if (value === 'true' || value === 1) return { value: true, coerced: true }
    if (value === 'false' || value === 0) return { value: false, coerced: true }
    return { value: pyTruthy(value), coerced: true }
  }
  return { value: value === null || value === undefined ? '' : String(value), coerced: typeof value !== 'string' }
}

/**
 * 按第 6.6 节解析最终请求参数。
 *
 * 解析顺序（**由低到高**）：作品默认 → 任务类型配置 → 选定预设 → 本次明确覆盖。
 * **连接能力不参与取值**，只做三件事：支持性过滤、别名映射、边界夹取。
 *
 * 每个参数返回 `requestedValue` / `effectiveValue` / `source` / `reason`：
 * - `requestedValue`：优先级最高那一层给出的**原始**取值；
 * - `effectiveValue`：经过类型转换与边界夹取后**真正要发送**的取值；
 * - `source`：见 {@link PARAMETER_SOURCE}；
 * - `reason`：中文说明，包含被夹取 / 被转换 / 被省略的原因。
 *
 * 三类输出：
 * - `parameters`：**只含被后端支持且要发送的参数**（键是请求键名）；
 * - `omitted`：不发送的参数及理由（后端不支持、枚举非法、生成类型不适用、缺值）；
 * - `degraded`：发送了但取值被调整的参数。
 *
 * **停止条件**（第 6.6 节「必要参数不支持则停止」）：必要参数
 * （`PARAMETER_SPECS[key].required` 或 `connection.capabilities.required` 或
 * `taskKind.required`）不被支持或没有可用取值时，`ok: false`、`parameters` 为空、
 * `stopped.code` 取 {@link COMPILE_ERROR_CODES} 里的稳定码。**不抛异常**，由调用方决定
 * 是否放弃这次正式写作。
 *
 * **副作用**：无。纯函数。
 *
 * @param {object} [params] - 入参。
 * @param {object} [params.revision] - 修订记录（预设层取值的来源）。
 * @param {object} [params.connection] - 连接描述：`{id?, source?, model?, contextLimit?, capabilities?}`。
 * @param {Record<string, unknown>} [params.overrides] - 本次明确覆盖（请求键 → 取值）。
 * @param {string|object} [params.taskKind] - 任务类型（`{id?, parameters?, required?, generationType?}`）。
 * @param {Record<string, unknown>} [params.projectDefaults] - 作品默认（请求键 → 取值）。
 * @returns {{ok: boolean, generationType: string, parameters: Record<string, object>, omitted: Array<object>, degraded: Array<object>, stopped: {code: string, parameter: string, reason: string}|null, warnings: string[], capabilities: {supported: string, contextLimit: number|null, aliases: Record<string, string>}}} 解析结果。
 * @throws {Error} `INPUT_INVALID`。
 */
export function resolveParameters(params = {}) {
  if (!isPlainObject(params)) {
    throw compileError(COMPILE_ERROR_CODES.INPUT_INVALID, `resolveParameters 需要对象入参（实际 ${typeof params}）`)
  }
  const { revision, connection, overrides, taskKind, projectDefaults } = params
  const caps = capabilityView(connection)
  const generationType = generationTypeOf(taskKind)

  /** @type {Array<{source: string, values: Record<string, unknown>}>} */
  const layers = [
    {
      source: PARAMETER_SOURCE.PROJECT_DEFAULT,
      values: isPlainObject(projectDefaults)
        ? projectDefaults
        : (isPlainObject(connection?.projectDefaults) ? connection.projectDefaults : {}),
    },
    { source: PARAMETER_SOURCE.TASK_KIND, values: taskKindValues(taskKind) },
    { source: PARAMETER_SOURCE.PRESET, values: presetSamplingValues(revision) },
    { source: PARAMETER_SOURCE.OVERRIDE, values: isPlainObject(overrides) ? overrides : {} },
  ]

  /** @type {Set<string>} */
  const required = new Set()
  if (Array.isArray(connection?.capabilities?.required)) {
    for (const key of connection.capabilities.required) required.add(String(key))
  }
  if (isPlainObject(taskKind) && Array.isArray(taskKind.required)) {
    for (const key of taskKind.required) required.add(String(key))
  }
  for (const [key, spec] of Object.entries(PARAMETER_SPECS)) {
    if (spec.required === true) required.add(key)
  }

  /** @type {Record<string, object>} */
  const parameters = {}
  /** @type {Array<Record<string, unknown>>} */
  const omitted = []
  /** @type {Array<Record<string, unknown>>} */
  const degraded = []
  /** @type {{code: string, parameter: string, reason: string}|null} */
  let stopped = null

  for (const [key, spec] of Object.entries(PARAMETER_SPECS)) {
    const isRequired = required.has(key)
    /** @type {{value: unknown, source: string}|null} */
    let candidate = null
    for (const layer of layers) {
      if (Object.hasOwn(layer.values,spec.requestKey)) {
        candidate={value:layer.values[spec.requestKey],source:layer.source}
      } else if (Object.prototype.hasOwnProperty.call(layer.values, spec.presetKey)) {
        candidate = { value: layer.values[spec.presetKey], source: layer.source }
      }
    }
    if (candidate === null) {
      if (isRequired) {
        stopped = stopped ?? {
          code: COMPILE_ERROR_CODES.REQUIRED_PARAMETER_MISSING,
          parameter: key,
          reason: `必要参数 ${key}（预设键 ${spec.presetKey}）在所有层里都没有取值，无法表达请求所需的语义`,
        }
      }
      continue
    }

    const coerced = coerceValue(candidate.value, spec.type)
    const requestedValue = candidate.value
    const effectiveBase = coerced.value
    if(spec.type==='number'&&(!Number.isFinite(effectiveBase)||['max_tokens','n'].includes(key)&&(!Number.isSafeInteger(effectiveBase)||effectiveBase<1))){
      const reason='参数 '+key+' 的数值无效'
      omitted.push({name:key,requestedValue,source:candidate.source,reason})
      if(isRequired)stopped??={code:COMPILE_ERROR_CODES.REQUIRED_PARAMETER_MISSING,parameter:key,reason}
      continue
    }

    if (Array.isArray(spec.enumValues) && !spec.enumValues.includes(String(effectiveBase))) {
      omitted.push({
        name: key, requestedValue, source: candidate.source,
        reason: `取值 ${JSON.stringify(effectiveBase)} 不在枚举 ${spec.enumValues.map((v) => JSON.stringify(v)).join(' / ')} 里（${spec.source}）`,
      })
      if (isRequired) {
        stopped = stopped ?? {
          code: COMPILE_ERROR_CODES.REQUIRED_PARAMETER_MISSING,
          parameter: key,
          reason: `必要参数 ${key} 的取值非法（不在枚举里），无法发送`,
        }
      }
      continue
    }

    const condition = PARAMETER_CONDITIONS[key]
    if (condition !== undefined) {
      const verdict = condition({ value: effectiveBase, generationType })
      if (!verdict.ok) {
        omitted.push({ name: key, requestedValue, source: candidate.source, reason: verdict.reason })
        if (isRequired) {
          stopped = stopped ?? {
            code: COMPILE_ERROR_CODES.REQUIRED_PARAMETER_MISSING,
            parameter: key,
            reason: `必要参数 ${key} 在当前生成类型下不适用：${verdict.reason}`,
          }
        }
        continue
      }
    }

    if (!isSupported(key, caps)) {
      omitted.push({
        name: key, requestedValue, source: candidate.source,
        reason: `后端 ${String(connection?.source ?? connection?.id ?? '（未命名连接）')} 不支持该参数，按第 6.6 节不发送`,
      })
      if (isRequired) {
        stopped = stopped ?? {
          code: COMPILE_ERROR_CODES.REQUIRED_PARAMETER_UNSUPPORTED,
          parameter: key,
          reason: `必要参数 ${key} 不被后端支持；第 6.6 节要求此时停止而不是降级发送`,
        }
      }
      continue
    }

    let effectiveValue = effectiveBase
    let reason = `来自${sourceLabel(candidate.source)}（${spec.source}）`
    if (coerced.coerced) reason += '；已做类型转换'

    const bound = caps.bounds[key]
    if (bound !== undefined && typeof effectiveValue === 'number') {
      const clamped = Math.min(bound.max ?? Infinity, Math.max(bound.min ?? -Infinity, effectiveValue))
      if (bound.min > bound.max || (['max_tokens','n'].includes(key) && (!Number.isSafeInteger(clamped) || clamped < 1))) {
        const reason = `参数 ${key} 的连接范围无效或无法得到有效整数`
        omitted.push({name:key, requestedValue, source:candidate.source, reason})
        if (isRequired) stopped ??= {code:COMPILE_ERROR_CODES.REQUIRED_PARAMETER_UNSUPPORTED, parameter:key, reason}
        continue
      }
      if (clamped !== effectiveValue) {
        degraded.push({
          name: key, effectiveValue: clamped,
          reason: `取值 ${effectiveValue} 超出连接边界 [${bound.min ?? '-∞'}, ${bound.max ?? '+∞'}]，已夹取为 ${clamped}`,
        })
        effectiveValue = clamped
        reason += '；被连接边界夹取'
      }
    }
    if (Array.isArray(spec.uiRange) && typeof effectiveValue === 'number') {
      const [min, max] = spec.uiRange
      if (effectiveValue < min || effectiveValue > max) {
        degraded.push({
          name: key, effectiveValue,
          reason: `取值 ${effectiveValue} 超出预设 UI 声明的范围 [${min}, ${max}]；按酒馆行为原样发送，仅标注`,
        })
      }
    }

    const wireName = typeof caps.aliases[key] === 'string' && caps.aliases[key] !== '' ? caps.aliases[key] : spec.requestKey
    parameters[key] = {
      requestedValue,
      effectiveValue,
      source: candidate.source,
      reason,
      wireName,
      required: isRequired,
      // The valid range the **engine** declares, carried to the caller so a form can
      // show it. §5.4 预设's acceptance is 「参数有效值与来源可追踪」 — the source was
      // already here, and the range was only readable in `preset-compile.js`.
      uiRange: Array.isArray(spec.uiRange) ? spec.uiRange : null,
      adjusted: effectiveValue !== requestedValue || coerced.coerced,
    }
  }

  return {
    ok: stopped === null,
    generationType,
    parameters: stopped === null ? parameters : {},
    omitted,
    degraded,
    stopped,
    warnings: caps.warnings,
    capabilities: {
      supported: caps.supported === null ? 'all' : [...caps.supported].sort().join(','),
      contextLimit: caps.contextLimit,
      aliases: caps.aliases,
    },
  }
}

/**
 * 把参数来源层翻译成中文标签。
 *
 * @param {string} source - 见 {@link PARAMETER_SOURCE}。
 * @returns {string} 中文标签。
 */
function sourceLabel(source) {
  switch (source) {
    case PARAMETER_SOURCE.PROJECT_DEFAULT: return '作品默认'
    case PARAMETER_SOURCE.TASK_KIND: return '任务类型配置'
    case PARAMETER_SOURCE.PRESET: return '选定预设'
    case PARAMETER_SOURCE.OVERRIDE: return '本次明确覆盖'
    default: return String(source)
  }
}

/**
 * 把 `parameters` 转成真正要写进请求体的映射（应用别名）。
 *
 * 第 6.6 节：「不能把所有导入参数直接混入 HTTP body」——本函数只映射**已经通过支持性
 * 过滤**的参数，别名来自连接的能力清单。
 *
 * @param {Record<string, {effectiveValue: unknown, wireName?: string}>} parameters - {@link resolveParameters} 的 `parameters`。
 * @returns {Record<string, unknown>} 请求体映射。
 */
export function toWireParameters(parameters) {
  /** @type {Record<string, unknown>} */
  const body = {}
  if (!isPlainObject(parameters)) return body
  for (const [key, record] of Object.entries(parameters)) {
    if (!isPlainObject(record)) continue
    const wireName = typeof record.wireName === 'string' && record.wireName !== '' ? record.wireName : key
    body[wireName] = record.effectiveValue
  }
  return body
}

// --------------------------------------------------------------------------
// 6. 预算（第 10.2 节）
// --------------------------------------------------------------------------

/**
 * 估算一段文本的 token 数。
 *
 * 提供 `tokenizer.count` 时用它（并把 `exact` 记为 `tokenizer.exact === true`）；否则用
 * {@link TOKEN_ESTIMATOR_ID} 的估算。**估算值不冒充服务端精确计数**（第 10.2 节）。
 *
 * @param {string} text - 文本。
 * @param {{id?: string, count?: (text: string) => number, exact?: boolean}|null} [tokenizer] - tokenizer 描述。
 * @returns {number} token 数（非负整数）。
 */
export function estimateTokens(text, tokenizer = null) {
  const source = typeof text === 'string' ? text : ''
  if (isPlainObject(tokenizer) && typeof tokenizer.count === 'function') {
    const value = Number(tokenizer.count(source))
    return Number.isFinite(value) ? Math.max(0, Math.ceil(value)) : 0
  }
  // 中文提示词若把所有码点统一除以 4，会严重低估输入量。中日韩文字通常比拉丁字符
  // 更密集地占用 tokenizer token，按每字 0.8 token 估算；其余字符仍按每 4 个码点估算。
  // 0.8 是用本机保存的 DeepSeek Flash P0 请求对照校准的通用 fallback，仍不代表精确 tokenizer。
  let cjkCharacters = 0
  let otherCodePoints = 0
  for (let i = 0; i < source.length; i++) {
    const point = source.codePointAt(i)
    if (point > 0xffff) i++
    // Fast paths for common Han characters and ASCII. Use the original
    // Unicode script check for extensions, kana, hangul and mixed text.
    if ((point >= 0x4e00 && point <= 0x9fff) ||
        (point >= 0x80 && CJK_CHARACTER_RE.test(String.fromCodePoint(point)))) cjkCharacters += 1
    else otherCodePoints += 1
  }
  return Math.ceil(cjkCharacters * 0.8 + otherCodePoints / 4)
}

/**
 * tokenizer 描述（进 `budget.tokenizer`，供报告如实标注准确度）。
 *
 * @param {{id?: string, count?: (text: string) => number, exact?: boolean}|null} tokenizer - 入参。
 * @returns {{id: string, exact: boolean, method: string}} 描述。
 */
function tokenizerView(tokenizer) {
  if (isPlainObject(tokenizer) && typeof tokenizer.count === 'function') {
    return {
      id: typeof tokenizer.id === 'string' && tokenizer.id ? tokenizer.id : 'custom',
      exact: tokenizer.exact === true,
      method: tokenizer.exact === true
        ? '调用方提供的 tokenizer（声明为精确）'
        : '调用方提供的 tokenizer（未声明精确，按估算对待）',
    }
  }
  return { id: TOKEN_ESTIMATOR_ID, exact: false, method: TOKEN_ESTIMATOR_METHOD }
}

/**
 * 结算一次编译的预算（第 10.2 节：**预算只结算一次**）。
 *
 * 总约束：
 *
 * ```text
 * 输入消息实际预算 + 输出预留 + 明确记录的模板/推理开销 ≤ 模型上下文上限
 * ```
 *
 * **世界书预算是总输入预算的子额度**：`worldbook.used` 是
 * `worldInfoBefore` / `worldInfoAfter` 两类消息的 token 之和，**已经计入 `inputActual`**，
 * 因此 `worldbook.quota` 只是「世界书最多能占多少输入预算」的上限，**不再从同一个余额里
 * 二次扣减**。`worldbook.countedOnce` 恒为 `true`，并在 `worldbook.note` 里写明这条契约。
 *
 * `breakdown` 逐条给出第 10.2 节要求的「唯一 provenance ID、入选原因、token 和所在消息」。
 *
 * **副作用**：无。纯函数。
 *
 * @param {object} params - 入参。
 * @param {MessageNode[]} params.messages - 消息 AST。
 * @param {number} params.contextLimit - 模型上下文上限（必需）。
 * @param {number} [params.outputReservation] - 输出预留（通常来自 `max_tokens`）。
 * @param {number|{tokens: number, note?: string}} [params.templateOverhead] - 模板/推理等必要开销。
 * @param {number} [params.worldbookBudget] - 世界书子额度；缺省取整个输入预算。
 * @param {{id?: string, count?: (text: string) => number, exact?: boolean}|null} [params.tokenizer] - tokenizer 描述。
 * @returns {object} 预算报告。
 * @throws {Error} `CONTEXT_LIMIT_REQUIRED`（`contextLimit` 不是有限数）。
 */
export function computeBudget(params = {}) {
  if (!isPlainObject(params)) {
    throw compileError(COMPILE_ERROR_CODES.INPUT_INVALID, `computeBudget 需要对象入参（实际 ${typeof params}）`)
  }
  const contextLimit = finiteNumber(params.contextLimit)
  if (contextLimit === null) {
    throw compileError(COMPILE_ERROR_CODES.CONTEXT_LIMIT_REQUIRED, 'computeBudget 需要有限的 contextLimit（第 10.2 节的总约束必须有上限才能结算）')
  }
  const messages = Array.isArray(params.messages) ? params.messages : []
  const outputReservation = Math.max(0, finiteNumber(params.outputReservation) ?? 0)

  let templateOverhead = 0
  let templateNote = '调用方未声明模板/推理开销，按 0 计'
  if (typeof params.templateOverhead === 'number' && Number.isFinite(params.templateOverhead)) {
    templateOverhead = Math.max(0, params.templateOverhead)
    templateNote = '调用方以数值声明的模板/推理开销'
  } else if (isPlainObject(params.templateOverhead)) {
    templateOverhead = Math.max(0, finiteNumber(params.templateOverhead.tokens) ?? 0)
    templateNote = typeof params.templateOverhead.note === 'string' && params.templateOverhead.note
      ? params.templateOverhead.note
      : '调用方以对象声明的模板/推理开销'
  }

  const tokenizer = tokenizerView(params.tokenizer ?? null)
  const inputBudget = contextLimit - outputReservation - templateOverhead

  /** @type {Array<{provenanceId: string, identifier: string, kind: string, zone: string, messageIndex: number, reason: string, tokens: number}>} */
  const breakdown = []
  let inputActual = 0
  let worldbookUsed = 0

  messages.forEach((message, index) => {
    const tokens = estimateTokens(String(message.content ?? ''), params.tokenizer ?? null) + MESSAGE_TOKEN_OVERHEAD
    inputActual += tokens
    const identifier = String(message.provenance?.identifier ?? '')
    const base = identifier.replace(/^material:/, '')
    if (WORLD_INFO_MARKERS.includes(base)) worldbookUsed += tokens
    breakdown.push({
      provenanceId: String(message.provenance?.id ?? ''),
      identifier,
      kind: String(message.provenance?.kind ?? ''),
      zone: String(message.provenance?.zone ?? ''),
      messageIndex: index,
      reason: String(message.provenance?.reason ?? ''),
      tokens,
    })
  })

  const worldbookQuota = Math.max(0, Math.min(finiteNumber(params.worldbookBudget) ?? inputBudget, inputBudget))

  return {
    contextLimit,
    outputReservation,
    templateOverhead,
    templateNote,
    inputBudget,
    inputActual,
    remaining: inputBudget - inputActual,
    withinLimit: inputActual <= inputBudget,
    excess: inputActual > inputBudget ? inputActual - inputBudget : 0,
    messageOverheadPerMessage: MESSAGE_TOKEN_OVERHEAD,
    tokenizer,
    worldbook: {
      quota: worldbookQuota,
      used: worldbookUsed,
      withinQuota: worldbookUsed <= worldbookQuota,
      countedOnce: true,
      note: '世界书 used 已计入 inputActual，不再从同一余额二次扣减（第 10.2 节）',
    },
    breakdown,
  }
}

// --------------------------------------------------------------------------
// 7. Envelope
// --------------------------------------------------------------------------

/**
 * 一次编译的最终产物。
 *
 * `envelopeHash` 证明「预览与发送是同一份编译产物」：同一输入两次编译得到同一个哈希，
 * 输入只要有一处不同（含消息顺序、参数来源、预算明细）哈希就不同。
 *
 * @typedef {object} Envelope
 * @property {MessageNode[]} messages - 消息 AST。
 * @property {Record<string, object>} parameters - 参数记录（见 {@link resolveParameters}）。
 * @property {object} budget - 预算报告（见 {@link computeBudget}）。
 * @property {object} provenance - 溯源：修订、模式、顺序块、差异、宏诊断、阻塞与停止码。
 * @property {string} envelopeHash - 编译产物的 sha256。
 */

/**
 * 计算 envelope 的稳定哈希。
 *
 * 序列化规则：数组保序、对象按键名排序、`undefined` 写成 `null`（见 `stableValue`），
 * 因此哈希只取决于内容而不取决于构造顺序。**不含任何时间戳或随机值**：时间与随机种子
 * 是宏环境的输入，已经体现在 `messages` 里。
 *
 * @param {Envelope} envelope - 编译产物。
 * @returns {string} 小写十六进制 sha256。
 */
export function envelopeHashOf(envelope) {
  const material = isPlainObject(envelope)
    ? {
      messages: envelope.messages,
      parameters: envelope.parameters,
      budget: envelope.budget,
      provenance: envelope.provenance,
    }
    : {}
  return sha256Text(JSON.stringify(stableValue(material)))
}

/**
 * 把预设编译成最终请求（Envelope）。
 *
 * 顺序即第 10.1 节的第 7、8 步：先按选定模式与预设顺序生成消息 AST（含包装、绝对深度与
 * 后处理），再统一计算消息、模板开销与输出预留，生成最终 Envelope 与预算报告。
 *
 * **不抛异常表示可发送**：必要参数不被支持时 `parameters` 为空、`provenance.stopped` 给出
 * 稳定码、`provenance.ok === false`，调用方据此停止正式写作（第 6.6 节）。宏环境里有必需
 * 但未实现的宏、或必需上下文将被丢弃时，`provenance.blocked` 同样给出稳定码
 * （第 6.4 / 6.5 节）。
 *
 * **幂等**：同一输入两次编译得到相同的 `messages` / `parameters` / `budget` / `provenance`
 * 与 `envelopeHash`。要让预览可复现，调用方必须固定宏环境的 `time` 与 `randomSeed`。
 *
 * **副作用**：无。不发起网络请求（因此本模块只声称 C2）。
 *
 * @param {object} params - 入参。
 * @param {object} params.revision - 修订记录。
 * @param {MacroEnvironment} params.environment - 宏环境。
 * @param {'novel'|'tavern'} [params.mode] - 上下文模式；缺省 `novel`。
 * @param {object} [params.connection] - 连接描述（能力、别名、边界、上下文上限）。
 * @param {Record<string, unknown>} [params.overrides] - 本次明确覆盖（请求键 → 取值）。
 * @param {string|object} [params.taskKind] - 任务类型。
 * @param {Record<string, unknown>} [params.projectDefaults] - 作品默认。
 * @param {string|number} [params.characterId] - 显式顺序块 id。
 * @param {string} [params.generationType] - 生成类型；缺省取 `taskKind.generationType`，再缺省 `normal`。
 * @param {Record<string, string>} [params.promptOverrides] - 角色卡式提示词覆盖。
 * @param {number} [params.contextLimit] - 覆盖连接声明的上下文上限。
 * @param {number} [params.outputReservation] - 覆盖输出预留；缺省取 `max_tokens` 的有效值。
 * @param {number|{tokens: number, note?: string}} [params.templateOverhead] - 模板/推理开销。
 * @param {number} [params.worldbookBudget] - 世界书子额度。
 * @param {{id?: string, count?: (text: string) => number, exact?: boolean}|null} [params.tokenizer] - tokenizer 描述。
 * @returns {Envelope} 最终请求。
 * @throws {Error} `INPUT_INVALID` / `REVISION_INVALID` / `BUNDLE_DATA_MISSING` / `MODE_UNKNOWN` / `CONTEXT_LIMIT_REQUIRED`。
 */
export function compileEnvelope(params = {}) {
  if (!isPlainObject(params)) {
    throw compileError(COMPILE_ERROR_CODES.INPUT_INVALID, `compileEnvelope 需要对象入参（实际 ${typeof params}）`)
  }
  const connection = isPlainObject(params.connection) ? params.connection : {}
  const generationType = typeof params.generationType === 'string' && params.generationType
    ? params.generationType
    : generationTypeOf(params.taskKind)

  const compiled = compileMessages({
    unifiedVolume:params.unifiedVolume,macroResult:params.macroResult,
    revision: params.revision,
    environment: params.environment,
    mode: params.mode,
    characterId: params.characterId,
    generationType,
    promptOverrides: params.promptOverrides,
  })

  const resolved = resolveParameters({
    revision: params.revision,
    connection,
    overrides: params.overrides,
    taskKind: params.taskKind,
    projectDefaults: params.projectDefaults,
  })

  const contextLimit = finiteNumber(params.contextLimit) ?? resolved.capabilities.contextLimit
  const outputReservation = finiteNumber(params.outputReservation)
    ?? finiteNumber(resolved.parameters.max_tokens?.effectiveValue)
    ?? 0

  const budget = computeBudget({
    messages: compiled.messages,
    contextLimit,
    outputReservation,
    templateOverhead: params.templateOverhead,
    worldbookBudget: params.worldbookBudget,
    tokenizer: params.tokenizer ?? null,
  })

  const revisionInfo = isPlainObject(params.revision) ? params.revision : {}
  const provenance = {
    ok: resolved.ok && compiled.report.blocked === null,
    mode: compiled.mode,
    generationType,
    characterId: params.characterId === undefined || params.characterId === null ? null : String(params.characterId),
    revisionId: typeof revisionInfo.id === 'string' ? revisionInfo.id : '',
    revisionNumber: Number.isInteger(revisionInfo.revision) ? revisionInfo.revision : null,
    rawHash: typeof revisionInfo.rawHash === 'string' ? revisionInfo.rawHash : '',
    sourceFormat: compiled.report.sourceFormat,
    orderBlockId: compiled.report.orderBlockId,
    orderSelectionReason: compiled.report.orderSelectionReason,
    entries: compiled.report.entries,
    divergences: compiled.report.divergences,
    droppedSlots: compiled.report.droppedSlots,
    fallbackInsertions: compiled.report.fallbackInsertions,
    absoluteInjection: compiled.report.absoluteInjection,
    worldbookAtDepthInjection: compiled.report.worldbookAtDepthInjection,
    unresolvedMacros: compiled.report.unresolvedMacros,
    emptyMacros: compiled.report.emptyMacros,
    unexecutedStatefulMacros: compiled.report.unexecutedStatefulMacros,
    randomDraws: compiled.report.randomDraws,
    overrides: compiled.report.overrides,
    parameterSources: Object.fromEntries(
      Object.entries(resolved.parameters).map(([key, record]) => [key, record.source]),
    ),
    omittedParameters: resolved.omitted,
    degradedParameters: resolved.degraded,
    stopped: resolved.stopped,
    blocked: compiled.report.blocked,
    tokenizer: budget.tokenizer,
    warnings: [...new Set([...compiled.report.warnings, ...resolved.warnings])],
  }

  /** @type {Envelope} */
  const envelope = {
    messages: compiled.messages,
    parameters: resolved.parameters,
    budget,
    provenance,
    envelopeHash: '',
  }
  envelope.envelopeHash = envelopeHashOf(envelope)
  return envelope
}

/**
 * 一次编译的可读摘要（不含正文，可写进生成记录）。
 *
 * @param {Envelope} envelope - {@link compileEnvelope} 的产物。
 * @returns {object} 摘要：模式、消息条数、参数来源、预算占用、阻塞与停止码。
 */
export function summarizeEnvelope(envelope) {
  if (!isPlainObject(envelope)) return {}
  const parameters = isPlainObject(envelope.parameters) ? envelope.parameters : {}
  const budget = isPlainObject(envelope.budget) ? envelope.budget : {}
  const provenance = isPlainObject(envelope.provenance) ? envelope.provenance : {}
  return {
    ok: Boolean(provenance.ok),
    envelopeHash: typeof envelope.envelopeHash === 'string' ? envelope.envelopeHash : '',
    mode: provenance.mode ?? '',
    messages: Array.isArray(envelope.messages) ? envelope.messages.length : 0,
    parameters: Object.keys(parameters).sort(),
    parameterSources: provenance.parameterSources ?? {},
    inputActual: budget.inputActual ?? 0,
    inputBudget: budget.inputBudget ?? 0,
    outputReservation: budget.outputReservation ?? 0,
    withinLimit: Boolean(budget.withinLimit),
    worldbookUsed: budget.worldbook?.used ?? 0,
    worldbookQuota: budget.worldbook?.quota ?? 0,
    divergences: (Array.isArray(provenance.divergences) ? provenance.divergences : []).map((item) => item.id),
    stopped: provenance.stopped ?? null,
    blocked: provenance.blocked ?? null,
  }
}
