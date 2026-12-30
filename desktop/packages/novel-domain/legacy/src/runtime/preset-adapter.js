#!/usr/bin/env node
/**
 * 酒馆（SillyTavern）预设兼容层 —— novel-maker 侧薄封装。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/preset_adapter.py`。
 *
 * **唯一的实现**在设定侧 `novel-setting-skill/.../tavern_preset/`（JS 目标
 * `packages/novel-setting/src/story-bible/tavern-preset/`）：解析、宏求值、顺序块选择与
 * 投放编排都只在那一处，本模块只负责把它加载进来并保持 novel-maker 既有的公开 API
 * （`resolvePreset` / `PresetResolution` / `defaultPresetsDir` / `findPresetFile` /
 * `presetSamplingFields` …）。
 *
 * 与酒馆的对齐点（详见共享包文档）
 * --------------------------------
 * - 顺序块默认取**酒馆对话补全**的 `promptOrder.dummyId = 100001`
 *   （`SillyTavern/public/scripts/openai.js`），不是 `PromptManager` 类的默认 100000；
 * - 提示词正文按 `evaluateMacros` **求值**（不是剥离）：`{{setvar}}` → `{{getvar}}` 的链路
 *   因此成立，`enhanceDefinitions`（破限）能读到 `jailbreak` 变量块定义的文本；
 * - 投放顺序 = `prompt_order` 顺序，`enhanceDefinitions` 落在资料区之前，尾部条目
 *   （选项 / 格式姬 / 快速模式）排在创作准则之后。
 *
 * 确定性边界
 * ----------
 * 预设文件本身是静态 JSON；解析只依赖调用方传入的 `MacroScope`。"同一预设 + 同一输入
 * 逐字节一致"的前提是 **scope 相同**：scope 携带 `rng_seed` 与 `now`，不固定时
 * `{{random}}` 按酒馆语义真随机、时间族宏取当前时间。每次求值新建 `MacroScope`，
 * 不复用已求值过的实例。
 *
 * 向后兼容与异常行为（四条路径要分开看，与源实现逐条对应）
 * ------------------------------------------------------
 * 1. **未指定预设** / **预设文件缺失** → `resolvePreset` 返回 `enabled=false`，不抛错；
 *    调用方保持旧行为（`preset_content=""`、metadata 不含 `preset`）。
 * 2. **类型无法识别**（四种特征字段都对不上）→ 同样返回 `enabled=false`，不抛错。
 * 3. **JSON 非法或文件读取失败** → 共享 `resolvePreset` 抛 `PresetError`，**不会**被吞成
 *    空结果。调用方要按既有错误路径处理，不要假设"解析失败一律静默降级"。
 * 4. **共享包缺失**（仓库布局被破坏 / 尚未安装）→ 首次使用时告警一次并把预设能力整体
 *    关闭，之后 `resolvePreset` 恒返回 `enabled=false`；`presetSamplingFields` 等查询函数抛
 *    {@link SharedRuntimeUnavailable}。
 * 5. **不可用的原因必须被报告**（审计项 B23）→ 上面 1～4 条里凡是"没产出可用预设"的结果，
 *    都会带一个**不可枚举**的 `unavailableReason`（同义别名 `failure`），形状为
 *    `{code, kind, reason, preset, …}`，`code` 恒为 {@link PRESET_REQUIRED_UNAVAILABLE}。
 *    不可枚举是刻意的：`toJSON()` / 枚举 / 深比较的观感与跨批次契约一字不变，而调用方
 *    （`runtime/production.js`）能据此把"作者没选预设"与"选了预设却拿不到"分开处理。
 *    原因缺席时（注入的替身自己造结果）仍可用 {@link presetUnavailableReason} 现场推出，
 *    需要断言式调用方的用 {@link assertPresetAvailable}。
 *
 * 目录解析：显式候选路径列表（设计文档 2.4 点名的缺口）
 * --------------------------------------------------
 * 源实现用 `Path(__file__).resolve().parents[3].parent` 定位 sibling 目录
 * （``<repo>/novel-setting-skill/scripts``），也就是**把仓库层级写死在代码里**：一旦目录
 * 被移动、打包或平铺安装，预设就整体失效。本移植改为**显式候选路径列表**：
 *
 * 1. 构造参数 `options.paths`（可以是目录或入口文件）；
 * 2. 环境变量 `NOVEL_TAVERN_PRESET_RUNTIME`（其次 `NOVEL_PRESET_RUNTIME`）；
 * 3. {@link dependencies}`.sharedRuntimePath`（注入点）；
 * 4. 从本模块所在目录**逐级向上**，在每个祖先目录里依次探测
 *    {@link RELATIVE_RUNTIME_CANDIDATES} 的每一个相对路径（深层祖先优先）。
 *
 * 取**第一个已存在**的候选。默认候选顺序见 {@link presetRuntimeCandidates}。
 * 目录候选自动补 `index.js`，并在同目录尝试加载 `env.js`（对应源实现的
 * `from tavern_preset.env import …`）。
 *
 * 跨批次接口契约（设定侧 tavern-preset 尚未落盘时用注入替身）
 * --------------------------------------------------------
 * {@link dependencies}`.sharedRuntime` / `.sharedEnv` 是**注入点**：测试与未完成的批次
 * 可以直接塞一份行为等价的替身，无需等待设定侧模块落盘。替身需要满足：
 *
 * - 具名导出用 JS 的 camelCase（`defaultPresetsDir`、`resolvePreset`、`buildPlan`…），
 *   本模块同时兼容源实现的 snake_case 名字；
 * - 带默认值的"关键字参数"用一个字段对象承载，例如
 *   `buildPlan(resolution, {slots, fallback, task, variable_snapshot})`、
 *   `new MacroScope({local, global_, env, chat_id, rng_seed, now})`；
 * - `MARKER_TO_SECTION_KINDS` 与常量保持 SCREAMING_SNAKE 名字。
 *
 * @module runtime/preset-adapter
 */

import { createRequire } from 'node:module'
import { existsSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 从本模块出发的 `require`（用于同步加载设定侧共享实现）。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 找不到设定侧共享 preset 运行时。源实现继承 `RuntimeError`，这里继承 `Error`。
 * `message` 是被探测的第一个候选路径（源实现是 `str(_SHARED_SCRIPTS / "tavern_preset")`）。
 */
export class SharedRuntimeUnavailable extends Error {
  /**
   * @param {string} message - 被探测的共享运行时路径（逐字，不做翻译）。
   */
  constructor(message) {
    super(message)
    this.name = 'SharedRuntimeUnavailable'
  }
}

/**
 * 稳定错误码：**作者显式指定了预设，但预设没能解析出来**。
 *
 * 与"作者压根没选预设"是两件不同的事实，必须给出不同结果：
 *
 * - 作者没选预设 → 照旧按**无预设**编译，不报错（可选特性的既有约定）；
 * - 作者选了预设却拿不到 → **大声失败**。否则作者以为预设生效、模型却从未收到它
 *   （破限正文、采样覆盖、酒馆顺序编排一起静默消失），即审计项 B23 的静默降级。
 *
 * 本模块负责产出这个码并把原因挂在解析结果上；生成链路
 * （`runtime/production.js`）把它包进既有的 `ProductionBlocked` 失败信封，UI 侧因此能按码分支。
 *
 * @type {string}
 */
export const PRESET_REQUIRED_UNAVAILABLE = 'PRESET_REQUIRED_UNAVAILABLE'

/**
 * 预设被显式指定却无法解析时抛出的结构化失败。
 *
 * 与 {@link SharedRuntimeUnavailable} 的分工：后者只表示"共享实现找不到"，是**能力查询**
 * 函数（`presetSamplingFields` 等）的失败；本类表示**调用方要求了一个预设**而解析没有
 * 产出可用结果，`code` 恒为 {@link PRESET_REQUIRED_UNAVAILABLE}，`details` 是结构化上下文。
 *
 * @extends Error
 */
export class PresetUnavailable extends Error {
  /**
   * @param {string} reason - 中文原因。
   * @param {Record<string, unknown>} [details] - 结构化上下文（`kind` / `preset` / `probe` …）。
   */
  constructor(reason, details = {}) {
    super(`${PRESET_REQUIRED_UNAVAILABLE}: ${reason}`)
    this.name = 'PresetUnavailable'
    this.code = PRESET_REQUIRED_UNAVAILABLE
    this.reason = reason
    this.details = details
  }
}

/**
 * 覆盖共享运行时位置的**候选路径列表**（相对每个祖先目录），**顺序即优先级**：
 *
 * 1. `node_modules/dsh-novel-setting/src/story-bible/tavern-preset/index.js`
 *    —— 安装后两个包平铺在同一个 `node_modules/` 里的位置；
 * 2. `node_modules/dsh-novel-setting/vendor/tavern-preset/index.js`
 *    —— 安装后随包分发的 vendor 副本；
 * 3. `novel-setting-skill/packages/novel-setting/src/story-bible/tavern-preset/index.js`
 *    —— 仓库布局（工作区根起算）；
 * 4. `packages/novel-setting/src/story-bible/tavern-preset/index.js`
 *    —— 仓库布局（`novel-setting-skill/` 起算）；
 * 5. `vendor/tavern-preset/index.js`
 *    —— 本包自带的 vendor 副本（与 `src/lib/dsh.js` 同一约定）；
 * 6. `src/story-bible/tavern-preset/index.js`
 *    —— 从设定侧包内部运行时的位置。
 *
 * @type {ReadonlyArray<string>}
 */
export const RELATIVE_RUNTIME_CANDIDATES = Object.freeze([
  'node_modules/dsh-novel-setting/src/story-bible/tavern-preset/index.js',
  'node_modules/dsh-novel-setting/vendor/tavern-preset/index.js',
  'novel-setting-skill/packages/novel-setting/src/story-bible/tavern-preset/index.js',
  'packages/novel-setting/src/story-bible/tavern-preset/index.js',
  'vendor/tavern-preset/index.js',
  'src/story-bible/tavern-preset/index.js',
])

/**
 * 可覆盖共享运行时位置的环境变量名，**顺序即优先级**（取第一个非空值）。
 * @type {ReadonlyArray<string>}
 */
export const RUNTIME_ENV_VARS = Object.freeze([
  'NOVEL_TAVERN_PRESET_RUNTIME',
  'NOVEL_PRESET_RUNTIME',
])

/**
 * 共享运行时的注入点（跨批次与测试用）。
 *
 * - `sharedRuntime`：共享包（barrel）命名空间替身；非空时**完全绕过**磁盘探测；
 * - `sharedEnv`：`env` 子模块替身（`GROUP_SEPARATOR` / `DEFAULT_USER` / `resolveNameMacros`）；
 * - `sharedRuntimePath`：额外的显式候选路径（等同 `options.paths`，但适合"只配一次"）；
 * - `warnOnMissing`：置 `false` 关闭"共享运行时缺失"的一次性告警。
 *
 * @type {{sharedRuntime: object|null, sharedEnv: object|null, sharedRuntimePath: string|null, warnOnMissing: boolean, discover: boolean|null}}
 */
export const dependencies = {
  sharedRuntime: null,
  sharedEnv: null,
  sharedRuntimePath: null,
  warnOnMissing: true,
  /** `false` 时不做祖先目录探测（只认显式候选），供隔离测试强制走降级路径。 */
  discover: null,
}

/** 源实现降级路径里的固定顺序块 ID。 */
const DEGRADED_ORDER_ID = 100001

/**
 * 排课用的默认顺序块 ID。源实现里由共享实现提供；缺失时按源实现的降级值 100001。
 * 这是可被共享实现重新绑定的活绑定。
 * @type {number}
 */
export let DEFAULT_ORDER_ID = DEGRADED_ORDER_ID

/**
 * 酒馆对话补全的 `promptOrder.dummyId`（`openai.js`）。缺省与 {@link DEFAULT_ORDER_ID} 同值。
 * @type {number}
 */
export let ST_OPENAI_DUMMY_ID = DEGRADED_ORDER_ID

/** 共享包（barrel）命名空间；缺失时为 `null`。对应源实现的 `_SHARED`。 */
export let sharedRuntime = null

/** 共享包的 `env` 子模块命名空间；缺失时为 `null`。对应源实现的 `tavern_preset.env`。 */
export let sharedEnv = null

export { sharedRuntime as _SHARED, sharedEnv as _ENV }

/**
 * 降级占位类型：共享运行时缺失时**永远** `enabled === false`。
 * 字段与 `toJSON` 与源实现的降级类逐条相同。
 */
export let PresetResolution = class PresetResolution {
  /**
   * @param {object} [payload] - 源实现的降级类会忽略全部构造参数。
   */
  constructor(payload = {}) {
    this.enabled = false
    this.preset_file = ''
    this.preset_name = ''
    this.preset_type = ''
    /** @type {Record<string, number>} */
    this.sampling = {}
    this.prompt_content = ''
    /** @type {Array<object>} */
    this.prompt_blocks = []
    /** @type {Array<object>} */
    this.prompt_segments = []
    this.prompt_order_used = null
    /** @type {Record<string, unknown>} */
    this.variables = {}
    this.digest = ''
  }

  /**
   * @returns {{enabled: boolean}} 恒为 `{enabled: false}`（与源实现一致）。
   */
  toJSON() {
    return { enabled: false }
  }

  /**
   * 源实现方法名 `to_dict` 的别名。
   * @returns {{enabled: boolean}} 同 {@link PresetResolution#toJSON}。
   */
  toDict() {
    return this.toJSON()
  }
}

/**
 * 降级占位作用域：共享实现缺失时只作为无害容器存在。
 *
 * 这里刻意不抛错——调用方（`tavern-context.buildMacroScope`）会在生成链路的最前面
 * 无条件构造它，抛错就等于把一个可选特性变成了硬依赖。
 */
export let MacroScope = class MacroScope {
  /**
   * @param {object} [payload] - 字段对象（源实现是 keyword-only 参数）。
   * @param {Record<string, unknown>} [payload.local] - 局部变量表。
   * @param {Record<string, unknown>} [payload.global_] - 全局变量表。
   * @param {Record<string, string>} [payload.env] - 运行时宏取值。
   * @param {string} [payload.chat_id] - chat 标识（`{{pick}}` 的种子）。
   * @param {number|null} [payload.rng_seed] - 随机种子；非整数视为 `null`。
   * @param {string|null} [payload.now] - 取值时刻；降级占位类型**不保存**它（与源实现一致）。
   */
  constructor(payload = {}) {
    const { local = null, global_ = null, env = null, chat_id = '', rng_seed = null } = payload
    this.local = { ...(local ?? {}) }
    this.global_ = { ...(global_ ?? {}) }
    this.env = { ...(env ?? {}) }
    this.chat_id = String(chat_id || '')
    this.rng_seed = typeof rng_seed === 'boolean' || Number.isInteger(rng_seed) ? rng_seed : null
    /** @type {string[]} */
    this.unresolved = []
    /** @type {Record<string, number>} */
    this.deterministic = {}
    /** @type {Array<object>} */
    this.random_draws = []
    /** @type {Record<string, string>} */
    this.resolved_time = {}
  }

  /**
   * 作用域快照。降级占位类型返回**全空**的表（与源实现一致）。
   * @returns {object} 快照对象。
   */
  toJSON() {
    return {
      local: {}, global: {}, env: {}, chat_id: this.chat_id,
      rng_seed: this.rng_seed, unresolved: [],
      deterministic_picks: {}, random_draws: [], resolved_time: {},
    }
  }

  /**
   * 源实现方法名 `to_dict` 的别名。
   * @returns {object} 同 {@link MacroScope#toJSON}。
   */
  toDict() {
    return this.toJSON()
  }
}

/**
 * 降级 `PresetError`：源实现里继承 `ValueError`，这里继承 `Error`。
 * 共享实现可用时会被重新绑定成共享包里的同名类（`instanceof` 因此始终对得上）。
 */
export let PresetError = class PresetError extends Error {
  /**
   * @param {string} message - 共享实现抛出的原文。
   */
  constructor(message) {
    super(message)
    this.name = 'PresetError'
  }
}

/**
 * 降级基线：{@link applySharedRuntime} 每次都从这里出发，保证注入替身被撤下（或磁盘探测
 * 结果为空）时能干净地回到占位实现，不会残留上一次绑定的类与常量。
 * @type {{DEFAULT_ORDER_ID: number, ST_OPENAI_DUMMY_ID: number, MacroScope: Function,
 *   PresetError: Function, PresetResolution: Function}}
 */
const DEGRADED_BINDINGS = {
  DEFAULT_ORDER_ID,
  ST_OPENAI_DUMMY_ID,
  MacroScope,
  PresetError,
  PresetResolution,
}

/** 磁盘探测结果的缓存；`null` 表示还没探测过。 */
let discoveredShared = null

/** 命中的共享入口文件路径；未命中或使用注入替身时为 `null`。 */
let currentEntry = null

/** 是否已告警。 */
let warnedMissing = false

/**
 * 目录候选补齐 `index.js`：显式给出目录时也能命中。
 *
 * @param {unknown} candidate - 候选路径（字符串）。
 * @returns {string} 归一化后的路径。
 */
function normaliseCandidate(candidate) {
  const text = String(candidate)
  try {
    if (existsSync(text) && statSync(text).isDirectory()) return join(text, 'index.js')
  } catch {
    // 探测失败按"不是目录"处理：后续的存在性判断会给出结论。
  }
  return text
}

/**
 * 去重（大小写不敏感，Windows 语义），保持首次出现的顺序。
 *
 * @param {string[]} items - 候选路径。
 * @returns {string[]} 去重结果。
 */
function dedupe(items) {
  const seen = new Set()
  const out = []
  for (const item of items) {
    const folded = String(item).toLowerCase()
    if (seen.has(folded)) continue
    seen.add(folded)
    out.push(String(item))
  }
  return out
}

/**
 * 计算共享运行时的候选路径列表（**顺序即优先级**）。
 *
 * 显式来源（`options.paths` → 环境变量 → {@link dependencies}`.sharedRuntimePath`）排在最前，
 * 之后是从 `options.moduleUrl`（默认本模块）逐级向上的祖先目录 ×
 * {@link RELATIVE_RUNTIME_CANDIDATES}。**没有任何硬编码的层级深度**。
 *
 * @param {{paths?: string|string[]|null, env?: Record<string, string>|null, moduleUrl?: string|URL}} [options]
 *   `paths` 显式候选（目录或入口文件）；`env` 环境变量表（默认 `process.env`）；
 *   `moduleUrl` 覆盖向上探测的起点。
 * @returns {string[]} 去重后的候选路径（未做存在性判断，目录候选已补 `index.js`）。
 */
export function presetRuntimeCandidates(options = {}) {
  const explicit = []
  if (options.paths) {
    explicit.push(...(Array.isArray(options.paths) ? options.paths : [options.paths]))
  }
  const envTable = options.env ?? process.env
  for (const name of RUNTIME_ENV_VARS) {
    const value = String(envTable?.[name] ?? '').trim()
    if (value) {
      explicit.push(value)
      break
    }
  }
  if (dependencies.sharedRuntimePath) explicit.push(dependencies.sharedRuntimePath)

  const out = explicit.map((candidate) => normaliseCandidate(candidate))
  // 显式声明"只认显式候选"时不做祖先目录探测：调用方（测试、隔离部署）用它强制走
  // 降级路径，而不必依赖"磁盘上恰好没有共享实现"这一环境事实。
  if (options.discover === false || dependencies.discover === false) return dedupe(out)
  out.push(...discoveryCandidates(options))
  return dedupe(out)
}

/**
 * 祖先目录探测产生的候选路径。
 *
 * 与"显式候选"分开成独立函数：显式候选可以按调用方要求关掉，而诊断文案需要
 * 始终能报出**实际会去探测的位置**，否则降级时的错误信息会变成一句没有落点的空话。
 *
 * @param {{moduleUrl?: string|URL}} [options] - 同 {@link presetRuntimeCandidates}。
 * @returns {string[]} 去重后的候选路径。
 */
export function discoveryCandidates(options = {}) {
  const out = []
  const startFile = options.moduleUrl ? fileURLToPath(options.moduleUrl) : fileURLToPath(import.meta.url)
  let directory = dirname(startFile)
  for (;;) {
    for (const relative of RELATIVE_RUNTIME_CANDIDATES) {
      out.push(normaliseCandidate(join(directory, ...relative.split('/'))))
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return dedupe(out)
}

/**
 * 第一个**已存在**的候选入口。对应源实现里"共享实现是否可用"的判定。
 *
 * @param {{paths?: string|string[]|null, env?: Record<string, string>|null, moduleUrl?: string|URL}} [options]
 *   同 {@link presetRuntimeCandidates}。
 * @returns {string|null} 入口文件路径；一个都不存在时 `null`。
 */
export function resolveSharedRuntimeEntry(options = {}) {
  for (const candidate of presetRuntimeCandidates(options)) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * 探测失败时报告的位置：默认候选列表的第一项。
 *
 * 源实现报告的是写死的 `_SHARED_SCRIPTS / "tavern_preset"`；本移植没有写死的层级，
 * 因此报告**实际第一个探测的位置**。
 *
 * @returns {string} 第一个候选路径。
 */
export function defaultRuntimeProbePath() {
  // 显式候选为空时（例如隔离部署关掉了探测）仍要报出一个真实会去查找的位置，
  // 否则诊断文案会退化成一句没有落点的空话。
  return presetRuntimeCandidates()[0] ?? discoveryCandidates()[0] ?? ''
}

/**
 * 按 camelCase 优先、snake_case 兜底从命名空间里取成员（并兼容 CJS 的 `default` 包装）。
 *
 * @param {object|null} namespace - 命名空间对象。
 * @param {string} camel - camelCase 名字（JS 侧首选）。
 * @param {string|null} [snake] - snake_case 名字（源实现的名字）；`null` 表示等同 camel。
 * @returns {unknown} 成员值；不存在时 `undefined`。
 */
function member(namespace, camel, snake = null) {
  if (!namespace || typeof namespace !== 'object') return undefined
  const names = snake === null || snake === camel ? [camel] : [camel, snake]
  const inner = namespace.default
  const scopes = inner && typeof inner === 'object' ? [namespace, inner] : [namespace]
  for (const scope of scopes) {
    for (const name of names) {
      if (scope[name] !== undefined) return scope[name]
    }
  }
  return undefined
}

/**
 * 懒加载共享运行时；幂等（磁盘探测只做一次，结果缓存）。
 *
 * 返回的 `shared` 与模块级活绑定 {@link sharedRuntime} 是同一个值；拿到共享实现后，
 * {@link MacroScope} / {@link PresetError} / {@link PresetResolution} /
 * {@link DEFAULT_ORDER_ID} / {@link ST_OPENAI_DUMMY_ID} 会被**重新绑定**为共享实现里的同名成员
 * （源实现在 import 期一次性绑定；JS 侧改为首次加载时绑定，效果相同）。
 *
 * 注入优先级最高：只要 {@link dependencies}`.sharedRuntime`（或本函数的 `options.sharedRuntime`）
 * 非空就用它；把它置回 `null` 后，下一次调用会退回磁盘探测结果（探测结果被缓存，
 * 不会再扫一遍路径），因此**注入与撤销都是幂等的**。
 *
 * @param {{paths?: string|string[]|null, env?: Record<string, string>|null, moduleUrl?: string|URL,
 *   force?: boolean, warnOnMissing?: boolean, sharedRuntime?: object|null, sharedEnv?: object|null}} [options]
 *   `force` 强制重新探测磁盘（测试用）；`warnOnMissing: false` 关闭本次缺失告警。
 * @returns {{shared: object|null, env: object|null, entry: string|null}} 加载结果。
 * @throws {Error} 共享入口存在但加载失败（语法错误、`ERR_REQUIRE_ASYNC_MODULE` 等）——
 *   源实现只吞 `ImportError`，其他异常同样上抛，这里保持一致。
 */
export function loadSharedRuntime(options = {}) {
  const injected = options.sharedRuntime ?? dependencies.sharedRuntime
  if (injected) {
    applySharedRuntime(injected, options.sharedEnv ?? dependencies.sharedEnv ?? null)
    currentEntry = null
    return { shared: sharedRuntime, env: sharedEnv, entry: currentEntry }
  }
  if (discoveredShared === null || options.force === true) {
    const entry = resolveSharedRuntimeEntry(options)
    let shared = null
    let env = null
    if (entry !== null) {
      shared = requireModule(entry)
      // `entry` 是模块文件路径，而 `env.js` 是它的同级文件：必须传目录，
      // 否则 join(entry, 'env.js') 会拼成 `<entry>/env.js` 而永远找不到环境子模块。
      env = requireEnvSibling(dirname(entry))
    }
    discoveredShared = { shared, env, entry }
    if (shared === null && (options.warnOnMissing ?? true) !== false) warnMissingRuntime()
  }
  applySharedRuntime(discoveredShared.shared, discoveredShared.env)
  currentEntry = discoveredShared.entry
  return { shared: sharedRuntime, env: sharedEnv, entry: currentEntry }
}

/**
 * 同步加载一个模块文件（`require` 在 Node 24 上可以直接加载 ESM）。
 *
 * @param {string} entry - 入口文件路径。
 * @returns {object} 命名空间对象（ESM）或 `module.exports`（CJS）。
 * @throws {Error} 除 `MODULE_NOT_FOUND` 之外的加载错误一律上抛（大声失败）。
 */
function requireModule(entry) {
  return requireFromHere(entry)
}

/**
 * 尝试加载共享运行时同目录的 `env.js`（对应源实现的 `tavern_preset.env`）。
 *
 * @param {string} directory - 共享运行时所在目录。
 * @returns {object|null} `env` 命名空间；文件不存在时 `null`。
 */
function requireEnvSibling(directory) {
  const candidates = [join(directory, 'env.js')]
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue
    try {
      return requireFromHere(candidate)
    } catch (error) {
      if (error?.code === 'MODULE_NOT_FOUND') return null
      throw error
    }
  }
  return null
}

/**
 * 把共享实现绑定到模块级活绑定上。
 *
 * **每次都从 {@link DEGRADED_BINDINGS} 基线重建**：`shared` 为 `null` 时即回到占位实现。
 * 因此本函数是幂等的，注入替身被撤下后不会残留上一次的绑定。
 *
 * @param {object|null} shared - 共享包命名空间。
 * @param {object|null} env - `env` 子模块命名空间。
 * @returns {void}
 */
function applySharedRuntime(shared, env) {
  sharedRuntime = shared ?? null
  sharedEnv = env ?? null
  const order = member(sharedRuntime, 'DEFAULT_ORDER_ID')
  DEFAULT_ORDER_ID = typeof order === 'number' ? order : DEGRADED_BINDINGS.DEFAULT_ORDER_ID
  const dummy = member(sharedRuntime, 'ST_OPENAI_DUMMY_ID')
  ST_OPENAI_DUMMY_ID = typeof dummy === 'number' ? dummy : DEGRADED_BINDINGS.ST_OPENAI_DUMMY_ID
  const scope = member(sharedRuntime, 'MacroScope')
  MacroScope = typeof scope === 'function' ? scope : DEGRADED_BINDINGS.MacroScope
  const error = member(sharedRuntime, 'PresetError')
  PresetError = typeof error === 'function' ? error : DEGRADED_BINDINGS.PresetError
  const resolution = member(sharedRuntime, 'PresetResolution')
  PresetResolution = typeof resolution === 'function' ? resolution : DEGRADED_BINDINGS.PresetResolution
}

/**
 * 告警一次：共享实现缺失时把预设能力整体关闭。
 *
 * 文案逐字照抄源实现（含全角括号与分号），只有括号里的路径是运行时探测结果。
 *
 * @returns {void}
 */
function warnMissingRuntime() {
  if (warnedMissing || dependencies.warnOnMissing === false) return
  warnedMissing = true
  process.emitWarning(
    `未找到设定侧共享 preset 运行时（${defaultRuntimeProbePath()}）；`
    + '酒馆预设能力已关闭，生成将按未启用预设运行。',
    'RuntimeWarning',
  )
}

/**
 * 取共享包里的一个成员（会先触发懒加载）。
 *
 * @param {string} camel - camelCase 名字。
 * @param {string|null} [snake] - snake_case 名字。
 * @returns {unknown} 成员值；共享实现缺失时为 `undefined`。
 */
function sharedMember(camel, snake = null) {
  loadSharedRuntime()
  return member(sharedRuntime, camel, snake)
}

/**
 * 取共享 `env` 子模块里的一个成员（会先触发懒加载）。
 *
 * 先查 `env` 子模块命名空间，再退回 barrel 命名空间——源实现是
 * `from tavern_preset.env import X`，JS 侧的 barrel 也常把 env 成员平铺 re-export。
 *
 * @param {string} camel - camelCase 名字（例如 `resolveNameMacros`）。
 * @param {string|null} [snake] - snake_case 名字（例如 `resolve_name_macros`）。
 * @returns {unknown} 成员值；共享实现缺失时为 `undefined`。
 */
export function sharedEnvValue(camel, snake = null) {
  loadSharedRuntime()
  const fromEnv = member(sharedEnv, camel, snake)
  if (fromEnv !== undefined) return fromEnv
  return member(sharedRuntime, camel, snake)
}

/**
 * 调用共享实现里的函数；缺失时抛 {@link SharedRuntimeUnavailable}。
 *
 * 对应源实现的 `_unavailable`（在共享缺失时把这些名字整体替换成抛错函数）。
 *
 * @param {string} camel - camelCase 名字。
 * @param {string} snake - snake_case 名字。
 * @param {unknown[]} args - 透传的位置参数。
 * @returns {unknown} 共享实现的返回值。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失（或该成员不存在）。
 */
function callShared(camel, snake, args) {
  const impl = sharedMember(camel, snake)
  if (typeof impl !== 'function') {
    throw new SharedRuntimeUnavailable(defaultRuntimeProbePath())
  }
  return impl(...args)
}

/**
 * 项目预设目录。共享实现可用时直接转发；缺失时只有最小目录解析（不复制任何预设语义）。
 *
 * @param {string|null} [projectRoot=null] - 作品根目录。
 * @returns {string} 预设目录路径；共享缺失且项目里没有 `story-bible/presets` 时返回 `''`
 *   （源实现返回 `Path("")`；JS 用空串表达同一件事，调用方做存在性判断时得到 false，
 *   不会误把当前目录当成预设目录）。
 */
export function defaultPresetsDir(projectRoot = null) {
  const impl = sharedMember('defaultPresetsDir', 'default_presets_dir')
  if (typeof impl === 'function') return impl(projectRoot)
  return degradedDefaultPresetsDir(projectRoot)
}

/**
 * 共享缺失时的最小目录解析（与源实现降级分支逐条对应）。
 *
 * @param {string|null|undefined} projectRoot - 作品根目录。
 * @returns {string} 预设目录；不存在时 `''`。
 */
function degradedDefaultPresetsDir(projectRoot) {
  if (projectRoot !== null && projectRoot !== undefined) {
    const base = String(projectRoot)
    const projectPresets = join(rooted(base), 'story-bible', 'presets')
    if (isDirectory(projectPresets)) return projectPresets
  }
  return ''
}

/**
 * `Path(...).resolve()` 的等价物：把相对路径按当前工作目录绝对化。
 *
 * @param {string} target - 目标路径。
 * @returns {string} 绝对路径。
 */
function rooted(target) {
  return isAbsolutePath(target) ? join(target) : join(process.cwd(), target)
}

/**
 * 是否为绝对路径（不 import `node:path` 的 `isAbsolute` 以免与上面的 `join` 语义混用）。
 *
 * @param {string} target - 目标路径。
 * @returns {boolean} 绝对路径返回 `true`。
 */
function isAbsolutePath(target) {
  return /^[A-Za-z]:[\\/]/.test(target) || target.startsWith('\\\\') || target.startsWith('/')
}

/**
 * 目录存在性判断。
 *
 * @param {string} target - 目标路径。
 * @returns {boolean} 是目录返回 `true`。
 */
function isDirectory(target) {
  try {
    return existsSync(target) && statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * 定位预设文件。共享实现可用时直接转发；缺失时恒返回 `null`（源实现的降级分支）。
 *
 * @param {string|null} presetsDir - 预设目录。
 * @param {string|null} presetName - 预设名。
 * @returns {string|null} 预设文件路径；共享缺失时 `null`。
 */
export function findPresetFile(presetsDir, presetName) {
  const impl = sharedMember('findPresetFile', 'find_preset_file')
  if (typeof impl === 'function') return impl(presetsDir, presetName)
  return null
}

/**
 * 解析结果是否真的可用（`enabled` 为真值，按 Python `bool()` 语义）。
 *
 * @param {unknown} resolution - 预设解析结果。
 * @returns {boolean} 可用返回 `true`。
 */
function isEnabled(resolution) {
  if (resolution === null || resolution === undefined || typeof resolution !== 'object') return false
  const enabled = resolution.enabled
  if (enabled === null || enabled === undefined || enabled === false) return false
  if (typeof enabled === 'string') return enabled.length > 0
  if (typeof enabled === 'number') return enabled !== 0
  if (Array.isArray(enabled)) return enabled.length > 0
  return true
}

/**
 * 判定一个值是不是"结构化原因"（带非空字符串 `code` 的映射）。
 *
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是结构化原因返回 `true`。
 */
function isReason(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.code === 'string' && value.code.length > 0
}

/**
 * 给解析结果挂上"为什么不可用"的结构化原因。
 *
 * 用 `Object.defineProperty` 定义成**不可枚举**属性（`unavailableReason` 与同义别名
 * `failure`）：解析结果可能来自共享实现，它的 `toJSON()` / `to_dict()` 是跨批次契约的一部分，
 * 任何可枚举的新字段都会让摘要对比、`JSON.stringify` 与既有快照断言漂移。不可枚举既让
 * `resolution.unavailableReason` 可读，又让枚举与深比较的观感一字不变。
 *
 * 结果对象被冻结（或根本不是对象）时静默放弃：原因仍可由
 * {@link presetUnavailableReason} 现场推出，调用方不会因此失去信息。
 *
 * @param {unknown} resolution - 解析结果。
 * @param {Record<string, unknown>|null} reason - 结构化原因；`null` 表示可用，不挂任何字段。
 * @returns {unknown} 原解析结果（同一个引用）。
 */
function annotateUnavailable(resolution, reason) {
  if (reason === null || resolution === null || resolution === undefined) return resolution
  if (typeof resolution !== 'object') return resolution
  const frozen = Object.freeze({ ...reason })
  for (const key of ['unavailableReason', 'failure']) {
    try {
      Object.defineProperty(resolution, key, {
        value: frozen, enumerable: false, writable: true, configurable: true,
      })
    } catch {
      // 结果对象被冻结：保持原样，调用方改用 presetUnavailableReason() 现推。
    }
  }
  return resolution
}

/**
 * `unavailableReason` 缺席时，从"不可用"的解析结果形状推断原因。
 *
 * @param {Record<string, unknown>} resolution - 未启用的解析结果。
 * @param {string} name - 作者写的预设名（可能为空串）。
 * @param {string} label - 文案用的预设名（空串时是占位文案）。
 * @returns {Record<string, unknown>} 结构化原因（未冻结，由调用方冻结）。
 */
function degradeReason(resolution, name, label) {
  if (sharedRuntime === null) {
    const probe = defaultRuntimeProbePath()
    return {
      code: PRESET_REQUIRED_UNAVAILABLE,
      kind: 'shared_runtime_unavailable',
      reason: `设定侧共享 preset 运行时缺失（探测位置：${probe}），预设 ${label} 无法解析`,
      preset: name,
      probe,
    }
  }
  const file = typeof resolution.preset_file === 'string' ? resolution.preset_file : ''
  if (file) {
    return {
      code: PRESET_REQUIRED_UNAVAILABLE,
      kind: 'unsupported_source_format',
      reason: `预设 ${label}（文件 ${file}）的类型无法识别：source_format 不受支持`,
      preset: name,
      file,
    }
  }
  return {
    code: PRESET_REQUIRED_UNAVAILABLE,
    kind: 'preset_not_found',
    reason: `预设 ${label} 未找到对应文件：无法解析`,
    preset: name,
    probe: defaultRuntimeProbePath(),
  }
}

/**
 * 推出"作者指定了预设、但预设没能生效"的**结构化原因**。
 *
 * 三种事实分开处理：
 *
 * 1. `presetRequested` 为假 → 返回 `null`：作者没选预设，这是"不需要"，不是"不可用"；
 * 2. 解析结果的 `enabled` 为真 → 返回 `null`：预设正常生效；
 * 3. 其余 → 返回 `{code, kind, reason, preset, …}`，`code` 恒为
 *    {@link PRESET_REQUIRED_UNAVAILABLE}。
 *
 * `kind` 区分不可用的来源，让 UI 能给作者一句照着就能修的话：
 * `shared_runtime_unavailable`（共享运行时缺失）/ `unsupported_source_format`
 * （文件找到了但类型判别不出来，即 `source_format` 不受支持）/ `preset_not_found`
 * （指定了名字但定位不到文件）/ `resolution_missing`（解析没产出结果）/ `unresolved`（兜底）。
 *
 * {@link resolvePreset} 挂好的 `unavailableReason` 优先：它是**现场**事实，比事后推断准
 * （共享运行时缺失与"文件找不到"在结果形状上无法区分）。
 *
 * @param {unknown} resolution - 预设解析结果。
 * @param {{presetRequested?: boolean, presetName?: unknown}} [options]
 *   `presetRequested` 是调用方对"作者是否显式选了预设"的判定；`presetName` 用于文案与审计。
 * @returns {Record<string, unknown>|null} 结构化原因（已冻结）；不需要预设或预设可用时为 `null`。
 */
export function presetUnavailableReason(resolution, options = {}) {
  const { presetRequested = false, presetName = null } = options
  if (!presetRequested) return null
  const name = presetName === null || presetName === undefined ? '' : String(presetName)
  const label = name || '(未命名)'
  const declared = isReason(resolution?.unavailableReason)
    ? resolution.unavailableReason
    : (isReason(resolution?.failure) ? resolution.failure : null)
  if (declared !== null) {
    return Object.freeze({ ...declared, preset: declared.preset || name })
  }
  if (resolution === null || resolution === undefined || typeof resolution !== 'object') {
    return Object.freeze({
      code: PRESET_REQUIRED_UNAVAILABLE,
      kind: 'resolution_missing',
      reason: `预设 ${label} 没有产出解析结果：无法确认它是否生效`,
      preset: name,
      probe: defaultRuntimeProbePath(),
    })
  }
  if (isEnabled(resolution)) return null
  return Object.freeze(degradeReason(resolution, name, label))
}

/**
 * 作者指定了预设却拿不到可用结果时**抛错**的伴随函数。
 *
 * 与 {@link resolvePreset} 的分工：`resolvePreset` 是"报告"（不因为预设不可用而抛错，保持
 * 可选特性的既有约定），本函数是"断言"（调用方明确要求预设时用）。生成链路读的是结果上的
 * `unavailableReason`（见 `runtime/production.js`），本函数留给其它调用方与测试。
 *
 * @param {unknown} resolution - 预设解析结果。
 * @param {{presetRequested?: boolean, presetName?: unknown}} [options] - 同 {@link presetUnavailableReason}。
 * @returns {unknown} 原解析结果（预设可用或压根不需要时）。
 * @throws {PresetUnavailable} 预设被要求却不可用；`code` 恒为 {@link PRESET_REQUIRED_UNAVAILABLE}。
 */
export function assertPresetAvailable(resolution, options = {}) {
  const reason = presetUnavailableReason(resolution, options)
  if (reason === null) return resolution
  throw new PresetUnavailable(String(reason.reason ?? ''), reason)
}

/**
 * 解析预设。共享实现可用时直接转发；缺失时返回 `enabled=false` 的占位结果，**不抛错**
 * ——一个可选特性不该把整条生产链路打断（源实现降级约定）。
 *
 * **不可用的原因不丢**（审计项 B23）：凡是"没产出可用预设"的结果，都会带一个不可枚举的
 * `unavailableReason`（同义别名 `failure`），形状 `{code, kind, reason, preset, …}`，
 * `code` 恒为 {@link PRESET_REQUIRED_UNAVAILABLE}。调用方据此把"作者没选预设"与
 * "选了预设却拿不到"分开：前者照旧按无预设编译，后者必须失败。原因缺席时（例如注入的
 * 替身自己造结果），{@link presetUnavailableReason} 仍能从结果形状现场推出。
 *
 * @param {...unknown} args - 透传给共享 `resolvePreset` 的参数。
 * @returns {PresetResolution} 解析结果（不可用时带不可枚举的 `unavailableReason` / `failure`）。
 * @throws {PresetError} 共享实现抛出的解析错误（JSON 非法等）原样上抛，不吞。
 */
export function resolvePreset(...args) {
  const impl = sharedMember('resolvePreset', 'resolve_preset')
  // 共享签名的第二个位置参数就是作者写的预设名；把它带进原因里，UI 才能报出**具体是哪个**
  // 预设没生效，而不是一句"某个预设不可用"。
  const requestedName = args.length > 1 ? args[1] : null
  const reasonOf = (resolution) => presetUnavailableReason(resolution, {
    presetRequested: true, presetName: requestedName,
  })
  if (typeof impl === 'function') {
    const resolution = impl(...args)
    return annotateUnavailable(resolution, reasonOf(resolution))
  }
  const placeholder = new PresetResolution({ enabled: false })
  return annotateUnavailable(placeholder, reasonOf(placeholder))
}

/**
 * 采样字段映射。共享实现缺失时抛 {@link SharedRuntimeUnavailable}。
 * @param {...unknown} args - 透传给共享实现。
 * @returns {unknown} 共享实现返回值。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失。
 */
export function presetSamplingFields(...args) {
  return callShared('presetSamplingFields', 'preset_sampling_fields', args)
}

/**
 * 选择顺序块。共享实现缺失时抛 {@link SharedRuntimeUnavailable}。
 * @param {...unknown} args - 透传给共享实现。
 * @returns {unknown} 共享实现返回值。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失。
 */
export function selectPromptOrder(...args) {
  return callShared('selectPromptOrder', 'select_prompt_order', args)
}

/**
 * 提取提示词片段。共享实现缺失时抛 {@link SharedRuntimeUnavailable}。
 * @param {...unknown} args - 透传给共享实现。
 * @returns {unknown} 共享实现返回值。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失。
 */
export function extractPromptSegments(...args) {
  return callShared('extractPromptSegments', 'extract_prompt_segments', args)
}

/**
 * 提取提示词块。共享实现缺失时抛 {@link SharedRuntimeUnavailable}。
 * @param {...unknown} args - 透传给共享实现。
 * @returns {unknown} 共享实现返回值。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失。
 */
export function extractPromptBlocks(...args) {
  return callShared('extractPromptBlocks', 'extract_prompt_blocks', args)
}

/**
 * 把编排结果转成消息数组。共享实现缺失时抛 {@link SharedRuntimeUnavailable}。
 * @param {...unknown} args - 透传给共享实现。
 * @returns {unknown} 共享实现返回值。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失。
 */
export function planMessages(...args) {
  return callShared('planMessages', 'plan_messages', args)
}

/**
 * 合成酒馆顺序的 Prompt 编排（共享实现 `tavern_preset.plan.build_plan`）。
 *
 * 共享实现缺失时抛 {@link SharedRuntimeUnavailable}（源实现把该名字整体替换成抛错函数）。
 *
 * @param {unknown} resolution - 预设解析结果。
 * @param {{slots?: Record<string, unknown>|null, fallback?: Record<string, unknown>|null,
 *   task?: unknown, variable_snapshot?: Record<string, unknown>|null}} [options]
 *   源实现的 keyword-only 参数；JS 用字段对象承载。
 * @returns {Record<string, unknown>} 编排计划（与共享实现同构）。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失。
 */
export function buildPresetPlan(resolution, options = {}) {
  const {
    slots = null, fallback = null, task = null, variable_snapshot = null,
  } = options
  const impl = sharedMember('buildPlan', 'build_plan')
  if (typeof impl !== 'function') {
    throw new SharedRuntimeUnavailable(defaultRuntimeProbePath())
  }
  return impl(resolution, { slots, fallback, task, variable_snapshot })
}

/**
 * 与 `prompt_renderer._section_block` 保持一致的单区块文本形态。
 *
 * 源实现直接用 `section['kind']` / `section['id']` / `section['text']` 下标取值，
 * 缺键时抛 `KeyError`；JS 没有下标异常，这里显式抛一个 `name === 'KeyError'`、
 * `message === "'<键>'"` 的错误，保持"缺字段就炸，不把 undefined 渲染进提示词"。
 *
 * @param {Record<string, unknown>} section - 区块对象。
 * @returns {string} `[<kind> / <id>]\n<text>`。
 * @throws {Error} 缺字段（`name` 为 `KeyError`）。
 */
function sectionText(section) {
  for (const key of ['kind', 'id', 'text']) {
    if (section === null || typeof section !== 'object' || section[key] === undefined) {
      const error = new Error(`'${key}'`)
      error.name = 'KeyError'
      throw error
    }
  }
  return `[${section.kind} / ${section.id}]\n${section.text}`
}

/**
 * 把项目 Prompt 区块按酒馆标记分组，返回 `[slots, fallback_material, task]`。
 *
 * 映射表来自共享包 `MARKER_TO_SECTION_KINDS`：每个区块类型只归给**第一个**声明它的标记，
 * 避免同一份内容被投放到多个占位；没有归属的区块走兜底投放。
 * （源实现返回 3 元组，JS 用 3 元数组，解构写法一致。）
 *
 * @param {Array<Record<string, unknown>>} sections - 已入选的项目区块。
 * @returns {[Record<string, string[]>, string[], string[]]} 分组、兜底投放的素材、任务文本。
 * @throws {SharedRuntimeUnavailable} 共享实现缺失（拿不到标记映射表）。
 * @throws {Error} 区块缺 `kind` / `id` / `text`（`name` 为 `KeyError`）。
 */
export function sectionSlots(sections) {
  const table = sharedMember('MARKER_TO_SECTION_KINDS')
  if (table === undefined || table === null || typeof table !== 'object') {
    throw new SharedRuntimeUnavailable(defaultRuntimeProbePath())
  }
  // 用**无原型**字典承载这两张表：`kind` 与 `marker` 都来自共享映射表（运行时可注入的
  // 外部字符串）。普通对象字面量有两个坑，且都发生在"没有归属"的判定上：
  //   1. `assigned[kind]` 会沿原型链命中 `constructor` / `toString` / `__proto__` /
  //      `valueOf` … 等 `Object.prototype` 成员，把"这张表没声明过它"误判成"有归属"，
  //      于是区块落进一个以**函数源码文本**为键的假占位（`"function toString() {
  //      [native code] }"`），既没进兜底素材、也没有任何标记会消费它；
  //   2. `assigned['__proto__'] = marker` 触发原型 setter 而不是写一个自有键，表里
  //      真的声明了 `__proto__` 这个类型时该声明被静默丢弃，结果同上。
  // 键是外部数据的字典一律用 `Object.create(null)`，查表一律用 `hasOwnProperty` 判定。
  const assigned = Object.create(null)
  for (const [marker, kinds] of Object.entries(table)) {
    for (const kind of kinds ?? []) {
      if (!Object.prototype.hasOwnProperty.call(assigned, kind)) assigned[kind] = marker
    }
  }

  /** @type {Record<string, string[]>} */
  const grouped = Object.create(null)
  const fallbackMaterial = []
  const task = []
  for (const section of sections ?? []) {
    const kind = String(section?.kind ?? '')
    const text = sectionText(section)
    if (!text) continue
    if (kind === 'chapter_design' || kind === 'generation_instruction') {
      task.push(text)
      continue
    }
    // 自有键判定，而不是 `assigned[kind]`：`assigned` 已无原型，但显式写出这层意图，
    // 免得日后有人把它改回对象字面量时又引入原型链误判。
    const marker = Object.prototype.hasOwnProperty.call(assigned, kind) ? assigned[kind] : undefined
    if (marker === undefined) fallbackMaterial.push(text)
    else (grouped[marker] ??= []).push(text)
  }
  return [grouped, fallbackMaterial, task]
}
