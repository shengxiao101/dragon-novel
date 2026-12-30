/**
 * 正文与记忆的受控提交与恢复（SubmissionService）。
 *
 * 设计依据：《novel-workshop 插件完整设计与实施方案》第 8.5 节（授权、并发和恢复）、
 * 第 10.4 节（失败与重试规则），以及 12.1 的 COM-01 / COM-02。
 *
 * 逐条落实 8.5：
 *
 * 1. **授权绑定具体结果**。`authorizations` 记录作者确认时看到的正文摘要、
 *    Delta 摘要与将改动的文件集合；`commitSubmission` 的"复核候选和基线"一步
 *    会把这三项与当前候选重新算一遍，任何一项变了就拒绝（`AUTHORIZATION_MISMATCH`），
 *    原授权不能继续使用。
 * 2. **锁的范围是项目/分支的正式写入**，配合源文件摘要校验。提交/恢复/回退都先取
 *    项目+分支的写锁（{@link acquireWriteLock}）；读任务与独立候选不需要锁。
 * 3. **可恢复协调流程（六步，顺序逐字照抄 8.5）**：
 *    `准备提交记录 → 复核候选和基线 → 写正文 → 写 Delta/memory → 写检查点与状态 → 标记完成`。
 *    六个步骤名定义在 {@link SUBMISSION_STEPS}，顺序即执行顺序，日志里每步一条
 *    `{ name, state, at, effects }` 记录。
 * 4. **某步失败时记录已经发生的副作用**（`effects` / `steps[].effects`），后续恢复
 *    **以文件摘要确认该步是否已完成**（{@link resumeSubmission}），已完成的不重复写入。
 * 5. **不能仅用 try/catch 回滚覆盖文件**。{@link rollbackSubmission} 只回退"确认属于
 *    本次事务且当前摘要与提交记录一致"的文件；作者手工改过的文件保留修改并进入
 *    `conflicts`。
 *
 * 另外两条硬约束：
 *
 * - **写盘可注入**。所有正文/记忆/检查点写入都经过 `writeFile` 端口（默认
 *   {@link defaultWriteFile}），测试因此可以注入故障并计数；提交记录本身用
 *   {@link module:lib/fsx.atomicWriteJson} 落盘。
 * - **时间源可注入**。本模块内部不直接读系统时钟，全部走 `now` 参数经
 *   {@link resolveClock}（复用 `job-store.js` 的实现）解析。
 *
 * @module submission-service
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'

import { atomicWriteJson, atomicWriteText, readTextIfExists } from '../src/lib/fsx.js'
import { sha256Text } from '../src/lib/hashing.js'
import { resolveClock } from './job-store.js'
import {validateSubmissionGuard,submissionProseAlreadyWritten} from './host/submission-workflow-contract.js'

// --------------------------------------------------------------------------
// 稳定码
// --------------------------------------------------------------------------

/** 提交入参缺失或不合法（缺 root/projectId/branch/candidateId/writes 等）。 */
export const INVALID_SUBMISSION_INPUT = 'INVALID_SUBMISSION_INPUT'
/** 提交 ID 不是安全的单一文件名。 */
export const UNSAFE_SUBMISSION_ID = 'UNSAFE_SUBMISSION_ID'
/** 提交记录文件存在但 JSON 损坏。 */
export const SUBMISSION_NOT_FOUND = 'SUBMISSION_NOT_FOUND'
/** 目标路径不是作品根内的相对路径（绝对路径、`..`、盘符、空串）。 */
export const PATH_REJECTED = 'PATH_REJECTED'
/** 作者授权绑定的摘要/文件集合与当前候选不一致 —— 原授权失效（8.5 第一条）。 */
export const AUTHORIZATION_MISMATCH = 'AUTHORIZATION_MISMATCH'
/** 候选或基线文件摘要漂移，提交前必须重新审核（10.4）。 */
export const BASELINE_DRIFT = 'BASELINE_DRIFT'
/** 正文写入失败。 */
export const PROSE_WRITE_FAILED = 'PROSE_WRITE_FAILED'
/** Delta/memory 写入失败（正文已保存 → `prose_saved_memory_pending`）。 */
export const MEMORY_WRITE_FAILED = 'MEMORY_WRITE_FAILED'
/** 检查点/状态写入失败。 */
export const CHECKPOINT_WRITE_FAILED = 'CHECKPOINT_WRITE_FAILED'
/** 恢复时发现文件既不是事务前的样子也不是事务写完的样子 —— 作者手改过。 */
export const SUBMISSION_FILE_CONFLICT = 'SUBMISSION_FILE_CONFLICT'
/**
 * 恢复时调用方试图用自己带来的正文/Delta 内容替换盘上记录里的内容。
 *
 * 恢复只能重放**不可变的盘上记录**：调用方可以给恢复选项（游标、是否跳过等），
 * 但绝不能给文件内容，否则同一个提交 ID 就能把未经复核的新正文写进正式目录，
 * 而记录里的摘要还宣称是别的东西（B15）。
 */
export const SUBMISSION_CONTENT_SUBSTITUTION = 'SUBMISSION_CONTENT_SUBSTITUTION'
/** 已有部分落盘的提交记录，必须走 resume 而不是重新 commit，避免重复写入。 */
export const SUBMISSION_RESUME_REQUIRED = 'SUBMISSION_RESUME_REQUIRED'
/** 当前状态不在可恢复集合里。 */
export const SUBMISSION_NOT_RESUMABLE = 'SUBMISSION_NOT_RESUMABLE'
/** 项目/分支写锁被别的提交持有。 */
export const BRANCH_LOCKED = 'BRANCH_LOCKED'

// --------------------------------------------------------------------------
// 提交状态
// --------------------------------------------------------------------------

/** 已建记录，尚未提交。 */
export const STATE_PREPARED = 'prepared'
/** 提交事务进行中。 */
export const STATE_RUNNING = 'running'
/** 正文已保存但记忆同步未完成；正文不回滚，记忆待补。与 job-store 同名状态对齐。 */
export const STATE_PROSE_SAVED_MEMORY_PENDING = 'prose_saved_memory_pending'
/** 可恢复失败（尚未写出正文，或正文+记忆都已写出但后续步骤失败）。 */
export const STATE_FAILED_RECOVERABLE = 'failed_recoverable'
/** 提交完成。 */
export const STATE_COMPLETED = 'completed'
/** 授权失效或基线漂移，未写任何作品文件。 */
export const STATE_REJECTED = 'rejected'
/** 已回退。 */
export const STATE_ROLLED_BACK = 'rolled_back'
/** 回退时发现作者手改内容，保留其修改。 */
export const STATE_CONFLICT = 'conflict'

/**
 * 全部提交状态。
 * @type {readonly string[]}
 */
export const SUBMISSION_STATES = Object.freeze([
  STATE_PREPARED,
  STATE_RUNNING,
  STATE_PROSE_SAVED_MEMORY_PENDING,
  STATE_FAILED_RECOVERABLE,
  STATE_COMPLETED,
  STATE_REJECTED,
  STATE_ROLLED_BACK,
  STATE_CONFLICT,
])

/**
 * 可恢复状态：{@link resumeSubmission} 只接受这几种。
 *
 * - `prose_saved_memory_pending`：正文已在盘上，只需补做记忆与检查点；
 * - `failed_recoverable`：可能已经写出了一部分，按摘要逐项确认；
 * - `running`：进程在提交中途消失，记录停在"进行中"，同样按摘要逐项确认。
 *
 * @type {readonly string[]}
 */
export const RESUMABLE_STATES = Object.freeze([
  STATE_RUNNING,
  STATE_PROSE_SAVED_MEMORY_PENDING,
  STATE_FAILED_RECOVERABLE,
])

// --------------------------------------------------------------------------
// 六步流程（8.5 逐字顺序）
// --------------------------------------------------------------------------

/** 步骤 1：准备提交记录。 */
export const STEP_PREPARE = 'prepare-record'
/** 步骤 2：复核候选和基线（含授权复核）。 */
export const STEP_VERIFY = 'verify-candidate'
/** 步骤 3：写正文。 */
export const STEP_PROSE = 'write-prose'
/** 步骤 4：写 Delta/memory。 */
export const STEP_MEMORY = 'write-memory'
/** 步骤 5：写检查点与状态。 */
export const STEP_CHECKPOINT = 'write-checkpoint'
/** 步骤 6：标记完成。 */
export const STEP_COMPLETE = 'mark-complete'
/** 回退步骤（不在六步正向流程里，只在回退时追加日志）。 */
export const STEP_ROLLBACK = 'rollback'

/**
 * 可恢复协调流程的六步，顺序逐字照抄设计文档 8.5。
 * @type {readonly string[]}
 */
export const SUBMISSION_STEPS = Object.freeze([
  STEP_PREPARE,
  STEP_VERIFY,
  STEP_PROSE,
  STEP_MEMORY,
  STEP_CHECKPOINT,
  STEP_COMPLETE,
])

/** 步骤状态：未开始。 */
export const STEP_PENDING = 'pending'
/** 步骤状态：进行中。 */
export const STEP_RUNNING = 'running'
/** 步骤状态：已完成。 */
export const STEP_DONE = 'done'
/** 步骤状态：失败。 */
export const STEP_FAILED = 'failed'

// --------------------------------------------------------------------------
// 文件种类
// --------------------------------------------------------------------------

/** 正式正文。 */
export const KIND_PROSE = 'prose'
/** Delta 记录。 */
export const KIND_DELTA = 'delta'
/** 写作记忆。 */
export const KIND_MEMORY = 'memory'
/** 检查点。 */
export const KIND_CHECKPOINT = 'checkpoint'
/** 卷/章状态文件。 */
export const KIND_STATE = 'state'

/**
 * 全部文件种类。
 * @type {readonly string[]}
 */
export const KINDS = Object.freeze([KIND_PROSE, KIND_DELTA, KIND_MEMORY, KIND_CHECKPOINT, KIND_STATE])

/** 每种文件种类归属的步骤组。 */
const GROUP_OF_KIND = Object.freeze({
  [KIND_PROSE]: 'prose',
  [KIND_DELTA]: 'memory',
  [KIND_MEMORY]: 'memory',
  [KIND_CHECKPOINT]: 'checkpoint',
  [KIND_STATE]: 'checkpoint',
})

/** 每组写入失败时的稳定码。 */
const WRITE_FAILURE_CODE = Object.freeze({
  prose: PROSE_WRITE_FAILED,
  memory: MEMORY_WRITE_FAILED,
  checkpoint: CHECKPOINT_WRITE_FAILED,
})

/** 组 → 步骤名。 */
const STEP_OF_GROUP = Object.freeze({
  prose: STEP_PROSE,
  memory: STEP_MEMORY,
  checkpoint: STEP_CHECKPOINT,
})

// --------------------------------------------------------------------------
// 内部常量与工具
// --------------------------------------------------------------------------

/** 合法提交 ID：单一文件名，不含路径分隔符与控制字符。 */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** 提交记录目录相对作品根的位置。 */
const SUBMISSION_SEGMENTS = Object.freeze(['.novel-runtime', 'workshop', 'submissions'])

/** 写锁目录相对作品根的位置。 */
const LOCK_SEGMENTS = Object.freeze(['.novel-runtime', 'workshop', 'locks'])

/** 提交记录结构版本。 */
const RECORD_VERSION = 1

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
 * FNV-1a 32 位摘要，用于从候选信息派生确定性提交 ID（与 job-store 同算法）。
 * @param {string} text - 输入文本。
 * @returns {string} 8 位十六进制摘要。
 */
function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 深拷贝一个可 JSON 序列化的值。
 * @param {unknown} value - 待拷贝值。
 * @returns {any} 拷贝结果。
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * 把任意片段压成安全的单一文件名片段。
 * @param {unknown} value - 原始片段。
 * @returns {string} 只含 `[A-Za-z0-9._-]` 的片段。
 */
function sanitizeSegment(value) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64)
  return text.length === 0 ? 'default' : text
}

/**
 * 排序后按换行拼接，用于与顺序无关的集合比较。
 * @param {unknown} list - 字符串数组。
 * @returns {string} 规范化文本。
 */
function sortedJoin(list) {
  const items = Array.isArray(list) ? list.map((item) => String(item)) : []
  return items.sort().join('\n')
}

/**
 * 文件种类 → 步骤组。
 * @param {string} kind - 文件种类。
 * @returns {string} 组名（`prose` / `memory` / `checkpoint`）。
 */
export function groupOfKind(kind) {
  // 原型键（`'constructor'` 等）不是文件种类：不判自有的写法会返回 `Object` 这个
  // 函数，让调用方拿到的"组名"不是一个字符串。
  return Object.hasOwn(GROUP_OF_KIND, kind) ? GROUP_OF_KIND[kind] : 'prose'
}

/**
 * 解析写盘端口。缺省是 {@link defaultWriteFile}。
 * @param {((target: string, content: string, context?: object) => unknown)|undefined} port - 注入端口。
 * @returns {(target: string, content: string, context?: object) => unknown} 可用端口。
 */
function resolveWriteFile(port) {
  return typeof port === 'function' ? port : defaultWriteFile
}

/**
 * 解析读盘端口。缺省是 `fsx.readTextIfExists`（不存在时返回 `undefined`，不抛错）。
 * @param {((target: string) => unknown)|undefined} port - 注入端口。
 * @returns {(target: string) => unknown} 可用端口。
 */
function resolveReadFile(port) {
  return typeof port === 'function' ? port : readTextIfExists
}

/**
 * 解析删除端口。缺省删除存在的文件，文件不存在时返回 `false`。
 * @param {((target: string) => unknown)|undefined} port - 注入端口。
 * @returns {(target: string) => unknown} 可用端口。
 */
function resolveRemoveFile(port) {
  return typeof port === 'function' ? port : defaultRemoveFile
}

/**
 * 默认写盘端口：原子写文本（同目录临时文件 + fsync + 替换）。
 *
 * 端口契约是**只接受字符串**：摘要一律按 `sha256Text(content)` 计算，落盘后
 * 读回来算摘要必然一致，不需要在"对象怎么序列化"上做二次约定。
 *
 * @param {string} target - 绝对路径。
 * @param {string} content - 完整文件文本。
 * @returns {string} 目标路径。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 内容不是字符串；
 *   `code: 'WRITE_FAILED'` 写入失败。
 */
export function defaultWriteFile(target, content) {
  if (typeof content !== 'string') {
    throw failure(INVALID_SUBMISSION_INPUT, `writeFile 端口只接受字符串内容：${target}`)
  }
  return atomicWriteText(target, content)
}

/**
 * 默认删除端口。
 * @param {string} target - 绝对路径。
 * @returns {boolean} 是否真的删掉了文件。
 */
export function defaultRemoveFile(target) {
  if (!existsSync(target)) return false
  unlinkSync(target)
  return true
}

/**
 * 读取一个文件的文本；读不到（不存在）时返回 `undefined`。
 * @param {(target: string) => unknown} readFile - 读端口。
 * @param {string} target - 绝对路径。
 * @returns {Promise<string|undefined>} 文件文本或 `undefined`。
 */
async function readTextOf(readFile, target) {
  const value = await readFile(target)
  return typeof value === 'string' ? value : undefined
}

/**
 * 读取一个文件的当前摘要；文件不存在时返回 `null`。
 * @param {(target: string) => unknown} readFile - 读端口。
 * @param {string} target - 绝对路径。
 * @returns {Promise<string|null>} 摘要或 `null`。
 */
async function digestOfFile(readFile, target) {
  const text = await readTextOf(readFile, target)
  return text === undefined ? null : sha256Text(text)
}

/**
 * 提交记录目录：`<root>/.novel-runtime/workshop/submissions/`。
 * @param {string} root - 作品根目录。
 * @returns {string} 绝对路径。
 */
export function submissionsDirectory(root) {
  return join(resolve(String(root)), ...SUBMISSION_SEGMENTS)
}

/**
 * 单个提交记录文件路径。
 * @param {string} root - 作品根目录。
 * @param {string} id - 提交 ID。
 * @returns {string} 绝对路径。
 * @throws {Error} `code: 'UNSAFE_SUBMISSION_ID'` 当 `id` 不是安全的单一文件名。
 */
export function submissionPath(root, id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) {
    throw failure(UNSAFE_SUBMISSION_ID, `提交 ID 不是安全的单一文件名：${JSON.stringify(id)}`)
  }
  return join(submissionsDirectory(root), `${id}.json`)
}

/**
 * 提交记录相对作品根的路径（写进副作用日志用）。
 * @param {{id: string}} record - 提交记录。
 * @returns {string} POSIX 风格相对路径。
 */
export function relativeRecordPath(record) {
  return `${SUBMISSION_SEGMENTS.join('/')}/${record.id}.json`
}

/**
 * 项目/分支写锁文件路径（8.5 第二条：锁的范围是项目/分支的正式写入）。
 * @param {string} root - 作品根目录。
 * @param {string} projectId - 项目 ID。
 * @param {string} branch - 分支名。
 * @returns {string} 绝对路径。
 */
export function submissionLockPath(root, projectId, branch) {
  const name = `${sanitizeSegment(projectId)}__${sanitizeSegment(branch)}.lock`
  return join(resolve(String(root)), ...LOCK_SEGMENTS, name)
}

/**
 * Windows 设备名。带任何扩展名也仍然是设备名（`aux.md` 不是普通文件）。
 */
const RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

/**
 * 拒绝在 Windows 上会指向别处的路径片段。
 *
 * 三种形状都能让"作品根内的相对路径"这个前提失效，而它们都能通过 `..` 与
 * 绝对路径的检查：
 *
 * - **`:`（NTFS 备用数据流）**：`main/0001.md:hidden` 写的是 `0001.md` 的一条
 *   ADS，`dir` 列不出来，正文看起来没写进去，内容却已经在盘上；
 * - **尾点/尾空格**：Win32 在打开文件时会去掉它们，所以记录里的
 *   `main/0001.md.` 实际落在 `main/0001.md` 上，摘要与路径不再对应；
 * - **设备名**：`CON` / `AUX` / `NUL` / `COM1` / `LPT1` 写的是设备而不是文件。
 *
 * @param {string} normalized - 已归一化成正斜杠的相对路径。
 * @param {string} original - 原始入参（错误消息用）。
 * @returns {void}
 * @throws {Error} `code: 'PATH_REJECTED'` 任一片段不安全。
 */
function assertSafeSegments(normalized, original) {
  for (const segment of normalized.split('/')) {
    if (segment.includes(':')) {
      throw failure(PATH_REJECTED, `目标路径的片段不能含 ':'（NTFS 备用数据流）：${original}`)
    }
    if (segment.endsWith('.') || segment.endsWith(' ')) {
      throw failure(PATH_REJECTED, `目标路径的片段不能以 '.' 或空格结尾（Windows 会去掉它）：${original}`)
    }
    if (RESERVED_DEVICE_NAME.test(segment)) {
      throw failure(PATH_REJECTED, `目标路径的片段是 Windows 设备名：${segment}`)
    }
  }
}

/**
 * 把一个作品根内的相对路径解析成绝对路径。
 *
 * 拒绝绝对路径、盘符、UNC 前缀与任何 `..` 片段；解析结果必须仍在作品根内。
 *
 * @param {string} root - 作品根目录。
 * @param {string} relativePath - 相对路径（反斜杠会被归一化成正斜杠）。
 * @returns {{relative: string, absolute: string}} 归一化后的相对路径与绝对路径。
 * @throws {Error} `code: 'PATH_REJECTED'` 路径不在作品根内。
 */
export function resolveWritePath(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw failure(PATH_REJECTED, `目标路径必须是非空字符串：${JSON.stringify(relativePath)}`)
  }
  const normalized = relativePath.split('\\').join('/')
  if (normalized.startsWith('/') || isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw failure(PATH_REJECTED, `目标路径必须是作品根内的相对路径：${relativePath}`)
  }
  if (normalized.split('/').includes('..')) {
    throw failure(PATH_REJECTED, `目标路径不能包含 '..'：${relativePath}`)
  }
  assertSafeSegments(normalized, relativePath)
  const rootAbsolute = resolve(String(root))
  const absolute = resolve(rootAbsolute, normalized)
  if (absolute !== rootAbsolute && !absolute.startsWith(rootAbsolute + sep)) {
    throw failure(PATH_REJECTED, `目标路径逃出作品根：${relativePath}`)
  }
  return { relative: normalized, absolute }
}

/**
 * 目标文件的绝对路径（记录里只存相对路径，绝对路径按当前作品根重算）。
 * @param {{root: string}} record - 提交记录。
 * @param {{path: string}} entry - 文件条目。
 * @returns {string} 绝对路径。
 */
function entryAbsolute(record, entry) {
  return resolveWritePath(record.root, entry.path).absolute
}

/**
 * 归纳一组写入：文件集合、集合摘要、正文摘要、Delta 摘要、检查点摘要。
 *
 * 摘要口径固定，`previewSubmission` 输出的就是这里算出来的值，作者确认后原样写进
 * `authorizations`，提交时再算一次做比对 —— 这就是 8.5 第一条的"授权绑定具体结果"。
 *
 * - `fileSet`：去重排序后的相对路径数组；
 * - `fileSetDigest = sha256Text(fileSet.join('\n'))`；
 * - `proseDigest / deltaDigest / checkpointDigest`：组内每项
 *   `路径 + NUL + sha256Text(内容)`，按写入顺序用换行连接后取 `sha256Text`。
 *
 * @param {{path: string, kind: string, content: string}[]} writes - 待写入清单。
 * @returns {{fileSet: string[], fileSetDigest: string, proseDigest: string,
 *   deltaDigest: string, checkpointDigest: string, entries: object[]}} 归纳结果。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 条目缺字段或种类不合法；
 *   `code: 'PATH_REJECTED'` 路径不合法。
 */
export function summarizeWrites(writes) {
  if (!Array.isArray(writes) || writes.length === 0) {
    throw failure(INVALID_SUBMISSION_INPUT, 'writes 必须是非空数组')
  }
  const entries = writes.map((write, index) => {
    if (write === null || typeof write !== 'object') {
      throw failure(INVALID_SUBMISSION_INPUT, `writes[${index}] 必须是对象`)
    }
    const kind = write.kind
    if (!KINDS.includes(kind)) {
      throw failure(INVALID_SUBMISSION_INPUT, `writes[${index}].kind 不合法：${JSON.stringify(kind)}（可选 ${KINDS.join(' / ')}）`)
    }
    if (typeof write.content !== 'string') {
      throw failure(INVALID_SUBMISSION_INPUT, `writes[${index}].content 必须是字符串`)
    }
    const { relative } = resolveWritePath('.', write.path)
    return { path: relative, kind, content: write.content, group: groupOfKind(kind), index }
  })
  const seen = new Set()
  for (const entry of entries) {
    if (seen.has(entry.path)) {
      throw failure(INVALID_SUBMISSION_INPUT, `同一个路径在一次提交里出现多次：${entry.path}`)
    }
    seen.add(entry.path)
  }
  // 只在大小写上不同的两个路径在 Windows（NTFS 不区分大小写）上是**同一个文件**：
  // 一次提交里写两遍，盘上留下的是后写的那份，而记录与授权都说改了两个文件，
  // 回退时先写的那条也会因为摘要对不上被当成"作者手改"报冲突。
  const caseSeen = new Map()
  for (const entry of entries) {
    const key = entry.path.toLowerCase()
    const first = caseSeen.get(key)
    if (first !== undefined) {
      throw failure(
        INVALID_SUBMISSION_INPUT,
        `同一个路径以不同大小写出现两次，在 Windows 上它们是同一个文件：${first} / ${entry.path}`,
      )
    }
    caseSeen.set(key, entry.path)
  }
  const fileSet = [...seen].sort()
  const groupDigest = (group) => sha256Text(
    entries
      .filter((entry) => entry.group === group)
      .map((entry) => `${entry.path}\u0000${sha256Text(entry.content)}`)
      .join('\n'),
  )
  return {
    fileSet,
    fileSetDigest: sha256Text(fileSet.join('\n')),
    proseDigest: groupDigest('prose'),
    deltaDigest: groupDigest('memory'),
    checkpointDigest: groupDigest('checkpoint'),
    entries,
  }
}

// --------------------------------------------------------------------------
// 写锁（8.5 第二条）
// --------------------------------------------------------------------------

/**
 * 读锁文件内容。
 * @param {string} path - 锁文件路径。
 * @returns {object|undefined} 锁内容或 `undefined`。
 */
function readLock(path) {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 判断锁是否过期。
 * @param {object} holder - 锁内容。
 * @param {string} nowIso - 当前时刻。
 * @param {number|undefined} staleAfterMs - 过期阈值；非正数表示永不过期。
 * @returns {boolean} 是否可视为过期。
 */
function isStale(holder, nowIso, staleAfterMs) {
  if (typeof staleAfterMs !== 'number' || !(staleAfterMs > 0)) return false
  const then = Date.parse(String(holder?.at ?? ''))
  const now = Date.parse(nowIso)
  if (!Number.isFinite(then) || !Number.isFinite(now)) return false
  return now - then > staleAfterMs
}

/**
 * 取项目/分支的正式写入锁。
 *
 * 同一个 `submissionId` 重复取锁是**可重入**的（提交过程内部多次取锁不互斥）；
 * 别的提交持锁时返回 `acquired: false`，由调用方报 `BRANCH_LOCKED`。
 *
 * @param {string} root - 作品根目录。
 * @param {string} projectId - 项目 ID。
 * @param {string} branch - 分支名。
 * @param {{submissionId?: string, now?: (() => string)|Date|string|number,
 *   staleAfterMs?: number}} [options] - 持锁者标识、时间源、过期阈值。
 * @returns {{acquired: boolean, path: string, holder: object, code: string|null}} 取锁结果。
 */
export function acquireWriteLock(root, projectId, branch, options = {}) {
  const now = resolveClock(options.now)
  const path = submissionLockPath(root, projectId, branch)
  const holder = { submissionId: options.submissionId ?? null, projectId, branch, at: now() }
  const existing = readLock(path)
  if (existing !== undefined && existing.submissionId !== holder.submissionId) {
    if (!isStale(existing, holder.at, options.staleAfterMs)) {
      return { acquired: false, path, holder: existing, code: BRANCH_LOCKED }
    }
  }
  mkdirSync(dirname(path), { recursive: true })
  atomicWriteJson(path, holder)
  return { acquired: true, path, holder, code: null }
}

/**
 * 释放项目/分支写锁。锁不存在时返回 `false`；锁属于别的提交且调用方声明了
 * `submissionId` 时**不删**别人的锁，返回 `false`。
 * @param {string} root - 作品根目录。
 * @param {string} projectId - 项目 ID。
 * @param {string} branch - 分支名。
 * @param {{submissionId?: string}} [options] - 调用方标识。
 * @returns {boolean} 是否真的释放了锁。
 */
export function releaseWriteLock(root, projectId, branch, options = {}) {
  const path = submissionLockPath(root, projectId, branch)
  if (!existsSync(path)) return false
  const existing = readLock(path)
  if (existing !== undefined && options.submissionId !== undefined && existing.submissionId !== options.submissionId) {
    return false
  }
  unlinkSync(path)
  return true
}

// --------------------------------------------------------------------------
// 记录读写
// --------------------------------------------------------------------------

/**
 * 读回提交记录。`id` 不安全或记录不存在时返回 `undefined`（查询不抛错）。
 * @param {string} root - 作品根目录。
 * @param {string} id - 提交 ID。
 * @returns {object|undefined} 提交记录或 `undefined`。
 * @throws {Error} `code: 'SUBMISSION_NOT_FOUND'` 记录文件存在但 JSON 损坏。
 */
export function inspectSubmission(root, id) {
  if (typeof id !== 'string' || !SAFE_ID.test(id)) return undefined
  const target = join(submissionsDirectory(root), `${id}.json`)
  if (!existsSync(target)) return undefined
  try {
    return JSON.parse(readFileSync(target, 'utf8'))
  } catch (error) {
    throw failure(SUBMISSION_NOT_FOUND, `提交记录无法解析：${target}（${error?.message ?? error}）`)
  }
}

/**
 * 判断一份**从盘上读回**的记录能不能当作某个提交的幂等结果（B14）。
 *
 * 幂等命中等于回答"这次提交早就成功落盘了"，所以只认结构完整、并且确实绑定到
 * 同一个作品/项目/分支的记录。任何一项不满足都返回 `false`，调用方必须回到正常
 * 提交流程重新干活，而不是给一个没有任何持久证据的成功。
 *
 * 逐项要求：
 *
 * - `id` 非空且等于请求的提交 ID；
 * - `applied === true` 且 `state === STATE_COMPLETED`；
 * - `summary` 是对象且 `summary.fileSet` 是数组（有将改动的文件集合）；
 * - `authorizations` 是对象（有作者授权绑定）；
 * - `completedAt` 已设置；
 * - `projectId` / `branch` 与请求一致，且记录里的 `root` 指向同一个作品根。
 *
 * @param {object|undefined} persisted - {@link inspectSubmission} 读回的记录。
 * @param {{id: string, projectId: string, branch: string, root: string}} expected - 本次请求的绑定信息。
 * @returns {boolean} 是否可以按幂等结果返回。
 */
function isPersistedCompletedRecord(persisted, expected) {
  if (persisted === null || typeof persisted !== 'object' || Array.isArray(persisted)) return false
  if (typeof persisted.id !== 'string' || persisted.id.length === 0 || persisted.id !== expected.id) return false
  if (persisted.applied !== true || persisted.state !== STATE_COMPLETED) return false
  if (persisted.summary === null || typeof persisted.summary !== 'object' || !Array.isArray(persisted.summary.fileSet)) return false
  if (persisted.authorizations === null || typeof persisted.authorizations !== 'object') return false
  if (typeof persisted.completedAt !== 'string' || persisted.completedAt.length === 0) return false
  if (persisted.projectId !== expected.projectId || persisted.branch !== expected.branch) return false
  if (typeof persisted.root !== 'string' || resolve(persisted.root) !== resolve(expected.root)) return false
  return true
}

/**
 * 列出提交记录，可按 `projectId` / `branch` / `state` 过滤。
 * @param {string} root - 作品根目录。
 * @param {{projectId?: string, branch?: string, state?: string, limit?: number}} [filter] - 过滤条件。
 * @returns {object[]} 提交记录数组，按 `createdAt` 升序、同刻按 `id` 升序。
 */
export function listSubmissions(root, filter = {}) {
  const directory = submissionsDirectory(root)
  if (!existsSync(directory)) return []
  const ids = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('_'))
    .map((entry) => entry.name.slice(0, -'.json'.length))
    .filter((id) => SAFE_ID.test(id))
    .sort()
  const out = []
  for (const id of ids) {
    const record = inspectSubmission(root, id)
    if (record === undefined) continue
    if (typeof filter.projectId === 'string' && record.projectId !== filter.projectId) continue
    if (typeof filter.branch === 'string' && record.branch !== filter.branch) continue
    if (typeof filter.state === 'string' && record.state !== filter.state) continue
    out.push(record)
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
 * 原子落盘提交记录。
 *
 * 副作用日志先追加再写盘：日志描述的就是这次写入本身，写盘失败时盘上仍是旧记录，
 * 不会留下"声称写了但没写"的日志。
 *
 * @param {object} record - 提交记录。
 * @param {object|null} stepEntry - 归属的步骤日志条目，可为 `null`。
 * @param {() => string} now - 时间源。
 * @returns {string} 落盘路径。
 */
function persistRecord(record, stepEntry, now) {
  if (stepEntry !== null && stepEntry !== undefined) {
    pushEffect(record, stepEntry, { type: 'record', path: relativeRecordPath(record), digest: null, ok: true }, now)
  }
  record.updatedAt = now()
  const target = submissionPath(record.root, record.id)
  mkdirSync(submissionsDirectory(record.root), { recursive: true })
  atomicWriteJson(target, record)
  return target
}

/**
 * 把一条副作用同时写进总日志和当前步骤日志。
 * @param {object} record - 提交记录。
 * @param {object} stepEntry - 步骤日志条目。
 * @param {object} effect - 副作用描述。
 * @param {() => string} now - 时间源。
 * @returns {object} 补齐时间戳后的副作用。
 */
function pushEffect(record, stepEntry, effect, now) {
  const full = { step: stepEntry.name, at: now(), ...effect }
  record.effects.push(full)
  stepEntry.effects.push(full)
  return full
}

/**
 * 该步骤最后一次出现的日志条目。
 * @param {object} record - 提交记录。
 * @param {string} name - 步骤名。
 * @returns {object|undefined} 日志条目。
 */
function lastStepEntry(record, name) {
  const entries = (record.steps ?? []).filter((step) => step.name === name)
  return entries[entries.length - 1]
}

/**
 * 该步骤最后一次是否已完成。
 * @param {object} record - 提交记录。
 * @param {string} name - 步骤名。
 * @returns {boolean} 是否已完成。
 */
function stepDone(record, name) {
  return lastStepEntry(record, name)?.state === STEP_DONE
}

/**
 * 跑一个步骤并把开始/结束都写进提交日志。
 *
 * 日志条目形如
 * `{ name, state, at, startedAt, transitions: [{state, at}], effects: [], failure? }`，
 * 满足"每步开始/结束都要写进提交日志"。
 *
 * @param {object} record - 提交记录。
 * @param {string} name - 步骤名。
 * @param {() => string} now - 时间源。
 * @param {(entry: object) => Promise<unknown>} body - 步骤主体。
 * @returns {Promise<{ok: boolean, entry: object, error: Error|null}>} 步骤结果。
 */
async function runStep(record, name, now, body) {
  const startedAt = now()
  const entry = {
    name,
    state: STEP_RUNNING,
    at: startedAt,
    startedAt,
    transitions: [{ state: STEP_RUNNING, at: startedAt }],
    effects: [],
  }
  record.steps.push(entry)
  record.updatedAt = startedAt
  try {
    await body(entry)
    entry.state = STEP_DONE
    entry.at = now()
    entry.transitions.push({ state: STEP_DONE, at: entry.at })
    return { ok: true, entry, error: null }
  } catch (error) {
    entry.state = STEP_FAILED
    entry.at = now()
    entry.transitions.push({ state: STEP_FAILED, at: entry.at })
    entry.failure = { code: error?.code ?? 'STEP_FAILED', message: error?.message ?? String(error) }
    return { ok: false, entry, error }
  }
}

// --------------------------------------------------------------------------
// 建立提交记录
// --------------------------------------------------------------------------

/**
 * 建立提交记录。
 *
 * 记录里保存六步计划、作者授权、基线快照与全部待写入内容：
 *
 * - `expectedHashes`：作者声称的基线摘要（路径 → 摘要或 `null`）。可以包含**不写入**
 *   的文件（例如候选正文 `candidates/<candidateId>.md`），"复核候选和基线"一步会核对；
 * - `authorizations`：作者确认绑定的结果摘要 —— `{ proseDigest, deltaDigest, fileSet }`，
 *   通常直接取 {@link previewSubmission} 的输出。缺省为 `null`，此时提交会被拒绝；
 * - `writes`：真正要落盘的 `{ path, kind, content }`，`content` 必须是字符串。
 *
 * 提交 ID 默认由 `projectId / branch / candidateId / 文件集合摘要 / 正文摘要 / Delta 摘要`
 * 派生，所以同一批内容重复建立记录会得到**同一个 ID**，重复提交只会应用一次（COM-01）。
 *
 * 本函数**不写盘**：记录在"准备提交记录"一步才落盘。
 *
 * @param {object} input - 入参。
 * @param {string} input.root - 作品根目录。
 * @param {string} input.projectId - 项目 ID。
 * @param {string} input.branch - 分支名（锁的范围）。
 * @param {string} input.candidateId - 候选 ID。
 * @param {{path: string, kind: string, content: string}[]} input.writes - 待写入清单。
 * @param {Record<string, string|null>} [input.expectedHashes] - 基线摘要集合。
 * @param {{proseDigest?: string, deltaDigest?: string, fileSet?: string[]}|null} [input.authorizations]
 *   - 作者确认绑定的摘要。
 * @param {string} [input.id] - 显式提交 ID；缺省时按内容派生。
 * @param {((target: string) => unknown)} [input.readFile] - 读端口（建立快照用）。
 * @param {(() => string)|Date|string|number} [input.now] - 时间源。
 * @returns {Promise<object>} 提交记录。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 入参缺失；
 *   `code: 'UNSAFE_SUBMISSION_ID'` ID 不安全；`code: 'PATH_REJECTED'` 路径不合法。
 */
export async function createSubmission(input = {}) {
  const root = input.root
  if (typeof root !== 'string' || root.length === 0) {
    throw failure(INVALID_SUBMISSION_INPUT, 'createSubmission 需要一个作品根目录')
  }
  for (const key of ['projectId', 'branch', 'candidateId']) {
    if (typeof input[key] !== 'string' || input[key].length === 0) {
      throw failure(INVALID_SUBMISSION_INPUT, `createSubmission 缺少 ${key}`)
    }
  }
  const now = resolveClock(input.now)
  const readFile = resolveReadFile(input.readFile)
  const absoluteRoot = resolve(root)
  const summary = summarizeWrites(input.writes)

  const files = []
  for (const entry of summary.entries) {
    const { relative, absolute } = resolveWritePath(absoluteRoot, entry.path)
    const beforeContent = await readTextOf(readFile, absolute)
    files.push({
      path: relative,
      kind: entry.kind,
      group: entry.group,
      content: entry.content,
      before: beforeContent === undefined ? null : sha256Text(beforeContent),
      beforeContent: beforeContent === undefined ? null : beforeContent,
      after: sha256Text(entry.content),
    })
  }

  // The transaction's identity **includes what it started from**.
  //
  // §2.2 第 4 条：「作者的手工修改不得被错误回滚」. The id used to be derived from
  // `projectId|branch|candidateId|fileSetDigest|proseDigest|deltaDigest` — everything except
  // the `before` snapshots. That left a hole with a very specific shape:
  //
  //   1. a submission commits, then a rollback finds a hand-edited file and lands in `conflict`;
  //   2. the author presses 「保存为正式正文」 again for the same candidate;
  //   3. `createSubmission` re-reads `before` from the **current** file — which is the hand
  //      edit — so the id is unchanged and the baseline now matches;
  //   4. `commitSubmission` sees a persisted `conflict`, which is not in `RESUMABLE_STATES`,
  //      and proceeds. The hand edit is overwritten with nothing said about it.
  //
  // Putting `before` in the derivation makes step 3 produce a **different** id, so the second
  // commit is an honest new transaction whose baseline is the hand edit — a rollback of it
  // restores the author's text rather than the pre-edit original. Nothing is reused silently.
  //
  // A re-prepare of an unchanged work still derives the same id (same `before`), so the
  // idempotent path is untouched.
  const derivedId = `sub-${fnv1a([
    input.projectId,
    input.branch,
    input.candidateId,
    summary.fileSetDigest,
    summary.proseDigest,
    summary.deltaDigest,
    fnv1a(files.map((file) => `${file.path}:${file.before ?? '<absent>'}`).join('|')),
    ...(input.workflowGuard?[sha256Text(JSON.stringify(input.workflowGuard))]:[]),
  ].join('|'))}`
  const id = typeof input.id === 'string' && input.id.length > 0 ? input.id : derivedId
  if (!SAFE_ID.test(id)) {
    throw failure(UNSAFE_SUBMISSION_ID, `提交 ID 不是安全的单一文件名：${JSON.stringify(id)}`)
  }

  const createdAt = now()
  const authorizations = input.authorizations === null || input.authorizations === undefined
    ? null
    : {
      proseDigest: input.authorizations.proseDigest ?? null,
      deltaDigest: input.authorizations.deltaDigest ?? null,
      fileSet: Array.isArray(input.authorizations.fileSet)
        ? input.authorizations.fileSet.map((item) => String(item))
        : null,
      boundAt: now(),
    }

  return {
    version: RECORD_VERSION,
    id,
    root: absoluteRoot,
    projectId: input.projectId,
    branch: input.branch,
    candidateId: input.candidateId,
    ...(input.workflowGuard?{workflowGuard:clone(input.workflowGuard)}:{}),
    state: STATE_PREPARED,
    plan: [...SUBMISSION_STEPS],
    steps: [],
    effects: [],
    conflicts: [],
    applied: false,
    createdAt,
    updatedAt: createdAt,
    preparedAt: null,
    startedAt: null,
    completedAt: null,
    rolledBackAt: null,
    failure: null,
    expectedHashes: { ...(input.expectedHashes ?? {}) },
    authorizations,
    summary: {
      fileSet: summary.fileSet,
      fileSetDigest: summary.fileSetDigest,
      proseDigest: summary.proseDigest,
      deltaDigest: summary.deltaDigest,
      checkpointDigest: summary.checkpointDigest,
    },
    files,
    path: submissionPath(absoluteRoot, id),
  }
}

// --------------------------------------------------------------------------
// 预览（不写盘）
// --------------------------------------------------------------------------

/**
 * 预览将要改动的文件集合与各自的新旧摘要，**不写盘**。
 *
 * 返回的 `proseDigest / deltaDigest / fileSet` 就是作者要确认的授权材料，可以直接
 * 作为 `authorizations` 传给 {@link createSubmission}。`action` 说明每个文件是
 * `create`（原本不存在）、`update`（原本存在且内容会变）还是 `unchanged`（内容相同，
 * 不需要写）。
 *
 * @param {object} submission - {@link createSubmission} 产出的提交记录。
 * @param {{readFile?: (target: string) => unknown}} [options] - 可选读端口。
 * @returns {Promise<object>} 预览结果；含 `files`、`fileSet`、`fileSetDigest`、
 *   `proseDigest`、`deltaDigest`、`checkpointDigest`、`steps`、`writesRequired`。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 记录不合法。
 */
export async function previewSubmission(submission, options = {}) {
  const record = requireSubmission(submission)
  const readFile = resolveReadFile(options.readFile)
  const files = []
  for (const entry of record.files) {
    const absolute = entryAbsolute(record, entry)
    const before = await digestOfFile(readFile, absolute)
    files.push({
      path: entry.path,
      kind: entry.kind,
      group: entry.group,
      before,
      after: entry.after,
      action: before === entry.after ? 'unchanged' : before === null ? 'create' : 'update',
    })
  }
  return {
    ok: true,
    id: record.id,
    root: record.root,
    projectId: record.projectId,
    branch: record.branch,
    candidateId: record.candidateId,
    state: record.state,
    steps: [...SUBMISSION_STEPS],
    files,
    fileSet: [...record.summary.fileSet],
    fileSetDigest: record.summary.fileSetDigest,
    proseDigest: record.summary.proseDigest,
    deltaDigest: record.summary.deltaDigest,
    checkpointDigest: record.summary.checkpointDigest,
    writesRequired: files.filter((file) => file.action !== 'unchanged').length,
  }
}

/**
 * 校验提交记录入参。
 * @param {object} submission - 提交记录。
 * @returns {object} 同一对象。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 记录缺少必需字段。
 */
function requireSubmission(submission) {
  if (submission === null || typeof submission !== 'object') {
    throw failure(INVALID_SUBMISSION_INPUT, '需要一个提交记录对象')
  }
  if (typeof submission.root !== 'string' || typeof submission.id !== 'string' || !Array.isArray(submission.files)) {
    throw failure(INVALID_SUBMISSION_INPUT, '提交记录缺少 root / id / files')
  }
  return submission
}

/**
 * 校验**恢复**入参：只要求 `root` / `id`。
 *
 * 恢复的内容一律来自盘上记录，调用方根本不需要（也不允许）提供 `files`，所以这里
 * 不能沿用 {@link requireSubmission} 的"必须有 files"要求 —— 否则"只给提交 ID 恢复"
 * 这种最保守的用法反而会被挡在门外（B15）。
 *
 * @param {object} submission - 提交记录；只用于定位。
 * @returns {object} 同一对象。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 记录缺少 root / id。
 */
function requireResumeLocator(submission) {
  if (submission === null || typeof submission !== 'object') {
    throw failure(INVALID_SUBMISSION_INPUT, '需要一个提交记录对象')
  }
  if (typeof submission.root !== 'string' || typeof submission.id !== 'string') {
    throw failure(INVALID_SUBMISSION_INPUT, '提交记录缺少 root / id')
  }
  return submission
}

// --------------------------------------------------------------------------
// 提交
// --------------------------------------------------------------------------

/**
 * 按六步流程提交：`准备提交记录 → 复核候选和基线 → 写正文 → 写 Delta/memory →
 * 写检查点与状态 → 标记完成`。
 *
 * 语义要点：
 *
 * - **幂等**（COM-01）：**盘上**记录已经是 `completed` 且 `applied === true`、并且通过
 *   结构和项目/分支绑定复核（{@link isPersistedCompletedRecord}）时，直接返回
 *   `{ ok: true, idempotent: true, applied: false, writes: 0 }`，**不产生任何写入**；
 *   盘上没有记录时**不认**调用方传进来的内存副本，会照常走完整流程（B14）；
 * - **部分成功必须可观察**（COM-02）：正文写完但 Delta/memory 失败时状态是
 *   `prose_saved_memory_pending`，`ok: false` 但**不是**完全失败，正文文件确实在盘上；
 * - 已经部分落盘的记录（`running` / `prose_saved_memory_pending` / `failed_recoverable`）
 *   再调 `commitSubmission` 会被拒绝并给 `SUBMISSION_RESUME_REQUIRED`，必须走
 *   {@link resumeSubmission}，避免重复写入；
 * - 授权失效（`AUTHORIZATION_MISMATCH`）与基线漂移（`BASELINE_DRIFT`）在**写任何作品
 *   文件之前**被拒绝，状态是 `rejected`；
 * - 预期内的拒绝用 `ok: false` + `code` 返回，不抛异常；只有入参本身不合法才抛。
 *
 * @param {object} submission - {@link createSubmission} 产出的提交记录。
 * @param {{writeFile?: (target: string, content: string, context?: object) => unknown,
 *   readFile?: (target: string) => unknown,
 *   now?: (() => string)|Date|string|number}} [options] - 写盘端口、读端口、时间源。
 * @returns {Promise<object>} 提交结果；含 `ok`、`id`、`state`、`code`、`applied`、
 *   `idempotent`、`writes`、`steps`、`effects`、`conflicts`、`path`。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 记录不合法。
 */
export async function commitSubmission(submission, options = {}) {
  const source = requireSubmission(submission)
  const now = resolveClock(options.now)
  const writeFile = resolveWriteFile(options.writeFile)
  const readFile = resolveReadFile(options.readFile)
  const record = clone(source)
  record.root = resolve(record.root)
  record.path = submissionPath(record.root, record.id)

  // 幂等：真值只在盘上，不看调用方传进来的内存副本（B14）。
  // 盘上记录还必须通过结构 + 绑定复核，否则一律回到正常流程重新干活：
  // 内存里伪造一个 `{ state: 'completed', applied: true }` 不能换来零写入的"成功"。
  const persisted = inspectSubmission(record.root, record.id)
  if (isPersistedCompletedRecord(persisted, record)) {
    return idempotentResult(persisted)
  }
  if (persisted !== undefined && RESUMABLE_STATES.includes(persisted.state)) {
    return {
      ok: false,
      id: record.id,
      path: record.path,
      state: persisted.state,
      code: SUBMISSION_RESUME_REQUIRED,
      message: `提交 ${record.id} 已有部分落盘的记录（${persisted.state}），必须走 resumeSubmission`,
      applied: false,
      idempotent: false,
      writes: 0,
      steps: persisted.steps ?? [],
      effects: persisted.effects ?? [],
      conflicts: persisted.conflicts ?? [],
    }
  }

  const lock = acquireWriteLock(record.root, record.projectId, record.branch, {
    submissionId: record.id,
    now,
  })
  if (!lock.acquired) {
    return {
      ok: false,
      id: record.id,
      path: record.path,
      state: record.state,
      code: BRANCH_LOCKED,
      message: `项目/分支写锁被 ${lock.holder?.submissionId ?? '未知提交'} 持有`,
      applied: false,
      idempotent: false,
      writes: 0,
      steps: [],
      effects: [],
      conflicts: [],
    }
  }

  const ctx = { record, now, writeFile, readFile, writes: 0, beforeProse:options.beforeProse }
  record.steps = []
  record.effects = []
  record.conflicts = []
  record.failure = null
  record.state = STATE_RUNNING
  record.applied = false
  record.startedAt = now()

  try {
    const outcome = await runStep(record, STEP_PREPARE, now, async (entry) => {
      record.preparedAt = now()
      persistRecord(record, entry, now)
    })
    if (!outcome.ok) return failedResult(ctx, outcome, { lock })

    for (const name of [STEP_VERIFY, STEP_PROSE, STEP_MEMORY, STEP_CHECKPOINT, STEP_COMPLETE]) {
      const result = await runStep(record, name, now, async (entry) => {
        await runNamedStep(ctx, name, entry)
      })
      if (name !== STEP_COMPLETE) persistRecord(record, null, now)
      if (!result.ok) return failedResult(ctx, result, { lock })
    }

    persistRecord(record, null, now)
    return {
      ok: true,
      id: record.id,
      path: record.path,
      state: record.state,
      code: null,
      message: null,
      applied: true,
      idempotent: false,
      writes: ctx.writes,
      steps: record.steps,
      effects: record.effects,
      conflicts: [],
    }
  } finally {
    releaseWriteLock(record.root, record.projectId, record.branch, { submissionId: record.id })
  }
}

/**
 * 幂等命中时统一构造返回值。
 * @param {object} record - 盘上已完成记录。
 * @returns {object} 提交结果。
 */
function idempotentResult(record) {
  return {
    ok: true,
    id: record.id,
    path: record.path ?? null,
    state: STATE_COMPLETED,
    code: null,
    message: null,
    applied: false,
    idempotent: true,
    writes: 0,
    steps: record.steps ?? [],
    effects: record.effects ?? [],
    conflicts: record.conflicts ?? [],
  }
}

/**
 * 步骤失败后判定提交状态并落盘，返回结构化失败结果。
 *
 * 状态判定规则（8.5 第四条 + COM-02）：
 *
 * - 正文步骤已完成、记忆步骤未完成 → `prose_saved_memory_pending`（正文不回滚）；
 * - 其它情况 → `failed_recoverable`；复核/授权类失败（还没写任何作品文件）→ `rejected`。
 *
 * @param {{record: object, now: () => string, writes: number}} ctx - 提交上下文。
 * @param {{ok: boolean, entry: object, error: Error|null}} outcome - 失败步骤结果。
 * @param {{lock: object}} _meta - 保留参数（锁由调用方 finally 释放）。
 * @returns {object} 提交结果。
 */
function failedResult(ctx, outcome, _meta) {
  const { record, now } = ctx
  const code = outcome.error?.code ?? 'STEP_FAILED'
  const rejected = admissionFailure(ctx,code)
  record.state = rejected
    ? STATE_REJECTED
    : stepDone(record, STEP_PROSE) && !stepDone(record, STEP_MEMORY)
      ? STATE_PROSE_SAVED_MEMORY_PENDING
      : STATE_FAILED_RECOVERABLE
  record.failure = {
    step: outcome.entry.name,
    code,
    message: outcome.error?.message ?? String(outcome.error),
    at: now(),
  }
  persistRecord(record, null, now)
  return {
    ok: false,
    id: record.id,
    path: record.path,
    state: record.state,
    code,
    message: record.failure.message,
    applied: false,
    idempotent: false,
    writes: ctx.writes,
    steps: record.steps,
    effects: record.effects,
    conflicts: [],
  }
}

function admissionFailure(ctx,code) {
  return code===AUTHORIZATION_MISMATCH||code===BASELINE_DRIFT||ctx.writes===0&&!ctx.recoveringWrittenProse&&
    ['STALE_SOURCE','STALE_TARGET','PROSE_LOCKED','VOLUME_LOCKED','PHASE_LOCKED','SCALE_NOT_LOCKED','CANDIDATE_CHANGED','SUBMISSION_WORKFLOW_REQUIRED','SUBMISSION_TARGET_MISMATCH','SUBMISSION_TARGET_CONFLICT'].includes(code)
}

/**
 * 执行单个正向步骤（不含"准备提交记录"）。
 *
 * @param {{record: object, now: () => string, writeFile: Function, readFile: Function, writes: number}} ctx
 *   - 提交上下文。
 * @param {string} name - 步骤名。
 * @param {object} entry - 该步骤的日志条目。
 * @returns {Promise<void>} 无返回值；失败时抛出带稳定码的错误。
 * @throws {Error} `code: 'AUTHORIZATION_MISMATCH'` 授权失效；
 *   `code: 'BASELINE_DRIFT'` 基线漂移；`code: 'PROSE_WRITE_FAILED'` /
 *   `'MEMORY_WRITE_FAILED'` / `'CHECKPOINT_WRITE_FAILED'` 写入失败。
 */
async function runNamedStep(ctx, name, entry) {
  const { record } = ctx
  if (name === STEP_VERIFY) {
    await verifyCandidateAndBaseline(ctx)
    return
  }
  if (name === STEP_PROSE || name === STEP_MEMORY || name === STEP_CHECKPOINT) {
    if(name===STEP_PROSE&&!ctx.recoveringWrittenProse){
      if(ctx.beforeProse){const pending=ctx.beforeProse(record);if(pending?.then)await pending}
      else if(record.workflowGuard)validateSubmissionGuard(record)
    }
    await writeGroup(ctx, entry, groupOfStep(name))
    return
  }
  if (name === STEP_COMPLETE) {
    record.state = STATE_COMPLETED
    record.applied = true
    record.completedAt = ctx.now()
    record.failure = null
    persistRecord(record, entry, ctx.now)
    return
  }
  throw failure(INVALID_SUBMISSION_INPUT, `未知步骤：${name}`)
}

/**
 * 步骤名 → 写入分组。
 * @param {string} name - 步骤名。
 * @returns {string} 组名。
 */
function groupOfStep(name) {
  if (name === STEP_PROSE) return 'prose'
  if (name === STEP_MEMORY) return 'memory'
  return 'checkpoint'
}

/**
 * 作者授权与记录里候选结果的差异（8.5 第一条）。
 *
 * 单独抽出来是因为它有两个调用点，而两处**必须**用同一套判定：
 * {@link verifyCandidateAndBaseline} 在提交时用它拒绝，{@link confirmStep} 用它
 * 决定"复核候选和基线"这一步能不能被恢复流程当作已完成而跳过。
 *
 * @param {object} record - 提交记录。
 * @returns {{missing: boolean, fields: string[]}} 没有授权记录时为 `missing`，
 *   否则 `fields` 列出不一致的项目名。
 */
function authorizationMismatches(record) {
  const authorizations = record.authorizations
  if (authorizations === null || authorizations === undefined) return { missing: true, fields: [] }
  const fields = []
  if (authorizations.proseDigest !== record.summary.proseDigest) fields.push('正文摘要')
  if (authorizations.deltaDigest !== record.summary.deltaDigest) fields.push('Delta 摘要')
  if (sortedJoin(authorizations.fileSet) !== sortedJoin(record.summary.fileSet)) fields.push('将改动的文件集合')
  return { missing: false, fields }
}

/**
 * "复核候选和基线"一步：先核作者授权，再核基线摘要。
 *
 * 授权核对三项：正文摘要、Delta 摘要、将改动的文件集合。任何一项与当前候选不一致，
 * 原授权就不能继续使用（8.5 第一条）。基线核对两类：
 *
 * - `expectedHashes` 里**不参与写入**的文件（例如候选正文）；
 * - 每个待写文件的当前摘要必须等于记录里的 `before`（建立记录时的快照）。
 *
 * @param {{record: object, readFile: Function}} ctx - 提交上下文。
 * @returns {Promise<void>} 无返回值。
 * @throws {Error} `code: 'AUTHORIZATION_MISMATCH'` 或 `code: 'BASELINE_DRIFT'`。
 */
async function verifyCandidateAndBaseline(ctx) {
  const { record, readFile } = ctx
  const authorization = authorizationMismatches(record)
  if (authorization.missing) {
    throw failure(AUTHORIZATION_MISMATCH, `提交 ${record.id} 没有作者授权记录，不能写入正式文件`)
  }
  if (authorization.fields.length > 0) {
    throw failure(AUTHORIZATION_MISMATCH, `作者授权绑定的结果已变化：${authorization.fields.join('、')}`)
  }

  const drifted = []
  for (const [path, expected] of Object.entries(record.expectedHashes ?? {})) {
    if (record.summary.fileSet.includes(path)) continue
    const absolute = resolveWritePath(record.root, path).absolute
    const actual = await digestOfFile(readFile, absolute)
    if (actual !== (expected ?? null)) drifted.push(path)
  }
  for (const entry of record.files) {
    const actual = await digestOfFile(readFile, entryAbsolute(record, entry))
    if (actual !== entry.before) drifted.push(entry.path)
  }
  if (drifted.length > 0) {
    throw failure(BASELINE_DRIFT, `候选或基线已变化，提交前必须重新审核：${drifted.join('、')}`)
  }
}

/**
 * 写一组文件，逐项记录副作用。
 * @param {{record: object, now: () => string, writeFile: Function, writes: number}} ctx - 提交上下文。
 * @param {object} entry - 该步骤的日志条目。
 * @param {string} group - 组名（`prose` / `memory` / `checkpoint`）。
 * @returns {Promise<string[]>} 已写出的相对路径数组。
 * @throws {Error} 写入失败时抛出对应组的稳定码。
 */
async function writeGroup(ctx, entry, group) {
  const { record, now, writeFile } = ctx
  const targets = record.files.filter((file) => file.group === group)
  const written = []
  for (const file of targets) {
    const absolute = entryAbsolute(record, file)
    if (typeof file.content !== 'string') {
      throw failure(INVALID_SUBMISSION_INPUT, `提交记录里缺少 ${file.path} 的内容，无法写入`)
    }
    try {
      await writeFile(absolute, file.content, {
        path: file.path,
        kind: file.kind,
        step: entry.name,
        submissionId: record.id,
      })
    } catch (error) {
      throw failure(
        WRITE_FAILURE_CODE[group],
        `${entry.name} 写入失败：${file.path}（${error?.message ?? error}）`,
      )
    }
    ctx.writes += 1
    written.push(file.path)
    pushEffect(record, entry, {
      type: 'write',
      path: file.path,
      kind: file.kind,
      digest: file.after,
      ok: true,
    }, now)
  }
  return written
}

// --------------------------------------------------------------------------
// 恢复
// --------------------------------------------------------------------------

/**
 * 从 `prose_saved_memory_pending` / `failed_recoverable`（或进程中断留下的 `running`）
 * 继续提交。
 *
 * **以文件摘要确认某步是否已完成**（8.5 第四条）：每个待写文件的当前摘要
 *
 * - 等于 `after` → 这一步已经完成，**不重复写入**，日志里记一条 `done` + `skipped`；
 * - 等于 `before` → 还没写，照常写；
 * - 两者都不是 → 作者手工改过（或外部程序改过），返回
 *   `SUBMISSION_FILE_CONFLICT` 并列出 `conflicts`，不覆盖。
 *
 * **要写入的内容只从不可变的盘上记录重建**（B15）：调用方传进来的这份记录只用来
 * 定位（`root` / `id`）和给恢复选项，`files[].content` 一概不采信。调用方传了
 * 与盘上记录不一致的内容时，在**取写锁之前**就以 `SUBMISSION_CONTENT_SUBSTITUTION`
 * 拒绝，一个字节都不写。
 *
 * @param {object} submission - 提交记录；只有 `root` / `id` 参与定位（**不要求 `files`**），
 *   内容一律以盘上记录为准。
 * @param {{writeFile?: (target: string, content: string, context?: object) => unknown,
 *   readFile?: (target: string) => unknown,
 *   now?: (() => string)|Date|string|number}} [options] - 写盘端口、读端口、时间源。
 * @returns {Promise<object>} 结果；含 `ok`、`state`、`code`、`writes`、`resumed`、
 *   `skipped`、`conflicts`、`steps`、`effects`。`code` 可能是
 *   `SUBMISSION_NOT_FOUND` / `SUBMISSION_NOT_RESUMABLE` /
 *   `SUBMISSION_CONTENT_SUBSTITUTION` / `BRANCH_LOCKED` / `SUBMISSION_FILE_CONFLICT`。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 入参缺 `root` / `id`。
 */
export async function resumeSubmission(submission, options = {}) {
  const source = requireResumeLocator(submission)
  const now = resolveClock(options.now)
  const writeFile = resolveWriteFile(options.writeFile)
  const readFile = resolveReadFile(options.readFile)
  const persisted = inspectSubmission(source.root, source.id)
  if (persisted === undefined) {
    return {
      ok: false,
      id: source.id,
      path: submissionPath(resolve(source.root), source.id),
      state: source.state ?? STATE_PREPARED,
      code: SUBMISSION_NOT_FOUND,
      message: `盘上没有提交记录 ${source.id}，无法恢复`,
      writes: 0,
      resumed: false,
      skipped: [],
      conflicts: [],
      steps: [],
      effects: [],
    }
  }
  if (!RESUMABLE_STATES.includes(persisted.state)) {
    return {
      ok: false,
      id: persisted.id,
      path: persisted.path ?? null,
      state: persisted.state,
      code: SUBMISSION_NOT_RESUMABLE,
      message: `提交 ${persisted.id} 的状态 ${persisted.state} 不可恢复`,
      writes: 0,
      resumed: false,
      skipped: [],
      conflicts: [],
      steps: persisted.steps ?? [],
      effects: persisted.effects ?? [],
    }
  }

  // 内容只能来自盘上记录：调用方带来的内容一旦与记录不一致，就在取写锁之前拒绝（B15）。
  const substituted = detectContentSubstitution(persisted, source)
  if (substituted.length > 0) {
    return {
      ok: false,
      id: persisted.id,
      path: persisted.path ?? submissionPath(resolve(source.root), persisted.id),
      state: persisted.state,
      code: SUBMISSION_CONTENT_SUBSTITUTION,
      message: `恢复的内容只能来自盘上记录，调用方传入了不一致的内容：${substituted.join('、')}`,
      writes: 0,
      resumed: false,
      skipped: [],
      conflicts: [],
      steps: persisted.steps ?? [],
      effects: persisted.effects ?? [],
    }
  }

  // 全量从盘上记录重建，调用方只提供恢复选项，不提供内容。
  const record = clone(persisted)
  record.root = resolve(record.root)
  record.path = submissionPath(record.root, record.id)
  const ctx = { record, now, writeFile, readFile, writes: 0, skipped: [],beforeProse:options.beforeProse,
    recoveringWrittenProse:submissionProseAlreadyWritten(record) }
  const lock = acquireWriteLock(record.root, record.projectId, record.branch, {
    submissionId: record.id,
    now,
  })
  if (!lock.acquired) {
    return {
      ok: false,
      id: record.id,
      path: record.path,
      state: record.state,
      code: BRANCH_LOCKED,
      message: `项目/分支写锁被 ${lock.holder?.submissionId ?? '未知提交'} 持有`,
      writes: 0,
      resumed: false,
      skipped: [],
      conflicts: [],
      steps: record.steps ?? [],
      effects: record.effects ?? [],
    }
  }

  try {
    record.state = STATE_RUNNING
    record.resumedAt = now()

    for (const name of [STEP_VERIFY, STEP_PROSE, STEP_MEMORY, STEP_CHECKPOINT, STEP_COMPLETE]) {
      const confirmation = await confirmStep(ctx, name)
      if (confirmation.conflicts.length > 0) {
        record.state = STATE_CONFLICT
        record.conflicts = confirmation.conflicts
        persistRecord(record, null, now)
        return {
          ok: false,
          id: record.id,
          path: record.path,
          state: STATE_CONFLICT,
          code: SUBMISSION_FILE_CONFLICT,
          message: `恢复时发现文件已被事务之外修改：${confirmation.conflicts.map((item) => item.path).join('、')}`,
          writes: ctx.writes,
          resumed: true,
          skipped: ctx.skipped,
          conflicts: confirmation.conflicts,
          steps: record.steps,
          effects: record.effects,
        }
      }
      if (confirmation.done) {
        const at = now()
        record.steps.push({
          name,
          state: STEP_DONE,
          at,
          startedAt: at,
          transitions: [{ state: STEP_DONE, at }],
          effects: [],
          skipped: true,
          reason: confirmation.reason,
        })
        ctx.skipped.push(name)
        continue
      }
      const outcome = await runStep(record, name, now, async (entry) => {
        await runNamedStep(ctx, name, entry)
      })
      persistRecord(record, null, now)
      if (!outcome.ok) {
        const code = outcome.error?.code ?? 'STEP_FAILED'
        record.state = admissionFailure(ctx,code)
          ? STATE_REJECTED
          : stepDone(record, STEP_PROSE) && !stepDone(record, STEP_MEMORY)
            ? STATE_PROSE_SAVED_MEMORY_PENDING
            : STATE_FAILED_RECOVERABLE
        record.failure = {
          step: outcome.entry.name,
          code,
          message: outcome.error?.message ?? String(outcome.error),
          at: now(),
        }
        persistRecord(record, null, now)
        return {
          ok: false,
          id: record.id,
          path: record.path,
          state: record.state,
          code,
          message: record.failure.message,
          writes: ctx.writes,
          resumed: true,
          skipped: ctx.skipped,
          conflicts: [],
          steps: record.steps,
          effects: record.effects,
        }
      }
    }

    record.state = STATE_COMPLETED
    record.applied = true
    record.completedAt = record.completedAt ?? now()
    record.failure = null
    persistRecord(record, null, now)
    return {
      ok: true,
      id: record.id,
      path: record.path,
      state: STATE_COMPLETED,
      code: null,
      message: null,
      applied: true,
      writes: ctx.writes,
      resumed: true,
      skipped: ctx.skipped,
      conflicts: [],
      steps: record.steps,
      effects: record.effects,
    }
  } finally {
    releaseWriteLock(record.root, record.projectId, record.branch, { submissionId: record.id })
  }
}

/**
 * 找出调用方试图替换掉盘上内容的文件路径（B15）。
 *
 * 只比较**内容**：调用方按 `path` 匹配到盘上记录里的同一条目，`content` 必须逐字
 * 相同。判断规则：
 *
 * - 传了 `path` 但盘上记录里没有这条路径 → 算替换（凭空加文件也是换内容）；
 * - `path` 对应得上但 `content` 与记录不一致（含缺 `content`、非字符串）→ 算替换；
 * - 传了非对象条目、或条目缺 `path` → 算替换（无法证明它和记录一致）；
 * - 完全不传 `files`（或传空数组）→ 不算替换，正常恢复。
 *
 * @param {object} persisted - 盘上记录。
 * @param {object} source - 调用方传入的提交记录。
 * @returns {string[]} 被替换的相对路径（缺 `path` 时用占位描述），没有替换时是空数组。
 */
function detectContentSubstitution(persisted, source) {
  const incoming = source?.files
  if (!Array.isArray(incoming) || incoming.length === 0) return []
  const byPath = new Map((persisted.files ?? []).map((file) => [file.path, file]))
  const substituted = []
  for (const file of incoming) {
    if (file === null || typeof file !== 'object') {
      substituted.push('<非法条目>')
      continue
    }
    if (typeof file.path !== 'string' || file.path.length === 0) {
      substituted.push('<缺 path 的条目>')
      continue
    }
    const known = byPath.get(file.path)
    if (known === undefined || known.content !== file.content) {
      substituted.push(file.path)
    }
  }
  return substituted
}

/**
 * 用文件摘要确认一个步骤是否已经完成。
 *
 * `verify-candidate` 这一组比其它组多一层：它的内容不只是"文件没被改过"，还有
 * **作者授权复核**。摘要对得上只说明盘上的候选没变，说明不了作者授权的那份结果
 * 就是这份；所以授权对不上时这里必须回 `done: false`，让这一步**真的跑一遍**，
 * 由 {@link verifyCandidateAndBaseline} 抛出 `AUTHORIZATION_MISMATCH` —— 否则
 * "进程在提交中途消失"留下的 `running` 记录一旦恢复，就会绕过授权检查把正文写进
 * 正式目录（提交路径会拒绝的同一份内容）。
 *
 * @param {{record: object, readFile: Function}} ctx - 提交上下文。
 * @param {string} name - 步骤名。
 * @returns {Promise<{done: boolean, reason: string, conflicts: object[]}>} 确认结果。
 */
async function confirmStep(ctx, name) {
  const { record, readFile } = ctx
  if (name === STEP_COMPLETE) {
    const done = record.applied === true && record.state === STATE_COMPLETED
    return { done, reason: done ? 'record_applied' : 'not_applied', conflicts: [] }
  }
  if (name === STEP_VERIFY) {
    const conflicts = []
    for (const [path, expected] of Object.entries(record.expectedHashes ?? {})) {
      if (record.summary.fileSet.includes(path)) continue
      const absolute = resolveWritePath(record.root, path).absolute
      const actual = await digestOfFile(readFile, absolute)
      if (actual !== (expected ?? null)) {
        conflicts.push({ path, expected: expected ?? null, actual, reason: 'baseline_drift' })
      }
    }
    for (const file of record.files) {
      const actual = await digestOfFile(readFile, entryAbsolute(record, file))
      if (actual !== file.after && actual !== file.before) {
        conflicts.push({ path: file.path, expected: file.before, actual, reason: 'externally_modified' })
      }
    }
    if (conflicts.length > 0) return { done: false, reason: 'conflict', conflicts }
    const authorization = authorizationMismatches(record)
    if (authorization.missing || authorization.fields.length > 0) {
      return { done: false, reason: 'authorization_mismatch', conflicts: [] }
    }
    return { done: true, reason: 'revalidated', conflicts: [] }
  }
  const group = groupOfStep(name)
  const pending = []
  const conflicts = []
  for (const file of record.files.filter((item) => item.group === group)) {
    const actual = await digestOfFile(readFile, entryAbsolute(record, file))
    if (actual === file.after) continue
    if (actual === file.before) {
      pending.push(file.path)
      continue
    }
    conflicts.push({ path: file.path, expected: file.after, actual, reason: 'externally_modified' })
  }
  return {
    done: pending.length === 0 && conflicts.length === 0,
    reason: pending.length === 0 ? 'digest_confirmed' : `pending:${pending.length}`,
    conflicts,
  }
}

// --------------------------------------------------------------------------
// 回退
// --------------------------------------------------------------------------

/**
 * 回退用的持锁者标识。
 *
 * {@link acquireWriteLock} 对同一个 `submissionId` 是**可重入**的（提交过程内部
 * 多次取锁不该互斥）。回退因此不能用记录自己的 id 取锁：那样"提交还在写、回退
 * 同时进来"会直接拿到锁，回退会把刚写出的正文改回事务前的内容，而提交最后仍然
 * 报 `applied: true` —— 正文没了，记录说写好了。换一个持锁者标识，同一份提交的
 * 提交与回退就真正互斥了。
 *
 * @param {string} id - 提交 ID。
 * @returns {string} 回退的持锁者标识。
 */
function rollbackHolderId(id) {
  return `${id}#rollback`
}

/**
 * 回退一次提交。
 *
 * **只回退确认属于本次事务、且当前摘要与提交记录一致的文件**（8.5 第五条）：
 *
 * - 当前摘要等于 `after` → 是我们写的，回退：原本存在则写回 `beforeContent`，
 *   原本不存在（`before === null`）则删除；
 * - 当前摘要等于 `before` → 已经是事务前的样子，不动；
 * - 其它情况 → 作者手工改过，**保留其修改**并放进 `conflicts`，不回退它。
 *
 * 三条与提交/恢复同源的硬约束：
 *
 * - **取项目/分支写锁**（8.5 第二条）。回退也在写正式文件，和提交是同一个临界区；
 *   锁被持有（含同一份提交正在提交）时返回 `BRANCH_LOCKED`，一个字节都不写。
 * - **要写回的内容只来自盘上记录**。盘上没有这条记录时返回 `SUBMISSION_NOT_FOUND`，
 *   不采信调用方带来的 `beforeContent` —— 否则一份内存里的记录就能把任意内容写进
 *   正式目录、删掉任意文件（与 {@link resumeSubmission} 的 B15 是同一条规则）。
 * - **一个文件回退失败不中断整轮**。失败进 `failures` 并继续回退其余文件，最后
 *   **一定落盘**：不留"文件回退了一半、记录还写着提交完成"的半回退。
 *
 * 只要有冲突，整体 `ok: false`、`code: 'SUBMISSION_FILE_CONFLICT'`、状态 `conflict`；
 * 有回退失败时 `ok: false`、状态 `failed_recoverable`、`code` 是失败文件的写入码；
 * 全部干净回退时状态 `rolled_back` 且 `applied` 复位，允许重新提交。
 *
 * @param {object} submission - 提交记录；只有 `root` / `id` 参与定位（**不要求
 *   `files`**），要写回的内容一律以盘上记录为准。
 * @param {{readFile?: (target: string) => unknown,
 *   writeFile?: (target: string, content: string, context?: object) => unknown,
 *   removeFile?: (target: string) => unknown,
 *   now?: (() => string)|Date|string|number}} [options] - 读端口、写盘端口、删除端口、时间源。
 * @returns {Promise<object>} 回退结果；含 `ok`、`state`、`code`、`reverted`、
 *   `preserved`、`failures`、`conflicts`、`steps`。
 * @throws {Error} `code: 'INVALID_SUBMISSION_INPUT'` 入参缺 `root` / `id`。
 */
export async function rollbackSubmission(submission, options = {}) {
  const source = requireResumeLocator(submission)
  const now = resolveClock(options.now)
  const readFile = resolveReadFile(options.readFile)
  const writeFile = resolveWriteFile(options.writeFile)
  const removeFile = resolveRemoveFile(options.removeFile)
  const persisted = inspectSubmission(source.root, source.id)
  if (persisted === undefined) {
    return {
      ok: false,
      id: source.id,
      path: submissionPath(resolve(source.root), source.id),
      state: typeof source.state === 'string' ? source.state : STATE_PREPARED,
      code: SUBMISSION_NOT_FOUND,
      message: `盘上没有提交记录 ${source.id}，不能回退`,
      reverted: [],
      preserved: [],
      failures: [],
      conflicts: [],
      steps: [],
    }
  }
  const record = clone(persisted)
  record.root = resolve(record.root)
  record.path = submissionPath(record.root, record.id)
  record.steps = record.steps ?? []
  record.effects = record.effects ?? []

  const lock = acquireWriteLock(record.root, record.projectId, record.branch, {
    submissionId: rollbackHolderId(record.id),
    now,
  })
  if (!lock.acquired) {
    return {
      ok: false,
      id: record.id,
      path: record.path,
      state: record.state,
      code: BRANCH_LOCKED,
      message: `项目/分支写锁被 ${lock.holder?.submissionId ?? '未知提交'} 持有，回退不能与提交并发进行`,
      reverted: [],
      preserved: [],
      failures: [],
      conflicts: [],
      steps: record.steps,
    }
  }

  try {
    const touched = new Set(
      record.effects
        .filter((effect) => effect.type === 'write' && effect.ok !== false)
        .map((effect) => effect.path),
    )
    const reverted = []
    const preserved = []
    const conflicts = []
    const failures = []
    const effects = []

    for (const file of record.files ?? []) {
      try {
        const absolute = entryAbsolute(record, file)
        const actual = await digestOfFile(readFile, absolute)
        if (!touched.has(file.path)) {
          preserved.push({ path: file.path, reason: 'not_written_by_transaction' })
          continue
        }
        if (actual === file.before) {
          preserved.push({ path: file.path, reason: 'already_original' })
          continue
        }
        if (actual !== file.after) {
          conflicts.push({ path: file.path, expected: file.after, actual, reason: 'externally_modified' })
          continue
        }
        if (file.before === null) {
          await removeFile(absolute)
          reverted.push({ path: file.path, action: 'removed' })
          effects.push({ type: 'remove', path: file.path, at: now(), ok: true })
        } else {
          await writeFile(absolute, file.beforeContent, {
            path: file.path,
            step: STEP_ROLLBACK,
            submissionId: record.id,
          })
          reverted.push({ path: file.path, action: 'restored' })
          effects.push({ type: 'write', path: file.path, digest: file.before, at: now(), ok: true })
        }
      } catch (error) {
        // 一个文件回退失败（写端口报错、路径被拒、读端口报错）不能让整轮中断：
        // 继续回退其余文件，并且照常落盘，别让记录停在"提交完成"上。
        const code = typeof error?.code === 'string' ? error.code : WRITE_FAILURE_CODE[groupOfKind(file?.kind)]
        failures.push({
          path: String(file?.path ?? '<缺 path>'),
          code,
          message: String(error?.message ?? error),
        })
        effects.push({
          type: file?.before === null ? 'remove' : 'write',
          path: file?.path ?? null,
          at: now(),
          ok: false,
          code,
        })
      }
    }

    const at = now()
    const clean = conflicts.length === 0 && failures.length === 0
    record.state = conflicts.length > 0
      ? STATE_CONFLICT
      : failures.length > 0 ? STATE_FAILED_RECOVERABLE : STATE_ROLLED_BACK
    // 只有整轮都干净时才敢说"这次提交已经不生效"：有文件没回退掉的时候，事务写出的
    // 内容可能还在盘上，把 `applied` 复位等于谎报。
    if (clean) record.applied = false
    record.rolledBackAt = at
    record.conflicts = conflicts
    record.steps = [...record.steps, {
      name: STEP_ROLLBACK,
      state: clean ? STEP_DONE : STEP_FAILED,
      at,
      startedAt: at,
      transitions: [
        { state: STEP_RUNNING, at },
        { state: clean ? STEP_DONE : STEP_FAILED, at },
      ],
      effects,
      reverted,
      preserved,
      failures,
    }]
    persistRecord(record, null, now)

    return {
      ok: clean,
      id: record.id,
      path: record.path,
      state: record.state,
      code: conflicts.length > 0
        ? SUBMISSION_FILE_CONFLICT
        : failures.length > 0 ? failures[0].code : null,
      message: conflicts.length > 0
        ? `回退时保留作者手改的文件：${conflicts.map((item) => item.path).join('、')}`
        : failures.length > 0
          ? `回退有文件没回退成功：${failures.map((item) => `${item.path}（${item.code}）`).join('、')}`
          : null,
      reverted,
      preserved,
      failures,
      conflicts,
      steps: record.steps,
    }
  } finally {
    releaseWriteLock(record.root, record.projectId, record.branch, { submissionId: rollbackHolderId(record.id) })
  }
}

// --------------------------------------------------------------------------
// 便捷断言（测试与上层共用）
// --------------------------------------------------------------------------

/**
 * 该步骤在当前记录里是否已完成。
 * @param {object} record - 提交记录。
 * @param {string} name - 步骤名。
 * @returns {boolean} 是否已完成。
 */
export function stepCompleted(record, name) {
  return stepDone(record, name)
}

/**
 * 列出记录里已经记录的副作用（可按路径过滤）。
 * @param {object} record - 提交记录。
 * @param {string} [path] - 只保留该路径的副作用。
 * @returns {object[]} 副作用数组。
 */
export function effectsOf(record, path) {
  const effects = record?.effects ?? []
  return path === undefined ? [...effects] : effects.filter((effect) => effect.path === path)
}
