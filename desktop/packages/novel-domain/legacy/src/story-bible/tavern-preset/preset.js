/**
 * 酒馆（SillyTavern）预设解析：类型判别、采样参数、顺序块与提示词块。
 *
 * 与酒馆源码的对齐点
 * ------------------
 * - 类型判别复用 `PresetManager.isPossibly*` 的特征字段逻辑；
 * - 顺序块选择复用 `PromptManager.getPromptOrderForCharacter` +
 *   `promptOrder.dummyId`；**对话补全（openai / chat completion）预设的 dummyId
 *   是 100001**（`public/scripts/openai.js` 里 `promptOrder: { strategy: 'global',
 *   dummyId: 100001 }`），而不是 `PromptManager` 类的默认值 100000。这一条是本模块
 *   与酒馆行为一致、且让 `{{setvar}}`→`{{getvar}}` 链路成立的关键：
 *   `jailbreak` 之类的"变量块"必须排在读取它的 `enhanceDefinitions` 之前；
 * - 提示词块正文按 `{{…}}` 宏**求值**（不是剥离），顺序即酒馆的注入顺序。
 *
 * 确定性边界
 * ----------
 * 预设文件本身是静态 JSON；解析结果只依赖文件内容 + 调用方传入的 {@link MacroScope}。
 * "同一预设 + 同一 scope 逐字节一致"的前提是 **scope 相同**，而 scope 携带
 * `rng_seed` 与 `now`：不固定种子时 `{{random}}` 按酒馆语义取**真随机**，
 * 不固定时钟时时间族宏取**当前时间**。调用方每次求值都要新建 `MacroScope`，
 * 不复用已经求值过的实例。
 *
 * 解析结果里同时保留 `content`（原文，逐字节）与 `rendered`（酒馆求值后的文本），
 * 供审计。
 *
 * 已知行为差异
 * ------------
 * - `defaultPresetsDir` 在四处都不可得时，源实现返回 `Path("")`（其字符串形态是
 *   `"."`，会被 `is_dir()` 判真）；JS 侧按包内既有约定返回**空串**，让调用方的
 *   存在性判断得到 false，不会误把当前目录当成预设目录（与
 *   `novel-maker/src/runtime/preset-adapter.js` 的降级分支逐字一致）。
 * - `PresetError` 的 `{exc}` 片段：源实现是 Python `json.JSONDecodeError` 的文本
 *   （`Expecting value: line 1 column 1 (char 0)`）；JS 侧是 `JSON.parse` 抛出的
 *   原文。前缀 `预设文件无法读取或 JSON 非法：<文件名>: ` 逐字保留。
 *
 * @module story-bible/tavern-preset/preset
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { dumps, parse } from '../../lib/python-json.js'
import { sha256Text } from '../../lib/hashing.js'
import { isSafeRelativePath } from '../../lib/paths.js'
import { MacroScope, evaluateMacros } from './macros.js'

/** 本模块导出的全部名字（对照源实现的 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'DEFAULT_ORDER_ID',
  'REPETITION_PENALTY_MIN',
  'ST_OPENAI_DUMMY_ID',
  'ST_PENALTY_RANGE',
  'ST_PROMPT_MANAGER_DEFAULT_DUMMY_ID',
  'MARKER_IDENTIFIERS',
  'MATERIAL_MARKERS',
  'HISTORY_MARKERS',
  'PresetError',
  'PresetResolution',
  'defaultPresetsDir',
  'detectPresetType',
  'extractPromptBlocks',
  'extractPromptSegments',
  'findPresetFile',
  'presetSamplingFields',
  'resolvePreset',
  'selectPromptOrder',
])

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/** 酒馆对话补全 prompt manager 的 `promptOrder.dummyId`（openai.js）。 */
export const ST_OPENAI_DUMMY_ID = 100001

/** `PromptManager` 类的默认 dummyId；文本补全侧的默认值（PromptManager.js）。 */
export const ST_PROMPT_MANAGER_DEFAULT_DUMMY_ID = 100000

/** 本模块默认使用酒馆对话补全的空顺序块，与 openai.js 的配置一致。 */
export const DEFAULT_ORDER_ID = ST_OPENAI_DUMMY_ID

/** 酒馆运行时填充正文的占位标记（预设里本身没有内容）。 */
export const MARKER_IDENTIFIERS = new Set([
  'worldInfoBefore', 'worldInfoAfter', 'charDescription', 'charPersonality',
  'scenario', 'personaDescription', 'chatHistory', 'dialogueExamples',
  'summary', 'authorsNote', 'vectorsMemory', 'vectorsDataBank', 'smartContext',
])

/**
 * 酒馆**显式逐个投放**的标识符（openai.js:populateChatCompletion）。
 * 这些即使 `system_prompt: true` 也会进 Prompt；其余 `system_prompt: true` 的条目
 * 酒馆**根本不投放**——它只把 `system_prompt === false` 的收进 userRelativePrompts
 * （openai.js:1233-1238），再补上下面这批写死的名字。漏掉这条会导致"预设里勾了、
 * 酒馆不发、本地却发"，凭空多出内容。
 */
export const EXPLICIT_PROMPT_IDENTIFIERS = new Set([
  // 人物与世界信息（openai.js:1203-1209）
  'worldInfoBefore', 'main', 'worldInfoAfter', 'charDescription',
  'charPersonality', 'scenario', 'personaDescription',
  // 固定 system 提示词与顺序尾部的两个（openai.js:1232、1251、1254）
  'nsfw', 'jailbreak', 'enhanceDefinitions', 'bias',
  // 控制侧与相对扩展（openai.js:1215-1220、1277-1283）
  'impersonate', 'quietPrompt', 'groupNudge',
  'summary', 'authorsNote', 'vectorsMemory', 'vectorsDataBank', 'smartContext',
  // 历史与示例（populateChatHistory / populateDialogueExamples）
  'chatHistory', 'dialogueExamples',
])

/** `squash_system_messages` 的排除名单（openai.js:3828）。 */
export const SQUASH_EXCLUDE_IDENTIFIERS = new Set(['newMainChat', 'newChat', 'groupNudge'])

/** 注入位置（PromptManager.js:37 `INJECTION_POSITION`）。 */
export const INJECTION_POSITION_RELATIVE = 0
/** 注入位置（PromptManager.js:37 `INJECTION_POSITION`）。 */
export const INJECTION_POSITION_ABSOLUTE = 1

/** 分区用的标记：资料区（设定/人物/世界观）与历史区（前文/示例）。 */
export const MATERIAL_MARKERS = [
  'worldInfoBefore', 'charDescription', 'charPersonality', 'worldInfoAfter',
  'personaDescription', 'scenario',
]
/** 分区用的标记：历史区。 */
export const HISTORY_MARKERS = ['dialogueExamples', 'chatHistory']

const INSTRUCT_PROPS = ['name', 'input_sequence', 'output_sequence']
const SYSPROMPT_PROPS = ['name', 'content']
const TEXTGEN_PROPS = ['temp', 'top_k', 'top_p', 'rep_pen']
const OPENAI_PROPS = ['temperature', 'top_p']

const PRESET_SUFFIXES = ['.json']
const DEFAULT_NAMES = ['default', 'Default', 'default.json', 'Default.json']

/** 本模块所在目录（用于定位随技能分发的内置预设目录）。 */
const HERE = dirname(fileURLToPath(import.meta.url))

/**
 * 预设文件缺失、JSON 非法或无法解析。
 *
 * 源实现继承 `ValueError`，这里继承 `Error`；`message` 逐字照抄源实现的文案。
 * `novel-maker` 侧的适配层会把本类重新绑定成它的同名公开类型，因此 `instanceof`
 * 始终对得上。
 */
export class PresetError extends Error {
  /**
   * @param {string} message - 中文错误文案（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'PresetError'
  }
}

// --------------------------------------------------------------------------
// Python 语义小工具
// --------------------------------------------------------------------------

/**
 * 是否为映射（Python `isinstance(x, Mapping)` 的近似）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是映射返回 `true`。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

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
 * Python 真值判定（`bool(x)`）。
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
 * Python `repr()` 的等价物（只用于诊断文案里的 `{value!r}`）。
 *
 * 覆盖本模块实际会遇到的取值：`None` / 布尔 / 数值 / 字符串。
 *
 * @param {unknown} value - 任意值。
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
  if (typeof value === 'string') {
    if (value.includes("'") && !value.includes('"')) return `"${value}"`
    return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
  }
  return JSON.stringify(value) ?? String(value)
}

/**
 * Python `str(float)` 的等价物（整数浮点也带 `.0`）。
 * @param {number} value - 数值。
 * @returns {string} 文本形态。
 */
function pyFloatStr(value) {
  if (Number.isNaN(value)) return 'nan'
  if (value === Infinity) return 'inf'
  if (value === -Infinity) return '-inf'
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return `${value}.0`
  return String(value)
}

/**
 * 键是否存在（Python 映射的 `key in mapping`）。
 * @param {object|Map<string, unknown>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {boolean} 存在返回 `true`。
 */
function hasKey(mapping, key) {
  if (mapping instanceof Map) return mapping.has(key)
  return Object.prototype.hasOwnProperty.call(mapping, key)
}

/**
 * 取映射里的值；不存在时返回 `undefined`（对应 `dict.get` 的缺省 `None`）。
 * @param {object|Map<string, unknown>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {unknown} 值。
 */
function getKey(mapping, key) {
  return hasKey(mapping, key) ? (mapping instanceof Map ? mapping.get(key) : mapping[key]) : undefined
}

/**
 * 目录存在性判断（`Path.is_dir()`）。
 * @param {string} target - 目标路径。
 * @returns {boolean} 是目录返回 `true`。
 */
function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * 文件存在性判断（`Path.is_file()`；跟随符号链接）。
 * @param {string} target - 目标路径。
 * @returns {boolean} 是文件返回 `true`。
 */
function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

// --------------------------------------------------------------------------
// 类型判别与采样参数
// --------------------------------------------------------------------------

/**
 * 是否具备全部特征字段（Python `all(prop in data for prop in props)`）。
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {string[]} props - 特征字段名。
 * @returns {boolean} 全部具备返回 `true`。
 */
function hasProps(data, props) {
  return props.every((prop) => hasKey(data, prop))
}

/**
 * 判别预设类型；优先级与酒馆 masterSections 注册顺序一致。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @returns {'instruct'|'sysprompt'|'textgen'|'openai'|null} 类型；无法识别时 `null`。
 */
export function detectPresetType(data) {
  if (hasProps(data, INSTRUCT_PROPS)) return 'instruct'
  if (hasProps(data, SYSPROMPT_PROPS)) return 'sysprompt'
  if (hasProps(data, TEXTGEN_PROPS)) return 'textgen'
  if (hasProps(data, OPENAI_PROPS)) return 'openai'
  return null
}

/**
 * 取有限数值；布尔、空串、非数值字符串与 NaN/±Infinity 一律返回 `null`。
 *
 * @param {unknown} value - 原始取值。
 * @returns {number|null} 有限数值。
 */
function number(value) {
  if (typeof value === 'boolean') return null
  /** @type {number} */
  let result
  if (typeof value === 'number') {
    result = value
  } else if (typeof value === 'string' && value.trim()) {
    result = Number(value.trim())
  } else {
    return null
  }
  // NaN / ±Infinity 必须在这里挡掉：它们能通过所有 `<` / `>` 比较（返回 false），
  // 于是"越界检查"全部失效，非有限值一路进到模型请求里。
  if (!Number.isFinite(result)) return null
  return result
}

// 酒馆 frequency / presence 滑块的取值范围与步长（index.html:719、:732）：
// `min="-2" max="2" step="0.1"`。两者都**允许负数**——负数表示奖励已出现的词。
/** 酒馆 frequency / presence 滑块的合法区间。 */
export const ST_PENALTY_RANGE = [-2.0, 2.0]

// 本地支持的 repetition_penalty 取值下界：旧实现用"小于 0 就丢弃"，这是对的
// （repetition 是乘性惩罚，负数无意义），只有被误用到 frequency/presence 上是错的。
/** repetition 类惩罚的下界。 */
export const REPETITION_PENALTY_MIN = 0.0

/**
 * repetition 类惩罚：负数无意义 → 丢弃。
 *
 * @param {unknown} value - 原始取值。
 * @returns {number|null} 合法取值；丢弃时 `null`。
 */
function normalizePenalty(value) {
  const result = number(value)
  if (result === null || result < REPETITION_PENALTY_MIN) return null
  return result
}

/**
 * frequency / presence 类惩罚：**合法负值原样保留**。
 *
 * 旧实现让 frequency、presence 与 repetition 共用"小于 0 就丢弃"的条件，于是
 * 预设里合法的 `frequency_penalty: -1.1` / `presence_penalty: -0.6` 被静默
 * 丢掉并回落到 0——最终请求与预设指定的不一致。酒馆的这两个控件都允许 -2 ~ 2，
 * 所以负值本来就是合法输入。
 *
 * 超出酒馆范围的值在这里**明确丢弃并给出诊断**，不做静默截断：截断会改掉作者的
 * 意图却不留痕迹。
 *
 * @param {unknown} value - 原始取值。
 * @param {{field: string, diagnostics: string[]}} options - 字段名与诊断收集器。
 * @returns {number|null} 合法取值；丢弃时 `null`。
 */
function normalizeSignedPenalty(value, options) {
  const { field, diagnostics } = options
  const result = number(value)
  if (result === null) {
    if (value !== null && value !== undefined) {
      diagnostics.push(`${field}=${pyRepr(value)} 不是有限数值，已忽略`)
    }
    return null
  }
  const [low, high] = ST_PENALTY_RANGE
  if (!(low <= result && result <= high)) {
    diagnostics.push(`${field}=${pyFloatStr(result)} 超出酒馆取值区间 ${pyFloatStr(low)}~${pyFloatStr(high)}，已忽略`)
    return null
  }
  return result
}

/**
 * 从酒馆预设提取项目支持的采样字段（固定键序，缺省不写入）。
 *
 * `diagnostics` 可选：传入时会在其中追加"某个字段为什么被丢掉"的说明。
 * 没有它就完全无法区分"预设没写这个字段"与"写了但不合法"。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {{diagnostics?: string[]|null}} [options] - 源实现的 keyword-only 参数。
 * @returns {Record<string, number>} 字段名 → 数值（键按码点序）。
 */
export function presetSamplingFields(data, options = {}) {
  const notes = options?.diagnostics ?? []
  /** @type {Record<string, number>} */
  const fields = {}
  const temperature = number(hasKey(data, 'temperature') ? getKey(data, 'temperature') : getKey(data, 'temp'))
  if (temperature !== null) fields.temperature = temperature
  const topP = number(getKey(data, 'top_p'))
  if (topP !== null) fields.top_p = topP
  const maxTokens = number(getKey(data, 'openai_max_tokens'))
  if (maxTokens !== null && maxTokens > 0) fields.max_tokens = maxTokens
  const frequency = normalizeSignedPenalty(getKey(data, 'frequency_penalty'), { field: 'frequency_penalty', diagnostics: notes })
  if (frequency !== null) fields.frequency_penalty = frequency
  const presence = normalizeSignedPenalty(getKey(data, 'presence_penalty'), { field: 'presence_penalty', diagnostics: notes })
  if (presence !== null) fields.presence_penalty = presence
  // OpenAI API presets use `repetition_penalty`; Text Completion presets use
  // `rep_pen`. Prefer the API-standard field if a mixed/exported preset contains both.
  const repetitionValue = hasKey(data, 'repetition_penalty')
    ? getKey(data, 'repetition_penalty')
    : getKey(data, 'rep_pen')
  const repetition = normalizePenalty(repetitionValue)
  if (repetition !== null) fields.repetition_penalty = repetition
  /** @type {Record<string, number>} */
  const sorted = {}
  for (const key of Object.keys(fields).sort()) sorted[key] = fields[key]
  return sorted
}

// --------------------------------------------------------------------------
// 顺序块选择
// --------------------------------------------------------------------------

/**
 * 取整数；布尔与不可解析的取值返回 `null`（对应源实现的 `_as_int`）。
 *
 * @param {unknown} value - 原始取值。
 * @returns {number|null} 整数。
 */
function asInt(value) {
  if (typeof value === 'boolean') return null
  if (Number.isInteger(value)) return value
  if (typeof value === 'string') {
    const text = value.trim()
    if (text !== '' && /^\d+$/.test(text.replace(/^-+/, ''))) {
      const parsed = Number.parseInt(text, 10)
      return Number.isNaN(parsed) ? null : parsed
    }
  }
  return null
}

/**
 * 确定生效的 `prompt_order` 序列，返回 `[orderId, 条目列表]`（源实现返回二元组）。
 *
 * 与酒馆 `PromptManager.getPromptOrderForCharacter` + `promptOrder.dummyId` 对齐：
 *
 * 1. `order_id` 显式指定 → 取该 `character_id` 的顺序块；
 * 2. 未指定 → 取 `character_id == 100001`（酒馆**对话补全**的 dummyId）；
 * 3. 该块缺失 → 取 `prompt_order` 的第一块（酒馆此情形会得到空顺序；本项目保留
 *    兜底以免旧预设静默失效）；
 * 4. `prompt_order` 缺失或非法 → 回退 `prompts` 数组顺序（全部视为启用）。
 *
 * 条目统一规整成 `{"identifier": string, "enabled": boolean}`，顺序即注入顺序。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {{order_id?: number|null}} [options] - 源实现的 keyword-only 参数。
 * @returns {[number|null, Array<{identifier: string, enabled: boolean}>]} 顺序块 id 与条目。
 */
export function selectPromptOrder(data, options = {}) {
  const orderId = options?.order_id ?? null
  const order = getKey(data, 'prompt_order')
  // PromptManager.export() writes a flat entry array, unlike API preset blocks.
  if (Array.isArray(order) && order.length > 0 && order.every(item => isMapping(item)
    && typeof getKey(item, 'identifier') === 'string' && !hasKey(item, 'order'))) {
    return [null, order.filter(item => getKey(item, 'identifier').trim()).map(item => ({
      identifier: getKey(item, 'identifier'),
      enabled: hasKey(item, 'enabled') ? pyTruthy(getKey(item, 'enabled')) : true,
    }))]
  }
  const blocks = Array.isArray(order) ? order.filter((item) => isMapping(item)) : []

  /** @type {object|Map<string, unknown>|null} */
  let chosen = null
  /** @type {number|null} */
  let chosenId = null
  if (orderId !== null && orderId !== undefined) {
    chosen = blocks.find((item) => pyStr(getKey(item, 'character_id')) === pyStr(orderId)) ?? null
    if (chosen !== null) chosenId = orderId
  }
  if (chosen === null) {
    chosen = blocks.find((item) => pyStr(getKey(item, 'character_id')) === pyStr(DEFAULT_ORDER_ID)) ?? null
    if (chosen !== null) {
      chosenId = asInt(getKey(chosen, 'character_id'))
      if (chosenId === null) chosenId = DEFAULT_ORDER_ID
    }
  }
  if (chosen === null && blocks.length > 0) {
    chosen = blocks[0]
    chosenId = asInt(getKey(chosen, 'character_id'))
  }

  /** @type {Array<{identifier: string, enabled: boolean}>} */
  const entries = []
  if (chosen !== null) {
    const rawEntries = getKey(chosen, 'order')
    if (Array.isArray(rawEntries)) {
      for (const item of rawEntries) {
        if (!isMapping(item)) continue
        const identifier = getKey(item, 'identifier')
        if (typeof identifier !== 'string' || !identifier.trim()) continue
        const enabled = hasKey(item, 'enabled') ? getKey(item, 'enabled') : true
        entries.push({ identifier, enabled: pyTruthy(enabled) })
      }
    }
    return [chosenId, entries]
  }

  const prompts = getKey(data, 'prompts')
  if (Array.isArray(prompts)) {
    for (const item of prompts) {
      if (!isMapping(item)) continue
      const identifier = getKey(item, 'identifier')
      if (typeof identifier !== 'string' || !identifier.trim()) continue
      entries.push({ identifier, enabled: true })
    }
  }
  return [null, entries]
}

// --------------------------------------------------------------------------
// 提示词块提取
// --------------------------------------------------------------------------

/**
 * `prompts` 数组按 identifier 建索引（**首次出现**优先）。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @returns {Map<string, object|Map<string, unknown>>} identifier → 条目。
 */
function catalog(data) {
  const prompts = getKey(data, 'prompts')
  /** @type {Map<string, object|Map<string, unknown>>} */
  const result = new Map()
  if (!Array.isArray(prompts)) return result
  for (const item of prompts) {
    if (!isMapping(item)) continue
    const identifier = getKey(item, 'identifier')
    if (typeof identifier === 'string' && identifier.trim() && !result.has(identifier)) {
      result.set(identifier, item)
    }
  }
  return result
}

/**
 * 按生效顺序返回**完整骨架**（含 marker 与求值后为空的块）。
 *
 * 这是"注入位置和酒馆一样"的依据：酒馆 `populateChatCompletion` 按顺序块逐个
 * 投放，标记占位处再由运行时填入正文。因此骨架必须保留：
 *
 * - 启用但求值为空的块（`{{setvar}}` 变量块）——酒馆仍占用一个顺序位置；
 * - `marker: true` 的占位块——酒馆在该位置填入世界书 / 人物 / 前文等运行时内容；
 * - 未引用的 identifier 与 `enabled: false` 的条目——酒馆直接跳过，不占位。
 *
 * 每段返回 `identifier` / `name` / `role` / `kind` / `enabled` / `system_prompt` /
 * `marker` / `injection_position` / `injection_depth` / `injection_order` /
 * `content`（原文）/ `rendered`（求值后）。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {{order_id?: number|null, scope?: MacroScope|null, generation_type?: string}} [options]
 *   源实现的 keyword-only 参数。
 * @returns {Array<Record<string, unknown>>} 顺序骨架。
 */
export function extractPromptSegments(data, options = {}) {
  const { order_id = null, scope = null, generation_type = 'normal' } = options ?? {}
  const items = catalog(data)
  const activeScope = scope !== null && scope !== undefined ? scope : new MacroScope()
  const [, entries] = selectPromptOrder(data, { order_id })
  /** @type {Array<Record<string, unknown>>} */
  const segments = []
  for (const entry of entries) {
    const item = items.get(entry.identifier)
    if (item === undefined) continue // 酒馆：getPromptById 为空 → 不占位
    // 酒馆的 disabled 语义有**两个** main 特例，必须成对理解，只看其中一个会改反：
    //
    // 1. `getPromptCollection`（PromptManager.js:1531-1536）：disabled 的条目不进集合，
    //    但 `main` 例外——它被 clone 一份并把 `content` 清空后放进集合，作为
    //    "相对插入的锚点"（注释原文：Some extensions require main prompt to be present
    //    for relative inserts）。**内容是空的。**
    // 2. `addToChatCompletion`（openai.js:1182）：`… && source !== 'main'` 不去 return，
    //    于是这个**空占位**被加进消息集合；空内容随后在 `getChat()`（openai.js:3739、
    //    4030）被丢弃。
    //
    // 净效果：disabled 的 `main` **不发任何文本**，槽位存在但不产出消息。
    // 因此这里按 enabled 一律跳过是对的——曾误以为"main 无视 enabled 强制投放"，
    // 那会让本地比酒馆多发内容（实测内置预设的 main 是 91 字符的扩写指令）。
    // 本地不需要那个锚点：它是给"相对插入的扩展提示词"用的，本管线没有这类条目。
    if (!entry.enabled) continue // 酒馆：entry.enabled 为假 → 不进集合（main 只进空占位）
    // `injection_trigger`（PromptManager.js:1549-1553 shouldTrigger）：
    // 非空数组且不含当前生成类型 → 该条目本类型下不生效；缺省或空数组恒为真。
    // 酒馆 `getPromptCollection` 把它和 enabled 一起判（:1523），所以这里是同一层。
    // 本管线只有一种生成类型，固定用 `normal`（酒馆的默认，:1517）。
    const trigger = getKey(item, 'injection_trigger')
    if (Array.isArray(trigger) && trigger.length > 0 && !trigger.includes(generation_type)) continue
    const raw = getKey(item, 'content')
    const content = typeof raw === 'string' ? raw : ''
    const marker = pyTruthy(getKey(item, 'marker'))
    let injectionPosition = asInt(getKey(item, 'injection_position'))
    if (injectionPosition === null) injectionPosition = INJECTION_POSITION_RELATIVE
    // 酒馆只把 `system_prompt === false` 的收进 userRelativePrompts，其余靠一份
    // 写死的标识符名单显式投放（openai.js:1233-1251）。两者都不满足的条目
    // 酒馆不会送出，这里也必须丢掉，否则本地会比酒馆多发内容。
    // 绝对注入走单独通道（populationInjectionPrompts），不受这条限制。
    //
    // DIVERGENCE: missing-system-prompt-key — 缺键时保守注入，酒馆严格 === false 会丢
    // 关于「键缺省」：酒馆 `Prompt` 的 `system_prompt` **没有默认值**
    // （PromptManager.js:187），而过滤是严格 `false === prompt.system_prompt`，
    // 所以严格照搬会把"没写这个键"的手写预设整段丢掉——而酒馆界面产出的预设
    // **永远带这个键**（实测 144/144 都有）。静默丢内容是本项目最不想要的失败方式，
    // 因此这里只在**显式** `system_prompt: true` 且标识符未知时才丢：
    // 对任何酒馆产出的预设与酒馆逐字一致，对手写缺键预设则保守注入。
    const injectable = getKey(item, 'system_prompt') !== true
      || EXPLICIT_PROMPT_IDENTIFIERS.has(entry.identifier)
      || injectionPosition === INJECTION_POSITION_ABSOLUTE
    if (!injectable) continue
    const rendered = marker ? '' : evaluateMacros(content, activeScope)
    const name = getKey(item, 'name')
    const role = getKey(item, 'role')
    segments.push({
      identifier: entry.identifier,
      name: typeof name === 'string' ? name : '',
      role: typeof role === 'string' ? role : 'system',
      kind: marker ? 'marker' : (rendered.trim() ? 'text' : 'empty'),
      enabled: true,
      system_prompt: pyTruthy(hasKey(item, 'system_prompt') ? getKey(item, 'system_prompt') : false),
      marker,
      injection_position: injectionPosition,
      injection_depth: asInt(getKey(item, 'injection_depth')) ?? 0,
      injection_order: asInt(getKey(item, 'injection_order')) ?? 100,
      content,
      rendered,
    })
  }
  return segments
}

/**
 * 按生效顺序提取**可注入的文本块**（marker 与求值后为空的块不在此列）。
 *
 * 返回的块同时保留 `content`（原文，供审计）与 `rendered`（酒馆实际送进模型的
 * 文本）。顺序 = 注入顺序，逐字节可复现。
 *
 * **绝对注入（`injection_position: 1`）不在此列**：酒馆 `addToChatCompletion`
 * 对它们直接 return（openai.js:1189-1192），它们只由 `populationInjectionPrompts`
 * 插进历史。若仍返回，调用方会把它们当普通文本块拼进 `preset_content`
 * （无 `prompt_order` 的兜底路径正是这样用的），同一段内容就既进历史又进指令尾部。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {{order_id?: number|null, scope?: MacroScope|null}} [options] - keyword-only 参数。
 * @returns {Array<Record<string, unknown>>} 可注入文本块。
 */
export function extractPromptBlocks(data, options = {}) {
  const { order_id = null, scope = null } = options ?? {}
  return extractPromptSegments(data, { order_id, scope })
    .filter((segment) => segment.kind === 'text'
      && Number(segment.injection_position ?? 0) !== INJECTION_POSITION_ABSOLUTE)
    .map((segment) => ({
      identifier: segment.identifier,
      name: segment.name,
      role: segment.role,
      system_prompt: segment.system_prompt,
      content: segment.content,
      rendered: segment.rendered,
    }))
}

// --------------------------------------------------------------------------
// 文件查找
// --------------------------------------------------------------------------

/**
 * 随技能分发的内置预设目录。
 *
 * 定位方式是**从本模块向上找最近的 `package.json`**，而不是数 `..` 的层数：
 * 同一个模块在源码树（`novel-setting-skill/packages/novel-setting/`）与合并包
 * （`novel-workshop/`）里的深度不同，写死层数会在另一种布局下静默回落成 `''`，
 * 调用方于是拿不到内置预设，而错误现场只是一句「未找到预设」。
 *
 * @returns {string} 内置预设目录；不存在时 `''`。
 */
function bundledPresetsDir() {
  let directory = HERE
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(directory, 'package.json'))) {
      const bundled = join(directory, 'skills', 'novel-setting', 'assets', 'presets')
      return isDirectory(bundled) ? bundled : ''
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return ''
}

/**
 * 返回预设目录（确定性优先级）。
 *
 * 项目约定：story-bible 位于 `<项目根>/story-bible/`。
 *
 * 1. `<root>/story-bible/presets/`（root 是项目根）；
 * 2. `<root>/presets/`（root 已经是 story-bible 目录，兼容直接传）；
 * 3. 设定侧内置 `skills/novel-setting/assets/presets/`（相对本包根）；
 * 4. 都不可得时返回**空串**（调用方按"未启用预设"处理；见模块头的差异说明）。
 *
 * @param {string|null|undefined} [projectRoot=null] - 项目根或 story-bible 目录。
 * @returns {string} 预设目录路径；都不可得时 `''`。
 */
export function defaultPresetsDir(projectRoot = null) {
  if (projectRoot !== null && projectRoot !== undefined) {
    const base = resolve(String(projectRoot))
    for (const candidate of [join(base, 'story-bible', 'presets'), join(base, 'presets')]) {
      if (isDirectory(candidate)) return candidate
    }
  }
  return bundledPresetsDir()
}

/**
 * 预设名是否是一个**普通文件名**（预设目录是平的，名字只能是单个分量）。
 *
 * 为什么必须判：`findPresetFile` 的调用方把名字一路透传上来——`resolvePreset` 的
 * `presetName`、CLI 的 `--preset`、`preset-adapter.findPresetFile` 的 `presetName`。
 * 旧实现直接 `join(directory, requested)`，而 `join` 会**规整** `..`：一个
 * `presetName = "../../secret"` 就能读到预设目录之外任意一个 `.json`，正文与采样参数
 * 一起进提示词（实测 `prompt_content` 拿到的是目录外那个文件的 `main` 正文）。
 *
 * 判定复用 `src/lib/paths.js` 的 `isSafeRelativePath`——那是本包唯一一套"一个字符串
 * 不能命名别的东西"的规则，覆盖 `..` / 绝对路径 / 盘符 / UNC / NTFS ADS（`:`）/
 * 设备名（`NUL`、`CON`…，扩展名被忽略）/ 尾点与尾空格 / Win32 保留字符。
 * 再加一条：预设目录是平的，所以**不允许任何分隔符**。
 *
 * @param {string} name - 候选预设名。
 * @returns {boolean} 是普通文件名返回 `true`。
 */
function isPlainPresetName(name) {
  const normalized = name.replace(/\\/g, '/')
  if (normalized.includes('/')) return false
  return isSafeRelativePath(normalized)
}

/**
 * 按名称或默认名在 presets 目录下定位预设 JSON；不存在返回 `null`。
 *
 * 名字不是普通文件名（上跳 / 绝对路径 / ADS / 设备名 …）时同样返回 `null`：
 * 调用方对 `null` 的既有语义就是"这个预设不存在"，因此拒绝是安全的默认结果，
 * 而不是把盘外文件读进来。
 *
 * @param {string} presetsDir - 预设目录。
 * @param {string|null|undefined} presetName - 预设文件名或主干名；`null` 走默认名。
 * @returns {string|null} 预设文件路径。
 */
export function findPresetFile(presetsDir, presetName) {
  const directory = String(presetsDir)
  if (!isDirectory(directory)) return null
  /** @type {string[]} */
  let files
  try {
    files = readdirSync(directory)
      .filter((name) => PRESET_SUFFIXES.includes(extname(name)))
      .map((name) => join(directory, name))
      .filter((path) => isFile(path))
  } catch {
    return null
  }
  if (presetName) {
    const requested = String(presetName).trim()
    if (!requested) return null
    if (!isPlainPresetName(requested)) return null
    const exact = join(directory, requested.endsWith('.json') ? requested : `${requested}.json`)
    if (isFile(exact)) return exact
    const lowered = requested.toLowerCase()
    for (const path of files) {
      if (basename(path, extname(path)).toLowerCase() === lowered) return path
    }
    return null
  }
  for (const defaultName of DEFAULT_NAMES) {
    const candidate = join(directory, defaultName)
    if (isFile(candidate)) return candidate
    for (const path of files) {
      if (basename(path).toLowerCase() === defaultName.toLowerCase()) return path
    }
  }
  return null
}

// --------------------------------------------------------------------------
// 解析入口
// --------------------------------------------------------------------------

/**
 * 一次预设解析的完整结果；不可变、可审计。
 *
 * 构造参数是源实现的 keyword-only 参数，JS 侧用一个字段对象承载。
 */
export class PresetResolution {
  /**
   * @param {object} [payload] - 字段对象。
   * @param {boolean} [payload.enabled] - 是否启用。
   * @param {string} [payload.preset_file] - 预设文件名。
   * @param {string} [payload.preset_name] - 预设主干名。
   * @param {string} [payload.preset_type] - 判别出的类型。
   * @param {Record<string, number>|null} [payload.sampling] - 采样字段。
   * @param {string[]|null} [payload.sampling_diagnostics] - 采样字段丢弃说明。
   * @param {string} [payload.prompt_content] - 实际送出的提示词正文。
   * @param {string} [payload.explicit_content] - 顶层 `content` 原文。
   * @param {string} [payload.explicit_rendered] - 顶层 `content` 求值后正文。
   * @param {Array<Record<string, unknown>>|null} [payload.prompt_blocks] - 可注入文本块。
   * @param {Array<Record<string, unknown>>|null} [payload.prompt_segments] - 顺序骨架。
   * @param {number|null} [payload.prompt_order_used] - 生效的顺序块 id。
   * @param {Record<string, unknown>|null} [payload.variables] - 变量快照。
   * @param {string} [payload.digest] - 预设内容摘要。
   */
  constructor(payload = {}) {
    const {
      enabled = false,
      preset_file = '',
      preset_name = '',
      preset_type = '',
      sampling = null,
      sampling_diagnostics = null,
      prompt_content = '',
      explicit_content = '',
      explicit_rendered = '',
      prompt_blocks = null,
      prompt_segments = null,
      prompt_order_used = null,
      variables = null,
      digest = '',
    } = payload ?? {}
    this.enabled = enabled
    this.preset_file = preset_file
    this.preset_name = preset_name
    this.preset_type = preset_type
    /** @type {Record<string, number>} */
    this.sampling = { ...(sampling ?? {}) }
    /** @type {string[]} */
    this.sampling_diagnostics = [...(sampling_diagnostics ?? [])]
    this.prompt_content = prompt_content
    // `content` 字段的**原文**与**求值后正文**分开保存：改摘要、改源文件都不行，
    // 审计时既要能看到作者写的是什么，也要能看到实际送出去的文本。
    this.explicit_content = explicit_content
    this.explicit_rendered = explicit_rendered
    /** @type {Array<Record<string, unknown>>} */
    this.prompt_blocks = (prompt_blocks ?? []).map((block) => ({ ...block }))
    /** @type {Array<Record<string, unknown>>} */
    this.prompt_segments = (prompt_segments ?? []).map((segment) => ({ ...segment }))
    this.prompt_order_used = prompt_order_used
    /** @type {Record<string, unknown>} */
    this.variables = { ...(variables ?? {}) }
    this.digest = digest
  }

  /**
   * 字段快照（键序与源实现 `to_dict` 一致）。
   * @returns {Record<string, unknown>} 快照对象。
   */
  toJSON() {
    return {
      enabled: this.enabled,
      preset_file: this.preset_file,
      preset_name: this.preset_name,
      preset_type: this.preset_type,
      sampling: { ...this.sampling },
      sampling_diagnostics: [...this.sampling_diagnostics],
      prompt_content: this.prompt_content,
      explicit_content: this.explicit_content,
      explicit_rendered: this.explicit_rendered,
      prompt_blocks: this.prompt_blocks.map((block) => ({ ...block })),
      prompt_segments: this.prompt_segments.map((segment) => ({ ...segment })),
      prompt_order_used: this.prompt_order_used,
      variables: { ...this.variables },
      digest: this.digest,
    }
  }
}

/**
 * sysprompt 类的 `content` 字段；其余类型为空。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @returns {string} 去空白后的顶层正文。
 */
function contentOf(data) {
  const content = getKey(data, 'content')
  if (typeof content === 'string' && content.trim()) return content.trim()
  return ''
}

/**
 * 预设内容摘要：固定键序 JSON 的 sha256（不含随机，确定性）。
 *
 * 源实现是 `json.dumps(data, ensure_ascii=False, sort_keys=True)`（默认分隔符
 * `", "` / `": "`）；`rawNumbers` 用于把刚读进来的数字字面量原样写回，
 * 避免 `1.0` 被写成 `1` 而摘要漂移。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {Map<number, string>|null} [rawNumbers] - `parse` 记下的数字原文字面量。
 * @returns {string} 十六进制 sha256。
 */
function digest(data, rawNumbers = null) {
  const canonical = dumps(data, { sortKeys: true, rawNumbers })
  return sha256Text(canonical)
}

/**
 * 解析指定（或默认）酒馆预设为项目可消费的结构。
 *
 * `order_id` 用于挑选 `prompt_order` 里的顺序块；缺省用酒馆对话补全的 dummyId
 * （`100001`）。`scope` 提供宏求值所需的变量表、运行时宏映射、`{{pick}}` 的 chat
 * 标识、`{{random}}` 的熵源与时间族宏的时钟；缺省为空作用域（预设内部自洽的
 * `{{setvar}}`→`{{getvar}}` 仍然成立）。
 *
 * 类型无法识别时 `enabled=false` 且不抛错；JSON 非法或读取失败抛 {@link PresetError}。
 *
 * @param {string} presetsDir - 预设目录。
 * @param {string|null} [presetName=null] - 预设文件名或主干名。
 * @param {{order_id?: number|null, scope?: MacroScope|null}} [options] - keyword-only 参数。
 * @returns {PresetResolution} 解析结果。
 * @throws {PresetError} 文件不可读或 JSON 非法，或顶层不是 JSON 对象。
 */
export function resolvePreset(presetsDir, presetName = null, options = {}) {
  const { order_id = null, scope = null } = options ?? {}
  const path = findPresetFile(String(presetsDir), presetName)
  if (path === null) return new PresetResolution({ enabled: false })
  let data
  let rawNumbers = null
  try {
    const raw = readFileSync(path, 'utf8')
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    const parsed = parse(text)
    data = parsed.value
    rawNumbers = parsed.rawNumbers
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new PresetError(`预设文件无法读取或 JSON 非法：${basename(path)}: ${detail}`)
  }
  if (!isMapping(data)) throw new PresetError(`预设必须是 JSON 对象：${basename(path)}`)
  const presetType = detectPresetType(data)
  if (presetType === null) {
    return new PresetResolution({
      enabled: false, preset_file: basename(path), preset_name: basename(path, extname(path)),
    })
  }

  /** @type {string[]} */
  const samplingDiagnostics = []
  const sampling = presetSamplingFields(data, { diagnostics: samplingDiagnostics })
  const activeScope = scope !== null && scope !== undefined ? scope : new MacroScope()
  const segments = extractPromptSegments(data, { order_id, scope: activeScope })
  const blocks = segments
    .filter((segment) => segment.kind === 'text')
    .map((segment) => ({
      identifier: segment.identifier,
      name: segment.name,
      role: segment.role,
      system_prompt: segment.system_prompt,
      content: segment.content,
      rendered: segment.rendered,
    }))
  const orderUsed = resolvedOrderId(data, order_id)
  const explicitContent = contentOf(data)
  // sysprompt 的顶层 `content` 与提示词块**走同一个求值器**，而且一次渲染只求值一次。
  //
  // 旧实现直接把 `content` 原文当 `prompt_content`：`{{user}}` 之类的宏原样进入
  // 请求（实测设定侧 `system_prefix` / `ordered_text` 全为空，写作侧最终 messages
  // 仍含 `{{user}}`），而 `enabled=True` 让"正文已进入输出"这件事看起来是成立的。
  const explicitRendered = explicitContent ? evaluateMacros(explicitContent, activeScope) : ''
  const promptContent = explicitRendered || blocks.map((block) => block.rendered).join('\n\n')
  /** @type {Record<string, string>} */
  const localVars = {}
  for (const key of Object.keys(activeScope.local).sort()) localVars[key] = String(activeScope.local[key])
  /** @type {Record<string, string>} */
  const globalVars = {}
  for (const key of Object.keys(activeScope.global_).sort()) globalVars[key] = String(activeScope.global_[key])
  /** @type {Record<string, number>} */
  const picks = {}
  for (const key of Object.keys(activeScope.deterministic).sort()) picks[key] = activeScope.deterministic[key]
  /** @type {Record<string, string>} */
  const times = {}
  for (const key of Object.keys(activeScope.resolved_time).sort()) times[key] = activeScope.resolved_time[key]
  return new PresetResolution({
    enabled: true,
    preset_file: basename(path),
    preset_name: basename(path, extname(path)),
    preset_type: presetType,
    sampling,
    sampling_diagnostics: samplingDiagnostics,
    prompt_content: promptContent,
    explicit_content: explicitContent,
    explicit_rendered: explicitRendered,
    prompt_blocks: blocks,
    prompt_segments: segments,
    prompt_order_used: orderUsed,
    variables: {
      local: localVars,
      global: globalVars,
      chat_id: activeScope.chat_id,
      rng_seed: activeScope.rng_seed,
      unresolved_macros: [...activeScope.unresolved],
      deterministic_picks: picks,
      random_draws: activeScope.random_draws.map((draw) => ({ ...draw })),
      resolved_time: times,
    },
    digest: digest(data, rawNumbers),
  })
}

/**
 * 实际生效的顺序块 `character_id`（与 {@link selectPromptOrder} 的选择一致）。
 *
 * @param {object|Map<string, unknown>} data - 预设数据。
 * @param {number|null} orderId - 显式指定的顺序块 id。
 * @returns {number|null} 生效的顺序块 id；无条目时 `null`。
 */
function resolvedOrderId(data, orderId) {
  const [resolved, entries] = selectPromptOrder(data, { order_id: orderId })
  return entries.length > 0 ? resolved : null
}
