/**
 * Prompt 区块级分层预算器。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/prompt_budget.py`。
 *
 * 移植层差异（不影响任何可见文案与返回值形状）
 * ------------------------------------------
 *
 * - **跨批次协作者惰性加载**：源实现的顶层 `from .prompt_sections import sort_sections` 指向
 *   另一批次的目标文件 `./prompt-sections.js`；静态 import 会让本模块在它落盘前整体无法加载。
 *   这里改为**惰性同步加载**（`createRequire` + 记忆化），并导出 {@link dependencies}
 *   作为注入点（与 `compiler.js` 对 `activation.js` / `budget.js` 的处置相同）。
 *   已落盘的 `./tokenizer.js` 照常静态 import。
 * - **`copy.deepcopy`** → {@link deepCopy}：源实现用它隔离"输入区块对象"与"报告里的区块对象"
 *   （预算层改写 `estimated_tokens` / `included` / `excluded_reason` 时**不得**污染调用方的
 *   区块）。JS 用结构化递归复制（保留原值，不经 JSON 文本往返），行为等价。
 * - **异常类名照抄**：`PromptBudgetError` 与 `MandatoryBudgetError`（后者继承前者），
 *   `MandatoryBudgetError` 的 `message` 与源实现 f-string 逐字相同，`report` 字段照抄，
 *   `to_dict()` → {@link MandatoryBudgetError#toJSON}（返回 `report` 的深拷贝）。
 *
 * @module runtime/prompt-budget
 */

import { createRequire } from 'node:module'

import { Tokenizer } from './tokenizer.js'

/** 缺省模型名（源实现 `model: str = "unknown-model"`）。 */
const DEFAULT_MODEL = 'unknown-model'

/** Prompt 区块预算无法满足。 */
export class PromptBudgetError extends Error {
  /**
   * @param {string} message - 中文原因（与源实现逐字相同）。
   */
  constructor(message) {
    super(message)
    this.name = 'PromptBudgetError'
  }
}

/**
 * mandatory 区块本身已经超过预算，必须显式处理。
 *
 * 源实现构造时就把报告拼进 `message`：`mandatory Prompt 区块超预算：需要 {mandatory_tokens}，
 * 预算 {budget_tokens}，缺口 {deficit}`；`report` 保留原始报告对象（源实现不复制，
 * {@link MandatoryBudgetError#toJSON} 才深拷贝）。
 *
 * @extends PromptBudgetError
 */
export class MandatoryBudgetError extends PromptBudgetError {
  /**
   * @param {{mandatory_tokens: number, budget_tokens: number, deficit: number}} report - 失败报告。
   */
  constructor(report) {
    super(
      `mandatory Prompt 区块超预算：需要 ${report.mandatory_tokens}，`
      + `预算 ${report.budget_tokens}，缺口 ${report.deficit}`,
    )
    this.name = 'MandatoryBudgetError'
    /** 失败报告（字段与源实现逐字相同）。 */
    this.report = report
  }

  /**
   * 源实现 `to_dict()`：返回报告的**深拷贝**，调用方改写不影响本异常。
   * @returns {Record<string, unknown>} 报告副本。
   */
  toJSON() {
    return deepCopy(this.report)
  }

  /**
   * 源实现的 `to_dict()` 名字（JS 侧保留，便于逐字对照源测试）。
   * @returns {Record<string, unknown>} 报告副本。
   */
  to_dict() {
    return this.toJSON()
  }
}

/** 惰性 `require`（`prompt-sections.js` 属其它批次）。 */
const _require = createRequire(import.meta.url)

/** `prompt-sections.js` 的 specifier（相对本文件）。 */
const SECTIONS_SPECIFIER = './prompt-sections.js'

/**
 * 跨批次协作者注入点。
 *
 * 生产运行时保持 `null`（由惰性加载解析）；测试可临时替换为行为等价的替身，替换后请复原。
 * 注入 `null`/`undefined` 等价于"未注入"。
 *
 * @type {{sortSections: ((sections: Iterable<Record<string, unknown>>) => Record<string, unknown>[])|null}}
 */
export const dependencies = {
  sortSections: null,
}

/** 已加载的跨批次模块（记忆化）。 */
let _sectionsModule = null

/**
 * 惰性加载 `./prompt-sections.js`。
 *
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {PromptBudgetDependencyError} 模块缺失或加载失败（Python 侧不可能出现，这里大声失败）。
 */
function loadSectionsModule() {
  if (_sectionsModule === null) {
    try {
      _sectionsModule = _require(SECTIONS_SPECIFIER)
    } catch (error) {
      throw new PromptBudgetDependencyError(
        `依赖模块无法加载：${SECTIONS_SPECIFIER}：${error?.message ?? error}`,
        { specifier: SECTIONS_SPECIFIER, cause: error },
      )
    }
  }
  return _sectionsModule
}

/**
 * 跨批次协作者缺失（移植层新增；Python 侧 import 一定成功）。
 * @extends PromptBudgetError
 */
export class PromptBudgetDependencyError extends PromptBudgetError {
  /**
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文（`specifier` / `cause`）。
   */
  constructor(reason, details = {}) {
    super(reason)
    this.name = 'PromptBudgetDependencyError'
    this.code = 'PROMPT_BUDGET_DEPENDENCY_MISSING'
    this.details = details
  }
}

/**
 * 解析 `sortSections`：先看注入点，再惰性加载同目录模块。
 *
 * @returns {(sections: Iterable<Record<string, unknown>>) => Record<string, unknown>[]} 排序器。
 * @throws {PromptBudgetDependencyError} 模块缺失或缺少该导出。
 */
function sortSectionsCollaborator() {
  const injected = dependencies.sortSections
  if (injected !== null && injected !== undefined) return injected
  const loaded = loadSectionsModule()
  const value = loaded?.sortSections ?? loaded?.sort_sections
  if (typeof value !== 'function') {
    throw new PromptBudgetDependencyError(`依赖缺少导出：${SECTIONS_SPECIFIER} 的 sortSections`, {
      specifier: SECTIONS_SPECIFIER,
      name: 'sortSections',
    })
  }
  return value
}

/**
 * `copy.deepcopy` 的结构化等价物。
 *
 * 保留 `NaN` / `Infinity` / 负零等原值（不经 JSON 文本往返，避免 `JSON.stringify` 把它们
 * 变成 `null`），只复制数组与普通对象，其余标量原样返回。
 *
 * @template T
 * @param {T} value - 待复制值。
 * @returns {T} 副本。
 */
function deepCopy(value) {
  if (Array.isArray(value)) return value.map((item) => deepCopy(item))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = deepCopy(item)
    return out
  }
  return value
}

/**
 * 按区块整块分配预算；0 表示不限制，但仍记录 token 信息。
 *
 * 与源实现一致的行为契约：
 * - 先在**副本**上写入 `estimated_tokens` / `included`，mandatory 区块永远入选；
 * - `budget_tokens > 0` 且 mandatory 总量超预算 → 抛 {@link MandatoryBudgetError}
 *   （报告含 `error: "mandatory_over_budget"`、`mandatory_ids`、`sections`、`suggestions`）；
 * - 返回对象含 `sections`（全部，含 `included` 与可能的 `excluded_reason: "budget"`）、
 *   `included_sections`、`excluded_sections`、`budget`、`tokenizer` 五段；
 * - `tokenizer.warning` 是各区块 warning 去重后的 `"; "` 连接（源实现 `dict.fromkeys` 保序去重）。
 *
 * @param {Iterable<Record<string, unknown>>} sections - Prompt 区块（**不会被就地修改**）。
 * @param {number} budgetTokens - 预算额度；0 表示不限制。
 * @param {{model?: string, tokenizer?: unknown}} [options] - `model` 缺省 `"unknown-model"`；
 *   `tokenizer` 可以已是 {@link Tokenizer} 实例，也可以是后端对象/`null`。
 * @returns {{sections: object[], included_sections: object[], excluded_sections: object[],
 *   budget: {allocated: number, used: number, mandatory_tokens: number, truncated: boolean,
 *   dropped: object[]}, tokenizer: {model: string, exact: boolean, fallback: boolean,
 *   backend: string, warning: string|null}}} 分配报告。
 * @throws {TypeError} `budget_tokens` 不是非负整数（文案 `"budget_tokens 必须是非负整数"`，
 *   同源实现的 `ValueError`；JS 侧没有 `ValueError`，按同构的 `TypeError` 抛出以便
 *   `catch (error)` 分支仍能识别"参数非法"）。
 * @throws {MandatoryBudgetError} mandatory 区块本身超预算。
 */
export function allocatePromptBudget(sections, budgetTokens, options = {}) {
  const model = options.model === undefined || options.model === null ? DEFAULT_MODEL : options.model
  if (
    typeof budgetTokens !== 'number'
    || typeof budgetTokens === 'boolean'
    || !Number.isInteger(budgetTokens)
    || budgetTokens < 0
  ) {
    throw new TypeError('budget_tokens 必须是非负整数')
  }
  const injected = options.tokenizer
  const counter = injected instanceof Tokenizer ? injected : new Tokenizer(injected ?? null)
  const ordered = sortSectionsCollaborator()(sections)
  /** @type {ReturnType<Tokenizer['countTextInfo']>[]} */
  const tokenizerInfos = []
  for (const section of ordered) {
    const info = counter.countTextInfo(section.text, model)
    section.estimated_tokens = info.tokens
    section.included = false
    tokenizerInfos.push(info)
  }

  const mandatory = ordered.filter((section) => section?.mandatory === true)
  const mandatoryTokens = mandatory.reduce((total, section) => total + section.estimated_tokens, 0)
  if (budgetTokens > 0 && mandatoryTokens > budgetTokens) {
    throw new MandatoryBudgetError({
      error: 'mandatory_over_budget',
      budget_tokens: budgetTokens,
      mandatory_tokens: mandatoryTokens,
      deficit: mandatoryTokens - budgetTokens,
      mandatory_ids: mandatory.map((section) => section.id),
      sections: mandatory.map((section) => deepCopy(section)),
      suggestions: [
        '提高 budget_tokens，至少覆盖 mandatory_tokens。',
        '压缩或拆分 mandatory 区块，但不得静默删除其事实或禁知边界。',
      ],
    })
  }

  let used = 0
  for (const section of ordered) {
    const cost = section.estimated_tokens
    if (section?.mandatory === true) {
      section.included = true
      used += cost
    } else if (budgetTokens === 0 || used + cost <= budgetTokens) {
      section.included = true
      used += cost
    } else {
      section.included = false
      section.excluded_reason = 'budget'
    }
  }

  const included = ordered.filter((section) => section.included).map((section) => deepCopy(section))
  const excluded = ordered.filter((section) => !section.included).map((section) => deepCopy(section))
  const fallback = tokenizerInfos.some((info) => info.fallback === true)
  const warnings = orderedWarnings(tokenizerInfos)
  return {
    sections: ordered.map((section) => deepCopy(section)),
    included_sections: included,
    excluded_sections: excluded,
    budget: {
      allocated: budgetTokens,
      used,
      mandatory_tokens: mandatoryTokens,
      truncated: excluded.length > 0,
      dropped: excluded.map((section) => ({
        id: section.id,
        reason: section.excluded_reason ?? 'budget',
      })),
    },
    tokenizer: {
      model,
      exact: !fallback,
      fallback,
      backend: fallback ? 'heuristic' : 'injected',
      warning: warnings.length === 0 ? null : warnings.join('; '),
    },
  }
}

/**
 * 各区块 warning 的保序去重（源实现 `dict.fromkeys` 的等价物）。
 * @param {{warning: string|null}[]} infos - tokenizer 计数信息。
 * @returns {string[]} 去重后的 warning 列表。
 */
function orderedWarnings(infos) {
  const seen = new Set()
  const out = []
  for (const info of infos) {
    if (!info?.warning) continue
    if (seen.has(info.warning)) continue
    seen.add(info.warning)
    out.push(info.warning)
  }
  return out
}

/** 源实现的 `__all__`。 */
export const __all__ = ['MandatoryBudgetError', 'PromptBudgetError', 'allocate_prompt_budget']

/** `snake_case` 别名（源实现的公开名）。 */
export const allocate_prompt_budget = allocatePromptBudget
