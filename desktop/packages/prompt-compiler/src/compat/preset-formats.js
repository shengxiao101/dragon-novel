/**
 * 酒馆预设的**来源格式分类**与**导入校验**。
 *
 * 设计依据：`novel-workshop插件完整设计与实施方案.md` 第 6.2 节要求
 * `source_format` 至少区分 `prompt_manager_bundle`、`openai_api_preset`、
 * `textgen_preset`、`instruct_template`、`system_prompt_template` 五种。本模块
 * 只做**识别 + 校验 + 标注**，不做运行：文本补全侧的预设一律标为不可运行，
 * 见 {@link describeFormat}。
 *
 * 判别依据全部来自冻结的本地酒馆源码（1.18.0），每条判据都在
 * {@link SOURCES} 里给出文件与行号，并在 {@link classifyPreset} 的 `evidence`
 * 里逐条回报，调用方不需要相信本模块的结论，可以自己回源复核。
 *
 * 最容易搞错的一条
 * ----------------
 * **`prompt_manager_bundle` 与 `openai_api_preset` 都可能含 `prompts` 与
 * `prompt_order`**，所以不能凭这两个键识别格式。真正的判据是**包装层**：
 *
 * - Prompt Manager 的导出走 `PromptManager.export()`，固定包成
 *   `{version, type, data}`（`public/scripts/PromptManager.js:1793-1812`，`version`
 *   取值 `configuration.version`，即 1，见 `:328`；`type` 取值 `'full'` / `'character'`，
 *   见 `:653` 与 `:671`）；导入侧同样按这个 controlObj 校验
 *   （`:1833-1840` + `:1877-1893`）。所以 bundle 的 `prompts` / `prompt_order`
 *   在 **`data` 下面**，根上只有三个键。
 * - OpenAI（Chat Completion）预设导出走 `getChatCompletionPreset()`，它是
 *   **扁平**对象——把 `settingsToUpdate` 的每一项按设置键名直接写在根上
 *   （`public/scripts/openai.js:4477-4483` 收集，`:4775-4785` 导出）。而
 *   `settingsToUpdate` 里恰好就有 `prompts` 与 `prompt_order`
 *   （`public/scripts/openai.js:369-370`）。所以 API 预设的 `prompts` / `prompt_order`
 *   在 **根上**，并且与采样键（`temperature`、`top_p` …，`:300-303`）平级。
 *
 * 因此判据是「键出现在哪一层」而不是「有没有这个键」。
 *
 * 已验证与源码一致 / 有意加固的两点
 * ----------------------------------
 * 1. `validateObject`（{@link validateObject}）的语义与 `PromptManager.js:1877-1893`
 *    逐行对齐，用同一份样例在两处实跑比对过（见报告「实际跑过的命令与结果」）。
 * 2. `data: null` 时源码抛 `TypeError`（不是返回 false），本模块改为返回
 *    `valid:false` + 稳定码 `DATA_NULL`；`data.prompts` 是普通对象时源码
 *    `validateObject` **放行**，本模块保持 `valid:true` 但报 error 级
 *    `DATA_PROMPTS_NOT_ARRAY`（后续 `prompts.length` / `prompts.forEach` 会崩）。
 *    两处都在对应函数的 JSDoc 里写明。
 *
 * 兼容等级
 * --------
 * 本模块达到 **C0（格式兼容）**：文件能识别、原字段保留、不支持项有报告。
 * 它不编辑、不组装、不执行任何预设，因此不涉及 C1/C2/C3。
 *
 * @module compat/preset-formats
 */

import { constantValue, loadCatalog } from './field-catalog.js'

// --------------------------------------------------------------------------
// 判据来源（逐条可回源复核）
// --------------------------------------------------------------------------

/**
 * 判据来源表：键是证据码，值是 `文件:行号`。
 *
 * 行号来自冻结版本 SillyTavern-release 1.18.0，与
 * `assets/compat/preset-prompts.json` 的 `generatedFrom` 同一版本。行号只用于
 * 人工回源，**不参与任何判断逻辑**；逻辑只看键名与类型，因此上游小改动不会
 * 让识别静默失效，但需要复核时以源码为准。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const SOURCES = Object.freeze({
  /** `PromptManager.export()` 把数据包成 `{version, type, data}`。 */
  PM_EXPORT_WRAPPER: 'public/scripts/PromptManager.js:1793-1798',
  /** `configuration.version` 的取值（导出时写入 `version`）。 */
  PM_CONFIG_VERSION: 'public/scripts/PromptManager.js:328',
  /** 全量导出的 `type` 取值 `'full'`。 */
  PM_TYPE_FULL: 'public/scripts/PromptManager.js:648-653',
  /** 角色导出的 `type` 取值 `'character'`。 */
  PM_TYPE_CHARACTER: 'public/scripts/PromptManager.js:665-671',
  /** 导入校验用的 controlObj 字面量。 */
  PM_CONTROL_OBJ: 'public/scripts/PromptManager.js:1833-1840',
  /** `validateObject` 的递归语义（`null` 值放行「键不存在」）。 */
  PM_VALIDATE_OBJECT: 'public/scripts/PromptManager.js:1877-1893',
  /** 导入入口：校验失败即整体拒绝，返回而不写入任何设置。 */
  PM_IMPORT_REJECT: 'public/scripts/PromptManager.js:1842-1845',
  /** 导入时把 `data.prompts` 与现有 prompts 按 identifier 合并。 */
  PM_IMPORT_MERGE: 'public/scripts/PromptManager.js:1847-1849',
  /** `prompt_order` 的可选性：controlObj 里为 `null`。 */
  PM_PROMPT_ORDER_OPTIONAL: 'public/scripts/PromptManager.js:1838',
  /** `type` 的实际分支作用（character 策略下只认 `type === 'character'`）。 */
  PM_TYPE_BRANCH: 'public/scripts/PromptManager.js:1852-1864',
  /** `prompts[].identifier` 的类型声明与赋值。 */
  PM_IDENTIFIER: 'public/scripts/PromptManager.js:183',
  /** 缺失 identifier 时兜底补 uuidv4。 */
  PM_IDENTIFIER_FALLBACK: 'public/scripts/PromptManager.js:1023',
  /** 空 prompts 会被替换为内置默认提示词表。 */
  PM_EMPTY_PROMPTS_DEFAULT: 'public/scripts/PromptManager.js:1018-1020',
  /** 悬空引用（identifier 对不上 prompts）会被剔除。 */
  PM_DANGLING_REFERENCE: 'public/scripts/PromptManager.js:1026-1033',
  /** 顺序块查找：`this.serviceSettings.prompt_order.find(...)`。 */
  PM_ORDER_LOOKUP: 'public/scripts/PromptManager.js:1207-1208',
  /** 顺序块写入：`order: JSON.parse(JSON.stringify(promptOrder))`。 */
  PM_ORDER_WRITE: 'public/scripts/PromptManager.js:1238',
  /** `prompts[].identifier` 缺失时的兜底（`?? getUuidv4()`）。 */
  PM_IDENTIFIER_NULLISH: 'public/scripts/PromptManager.js:1023',
  /** `prompts.length === 0` 的分支。 */
  PM_PROMPTS_LENGTH: 'public/scripts/PromptManager.js:1018',
  /** `prompts.forEach(prompt => prompt && ...)` —— 非对象元素被 falsy 短路。 */
  PM_PROMPTS_FOREACH: 'public/scripts/PromptManager.js:1023',
  /** OpenAI 预设的导出体：`settingsToUpdate` → 扁平 presetBody。 */
  OAI_PRESET_BODY: 'public/scripts/openai.js:4477-4483',
  /** OpenAI 预设的导出文件名与落盘。 */
  OAI_PRESET_EXPORT: 'public/scripts/openai.js:4782-4785',
  /** `settingsToUpdate` 的键名表（根上的扁平键）。 */
  OAI_SETTINGS_TO_UPDATE: 'public/scripts/openai.js:298-401',
  /** 根上的 `prompts` / `prompt_order` 两个键。 */
  OAI_PROMPTS_KEYS: 'public/scripts/openai.js:369-370',
  /** 采样键 `temperature` / `top_p` / `top_k`。 */
  OAI_SAMPLING_KEYS: 'public/scripts/openai.js:300-304',
  /** `default_settings` 里 chat completion 的默认采样值。 */
  OAI_DEFAULT_SETTINGS: 'public/scripts/openai.js:403-424',
  /** OpenAI 预设导入：`data.name` 取文件名，随后整体保存。 */
  PM_MANAGER_IMPORT: 'public/scripts/preset-manager.js:1114-1122',
  /** instruct 模板的特征字段判定。 */
  PM_INSTRUCT_DETECT: 'public/scripts/preset-manager.js:209-212',
  /** Context Template 的 name / story_string 特征字段。 */
  PM_CONTEXT_DETECT: 'public/scripts/preset-manager.js:214-216',
  /** sysprompt 的特征字段判定。 */
  PM_SYSPROMPT_DETECT: 'public/scripts/preset-manager.js:219-222',
  /** 文本补全预设的特征字段判定。 */
  PM_TEXTGEN_DETECT: 'public/scripts/preset-manager.js:224-227',
  /** 文本补全预设的字段表（`temp` / `top_k` / `top_p` / `rep_pen` 等）。 */
  TEXTGEN_SETTINGS: 'public/scripts/textgen-settings.js:144-177',
  /** 文本补全预设数组与名称数组。 */
  TEXTGEN_PRESET_LIST: 'public/scripts/textgen-settings.js:245-246',
  /** 文本补全预设从 settings.json 读入（元素是 JSON 字符串）。 */
  TEXTGEN_LOAD: 'public/scripts/textgen-settings.js:552-555',
  /** instruct 模板的控件 → 属性映射（模板对象的字段全集）。 */
  INSTRUCT_CONTROLS: 'public/scripts/instruct-mode.js:23-48',
  /** instruct 模板列表。 */
  INSTRUCT_PRESETS: 'public/scripts/instruct-mode.js:15',
  /** sysprompt 模板的结构（`name` + `content` + 可选 `post_history`）。 */
  SYSPROMPT_STRUCT: 'public/scripts/sysprompt.js:15,86',
  /** sysprompt 从 settings.json 读入。 */
  SYSPROMPT_LOAD: 'public/scripts/sysprompt.js:50-53',
  /** 酒馆 1.18.0 不存在 `system_prompt` 键（i18n 的 `data-i18n` 属性不算）。 */
  NO_SYSTEM_PROMPT_KEY: 'public/scripts/sysprompt.js:23-44',
})

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/**
 * 五种设计文档要求的来源格式，外加一种必须能表达出来的情况。
 *
 * @type {Readonly<{
 *   PROMPT_MANAGER_BUNDLE: 'prompt_manager_bundle',
 *   PROMPT_MANAGER_FLAT: 'prompt_manager_flat',
 *   OPENAI_API_PRESET: 'openai_api_preset',
 *   TEXTGEN_PRESET: 'textgen_preset',
 *   INSTRUCT_TEMPLATE: 'instruct_template',
 *   CONTEXT_TEMPLATE: 'context_template',
 *   SYSTEM_PROMPT_TEMPLATE: 'system_prompt_template',
 *   UNKNOWN: 'unknown',
 * }>}
 */
export const SOURCE_FORMAT = Object.freeze({
  PROMPT_MANAGER_BUNDLE: 'prompt_manager_bundle',
  PROMPT_MANAGER_FLAT: 'prompt_manager_flat',
  OPENAI_API_PRESET: 'openai_api_preset',
  TEXTGEN_PRESET: 'textgen_preset',
  INSTRUCT_TEMPLATE: 'instruct_template',
  CONTEXT_TEMPLATE: 'context_template',
  SYSTEM_PROMPT_TEMPLATE: 'system_prompt_template',
  UNKNOWN: 'unknown',
})

/** 设计文档要求的五种格式（不含插件新增的根级提示词表与 Context Template）。 */
export const DESIGN_SOURCE_FORMATS = Object.freeze([
  SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE,
  SOURCE_FORMAT.OPENAI_API_PRESET,
  SOURCE_FORMAT.TEXTGEN_PRESET,
  SOURCE_FORMAT.INSTRUCT_TEMPLATE,
  SOURCE_FORMAT.SYSTEM_PROMPT_TEMPLATE,
])

/** 全部可返回的格式取值，含 `unknown` 与插件新增格式。 */
export const ALL_SOURCE_FORMATS = Object.freeze([
  ...DESIGN_SOURCE_FORMATS,
  SOURCE_FORMAT.PROMPT_MANAGER_FLAT,
  SOURCE_FORMAT.CONTEXT_TEMPLATE,
  SOURCE_FORMAT.UNKNOWN,
])

/**
 * 本模块**新增**的格式取值（不在设计文档第 6.2 节的清单里）。
 *
 * `prompt_manager_flat` 表示「根上直接带 `prompts`（+ 可选 `prompt_order`），
 * 但**没有任何** OpenAI chat completion 采样键」。它既不是 bundle（没有
 * `version`/`type`/`data` 包装层），也无法证明是 OpenAI 预设（采样键全部缺失）。
 * 酒馆对这种文件**没有**统一的导入入口：`preset-manager.js` 的 master import
 * 认不出它（`isPossibly*` 全部不匹配，`:209-236`），只有把文件放进
 * `openai` 预设目录、再由 OpenAI 预设导入路径读入才会当作 API 预设
 * （`:1114-1122`）。所以本模块把它单独标出来，让上层决定按哪种语义处理，
 * 而不是硬塞进 `openai_api_preset`。
 * `context_template` 是酒馆 master import 能识别、但原设计清单遗漏的
 * `name` + `story_string` 格式。插件保存原件；文本补全序列尚未实现。
 *
 * @type {Readonly<string[]>}
 */
export const PLUGIN_ADDED_SOURCE_FORMATS = Object.freeze([
  SOURCE_FORMAT.PROMPT_MANAGER_FLAT,
  SOURCE_FORMAT.CONTEXT_TEMPLATE,
])

/** 提示词条目结构（`data.prompts[]` 的元素形状）。 */
export const PROMPT_ENTRY_SHAPE = Object.freeze({
  identifier: 'string',
})

/** 顺序条目结构（`data.prompt_order[].order[]` 的元素形状）。 */
export const PROMPT_ORDER_ENTRY_SHAPE = Object.freeze({
  identifier: 'string',
  enabled: 'boolean',
})

/** 顺序块结构（`data.prompt_order[]` 的元素形状）。 */
export const PROMPT_ORDER_BLOCK_SHAPE = Object.freeze({
  character_id: 'string|number',
  order: 'array',
})

/**
 * 导入校验的 controlObj，逐字复刻 `public/scripts/PromptManager.js:1833-1840`。
 *
 * ```js
 * const controlObj = {
 *     version: 1,
 *     type: '',
 *     data: {
 *         prompts: [],
 *         prompt_order: null,
 *     },
 * };
 * ```
 *
 * `prompt_order: null` 是**语义**上的「可选」标记，不是类型：`validateObject`
 * 在 `:1880` 对 `null` 值放行「键不存在」的情况。见
 * {@link validateObject} 的实现说明。
 *
 * @type {Readonly<Record<string, unknown>>}
 */
export const CONTROL_OBJ = Object.freeze({
  version: 1,
  type: '',
  data: Object.freeze({
    prompts: Object.freeze([]),
    prompt_order: null,
  }),
})

/** `version` 在 controlObj 里的期望类型（`typeof 1`）。 */
export const CONTROL_VERSION_TYPE = typeof CONTROL_OBJ.version

/** `type` 在 controlObj 里的期望类型（`typeof ''`）。 */
export const CONTROL_TYPE_TYPE = typeof CONTROL_OBJ.type

/**
 * 酒馆导出 bundle 时写入的 `type` 取值（`PromptManager.js:653` / `:671`）。
 * @type {Readonly<string[]>}
 */
export const BUNDLE_TYPE_VALUES = Object.freeze(['full', 'character'])

/**
 * OpenAI 预设里用来判定「这是 Chat Completion 预设」的采样键。
 *
 * 取自 `settingsToUpdate`（`openai.js:298-401`）里四个既非模型选择、也非连接
 * 配置的数值型采样键：`temperature`（`:300`）、`frequency_penalty`（`:301`）、
 * `presence_penalty`（`:302`）、`top_p`（`:303`）。任一存在即证明文件来自
 * `getChatCompletionPreset()`。
 *
 * @type {Readonly<string[]>}
 */
export const OPENAI_SAMPLING_KEYS = Object.freeze([
  'temperature',
  'frequency_penalty',
  'presence_penalty',
  'top_p',
])

/**
 * 文本补全预设的四个特征键，逐字取自
 * `preset-manager.js:225`（`['temp', 'top_k', 'top_p', 'rep_pen']`）。
 * @type {Readonly<string[]>}
 */
export const TEXTGEN_PROPS = Object.freeze(['temp', 'top_k', 'top_p', 'rep_pen'])

/**
 * instruct 模板的三个特征键，逐字取自
 * `preset-manager.js:210`（`['name', 'input_sequence', 'output_sequence']`）。
 * @type {Readonly<string[]>}
 */
export const INSTRUCT_PROPS = Object.freeze(['name', 'input_sequence', 'output_sequence'])

/** Context Template 的特征键（preset-manager.js:214-216）。 */
export const CONTEXT_PROPS = Object.freeze(['name', 'story_string'])

/**
 * sysprompt 模板的两个特征键，逐字取自
 * `preset-manager.js:220`（`['name', 'content']`）。
 * @type {Readonly<string[]>}
 */
export const SYSPROMPT_PROPS = Object.freeze(['name', 'content'])

/** 置信度取值。 */
export const CONFIDENCE = Object.freeze({
  HIGH: 'high',
  MEDIUM: 'medium',
  LOW: 'low',
})

/** 置信度的数值映射（便于上层做阈值判断）。 */
export const CONFIDENCE_SCORE = Object.freeze({
  high: 0.95,
  medium: 0.6,
  low: 0.3,
})

/** `validateBundle` 的问题级别。 */
export const ISSUE_LEVEL = Object.freeze({
  /** 校验失败：酒馆会整体拒绝导入（`PromptManager.js:1842-1845`）。 */
  ERROR: 'error',
  /** 酒馆会接受，但内容会被它改写或丢弃，导入方需要知道。 */
  WARNING: 'warning',
  /** 仅为说明，不影响导入。 */
  INFO: 'info',
})

/**
 * 稳定诊断码 → **中文修复建议**（PRE-01）。
 *
 * 为什么要单独一张表：`detail` 说的是"哪条判据不满足、源码在哪一行"，那是给复核用的；
 * 作者要的是"我该改什么"。两者混在一句话里，结果就是 `data.prompts 是普通对象而不是
 * 数组；validateObject 因 typeof 相等会放行，但 sanitizeServiceSettings 的
 * prompts.length（PromptManager.js:1018）…` —— 复核信息很全，作者却不知道该动哪个键。
 *
 * {@link validateBundle} / {@link classifyPreset} 的每条 issue 都会带上
 * `hint`（表里没有该码时为 `null`），调用方不必自己查表。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const PRESET_ISSUE_HINTS = Object.freeze({
  ROOT_NOT_OBJECT: '把文件顶层改成 JSON 对象（酒馆的两个导入入口都只接受对象）',
  VERSION_MISSING: '补上 `version` 键，取酒馆导出的 `configuration.version`（当前是 1）',
  VERSION_NOT_NUMBER: '把 `version` 改成数字（例如 `1`），不要写成字符串 `"1"`',
  TYPE_MISSING: "补上 `type` 键，取 `'full'` 或 `'character'`",
  TYPE_NOT_STRING: '把 `type` 改成字符串（`"full"` 或 `"character"`）',
  DATA_MISSING: '补上 `data` 对象（它要包含 `prompts`，可选 `prompt_order`）',
  DATA_NOT_OBJECT: '把 `data` 改成普通对象（不能是数组、字符串或数字）',
  DATA_NULL: '把 `data: null` 改成对象，至少写成 `{"prompts": [], "prompt_order": null}`',
  DATA_PROMPTS_MISSING: '补上 `data.prompts`，至少写成空数组 `[]`',
  DATA_PROMPTS_NOT_ARRAY: '将 `data.prompts` 改为数组（例如 `[]` 或 `[{ "identifier": "main" }]`）',
  DATA_PROMPT_ORDER_NOT_ARRAY: '将 `data.prompt_order` 改为数组或 `null`（不能是普通对象）',
  UNRECOGNIZED_FORMAT: '确认这是酒馆导出的预设；无法识别时只能按原件保存，不能运行',
  BUNDLE_TYPE_UNKNOWN_VALUE: "把 `type` 改成 `'full'` 或 `'character'`，否则角色顺序策略不会生效",
  PROMPT_ENTRY_NOT_OBJECT: '把 `data.prompts` 里不是对象的元素删掉或改成对象',
  PROMPT_IDENTIFIER_NOT_STRING: '给每个提示词补上字符串 `identifier`，否则 prompt_order 里的引用会变成悬空引用',
  PROMPT_ORDER_BLOCK_NOT_OBJECT: '把 `data.prompt_order` 里不是对象的元素删掉或改成对象',
  PROMPT_ORDER_DANGLING_REFERENCE: '删掉顺序里指向不存在 identifier 的条目，或补上对应的提示词',
  TEXTGEN_NOT_RUNNABLE: '这份文件属于文本补全后端，Chat Completion 路径不读它；需要可运行请改用 Chat Completion 预设导出',
  PLUGIN_ADDED_FORMAT: '补上采样键（temperature / top_p 等）即可作为 OpenAI 预设使用；否则只能原件保存',
})

/**
 * 取某个诊断码的修复建议。
 *
 * @param {string} code - 稳定诊断码。
 * @returns {string|null} 中文建议；没有登记时返回 `null`。
 */
function hintFor(code) {
  return Object.prototype.hasOwnProperty.call(PRESET_ISSUE_HINTS, code)
    ? PRESET_ISSUE_HINTS[code]
    : null
}

// --------------------------------------------------------------------------
// 小工具
// --------------------------------------------------------------------------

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
 * 是否为「数组或 `null`」（`prompt_order` 的两种合法形态）。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 合法返回 `true`。
 */
function isArrayOrNull(value) {
  return value === null || Array.isArray(value)
}

/**
 * 取对象的自有键，非对象返回空数组。
 *
 * @param {unknown} value - 任意值。
 * @returns {string[]} 自有可枚举键名。
 */
function ownKeys(value) {
  return isPlainObject(value) ? Object.keys(value) : []
}

/**
 * 判断对象是否具备全部指定键（对应酒馆的 `props.every(prop => Object.keys(data).includes(prop))`，
 * `preset-manager.js:211` 等）。
 *
 * @param {unknown} data - 待检对象。
 * @param {string[]} props - 特征键名。
 * @returns {boolean} 全部具备返回 `true`。
 */
function hasAllKeys(data, props) {
  if (!isPlainObject(data)) return false
  return props.every((prop) => Object.prototype.hasOwnProperty.call(data, prop))
}

/**
 * 构造一条证据记录。
 *
 * @param {string} code - 稳定证据码（`evidence` 数组里逐条可枚举）。
 * @param {string} detail - 中文说明。
 * @param {string} [source] - `文件:行号`，来自 {@link SOURCES}。
 * @returns {{code: string, detail: string, source: string|null}} 证据记录。
 */
function evidence(code, detail, source = undefined) {
  return { code, detail, source: source ?? null }
}

/**
 * 构造一条校验问题。
 *
 * `hint` 是**修复建议**（{@link PRESET_ISSUE_HINTS}），与 `detail`（判据与源码出处）
 * 分开：`detail` 给复核者，`hint` 给作者。
 *
 * @param {string} code - 稳定诊断码。
 * @param {string} level - 见 {@link ISSUE_LEVEL}。
 * @param {string} detail - 中文说明。
 * @param {string} [source] - `文件:行号`。
 * @returns {{code: string, level: string, detail: string, source: string|null, hint: string|null}} 问题记录。
 */
function issue(code, level, detail, source = undefined) {
  return { code, level, detail, source: source ?? null, hint: hintFor(code) }
}

/**
 * 当前 `version` 的期望取值；优先读字段目录，读不到时回落到 controlObj 的 1。
 *
 * 字段目录缺失或损坏时 `loadCatalog` 会抛错（`field-catalog.js:65-86` 的约定：
 * 这是硬失败，不是静默空结果）。本模块是 C0 识别层，缺目录不应导致预设无法
 * 打开，所以这里捕获并回落，同时由 {@link classifyPreset} 的
 * `issues` 里的 `FIELD_CATALOG_UNAVAILABLE` 说明这一降级。
 *
 * @returns {{value: number|null, degraded: boolean}} 期望版本与是否降级。
 */
function expectedBundleVersion() {
  try {
    const value = constantValue('prompts', 'configuration.version')
    if (typeof value === 'number') return { value, degraded: false }
  } catch {
    return { value: null, degraded: true }
  }
  return { value: CONTROL_OBJ.version, degraded: false }
}

/**
 * 字段目录是否可用（用于在报告里显式标注降级）。
 *
 * @returns {boolean} 可读返回 `true`。
 */
function catalogAvailable() {
  try {
    loadCatalog('prompts')
    return true
  } catch {
    return false
  }
}

// --------------------------------------------------------------------------
// 校验：复刻 PromptManager.validateObject
// --------------------------------------------------------------------------

/**
 * 逐字复刻 `PromptManager.validateObject`（`public/scripts/PromptManager.js:1877-1893`）。
 *
 * 源码语义（JS 原样照抄，含它自己的怪癖）：
 *
 * ```js
 * for (let key in controlObj) {
 *     if (!Object.hasOwn(object, key)) {
 *         if (controlObj[key] === null) continue;   // :1880 可选键
 *         else return false;                        // :1881 必需键缺失
 *     }
 *     if (typeof controlObj[key] === 'object' && controlObj[key] !== null) {
 *         if (typeof object[key] !== 'object') return false;      // :1885
 *         if (!this.validateObject(controlObj[key], object[key])) return false;
 *     } else {
 *         if (typeof object[key] !== typeof controlObj[key]) return false;  // :1888
 *     }
 * }
 * return true;
 * ```
 *
 * 必须照搬、不能「修好」的两处：
 *
 * 1. **`for...in` 会枚举原型链**。这里用 `Object.keys` 替代——controlObj 是
 *    本模块冻结的自有属性字面量，没有原型链上的可枚举属性，两者结果一致，
 *    而且不会因为调用方传入被污染的原型而出错。
 * 2. **`:1888` 是裸 `typeof` 比较**。于是 `prompt_order` 写 `null` 时
 *    `typeof null === 'object'` 与 `typeof null === 'object'` 相等，**通过**；
 *    但 `prompt_order` 写字符串时 `typeof 'x' === 'string' !== 'object'`，
 *    **失败**。`version` 写 `'1'` 同理失败（`typeof '1' !== 'number'`）。
 *    这是酒馆的真实行为，本函数不纠正。
 *
 * 因此本函数返回 `false` 时，酒馆会在 `:1842-1845` 直接拒绝整份文件。
 *
 * **已知行为差异（本模块相对源码的唯一加固）**：`object` 或某一层子对象为 `null`
 * 时，源码的 `Object.hasOwn(null, key)` 会抛 `TypeError: Cannot convert undefined
 * or null to object`——不是「校验失败」而是**崩**（实测：`{version:1, type:'full',
 * data:null}` 在源码实现下抛错）。本函数改为返回 `false`，由
 * {@link validateBundle} 给出稳定码 `DATA_NULL`。对酒馆而言两者都是「这份文件
 * 导入不了」，但本插件拿到的是可报告的诊断而不是未捕获异常。
 *
 * @param {unknown} controlObj - 期望结构，通常是 {@link CONTROL_OBJ}。
 * @param {unknown} object - 待校验的对象。
 * @returns {boolean} 与酒馆一致返回 `true`/`false`；`null` 分支见上方差异说明。
 */
export function validateObject(controlObj, object) {
  if (!isPlainObject(controlObj)) return true
  if (object === null || object === undefined) return false
  for (const key of Object.keys(controlObj)) {
    const expected = controlObj[key]
    if (!Object.prototype.hasOwnProperty.call(object, key)) {
      // PromptManager.js:1879-1882
      if (expected === null) continue
      return false
    }
    const actual = object[key]
    if (typeof expected === 'object' && expected !== null) {
      // PromptManager.js:1884-1886
      if (typeof actual !== 'object') return false
      if (!validateObject(expected, actual)) return false
    } else {
      // PromptManager.js:1887-1889
      if (typeof actual !== typeof expected) return false
    }
  }
  return true
}

/**
 * 校验一个 Prompt Manager 导出包（`prompt_manager_bundle`）。
 *
 * 返回的 `valid` **完全等于**酒馆 `validateObject(CONTROL_OBJ, json)` 的结果
 * （`PromptManager.js:1842`）：`valid === false` 时酒馆直接放弃导入、不做任何
 * 写入。`issues` 里 `level === 'error'` 的条目是 `valid === false` 的**原因分解**，
 * 便于上层显示稳定诊断码而不是一句「导入失败」。
 *
 * 除 `validateObject` 之外还会补一层 `controlObj` 表达不出来的检查（数组形状、
 * 元素结构、悬空引用）。**这些补充检查一律不参与 `valid`**：`valid` 是「酒馆的
 * `validateObject` 会不会放行」这一个问题的答案，掺进别的东西就不再可复核。
 * 补充检查里 `level` 的含义是「放行之后会不会出事」：
 *
 * - `DATA_PROMPTS_NOT_ARRAY` 记 **error**：`validateObject` 只看 `typeof`，
 *   `{prompts: {}}` 因为 `typeof {} === 'object'` 会被放行（`valid: true`），
 *   但后续 `sanitizeServiceSettings` 的 `prompts.length === 0`（`:1018`）与
 *   `prompts.forEach`（`:1023`）都要求数组，导入管线会在这一步崩掉。所以这是
 *   「校验放行、管线必崩」，按 error 报，而 `valid` 仍是 `true`。
 * - 其余（元素缺 identifier、悬空引用、prompts 为空）记 warning/info：酒馆会
 *   改写或丢弃内容，但导入本身成功。
 *
 * **error 级问题决定的是 `classifyPreset().runnable`，不是 `valid`**（PRE-01）：
 * 前者回答"能不能进管线"，后者回答"酒馆会不会放行"。两个问题必须分开答。
 * 每条 issue 还带一个 `hint`（{@link PRESET_ISSUE_HINTS} 里的中文修复建议）。
 *
 * **副作用**：无。不写盘、不改动入参。
 *
 * @param {unknown} json - 解析后的 JSON 值（通常是 `JSON.parse` 的结果）。
 * @returns {{
 *   valid: boolean,
 *   issues: Array<{code: string, level: string, detail: string, source: string|null}>,
 *   summary: {prompts: number, promptOrderBlocks: number, promptOrderEntries: number, type: string|null, version: number|null},
 * }} 校验结果。
 */
export function validateBundle(json) {
  /** @type {Array<{code: string, level: string, detail: string, source: string|null}>} */
  const issues = []
  /** @type {{prompts: number, promptOrderBlocks: number, promptOrderEntries: number, type: string|null, version: number|null}} */
  const summary = {
    prompts: 0,
    promptOrderBlocks: 0,
    promptOrderEntries: 0,
    type: null,
    version: null,
  }

  if (!isPlainObject(json)) {
    issues.push(issue(
      'ROOT_NOT_OBJECT',
      ISSUE_LEVEL.ERROR,
      `导入内容必须是 JSON 对象，实际是 ${json === null ? 'null' : typeof json}`,
      SOURCES.PM_CONTROL_OBJ,
    ))
    return { valid: false, issues, summary }
  }

  // ---- controlObj 直译层（决定 valid） ----
  const hasVersion = Object.prototype.hasOwnProperty.call(json, 'version')
  if (!hasVersion) {
    issues.push(issue(
      'VERSION_MISSING',
      ISSUE_LEVEL.ERROR,
      '缺少 version 键；controlObj 的 version 不是 null，validateObject 会判定失败（PromptManager.js:1880-1881）',
      SOURCES.PM_CONTROL_OBJ,
    ))
  } else if (typeof json.version !== CONTROL_VERSION_TYPE) {
    issues.push(issue(
      'VERSION_NOT_NUMBER',
      ISSUE_LEVEL.ERROR,
      `version 必须是 ${CONTROL_VERSION_TYPE}，实际是 ${typeof json.version}`,
      SOURCES.PM_VALIDATE_OBJECT,
    ))
  } else {
    summary.version = json.version
  }

  const hasType = Object.prototype.hasOwnProperty.call(json, 'type')
  if (!hasType) {
    issues.push(issue(
      'TYPE_MISSING',
      ISSUE_LEVEL.ERROR,
      '缺少 type 键；controlObj 的 type 不是 null，validateObject 会判定失败（PromptManager.js:1880-1881）',
      SOURCES.PM_CONTROL_OBJ,
    ))
  } else if (typeof json.type !== CONTROL_TYPE_TYPE) {
    issues.push(issue(
      'TYPE_NOT_STRING',
      ISSUE_LEVEL.ERROR,
      `type 必须是 ${CONTROL_TYPE_TYPE}，实际是 ${typeof json.type}`,
      SOURCES.PM_VALIDATE_OBJECT,
    ))
  } else {
    summary.type = json.type
  }

  const hasData = Object.prototype.hasOwnProperty.call(json, 'data')
  let data = null
  if (!hasData) {
    issues.push(issue(
      'DATA_MISSING',
      ISSUE_LEVEL.ERROR,
      '缺少 data 键；controlObj 的 data 不是 null，validateObject 会判定失败（PromptManager.js:1880-1881）',
      SOURCES.PM_CONTROL_OBJ,
    ))
  } else if (typeof json.data !== 'object') {
    issues.push(issue(
      'DATA_NOT_OBJECT',
      ISSUE_LEVEL.ERROR,
      `data 必须是 object，实际是 ${typeof json.data}`,
      SOURCES.PM_VALIDATE_OBJECT,
    ))
  } else if (json.data === null) {
    // controlObj.data 是 `{prompts: [], prompt_order: null}` —— 非 null 对象，
    // 所以这里不享受 :1880 的放行；`typeof null === 'object'` 让它通过
    // :1885 的类型比较，但递归时 prompts 一定缺失，仍会失败。
    issues.push(issue(
      'DATA_NULL',
      ISSUE_LEVEL.ERROR,
      'data 为 null；controlObj 的 data 是非 null 对象，递归校验必然因缺少 prompts 失败',
      SOURCES.PM_VALIDATE_OBJECT,
    ))
  } else if (Array.isArray(json.data)) {
    issues.push(issue(
      'DATA_NOT_OBJECT',
      ISSUE_LEVEL.ERROR,
      'data 是数组；controlObj 的 data 是普通对象，validateObject 会判定失败（PromptManager.js:1885）',
      SOURCES.PM_VALIDATE_OBJECT,
    ))
  } else {
    data = json.data
    const hasPrompts = Object.prototype.hasOwnProperty.call(data, 'prompts')
    if (!hasPrompts) {
      issues.push(issue(
        'DATA_PROMPTS_MISSING',
        ISSUE_LEVEL.ERROR,
        'data.prompts 缺失；controlObj 的 prompts 不是 null，validateObject 会判定失败',
        SOURCES.PM_CONTROL_OBJ,
      ))
    } else if (typeof data.prompts !== 'object') {
      issues.push(issue(
        'DATA_PROMPTS_NOT_ARRAY',
        ISSUE_LEVEL.ERROR,
        `data.prompts 必须是 object（数组），实际是 ${typeof data.prompts}`,
        SOURCES.PM_VALIDATE_OBJECT,
      ))
    } else if (!Array.isArray(data.prompts)) {
      // validateObject 会放行（typeof {} === 'object'），但导入管线要求数组。
      issues.push(issue(
        'DATA_PROMPTS_NOT_ARRAY',
        ISSUE_LEVEL.ERROR,
        'data.prompts 是普通对象而不是数组；validateObject 因 typeof 相等会放行，但 sanitizeServiceSettings 的 prompts.length（PromptManager.js:1018）与 prompts.forEach（:1023）都要求数组，导入管线会在这一步崩掉',
        SOURCES.PM_PROMPTS_LENGTH,
      ))
    }

    if (!Object.prototype.hasOwnProperty.call(data, 'prompt_order')) {
      // PromptManager.js:1838 + :1880 —— prompt_order 为 null，键可以不存在。
      // 这不是问题：全局策略下酒馆会用默认顺序补齐（:1014）。
      issues.push(issue(
        'PROMPT_ORDER_OMITTED',
        ISSUE_LEVEL.INFO,
        'data.prompt_order 缺省；controlObj 里它是 null，属可选键，酒馆会改用默认顺序（PromptManager.js:1014）',
        SOURCES.PM_PROMPT_ORDER_OPTIONAL,
      ))
    } else if (data.prompt_order !== null && !Array.isArray(data.prompt_order)) {
      issues.push(issue(
        'DATA_PROMPT_ORDER_NOT_ARRAY',
        ISSUE_LEVEL.ERROR,
        `data.prompt_order 必须是数组或 null，实际是 ${Array.isArray(data.prompt_order) ? 'array' : typeof data.prompt_order}`,
        SOURCES.PM_VALIDATE_OBJECT,
      ))
    }
  }

  // ---- valid：与酒馆同一判据 ----
  const valid = validateObject(CONTROL_OBJ, json)

  // ---- controlObj 表达不出来的补充检查（只影响 issues，不影响 valid） ----
  if (valid && data !== null) {
    issues.push(...inspectBundlePayload(data, summary))
  }

  if (!catalogAvailable()) {
    issues.push(issue(
      'FIELD_CATALOG_UNAVAILABLE',
      ISSUE_LEVEL.WARNING,
      '字段目录 assets/compat/preset-prompts.json 不可读，version 的期望值已回落为 controlObj 字面量 1；本结果处于降级模式',
    ))
  }

  return { valid, issues, summary }
}

/**
 * 对**通过 controlObj 校验**的 `data` 做内容级检查。
 *
 * 这些检查对应酒馆 `sanitizeServiceSettings`（`PromptManager.js:1006-1035`）
 * 与导入合并（`:1847-1849`）会做的事：酒馆会接受文件，但会补 uuid、剔除悬空
 * 引用、或在 prompts 为空时整表替换为内置默认提示词。因此这里只报
 * `warning`/`info`。
 *
 * @param {object} data - 已确认是普通对象的 `data`。
 * @param {{prompts: number, promptOrderBlocks: number, promptOrderEntries: number, type: string|null, version: number|null}} summary - 待填写的摘要。
 * @returns {Array<{code: string, level: string, detail: string, source: string|null}>} 问题列表。
 */
function inspectBundlePayload(data, summary) {
  /** @type {Array<{code: string, level: string, detail: string, source: string|null}>} */
  const issues = []
  const prompts = Array.isArray(data.prompts) ? data.prompts : []
  summary.prompts = prompts.length

  if (prompts.length === 0) {
    issues.push(issue(
      'PROMPTS_EMPTY',
      ISSUE_LEVEL.WARNING,
      'data.prompts 为空数组；酒馆会用内置默认提示词表整表替换（PromptManager.js:1018-1020），导入后内容不等于文件内容',
      SOURCES.PM_EMPTY_PROMPTS_DEFAULT,
    ))
  }

  /** @type {Set<string>} */
  const identifiers = new Set()
  for (let index = 0; index < prompts.length; index += 1) {
    const entry = prompts[index]
    if (!isPlainObject(entry)) {
      issues.push(issue(
        'PROMPT_ENTRY_NOT_OBJECT',
        ISSUE_LEVEL.WARNING,
        `data.prompts[${index}] 不是对象；酒馆在 sanitize 时会把它当作 falsy 跳过（PromptManager.js:1023、1199）`,
        SOURCES.PM_IDENTIFIER_FALLBACK,
      ))
      continue
    }
    const identifier = entry.identifier
    if (typeof identifier !== 'string') {
      issues.push(issue(
        'PROMPT_IDENTIFIER_NOT_STRING',
        ISSUE_LEVEL.WARNING,
        `data.prompts[${index}].identifier 不是字符串（实际 ${identifier === null ? 'null' : typeof identifier}）；酒馆会补一个 uuidv4，于是 prompt_order 里对它的引用会变成悬空引用（PromptManager.js:1023）`,
        SOURCES.PM_IDENTIFIER_FALLBACK,
      ))
      continue
    }
    identifiers.add(identifier)
  }

  const blocks = Array.isArray(data.prompt_order) ? data.prompt_order : []
  summary.promptOrderBlocks = blocks.length
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex]
    if (!isPlainObject(block)) {
      issues.push(issue(
        'PROMPT_ORDER_BLOCK_NOT_OBJECT',
        ISSUE_LEVEL.WARNING,
        `data.prompt_order[${blockIndex}] 不是对象；getPromptOrderForCharacter 会跳过它（PromptManager.js:1207-1208）`,
        SOURCES.PM_ORDER_LOOKUP,
      ))
      continue
    }
    const entries = Array.isArray(block.order) ? block.order : []
    summary.promptOrderEntries += entries.length
    for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
      const entry = entries[entryIndex]
      if (!isPlainObject(entry)) continue
      if (typeof entry.identifier !== 'string') continue
      if (!identifiers.has(entry.identifier)) {
        issues.push(issue(
          'PROMPT_ORDER_DANGLING_REFERENCE',
          ISSUE_LEVEL.WARNING,
          `data.prompt_order[${blockIndex}].order[${entryIndex}].identifier = ${JSON.stringify(entry.identifier)} 在 data.prompts 里不存在；酒馆 sanitize 会剔除这条悬空引用（PromptManager.js:1026-1033）`,
          SOURCES.PM_DANGLING_REFERENCE,
        ))
      }
    }
  }

  return issues
}

// --------------------------------------------------------------------------
// 分类
// --------------------------------------------------------------------------

/**
 * 一次预设分类的完整结果。
 *
 * 键序固定，便于快照比对。
 *
 * @typedef {object} PresetClassification
 * @property {string} sourceFormat - 见 {@link SOURCE_FORMAT}。
 * @property {string} confidence - 见 {@link CONFIDENCE}。
 * @property {number} confidenceScore - `0`–`1`，见 {@link CONFIDENCE_SCORE}。
 * @property {Array<{code: string, detail: string, source: string|null}>} evidence - 判据逐条回报。
 * @property {boolean} chatCompletion - 是否可按 Chat Completion 路径使用。
 * @property {boolean} recognizable - 格式名是否被识别（`unknown` 为 `false`）。
 * @property {boolean} importable - 能否导入并原样保存（顶层是 JSON 对象）。
 * @property {boolean} runnable - 是否可运行：格式可跑 **且** 酒馆校验没拒绝 **且** 没有 error 级问题。
 * @property {boolean|null} sourceValid - 酒馆 `validateObject(CONTROL_OBJ, json)` 的原始结论；非 bundle 格式为 `null`。
 * @property {Array<{code: string, hint: string|null}>} repairHints - 阻断运行的错误码与修复建议。
 * @property {string} capability - 兼容等级说明，本模块固定为 C0。
 * @property {string[]} topLevelKeys - 根上的自有键名（便于上层展示）。
 * @property {Array<{code: string, level: string, detail: string, source: string|null, hint: string|null}>} issues - 问题列表。
 */

/**
 * 判定一份预设的**来源格式**。
 *
 * 判据顺序与依据（每一步都写进 `evidence`）：
 *
 * 1. **`prompt_manager_bundle`** — 根上同时具备 `version`(number) / `type`(string) /
 *    `data`(object)。包装层来自 `PromptManager.export()`（`PromptManager.js:1793-1798`）。
 *    只要包装层成立就判为 bundle：`data` 的内容问题交给 {@link validateBundle}，
 *    分类不做二次判断（否则一份 `data` 写坏的 bundle 会被误报成别的格式）。
 * 2. **`instruct_template`** — 具备 `name` + `input_sequence` + `output_sequence`
 *    （`preset-manager.js:209-212`，逐字）。
 * 3. **`context_template`** — 具备 `name` + `story_string`（`preset-manager.js:214-216`）。
 * 4. **`system_prompt_template`** — 具备 `name` + `content`（`preset-manager.js:219-222`）。
 *    排在 instruct 之后，与酒馆 master import 的判定顺序一致（`:252` 先 instruct，
 *    `:264` 后 sysprompt）。
 * 5. **`textgen_preset`** — 具备 `temp` + `top_k` + `top_p` + `rep_pen`
 *    （`preset-manager.js:224-227`，逐字）。
 * 6. **`openai_api_preset`** — 根上存在 `prompts`，**且**根上存在至少一个
 *    {@link OPENAI_SAMPLING_KEYS} 里的采样键。扁平体来自
 *    `getChatCompletionPreset()`（`openai.js:4477-4483`），采样键来自
 *    `settingsToUpdate`（`:300-303`）。
 * 7. **`prompt_manager_flat`** — 根上有 `prompts`（数组）但没有采样键。这是
 *    **插件新增**的取值，理由见 {@link PLUGIN_ADDED_SOURCE_FORMATS}。
 * 8. 否则 `unknown`，`confidence: low`。
 *
 * **副作用**：无。不读盘（除字段目录的常量查询）、不写盘、不改动入参。
 *
 * @param {unknown} json - 解析后的 JSON 值。
 * @returns {PresetClassification} 分类结果。
 */
export function classifyPreset(json) {
  /** @type {Array<{code: string, detail: string, source: string|null}>} */
  const evidenceList = []
  /** @type {Array<{code: string, level: string, detail: string, source: string|null}>} */
  const issues = []
  const topLevelKeys = ownKeys(json)

  if (!isPlainObject(json)) {
    evidenceList.push(evidence(
      'ROOT_NOT_OBJECT',
      `顶层不是 JSON 对象（${json === null ? 'null' : typeof json}），酒馆的两个导入入口都只接受对象`,
      SOURCES.PM_MANAGER_IMPORT,
    ))
    issues.push(issue(
      'ROOT_NOT_OBJECT',
      ISSUE_LEVEL.ERROR,
      '顶层不是 JSON 对象，无法识别格式',
      SOURCES.PM_MANAGER_IMPORT,
    ))
    return buildResult({
      sourceFormat: SOURCE_FORMAT.UNKNOWN,
      confidence: CONFIDENCE.LOW,
      evidenceList,
      chatCompletion: false,
      formatRunnable: false,
      importable: false,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 1. Prompt Manager bundle：看包装层，不看 prompts 是否存在 ----
  const wrapperKeys = ['version', 'type', 'data']
  const wrapperPresent = wrapperKeys.filter((key) => Object.prototype.hasOwnProperty.call(json, key))
  if (wrapperPresent.length === wrapperKeys.length
    && typeof json.version === 'number'
    && typeof json.type === 'string'
    && isPlainObject(json.data)) {
    evidenceList.push(evidence(
      'BUNDLE_WRAPPER_PRESENT',
      '根上同时具备 version(number) / type(string) / data(object) 三个键，是 PromptManager.export() 的包装层',
      SOURCES.PM_EXPORT_WRAPPER,
    ))
    evidenceList.push(evidence(
      'BUNDLE_TYPE_VALUE',
      `type = ${JSON.stringify(json.type)}；酒馆导出只写 'full' 或 'character'`,
      SOURCES.PM_TYPE_FULL,
    ))
    if (json.type !== 'full' && json.type !== 'character') {
      issues.push(issue(
        'BUNDLE_TYPE_UNKNOWN_VALUE',
        ISSUE_LEVEL.WARNING,
        `type = ${JSON.stringify(json.type)} 不是酒馆导出过的取值（'full' / 'character'）；character 顺序策略下只有 type === 'character' 才会导入 prompt_order（PromptManager.js:1857-1861）`,
        SOURCES.PM_TYPE_BRANCH,
      ))
    }
    const expected = expectedBundleVersion()
    if (expected.value !== null && json.version !== expected.value) {
      issues.push(issue(
        'BUNDLE_VERSION_UNEXPECTED',
        ISSUE_LEVEL.INFO,
        `version = ${json.version}，而酒馆导出时写的是 configuration.version = ${expected.value}`,
        SOURCES.PM_CONFIG_VERSION,
      ))
    }
    if (expected.degraded) {
      issues.push(issue(
        'FIELD_CATALOG_UNAVAILABLE',
        ISSUE_LEVEL.WARNING,
        '字段目录不可读，version 的期望值已回落为 controlObj 字面量 1；本结果处于降级模式',
      ))
    }
    const validation = validateBundle(json)
    for (const item of validation.issues) {
      if (item.level !== ISSUE_LEVEL.INFO) issues.push(item)
    }
    evidenceList.push(evidence(
      'BUNDLE_VALIDATION',
      validation.valid
        ? `validateObject(CONTROL_OBJ, json) = true（prompts ${validation.summary.prompts} 条，顺序块 ${validation.summary.promptOrderBlocks} 个）`
        : `validateObject(CONTROL_OBJ, json) = false；酒馆会在 PromptManager.js:1842-1845 直接拒绝导入`,
      SOURCES.PM_VALIDATE_OBJECT,
    ))
    // bundle 的 prompts / prompt_order 在 data 下面，因此"含 prompts 但没采样键"
    // 这条歧义在这里已经消解；bundle 永远是 bundle。
    //
    // **runnable 不再无条件为 true**：`validation.valid`（酒馆的 validateObject）与
    // "有没有 error 级问题"是两件事，后者才决定管线会不会崩。酒馆会放行的事实
    // 由 `sourceValid` 单独表达。
    return buildResult({
      sourceFormat: SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE,
      confidence: validation.valid ? CONFIDENCE.HIGH : CONFIDENCE.MEDIUM,
      evidenceList,
      chatCompletion: true,
      formatRunnable: true,
      importable: true,
      sourceValid: validation.valid,
      topLevelKeys,
      issues,
    })
  }

  // ---- 2. instruct 模板（preset-manager.js:209-212） ----
  if (hasAllKeys(json, INSTRUCT_PROPS)) {
    evidenceList.push(evidence(
      'INSTRUCT_PROPS_PRESENT',
      `具备 name / input_sequence / output_sequence 三个键（${INSTRUCT_PROPS.join(' / ')}），与 PresetManager.isPossiblyInstructData 的特征字段一致`,
      SOURCES.PM_INSTRUCT_DETECT,
    ))
    if (Object.prototype.hasOwnProperty.call(json, 'system_prompt')) {
      issues.push(issue(
        'SYSTEM_PROMPT_KEY_PRESENT',
        ISSUE_LEVEL.INFO,
        '存在 system_prompt 键；酒馆 1.18.0 已把它从 instruct 模板迁出到独立的 System Prompt 预设（sysprompt.js:23-44），此键在保存时会被删除',
        SOURCES.NO_SYSTEM_PROMPT_KEY,
      ))
    }
    issues.push(issue(
      'INSTRUCT_NOT_RUNNABLE', ISSUE_LEVEL.WARNING,
      'Instruct 模板需要消息序列格式化；本插件当前的 Chat Completion 管线只保留字段，不执行这些分隔符',
      SOURCES.PM_INSTRUCT_DETECT,
    ))
    return buildResult({
      sourceFormat: SOURCE_FORMAT.INSTRUCT_TEMPLATE,
      confidence: CONFIDENCE.HIGH,
      evidenceList,
      chatCompletion: true,
      formatRunnable: false,
      importable: true,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 3. Context Template（preset-manager.js:214-216） ----
  if (hasAllKeys(json, CONTEXT_PROPS)) {
    evidenceList.push(evidence(
      'CONTEXT_STORY_STRING_PRESENT',
      '具备 name / story_string 两个键，与酒馆 Context Template 的导入判据一致',
      SOURCES.PM_CONTEXT_DETECT,
    ))
    issues.push(issue(
      'CONTEXT_NOT_RUNNABLE', ISSUE_LEVEL.WARNING,
      'Context Template 的 story_string 属于文本补全格式化；本插件保留原件，但不能在 Chat Completion 中等价执行',
      SOURCES.PM_CONTEXT_DETECT,
    ))
    return buildResult({
      sourceFormat: SOURCE_FORMAT.CONTEXT_TEMPLATE,
      confidence: CONFIDENCE.HIGH,
      evidenceList,
      chatCompletion: false,
      formatRunnable: false,
      importable: true,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 3. system prompt 模板（preset-manager.js:219-222） ----
  if (hasAllKeys(json, SYSPROMPT_PROPS)) {
    evidenceList.push(evidence(
      'SYSPROMPT_PROPS_PRESENT',
      '具备 name / content 两个键，与 PresetManager.isPossiblySystemPromptData 的特征字段一致',
      SOURCES.PM_SYSPROMPT_DETECT,
    ))
    if (typeof json.content !== 'string') {
      issues.push(issue(
        'SYSPROMPT_CONTENT_NOT_STRING',
        ISSUE_LEVEL.WARNING,
        `content 不是字符串（实际 ${json.content === null ? 'null' : typeof json.content}）；酒馆读回时会经 String(...) 或 || '' 归一（sysprompt.js:171-172、180）`,
        SOURCES.SYSPROMPT_STRUCT,
      ))
    }
    return buildResult({
      sourceFormat: SOURCE_FORMAT.SYSTEM_PROMPT_TEMPLATE,
      confidence: CONFIDENCE.HIGH,
      evidenceList,
      chatCompletion: true,
      formatRunnable: true,
      importable: true,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 4. 文本补全预设（preset-manager.js:224-227） ----
  if (hasAllKeys(json, TEXTGEN_PROPS)) {
    evidenceList.push(evidence(
      'TEXTGEN_PROPS_PRESENT',
      `具备 temp / top_k / top_p / rep_pen 四个键（${TEXTGEN_PROPS.join(' / ')}），与 PresetManager.isPossiblyTextCompletionData 的特征字段一致`,
      SOURCES.PM_TEXTGEN_DETECT,
    ))
    evidenceList.push(evidence(
      'TEXTGEN_BACKEND_ONLY',
      '这些键属于 textgenerationwebui_settings（textgen-settings.js:144-177），由文本补全后端消费；Chat Completion 路径不读它们',
      SOURCES.TEXTGEN_SETTINGS,
    ))
    issues.push(issue(
      'TEXTGEN_NOT_RUNNABLE',
      ISSUE_LEVEL.WARNING,
      '文本补全预设：本插件只做检测、原件保存与字段查看，不声称可运行（设计文档第 6.2 节）',
      SOURCES.TEXTGEN_PRESET_LIST,
    ))
    return buildResult({
      sourceFormat: SOURCE_FORMAT.TEXTGEN_PRESET,
      confidence: CONFIDENCE.HIGH,
      evidenceList,
      chatCompletion: false,
      formatRunnable: false,
      importable: true,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 5. OpenAI API 预设：扁平体 + 采样键 ----
  const hasPromptsKey = Object.prototype.hasOwnProperty.call(json, 'prompts')
  const samplingHits = OPENAI_SAMPLING_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(json, key))
  if (hasPromptsKey && samplingHits.length > 0) {
    evidenceList.push(evidence(
      'OPENAI_FLAT_BODY',
      `prompts 出现在根上（不是 data.prompts），且与采样键 ${samplingHits.join(' / ')} 平级，符合 getChatCompletionPreset() 的扁平体`,
      SOURCES.OAI_PRESET_BODY,
    ))
    evidenceList.push(evidence(
      'OPENAI_SAMPLING_KEYS',
      `命中采样键 ${samplingHits.join(' / ')}（settingsToUpdate 里的数值型采样项）`,
      SOURCES.OAI_SAMPLING_KEYS,
    ))
    if (Object.prototype.hasOwnProperty.call(json, 'prompt_order')) {
      evidenceList.push(evidence(
        'OPENAI_PROMPT_ORDER_ROOT',
        'prompt_order 也在根上（openai.js:369-370 把它列为 settingsToUpdate 的一项），与 bundle 的 data.prompt_order 分属两层',
        SOURCES.OAI_PROMPTS_KEYS,
      ))
    }
    if (!isArrayOrNull(json.prompts)) {
      issues.push(issue(
        'OPENAI_PROMPTS_NOT_ARRAY',
        ISSUE_LEVEL.WARNING,
        `根上的 prompts 不是数组或 null（实际 ${json.prompts === null ? 'null' : typeof json.prompts}）；Chat Completion 编译路径会按数组使用它`,
        SOURCES.OAI_PROMPTS_KEYS,
      ))
    }
    return buildResult({
      sourceFormat: SOURCE_FORMAT.OPENAI_API_PRESET,
      confidence: CONFIDENCE.HIGH,
      evidenceList,
      chatCompletion: true,
      formatRunnable: true,
      importable: true,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 6. 根上带 prompts、但没有采样键：插件新增取值 ----
  if (hasPromptsKey && Array.isArray(json.prompts)) {
    evidenceList.push(evidence(
      'FLAT_PROMPTS_WITHOUT_SAMPLING',
      `prompts 在根上且是数组，但 ${OPENAI_SAMPLING_KEYS.join(' / ')} 一个都没有；无法证明它是 OpenAI 预设，也不是 bundle`,
      SOURCES.OAI_SETTINGS_TO_UPDATE,
    ))
    issues.push(issue(
      'PLUGIN_ADDED_FORMAT',
      ISSUE_LEVEL.INFO,
      'prompt_manager_flat 是插件新增的格式取值（不在设计文档第 6.2 节清单内）：文件可识别、可原样保存，但缺少 OpenAI 预设的采样键，酒馆没有统一的导入入口',
      SOURCES.PM_MANAGER_IMPORT,
    ))
    return buildResult({
      sourceFormat: SOURCE_FORMAT.PROMPT_MANAGER_FLAT,
      confidence: CONFIDENCE.MEDIUM,
      evidenceList,
      chatCompletion: true,
      formatRunnable: false,
      importable: true,
      sourceValid: null,
      topLevelKeys,
      issues,
    })
  }

  // ---- 7. 无法识别 ----
  evidenceList.push(evidence(
    'NO_KNOWN_SIGNATURE',
    `未命中任何特征：根键为 ${topLevelKeys.length > 0 ? topLevelKeys.join(', ') : '（空对象）'}`,
    SOURCES.PM_MANAGER_IMPORT,
  ))
  issues.push(issue(
    'UNRECOGNIZED_FORMAT',
    ISSUE_LEVEL.ERROR,
    '无法识别为酒馆的任一预设格式；酒馆的 master import 同样会报「No valid sections found in imported data」（preset-manager.js:288-291）',
    SOURCES.PM_MANAGER_IMPORT,
  ))
  return buildResult({
    sourceFormat: SOURCE_FORMAT.UNKNOWN,
    confidence: CONFIDENCE.LOW,
    evidenceList,
    chatCompletion: false,
    formatRunnable: false,
    importable: true,
    sourceValid: null,
    topLevelKeys,
    issues,
  })
}

/**
 * 组装分类结果（固定键序）。
 *
 * ## `runnable` 的契约（PRE-01）
 *
 * `runnable` 表示「**能进入当前编译/运行管线**」，不是「格式名被识别」：
 *
 * ```text
 * runnable = 该格式本身可跑（formatRunnable）
 *          && 酒馆原始校验没有拒绝（sourceValid !== false）
 *          && issues 里没有任何 error 级问题
 * ```
 *
 * 最后一项是这次修复的核心。`data.prompts` 是普通对象时酒馆的 `validateObject` 只看
 * `typeof`、会放行（`sourceValid: true`），但 `sanitizeServiceSettings` 的
 * `prompts.length`（`PromptManager.js:1018`）与 `prompts.forEach`（`:1023`）都要求数组，
 * 导入管线会在下一步崩掉。旧实现把这种 bundle 同时标成"校验放行"和"可运行"，
 * 两个结论互相矛盾。
 *
 * 「酒馆会放行」这一事实**单独由 `sourceValid` 表达**，不复用 `runnable`。
 *
 * @param {object} input - 入参。
 * @param {string} input.sourceFormat - 格式取值。
 * @param {string} input.confidence - 置信度。
 * @param {Array<{code: string, detail: string, source: string|null}>} input.evidenceList - 判据。
 * @param {boolean} input.chatCompletion - 是否可按 Chat Completion 路径使用。
 * @param {boolean} input.formatRunnable - 该**格式**本身是否可跑（文本补全侧一律 `false`）。
 * @param {boolean} input.importable - 能否原件导入/保存（顶层是 JSON 对象）。
 * @param {boolean|null} input.sourceValid - 酒馆 `validateObject` 的结论；非 bundle 格式为 `null`。
 * @param {string[]} input.topLevelKeys - 根键名。
 * @param {Array<{code: string, level: string, detail: string, source: string|null, hint: string|null}>} input.issues - 问题。
 * @returns {PresetClassification} 结果。
 */
function buildResult(input) {
  const issues = input.issues
  const blocking = issues.filter((item) => item.level === ISSUE_LEVEL.ERROR)
  const runnable = input.formatRunnable === true
    && input.sourceValid !== false
    && blocking.length === 0
  return {
    sourceFormat: input.sourceFormat,
    confidence: input.confidence,
    confidenceScore: CONFIDENCE_SCORE[input.confidence] ?? 0,
    evidence: input.evidenceList,
    chatCompletion: input.chatCompletion,
    // 「可识别 / 可导入 / 可运行」三个**分开**的状态：UI 必须分开显示，
    // 不能合成一个绿色兼容标识（第 6.1 节）。
    recognizable: input.sourceFormat !== SOURCE_FORMAT.UNKNOWN,
    importable: input.importable === true,
    runnable,
    // 酒馆原始校验（validateObject(CONTROL_OBJ, json)）的结论；非 bundle 格式为 null。
    sourceValid: input.sourceValid === undefined ? null : input.sourceValid,
    // 阻断运行的原因与修复建议，调用方不抛异常也能显示"该改什么"。
    repairHints: blocking.map((item) => ({ code: item.code, hint: item.hint })),
    capability: 'C0',
    topLevelKeys: input.topLevelKeys,
    issues,
  }
}

// --------------------------------------------------------------------------
// 只读说明
// --------------------------------------------------------------------------

/**
 * 某个格式的只读说明：能不能按 Chat Completion 路径跑、不能跑时原因是什么。
 *
 * 这里是**能力声明**，不是能力实现：本模块只做识别与校验。
 *
 * **三个状态分开给**（PRE-01）：`recognizable`（格式名认得出来）、`importable`
 * （能原件导入保存）、`runnable`（格式本身可进入 Chat Completion 运行管线）。
 * 注意这是**格式级**声明：具体某份文件是否可运行还要看它的 `issues` 与
 * `sourceValid`，见 {@link classifyPreset} 的 `runnable`。
 *
 * @param {string} sourceFormat - 见 {@link SOURCE_FORMAT}。
 * @returns {{sourceFormat: string, label: string, recognizable: boolean, importable: boolean, chatCompletion: boolean, runnable: boolean, note: string}} 说明。
 */
export function describeFormat(sourceFormat) {
  switch (sourceFormat) {
    case SOURCE_FORMAT.PROMPT_MANAGER_BUNDLE:
      return {
        sourceFormat,
        label: 'Prompt Manager 导出包',
        recognizable: true,
        importable: true,
        chatCompletion: true,
        runnable: true,
        note: '含 version/type/data 包装层；data.prompts 与 data.prompt_order 是 Chat Completion 提示词管理器的数据。data.prompts 不是数组时不可运行（管线要求数组）。',
      }
    case SOURCE_FORMAT.OPENAI_API_PRESET:
      return {
        sourceFormat,
        label: 'OpenAI（Chat Completion）设置预设',
        recognizable: true,
        importable: true,
        chatCompletion: true,
        runnable: true,
        note: '扁平体，根上同时有采样键与 prompts / prompt_order；对应酒馆「Chat Completion 预设」下拉。',
      }
    case SOURCE_FORMAT.PROMPT_MANAGER_FLAT:
      return {
        sourceFormat,
        label: '根级提示词表（插件新增取值）',
        recognizable: true,
        importable: true,
        chatCompletion: true,
        runnable: false,
        note: '只有根级 prompts，没有 OpenAI 采样键；可识别与原件保存，但没有采样设置可对齐，酒馆也没有统一导入入口。',
      }
    case SOURCE_FORMAT.INSTRUCT_TEMPLATE:
      return {
        sourceFormat,
        label: 'Instruct 模板',
        recognizable: true,
        importable: true,
        chatCompletion: true,
        runnable: false,
        note: '高级格式化的 Instruct Template；本项目按原文保留，尚未实现消息序列改写，因此不可运行。',
      }
    case SOURCE_FORMAT.CONTEXT_TEMPLATE:
      return {
        sourceFormat,
        label: 'Context Template',
        recognizable: true,
        importable: true,
        chatCompletion: false,
        runnable: false,
        note: '含 story_string 的文本补全模板；可导入保存，但本插件的 Chat Completion 管线不可运行。',
      }
    case SOURCE_FORMAT.SYSTEM_PROMPT_TEMPLATE:
      return {
        sourceFormat,
        label: 'System Prompt 模板',
        recognizable: true,
        importable: true,
        chatCompletion: true,
        runnable: true,
        note: 'name + content（可选 post_history）；Chat Completion 侧由 use_sysprompt 开关决定是否投放。',
      }
    case SOURCE_FORMAT.TEXTGEN_PRESET:
      return {
        sourceFormat,
        label: '文本补全（Text Completion）预设',
        recognizable: true,
        importable: true,
        chatCompletion: false,
        runnable: false,
        note: '只做检测 + 原件保存 + 字段查看，明确标为不可运行；字段属于 textgenerationwebui_settings，Chat Completion 路径不读。',
      }
    default:
      return {
        sourceFormat: SOURCE_FORMAT.UNKNOWN,
        label: '未识别',
        recognizable: false,
        importable: true,
        chatCompletion: false,
        runnable: false,
        note: '未命中任何已知特征；只能原件保存与人工查看。',
      }
  }
}

/**
 * 只做检测：这份文件是不是文本补全侧的东西（需要文本补全后端才能运行）。
 *
 * 与 {@link classifyPreset} 的区别：本函数不区分「API 预设」与「bundle」，只回答
 * 「它属于文本补全侧吗」。文本补全预设存进 `settings.json` 时元素是 JSON 字符串
 * （`textgen-settings.js:552-555` 的 `convertPresets` 逐个 `JSON.parse`），所以这里
 * 也接受字符串输入并先解析一次。
 *
 * @param {unknown} json - 解析后的 JSON 值，或 `settings.json` 里的 JSON 字符串。
 * @returns {{textCompletion: boolean, reason: string, evidence: string[], issues: string[]}} 检测结果。
 */
export function detectTextCompletionPreset(json) {
  /** @type {string[]} */
  const evidenceList = []
  /** @type {string[]} */
  const issues = []
  let value = json

  if (typeof value === 'string') {
    try {
      value = JSON.parse(value)
      evidenceList.push('输入是 JSON 字符串（textgen-settings.js:552-555 的 convertPresets 会把预设元素 JSON.parse 一次）')
    } catch {
      issues.push('TEXTGEN_STRING_NOT_JSON：输入是字符串但不是合法 JSON')
      return { textCompletion: false, reason: 'TEXTGEN_STRING_NOT_JSON', evidence: evidenceList, issues }
    }
  }

  if (!isPlainObject(value)) {
    return { textCompletion: false, reason: 'ROOT_NOT_OBJECT', evidence: evidenceList, issues }
  }

  if (hasAllKeys(value, TEXTGEN_PROPS)) {
    evidenceList.push(`具备 ${TEXTGEN_PROPS.join(' / ')} 四个特征键（preset-manager.js:224-227）`)
    issues.push('TEXTGEN_NOT_RUNNABLE：文本补全预设不可运行，只做检测与原件保存')
    return { textCompletion: true, reason: 'TEXTGEN_PROPS_PRESENT', evidence: evidenceList, issues }
  }

  if (hasAllKeys(value, TEXTGEN_PROPS.slice(0, 3))) {
    issues.push('TEXTGEN_PROPS_PARTIAL：缺 rep_pen，不是酒馆导出的完整文本补全预设')
    return { textCompletion: false, reason: 'TEXTGEN_PROPS_PARTIAL', evidence: evidenceList, issues }
  }

  return { textCompletion: false, reason: 'TEXTGEN_PROPS_ABSENT', evidence: evidenceList, issues }
}

/**
 * 一句话摘要，供 CLI 与兼容报告直接打印。
 *
 * **三个状态分开打印**（PRE-01）：可识别 / 可导入 / 可运行。只打一个"兼容"标识
 * 会让"格式认得出来"被读成"这份文件能跑"，而这两件事在本模块里是不同的结论。
 *
 * @param {PresetClassification} classification - {@link classifyPreset} 的结果。
 * @returns {string} 中文摘要。
 */
export function formatSummary(classification) {
  const described = describeFormat(classification.sourceFormat)
  const state = (value) => (value === true ? '可' : '不可')
  const parts = [
    `${classification.sourceFormat}（${described.label}）`,
    `置信度 ${classification.confidence}`,
    `${state(classification.recognizable)}识别`,
    `${state(classification.importable)}导入`,
    `${state(classification.runnable)}运行`,
    `判据 ${classification.evidence.length} 条`,
  ]
  if (classification.issues.length > 0) parts.push(`问题 ${classification.issues.length} 条`)
  return parts.join('，')
}
