/**
 * 将 ContextPacket 与 ChapterDesign 渲染为确定性的 PromptEnvelope。
 *
 * 本模块只做"编排 + 记账"，不做取数：输入输出都是普通 JSON 风格对象，
 * 不读盘、不写盘、不读时钟、不含随机——同一份输入永远得到同一份 `context_hash` /
 * `prompt_hash` / 消息列表。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/prompt_renderer.py`。
 *
 * 跨批次协作者（惰性加载）
 * ------------------------
 *
 * 源实现顶层 `from .preset_adapter import ...` / `from .prompt_budget import ...` /
 * `from .tokenizer import Tokenizer`，以及 `_build_sections` 里 `from .authoring_policy
 * import render_policy_text`，都指向**其它批次**的目标文件（`preset-adapter.js`、
 * `prompt-budget.js`、`tokenizer.js`、`authoring-policy.js`）。静态 import 会让本模块
 * 在它们落盘前整体无法加载，因此改为 **`createRequire` + 记忆化的惰性同步加载**，
 * 并导出 {@link dependencies} 作为注入点（与 `compiler.js` 同一做法）。
 *
 * **调用约定**：协作者一律按 `PORTING.md` §2 的 camelCase 约定调用
 * （`buildPresetPlan` / `planMessages` / `sectionSlots` / `allocatePromptBudget` /
 * `countTextInfo` / `renderPolicyText`），并额外接受源实现的 snake_case 导出名
 * （见 {@link LAZY_ALIASES}）与 `to_dict` 别名。若对方模块的**关键字参数名**另有约定，
 * 只需改本节的一处调用点，其余逻辑不受影响。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）
 * ------------------------------------------
 *
 * - **`try: from .authoring_policy import render_policy_text / except ImportError`**：
 *   那是"以脚本方式导入时没有包上下文"的兜底；ESM 没有第二种导入形态，
 *   因此只保留包内路径 `./authoring-policy.js`（惰性加载，缺失时大声失败）。
 * - **`_plan_mode` 的 `isinstance` 短路**：`preset_resolution` 为 `None` 时源实现直接
 *   返回 `False`（不触碰 `PresetResolution`）。本移植同样**先判空再加载模块**，
 *   因此"不用预设"这条主路径完全不需要 `preset-adapter.js` 存在；
 *   传入非 `None` 的非预设对象时才会去解析该模块（移植期差异，仅影响缺文件时的报错时机）。
 * - **`{}` 与 `[]` 的真值**：Python 里空容器为假，JS 为真，凡是"给了容器"参与判断处
 *   （`preset_segments`、`constraints`、`style_samples`、`does_not_know` 等）都走
 *   {@link pyTruthy}，避免"给了空列表"被当成"给了值"。
 * - **`str(None)` 在 Python 是 `"None"`**：本模块的 f-string 插值处统一走 {@link pyStr}，
 *   与 Python 一致（`compiler.js` 在同类位置记录过 `"null"` 差异，本模块选择了更贴近
 *   源实现的一支，因为这里有面向作者的诊断文案）。
 * - **`json.dumps` 的浮点字面量**：JS 不区分 int/float，{@link canonicalJsonText} 默认按
 *   整数渲染；若 `context_packet` / `chapter_design` 里出现 Python 侧的 `1.0`，摘要会与
 *   Python 不同（见 `PORTING.md` §9.1）。本模块实际只序列化 id/章节号/布尔/字符串。
 * - **`prompt_renderer` 的私有 helper**：`_canonical` / `_hash` / `_items` / `_item_text`
 *   / `_design_text` / `_contract_text` / `_section_block` / `_legacy_messages` /
 *   `_plan_messages` 都是无副作用的纯函数，本移植保持同一职责，命名 `canonicalJsonText`
 *   / `hashOf` / `itemsOf` / `itemText` / `designText` / `contractText` / `sectionBlock`
 *   / `legacyMessages` / `planMessagesFor`；`itemsOf` 与 `_items` 一致，仍然是
 *   "非 list 或非 dict 元素一律丢弃"。
 *
 * @module runtime/prompt-renderer
 */

import { createRequire } from 'node:module'

import {
  NovelError,
  compareCodePoints,
  errorMessage,
  jsonDumps,
} from '../lib/dsh.js'
import { sha256Hex } from './hashing.js'
import { buildPromptReport } from './prompt-report.js'
import { makeSection } from './prompt-sections.js'

/** 找不到协作者模块/导出时的稳定诊断码（移植层新增；Python 侧 import 一定成功）。 */
export const PROMPT_RENDER_DEPENDENCY_MISSING = 'PROMPT_RENDER_DEPENDENCY_MISSING'

/**
 * 跨批次协作者缺失。
 *
 * 源实现里这些名字都是模块级 import，Python 只有"导入成功"一种结果，因此本类**没有**
 * Python 对应物：它只服务于"另一批次的目标文件还没落盘"这一移植期状态，
 * `message` 保持 `"<CODE>: <中文原因>"` 形状供上层按码分支。
 *
 * @extends NovelError
 */
export class PromptRenderDependencyError extends NovelError {
  /**
   * @param {string} code - 稳定诊断码，本模块只发 {@link PROMPT_RENDER_DEPENDENCY_MISSING}。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文（`specifier` / `name` / `cause`）。
   */
  constructor(code, reason, details = {}) {
    super(code, reason, details)
    this.name = 'PromptRenderDependencyError'
  }
}

/**
 * 上下文无法安全渲染为章节 Prompt。
 *
 * 源实现是 `class PromptRenderError(ValueError)`，额外携带机器可读的 `report`
 * （预算失败时由 `MandatoryBudgetError.to_dict()` 提供）。`message` 就是中文原因本身。
 */
export class PromptRenderError extends Error {
  /**
   * @param {string} message - 中文原因，逐字照抄源实现。
   * @param {object} [options] - 可选项。
   * @param {Record<string, unknown>|null} [options.report=null] - 机器可读诊断报告；传入时深拷贝保存。
   */
  constructor(message, options = {}) {
    super(message)
    this.name = 'PromptRenderError'
    this.code = 'PROMPT_RENDER_FAILED'
    const report = options.report
    this.report = report === null || report === undefined ? null : deepCopy(report)
  }
}

const require = createRequire(import.meta.url)

/**
 * 依赖导出名 → 相对 specifier（相对本文件，带 `.js` 后缀）。
 *
 * 键名就是 {@link dependencies} 的键名，也是各模块的**导出名**（camelCase）。
 * @type {Record<string, string>}
 */
const LAZY_SPECIFIERS = {
  PresetResolution: './preset-adapter.js',
  buildPresetPlan: './preset-adapter.js',
  planMessages: './preset-adapter.js',
  sectionSlots: './preset-adapter.js',
  MandatoryBudgetError: './prompt-budget.js',
  allocatePromptBudget: './prompt-budget.js',
  Tokenizer: './tokenizer.js',
  renderPolicyText: './authoring-policy.js',
}

/**
 * 候选导出名（跨批次拼写兜底）：先按 camelCase 约定的移植名找，再退到源实现的
 * snake_case 名。未列出的名字只认 {@link LAZY_SPECIFIERS} 里的那一个。
 * @type {Record<string, string[]>}
 */
const LAZY_ALIASES = {
  PresetResolution: ['PresetResolution'],
  buildPresetPlan: ['buildPresetPlan', 'build_preset_plan'],
  planMessages: ['planMessages', 'plan_messages'],
  sectionSlots: ['sectionSlots', 'section_slots'],
  MandatoryBudgetError: ['MandatoryBudgetError'],
  allocatePromptBudget: ['allocatePromptBudget', 'allocate_prompt_budget'],
  Tokenizer: ['Tokenizer'],
  renderPolicyText: ['renderPolicyText', 'render_policy_text'],
}

/**
 * 跨批次协作者注入点，键为导出名（见 {@link LAZY_SPECIFIERS}）。
 *
 * 生产运行时全部保持 `null`（由惰性加载解析）；测试可临时替换为行为等价的替身，
 * 替换后请复原。注入 `null`/`undefined` 等价于"未注入"。
 *
 * 注意：`render_policy_text` 只在 `context_packet.authoring_policy` 存在时才被解析，
 * `PresetResolution` 只在 `preset_resolution` 非空时才被解析——即"不用某项特性"
 * 的调用路径不要求对应模块存在。
 *
 * @type {Record<string, Function|null>}
 */
export const dependencies = {
  PresetResolution: null,
  buildPresetPlan: null,
  planMessages: null,
  sectionSlots: null,
  MandatoryBudgetError: null,
  allocatePromptBudget: null,
  Tokenizer: null,
  renderPolicyText: null,
}

/**
 * 已加载的跨批次模块（按 specifier 记忆化）。
 * @type {Map<string, Record<string, unknown>>}
 */
const lazyModules = new Map()

/**
 * 惰性加载一个跨批次模块。
 * @param {string} specifier - 相对 specifier（带 `.js` 后缀）。
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {PromptRenderDependencyError} 模块缺失或加载失败（Python 侧不可能出现，这里选择大声失败）。
 */
function loadLazyModule(specifier) {
  let loaded = lazyModules.get(specifier)
  if (loaded === undefined) {
    try {
      loaded = require(specifier)
    } catch (error) {
      throw new PromptRenderDependencyError(
        PROMPT_RENDER_DEPENDENCY_MISSING,
        `依赖模块无法加载：${specifier}：${errorMessage(error)}`,
        { specifier, cause: error },
      )
    }
    lazyModules.set(specifier, loaded)
  }
  return loaded
}

/**
 * 解析一个跨批次协作者：先看注入点，再惰性加载同目录模块。
 * @param {string} name - 导出名，必须是 {@link LAZY_SPECIFIERS} 的键。
 * @returns {Function} 协作者（类也是函数）。
 * @throws {PromptRenderDependencyError} 模块缺失或缺少该导出。
 */
function collaborator(name) {
  const injected = dependencies[name]
  if (injected !== null && injected !== undefined) return injected
  const specifier = LAZY_SPECIFIERS[name]
  const loaded = loadLazyModule(specifier)
  for (const candidate of LAZY_ALIASES[name] ?? [name]) {
    const value = loaded?.[candidate]
    if (typeof value === 'function') return value
  }
  throw new PromptRenderDependencyError(
    PROMPT_RENDER_DEPENDENCY_MISSING,
    `依赖模块缺少导出：${specifier} 的 ${name}`,
    { specifier, name },
  )
}

/**
 * 判断值是否为映射（源实现的 `isinstance(x, dict)`）。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python 真值语义：`null` / `undefined` / `false` / `""` / `0` / `[]` / `{}` 为假。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 按 Python `bool(value)` 判定的结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 // NaN：Python 的 bool(nan) 为 True
  if (typeof value === 'bigint') return value !== 0n
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Python `str(value)` 的常用子集：字符串给原文，`None` 给 `None`，容器给 `repr` 风格文本。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (Array.isArray(value) || isMapping(value)) return JSON.stringify(value)
  return String(value)
}

/**
 * `dict.get(key, fallback)`：只在键**不存在**时才用 fallback（与 JS `??` 不同，
 * 后者会把显式的 `null` 也替换掉）。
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
 * Python `int(x)` 的常用分支（源实现里的 `int(section.get(...))`）。
 * @param {unknown} value - 待转换的值。
 * @returns {number} 截断后的整数。
 * @throws {TypeError} 无法按 Python `int()` 转换时抛出。
 */
function pyInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'string') return Number.parseInt(value.trim(), 10)
  throw new TypeError(`int() argument must be a string or a number, not '${typeof value}'`)
}

/**
 * `_items(value)`：list 时只保留其中是 dict 的元素，其余一律给空列表。
 * @param {unknown} value - 任意值。
 * @returns {Array<Record<string, unknown>>} 过滤后的条目。
 */
function itemsOf(value) {
  return Array.isArray(value) ? value.filter((item) => isMapping(item)) : []
}

/**
 * `list(value)`：数组原样复制，其余（含缺省与 `None`）给空数组。
 * @param {unknown} value - 任意值。
 * @returns {unknown[]} 副本数组。
 */
function listOf(value) {
  return Array.isArray(value) ? [...value] : []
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

/**
 * `_canonical(value)`：`json.dumps(..., ensure_ascii=False, sort_keys=True, separators=(",", ":"))`。
 *
 * 与 `prompt_sections` 不同，源实现这里**不捕获**序列化异常，因此本移植同样让它抛出。
 *
 * 用唯一的 `jsonDumps` + 显式选项复刻（`../lib/dsh.js` 的 `canonicalJson` 因
 * `python-json.js` / `json.js` 的 star export 冲突无法直接 import，见 `canon-recall.js`
 * 的同类说明）。
 * @param {unknown} value - 任意值。
 * @returns {string} 紧凑且键有序的 JSON 文本。
 */
function canonicalJsonText(value) {
  return jsonDumps(value, { sortKeys: true, indent: null, separators: [',', ':'] })
}

/**
 * `_hash(value)`：`sha256(json.dumps(...)).hexdigest()`（裸十六进制）。
 * @param {unknown} value - 任意值。
 * @returns {string} 64 位小写十六进制摘要。
 */
function hashOf(value) {
  return sha256Hex(canonicalJsonText(value))
}

/**
 * `_item_text(item, include_id=...)`：取条目正文，可选前缀 `[id]`。
 * @param {Record<string, unknown>} item - 条目。
 * @param {object} [options] - 可选项。
 * @param {boolean} [options.includeId=false] - 是否加 `[id] ` 前缀。
 * @returns {string} 去空白后的正文（可能为空串）。
 */
function itemText(item, options = {}) {
  const { includeId = false } = options
  const raw = pyTruthy(getOr(item, 'text', null))
    ? item.text
    : pyTruthy(getOr(item, 'summary', null))
      ? item.summary
      : pyTruthy(getOr(item, 'content', null))
        ? item.content
        : ''
  const text = pyStr(raw).trim()
  if (includeId && pyTruthy(getOr(item, 'id', null))) {
    const itemId = pyStr(item.id)
    return text ? `[${itemId}] ${text}` : `[${itemId}]`
  }
  return text
}

/**
 * `_design_text(design)`：章节设计的规范 JSON（同时充当 Prompt 里的设计区块正文）。
 * @param {Record<string, unknown>} design - 章节设计。
 * @returns {string} 规范 JSON 文本。
 */
function designText(design) {
  return canonicalJsonText(design)
}

/**
 * `_contract_text(packet)`：把本章契约压缩成稳定序的 JSON 文本。
 * @param {Record<string, unknown>} packet - 上下文包。
 * @returns {string} 规范 JSON 文本，键固定为 `chapter` / `pov` / `location` / `objective`。
 */
function contractText(packet) {
  const contract = isMapping(packet.contract) ? packet.contract : {}
  return canonicalJsonText({
    chapter: getOr(packet, 'chapter', null),
    pov: getOr(contract, 'pov', []),
    location: getOr(contract, 'location', null),
    objective: getOr(contract, 'objective', ''),
  })
}

/**
 * `_append_item_sections(...)`：把一批条目逐个变成区块追加到 `output`。
 *
 * 空正文条目被跳过；`item.reason` 非空时覆盖调用方给的默认 reason；
 * `item.evidence` 非空时并入 `source`。
 *
 * @param {Array<Record<string, unknown>>} output - 目标区块列表（就地追加）。
 * @param {string} kind - 区块类型。
 * @param {Array<Record<string, unknown>>} items - 条目列表。
 * @param {string} reason - 默认入选理由。
 * @param {number} priority - 区块优先级。
 * @param {object} [options] - 可选项。
 * @param {boolean} [options.mandatory=false] - 是否区块级不可排除。
 * @returns {void}
 */
function appendItemSections(output, kind, items, reason, priority, options = {}) {
  const { mandatory = false } = options
  for (const item of items) {
    const text = itemText(item, { includeId: true })
    if (!text) continue
    const itemId = pyStr(
      pyTruthy(getOr(item, 'id', null))
        ? item.id
        : pyTruthy(getOr(item, 'chapter', null))
          ? item.chapter
          : output.length,
    )
    /** @type {Record<string, unknown>} */
    const source = { id: itemId, kind: getOr(item, 'kind', kind) }
    if (pyTruthy(getOr(item, 'evidence', null))) source.evidence = item.evidence
    output.push(makeSection(
      kind,
      text,
      source,
      pyStr(pyTruthy(getOr(item, 'reason', null)) ? item.reason : reason),
      { priority, mandatory, sectionId: `${kind}:${itemId}` },
    ))
  }
}

/**
 * 取一次 token 计数（兼容 `countTextInfo` 的移植名与 `count_text_info` 的源名）。
 * @param {Record<string, unknown>} counter - Tokenizer 实例。
 * @param {string} text - 待计数文本。
 * @param {string} model - 模型名。
 * @returns {number} token 数。
 * @throws {PromptRenderDependencyError} 计数接口不可用时抛出。
 */
function textTokens(counter, text, model) {
  if (typeof counter?.countTextInfo === 'function') return counter.countTextInfo(text, model).tokens
  if (typeof counter?.count_text_info === 'function') return counter.count_text_info(text, model).tokens
  throw new PromptRenderDependencyError(
    PROMPT_RENDER_DEPENDENCY_MISSING,
    'tokenizer 计数接口不可用：期望 countTextInfo 或 count_text_info',
    { name: 'Tokenizer' },
  )
}

/**
 * `tokenizer if isinstance(tokenizer, Tokenizer) else Tokenizer(tokenizer)`。
 *
 * 注意：源实现在预算模块里又用**原始** `tokenizer` 重新构造了一个计数器，
 * 本移植照抄（见 {@link renderPrompt} 对 `allocatePromptBudget` 的调用）。
 * @param {unknown} tokenizer - 注入的计数器或后端。
 * @returns {Record<string, unknown>} 计数器实例。
 * @throws {PromptRenderDependencyError} `./tokenizer.js` 缺失时抛出。
 */
function makeCounter(tokenizer) {
  const Tokenizer = collaborator('Tokenizer')
  return tokenizer instanceof Tokenizer ? tokenizer : new Tokenizer(tokenizer)
}

/**
 * `_build_sections(packet, design, *, preset_content="")`：产出全部项目侧区块。
 *
 * 顺序即源实现的追加顺序（system_rules → chapter_contract → authoring_policy →
 * canon → character_state → pov_knowledge → location_and_resources → active_threads →
 * recent_continuity → style_samples → chapter_design → generation_instruction）。
 *
 * @param {Record<string, unknown>} packet - 上下文包。
 * @param {Record<string, unknown>} design - 章节设计。
 * @param {object} [options] - 可选项。
 * @param {string} [options.presetContent=''] - 酒馆 sysprompt 预设正文；非空时追加进写作指令。
 * @returns {Array<Record<string, unknown>>} 区块列表。
 * @throws {PromptRenderError} 继承自 {@link makeSection} 的校验错误（类型/正文/理由）。
 * @throws {PromptRenderDependencyError} `context_packet.authoring_policy` 存在但 `./authoring-policy.js` 不可用时抛出。
 */
export function _buildSections(packet, design, options = {}) {
  const { presetContent = '' } = options
  /** @type {Array<Record<string, unknown>>} */
  const sections = []
  const constraints = Array.isArray(packet.constraints) ? packet.constraints : []
  if (constraints.length > 0) {
    sections.push(makeSection(
      'system_rules',
      constraints.map((item) => pyStr(item)).join('\n'),
      { field: 'constraints', count: constraints.length },
      '章节硬约束必须先于正文生成生效',
      { priority: 0, mandatory: true, sectionId: 'system-rules' },
    ))
  }

  sections.push(makeSection(
    'chapter_contract',
    contractText(packet),
    { field: 'contract', chapter: getOr(packet, 'chapter', null) },
    '锁定本章 POV、目标和场景契约',
    { priority: 1, mandatory: true, sectionId: 'chapter-contract' },
  ))
  // 作者创作约束是**必需区块**：它不能被预算裁掉，也不能因为"没解析出来"就静默消失。
  // 解析失败时这里渲染的是明确的原因，而不是一段看起来正常、实际按默认档生成的文本。
  const policyRaw = getOr(packet, 'authoring_policy', null)
  const policyBlock = isMapping(policyRaw) ? policyRaw : null
  if (policyBlock !== null) {
    // 源实现在这里 `from .authoring_policy import render_policy_text`；ESM 无第二形态，
    // 统一走惰性加载的包内路径（见模块头的移植层差异）。
    const renderPolicyText = collaborator('renderPolicyText')
    /** @type {string} */
    let policyText
    /** @type {Record<string, unknown>} */
    let policySource
    /** @type {string} */
    let reason
    if (pyTruthy(getOr(policyBlock, 'ok', null)) && isMapping(getOr(policyBlock, 'policy', null))) {
      const policy = policyBlock.policy
      policyText = renderPolicyText(policy)
      policySource = {
        field: 'authoring_policy',
        revision: getOr(policy, 'revision', null),
        digest: getOr(policy, 'policy_digest', null),
        volume_id: getOr(policy, 'volume_id', null),
      }
      reason = '作者创作约束必须先于正文生成生效'
    } else {
      policyText = '# 作者创作约束（不可用）\n'
        + `- 诊断码：${pyStr(getOr(policyBlock, 'code', null))}\n`
        + `- 原因：${pyStr(getOr(policyBlock, 'message', null))}\n`
        + '- 在修复之前不得按默认档继续正式生成。'
      policySource = { field: 'authoring_policy', code: getOr(policyBlock, 'code', null) }
      reason = '作者创作约束不可用：必须先解决，不能按默认档继续'
    }
    sections.push(makeSection(
      'authoring_policy',
      policyText,
      policySource,
      reason,
      { priority: 0, mandatory: true, sectionId: 'authoring-policy' },
    ))
  }
  const stateItems = itemsOf(getOr(packet, 'current_state', null))
  const resourceItems = stateItems.filter((item) => {
    const kind = pyStr(getOr(item, 'kind', '')).toLowerCase()
    if (kind === 'resource' || kind === 'inventory') return true
    const itemId = pyStr(getOr(item, 'id', '')).toLowerCase()
    return ['resource', 'inventory', 'item'].some((marker) => itemId.includes(marker))
  })
  const characterItems = stateItems.filter((item) => !resourceItems.includes(item))
  appendItemSections(sections, 'canon', itemsOf(getOr(packet, 'canon', null)), '章节直接依赖的确定性设定', 10)
  appendItemSections(sections, 'character_state', characterItems, '恢复人物与资源的上一章状态', 12)

  const knowledgeRaw = getOr(packet, 'knowledge', null)
  const knowledge = isMapping(knowledgeRaw) ? knowledgeRaw : {}
  appendItemSections(sections, 'pov_knowledge', itemsOf(getOr(knowledge, 'knows', null)), '仅注入 POV 角色已经知道的事实', 13)
  for (const item of itemsOf(getOr(knowledge, 'does_not_know', null))) {
    const itemId = pyStr(pyTruthy(getOr(item, 'id', null)) ? item.id : 'unknown')
    sections.push(makeSection(
      'pov_knowledge',
      `[${itemId}] 本视角角色尚未获知该信息。`,
      { id: itemId, field: 'knowledge.does_not_know' },
      '保留禁知边界，但不注入秘密原文',
      { priority: 13, mandatory: true, sectionId: `pov-unknown:${itemId}` },
    ))
  }

  const contractRaw = getOr(packet, 'contract', null)
  const contract = pyTruthy(contractRaw) && isMapping(contractRaw) ? contractRaw : {}
  const location = getOr(contract, 'location', null)
  if (isMapping(location) && pyTruthy(getOr(location, 'id', null))) {
    const locationId = pyStr(location.id)
    sections.push(makeSection(
      'location_and_resources',
      canonicalJsonText(location),
      { field: 'contract.location', id: locationId },
      '本章场景的直接位置依赖',
      { priority: 14, sectionId: `location:${locationId}` },
    ))
  }
  appendItemSections(sections, 'location_and_resources', resourceItems, '保留本章可用资源及其当前状态', 14)
  appendItemSections(sections, 'active_threads', itemsOf(getOr(packet, 'active_threads', null)), '保持活跃剧情承诺连续', 20)
  appendItemSections(sections, 'recent_continuity', itemsOf(getOr(packet, 'recent_continuity', null)), '连接最近章节的已发生事实', 30)
  appendItemSections(sections, 'recent_continuity', itemsOf(getOr(packet, 'retrieved_context', null)), '补充检索到的历史资料', 35)

  const styleSamples = getOr(design, 'style_samples', getOr(packet, 'style_samples', []))
  if (Array.isArray(styleSamples)) {
    appendItemSections(sections, 'style_samples', itemsOf(styleSamples), '提供作者确认的文风参考', 40)
    if (styleSamples.length > 0 && itemsOf(styleSamples).length === 0) {
      sections.push(makeSection(
        'style_samples',
        styleSamples.map((item) => pyStr(item)).join('\n'),
        { field: 'style_samples' },
        '提供作者确认的文风参考',
        { priority: 40, sectionId: 'style-samples' },
      ))
    }
  }

  if (pyTruthy(design)) {
    sections.push(makeSection(
      'chapter_design',
      designText(design),
      { field: 'chapter_design', chapter: getOr(design, 'chapter', null) },
      '按章节设计执行场景因果、选择和代价',
      { priority: 2, mandatory: true, sectionId: 'chapter-design' },
    ))
  }

  const contractForInstruction = isMapping(contractRaw) ? contractRaw : {}
  const objective = pyStr(
    pyTruthy(getOr(design, 'immediate_goal', null))
      ? design.immediate_goal
      : pyTruthy(getOr(contractForInstruction, 'objective', null))
        ? contractForInstruction.objective
        : '',
  ).trim()
  const instruction = [
    `请以 ${objective || '本章目标'} 为核心，写出完整章节。`,
    '遵守所有系统规则、POV 知识边界和章节设计。',
  ]
  if (pyTruthy(getOr(design, 'ending_effect', null))) {
    instruction.push(`章末必须产生可验证的后果：${pyStr(design.ending_effect)}`)
  }
  if (presetContent) {
    // 酒馆 sysprompt 预设的 content：作为写作指令的追加约束（确定性注入）。
    instruction.push(presetContent)
  }
  sections.push(makeSection(
    'generation_instruction',
    instruction.join('\n'),
    { field: 'generation_instruction', chapter: getOr(packet, 'chapter', null) },
    '把上下文转为可执行的写作指令',
    { priority: 3, mandatory: true, sectionId: 'generation-instruction' },
  ))
  return sections
}

/**
 * `_section_block(section)`：`[kind / id]\n正文`——预算层与两条渲染路径共用的区块形态。
 * @param {Record<string, unknown>} section - 区块。
 * @returns {string} 区块文本。
 */
export function _sectionBlock(section) {
  return `[${pyStr(getOr(section, 'kind', null))} / ${pyStr(getOr(section, 'id', null))}]\n${pyStr(getOr(section, 'text', null))}`
}

/**
 * `_plan_mode(preset_resolution)`：是否走"酒馆位置"编排（预设启用且带 prompt_order 顺序骨架）。
 * @param {unknown} presetResolution - 预设解析结果。
 * @returns {boolean} 是否走酒馆位置编排。
 * @throws {PromptRenderDependencyError} 传入非空值但 `./preset-adapter.js` 不可用时抛出。
 */
function planMode(presetResolution) {
  if (presetResolution === null || presetResolution === undefined) return false
  const PresetResolution = collaborator('PresetResolution')
  if (!(presetResolution instanceof PresetResolution)) return false
  return Boolean(pyTruthy(presetResolution.enabled) && pyTruthy(presetResolution.prompt_segments))
}

/**
 * `_preset_text_tokens(...)`：预设正文自身的 token 数（与项目区块无关，可在预算分配前算出）。
 *
 * 酒馆把自定义提示词当作**必进**内容：装不下就报错（`TokenBudgetExceededError`），
 * 不会把它们裁掉。所以这部分必须先占掉预算，剩下的才轮到项目区块分配。
 *
 * @param {Record<string, unknown>} presetResolution - 预设解析结果。
 * @param {Record<string, unknown>} counter - 计数器。
 * @param {string} model - 模型名。
 * @returns {number} kind 为 `text` 的片段正文 token 合计。
 */
function presetTextTokens(presetResolution, counter, model) {
  let total = 0
  for (const segment of listOf(presetResolution?.prompt_segments)) {
    if (!isMapping(segment)) continue
    if (getOr(segment, 'kind', null) !== 'text') continue
    const rendered = pyTruthy(getOr(segment, 'rendered', null)) ? segment.rendered : ''
    total += textTokens(counter, pyStr(rendered), model)
  }
  return total
}

/**
 * 量出"一定会出现在 Prompt 里、但不受包内可裁剪内容控制"的 token 开销。
 *
 * 为什么需要
 * ----------
 * 作者只能给**一个** `budget_tokens`，而它在这套管线里指的是**整条请求**的预算：
 * Prompt 层的语义是"预设正文必进 → 先从预算扣掉 → 剩下的给项目区块"，并且把
 * 区块级 `mandatory` 视为不可排除。如果同一个数被原样交给编译器当**包预算**，
 * 它就被花两次——包按"原始值"裁到 N，渲染后的 Prompt 又要求 ≤ N，而后者必然更大：
 *
 * - `chapter-design` 区块（来自 `chapter_design`）**根本不在包里**；
 * - `generation-instruction` 区块（写作指令）**根本不在包里**；
 * - `chapter-contract` / `system-rules` 渲染后会加 JSON 包装与换行，比编译器
 *   量到的 `objective` / `constraints` 原始值更贵；
 * - 预设正文另算。
 *
 * 实测同一份包、同一个 `budget_tokens`：编译层报 `used=171, truncated=False`，
 * Prompt 层随即抛 `PromptRenderError`：mandatory 需要 279。也就是"编译器说在预算内、
 * 管线却硬失败"，两层的 `budget.used` 还互不可比。
 *
 * 所以调用方（`production.generate_draft`）应当先用本函数量出开销，再把它从
 * `budget_tokens` 里扣掉，只把剩下的交给编译器当**包预算**。这样那个数只被花一次，
 * 而 Prompt 层的语义与预设处理**完全不变**。
 *
 * 返回 `{"overhead_tokens", "components"}`；`components` 供审计。
 *
 * 预设正文**不计入** `overhead`，这是刻意的：走酒馆位置编排（有 `prompt_order`）时，
 * 渲染层自己按"预设必进、先从预算扣掉"处理它，调用方再算一次就会重复扣。
 * 没有 `prompt_order` 的兜底路径会把预设正文拼进写作指令区块，此时本函数会少算
 * 这部分（已知残差）；不影响正确性——渲染层的硬上限仍然生效，预设功能一字未改。
 *
 * 纯函数：不读盘、不写盘、不读时钟；同一输入永远得到同一数字。
 *
 * @param {Record<string, unknown>|null} [request=null] - ContextRequest 形状的请求（非对象按空对象）。
 * @param {Record<string, unknown>|null} [chapterDesign=null] - 章节设计（非对象按空对象）。
 * @param {object} [options] - 可选项。
 * @param {string} [options.model='unknown-model'] - 模型名（只影响 token 计数后端选择）。
 * @param {unknown} [options.tokenizer=null] - 计数器或后端，缺省经 `./tokenizer.js` 构造。
 * @param {unknown} [options.presetResolution=null] - 预设解析结果；只用于判断是否走酒馆位置编排。
 * @returns {Record<string, unknown>} `{overhead_tokens, components}`。
 * @throws {PromptRenderDependencyError} `./tokenizer.js` 缺失时抛出。
 */
export function measurePromptOverhead(request = null, chapterDesign = null, options = {}) {
  const {
    model = 'unknown-model',
    tokenizer = null,
    presetResolution = null,
  } = options
  const design = isMapping(chapterDesign) ? chapterDesign : {}
  const payload = isMapping(request) ? request : {}
  const counter = makeCounter(tokenizer)

  /**
   * @param {string} text - 待计数文本。
   * @returns {number} token 数。
   */
  const tokens = (text) => textTokens(counter, text, model)

  const contractRaw = getOr(payload, 'contract', null)
  const contract = isMapping(contractRaw) ? contractRaw : {}
  const chapter = getOr(payload, 'chapter', null)
  const povItems = Array.isArray(payload.pov) ? payload.pov : []
  const location = getOr(payload, 'location', null)
  let locationId = ''
  if (isMapping(location)) {
    locationId = pyStr(pyTruthy(getOr(location, 'id', null)) ? location.id : '')
  } else if (Array.isArray(location) && location.length > 0 && isMapping(location[0])) {
    locationId = pyStr(pyTruthy(getOr(location[0], 'id', null)) ? location[0].id : '')
  }
  const designGoal = getOr(design, 'immediate_goal', null)
  const contractObjective = getOr(contract, 'objective', null)
  const objective = pyStr(
    pyTruthy(designGoal) ? designGoal : pyTruthy(contractObjective) ? contractObjective : '',
  ).trim()
  const constraints = Array.isArray(payload.constraints) ? payload.constraints : []

  // 与 _build_sections 同构地重建这些区块文本（顺序、字段都照抄，避免两处漂移）。
  const contractPov = getOr(contract, 'pov', null)
  const contractTextValue = canonicalJsonText({
    chapter,
    pov: Array.isArray(contractPov) ? contractPov : povItems,
    location: getOr(contract, 'location', location),
    objective: getOr(contract, 'objective', objective),
  })
  const systemRulesText = constraints.map((item) => pyStr(item)).join('\n')
  const instruction = [
    `请以 ${objective || '本章目标'} 为核心，写出完整章节。`,
    '遵守所有系统规则、POV 知识边界和章节设计。',
  ]
  if (pyTruthy(getOr(design, 'ending_effect', null))) {
    instruction.push(`章末必须产生可验证的后果：${pyStr(design.ending_effect)}`)
  }
  const instructionText = instruction.join('\n')

  const isPlanMode = planMode(presetResolution)
  const presetTokens = isPlanMode ? presetTextTokens(presetResolution, counter, model) : 0

  // 编译器 _measure 已经计入的"原始值"部分：这部分不该重复算作开销。
  let alreadyMeasured = tokens(pyStr(pyTruthy(chapter) ? chapter : '')) + tokens(pyStr(pyTruthy(contractObjective) ? contractObjective : objective))
  for (const item of Array.isArray(contractPov) ? contractPov : povItems) {
    if (isMapping(item)) {
      const label = getOr(item, 'label', null)
      const id = getOr(item, 'id', null)
      alreadyMeasured += tokens(pyStr(pyTruthy(label) ? label : pyTruthy(id) ? id : ''))
    }
  }
  alreadyMeasured += tokens(locationId)
  for (const item of constraints) alreadyMeasured += tokens(pyStr(item))

  const rendered = {
    chapter_contract: tokens(contractTextValue),
    system_rules: constraints.length > 0 ? tokens(systemRulesText) : 0,
    chapter_design: pyTruthy(design) ? tokens(designText(design)) : 0,
    generation_instruction: tokens(instructionText),
    preset: presetTokens,
  }
  const sum = Object.values(rendered).reduce((total, value) => total + value, 0)
  const overhead = Math.max(0, sum - alreadyMeasured)
  return {
    overhead_tokens: overhead,
    components: { ...rendered, already_measured_by_compiler: alreadyMeasured },
  }
}

/**
 * 把 `section_slots` 的返回值（元组或对象两种形状）拆成三件套。
 * @param {unknown} value - `section_slots(...)` 的返回值。
 * @returns {[Record<string, unknown>, unknown[], unknown]} `[slots, fallbackMaterial, task]`。
 */
function unpackSlots(value) {
  if (Array.isArray(value)) {
    return [isMapping(value[0]) ? value[0] : {}, listOf(value[1]), value[2] ?? null]
  }
  if (isMapping(value)) {
    return [
      getOr(value, 'slots', {}),
      getOr(value, 'fallbackMaterial', getOr(value, 'fallback_material', [])),
      getOr(value, 'task', null),
    ]
  }
  return [{}, [], null]
}

/**
 * `_plan_messages(...)`：按酒馆的投放顺序把项目区块与预设正文合成消息列表。
 *
 * 项目区块按共享包的 `MARKER_TO_SECTION_KINDS` 投放到对应的酒馆标记
 * （`worldInfoBefore` / `charDescription` / `scenario` / `chatHistory` …），
 * 章节设计与写作指令作为"任务侧"内容投放到 `chatHistory`（酒馆里 User 最新互动
 * 所在的位置）。没有对应标记的区块走资料区兜底投放，不会丢内容。
 *
 * 两个**项目级设置**与酒馆同名同义，从 `chapter_design` 读取（与
 * `preset_env` / `preset_variables` 同一读法）：
 *
 * - `squash_system_messages`：对应 `oai_settings.squash_system_messages`
 *   （默认 `false`，openai.js:488），消费在 openai.js:1599-1601；
 * - `names_behavior`：取值 `"completion"` 时给消息带 `name`
 *   （openai.js:948、1315-1319）。
 *
 * 默认都不传 → 与酒馆默认一致（不合并、不带 name），输出逐字节不变。
 *
 * 源实现返回 `(messages, plan)` 元组；本移植返回 `{messages, plan}`。
 *
 * @param {Array<Record<string, unknown>>} includedSections - 已入选区块。
 * @param {unknown} presetResolution - 预设解析结果。
 * @param {Record<string, unknown>|null} [chapterDesign=null] - 章节设计。
 * @returns {{messages: Array<Record<string, string>>, plan: Record<string, unknown>}} 消息与编排计划。
 * @throws {PromptRenderDependencyError} `./preset-adapter.js` 缺失时抛出。
 */
function planMessagesFor(includedSections, presetResolution, chapterDesign = null) {
  const design = isMapping(chapterDesign) ? chapterDesign : {}
  const slotsResult = collaborator('sectionSlots')(includedSections)
  const [slots, fallbackMaterial, task] = unpackSlots(slotsResult)
  const buildPresetPlan = collaborator('buildPresetPlan')
  const planMessages = collaborator('planMessages')
  const plan = buildPresetPlan(
    presetResolution,
    { slots, fallback: { material: fallbackMaterial }, task },
  )
  const messages = planMessages(plan, {
    squashSystemMessages: getOr(design, 'squash_system_messages', null) === true,
    namesBehavior: getOr(design, 'names_behavior', null),
  })
  return { messages, plan }
}

/**
 * `_legacy_messages(...)`：非酒馆位置编排下的两段式消息（system 资料 + user 指令）。
 * @param {Array<Record<string, unknown>>} contextSections - 非写作指令的区块。
 * @param {Array<Record<string, unknown>>} instructionSections - 写作指令区块。
 * @returns {Array<Record<string, string>>} 消息列表（空段不产生消息）。
 */
function legacyMessages(contextSections, instructionSections) {
  /** @type {Array<Record<string, string>>} */
  const messages = []
  if (contextSections.length > 0) {
    messages.push({ role: 'system', content: contextSections.map((item) => _sectionBlock(item)).join('\n\n') })
  }
  if (instructionSections.length > 0) {
    messages.push({ role: 'user', content: instructionSections.map((item) => _sectionBlock(item)).join('\n\n') })
  }
  return messages
}

/**
 * 取预算失败异常携带的机器可读报告（兼容 `toJSON` 的移植名与 `to_dict` 的源名）。
 * @param {unknown} error - 捕获到的异常。
 * @returns {Record<string, unknown>|null} 报告；没有可读接口时给 `null`。
 */
function budgetErrorReport(error) {
  if (typeof error?.toJSON === 'function') return error.toJSON()
  if (typeof error?.to_dict === 'function') return error.to_dict()
  if (isMapping(error?.report)) return error.report
  return null
}

/**
 * 判断异常是否为 `mandatory` 区块超预算。
 * @param {unknown} error - 捕获到的异常。
 * @returns {boolean} 是 `MandatoryBudgetError` 时为 true。
 */
function isMandatoryBudgetError(error) {
  const MandatoryBudgetError = collaborator('MandatoryBudgetError')
  return error instanceof MandatoryBudgetError
}

/**
 * 渲染 PromptEnvelope；输入输出均为普通 JSON 风格 dict。
 *
 * `preset_resolution` 给定时走**酒馆位置**编排：预设正文与项目区块都按
 * `prompt_order` 的顺序投放（`enhanceDefinitions` 破限落在资料区之前等），
 * 此时 `preset_content` 不再额外追加。
 *
 * 副作用：无（不读盘、不写盘）。返回值是深拷贝，调用方改它不会影响内部状态。
 *
 * @param {Record<string, unknown>} contextPacket - 上下文包；非对象抛 `TypeError`。
 * @param {Record<string, unknown>|null} [chapterDesign=null] - 章节设计（非对象按空对象）。
 * @param {object} [options] - 可选项。
 * @param {string} [options.model='unknown-model'] - 模型名。
 * @param {number} [options.budgetTokens=0] - 整条请求的 token 预算；`0` 表示不限制。
 * @param {unknown} [options.tokenizer=null] - 计数器或后端。
 * @param {string} [options.presetContent=''] - 酒馆预设正文；只在非酒馆位置编排时追加进写作指令。
 * @param {unknown} [options.presetResolution=null] - 预设解析结果；给定时走酒馆位置编排。
 * @returns {Record<string, unknown>} PromptEnvelope（含 `report`；走酒馆位置编排时含 `preset_plan`）。
 * @throws {TypeError} `context_packet` 不是对象时抛出，文案照抄源实现。
 * @throws {PromptRenderError} 缺少必要 canon、预设正文超预算或 mandatory 区块超预算时抛出；
 *   最后一种情况的 `report` 保持 `MandatoryBudgetError.to_dict()` 的形状（含 `error: "mandatory_over_budget"`）。
 * @throws {PromptRenderDependencyError} 跨批次协作者缺失时抛出。
 */
export function renderPrompt(contextPacket, chapterDesign = null, options = {}) {
  const {
    model = 'unknown-model',
    budgetTokens = 0,
    tokenizer = null,
    presetContent = '',
    presetResolution = null,
  } = options
  if (!isMapping(contextPacket)) {
    throw new TypeError('context_packet 必须是 dict')
  }
  const design = isMapping(chapterDesign) ? chapterDesign : {}
  const requiredRaw = getOr(design, 'required_canon_ids', [])
  const requiredIds = Array.isArray(requiredRaw) ? requiredRaw.map((item) => pyStr(item)) : []
  const availableIds = new Set(
    itemsOf(getOr(contextPacket, 'canon', null)).map((item) => pyStr(getOr(item, 'id', null))),
  )
  const missing = [...new Set(requiredIds.filter((id) => !availableIds.has(id)))].sort(compareCodePoints)
  if (missing.length > 0) {
    throw new PromptRenderError(`缺少必要 canon: ${missing.join(', ')}`)
  }

  const isPlanMode = planMode(presetResolution)
  const sections = _buildSections(contextPacket, design, {
    presetContent: isPlanMode ? '' : presetContent,
  })
  const counter = makeCounter(tokenizer)
  // 预设正文是必进内容：先从预算里扣掉，剩下的才留给项目区块分配。
  const presetTokens = isPlanMode ? presetTextTokens(presetResolution, counter, model) : 0
  let projectBudget = budgetTokens
  if (isPlanMode && budgetTokens > 0) {
    if (presetTokens >= budgetTokens) {
      throw new PromptRenderError(
        `预设正文本身已占 ${presetTokens} tokens，超出预算 ${budgetTokens}；`
        + '请提高 budget_tokens 或停用部分预设提示词块。',
      )
    }
    projectBudget = Math.max(1, budgetTokens - presetTokens)
  }
  /** @type {Record<string, unknown>} */
  let allocated
  try {
    const allocatePromptBudget = collaborator('allocatePromptBudget')
    allocated = allocatePromptBudget(sections, projectBudget, { model, tokenizer })
  } catch (error) {
    if (isMandatoryBudgetError(error)) {
      throw new PromptRenderError(pyStr(errorMessage(error)), { report: budgetErrorReport(error) })
    }
    throw error
  }
  if (isPlanMode) {
    // 审计口径：allocated = 调用方给的预算，used = 项目区块 + 预设正文的真实占用。
    allocated.budget.project_budget = projectBudget
    allocated.budget.preset_tokens = presetTokens
    allocated.budget.allocated = budgetTokens
    allocated.budget.used = allocated.budget.used + presetTokens
  }

  const selected = allocated.included_sections
  /** @type {Record<string, unknown>|null} */
  let presetPlan = null
  /** @type {Array<Record<string, string>>} */
  let messages = []
  if (isPlanMode) {
    const planned = planMessagesFor(selected, presetResolution, design)
    messages = planned.messages
    presetPlan = planned.plan
  }
  if (messages.length === 0) {
    presetPlan = null
    const contextSections = selected.filter((item) => item.kind !== 'generation_instruction')
    const instructionSections = selected.filter((item) => item.kind === 'generation_instruction')
    messages = legacyMessages(contextSections, instructionSections)
  }

  const contextHash = hashOf(contextPacket)
  const promptMaterial = { model, messages, sections: selected, budget: allocated.budget }
  const promptHash = hashOf(promptMaterial)
  /** @type {Record<string, unknown>} */
  const envelope = {
    version: 1,
    model,
    messages,
    sections: allocated.sections,
    included_sections: selected,
    excluded_sections: allocated.excluded_sections,
    budget: allocated.budget,
    tokenizer: allocated.tokenizer,
    context_hash: contextHash,
    prompt_hash: promptHash,
    risks: [],
    missing_dependencies: [],
  }
  if (presetPlan !== null) {
    envelope.preset_plan = presetPlan
  }
  envelope.report = buildPromptReport(envelope)
  return deepCopy(envelope)
}

/**
 * 严格入口：返回符合 `runtime.models.PromptEnvelope` JSON Schema 的契约对象。
 *
 * `render_prompt` 保留更丰富的诊断信息供检查；本适配器刻意剥掉仅运行时可用的字段，
 * 使结果能通过严格模型往返。
 *
 * `preset_content` / `preset_resolution` 与 {@link renderPromptBundle} 完全同义——
 * 酒馆预设的注入能力必须能从**严格入口**同样使用，否则调用方换一个入口就会静默
 * 丢掉预设。
 *
 * @param {Record<string, unknown>} contextPacket - 上下文包。
 * @param {Record<string, unknown>|null} [chapterDesign=null] - 章节设计。
 * @param {object} [options] - 同 {@link renderPromptBundle}；`requestId` 必填。
 * @returns {Record<string, unknown>} 严格 PromptEnvelope。
 * @throws {PromptRenderError} `request_id` 为空或缺省时抛出。
 */
export function renderPromptContract(contextPacket, chapterDesign = null, options = {}) {
  return renderPromptBundle(contextPacket, chapterDesign, options).envelope
}

/**
 * 渲染一次，返回严格模型输入 + 审计报告 + （可选）酒馆编排计划。
 *
 * `preset_content`：酒馆 sysprompt 预设的 `content` 字段，非空时追加进写作指令。
 * `preset_resolution`：带 `prompt_order` 骨架的酒馆预设解析结果；给定时走
 * 酒馆位置编排（见 {@link renderPrompt}），`preset_content` 不再追加。
 *
 * 返回值中的 `report` 与 `preset_plan` 都是深拷贝，调用方修改不会回写内部状态。
 *
 * @param {Record<string, unknown>} contextPacket - 上下文包。
 * @param {Record<string, unknown>|null} [chapterDesign=null] - 章节设计。
 * @param {object} [options] - 可选项。
 * @param {string} [options.model='unknown-model'] - 模型名。
 * @param {string} options.requestId - 请求 ID；空白串或非字符串被拒绝。
 * @param {number} [options.budgetTokens=0] - 整条请求的 token 预算。
 * @param {unknown} [options.tokenizer=null] - 计数器或后端。
 * @param {string} [options.presetContent=''] - 酒馆预设正文。
 * @param {unknown} [options.presetResolution=null] - 预设解析结果。
 * @returns {{envelope: Record<string, unknown>, report: Record<string, unknown>, preset_plan: Record<string, unknown>|null}} 渲染结果。
 * @throws {PromptRenderError} `request_id` 为空，或底层渲染失败时抛出。
 */
export function renderPromptBundle(contextPacket, chapterDesign = null, options = {}) {
  const {
    model = 'unknown-model',
    requestId,
    budgetTokens = 0,
    tokenizer = null,
    presetContent = '',
    presetResolution = null,
  } = options
  if (typeof requestId !== 'string' || requestId.trim() === '') {
    throw new PromptRenderError('request_id 不能为空')
  }
  const rendered = renderPrompt(contextPacket, chapterDesign, {
    model,
    budgetTokens,
    tokenizer,
    presetContent,
    presetResolution,
  })
  const sections = rendered.sections.map((section) => ({
    id: pyStr(getOr(section, 'id', null)),
    kind: pyStr(getOr(section, 'kind', null)),
    source: canonicalJsonText(getOr(section, 'source', {})),
    reason: pyStr(getOr(section, 'reason', null)),
    priority: pyInt(getOr(section, 'priority', 100)),
    mandatory: Boolean(getOr(section, 'mandatory', false)),
    estimated_tokens: pyInt(getOr(section, 'estimated_tokens', 0)),
    included: Boolean(getOr(section, 'included', false)),
    content_hash: pyStr(
      pyTruthy(getOr(section, 'content_hash', null))
        ? section.content_hash
        : getOr(section, 'hash', null),
    ),
  }))
  const budget = rendered.budget
  const tokenizerInfo = isMapping(rendered.tokenizer) ? rendered.tokenizer : {}
  const envelope = {
    version: 1,
    request_id: requestId.trim(),
    model,
    messages: rendered.messages.map((message) => ({
      role: message.role,
      content: message.content,
      // 只在实际有名字时才带 name。写成 `"name": message.get("name")` 会给每条消息
      // 附上 `name: null`，而严格的 OpenAI 兼容网关会直接判 400
      // （实测：{"code":"BAD_REQUEST","message":"messages.0.name 类型错误"}）。
      ...(typeof message.name === 'string' && message.name ? { name: message.name } : {}),
    })),
    sections,
    budget: {
      allocated: pyInt(getOr(budget, 'allocated', 0)),
      used: pyInt(getOr(budget, 'used', 0)),
      truncated: Boolean(getOr(budget, 'truncated', false)),
      fallback_tokenizer: Boolean(getOr(tokenizerInfo, 'fallback', true)),
    },
    context_hash: pyStr(rendered.context_hash),
    prompt_hash: pyStr(rendered.prompt_hash),
  }
  const plan = getOr(rendered, 'preset_plan', null)
  return {
    envelope,
    report: deepCopy(rendered.report),
    preset_plan: plan !== null && plan !== undefined ? deepCopy(plan) : null,
  }
}
