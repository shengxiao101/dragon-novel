/**
 * Single-chapter generation and review through the unified request compiler.
 *
 * Requests are compiled and frozen before sending. Generation saves drafts and
 * review records; prose and memory publication use the authorized submission
 * services in `../host/submission-channel.js` and `../submission-service.js`.
 *
 * Preset resolution, macros, context and budgets belong to the unified compiler.
 * The legacy CLI render command remains a separate compatibility entry point.
 *
 * @module runtime/production
 */

import { unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve as pathResolve } from 'node:path'

import { NovelError, errorMessage, relativePosix } from '../lib/dsh.js'
import {
  reviewChapterDesign,
  reviewRequestConsistency,
  validateRequestDesignTypes,
} from './chapter-design.js'
import { discardWorldbookEffects, loadWorldbookState, stageWorldbookEffects as stageTimedWorldbookEffects, worldbookStateFingerprint } from '../host/worldbook-state.js'

import { validateTextTemplate } from './text-completion.js'
import { buildRevisionRequest, validateRevisionResult } from './revision.js'
import {compileUnifiedDraftRequest,observeUnifiedDraftInputs} from './unified-draft-compiler.js'
import {canonicalJson} from '../lib/json.js'
import {normalizeUsage} from '../host/unified-context-budget.js'
import {acquireGenerationReservation} from './generation-reservation.js'

/**
 * 源实现的 `__all__` 等价清单（源文件未声明 `__all__`，此处列出公开导出）。
 * @type {string[]}
 */
export const __all__ = [
  'ProductionBlocked',
  'continue_draft',
  'generate_candidate_set',
  'generate_draft',
  'require_complete_generation',
  'revise_draft',
]

/**
 * 生成参数的键与 `GenerationRequest` 字段一一对应。
 * @type {readonly string[]}
 */
export const _SAMPLING_KEYS = Object.freeze([
  'temperature', 'top_p', 'max_tokens',
  'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'logit_bias',
])

/**
 * 跨批次依赖缺失（移植期状态，Python 侧不可能出现）。
 * @type {string}
 */
export const PRODUCTION_DEPENDENCY_MISSING = 'PRODUCTION_DEPENDENCY_MISSING'

/**
 * 预设被显式指定却解析不出来时的稳定码。
 *
 * 与 `runtime/preset-adapter.js` 的同名导出**逐字一致**。本模块再导出一份，是为了让生成
 * 链路的失败码在一个地方就能取到：`commands/generate-chapter.js` 把
 * `ProductionBlocked.code` / `message` 直接送进 UI（`GENERATE_CHAPTER_ERROR: <CODE>: <原因>`），
 * 调用方因此能按码分支而不必解析文案。
 *
 * @type {string}
 */
export const PRESET_REQUIRED_UNAVAILABLE = 'PRESET_REQUIRED_UNAVAILABLE'

/**
 * 跨批次协作者无法加载时的**大声失败**。
 *
 * 源实现里这些名字都是模块级 import，Python 只有"导入成功"一种结果，因此本类**没有**
 * Python 对应物：它只服务于"另一批次的目标文件尚未落盘（或当前不可加载）"这一移植期
 * 状态，`message` 保持 `"<CODE>: <中文原因>"` 形状供上层按码分支。
 *
 * @extends NovelError
 */
export class ProductionDependencyError extends NovelError {
  /**
   * @param {string} code - 稳定诊断码，本模块只发 {@link PRODUCTION_DEPENDENCY_MISSING}。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文（`specifier` / `name` / `cause`）。
   */
  constructor(code, reason, details = {}) {
    super(code, reason, details)
    this.name = 'ProductionDependencyError'
  }
}

/**
 * 生产流程被前置门拦下。
 *
 * 源实现 `ProductionBlocked(RuntimeError)`：`code` 是稳定码，`details` 是结构化上下文；
 * `message` 在 `details` 为真值时是 `"<CODE>: <str(details)>"`，否则就是 `<CODE>` 本身。
 *
 * @extends Error
 */
export class ProductionBlocked extends Error {
  /**
   * @param {string} code - 稳定码（`DESIGN_REJECTED` / `REQUEST_DESIGN_INVALID` /
   *   `REQUEST_DESIGN_MISMATCH` / `PRESET_REQUIRED_UNAVAILABLE` / `GENERATION_INCOMPLETE` /
   *   `REVISION_REJECTED` / `SOURCE_GENERATION_MISSING` / `SOURCE_PROMPT_MISSING` /
   *   `CANDIDATE_REVIEW_FAILED`）。
   * @param {unknown} [details=null] - 结构化上下文；为**假值**时不进入 `message`。
   */
  constructor(code, details = null) {
    super(pyTruthy(details) ? `${code}: ${pyStr(details)}` : code)
    this.name = 'ProductionBlocked'
    this.code = code
    this.details = details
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
  CandidateStore: './candidates.js',
  DraftStore: './draft-store.js',
  GenerationStore: './generation-store.js',
  GenerationRequest: './model-adapter.js',
  collectStream: './model-adapter.js',
  reviewContinuity: './continuity-review.js',
  reviewNarrative: './narrative-review.js',
}

/**
 * 候选导出名（跨批次拼写兜底）：先按 camelCase 约定的移植名找，再退到源实现的
 * snake_case 名。
 * @type {Record<string, string[]>}
 */
const LAZY_ALIASES = {
  reviewContinuity: ['reviewContinuity', 'review_continuity'],
  reviewNarrative: ['reviewNarrative', 'review_narrative'],
}

/**
 * 跨批次协作者注入点，键为导出名（见 {@link LAZY_SPECIFIERS}）。
 *
 * 生产运行时全部保持 `null`（由惰性加载解析）；测试可临时替换为行为等价的替身，
 * 替换后请复原。注入 `null`/`undefined` 等价于"未注入"。
 *
 * @type {Record<string, Function|null>}
 */
export const dependencies = {
  CandidateStore: null,
  DraftStore: null,
  GenerationStore: null,
  GenerationRequest: null,
  collectStream: null,
  reviewContinuity: null,
  reviewNarrative: null,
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
 * @throws {ProductionDependencyError} 模块缺失或加载失败。
 */
function loadLazyModule(specifier) {
  let loaded = lazyModules.get(specifier)
  if (loaded === undefined) {
    try {
      loaded = require(specifier)
    } catch (error) {
      throw new ProductionDependencyError(
        PRODUCTION_DEPENDENCY_MISSING,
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
 * @throws {ProductionDependencyError} 模块缺失或缺少该导出。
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
  throw new ProductionDependencyError(
    PRODUCTION_DEPENDENCY_MISSING,
    `依赖缺少导出：${specifier} 的 ${name}`,
    { specifier, name },
  )
}

/**
 * 构造一次生成请求（`GenerationRequest`，来自跨批次 `./model-adapter.js`）。
 * @param {Record<string, unknown>} payload - 字段对象。
 * @returns {unknown} `GenerationRequest` 实例。
 * @throws {ProductionDependencyError} 协作者不可用。
 */
function newGenerationRequest(payload) {
  const RequestClass = collaborator('GenerationRequest')
  return new RequestClass(payload)
}

/**
 * 由**冻结的请求体**重建 `GenerationRequest`（审计 B02 的发送路径）。
 *
 * 发送端拿到的是产物里那份字节，而不是重新编译出来的东西。重建必须逐字段忠实：
 * `GenerationRequest` 的构造器会做 `??` 默认值填充，所以缺一个键就会**悄悄**换成一个
 * 不同的取值——那正好是"预览与发送不一致"的另一种写法。
 *
 * @param {Record<string, unknown>} payload - 冻结的请求体（`payloadOf` 的产物）。
 * @param {Record<string, unknown>} [metadata] - 请求元数据（不上线，但记录要用）。
 * @returns {object} `GenerationRequest` 实例。
 */
export function _generationRequestFromPayload(payload, metadata = {}) {
  return newGenerationRequest({ ...payload, metadata })
}

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义：`[]` / `{}` / `""` / `0` / `None` 为假，其余为真。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 按 Python 的 `bool(value)` 判定的结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 // NaN：Python 的 bool(nan) 为 True
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` 的等价渲染（只用于拼诊断文案里的取值回显）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式（`None` → `None`，`true` → `True`）。
 * @remarks 整数值的 `float` 渲染成整数字面量（JS 无法与 `int` 区分）。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/**
 * `repr(value)` 的等价渲染（容器内部逐项使用）。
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
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = quote
    for (const character of value) {
      if (character === '\\') out += '\\\\'
      else if (character === '\n') out += '\\n'
      else if (character === '\r') out += '\\r'
      else if (character === '\t') out += '\\t'
      else if (character === quote) out += `\\${character}`
      else out += character
    }
    return `${out}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (isMapping(value)) {
    return `{${Object.keys(value).map((key) => `${pyRepr(key)}: ${pyRepr(value[key])}`).join(', ')}}`
  }
  return String(value)
}

/**
 * `str(value)` 的等价渲染：字符串**不加引号**，容器按 `repr` 递归。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
 */
function pyStr(value) {
  if (typeof value === 'string') return value
  return pyRepr(value)
}

/**
 * `dict.get(key, fallback)`：只在键**不存在**时才用 fallback。
 * @param {unknown} object - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function getOr(object, key, fallback) {
  if (!isMapping(object)) return fallback
  const value = object[key]
  return value === undefined ? fallback : value
}

/**
 * `copy.deepcopy` 的 JSON 形状近似。
 * @param {unknown} value - 任意值。
 * @returns {unknown} 独立副本；标量原样返回。
 */
function deepCopy(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => deepCopy(item))
  if (value instanceof Date) return new Date(value.getTime())
  const out = {}
  for (const [key, item] of Object.entries(value)) out[key] = deepCopy(item)
  return out
}

/**
 * `int(value)` 的等价：截断方向与 Python 一致（向零取整）。
 * @param {unknown} value - 任意值。
 * @returns {number} 截断后的整数（不可转换时为 `NaN`，交由下游校验拦下）。
 */
function pyInt(value) {
  return Math.trunc(Number(value))
}

/**
 * 记录里的预设解析结果字典（`preset_resolution.to_dict()`）。
 * @param {unknown} resolution - 预设解析结果。
 * @returns {Record<string, unknown>} 字典形式。
 * @throws {TypeError} 非解析结果或已冻结产物中的普通字典。
 */
function presetToDict(resolution) {
  if (resolution !== null && resolution !== undefined) {
    if (typeof resolution.toJSON === 'function') return resolution.toJSON()
    if (typeof resolution.to_dict === 'function') return resolution.to_dict()
    // A compilation artifact stores the already serialized resolver result. JSON
    // loading removes prototype methods; its payload hash protects these bytes.
    if (isMapping(resolution) && resolution.enabled === true
      && typeof resolution.digest === 'string') return deepCopy(resolution)
  }
  throw new TypeError(`预设解析结果缺少 to_dict()：${pyRepr(resolution)}`)
}

/**
 * 读出一个"作者显式指定、却没能解析出来"的预设的结构化失败原因。
 *
 * 两个来源，按可信度排序：
 *
 * 1. 解析结果上由 `preset-adapter.resolvePreset` 挂好的**不可枚举** `unavailableReason`
 *    （同义别名 `failure`）——现场事实，能区分"共享运行时缺失"与"格式不支持"；
 * 2. 结果形状兜底：`enabled` 为假本身就是"拿不到预设"，即便原因缺席（注入的替身、
 *    第三方实现）也必须失败，不能退回静默降级。
 *
 * @param {unknown} resolution - 预设解析结果。
 * @returns {Record<string, unknown>|null} 结构化原因；解析结果确实可用时为 `null`。
 * @remarks 只在调用方判定"作者显式选了预设"之后调用；作者没选预设时**不调用**本函数。
 */

/**
 * 请求里**最终生效**的采样快照（含默认值）。
 *
 * 为什么要含默认值：派生操作（续写/修订）要精确复现首次生成的行为。只记"预设里
 * 写了什么"不够——预设没写的字段用的是构造默认值，快照必须把它们也钉死，
 * 否则"当前默认值"一变，旧记录的复现结果就跟着变。
 *
 * @param {unknown} request - `GenerationRequest` 形状的对象。
 * @returns {Record<string, unknown>} 六个采样字段的快照（含默认值）。
 */
export function _samplingFromRequest(request) {
  const snapshot = {}
  for (const key of _SAMPLING_KEYS) {
    snapshot[key] = request === null || request === undefined ? undefined : request[key]
  }
  return snapshot
}

/**
 * 派生操作沿用的采样参数。
 *
 * 优先级（检测方案 R03 第 3 条）：
 *
 * 1. 源记录里的**最终生效快照** `preset_sampling`（新记录都带）；
 * 2. 兼容回退到 `preset.sampling`（首次修复阶段写下的记录）；
 * 3. 都没有（无预设的旧记录）→ 不覆盖，沿用 `GenerationRequest` 的默认值。
 *
 * 这里刻意**不重新解析源预设文件**：文件可能已经改动，随机/时间/变量宏也可能被
 * 重复求值。复用已生成消息 + 已记录采样才是可复现的做法。
 *
 * @param {unknown} sourceRecord - 源生成记录。
 * @returns {Record<string, unknown>} 采样覆盖值（可能为空对象）。
 */
export function _samplingForDerived(sourceRecord) {
  if (!isMapping(sourceRecord)) return {}
  let snapshot = sourceRecord.preset_sampling
  if (!isMapping(snapshot)) {
    const preset = sourceRecord.preset
    snapshot = isMapping(preset) ? preset.sampling : null
  }
  if (!isMapping(snapshot)) return {}
  const resolved = {}
  for (const key of _SAMPLING_KEYS) {
    const value = snapshot[key]
    if (typeof value === 'boolean' || typeof value !== 'number') continue
    // 合法负数（frequency/presence 的 -1.1/-0.6）不能被当成"无效值"丢掉。
    resolved[key] = key === 'max_tokens' ? pyInt(value) : value
  }
  return resolved
}

/**
 * 派生记录要带上的预设审计字段（名称 / 源文件摘要 / 顺序块 / 采样）。
 * @param {unknown} sourceRecord - 源生成记录。
 * @returns {Record<string, unknown>} 审计字段子集（可能为空对象）。
 */
export function _presetAudit(sourceRecord) {
  if (!isMapping(sourceRecord)) return {}
  const audit = {}
  // Derived prose remains attached to the same chapter and frozen generation
  // context. Do not inherit the source review or output digest: those describe
  // different text and are recomputed by the derived operation.
  for (const field of ['context_packet', 'prompt_report', 'preset_binding', 'preset_plan', 'worldbook']) {
    if (isMapping(sourceRecord[field])) audit[field] = deepCopy(sourceRecord[field])
  }
  const preset = sourceRecord.preset
  if (isMapping(preset)) {
    audit.preset = deepCopy(preset)
  }
  if (isMapping(sourceRecord.generation_format)) audit.generation_format = deepCopy(sourceRecord.generation_format)
  const sampling = pyTruthy(sourceRecord.preset_sampling)
    ? sourceRecord.preset_sampling
    : _samplingForDerived(sourceRecord)
  if (pyTruthy(sampling)) {
    audit.preset_sampling = { ...sampling }
  }
  return audit
}

/**
 * 生成审计：`finish_reason` / `incomplete` / `usage`（成功与失败路径统一保留）。
 *
 * `incomplete` 必须留下来：派生记录此前丢弃它，于是"被截断的输出"在留档里
 * 与正常输出长得一模一样。
 *
 * @param {unknown} generation - 生成结果对象。
 * @param {object} [options] - 选项。
 * @param {string} [options.sourceDraftId=''] - 源草稿 ID；非空时一并写入审计。
 * @returns {Record<string, unknown>} 审计字典。
 */
export function _generationAudit(generation, options = {}) {
  const sourceDraftId = options.sourceDraftId === undefined ? '' : options.sourceDraftId
  const audit = {
    model: generation?.model,
    finish_reason: generation?.finish_reason,
    usage: generation?.usage,
    incomplete: Boolean(generation?.incomplete),
  }
  if (sourceDraftId) {
    audit.source_draft_id = sourceDraftId
  }
  return audit
}

/**
 * 派生生成（续写/修订）的**完整性门**：`incomplete` 或空白正文不得进入 `reviewed`。
 *
 * 首次生成早就有这道门（`generation_failed`），派生入口却漏了：实测空正文
 * （`text=""`、`finish_reason="stop"`）与截断正文（`incomplete=True`）都被
 * 保存成 `state=reviewed` 的正常草稿，只能靠正文长度才发现。这里沿用
 * `continue_draft` 既有的 `GENERATION_INCOMPLETE` 契约，不再新造错误码。
 *
 * @param {unknown} generation - 生成结果对象（读 `incomplete` / `text` / `finish_reason`）。
 * @param {object} options - 选项。
 * @param {string} options.operation - 派生操作名（`continue` / `revise`）。
 * @param {string} [options.sourceDraftId=''] - 源草稿 ID。
 * @returns {void}
 * @throws {ProductionBlocked} `GENERATION_INCOMPLETE`，`details` 里带 `operation` /
 *   `reason` / `finish_reason` / `source_draft_id`。
 */
export function requireCompleteGeneration(generation, options = {}) {
  const operation = options.operation
  const sourceDraftId = options.sourceDraftId === undefined ? '' : options.sourceDraftId
  if (pyTruthy(generation?.incomplete)) {
    throw new ProductionBlocked('GENERATION_INCOMPLETE', {
      operation,
      reason: '适配器报告这次生成未完成（被截断或已取消）',
      finish_reason: generation?.finish_reason,
      source_draft_id: sourceDraftId,
    })
  }
  if (String(generation?.text ?? '').trim() === '') {
    throw new ProductionBlocked('GENERATION_INCOMPLETE', {
      operation,
      reason: '适配器返回的正文为空白',
      finish_reason: generation?.finish_reason || 'empty',
      source_draft_id: sourceDraftId,
    })
  }
}

/**
 * Generate reviewed candidates with independent records and no selection.
 *
 * @param {string} projectRoot - 项目根。
 * @param {object} options - 参数（源实现的 keyword-only 参数）。
 * @param {Record<string, unknown>} options.request - 章节请求。
 * @param {Record<string, unknown>} options.chapterDesign - 章节设计。
 * @param {{generate: Function}} options.adapter - 模型适配器。
 * @param {string} options.model - 模型名。
 * @param {string} options.designId - 设计 ID。
 * @param {number} [options.count=2] - 候选数量，必须是 2..10 的整数。
 * @param {string} [options.idPrefix='candidate'] - ID 前缀。
 * @param {number|null} [options.budgetTokens=null] - 整条请求的 token 预算。
 * @param {Record<string, unknown>|null} [options.continuityFacts=null] - 连续性事实。
 * @param {unknown} [options.tokenizer=null] - token 计数器。
 * @returns {Promise<Record<string, unknown>[]>} 候选记录数组（**不选择**任何一项）。
 * @throws {NovelError} `code` 为 `CANDIDATE_COUNT_RANGE`、`message` 为
 *   `CANDIDATE_COUNT_RANGE: 2..10`（源实现的 `ValueError`）。
 * @throws {ProductionBlocked} 某个候选没有通过审阅（`CANDIDATE_REVIEW_FAILED`）。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 副作用：写 `.novel-runtime/drafts`、`.novel-runtime/generations`、
 *   `.novel-runtime/candidates`；**不**写 `main/`、**不**写 `memory/`、**不**选择候选。
 */
export async function generateCandidateSet(projectRoot, options = {}) {
  const {
    request,
    chapterDesign,
    adapter,
    model,
    designId,
    count = 2,
    idPrefix = 'candidate',
    budgetTokens = null,
    continuityFacts = null,
    tokenizer = null,
  } = options
  if (typeof count === 'boolean' || !Number.isInteger(count) || !(count >= 2 && count <= 10)) {
    throw new NovelError('CANDIDATE_COUNT_RANGE', '2..10')
  }
  const root = pathResolve(projectRoot)
  const StoreClass = collaborator('CandidateStore')
  const store = new StoreClass(root)
  const output = []
  for (let index = 1; index <= count; index += 1) {
    const recordId = `${idPrefix}-G${index}`
    const draftId = `${idPrefix}-D${index}`
    const candidateId = `${idPrefix}-C${index}`
    const result = await generateDraft(root, {
      request,
      chapterDesign,
      adapter,
      model,
      recordId,
      draftId,
      budgetTokens,
      continuityFacts,
      tokenizer,
    })
    if (result.state !== 'reviewed') {
      throw new ProductionBlocked('CANDIDATE_REVIEW_FAILED', { record_id: recordId, state: result.state })
    }
    const candidate = store.create(
      pyInt(isMapping(chapterDesign) ? chapterDesign.chapter : undefined),
      designId,
      result.draft,
      {
        candidate_id: candidateId,
        metadata: {
          generation_record_id: recordId,
          draft_id: draftId,
          review: result.review,
        },
      },
    )
    candidate.generation_record_id = recordId
    output.push(candidate)
  }
  return output
}

/**
 * Generate, review and store a draft without touching `main/` or memory.
 *
 * @param {string} projectRoot - 项目根。
 * @param {object} options - 参数（源实现的 keyword-only 参数）。
 * @param {Record<string, unknown>} options.request - 章节请求。
 * @param {Record<string, unknown>} options.chapterDesign - 章节设计。
 * @param {{generate: Function, stream?: Function}} options.adapter - 模型适配器。
 * @param {string} options.model - 模型名。
 * @param {string} options.recordId - 生成记录 ID。
 * @param {string} options.draftId - 草稿 ID。
 * @param {number|null} [options.budgetTokens=null] - 整条请求的 token 预算（`null` 时用
 *   请求里的 `budget_tokens`）。
 * @param {Record<string, unknown>|null} [options.continuityFacts=null] - 连续性事实。
 * @param {unknown} [options.tokenizer=null] - token 计数器。
 * @param {boolean} [options.stream=false] - 是否走流式收集。
 * @param {unknown} [options.cancellation=null] - 取消令牌（源实现的 `CancellationToken`）。
 *   **两条路径都生效**：流式交给 `collectStream`（每追加一块之前检查，返回已收到的片段、
 *   `finish_reason: "cancelled"`），非流式交给 `adapter.generate(request, { cancellation })`
 *   （每次请求之前与每次重试之间检查，返回空结果）。两者都走下面的 `generation_failed` 分支，
 *   因此**取消后不会落草稿**。令牌在模型调用**返回之后**还会再查一次：停止与完成同时到达时
 *   取消优先，否则会出现"界面说已取消、生成却报了成功并落盘"的矛盾。
 * @param {string|null} [options.presetsDir=null] - 预设目录；`null` 时取 `defaultPresetsDir`。
 * @param {object|null} [options.presetBinding=null] - 本次生成使用的预设绑定解析结果
 *   （哪个层选中的预设、钉在哪一条修订）。写进生成记录的 `preset_binding`：设计 §4.8
 *   要求「每次任务保存解析后的有效配置和来源」，而修订号就是"已有任务继续使用开始时的
 *   快照"成立的原因（编辑预设落成新修订，已开始的任务仍指向它开始的那一条）。
 * @returns {Promise<Record<string, unknown>>} 结果记录：`state` ∈ `reviewed` /
 *   `review_failed` / `generation_failed`（后者仍会留下生成记录，**不**留草稿）。
 *   唯一的例外是**已取消且一个字符都没有**的 `generation_failed`：没有片段可保留，
 *   连生成记录也不写（见该分支的注释）。
 * @throws {ProductionBlocked} `DESIGN_REJECTED` / `REQUEST_DESIGN_INVALID` /
 *   `REQUEST_DESIGN_MISMATCH` —— 全部发生在**模型调用与任何落盘之前**。
 * @throws {ProductionBlocked} `PRESET_REQUIRED_UNAVAILABLE` —— 作者在章节设计里显式指定了
 *   `preset`，但预设适配层解析不出可用结果（共享 preset 运行时缺失 / `source_format`
 *   不受支持 / 指定名字找不到文件 / 解析没产出结果）。同样发生在**模型调用与任何落盘之前**，
 *   `details` 为 `{preset, presets_dir, kind, reason[, probe]}`。作者**没有**指定预设时
 *   不受影响：照旧按无预设编译，不报错。
 * @throws {ProductionDependencyError} 跨批次协作者不可用（含审阅模块缺失）。
 * @remarks 副作用：写 `.novel-runtime/generations` 与 `.novel-runtime/drafts`；
 *   草稿落盘失败时回收本次生成记录并原样重抛。**不**写 `main/`、**不**写 `memory/`。
 */
/**
 * 编译阶段：把一次生成的**输入**变成一条不可变的待发送请求。
 *
 * ## 为什么单独抽出来（审计 B02）
 *
 * 旧实现里"编译"与"发送"长在同一个函数里，于是**没有任何办法在不调用模型的前提下**取得
 * "这次到底会发出去什么"。预览页只能退而求其次，用 compat 预设子系统的
 * `compileGenerationEnvelope` 编译一份**看起来等价**的东西——两条路径各自正确，但没有任何
 * 东西能证明它们给出同一条请求。作者批准的是 A，模型收到的可能是 B。
 *
 * 抽出来之后，预览与生成调用的是**同一个函数**，产物就是它返回的 `generationRequest`。
 *
 * ## 这个函数不做什么
 *
 * - **不调用模型**，不读适配器。
 * - **不落生成记录、不落草稿**——那些是发送之后的提交点（设计 §4.5）。
 * - **不暂存世界书时效差分，也不推进时钟**。生成发送在编译和预算校验成功后暂存；
 *   章节提交才应用差分并推进时钟。
 *
 * ## 前置门
 *
 * 三道门（设计门、类型门、跨对象一致性门）都在这里，因此预览**同样**会被它们拦下——
 * 一个"预览说没问题、生成说设计不合法"的界面是最难解释的那种矛盾。
 *
 * @param {unknown} projectRoot - 作品根目录。
 * @param {object} options - 编译输入。
 * @param {unknown} options.request - 章节请求。
 * @param {unknown} options.chapterDesign - 章节设计。
 * @param {string} options.model - 模型名。
 * @param {string} options.recordId - 生成记录 id（`request_id` 由它派生）。
 * @param {number|null} [options.budgetTokens] - 请求预算。
 * @param {unknown} [options.tokenizer] - 分词器标识。
 * @param {string|null} [options.presetsDir] - 预设目录；缺省取作品的默认目录。
 * @param {unknown} [options.worldbookState] - 世界书状态；缺省从作品读取。
 * @returns {object} 编译结果。
 * @throws {ProductionBlocked} `DESIGN_REJECTED` / `REQUEST_DESIGN_INVALID` /
 *   `REQUEST_DESIGN_MISMATCH` / `PRESET_REQUIRED_UNAVAILABLE`——全部发生在**模型调用与任何落盘之前**。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 世界书时效状态只读；已命中的派生条目仍可能刷新其投影文件。
 */
function assertUnifiedDraftCurrent(root,options,compiled) {
  if(compiled.finalPromptDiagnostics?.withinBudget===false)throw new ProductionBlocked('FINAL_PROMPT_OVER_BUDGET',{reason:'完整必要资料超过上下文预算；请求未发送'})
  if(!compiled.snapshotInputs?.unifiedSources)throw new ProductionBlocked('PREVIEW_STALE',{reason:'旧预览缺少统一资料快照，请重新预览'})
  const observed=observeUnifiedDraftInputs(root,options)
  const fields=['unifiedSources','preset','worldbook','worldbookState','request','chapterDesign','model','connectionSnapshot','promptMode','protocol','textTemplate','budgetTokens']
  const changedFields=fields.filter(key=>canonicalJson(observed[key]??null)!==canonicalJson(compiled.snapshotInputs[key]??null))
  if(changedFields.length)throw new ProductionBlocked(changedFields.includes('worldbookState')?'WORLD_BOOK_STATE_CHANGED':'STALE_SOURCE',{reason:'生成所依据的资料或配置已变化，请重新预览',changedFields})
}

export function compileDraftRequest(projectRoot, options = {}) {
  const { request, chapterDesign, protocol = 'chat-completion', textTemplate = {}, promptMode = 'cache-first' } = options
  if (!['chat-completion', 'text-completion'].includes(protocol)) throw new ProductionBlocked('ADAPTER_PROTOCOL_UNSUPPORTED')
  validateTextTemplate(textTemplate)
  if (promptMode !== 'strict' && promptMode !== 'cache-first') {
    throw new ProductionBlocked('PROMPT_MODE_INVALID', { prompt_mode: promptMode })
  }
  const designReview = reviewChapterDesign(chapterDesign)
  if (!designReview.ok) {
    throw new ProductionBlocked('DESIGN_REJECTED', designReview.errors)
  }

  // 跨对象一致性门：请求与设计**各自**合法，合起来仍可能矛盾（请求第 2 章、设计第 99 章；
  // 请求 POV 是苏璃、设计选的是别人）。此前没有任何门拦这件事：模型照常被调用、记录与
  // 草稿照常保存成 reviewed，而上下文包按请求组装、目标按设计写——当前章、历史窗口与
  // 知情过滤彼此错位。必须在模型调用与任何落盘之前拦。
  //
  // 先查**字段结构**再查交叉一致性：把非法值（浮点章号、负章号、把 POV 写成对象数组）
  // 折成"未声明"会让原始矛盾内容照样进入提示词——实测三种类型错误各调用模型 1 次。
  const typed = validateRequestDesignTypes(request, chapterDesign)
  if (!typed.ok) {
    throw new ProductionBlocked(
      'REQUEST_DESIGN_INVALID',
      {
        errors: typed.errors,
        request: {
          chapter: isMapping(request) ? getOr(request, 'chapter', null) : null,
          pov: isMapping(request) ? getOr(request, 'pov', null) : null,
        },
        design: {
          chapter: getOr(chapterDesign, 'chapter', null),
          pov: getOr(chapterDesign, 'pov', null),
        },
      },
    )
  }
  const consistency = reviewRequestConsistency(request, chapterDesign)
  if (!consistency.ok) {
    throw new ProductionBlocked('REQUEST_DESIGN_MISMATCH', consistency.errors)
  }

  // Both placement modes now use the unified prompt compiler.  The mode only
  // changes world-book placement; it must never select a second context or task
  // contract implementation.
  try {
    return compileUnifiedDraftRequest(resolveRoot(projectRoot), options)
  } catch (error) {
    // Keep the long-standing production API envelope for compiler-side budget
    // failures.  The unified compiler owns the calculation, but callers still
    // rely on ProductionBlocked plus snake_case diagnostics to render the
    // actionable limit in the UI.
    if (error?.code === 'FINAL_PROMPT_OVER_BUDGET') {
      const detail = Array.isArray(error.blockingItems) ? error.blockingItems[0] ?? {} : {}
      throw new ProductionBlocked('FINAL_PROMPT_OVER_BUDGET', {
        estimated_tokens: Number(detail.estimatedTokens ?? detail.estimated_tokens ?? 0),
        budget_tokens: Number(detail.inputBudget ?? detail.budget_tokens ?? 0),
        reason: String(error.message ?? '完整必要资料超过上下文预算；请求未发送'),
      })
    }
    if(typeof error?.code==='string'&&Array.isArray(error.blockingItems)) {
      throw new ProductionBlocked(error.code,{reason:error.message,blockingItems:error.blockingItems})
    }
    throw error
  }

}

/**
 * 生成一份草稿（首次生成）。
 *
 * @param {unknown} projectRoot - 作品根目录。
 * @param {object} options - 生成输入。
 * @param {object} options.adapter - 模型适配器（由调用方解析凭据后注入，绝不上线）。
 * @param {unknown} options.request - 章节请求。
 * @param {unknown} options.chapterDesign - 章节设计。
 * @param {string} options.model - 模型名。
 * @param {string} options.recordId - 生成记录 id。
 * @param {string} options.draftId - 草稿 id。
 * @param {unknown} [options.continuityFacts=null] - 连续性事实。
 * @param {boolean} [options.stream=false] - 是否走流式路径（只有它能被取消）。
 * @param {object|null} [options.cancellation=null] - 取消令牌。
 * @param {number|null} [options.budgetTokens] - 请求预算。
 * @param {unknown} [options.tokenizer] - 分词器标识。
 * @param {string|null} [options.presetsDir] - 预设目录。
 * @param {unknown} [options.worldbookState] - 世界书状态。
 * @param {object|null} [options.presetBinding=null] - 预设绑定快照，写进记录。
 * @param {object|null} [options.compiled=null] - **已经编译好的产物**（审计 B02）。
 *   传了它就不再编译：直接发送 `compiled.generationRequest`，不再激活世界书、不再展开
 *   时间宏。这是"预览与发送是同一份字节"的实现方式。
 * @returns {Promise<object>} 生成记录（`state` 为 `reviewed` / `review_failed` / `generation_failed`）。
 * @throws {ProductionBlocked} 见 {@link compileDraftRequest}；`GENERATION_INCOMPLETE` 发生在落盘之前。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 副作用：写 `.novel-runtime/generations` 与 `.novel-runtime/drafts`；
 *   草稿落盘失败时回收本次生成记录并原样重抛。**不**写 `main/`、**不**写 `memory/`。
 */
async function generateDraftUnreserved(projectRoot, options = {}) {
  // Compilation and both source checks must observe the same adapter capabilities.
  // In particular, omitting logit_bias support here changes the preset bias digest
  // and incorrectly rejects an unchanged frozen request.
  options = { ...options, capabilities: options.adapter?.capabilities ?? options.capabilities ?? null,
    protocol: options.adapter?.protocol ?? options.protocol ?? 'chat-completion',
    textTemplate: options.adapter?.textTemplate ?? options.textTemplate ?? {},
    ...(options.adapter?.workshopConnection ? {connectionSnapshot:options.adapter.workshopConnection,
      outputLimit:options.outputLimit??options.adapter.workshopConnection.outputReserve} : {}) }
  const {
    request,
    chapterDesign,
    adapter,
    model,
    recordId,
    draftId,
    continuityFacts = null,
    stream = false,
    cancellation = null,
    presetBinding = null,
    compiled: provided = null,
  } = options
  // 有产物就用产物：编译**根本不发生**，因此世界书不被激活、时间宏不被展开、预算不被
  // 重新结算。这正是审计 B02 要求的那条不变量。
  const compiled = provided === null || provided === undefined
    ? compileDraftRequest(projectRoot, options)
    : provided
  const {
    packet,
    envelope,
    promptBundle,
    worldbook,
    presetEnabled,
    presetResolution,
    presetPlan,
    generationRequest,
  } = compiled
  const unified=true
  assertUnifiedDraftCurrent(resolveRoot(projectRoot),options,compiled)
  // Both direct generation and frozen-artifact sending stage the already compiled
  // diff here. The latter must not activate a second time; the former must not
  // leave a pending diff when compilation later fails a budget check.
  const worldbookRoot = resolveRoot(projectRoot)
  const currentWorldbookState = loadWorldbookState(worldbookRoot, { unit: 'adopted_chapter_step' })
  const expectedStateFingerprint = worldbook?.report?.stateFingerprint
  if (worldbook?.enabled === true && typeof expectedStateFingerprint === 'string'
    && expectedStateFingerprint !== worldbookStateFingerprint(currentWorldbookState.state)) {
    throw new ProductionBlocked('WORLD_BOOK_STATE_CHANGED', {
      reason: '世界书时效状态在预览后发生变化，请重新预览本次请求',
    })
  }
  const existingPending = currentWorldbookState.pending
  if (existingPending !== null && existingPending.recordId !== recordId) {
    throw new ProductionBlocked('WORLD_BOOK_EFFECTS_PENDING', {
      reason: '上一条生成的世界书时效差分尚未提交或丢弃；请先处理，再生成新章节',
    })
  }
  const staged = stageTimedWorldbookEffects(worldbookRoot, worldbook?.report?.timedEffectDiff, {
    unit: 'adopted_chapter_step', recordId,
  })
  if (staged.reason === 'pending_effects_unresolved') {
    throw new ProductionBlocked('WORLD_BOOK_EFFECTS_PENDING', {
      reason: '上一条生成的世界书时效差分尚未提交或丢弃；请先处理，再生成新章节',
    })
  }
  const ownsStagedEffects = staged.staged === true && staged.reason !== 'already_staged'
  let keepStagedEffects = false
  try {
  let generation
  if (stream) {
    generation = await collaborator('collectStream')(
      adapter.stream(generationRequest, { cancellation }),
      { cancellation, model },
    )
  } else {
    // 非流式也要把取消令牌交下去：`adapter.generate` 在每次请求之前与每次重试之间检查它，
    // 已取消时返回 `finish_reason: "cancelled"` 的空结果。此前这里只传了 `generationRequest`，
    // 于是 `stream: false` 时作者点「停止生成」没有任何效果——整段生成照跑完、结果照落盘。
    generation = await adapter.generate(generationRequest, { cancellation })
  }
  // 取消与完成同时到达时，**取消赢**。
  //
  // `collectStream` 只在**追加每一块之前**检查令牌，所以"停止"若落在最后一块被消费之后、
  // 流结束之前，那一轮循环已经没有下一次检查了：整段正文会被当成完整结果落盘、状态报
  // `reviewed`，而同一时刻 `cancelGeneration` 已经对界面回报「已停止」（`cancelGeneration`
  // 返回 `ok: true`，界面据此显示 CANCELLED_BY_AUTHOR）。两块屏幕于是互相矛盾——一个说
  // 取消了，一个说生成完了。非流式同理：适配器若不认令牌，整段正文照样落盘。
  //
  // 令牌一旦置位就是作者的最终决定，因此这里补上最后一道检查：结果一律按取消处理。
  // 已收到的正文不丢——它照旧作为片段写进生成记录（`generation_failed`），只是不再
  // 落成可提交的草稿。
  if (cancellation !== null && cancellation.cancelled === true
    && String(generation?.finish_reason ?? '') !== 'cancelled') {
    generation = {
      text: generation?.text,
      model: generation?.model,
      finish_reason: 'cancelled',
      usage: generation?.usage,
      incomplete: true,
    }
  }
  let sourceError=null
  if(unified&&generation?.finish_reason!=='cancelled')try{assertUnifiedDraftCurrent(worldbookRoot,options,compiled)}catch(error){sourceError=error}
  if (sourceError || pyTruthy(generation?.incomplete) || String(generation?.text ?? '').trim() === '') {
    const failed = {
      state: 'generation_failed',
      record_id: recordId,
      draft_id: draftId,
      context_packet: packet,
      prompt_envelope: envelope,
      prompt_report: promptBundle.report,
      ...(unified?{unified_inputs:compiled.snapshotInputs,prompt_diagnostics:compiled.finalPromptDiagnostics}:{}),
      ...(sourceError?{code:sourceError.code??'STALE_SOURCE',reason:String(sourceError.message??sourceError)}:{}),
      draft: generation?.text,
      usageNormalized:normalizeUsage(generation?.usage??{},adapter?.provider??null),
      generation: {
        model: generation?.model,
        finish_reason: sourceError?'source_changed':generation?.finish_reason || 'empty',
        usage: generation?.usage,
        incomplete: true,
      },
    }
    // 取消且**一个字符都没有**时不留记录：没有片段可"保留"，落一份空记录只会在候选列表里
    // 多出一条永远不可提交的噪声。取消发生在请求发出之前时正是这一路径（非流式取消就是
    // 这样：`adapter.generate` 直接返回空结果，一次模型调用都没花）。
    //
    // 有片段时照旧落盘：设计 §4.2 要求「保留片段为未完成」，`tests/generation-cancel.test.mjs`
    // 就是这条契约的护栏（它断言 `rec-cancel.json` 在盘上、且能经候选服务读回）。
    const cancelledNothing = String(generation?.finish_reason ?? '') === 'cancelled'
      && String(generation?.text ?? '').trim() === ''
    if (cancelledNothing) return failed
    const generationStore = new (collaborator('GenerationStore'))(resolveRoot(projectRoot))
    const generationPath = generationStore.save(recordId, failed)
    failed.generation_record_path = relativePosix(generationPath, resolveRoot(projectRoot))
    return failed
  }

  const hardReview = collaborator('reviewContinuity')(
    generation.text,
    continuityFacts === null || continuityFacts === undefined ? {} : continuityFacts,
  )
  const softReview = collaborator('reviewNarrative')(generation.text, { design: chapterDesign })
  const state = pyTruthy(hardReview.hard_failures) ? 'review_failed' : 'reviewed'
  const result = {
    state,
    ...(unified?{unified_inputs:compiled.snapshotInputs,prompt_diagnostics:compiled.finalPromptDiagnostics}:{}),
    generation_format: { protocol: adapter?.protocol ?? 'chat-completion', textTemplate: deepCopy(generationRequest.metadata?.textTemplate ?? {}) },
    record_id: recordId,
    draft_id: draftId,
    context_packet: packet,
    prompt_envelope: envelope,
    prompt_report: promptBundle.report,
    draft: generation.text,
    usageNormalized:normalizeUsage(generation.usage??{},adapter?.provider??null),
    generation: {
      model: generation.model,
      finish_reason: generation.finish_reason,
      usage: generation.usage,
      incomplete: generation.incomplete,
    },
    review: {
      hard_failures: hardReview.hard_failures,
      soft_findings: softReview.soft_findings,
      reviewed_text_hash: hardReview.reviewed_text_hash,
    },
    ...(presetEnabled ? { preset: presetToDict(presetResolution) } : {}),
    // **Which binding layer chose this preset**, and the revision it pinned.
    //
    // Design §4.8: 「每次任务保存解析后的有效配置和来源；已有任务继续使用开始时的快照，
    // 不能被编辑预设的操作悄悄改变」. The revision number is what makes that second
    // half true — an edit lands as a **new** revision, so a task that has started
    // keeps pointing at the one it started with. The scope is the "来源" half: it
    // answers "why did this chapter use that preset" without archaeology.
    //
    // Absent when the caller resolved nothing (the CLI, a derived run), which is
    // different from a resolution that found nothing — that one is present with
    // `scope: 'none'` and is a fact worth recording.
    ...(presetBinding !== null && typeof presetBinding === 'object' ? { preset_binding: deepCopy(presetBinding) } : {}),
    ...(pyTruthy(presetPlan) ? { preset_plan: presetPlan } : {}),
    // Which world-book entries reached **this** prompt, and why the rest did not.
    // A record that cannot answer that cannot explain its own output, and the
    // design document requires the activation result to be reconstructable.
    worldbook: {
      enabled: worldbook.enabled,
      reason: worldbook.reason,
      activated: worldbook.activated,
      excluded: worldbook.excluded,
      before: worldbook.before.length,
      after: worldbook.after.length,
      atDepth: worldbook.atDepth.length,
      authorsNote: worldbook.anTop.length + worldbook.anBottom.length,
      examples: worldbook.emTop.length + worldbook.emBottom.length,
      outlets: Object.keys(worldbook.outlets),
      entries: worldbook.before.concat(worldbook.after, worldbook.atDepth, worldbook.anTop, worldbook.anBottom, worldbook.emTop, worldbook.emBottom)
        .map((entry) => ({ key: entry.key, world: entry.world, name: entry.name, role: entry.role })),
      unsupported: worldbook.unsupported,
      warnings: worldbook.warnings,
      report: worldbook.report === null ? null : {
        ...worldbook.report,
        // Compilation and preview are read-only. This is the state after sending:
        // only a reviewed candidate retains its staged effects for adoption.
        effectsStaged: state === 'reviewed' && staged.staged === true,
        effectsOps: state === 'reviewed' && staged.staged === true ? staged.ops : 0,
      },
      // ---- 角色过滤身份（审计 B-01）------------------------------------------
      //
      // 「这一轮的 characterFilter.names 是拿什么比的」必须能事后回答。同一条
      // `character_filtered`，在 `avatar_key` 模式下是酒馆语义，在 `display_name` 模式下
      // 是**降级**：前者说明条目真的不该进这一章，后者说明我们可能比错了字符串。
      // 只记一个排除计数会把这两件事混成一件，而作者能采取的行动完全不同。
      characterFilter: deepCopy(worldbook.characterFilter ?? null),
    },
    // 首次生成**最终生效**的采样快照：派生操作（续写/修订）按它复现，不重新解析
    // 预设文件。含默认值，所以"预设没写这个字段"也能精确复现。
    preset_sampling: _samplingFromRequest(generationRequest),
  }

  const root = resolveRoot(projectRoot)
  const generationPath = new (collaborator('GenerationStore'))(root).save(recordId, result)
  let draftPath
  try {
    draftPath = new (collaborator('DraftStore'))(root)
      .save(draftId, generation.text, { generation_record_id: recordId })
  } catch (error) {
    discardGenerationRecord(generationPath)
    throw error
  }
  result.generation_record_path = relativePosix(generationPath, root)
  result.draft_path = relativePosix(draftPath, root)
  keepStagedEffects = state === 'reviewed'
  return result
  } finally {
    if (ownsStagedEffects && !keepStagedEffects) {
      discardWorldbookEffects(worldbookRoot, { recordId })
    }
  }
}

/**
 * Claim record and draft identities before the provider is contacted. The write
 * stores still reject duplicates, but that is deliberately a final safeguard:
 * consuming a model call before discovering a duplicate is already too late.
 */
export async function generateDraft(projectRoot, options = {}) {
  let reservation
  try {
    reservation=acquireGenerationReservation(projectRoot,{recordId:options.recordId,draftId:options.draftId})
  } catch(error) {
    if(error?.code==='GENERATION_ID_IN_USE')throw new ProductionBlocked(error.code,{reason:error.message,conflict:error.details??null})
    throw error
  }
  try{return await generateDraftUnreserved(projectRoot,options)}
  finally{reservation.release()}
}

/**
 * `Path(project_root).resolve()` 的等价（源实现只在落盘路径上做解析）。
 * @param {unknown} projectRoot - 项目根。
 * @returns {string} 绝对路径。
 */
function resolveRoot(projectRoot) {
  return pathResolve(String(projectRoot))
}

/**
 * `generation_path.unlink(missing_ok=True)` 的等价：回收本次生成记录。
 * @param {string} generationPath - 生成记录路径。
 * @returns {void}
 * @remarks 删除失败（含文件不存在）一律忽略，绝不掩盖真正的根因。
 */
function discardGenerationRecord(generationPath) {
  try {
    unlinkSync(generationPath)
  } catch {
    // `missing_ok=True`
  }
}

/**
 * 取源草稿与它的生成记录（`DraftStore` + `GenerationStore`）。
 *
 * @param {string} projectRoot - 项目根（已解析）。
 * @param {string} sourceDraftId - 源草稿 ID。
 * @returns {[Record<string, unknown>, Record<string, unknown>]} `[草稿, 生成记录]`。
 * @throws {ProductionBlocked} `SOURCE_GENERATION_MISSING`（草稿没有关联生成记录）或
 *   `SOURCE_PROMPT_MISSING`（记录里没有可复用的 `prompt_envelope.messages`）。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 只读。
 */
export function _sourceContext(projectRoot, sourceDraftId) {
  const draft = new (collaborator('DraftStore'))(projectRoot).load(sourceDraftId)
  const recordId = pyText(getOr(draft, 'generation_record_id', ''))
  if (!recordId) {
    throw new ProductionBlocked('SOURCE_GENERATION_MISSING')
  }
  const record = new (collaborator('GenerationStore'))(projectRoot).load(recordId)
  const envelope = record.prompt_envelope
  if (!isMapping(envelope) || !Array.isArray(envelope.messages)) {
    throw new ProductionBlocked('SOURCE_PROMPT_MISSING')
  }
  return [draft, record]
}

/**
 * 落一份派生记录（生成记录 + 草稿），失败时回收本次生成记录。
 *
 * @param {string} root - 已解析的项目根。
 * @param {object} options - 参数。
 * @param {string} options.recordId - 生成记录 ID。
 * @param {string} options.draftId - 草稿 ID。
 * @param {string} options.text - 正文。
 * @param {Record<string, unknown>} options.record - 记录内容。
 * @returns {Record<string, unknown>} 记录副本，附 `generation_record_path` / `draft_path`。
 * @throws {Error} 草稿写入失败时原样重抛（本次生成记录已回收）。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 副作用：写 `.novel-runtime/generations` 与 `.novel-runtime/drafts`。
 */
export function _storeDerived(root, options) {
  const { recordId, draftId, text, record } = options
  const generationPath = new (collaborator('GenerationStore'))(root).save(recordId, record)
  let draftPath
  try {
    draftPath = new (collaborator('DraftStore'))(root)
      .save(draftId, text, { generation_record_id: recordId })
  } catch (error) {
    discardGenerationRecord(generationPath)
    throw error
  }
  const result = { ...record }
  result.generation_record_path = relativePosix(generationPath, root)
  result.draft_path = relativePosix(draftPath, root)
  return result
}

/** Freeze the actual derived protocol and refuse changes to a recorded source protocol. */
function derivedFormat(sourceRecord, adapter) {
  const protocol = adapter.protocol ?? 'chat-completion'
  if (!['chat-completion', 'text-completion'].includes(protocol)) throw new ProductionBlocked('ADAPTER_PROTOCOL_UNSUPPORTED')
  const source = sourceRecord.generation_format
  if (source?.protocol && source.protocol !== protocol) {
    throw new ProductionBlocked('SOURCE_PROTOCOL_CHANGED', { source: source.protocol, current: protocol,
      reason: '续写与修订须沿用来源任务协议，请恢复原连接协议后重试。' })
  }
  const textTemplate = protocol === 'text-completion'
    ? deepCopy(source?.protocol === protocol ? (source.textTemplate ?? {}) : (adapter.textTemplate ?? {})) : {}
  return { protocol, textTemplate }
}

/** A continuation/revision is a new frozen task, not a replay of an old history. */
async function generateUnifiedDerivedUnreserved(root,options,operation,sourceDraft,sourceRecord) {
  const sourceInputs=sourceRecord.unified_inputs??{},request=options.request??sourceInputs.request,chapterDesign=options.chapterDesign??sourceInputs.chapterDesign
  if(!request||!chapterDesign)throw new ProductionBlocked('SOURCE_TARGET_REQUIRED',{reason:'旧记录缺少任务范围，请明确章节请求和设计后再续写或修订'})
  const format=derivedFormat(sourceRecord,options.adapter)
  const sampling=_samplingForDerived(sourceRecord)
  const instruction=String(operation==='continue'?options.instruction??'':options.reason??'').trim()
  const revisionRequest=operation==='revise'?buildRevisionRequest(sourceDraft.text,options.reviewReport,{lockedFacts:options.lockedFacts,reason:options.reason??''}):undefined
  const taskOptions={...options,request,chapterDesign,mode:operation,instructions:instruction,revisionRequest,
    ...(operation==='continue'?{continuation:sourceDraft.text}:{rewriteSource:sourceDraft.text}),
    protocol:format.protocol,textTemplate:format.textTemplate,capabilities:options.adapter?.capabilities??options.capabilities,
    connectionSnapshot:options.adapter?.workshopConnection??options.connectionSnapshot??sourceInputs.connectionSnapshot,
    budgetTokens:options.budgetTokens??sourceInputs.budgetTokens,outputLimit:options.outputLimit??sampling.max_tokens,promptMode:options.promptMode??'cache-first'}
  const compiled=compileDraftRequest(root,taskOptions)
  assertUnifiedDraftCurrent(root,taskOptions,compiled)
  const evaluation=newGenerationRequest({...compiled.generationRequest.toPayload({stream:false}),...sampling,metadata:compiled.generationMetadata})
  const generation=await options.adapter.generate(evaluation,{cancellation:options.cancellation})
  let failure=null
  try {
    if(options.cancellation?.cancelled)throw new ProductionBlocked('GENERATION_INCOMPLETE',{reason:'作者已停止生成'})
    requireCompleteGeneration(generation,{operation,sourceDraftId:options.sourceDraftId})
    assertUnifiedDraftCurrent(root,taskOptions,compiled)
  }catch(error){failure=error}
  // Source configuration remains traceable; it must not overwrite the newly
  // compiled packet/report. The legacy worldbook effect lineage is retained
  // separately from the current prompt diagnostics until candidate adoption.
  const sourceAudit=_presetAudit(sourceRecord)
  delete sourceAudit.context_packet;delete sourceAudit.prompt_report;delete sourceAudit.preset
  const record={...sourceAudit,state:operation==='continue'?'draft_ready':'reviewed',operation,record_id:options.recordId,draft_id:options.draftId,
    source_draft_id:options.sourceDraftId,source_generation_id:sourceDraft.generation_record_id,draft:generation.text,
    context_packet:compiled.packet,prompt_envelope:compiled.envelope,prompt_report:compiled.promptBundle.report,
    unified_inputs:compiled.snapshotInputs,prompt_diagnostics:compiled.finalPromptDiagnostics,generation_format:format,
    generation:_generationAudit(generation,{sourceDraftId:options.sourceDraftId}),preset_sampling:_samplingFromRequest(evaluation),sampling_source:'source-generation',
    usageNormalized:normalizeUsage(generation.usage??{},options.adapter?.provider??null),
    ...(compiled.presetEnabled?{preset:presetToDict(compiled.presetResolution)}:{}),
    source_preset_audit:{record_id:sourceDraft.generation_record_id,prompt_hash:sourceRecord.prompt_envelope?.prompt_hash??null,
      binding:sourceRecord.preset_binding??null,sampling:sourceRecord.preset_sampling??null}}
  if(operation==='revise'&&!failure){
    const validation=validateRevisionResult(revisionRequest,generation.text,{expectedOriginalText:sourceDraft.text})
    const continuity=collaborator('reviewContinuity')(generation.text,options.continuityFacts??{})
    if(!validation.ok||pyTruthy(continuity.hard_failures))failure=new ProductionBlocked('REVISION_REJECTED',{revision_errors:validation.errors,hard_failures:continuity.hard_failures})
    Object.assign(record,{revision_request:revisionRequest,revision_validation:validation,review:continuity})
  }
  if(failure){
    Object.assign(record,{state:'generation_failed',code:failure.code??'GENERATION_FAILED',reason:String(failure.message??failure)})
    const path=new (collaborator('GenerationStore'))(root).save(options.recordId,record)
    throw new ProductionBlocked(record.code,{...failure.details,reason:record.reason,generation_record_path:relativePosix(path,root)})
  }
  return _storeDerived(root,{recordId:options.recordId,draftId:options.draftId,text:generation.text,record})
}

async function generateUnifiedDerived(root,options,operation,sourceDraft,sourceRecord) {
  let reservation
  try { reservation=acquireGenerationReservation(root,{recordId:options.recordId,draftId:options.draftId}) }
  catch(error) {
    if(error?.code==='GENERATION_ID_IN_USE')throw new ProductionBlocked(error.code,{reason:error.message,conflict:error.details??null})
    throw error
  }
  try{return await generateUnifiedDerivedUnreserved(root,options,operation,sourceDraft,sourceRecord)}
  finally{reservation.release()}
}

/**
 * Continue an existing draft while reusing its original Prompt context.
 *
 * @param {string} projectRoot - 项目根。
 * @param {object} options - 参数（源实现的 keyword-only 参数）。
 * @param {string} options.sourceDraftId - 源草稿 ID。
 * @param {string} options.instruction - 续写指令（空白时用默认指令）。
 * @param {{generate: Function}} options.adapter - 模型适配器。
 * @param {string} options.model - 模型名。
 * @param {string} options.recordId - 新生成记录 ID。
 * @param {string} options.draftId - 新草稿 ID。
 * @returns {Promise<Record<string, unknown>>} `state` 为 `draft_ready` 的记录。
 * @throws {ProductionBlocked} `GENERATION_INCOMPLETE`（截断或空白正文，
 *   **在落盘之前**拦下）、`SOURCE_GENERATION_MISSING`、`SOURCE_PROMPT_MISSING`。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 采样沿用**源记录里最终生效的那份**：不重新解析预设文件（可能已改动，
 *   随机/时间/变量宏也会被重复求值），只复用已记录的参数与已生成的消息。
 */
export async function continueDraft(projectRoot, options = {}) {
  if(!['cache-first','strict'].includes(options.promptMode??'cache-first'))throw new ProductionBlocked('PROMPT_MODE_INVALID')
  const root=resolveRoot(projectRoot)
  const [sourceDraft,sourceRecord]=_sourceContext(root,options.sourceDraftId)
  return generateUnifiedDerived(root,options,'continue',sourceDraft,sourceRecord)
}

/**
 * Generate a targeted revision and reject it before storage if locks fail.
 *
 * @param {string} projectRoot - 项目根。
 * @param {object} options - 参数（源实现的 keyword-only 参数）。
 * @param {string} options.sourceDraftId - 源草稿 ID。
 * @param {Record<string, unknown>} options.reviewReport - 审阅报告。
 * @param {string[]} options.lockedFacts - 锁定事实（不得在修订结果里消失）。
 * @param {{generate: Function}} options.adapter - 模型适配器。
 * @param {string} options.model - 模型名。
 * @param {string} options.recordId - 新生成记录 ID。
 * @param {string} options.draftId - 新草稿 ID。
 * @param {string} [options.reason=''] - 修订目的。
 * @param {Record<string, unknown>|null} [options.continuityFacts=null] - 连续性事实。
 * @returns {Promise<Record<string, unknown>>} `state` 为 `reviewed` 的记录。
 * @throws {ProductionBlocked} `GENERATION_INCOMPLETE`（完整性门**先于**审阅与落盘）、
 *   `REVISION_REJECTED`（锁定事实缺失或连续性硬失败）、`SOURCE_*`。
 * @throws {ProductionDependencyError} 跨批次协作者不可用。
 * @remarks 源草稿与源生成记录只读；失败时**不得**创建派生草稿。
 */
export async function reviseDraft(projectRoot, options = {}) {
  if(!['cache-first','strict'].includes(options.promptMode??'cache-first'))throw new ProductionBlocked('PROMPT_MODE_INVALID')
  const root=resolveRoot(projectRoot)
  const [sourceDraft,sourceRecord]=_sourceContext(root,options.sourceDraftId)
  return generateUnifiedDerived(root,options,'revise',sourceDraft,sourceRecord)
}
