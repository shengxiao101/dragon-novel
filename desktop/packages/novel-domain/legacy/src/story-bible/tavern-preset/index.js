/**
 * 酒馆（SillyTavern）预设运行时 —— 设定侧与创作侧共用的唯一实现。
 *
 * 模块
 * ----
 * - `./macros.js` —— `{{…}}` 宏求值（变量族 / 控制宏 / 运行时宏映射）；
 * - `./preset.js` —— 类型判别、采样参数、顺序块选择、提示词块提取；
 * - `./plan.js` —— 按酒馆投放顺序合成 Prompt 编排。
 *
 * 设计原则
 * --------
 * 1. **和酒馆一样**：顺序块默认取对话补全的 `dummyId = 100001`；提示词正文按
 *    `evaluateMacros` 求值（不是剥离）；投放位置 = `prompt_order` 顺序。
 * 2. **确定性**：解析与渲染只依赖**预设文件内容**与调用方传入的 {@link MacroScope}。
 *    同一预设 + 同一初始 scope **逐字节可复现**——但"同一 scope"包含它所携带的
 *    `rng_seed` 与 `now`：不固定种子就是真随机（与酒馆一致），不固定时钟就取当前时间。
 *    调用方每次必须新建 scope，不要复用已经求值过的实例。
 * 3. **单一实现**：novel-maker 通过 `runtime.preset_adapter` 复用本包，不存在第二份逻辑。
 *
 * 与源 `__init__.py` 的差异（**只有一处，且是刻意的**）
 * --------------------------------------------------
 * 源包的 `__init__.py` 不转发 `env` 子模块的成员；JS 侧的 `novel-maker` 适配层
 * （`runtime/preset-adapter.js` 的 `sharedEnvValue`）在 `env.js` 兄弟模块缺失时
 * 会回退到 barrel 命名空间，因此这里把 `env` 的公开成员**平铺 re-export**。
 * 这是跨批次接口契约要求的最小超集，不改变任何行为。
 *
 * @module story-bible/tavern-preset
 */

// --- macros（源 `from .macros import …`） ---------------------------------
export { MacroScope, evaluateMacros, findUnresolvedMacros, knownRuntimeNames } from './macros.js'

// --- plan（源 `from .plan import …`） -------------------------------------
export {
  MARKER_TO_SECTION_KINDS,
  TASK_MARKER_PREFERENCE,
  ZONES,
  buildPlan,
  planMessages,
  summarizePlan,
  zoneTexts,
} from './plan.js'

// --- preset（源 `from .preset import …`） ---------------------------------
export {
  DEFAULT_ORDER_ID,
  HISTORY_MARKERS,
  MARKER_IDENTIFIERS,
  MATERIAL_MARKERS,
  REPETITION_PENALTY_MIN,
  ST_OPENAI_DUMMY_ID,
  ST_PENALTY_RANGE,
  ST_PROMPT_MANAGER_DEFAULT_DUMMY_ID,
  PresetError,
  PresetResolution,
  defaultPresetsDir,
  detectPresetType,
  extractPromptBlocks,
  extractPromptSegments,
  findPresetFile,
  presetSamplingFields,
  resolvePreset,
  selectPromptOrder,
} from './preset.js'

// --- env（源 `__init__.py` 未转发；见模块头的差异说明） --------------------
export {
  DEFAULT_USER,
  GROUP_SEPARATOR,
  characterNames,
  deriveEnv,
  isGroupEnv,
  resolveNameMacros,
} from './env.js'

// --- divergences（源包同样未在 `__init__.py` 转发，这里一并暴露给审计） ----
export { DIVERGENCE_TAG_PREFIX, DIVERGENCES, REASONS } from './divergences.js'

/**
 * 本入口转发的公开名字（对应源包 `__init__.py` 的 `__all__`，逐名一一对应）。
 * @type {ReadonlyArray<string>}
 */
export const __ALL__ = Object.freeze([
  'DEFAULT_ORDER_ID',
  'HISTORY_MARKERS',
  'MARKER_IDENTIFIERS',
  'MARKER_TO_SECTION_KINDS',
  'MATERIAL_MARKERS',
  'MacroScope',
  'PresetError',
  'PresetResolution',
  'REPETITION_PENALTY_MIN',
  'ST_OPENAI_DUMMY_ID',
  'ST_PENALTY_RANGE',
  'ST_PROMPT_MANAGER_DEFAULT_DUMMY_ID',
  'TASK_MARKER_PREFERENCE',
  'ZONES',
  'buildPlan',
  'defaultPresetsDir',
  'detectPresetType',
  'evaluateMacros',
  'extractPromptBlocks',
  'extractPromptSegments',
  'findPresetFile',
  'findUnresolvedMacros',
  'knownRuntimeNames',
  'planMessages',
  'presetSamplingFields',
  'resolvePreset',
  'selectPromptOrder',
  'summarizePlan',
  'zoneTexts',
])