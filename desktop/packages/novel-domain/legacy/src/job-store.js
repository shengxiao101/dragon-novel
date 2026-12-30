/**
 * 持久化任务仓库与任务状态机（JobStore）。
 *
 * 设计依据：《novel-workshop 插件完整设计与实施方案》第 10 节。
 *
 * 1. **单一模块定义状态转换与可执行动作**（10.3）。状态枚举、合法转换表、
 *    `availableActions()` 都只在这里写一份；八个屏不再各写一份按钮条件。
 * 2. **状态名逐字照抄 10.3**，不新增、不改写、不做同义替换。这些枚举是
 *    插件任务状态，**不是** Harness `SessionEvent` 名称（10.3 末段），因此本模块
 *    只产出持久状态与事件记录，由上层用正式注册的事件去投影，不直接
 *    `Session.append('compiling')`。
 * 3. **取消任务 ≠ 取消事件订阅**（10.4）。`cancelJob()` 才是取消生成；
 *    `releaseSubscription()` 只释放一个读者的游标订阅，后台 Job 按配置继续。
 *    两者是本模块里两个不同的导出，绝不互相调用。
 * 4. **幂等保存**（10.4）。同一个 `requestId` 重复 `createJob()` 返回既有任务，
 *    不新建 —— 对应"重复点击保存只应用一次"。
 * 5. **事件序号单调递增**，用于"订阅中断后用游标补齐已持久化事件"（9.6）。
 *    `appendEvent()` 推进 `cursor`，`eventsSince()` 按游标补齐。
 *
 * 时间源可注入：本模块内部**从不**直接调用 `Date.now()`，所有时间戳都走
 * {@link resolveClock} 解析出的时钟，测试因此可以断言确定性输出。
 *
 * @module job-store
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { atomicWriteJson } from '../src/lib/fsx.js'

// --------------------------------------------------------------------------
// 稳定码
// --------------------------------------------------------------------------

/** 任务 ID 不是安全的单一文件名。 */
export const UNSAFE_JOB_ID = 'UNSAFE_JOB_ID'
/** `loadJob` 找不到任务。 */
export const JOB_NOT_FOUND = 'JOB_NOT_FOUND'
/** 目标状态不在 {@link JOB_STATES} 里。 */
export const UNKNOWN_JOB_STATE = 'UNKNOWN_JOB_STATE'
/** 当前状态不在 {@link JOB_STATES} 里（落盘数据被外部改坏）。 */
export const UNKNOWN_CURRENT_STATE = 'UNKNOWN_CURRENT_STATE'
/** 转换不在 {@link JOB_TRANSITIONS} 里。这是非法转换的稳定拒绝码。 */
export const ILLEGAL_TRANSITION = 'ILLEGAL_TRANSITION'
/** 目标状态与当前状态相同；不产生事件，也不算失败。 */
export const JOB_STATE_UNCHANGED = 'JOB_STATE_UNCHANGED'
/** `resumeJob` 拿到的任务不是可恢复状态。 */
export const JOB_NOT_RESUMABLE = 'JOB_NOT_RESUMABLE'
/** `resumeJob` 找不到可回退的稳定阶段（`lastStableState` 为空或不合法）。 */
export const NO_STABLE_STATE = 'NO_STABLE_STATE'
/** `appendEvent` 拿到的序号不单调递增。 */
export const EVENT_SEQUENCE_NOT_MONOTONIC = 'EVENT_SEQUENCE_NOT_MONOTONIC'
/** `createJob` 缺少必需入参。 */
export const INVALID_JOB_INPUT = 'INVALID_JOB_INPUT'
/** `saveJob` / `listJobs` 拿到的参数不合法。 */
export const INVALID_JOB_STORE_ROOT = 'INVALID_JOB_STORE_ROOT'
/** `cancelJob` 到来时任务已经跨过提交点，不能虚报"已取消"。 */
export const CANCEL_AFTER_COMMIT_POINT = 'CANCEL_AFTER_COMMIT_POINT'

// --------------------------------------------------------------------------
// 状态枚举（10.3 逐字照抄）
// --------------------------------------------------------------------------

/** 等待调度。 */
export const QUEUED = 'queued'
/** 校验契约、交接、角色集合与上一章事实。 */
export const VALIDATING = 'validating'
/** 固定读取清单与源摘要，保存任务输入快照。 */
export const PREPARING = 'preparing'
/** 编译上下文、宏环境与世界书扫描，产出最终 Envelope 与预算报告。 */
export const COMPILING = 'compiling'
/** 已发出流式请求，正在收内容。 */
export const GENERATING = 'generating'
/** 结构、连续性与叙事检查，生成审核报告。 */
export const REVIEWING = 'reviewing'
/** 生成结束但完整性判定为未完成，内容保留为未完成片段。 */
export const INCOMPLETE = 'incomplete'
/** 有候选待作者采纳。 */
export const AWAITING_SELECTION = 'awaiting_selection'
/** 已选定候选，等待提交事务。 */
export const AWAITING_COMMIT = 'awaiting_commit'
/** 提交事务中，正在写正式正文。 */
export const SAVING_PROSE = 'saving_prose'
/** 提交事务中，正在同步写作记忆。 */
export const SYNCING_MEMORY = 'syncing_memory'
/** 正文已保存但记忆同步失败；正文不回滚，记忆待补。 */
export const PROSE_SAVED_MEMORY_PENDING = 'prose_saved_memory_pending'
/** 任务完成。终态。 */
export const COMPLETED = 'completed'
/** 取消请求已收到，正在贯通到 AbortSignal / worker / 网络连接。 */
export const CANCELLING = 'cancelling'
/** 已取消。终态。保留到最后已收到的片段，不提升候选、不写 memory。 */
export const CANCELLED = 'cancelled'
/** 可恢复失败（网络、超时等）。 */
export const FAILED_RECOVERABLE = 'failed_recoverable'
/** 不可继续的输入错误（契约不符、设计未确认、缺必填项）。终态，需新建任务。 */
export const BLOCKED = 'blocked'

/**
 * 全部任务状态，声明顺序与 10.3 的状态图阅读顺序一致。
 * @type {readonly string[]}
 */
export const JOB_STATES = Object.freeze([
  QUEUED,
  VALIDATING,
  PREPARING,
  COMPILING,
  GENERATING,
  REVIEWING,
  INCOMPLETE,
  AWAITING_SELECTION,
  AWAITING_COMMIT,
  SAVING_PROSE,
  SYNCING_MEMORY,
  PROSE_SAVED_MEMORY_PENDING,
  COMPLETED,
  CANCELLING,
  CANCELLED,
  FAILED_RECOVERABLE,
  BLOCKED,
])

/** 终态：不会再有后继状态。 */
export const TERMINAL_STATES = Object.freeze([COMPLETED, CANCELLED, BLOCKED])

/** 正向流水线阶段（不含分支与终态），`lastStableState` 只在这组里取值。 */
export const PIPELINE_STATES = Object.freeze([
  QUEUED,
  VALIDATING,
  PREPARING,
  COMPILING,
  GENERATING,
  REVIEWING,
  AWAITING_SELECTION,
  AWAITING_COMMIT,
  SAVING_PROSE,
  SYNCING_MEMORY,
  COMPLETED,
])

/**
 * 稳定阶段：失败后可以从这里继续，不需要重跑更早的步骤。`lastStableState`
 * 只在这组里取值。
 *
 * 三条排除规则，都是"回退点必须是能继续干活的地方"的直接推论：
 *
 * - 终态（`completed` / `cancelled` / `blocked`）没有后续动作，不能当回退点；
 * - `failed_recoverable` 是**当前**状态而不是回退点，否则 resume 会原地打转；
 * - `cancelling` 是取消过程本身，落点应该是它的后继。
 *
 * @type {readonly string[]}
 */
export const STABLE_STATES = Object.freeze([
  QUEUED,
  REVIEWING,
  INCOMPLETE,
  AWAITING_SELECTION,
  AWAITING_COMMIT,
  PROSE_SAVED_MEMORY_PENDING,
])

/**
 * 可被"任意可中断阶段 → cancelling"覆盖的阶段（10.3 的第三条箭头）。
 * @type {readonly string[]}
 */
export const INTERRUPTIBLE_STATES = Object.freeze([
  QUEUED,
  VALIDATING,
  PREPARING,
  COMPILING,
  GENERATING,
  REVIEWING,
  AWAITING_SELECTION,
  AWAITING_COMMIT,
  SAVING_PROSE,
  SYNCING_MEMORY,
  INCOMPLETE,
])

/**
 * 提交点及其之后的阶段：取消到来时已经跨过提交点，必须返回**实际提交阶段**
 * 并进入恢复逻辑，不能虚报"已取消，所以未写文件"（10.4）。
 * @type {readonly string[]}
 */
export const COMMIT_POINT_STATES = Object.freeze([SAVING_PROSE, SYNCING_MEMORY])

// --------------------------------------------------------------------------
// 动作名
// --------------------------------------------------------------------------

/** 动作：开始校验。 */
export const ACTION_VALIDATE = 'validate'
/** 动作：准备输入快照。 */
export const ACTION_PREPARE = 'prepare'
/** 动作：编译上下文与 Envelope。 */
export const ACTION_COMPILE = 'compile'
/** 动作：开始流式生成。 */
export const ACTION_GENERATE = 'generate'
/** 动作：进入审核。 */
export const ACTION_REVIEW = 'review'
/** 动作：结束原因判定为未完成，保留未完成片段。 */
export const ACTION_MARK_INCOMPLETE = 'markIncomplete'
/** 动作：产出候选，等待作者采纳。 */
export const ACTION_AWAIT_SELECTION = 'awaitSelection'
/** 动作：在未完成片段上继续（不拼接两次回答，见 10.4）。 */
export const ACTION_CONTINUE = 'continue'
/** 动作：重试生成，产生新的尝试或候选。 */
export const ACTION_RETRY = 'retry'
/** 动作：放弃未完成片段。 */
export const ACTION_DISCARD = 'discard'
/** 动作：作者采纳候选，进入提交事务。 */
export const ACTION_ACCEPT = 'accept'
/** 动作：开始写正式正文。 */
export const ACTION_SAVE_PROSE = 'saveProse'
/** 动作：正文已落盘，开始同步记忆。 */
export const ACTION_SYNC_MEMORY = 'syncMemory'
/** 动作：任务完成。 */
export const ACTION_COMPLETE = 'complete'
/** 动作：取消任务（贯通到网络连接）。 */
export const ACTION_CANCEL = 'cancel';
/** 动作：取消落地。 */
export const ACTION_FINISH_CANCEL = 'finishCancel'
/** 动作：标记可恢复失败。 */
export const ACTION_FAIL = 'fail'
/** 动作：标记不可继续的输入错误。 */
export const ACTION_BLOCK = 'block'
/** 动作：从可恢复失败回到失败前的稳定阶段。 */
export const ACTION_RESUME = 'resume'
/** 动作：正文已保存但记忆同步失败，进入待补状态。 */
export const ACTION_MARK_MEMORY_PENDING = 'markMemoryPending'
/** 动作：补做记忆同步。 */
export const ACTION_RETRY_MEMORY = 'retryMemory'

/** 全部动作名。 */
export const JOB_ACTIONS = Object.freeze([
  ACTION_VALIDATE,
  ACTION_PREPARE,
  ACTION_COMPILE,
  ACTION_GENERATE,
  ACTION_REVIEW,
  ACTION_MARK_INCOMPLETE,
  ACTION_AWAIT_SELECTION,
  ACTION_CONTINUE,
  ACTION_RETRY,
  ACTION_DISCARD,
  ACTION_ACCEPT,
  ACTION_SAVE_PROSE,
  ACTION_SYNC_MEMORY,
  ACTION_COMPLETE,
  ACTION_CANCEL,
  ACTION_FINISH_CANCEL,
  ACTION_FAIL,
  ACTION_BLOCK,
  ACTION_RESUME,
  ACTION_MARK_MEMORY_PENDING,
  ACTION_RETRY_MEMORY,
])

/**
 * 每个动作的去向（`next`）与副作用说明。UI 只需要动作名，状态机负责映射。
 * @type {Readonly<Record<string, {next: string, kind: string}>>}
 */
export const JOB_ACTION_TARGETS = Object.freeze({
  [ACTION_VALIDATE]: { next: VALIDATING, kind: 'forward' },
  [ACTION_PREPARE]: { next: PREPARING, kind: 'forward' },
  [ACTION_COMPILE]: { next: COMPILING, kind: 'forward' },
  [ACTION_GENERATE]: { next: GENERATING, kind: 'forward' },
  [ACTION_REVIEW]: { next: REVIEWING, kind: 'forward' },
  [ACTION_MARK_INCOMPLETE]: { next: INCOMPLETE, kind: 'branch' },
  [ACTION_AWAIT_SELECTION]: { next: AWAITING_SELECTION, kind: 'branch' },
  [ACTION_CONTINUE]: { next: AWAITING_SELECTION, kind: 'branch' },
  [ACTION_RETRY]: { next: GENERATING, kind: 'recovery' },
  [ACTION_DISCARD]: { next: CANCELLED, kind: 'terminal' },
  [ACTION_ACCEPT]: { next: AWAITING_COMMIT, kind: 'forward' },
  [ACTION_SAVE_PROSE]: { next: SAVING_PROSE, kind: 'forward' },
  [ACTION_SYNC_MEMORY]: { next: SYNCING_MEMORY, kind: 'forward' },
  [ACTION_COMPLETE]: { next: COMPLETED, kind: 'terminal' },
  [ACTION_CANCEL]: { next: CANCELLING, kind: 'interrupt' },
  [ACTION_FINISH_CANCEL]: { next: CANCELLED, kind: 'terminal' },
  [ACTION_FAIL]: { next: FAILED_RECOVERABLE, kind: 'recovery' },
  [ACTION_BLOCK]: { next: BLOCKED, kind: 'terminal' },
  [ACTION_RESUME]: { next: null, kind: 'recovery' },
  [ACTION_MARK_MEMORY_PENDING]: { next: PROSE_SAVED_MEMORY_PENDING, kind: 'recovery' },
  [ACTION_RETRY_MEMORY]: { next: SYNCING_MEMORY, kind: 'recovery' },
})

// --------------------------------------------------------------------------
// 转换表（10.3 的唯一权威定义）
// --------------------------------------------------------------------------

/**
 * 合法转换表：`from → [to, ...]`。
 *
 * 逐条对应 10.3 的状态图：
 *
 * - 正向链：`queued → validating → preparing → compiling → generating → reviewing`；
 * - `reviewing` 分叉到 `incomplete` 或 `awaiting_selection`；
 * - `awaiting_selection → awaiting_commit → saving_prose → syncing_memory → completed`；
 * - 任意可中断阶段 → `cancelling → cancelled`（{@link INTERRUPTIBLE_STATES} 展开）；
 * - 可恢复失败 → `failed_recoverable`；不可继续输入错误 → `blocked`；
 * - 正文已保存但记忆失败 → `prose_saved_memory_pending`（`saving_prose` 与
 *   `syncing_memory` 都可进入）。
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const JOB_TRANSITIONS = Object.freeze({
  [QUEUED]: Object.freeze([VALIDATING, FAILED_RECOVERABLE, BLOCKED, CANCELLING]),
  [VALIDATING]: Object.freeze([PREPARING, FAILED_RECOVERABLE, BLOCKED, CANCELLING]),
  [PREPARING]: Object.freeze([COMPILING, FAILED_RECOVERABLE, BLOCKED, CANCELLING]),
  [COMPILING]: Object.freeze([GENERATING, FAILED_RECOVERABLE, BLOCKED, CANCELLING]),
  [GENERATING]: Object.freeze([REVIEWING, FAILED_RECOVERABLE, CANCELLING]),
  [REVIEWING]: Object.freeze([
    INCOMPLETE, AWAITING_SELECTION, FAILED_RECOVERABLE, BLOCKED, CANCELLING,
  ]),
  [INCOMPLETE]: Object.freeze([
    GENERATING, AWAITING_SELECTION, CANCELLED, FAILED_RECOVERABLE, CANCELLING,
  ]),
  [AWAITING_SELECTION]: Object.freeze([
    AWAITING_COMMIT, FAILED_RECOVERABLE, BLOCKED, CANCELLING,
  ]),
  [AWAITING_COMMIT]: Object.freeze([SAVING_PROSE, FAILED_RECOVERABLE, CANCELLING]),
  [SAVING_PROSE]: Object.freeze([
    SYNCING_MEMORY, PROSE_SAVED_MEMORY_PENDING, FAILED_RECOVERABLE, CANCELLING,
  ]),
  [SYNCING_MEMORY]: Object.freeze([
    COMPLETED, PROSE_SAVED_MEMORY_PENDING, FAILED_RECOVERABLE, CANCELLING,
  ]),
  [PROSE_SAVED_MEMORY_PENDING]: Object.freeze([SYNCING_MEMORY, FAILED_RECOVERABLE]),
  [COMPLETED]: Object.freeze([]),
  [CANCELLING]: Object.freeze([CANCELLED, FAILED_RECOVERABLE]),
  [CANCELLED]: Object.freeze([]),
  [FAILED_RECOVERABLE]: Object.freeze([CANCELLING, BLOCKED]),
  [BLOCKED]: Object.freeze([]),
})

/**
 * 每个状态下允许的动作名（10.3 要求按钮可点性从这里输出）。
 *
 * 动作名 → 目标状态的映射见 {@link JOB_ACTION_TARGETS}；这里列出的每个动作都
 * 必须能在 {@link JOB_TRANSITIONS} 里找到对应的合法边，测试逐条核对。
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const JOB_ACTIONS_BY_STATE = Object.freeze({
  [QUEUED]: Object.freeze([ACTION_VALIDATE, ACTION_CANCEL]),
  [VALIDATING]: Object.freeze([ACTION_PREPARE, ACTION_CANCEL]),
  [PREPARING]: Object.freeze([ACTION_COMPILE, ACTION_CANCEL]),
  [COMPILING]: Object.freeze([ACTION_GENERATE, ACTION_CANCEL]),
  [GENERATING]: Object.freeze([ACTION_REVIEW, ACTION_CANCEL]),
  [REVIEWING]: Object.freeze([ACTION_AWAIT_SELECTION, ACTION_MARK_INCOMPLETE, ACTION_CANCEL]),
  [INCOMPLETE]: Object.freeze([
    ACTION_CONTINUE, ACTION_RETRY, ACTION_DISCARD, ACTION_CANCEL,
  ]),
  [AWAITING_SELECTION]: Object.freeze([ACTION_ACCEPT, ACTION_CANCEL]),
  [AWAITING_COMMIT]: Object.freeze([ACTION_SAVE_PROSE, ACTION_CANCEL]),
  [SAVING_PROSE]: Object.freeze([ACTION_SYNC_MEMORY, ACTION_CANCEL]),
  [SYNCING_MEMORY]: Object.freeze([ACTION_COMPLETE, ACTION_CANCEL]),
  [PROSE_SAVED_MEMORY_PENDING]: Object.freeze([ACTION_RETRY_MEMORY]),
  [COMPLETED]: Object.freeze([]),
  [CANCELLING]: Object.freeze([ACTION_FINISH_CANCEL]),
  [CANCELLED]: Object.freeze([]),
  [FAILED_RECOVERABLE]: Object.freeze([ACTION_RESUME, ACTION_CANCEL, ACTION_BLOCK]),
  [BLOCKED]: Object.freeze([]),
})

// --------------------------------------------------------------------------
// 任务种类
// --------------------------------------------------------------------------

/** 任务种类：新章生成。 */
export const KIND_GENERATE_CHAPTER = 'generate-chapter'
/** 任务种类：续写。 */
export const KIND_CONTINUE = 'continue-chapter'
/** 任务种类：定向修订。 */
export const KIND_REVISE = 'revise-chapter'
/** 任务种类：只评不改。 */
export const KIND_REVIEW = 'review-chapter'
/** 任务种类：记忆同步。 */
export const KIND_SYNC_MEMORY = 'sync-memory'
/** 任务种类：立绘出图。 */
export const KIND_ILLUSTRATION = 'illustration'

/** 已知任务种类。 */
export const JOB_KINDS = Object.freeze([
  KIND_GENERATE_CHAPTER,
  KIND_CONTINUE,
  KIND_REVISE,
  KIND_REVIEW,
  KIND_SYNC_MEMORY,
  KIND_ILLUSTRATION,
])

// --------------------------------------------------------------------------
// 时钟
// --------------------------------------------------------------------------

/**
 * 解析时间源。**本模块任何地方都不直接读系统时钟**，只走这里。
 *
 * 接受四种形式：
 * - `function`：原样返回（测试常用 `() => FIXED_ISO`）；
 * - `Date`：返回固定时刻的时钟；
 * - `string`：当作固定 ISO 时刻；
 * - `number`：当作固定 epoch 毫秒。
 *
 * 传 `undefined` 时返回读系统时钟的默认实现 —— 生产路径唯一读表的地方。
 *
 * @param {(() => string)|Date|string|number|undefined} [clock] - 时间源。
 * @returns {() => string} 返回 ISO 时间戳的时钟函数。
 */
export function resolveClock(clock) {
  if (typeof clock === 'function') return clock
  if (clock instanceof Date) {
    const frozen = clock.toISOString()
    return () => frozen
  }
  if (typeof clock === 'string') return () => clock
  if (typeof clock === 'number') {
    const frozen = new Date(clock).toISOString()
    return () => frozen
  }
  return () => new Date().toISOString()
}

/**
 * 造一个按固定步长前进的确定性时钟，供测试断言逐条时间戳。
 * @param {string} start - 起始 ISO 时刻。
 * @param {number} [stepMs] - 每次调用前进的毫秒数。
 * @returns {() => string} 时钟函数。
 */
export function steppingClock(start, stepMs = 1000) {
  let current = new Date(start).getTime()
  return () => {
    const stamp = new Date(current).toISOString()
    current += stepMs
    return stamp
  }
}

// --------------------------------------------------------------------------
// 内部工具
// --------------------------------------------------------------------------

/** 合法任务 ID：单一文件名，不含路径分隔符与控制字符。 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 任务目录相对作品根的位置。 */
const RUNTIME_SEGMENTS = Object.freeze(['.novel-runtime', 'workshop', 'jobs'])

/** 幂等索引文件名。 */
const INDEX_FILE = '_index.json'

/** 索引结构版本。 */
const INDEX_VERSION = 1

/**
 * 造一个带稳定 `code` 的错误。
 * @param {string} code - 稳定诊断码。
 * @param {string} message - 中文说明。
 * @returns {Error} 错误对象。
 */
function failure(code, message) {
  const error = new Error(`${code}: ${message}`)
  error.code = code
  return error
}

/**
 * FNV-1a 32 位摘要，用于从 `requestId` 派生确定性任务 ID。
 * @param {string} text - 输入文本。
 * @returns {string} 8 位十六进制摘要。
 */
function digest(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 任务目录：`<root>/.novel-runtime/workshop/jobs/`。
 * @param {string} root - 作品根目录。
 * @returns {string} 任务目录绝对路径。
 */
export function jobsDirectory(root) {
  return join(resolve(String(root)), ...RUNTIME_SEGMENTS)
}

/**
 * 单个任务文件路径。
 * @param {string} root - 作品根目录。
 * @param {string} id - 任务 ID。
 * @returns {string} 任务文件绝对路径。
 * @throws {Error} `code: 'UNSAFE_JOB_ID'` 当 `id` 不是安全的单一文件名。
 */
export function jobPath(root, id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) {
    throw failure(UNSAFE_JOB_ID, `任务 ID 不是安全的单一文件名：${JSON.stringify(id)}`)
  }
  return join(jobsDirectory(root), `${id}.json`)
}

/**
 * 当前状态是否在已知状态表里。
 * @param {string} state - 待检查状态。
 * @returns {boolean} 是否为已知状态。
 */
export function isKnownState(state) {
  return typeof state === 'string' && JOB_STATES.includes(state)
}

/**
 * 状态是否为终态。
 * @param {string} state - 状态名。
 * @returns {boolean} `completed` / `cancelled` / `blocked` 为 true。
 */
export function isTerminalState(state) {
  return TERMINAL_STATES.includes(state)
}

/**
 * 状态是否可从失败中回到它继续（{@link STABLE_STATES}）。
 * @param {string} state - 状态名。
 * @returns {boolean} 是否稳定阶段。
 */
export function isStableState(state) {
  return STABLE_STATES.includes(state)
}

// --------------------------------------------------------------------------
// 状态机（纯函数部分）
// --------------------------------------------------------------------------

/**
 * 某状态下允许的动作名数组。
 *
 * 10.3 要求"状态转换与可执行动作在单一模块定义；按钮是否可点从该模块输出"，
 * 这就是那个唯一出口。终态返回**空数组**（不是 `undefined`），UI 据此禁用全部
 * 按钮；未知状态同样返回空数组，不抛错。
 *
 * @param {string} state - 任务状态。
 * @returns {string[]} 允许的动作名（新数组，调用方可安全排序/过滤）。
 */
export function availableActions(state) {
  // `Object.hasOwn` 而不是 `JOB_ACTIONS_BY_STATE[state] === undefined`：状态名来自
  // 盘上的任务文件，`'constructor'` / `'toString'` 这类原型键取到的是函数，
  // 展开它就抛 `TypeError`，而本函数对未知状态的契约是**返回空数组**。
  const actions = Object.hasOwn(JOB_ACTIONS_BY_STATE, state) ? JOB_ACTIONS_BY_STATE[state] : undefined
  return actions === undefined ? [] : [...actions]
}

/**
 * 判断一次转换是否合法，**不修改任何对象**。
 *
 * @param {string} from - 当前状态。
 * @param {string} to - 目标状态。
 * @returns {{ok: boolean, code: string|null, from: string, to: string}} 判定结果。
 *   `code` 为 `null` 表示合法；否则是 {@link UNKNOWN_JOB_STATE} /
 *   {@link UNKNOWN_CURRENT_STATE} / {@link ILLEGAL_TRANSITION} /
 *   {@link JOB_STATE_UNCHANGED} 之一。
 */
export function canTransition(from, to) {
  if (!isKnownState(to)) {
    return { ok: false, code: UNKNOWN_JOB_STATE, from, to }
  }
  if (!isKnownState(from)) {
    return { ok: false, code: UNKNOWN_CURRENT_STATE, from, to }
  }
  if (from === to) {
    return { ok: false, code: JOB_STATE_UNCHANGED, from, to }
  }
  // `failed_recoverable` 的出边不是固定列表：它回到任务自己的 `lastStableState`
  // （10.3 的"可恢复失败"，回退点见 {@link STABLE_STATES}）。这条动态规则写在
  // 同一张转换表的判定里，仍然只有这一个地方定义合法性。
  if (from === FAILED_RECOVERABLE && isStableState(to)) {
    return { ok: true, code: null, from, to }
  }
  const allowed = JOB_TRANSITIONS[from]
  if (!allowed.includes(to)) {
    return { ok: false, code: ILLEGAL_TRANSITION, from, to }
  }
  return { ok: true, code: null, from, to }
}

/**
 * 某个状态的可达状态数组。
 *
 * `failed_recoverable` 的目标取决于任务自己的 `lastStableState`，静态表里只列出
 * 与回退点无关的边（`cancelling` / `blocked`）；`resumeJob` 的目标请用
 * {@link resumeTarget} 查询。判定合法性一律走 {@link canTransition}。
 *
 * @param {string} state - 任务状态。
 * @returns {string[]} 可达状态（未知状态返回空数组）。
 */
export function nextStates(state) {
  // 同 {@link availableActions}：原型键不能当成"有这条转换"。
  const allowed = Object.hasOwn(JOB_TRANSITIONS, state) ? JOB_TRANSITIONS[state] : undefined
  return allowed === undefined ? [] : [...allowed]
}

/**
 * 任务失败后 resume 会回到哪个状态。
 * @param {Record<string, unknown>} job - 任务对象。
 * @returns {string|null} `lastStableState`（合法时），否则 `null`。
 */
export function resumeTarget(job) {
  const target = job?.lastStableState
  if (job?.state === PROSE_SAVED_MEMORY_PENDING) return SYNCING_MEMORY
  if (job?.state !== FAILED_RECOVERABLE) return null
  return isStableState(target) ? target : null
}

/**
 * 把状态写回任务，并维护 `lastStableState` / `previousState`。
 * @param {Record<string, unknown>} job - 任务对象（就地修改）。
 * @param {string} next - 目标状态。
 * @returns {void}
 */
function setState(job, next) {
  job.previousState = job.state
  job.state = next
  if (isStableState(next)) job.lastStableState = next
  job.history = Array.isArray(job.history) ? job.history : []
  job.history.push(next)
}

// --------------------------------------------------------------------------
// 事件
// --------------------------------------------------------------------------

/**
 * 追加一条事件并推进 `cursor`。
 *
 * 序号**必须单调递增**：显式传入 `event.sequence` 时不大于当前 `cursor` 会被
 * 拒绝（{@link EVENT_SEQUENCE_NOT_MONOTONIC}），不自动改写；不传时取
 * `cursor + 1`。`cursor` 始终等于已追加事件的**最大序号**，所以
 * `eventsSince(job, cursor)` 只会返回游标之后的事件（9.6 的重连补齐语义）。
 *
 * @param {Record<string, unknown>} job - 任务对象（就地修改）。
 * @param {{type?: string, state?: string, detail?: unknown, at?: string, sequence?: number}} event
 *   - 事件内容。`type` 默认 `'event'`，`state` 默认当前状态。
 * @param {{clock?: (() => string)|Date|string|number}} [options] - 时间源。
 * @returns {{ok: boolean, code: string|null, event: Record<string, unknown>|null, cursor: number}}
 *   结果；失败时 `event` 为 `null`，`cursor` 不变。
 */
export function appendEvent(job, event, options = {}) {
  const clock = resolveClock(options.clock)
  const current = Number.isInteger(job.cursor) && job.cursor >= 0 ? job.cursor : 0
  const requested = event?.sequence
  let sequence
  if (requested === undefined || requested === null) {
    sequence = current + 1
  } else if (!Number.isInteger(requested) || requested <= current) {
    return { ok: false, code: EVENT_SEQUENCE_NOT_MONOTONIC, event: null, cursor: current }
  } else {
    sequence = requested
  }
  const record = {
    sequence,
    type: typeof event?.type === 'string' ? event.type : 'event',
    state: typeof event?.state === 'string' ? event.state : job.state,
    detail: event?.detail === undefined ? null : event.detail,
    at: typeof event?.at === 'string' ? event.at : clock(),
  }
  job.events = Array.isArray(job.events) ? job.events : []
  job.events.push(record)
  job.cursor = sequence
  job.updatedAt = record.at
  return { ok: true, code: null, event: record, cursor: sequence }
}

/**
 * 游标之后的事件，供"订阅中断后补齐已持久化事件"使用（9.6）。
 *
 * 只读，不修改 `job`；返回的是**浅拷贝数组**，元素仍是任务里的对象引用
 * （调用方只读）。
 *
 * @param {Record<string, unknown>} job - 任务对象。
 * @param {number} cursor - 客户端已收到的事件序号；传 `0` 表示要全部。
 * @returns {Record<string, unknown>[]} `sequence > cursor` 的事件，按序号升序。
 */
export function eventsSince(job, cursor) {
  const events = Array.isArray(job.events) ? job.events : []
  const from = Number.isFinite(cursor) ? Number(cursor) : 0
  return events.filter((entry) => Number(entry?.sequence) > from).sort((a, b) => a.sequence - b.sequence)
}

/**
 * 造一个订阅游标，用于把"读到哪"和"任务本身"分开。
 * @param {number} [sequence] - 已收到的最大事件序号。
 * @returns {{sequence: number, released: boolean}} 游标对象。
 */
export function createCursor(sequence = 0) {
  return { sequence: Number.isFinite(sequence) ? Number(sequence) : 0, released: false }
}

/**
 * **释放事件订阅**，不是取消任务。
 *
 * 10.4 明确区分两件事：
 *
 * - 切屏、浏览器断线、Remote 流被释放 → 只停止该订阅，**后台 Job 按配置继续**；
 * - 显式 `JobService.cancel(jobId)` → 才取消生成（本模块的 {@link cancelJob}）。
 *
 * 本函数只把游标标为已释放并返回它；它**不触碰任务状态**，也**不调用**
 * `cancelJob`。生成网络请求由任务自己的 AbortController 持有，不能绑定到某个
 * 读者的订阅生命周期上。
 *
 * @param {{sequence?: number, released?: boolean}|number} cursor - 订阅游标（或裸序号）。
 * @returns {{sequence: number, released: boolean}} 已释放的游标。
 */
export function releaseSubscription(cursor) {
  const target = typeof cursor === 'number' ? createCursor(cursor) : cursor
  if (target === null || typeof target !== 'object') return { sequence: 0, released: true }
  target.released = true
  return target
}

// --------------------------------------------------------------------------
// 任务对象
// --------------------------------------------------------------------------

/**
 * @typedef {object} Job
 * @property {string} id - 任务 ID（由 `requestId` 派生，确定性）。
 * @property {string} projectId - 作品 ID。
 * @property {string} sessionId - 会话 ID。
 * @property {string} kind - 任务种类（见 {@link JOB_KINDS}）。
 * @property {string} branch - 分支名。
 * @property {string} requestId - 幂等键。
 * @property {string} state - 当前状态（{@link JOB_STATES} 之一）。
 * @property {string} previousState - 上一个状态（新建时等于 `queued`）。
 * @property {string} lastStableState - 最后一个稳定阶段，`resumeJob` 用它回退。
 * @property {unknown} inputSnapshot - 任务输入快照（读取清单与源摘要）。
 * @property {number} cursor - 已持久化事件的最大序号。
 * @property {number} attempts - 生成尝试次数。
 * @property {string} createdAt - 创建时刻（ISO）。
 * @property {string} updatedAt - 最近更新时刻（ISO）。
 * @property {string[]} history - 走过的状态序列。
 * @property {{sequence: number, type: string, state: string, detail: unknown, at: string}[]} events
 *   - 事件流，`sequence` 严格递增。
 */

/**
 * 创建任务对象（纯函数，不落盘）。
 *
 * `requestId` 是幂等键：任务 ID 由 `requestId` 派生，因此同一 `requestId` 一定
 * 得到同一 `id`；配合 {@link createJob} 的索引检查，"重复点击保存"只应用一次。
 *
 * @param {object} input - 创建入参。
 * @param {string} input.projectId - 作品 ID。
 * @param {string} input.sessionId - 会话 ID。
 * @param {string} input.kind - 任务种类。
 * @param {string} [input.branch] - 分支名，默认 `'main'`。
 * @param {unknown} [input.inputSnapshot] - 任务输入快照，默认 `null`。
 * @param {string} [input.requestId] - 幂等键；缺省时按入参派生。
 * @param {string} [input.id] - 显式指定任务 ID（覆盖派生值）。
 * @param {number} [input.attempts] - 初始尝试次数，默认 `0`。
 * @param {string} [input.createdAt] - 创建时刻；缺省用时钟。
 * @param {(() => string)|Date|string|number} [input.clock] - 时间源。
 * @returns {Job} 新任务对象，`state === 'queued'`。
 * @throws {Error} `code: 'INVALID_JOB_INPUT'` 当必需字符串字段缺失。
 * @throws {Error} `code: 'UNSAFE_JOB_ID'` 当派生或显式 ID 不安全。
 */
export function buildJob(input) {
  const projectId = input?.projectId
  const sessionId = input?.sessionId
  const kind = input?.kind
  for (const [field, value] of [['projectId', projectId], ['sessionId', sessionId], ['kind', kind]]) {
    if (typeof value !== 'string' || value.length === 0) {
      throw failure(INVALID_JOB_INPUT, `createJob 缺少必需字符串字段：${field}`)
    }
  }
  const clock = resolveClock(input.clock)
  const requestId = typeof input.requestId === 'string' && input.requestId.length > 0
    ? input.requestId
    : `${projectId}:${sessionId}:${kind}:${typeof input.branch === 'string' ? input.branch : 'main'}`
  const id = typeof input.id === 'string' && input.id.length > 0
    ? input.id
    : `job-${digest(requestId)}`
  if (!SAFE_ID.test(id)) {
    throw failure(UNSAFE_JOB_ID, `任务 ID 不是安全的单一文件名：${JSON.stringify(id)}`)
  }
  const createdAt = typeof input.createdAt === 'string' ? input.createdAt : clock()
  return {
    id,
    projectId,
    sessionId,
    kind,
    branch: typeof input.branch === 'string' && input.branch.length > 0 ? input.branch : 'main',
    requestId,
    state: QUEUED,
    previousState: QUEUED,
    lastStableState: QUEUED,
    inputSnapshot: input.inputSnapshot === undefined ? null : input.inputSnapshot,
    cursor: 0,
    attempts: Number.isInteger(input.attempts) ? input.attempts : 0,
    createdAt,
    updatedAt: createdAt,
    history: [QUEUED],
    events: [],
  }
}

/**
 * 建一个任务对象并追加 `created` 事件（纯函数，不落盘）。
 * @param {object} input - 见 {@link buildJob}。
 * @returns {Job} 新任务对象，已带一条 `created` 事件（`sequence === 1`）。
 */
export function createJobObject(input) {
  const job = buildJob(input)
  const clock = resolveClock(input?.clock)
  appendEvent(job, {
    type: 'created',
    state: QUEUED,
    detail: { projectId: job.projectId, sessionId: job.sessionId, kind: job.kind, branch: job.branch },
    at: job.createdAt,
  }, { clock })
  return job
}

// --------------------------------------------------------------------------
// 转换
// --------------------------------------------------------------------------

/**
 * 执行一次状态转换。
 *
 * **非法转换返回稳定码拒绝，绝不静默接受**：结果里 `ok === false`、`code` 为
 * {@link ILLEGAL_TRANSITION}（或 {@link UNKNOWN_JOB_STATE} /
 * {@link UNKNOWN_CURRENT_STATE}），并且 `job` 完全不被修改 —— 状态、`cursor`、
 * `events`、`history` 都保持原样。
 *
 * 成功时：就地更新 `state` / `previousState` / `lastStableState` / `updatedAt`，
 * 追加一条 `type: 'transition'` 事件（`sequence` 递增），`cursor` 跟着走。
 *
 * @param {Job} job - 任务对象（就地修改）。
 * @param {string} nextState - 目标状态。
 * @param {unknown} [detail] - 事件 detail，任意可序列化值，默认 `null`。
 * @param {{clock?: (() => string)|Date|string|number, type?: string, attempts?: number}} [options]
 *   - `clock` 时间源；`type` 覆盖事件类型；`attempts` 显式设置尝试次数。
 * @returns {{ok: boolean, code: string|null, job: Job, from: string, to: string, event: Record<string, unknown>|null}}
 *   结果对象；`job` 始终是传入的同一对象引用。
 */
export function transition(job, nextState, detail, options = {}) {
  const from = job?.state
  const verdict = canTransition(from, nextState)
  if (!verdict.ok) {
    return { ok: false, code: verdict.code, job, from, to: nextState, event: null }
  }
  const clock = resolveClock(options.clock)
  const at = clock()
  setState(job, nextState)
  job.updatedAt = at
  if (Number.isInteger(options.attempts)) job.attempts = options.attempts
  const appended = appendEvent(job, {
    type: typeof options.type === 'string' ? options.type : 'transition',
    state: nextState,
    detail: detail === undefined
      ? { from, to: nextState }
      : { from, to: nextState, detail },
    at,
  }, { clock })
  if (!appended.ok) {
    // 理论上不可达：cursor 由本模块独占维护。真发生了要把状态回滚，不留半转换。
    job.state = from
    job.previousState = from
    return { ok: false, code: appended.code, job, from, to: nextState, event: null }
  }
  return { ok: true, code: null, job, from, to: nextState, event: appended.event }
}

// --------------------------------------------------------------------------
// 取消与恢复
// --------------------------------------------------------------------------

/**
 * **取消任务**（10.4 的 `JobService.cancel(jobId)`），与释放订阅无关。
 *
 * 语义按 10.3 / 10.4：
 *
 * - 正常路径：`任意可中断阶段 → cancelling → cancelled`，两步各追加一条事件，
 *   调用方拿到 `state === 'cancelled'`。
 * - **跨过提交点**（`saving_prose` / `syncing_memory`）：不虚报"已取消"，返回
 *   `ok: false`、`code: 'CANCEL_AFTER_COMMIT_POINT'`，`commitStage` 给出当前实际
 *   提交阶段，调用方据此进入恢复逻辑。任务**不会被改动**。
 * - `prose_saved_memory_pending`、终态、`failed_recoverable`：也不可直接取消
 *   （前者用 {@link resumeJob}，后者先 `cancelling`），返回对应稳定码。
 *
 * 取消只推进状态，**不删除已落盘片段**：保留到最后已收到的片段（10.4）。
 *
 * @param {Job} job - 任务对象（就地修改）。
 * @param {{clock?: (() => string)|Date|string|number, reason?: string}} [options] - 时间源与原因。
 * @returns {{ok: boolean, code: string|null, job: Job, state: string, commitStage: string|null, events: Record<string, unknown>[]}}
 *   结果；`commitStage` 非 `null` 表示已跨过提交点。
 */
export function cancelJob(job, options = {}) {
  const from = job?.state
  if (COMMIT_POINT_STATES.includes(from)) {
    return {
      ok: false, code: CANCEL_AFTER_COMMIT_POINT, job, state: from, commitStage: from, events: [],
    }
  }
  const first = transition(job, CANCELLING, options.reason === undefined ? null : { reason: options.reason }, options)
  if (!first.ok) {
    return { ok: false, code: first.code, job, state: job.state, commitStage: null, events: [] }
  }
  const second = transition(job, CANCELLED, { reason: options.reason ?? null }, options)
  if (!second.ok) {
    return { ok: false, code: second.code, job, state: job.state, commitStage: null, events: [first.event] }
  }
  return { ok: true, code: null, job, state: job.state, commitStage: null, events: [first.event, second.event] }
}

/**
 * 把任务标为可恢复失败。
 *
 * 只从非终态、非 `cancelling` 的状态进入；`prose_saved_memory_pending` 是
 * "正文已保存"的事实，不允许被 `failed_recoverable` 覆盖（记忆失败要用
 * {@link resumeJob} 补做），因此也在拒绝之列。
 *
 * @param {Job} job - 任务对象（就地修改）。
 * @param {unknown} [detail] - 失败详情（错误码、请求 ID、attempt）。
 * @param {{clock?: (() => string)|Date|string|number, attempts?: number}} [options] - 时间源与尝试次数。
 * @returns {{ok: boolean, code: string|null, job: Job, from: string}} 结果。
 */
export function failJob(job, detail, options = {}) {
  const from = job?.state
  if (from === PROSE_SAVED_MEMORY_PENDING) {
    return { ok: false, code: ILLEGAL_TRANSITION, job, from }
  }
  const result = transition(job, FAILED_RECOVERABLE, detail, options)
  return { ok: result.ok, code: result.code, job, from }
}

/**
 * 从 `failed_recoverable` 回到它失败前所处的稳定阶段。
 *
 * 回退目标就是任务对象上的 `lastStableState`（由 {@link transition} 在每次进入
 * 稳定阶段时维护）。两个额外分支：
 *
 * - `prose_saved_memory_pending`：正文已在盘上，只需补做记忆同步，回到
 *   `syncing_memory`（10.3 的"正文已保存但记忆失败"分支）。
 * - 其余状态：返回 {@link JOB_NOT_RESUMABLE}，不猜、不改。
 *
 * `lastStableState` 缺失、未知或就是 `failed_recoverable` 本身时返回
 * {@link NO_STABLE_STATE}，而不是随机挑一个状态。
 *
 * @param {Job} job - 任务对象（就地修改）。
 * @param {{clock?: (() => string)|Date|string|number, detail?: unknown}} [options] - 时间源与详情。
 * @returns {{ok: boolean, code: string|null, job: Job, from: string, resumedTo: string|null, events: Record<string, unknown>[]}}
 *   结果；`resumedTo` 是实际回到的状态。
 */
export function resumeJob(job, options = {}) {
  const from = job?.state
  if (from === PROSE_SAVED_MEMORY_PENDING) {
    const result = transition(job, SYNCING_MEMORY, { reason: 'memory-retry' }, options)
    return {
      ok: result.ok,
      code: result.code,
      job,
      from,
      resumedTo: result.ok ? SYNCING_MEMORY : null,
      events: result.event === null ? [] : [result.event],
    }
  }
  if (from !== FAILED_RECOVERABLE) {
    return { ok: false, code: JOB_NOT_RESUMABLE, job, from, resumedTo: null, events: [] }
  }
  const target = job.lastStableState
  if (!isStableState(target)) {
    return { ok: false, code: NO_STABLE_STATE, job, from, resumedTo: null, events: [] }
  }
  const result = transition(job, target, options.detail === undefined ? { reason: 'resume' } : options.detail, options)
  return {
    ok: result.ok,
    code: result.code,
    job,
    from,
    resumedTo: result.ok ? target : null,
    events: result.event === null ? [] : [result.event],
  }
}

// --------------------------------------------------------------------------
// 落盘
// --------------------------------------------------------------------------

/**
 * 读幂等索引（`_index.json`）。
 *
 * 索引只是加速幂等判定的**提示**：真值始终是 `<id>.json` 本身。索引缺失或损坏
 * 时返回空索引，由 {@link createJob} 走"扫描任务目录重建"的回退路径。
 *
 * @param {string} root - 作品根目录。
 * @returns {{version: number, byRequestId: Record<string, string>}} 索引内容。
 */
export function readIndex(root) {
  const file = join(jobsDirectory(root), INDEX_FILE)
  if (!existsSync(file)) return { version: INDEX_VERSION, byRequestId: {} }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const byRequestId = parsed?.byRequestId
    if (byRequestId === null || typeof byRequestId !== 'object') {
      return { version: INDEX_VERSION, byRequestId: {} }
    }
    return { version: INDEX_VERSION, byRequestId: { ...byRequestId } }
  } catch {
    return { version: INDEX_VERSION, byRequestId: {} }
  }
}

/**
 * 写幂等索引（原子写）。
 * @param {string} root - 作品根目录。
 * @param {Record<string, string>} byRequestId - `requestId → jobId`。
 * @returns {string} 索引文件路径。
 */
export function writeIndex(root, byRequestId) {
  const file = join(jobsDirectory(root), INDEX_FILE)
  atomicWriteJson(file, { version: INDEX_VERSION, byRequestId })
  return file
}

/**
 * 把任务原子写入 `<root>/.novel-runtime/workshop/jobs/<id>.json`。
 *
 * 用 {@link module:lib/fsx.atomicWriteJson}：同目录临时文件 + fsync + 替换，
 * 进程被中断时只会留下旧文件或完整新文件，不会有半截 JSON。
 *
 * @param {string} root - 作品根目录。
 * @param {Job} job - 任务对象。
 * @returns {string} 落盘路径。
 * @throws {Error} `code: 'UNSAFE_JOB_ID'` ID 不安全；`code: 'WRITE_FAILED'` 写入失败。
 */
export function saveJob(root, job) {
  if (typeof root !== 'string' || root.length === 0) {
    throw failure(INVALID_JOB_STORE_ROOT, 'saveJob 需要一个作品根目录')
  }
  const target = jobPath(root, job?.id)
  mkdirSync(jobsDirectory(root), { recursive: true })
  atomicWriteJson(target, job)
  return target
}

/**
 * 读取任务。
 * @param {string} root - 作品根目录。
 * @param {string} id - 任务 ID。
 * @returns {Job|undefined} 任务对象；文件不存在或 `id` 不是安全的单一文件名时返回
 *   `undefined`（查询函数不抛错；需要明确报错请用 {@link jobPath}）。
 * @throws {Error} `code: 'JOB_NOT_FOUND'` 当文件存在但 JSON 损坏。
 */
export function loadJob(root, id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) return undefined
  const target = join(jobsDirectory(root), `${id}.json`)
  if (!existsSync(target)) return undefined
  try {
    return JSON.parse(readFileSync(target, 'utf8'))
  } catch (error) {
    throw failure(JOB_NOT_FOUND, `任务文件无法解析：${target}（${error?.message ?? error}）`)
  }
}

/**
 * 列出任务，可按 `projectId` / `state` 过滤。
 *
 * 索引文件 `_index.json` 与临时文件会被跳过；单个任务文件损坏时**跳过该条**，
 * 不让一条坏数据挡住整个列表 —— {@link rebuildIndex} 的自愈正是靠这里读得动，
 * 一条坏文件不该让"索引重建"也一起失败。
 *
 * @param {string} root - 作品根目录。
 * @param {{projectId?: string, state?: string, kind?: string, branch?: string, limit?: number}} [filter]
 *   - 过滤条件；全部省略时返回全部任务。
 * @returns {Job[]} 任务数组，按 `createdAt` 升序、同刻按 `id` 升序。损坏的任务文件
 *   不出现在结果里（列表没有上报它的位置，跳过即是不上报）。
 */
export function listJobs(root, filter = {}) {
  const directory = jobsDirectory(root)
  if (!existsSync(directory)) return []
  const ids = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('_'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .filter((id) => SAFE_ID.test(id))
    .sort()
  const out = []
  for (const id of ids) {
    let job
    try {
      job = loadJob(root, id)
    } catch {
      // `loadJob` 对"文件在但 JSON 坏了"是抛 `JOB_NOT_FOUND`。列表必须跳过它：
      // 否则一条坏数据让 `listJobs` 整体抛错，进而让 `createJob` 的自愈路径失效。
      continue
    }
    if (job === undefined) continue
    if (typeof filter.projectId === 'string' && job.projectId !== filter.projectId) continue
    if (typeof filter.state === 'string' && job.state !== filter.state) continue
    if (typeof filter.kind === 'string' && job.kind !== filter.kind) continue
    if (typeof filter.branch === 'string' && job.branch !== filter.branch) continue
    out.push(job)
  }
  out.sort((a, b) => {
    const left = String(a.createdAt ?? '')
    const right = String(b.createdAt ?? '')
    if (left !== right) return left < right ? -1 : 1
    return String(a.id) < String(b.id) ? -1 : 1
  })
  return Number.isInteger(filter.limit) && filter.limit >= 0 ? out.slice(0, filter.limit) : out
}

/**
 * 扫描任务目录，重建 `requestId → jobId` 索引。
 *
 * 用于索引缺失或损坏后的自愈；同一 `requestId` 出现多条时保留**最早创建**的
 * 那条（幂等语义要求"第一次保存"胜出）。
 *
 * @param {string} root - 作品根目录。
 * @returns {{version: number, byRequestId: Record<string, string>}} 重建后的索引。
 */
export function rebuildIndex(root) {
  const byRequestId = {}
  for (const job of listJobs(root)) {
    const key = job.requestId
    if (typeof key !== 'string' || key.length === 0) continue
    if (byRequestId[key] !== undefined) continue
    byRequestId[key] = job.id
  }
  return { version: INDEX_VERSION, byRequestId }
}

// --------------------------------------------------------------------------
// 对外主入口
// --------------------------------------------------------------------------

/**
 * 建任务并落盘，`requestId` 幂等。
 *
 * 10.4 要求"重复点击保存"只应用一次，因此本函数的契约是：
 *
 * - 同一个 `requestId` 第二次调用**返回既有任务**，`created: false`，
 *   **不新建文件、不追加事件**（任务数保持 1）；
 * - 新 `requestId` 才写 `<root>/.novel-runtime/workshop/jobs/<id>.json` 并更新索引；
 * - 索引缺失/损坏时先 {@link rebuildIndex} 自愈再判定，所以幂等不依赖索引完好。
 *
 * @param {string} root - 作品根目录。
 * @param {object} input - 见 {@link buildJob}。
 * @returns {{ok: boolean, created: boolean, job: Job, path: string, code: string|null}}
 *   `created === true` 表示本次新建；`false` 表示命中了既有任务。
 * @throws {Error} `code: 'INVALID_JOB_INPUT'` 入参缺失；`code: 'UNSAFE_JOB_ID'` ID 不安全；
 *   `code: 'WRITE_FAILED'` 写入失败。
 */
export function createJob(root, input) {
  if (typeof root !== 'string' || root.length === 0) {
    throw failure(INVALID_JOB_STORE_ROOT, 'createJob 需要一个作品根目录')
  }
  const clock = resolveClock(input?.clock)
  const probe = buildJob({ ...input, clock })
  const directory = jobsDirectory(root)
  if (!existsSync(directory)) {
    const job = createJobObject({ ...input, clock })
    const path = saveJob(root, job)
    writeIndex(root, { ...readIndex(root).byRequestId, [job.requestId]: job.id })
    return { ok: true, created: true, job, path, code: null }
  }
  let index = readIndex(root)
  let existingId = index.byRequestId[probe.requestId]
  if (existingId === undefined) {
    index = rebuildIndex(root)
    existingId = index.byRequestId[probe.requestId]
  }
  if (existingId !== undefined) {
    const existing = loadJob(root, existingId)
    if (existing !== undefined) {
      if (index.byRequestId[probe.requestId] !== existingId) {
        writeIndex(root, { ...index.byRequestId, [probe.requestId]: existingId })
      }
      return { ok: true, created: false, job: existing, path: jobPath(root, existingId), code: null }
    }
  }
  const job = createJobObject({ ...input, clock })
  const path = saveJob(root, job)
  writeIndex(root, { ...index.byRequestId, [job.requestId]: job.id })
  return { ok: true, created: true, job, path, code: null }
}

/**
 * 读取任务的当前可执行动作（UI 按钮可点性的唯一来源，10.3）。
 * @param {string} root - 作品根目录。
 * @param {string} id - 任务 ID。
 * @returns {string[]} 动作名数组；任务不存在或状态未知时为空数组。
 */
export function actionsForJob(root, id) {
  const job = loadJob(root, id)
  return job === undefined ? [] : availableActions(job.state)
}

/**
 * 列出任务目录里的任务文件（含 `_index.json`），用于诊断与测试断言。
 * @param {string} root - 作品根目录。
 * @returns {string[]} 文件名，升序。
 */
export function jobFiles(root) {
  const directory = jobsDirectory(root)
  if (!existsSync(directory)) return []
  return readdirSync(directory)
    .filter((name) => {
      try {
        return statSync(join(directory, name)).isFile()
      } catch {
        return false
      }
    })
    .sort()
}

/** 事件类型：任务创建。 */
export const EVENT_CREATED = 'created'
/** 事件类型：状态转换。 */
export const EVENT_TRANSITION = 'transition'