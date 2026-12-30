#!/usr/bin/env node
/**
 * ChapterDelta → memory 写回与回滚门（M3 第二阶段）。
 *
 * 执行语义（memory 为 markdown，脚本不做自由文本智能合并，只执行可验证的最小更新）：
 * - `target` 映射到 memory 下的标准分区文件（白名单见 `delta.PARTITION_FILES`，外加 manifest）。
 * - 授权门：只有 `delta.authorization.approved == true` 时才允许写入；否则抛错（= 未提交即丢弃）。
 * - 写回动作分三类：
 *   1. 行标签 `set`（`state/current`、`state/progression`、manifest 的 `标签：值` 行）：
 *      `kind=set`，`field=标签名`，`old=当前值`（可选，给则校验一致），`new=新值`。
 *   2. 小节 `append` / `clear`（threads/open、timeline/events、relations、world、assets、
 *      arcs、knowledge 等的 `## ID 标题` 小节）：
 *      `kind=append` 时 `new` 必须以 `## ` 或 `- ` 开头，`field=ID`，重复 ID 拒绝；
 *      `kind=clear` 时 `field=ID`，删除该小节。
 *   3. knowledge 单行事实（`- K-xxx ...`）：`kind=append` 且 `new` 以 `- ` 开头。
 * - commit 自动维护 manifest 的"当前正文终点 / 最近一次维护 / 记忆健康状态"与
 *   state/current 的"截至章节"，无需在 delta 中显式列出（对应 memory-maintenance 第 5 步）。
 * - 全部文件先在本模块内计算新内容、做 dry-run 或写临时文件再原子替换；
 *   未授权或任何校验失败时不写任何文件。写回成功后如项目可定位 validator 则运行结构校验。
 *
 * 回滚语义：delta 未被授权=提案丢弃，不产生任何 memory 变更；已提交后如需撤销，
 * 按写回报告中的"旧值/旧小节"逐条还原即可（脚本不自动回滚已完成章，避免静默覆盖正文事实）。
 *
 * 移植说明：
 * - `from . import delta as delta_module` 属于 **F 批次**（`runtime/delta.js`），落盘时序不由
 *   本模块决定，因此经 `createRequire` **惰性同步加载**并导出 {@link dependencies} 注入点；
 *   缺失或加载失败时抛 {@link CommitDependencyError}（大声失败，绝不静默跳过白名单校验）。
 * - `tempfile.NamedTemporaryFile(...)` 的随机名不影响任何落盘字节或报告字段，改用
 *   由 pid + 计数构成的确定性临时名（不引入新的随机源）。
 * - `os.replace` 拆成模块级的 {@link _replaceFile} 并可用 `apply` 的 `replaceFile` 选项注入，
 *   以便测试复刻 Python 侧 `patch("runtime.commit.os.replace", …)` 的原子性用例。
 * - `datetime.date.today()` 用 `apply` / `commit` 的 `today` 选项注入（默认取本机本地日期），
 *   保证测试可复现。
 * - `authorized` 在源实现里是**必填的关键字参数**（不传即 `TypeError`）；本移植把它当作
 *   缺省 `false`，于是"忘记授权"落到同一条拒绝分支（`CommitError`）——方向仍是默认拒绝。
 * - `_Writable.read()` 的 `utf-8-sig` 用"读 UTF-8 后剥掉首个 U+FEFF"复刻。
 * - `ENTRY_RE` / `- K-xxx` 去重正则里的 Python `\b` 按 Python 的 `\w` 语义复刻
 *   （见 {@link PY_BOUNDARY}）：JS 的 `\b` 只认 ASCII 词字符，`## THREAD-林夜身份之谜`
 *   这类中文 ID 会因此判错。
 *
 * @module runtime/commit
 */

import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  unlinkSync, writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { errorMessage, jsonDumps } from '../lib/dsh.js'
import { atomicWriteBytes, replaceAtomically } from '../lib/fsx.js'
import { ActivationStateError, advanceState, loadState, statePath, updateState } from './activation-state.js'
import { configureUtf8Stdio } from './cli-io.js'
import { ContextContractError } from './contracts.js'

/**
 * 源实现的 `__all__` 等价清单（源文件未声明 `__all__`，此处列出公开导出）。
 * @type {string[]}
 */
export const __all__ = ['CommitError', 'MemoryCommitter', 'commit']

/**
 * 行标签型分区：模板为 `标签：值`，逐行更新。
 * @type {Readonly<Record<string, string>>}
 */
export const LABEL_FILE_ALIASES = Object.freeze({
  manifest: 'manifest.md',
  'state/current': 'state/current.md',
  'state/progression': 'state/progression.md',
})

/** 行标签正则（`标签：值`，允许前缀 `#`/`-`/`*`）。 */
const LABEL_RE = /^(?<prefix>\s*(?:#+\s*)?[-*]?\s*)(?<label>[^#\n]+?)\s*[:：]\s*(?<value>.*)$/

/** Python `\w` 的近似字符集（用于复刻 `\b`）。 */
const PY_WORD = 'A-Za-z0-9_\\u4e00-\\u9fff'

/**
 * Python `\b` 的等价断言。
 *
 * 源实现里 `\b` 只出现在 `[A-Z]+-\d{3,}` / `[A-Z]+-[A-Z0-9\u4e00-\u9fff-]+` 之后，
 * 因此只需要处理两类前一个字符：`-`（非词字符，要求后一个字符**是**词字符）与
 * 词字符（要求后一个字符**不是**词字符）。JS 的 `\b` 只认 ASCII 词字符，直接用会让
 * `## THREAD-林夜身份之谜` 这类中文 ID 判错。
 * @type {string}
 */
const PY_BOUNDARY = `(?:(?<=-)(?=[${PY_WORD}])|(?<=[${PY_WORD}])(?![${PY_WORD}]))`

/** 小节标题正则（`## ID 标题`）。 */
const ENTRY_RE = new RegExp(
  `^(?<prefix>\\s*#{1,6}\\s+)(?<id>[A-Z]+-\\d{3,}|[A-Z]+-[A-Z0-9\\u4e00-\\u9fff-]+)${PY_BOUNDARY}(?<rest>.*)$`,
)

/** 小节起始行正则。 */
const ENTRY_START_RE = /^\s*#{1,6}\s+/

/** 单行事实前缀正则（`- K-001 …`）。 */
const FACT_RE = new RegExp(`^- ([A-Z]+-\\d{3,})${PY_BOUNDARY}`)

/**
 * 写回被拒绝（未授权 / 未知目标 / 冲突 / 内容不合法）。
 *
 * 源实现 `CommitError(ValueError)`；JS 无多重继承，只继承 {@link Error}。
 * `message` 就是中文原因本身（**没有** `<CODE>: ` 前缀，与 `raise CommitError("…")` 一致）。
 *
 * @extends Error
 */
export class CommitError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'CommitError'
  }
}

/** 跨批次依赖缺失（移植期状态，Python 侧不可能出现）。 */
export const COMMIT_DEPENDENCY_MISSING = 'COMMIT_DEPENDENCY_MISSING'

/**
 * 跨批次协作者无法加载时的**大声失败**。
 *
 * 源实现里 `delta` 是模块级 import，Python 只有"导入成功"一种结果，因此本类**没有**
 * Python 对应物：它只服务于"另一批次的目标文件尚未落盘（或当前不可加载）"这一移植期状态。
 *
 * @extends Error
 */
export class CommitDependencyError extends Error {
  /**
   * @param {string} code - 稳定诊断码，本模块只发 {@link COMMIT_DEPENDENCY_MISSING}。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文（`specifier` / `cause`）。
   */
  constructor(code, reason, details = {}) {
    super(`${code}: ${reason}`)
    this.name = 'CommitDependencyError'
    this.code = code
    this.details = details
  }
}

const require = createRequire(import.meta.url)

/** `delta` 模块（F 批次）的相对 specifier。 */
export const DELTA_SPECIFIER = './delta.js'

/**
 * 跨批次协作者注入点。
 *
 * 键 `delta` 是 `runtime/delta.js` 的**模块命名空间**（需要 `PARTITION_FILES`、
 * `resolve_source`、`DeltaError`、`load_delta`、`validate_delta`）。生产运行时保持 `null`
 * （由惰性加载解析）；测试可临时替换为行为等价的替身，替换后请复原。
 *
 * @type {{delta: Record<string, unknown>|null}}
 */
export const dependencies = {
  delta: null,
}

/** 已加载的跨批次模块（按 specifier 记忆化）。 @type {Map<string, Record<string, unknown>>} */
const lazyModules = new Map()

/**
 * 取 `delta` 模块命名空间（先看注入点，再惰性加载同目录模块）。
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {CommitDependencyError} 模块缺失或加载失败（`COMMIT_DEPENDENCY_MISSING`）。
 */
function deltaModule() {
  const injected = dependencies.delta
  if (injected !== null && injected !== undefined) return injected
  let loaded = lazyModules.get(DELTA_SPECIFIER)
  if (loaded === undefined) {
    try {
      loaded = require(DELTA_SPECIFIER)
    } catch (error) {
      throw new CommitDependencyError(
        COMMIT_DEPENDENCY_MISSING,
        `依赖模块无法加载：${DELTA_SPECIFIER}：${errorMessage(error)}`,
        { specifier: DELTA_SPECIFIER, cause: error },
      )
    }
    lazyModules.set(DELTA_SPECIFIER, loaded)
  }
  return loaded
}

/**
 * 取 `delta.DeltaError`（惰性模块里的类；缺失时退化为 `Error`，避免构造期二次失败）。
 * @returns {Function} 异常类。
 */
function DeltaErrorClass() {
  const candidate = deltaModule().DeltaError
  return typeof candidate === 'function' ? candidate : Error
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
 * Python 真值语义（`""` / `0` / `null` / `[]` / `{}` 为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `str()` 的等价渲染（诊断文案里的取值回显）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式（`None` → `None`，`true` → `True`）。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return String(value)
}

/**
 * `int()` 的近似：`bool` 按 `0/1`，浮点截断，字符串按十进制解析。
 * @param {unknown} value - 任意值。
 * @returns {number} 整数（无法解析时为 `NaN`）。
 */
function pyInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number') return Math.trunc(value)
  return Math.trunc(Number(value))
}

/** Python 的空白字符类（`\t\n\v\f\r\x1c-\x1f\x85\xa0` 与各 Unicode 空格）。 */
const PY_SPACE_L = /^[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u
const PY_SPACE_R = /[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u

/**
 * `str.strip()` 的等价物。
 * @param {string} text - 待处理文本。
 * @returns {string} 两端去空白后的文本。
 */
function pyStrip(text) {
  return text.replace(PY_SPACE_L, '').replace(PY_SPACE_R, '')
}

/**
 * `str.lstrip()` 的等价物。
 * @param {string} text - 待处理文本。
 * @returns {string} 左侧去空白后的文本。
 */
function pyLStrip(text) {
  return text.replace(PY_SPACE_L, '')
}

/**
 * `str.rstrip()` 的等价物。
 * @param {string} text - 待处理文本。
 * @returns {string} 右侧去空白后的文本。
 */
function pyRStrip(text) {
  return text.replace(PY_SPACE_R, '')
}

/**
 * `str.splitlines()` 的等价物（Python 的 10 个行分隔符，`\r\n` 计一行）。
 * @param {string} text - 待切分文本。
 * @returns {string[]} 行数组。
 */
function pySplitLines(text) {
  if (text === '') return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * `dict.setdefault()`：键存在就返回原值，否则写入并返回 `fallback`。
 * @param {Map<string, unknown>} map - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值（**总是**由调用方先求值，与 Python 一致）。
 * @returns {unknown} 取值结果。
 */
function setDefault(map, key, fallback) {
  if (map.has(key)) return map.get(key)
  map.set(key, fallback)
  return fallback
}

/**
 * 一次写回对单个文件的所有文本编辑；先全部计算，后统一落盘。
 *
 * @remarks 源实现里 `_Writable.read()` 在每次读取时**重新读盘**并把结果记进 `original`，
 * `result` 是每次取用都重新计算的属性——本移植保持同样的"惰性重算"语义。
 */
class _Writable {
  /**
   * @param {string} path - 目标文件绝对路径。
   */
  constructor(path) {
    /** @type {string} 目标文件绝对路径。 */
    this.path = path
    /** @type {string|null} 最近一次读到的原文（含 BOM 剥离后的结果）。 */
    this.original = null
    /** @type {Array<[string, string, Record<string, unknown>]>} 编辑列表 `(kind, anchor, detail)`。 */
    this._edits = []
  }

  /**
   * 读原文；只有「文件不存在」才按空串处理。
   *
   * 早先这里 `catch { this.original = '' }` 吞掉**所有**读错误。ENOENT（文件本来
   * 不存在）按空处理是对的，但 `EACCES` / `EBUSY` / `EISDIR`（Windows 上文件被
   * 别的进程占用是常态）也走同一条路：`original` 变成空串，`get result()` 在空串上
   * 重放编辑，得到「只剩本次编辑」的文本，再经 `_replaceFile` 覆盖目标 ——
   * **整章正文被静默销毁，而报告仍显示「已同步」**。
   *
   * @returns {string} 原文（`utf-8-sig` 语义：剥掉首个 U+FEFF）。
   * @throws {Error} 文件存在但读不到时（`EACCES` / `EBUSY` / `EISDIR` …）。
   */
  read() {
    try {
      const text = readFileSync(this.path, 'utf8')
      this.original = text.startsWith('\uFEFF') ? text.slice(1) : text
    } catch (error) {
      // 只有「不存在」等价于空文件（源实现的 missing_ok 语义）。
      // 其它读错误说明原文读不到，此时把它当空串会销毁正文。
      if (error?.code !== 'ENOENT') throw error
      this.original = ''
    }
    return this.original
  }

  /**
   * 按编辑列表算出最终文本（每次取用都重读原文后重放全部编辑）。
   * @returns {string} 新文件内容。
   * @throws {CommitError} 编辑类型未知时（`未知编辑类型：<kind>`）。
   */
  get result() {
    let text = this.read()
    for (const [kind, anchor, detail] of this._edits) {
      if (kind === 'set_label') {
        text = _replaceLabel(text, anchor, detail.new, detail.old)
      } else if (kind === 'append') {
        text = pyTruthy(pyStrip(text))
          ? `${pyRStrip(text)}\n\n${pyRStrip(pyText(detail.new))}\n`
          : `${pyRStrip(pyText(detail.new))}\n`
      } else if (kind === 'clear') {
        text = _removeEntry(text, anchor)
      } else {
        throw new CommitError(`未知编辑类型：${kind}`)
      }
    }
    return text
  }
}

/**
 * `_replace_label()`：逐行替换 `标签：值` 中的值。
 * @param {string} text - 原文。
 * @param {string} label - 标签名。
 * @param {string} newValue - 新值。
 * @param {string|null} [oldValue=null] - 期望的旧值；非 `null` 时不一致即拒绝覆盖。
 * @returns {string} 新文本（行尾带 `\n`，空文本则为空串）。
 * @throws {CommitError} 旧值不一致（`标签 <label> 当前值 '<current>' 与 old '<old>' 不一致，拒绝覆盖`）
 *   或找不到标签（`在目标文件中找不到行标签：<label>`）。
 */
function _replaceLabel(text, label, newValue, oldValue = null) {
  const lines = pySplitLines(text)
  let hits = 0
  for (let index = 0; index < lines.length; index += 1) {
    const match = LABEL_RE.exec(lines[index])
    if (match === null) continue
    const candidate = pyStrip(match.groups.label)
    if (candidate !== label) continue
    const current = pyStrip(match.groups.value)
    if (oldValue !== null && oldValue !== undefined && current !== oldValue) {
      throw new CommitError(`标签 ${label} 当前值 '${current}' 与 old '${oldValue}' 不一致，拒绝覆盖`)
    }
    hits += 1
    lines[index] = `${match.groups.prefix}${label}：${newValue}`
  }
  if (hits === 0) {
    throw new CommitError(`在目标文件中找不到行标签：${label}`)
  }
  return `${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`
}

/**
 * `_entry_block()`：返回 anchor 小节（`## ID ...`）的行区间 `[start, end)`。
 * @param {string} text - 原文。
 * @param {string} anchor - 小节 ID。
 * @returns {[number, number]} 行区间；找不到返回 `[-1, -1]`。
 */
function _entryBlock(text, anchor) {
  const lines = pySplitLines(text)
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    const match = ENTRY_RE.exec(lines[index])
    if (match !== null && match.groups.id === anchor) {
      start = index
      break
    }
  }
  if (start === -1) return [-1, -1]
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (ENTRY_START_RE.test(lines[index])) {
      end = index
      break
    }
  }
  return [start, end]
}

/**
 * `_remove_entry()`：删除 anchor 小节，并清理上下文空行。
 * @param {string} text - 原文。
 * @param {string} anchor - 小节 ID。
 * @returns {string} 新文本。
 * @throws {CommitError} 小节不存在（`找不到小节：<anchor>`）。
 */
function _removeEntry(text, anchor) {
  let [start, end] = _entryBlock(text, anchor)
  if (start === -1) {
    throw new CommitError(`找不到小节：${anchor}`)
  }
  const lines = pySplitLines(text)
  while (start > 0 && !pyStrip(lines[start - 1])) start -= 1
  const result = lines.slice(0, start).concat(lines.slice(end))
  while (result.length > 0 && !pyStrip(result[0])) result.shift()
  while (result.length > 0 && !pyStrip(result[result.length - 1])) result.pop()
  return `${result.join('\n')}${result.length > 0 ? '\n' : ''}`
}

/**
 * 模块级的 `os.replace` 等价物。
 *
 * **不先 `unlink` 目标。** Node 的 `renameSync` 在 Windows 上走
 * `MoveFileEx(..., MOVEFILE_REPLACE_EXISTING)`、在 POSIX 上走 `rename(2)`，
 * 两者都原子替换已存在的目标。先删后改名会把一次原子系统调用拆成两步：
 * 中途失败（扫描器/同步盘占用、进程被 kill、断电）时旧内容已删、临时文件又被
 * 清理，**新旧两份同时丢失**。`lib/paths.js` 的 `atomicReplaceWithRecheck` 早已
 * 修好这一条，共享基础层 `lib/fsx.js` 与本文件此前被漏掉。
 * `tools/check-atomic-replace.mjs` 现在守这条不变量。
 *
 * @param {string} source - 临时文件路径。
 * @param {string} target - 目标文件路径。
 * @returns {void}
 * @throws {Error} 底层 IO 失败时（`OSError` 等价物）。
 */
function _replaceFile(source, target) {
  replaceAtomically(source, target)
}

/**
 * 把内容写进同目录的临时文件（`flush` + `fsync`，不删）。
 *
 * 临时名带 `randomUUID`：早先用的是单调计数器，上一次运行在提交中途崩溃会留下
 * `.novel-commit-<pid>-0.tmp` 之类的残留；之后 OS 复用了同一个 pid、计数器又从 0
 * 开始，`openSync(..., 'wx')` 就抛 `EEXIST`，整个提交莫名失败。
 * `candidates.js` 已经用 `randomUUID()`，这里对齐。
 *
 * @param {string} directory - 目标目录（必须已存在）。
 * @param {string} content - 文本内容（UTF-8、LF）。
 * @returns {string} 临时文件路径。
 */
function _stageTempFile(directory, content) {
  const temporary = join(directory, `.novel-commit-${process.pid}-${randomUUID().replace(/-/g, '')}.tmp`)
  const handle = openSync(temporary, 'wx')
  try {
    writeSync(handle, content, null, 'utf8')
    fsyncSync(handle)
  } finally {
    closeSync(handle)
  }
  return temporary
}

/**
 * 一次 Delta 写回的执行器。
 */
export class MemoryCommitter {
  /**
   * @param {string|{toString: () => string}} root - novel 项目根（构造时 `resolve`）。
   */
  constructor(root) {
    /** @type {string} 已 resolve 的项目根。 */
    this.root = resolve(String(root))
  }

  /**
   * `_resolve_target()`：把 delta 的 `target` 解析为 memory 下的相对路径。
   * @param {string} target - `manifest` / `state/current` / `state/progression` 或
   *   `delta.PARTITION_FILES` 的键。
   * @returns {string} memory 下的相对路径。
   * @throws {CommitError} 不在白名单时（`未知写回分区：<target>`）。
   */
  _resolveTarget(target) {
    if (Object.hasOwn(LABEL_FILE_ALIASES, target)) return LABEL_FILE_ALIASES[target]
    const partitions = deltaModule().PARTITION_FILES
    const relativePath = isMapping(partitions) ? partitions[target] : undefined
    if (!pyTruthy(relativePath)) {
      throw new CommitError(`未知写回分区：${target}`)
    }
    return relativePath
  }

  /**
   * `_memory_file()`：把相对路径钉在 `<root>/memory` 内。
   * @param {string} relativePath - memory 下的相对路径。
   * @returns {string} 绝对路径。
   * @throws {CommitError} 越界时（`越界路径：<relative>`）。
   */
  _memoryFile(relativePath) {
    const memoryRoot = join(this.root, 'memory')
    const path = resolve(memoryRoot, relativePath)
    const rel = relative(memoryRoot, path)
    if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
      throw new CommitError(`越界路径：${relativePath}`)
    }
    return path
  }

  /**
   * `_plan_change()`：把一条变更翻译成对某个文件的编辑。
   * @param {Map<string, _Writable>} files - 累积的待写文件（就地修改）。
   * @param {Record<string, unknown>} change - delta 的一条 `proposed_changes`。
   * @returns {void}
   * @throws {CommitError} 目标未知 / `new` 为空 / 分区文件不存在 / `kind` 不支持。
   */
  _planChange(files, change) {
    const item = isMapping(change) ? change : {}
    const target = pyText(item.target === undefined ? '' : item.target)
    const field = pyText(item.field === undefined ? '' : item.field)
    const kind = pyText(item.kind === undefined ? 'set' : item.kind)
    const relativePath = this._resolveTarget(target)
    const writable = setDefault(files, relativePath, new _Writable(this._memoryFile(relativePath)))

    if (kind === 'set') {
      const newValue = pyStrip(pyText(item.new === undefined ? '' : item.new))
      if (!newValue) {
        throw new CommitError(`kind=set 必须提供非空 new：${target}.${field}`)
      }
      writable._edits.push(['set_label', pyStrip(field), { new: newValue, old: item.old === undefined ? null : item.old }])
      return
    }
    if (kind === 'append') {
      const body = pyText(item.new === undefined ? '' : item.new)
      if (!pyStrip(body)) {
        throw new CommitError(`kind=append 必须提供内容：${target}.${field}`)
      }
      if (!existsSync(writable.path)) {
        throw new CommitError(`目标分区文件不存在，不能追加（先初始化 memory）：${relativePath}`)
      }
      writable._edits.push(['append', pyStrip(field), { new: body }])
      return
    }
    if (kind === 'clear') {
      if (!pyStrip(field)) {
        throw new CommitError('kind=clear 必须提供 field=小节 ID')
      }
      if (!existsSync(writable.path)) {
        throw new CommitError(`目标分区文件不存在，无需清除（先初始化 memory）：${relativePath}`)
      }
      writable._edits.push(['clear', pyStrip(field), {}])
      return
    }
    throw new CommitError(`不支持的 kind：${kind}`)
  }

  /**
   * `_automatic_labels()`：自动维护 manifest 与 state/current 的固定标签。
   * @param {Map<string, _Writable>} files - 累积的待写文件（就地修改）。
   * @param {number} chapter - 本章章号。
   * @param {string} source - `delta.source`。
   * @param {string} today - `YYYY-MM-DD`（注入点；缺省取本机本地日期）。
   * @returns {void}
   */
  _automaticLabels(files, chapter, source, today) {
    const manifest = setDefault(files, 'manifest.md', new _Writable(this._memoryFile('manifest.md')))
    const sourceName = basename(source)
    manifest._edits.push(['set_label', '当前正文终点', { new: `main/${sourceName}`, old: null }])
    manifest._edits.push(['set_label', '最近一次维护', { new: today, old: null }])
    manifest._edits.push(['set_label', '记忆健康状态', { new: `已同步至第 ${chapter} 章`, old: null }])
    const current = setDefault(files, 'state/current.md', new _Writable(this._memoryFile('state/current.md')))
    current._edits.push(['set_label', '截至章节', { new: pyText(chapter), old: null }])
  }

  /**
   * `_check_no_duplicate()`：拒绝重复追加的小节与单行事实。
   *
   * @param {Map<string, _Writable>} files - 累积的待写文件。
   * @returns {void}
   * @throws {CommitError} 小节已存在 / 同一 delta 内重复追加小节 / 事实条目已存在 /
   *   同一 delta 内重复追加事实。
   */
  _checkNoDuplicate(files) {
    for (const [relativePath, writable] of files) {
      const text = writable.read()
      const seenAnchors = new Set()
      for (const [kind, anchor, detail] of writable._edits) {
        if (kind !== 'append') continue
        const body = pyLStrip(pyText(detail.new))
        if (body.startsWith('## ')) {
          if (anchor && _entryBlock(text, anchor)[0] !== -1) {
            throw new CommitError(`小节已存在，不能重复追加：${relativePath} 的 ${anchor}`)
          }
          if (anchor && seenAnchors.has(anchor)) {
            throw new CommitError(`同一 delta 内重复追加小节：${relativePath} 的 ${anchor}`)
          }
          if (anchor) seenAnchors.add(anchor)
        } else if (body.startsWith('- ')) {
          const match = FACT_RE.exec(body)
          if (match !== null && match[1] === anchor) {
            const existing = pySplitLines(text).some((line) => line.includes(anchor))
            if (existing) {
              throw new CommitError(`事实条目已存在，不能重复追加：${relativePath} 的 ${anchor}`)
            }
            if (seenAnchors.has(anchor)) {
              throw new CommitError(`同一 delta 内重复追加事实：${relativePath} 的 ${anchor}`)
            }
            seenAnchors.add(anchor)
          }
        }
      }
    }
  }

  /**
   * 执行（或预览）一次 Delta 写回。`authorized=False` 一律拒绝，不产生任何变更。
   *
   * @param {Record<string, unknown>} delta - 已通过 `delta.validate_delta` 的 Delta。
   * @param {object} options - 选项。
   * @param {boolean} [options.authorized=false] - 作者授权；**缺省即拒绝**（源实现是必填参数）。
   * @param {boolean} [options.dryRun=false] - 只预览不写文件。
   * @param {string} [options.today] - `YYYY-MM-DD` 注入点；缺省取本机**本地**日期。
   * @param {(source: string, target: string) => void} [options.replaceFile] - 原子替换函数注入点；
   *   缺省 {@link _replaceFile}（测试用它复刻 `os.replace` 中途失败）。
   * @returns {Promise<Record<string, unknown>>|Record<string, unknown>} 写回报告：
   *   - dry-run：`{status: 'preview', dry_run: true, chapter, files, note}`；
   *   - 实写：`{status, dry_run: false, chapter, written, failed, next[, validation_cmd][, timed_state]}`。
   *   `status` ∈ `已同步` / `memory 待同步`。
   * @throws {CommitError} Delta 非对象 / 未通过校验 / 未获授权 /
   *   `delta.authorization.approved === false` / 源文件不可定位 / 任一校验失败。
   * @remarks 副作用：成功且非 dry-run 时原子替换 memory 下的若干文件；任一替换失败则
   *   用原文**逐字节**回滚全部目标（全有或全无）。dry-run 与拒绝路径**不**产生任何变更。
   */
  apply(delta, options = {}) {
    const authorized = options.authorized === undefined ? false : options.authorized
    const dryRun = options.dryRun === undefined ? false : options.dryRun
    if (typeof options.pendingSourceText === 'string' && dryRun !== true) {
      throw new CommitError('未提交正文只能用于只读规划，不能直接写回记忆')
    }
    const replaceFile = options.replaceFile === undefined ? _replaceFile : options.replaceFile
    const today = options.today === undefined || options.today === null
      ? localIsoDate()
      : String(options.today)

    if (!isMapping(delta)) {
      throw new CommitError('Delta 必须是对象')
    }
    const validation = delta.validation === undefined ? {} : delta.validation
    if (!isMapping(validation) || validation.status !== 'passed') {
      throw new CommitError('Delta 未通过校验，不能写回（先运行 delta.validate_delta）')
    }
    if (!authorized) {
      throw new CommitError('未获作者授权：delta 未提交即丢弃，未写任何 memory 文件')
    }
    const explicit = delta.authorization === undefined ? {} : delta.authorization
    if (isMapping(explicit) && explicit.approved === false) {
      throw new CommitError('delta.authorization.approved=false，拒绝写回')
    }

    const root = this.root
    // 源文件存在性再次核对（防御 delta 被篡改）。
    const source = pyText(delta.source === undefined ? '' : delta.source)
    const deltaModuleRef = deltaModule()
    const DeltaError = DeltaErrorClass()
    try {
      deltaModuleRef.resolve_source(root, source, { allowMissing: dryRun === true && typeof options.pendingSourceText === 'string' })
    } catch (error) {
      if (error instanceof DeltaError) {
        const wrapped = new CommitError(errorMessage(error))
        wrapped.cause = error
        throw wrapped
      }
      throw error
    }
    const chapter = pyInt(delta.chapter === undefined ? 0 : delta.chapter)

    /**
     * 规划阶段遇到的「读不到原文」。
     *
     * 读失败**不能**退化成「空文件」：`_Writable.result` 会在空串上重放本次编辑，
     * 算出的内容随后覆盖原文件，正文就被静默销毁了。这里把它变成一次结构化拒绝，
     * 整次提交都不落盘（部分写回会让作品停在半提交状态）。
     *
     * 规划阶段的每一步都要包：`_planChange` 会建 `_Writable`，`_checkNoDuplicate`
     * 会先 `read()` 一遍，任何一个先抛都会抢在下面算 `planned` 之前。
     * @type {Array<Record<string, unknown>>}
     */
    const unreadable = []
    /**
     * 执行一个规划步骤；读失败记为结构化拒绝，其余异常照旧上抛。
     * @param {() => void} body - 规划步骤。
     * @returns {void}
     */
    const planStep = (body) => {
      try {
        body()
      } catch (error) {
        if (!isIoError(error)) throw error
        unreadable.push({
          path: typeof error?.path === 'string' ? error.path : '',
          status: 'failed',
          code: 'READ_FAILED',
          message: errorMessage(error),
        })
      }
    }

    /** @type {Map<string, _Writable>} */
    const files = new Map()
    for (const change of Array.isArray(delta.proposed_changes) ? delta.proposed_changes : []) {
      planStep(() => this._planChange(files, change))
    }
    planStep(() => this._automaticLabels(files, chapter, source, today))
    planStep(() => this._checkNoDuplicate(files))

    /** @type {Map<string, string>} */
    const planned = new Map()
    for (const [relativePath, writable] of files) {
      planStep(() => planned.set(relativePath, writable.result))
    }
    if (unreadable.length > 0) {
      return {
        status: 'memory 待同步',
        dry_run: false,
        chapter,
        written: [],
        failed: unreadable,
        next: '确认文件未被占用且权限可读后重试；本次未写入任何文件',
      }
    }
    if (dryRun) {
      const entries = []
      for (const [relativePath, writable] of files) {
        const beforeContent = existsSync(writable.path) ? readFileSync(writable.path, 'utf8') : null
        if (options.includeContent === true && (beforeContent ?? '').replace(/^\uFEFF/u, '') !== writable.original) {
          throw new CommitError(`规划期间文件已变动，请重试：${relativePath}`)
        }
        entries.push({ path: relativePath, changed: planned.get(relativePath) !== writable.read(),
          ...(options.includeContent === true ? { content: planned.get(relativePath), beforeContent } : {}) })
      }
      // The Host submits this frozen state alongside the memory partitions; its
      // baseline check prevents overwriting activation changes made after preview.
      if (options.includeContent === true) {
        const timedPath = statePath(this.root)
        const beforeContent = existsSync(timedPath) ? readFileSync(timedPath, 'utf8') : null
        const timed = this._timedStatePlan(delta, chapter)
        const afterRead = existsSync(timedPath) ? readFileSync(timedPath, 'utf8') : null
        if (beforeContent !== afterRead) throw new CommitError('规划期间时效状态已变动，请重试')
        if (timed !== null) entries.push({ path: 'state/activation.json', changed: true, beforeContent, content: `${jsonDumps(timed.next, { indent: '  ' })}\n` })
      }
      return {
        status: 'preview',
        dry_run: true,
        chapter,
        files: entries,
        note: 'dry-run：未写任何文件',
      }
    }

    /** @type {Array<Record<string, unknown>>} */
    let written = []
    /** @type {Array<Record<string, unknown>>} */
    const failed = []
    /** @type {Map<string, string>} */
    const targets = new Map()
    for (const relativePath of planned.keys()) targets.set(relativePath, this._memoryFile(relativePath))
    /** @type {Map<string, Buffer|null>} */
    const originals = new Map()
    for (const [relativePath, path] of targets) {
      originals.set(relativePath, existsSync(path) ? readFileSync(path) : null)
    }
    /** @type {Map<string, string>} */
    const temporaryPaths = new Map()
    /** 真正失败的那个目标；回滚循环不再复用这个变量。 */
    let relativePath = null
    try {
      // Stage every file before replacing any target.
      for (const [relative_, content] of planned) {
        relativePath = relative_
        const path = targets.get(relative_)
        mkdirSync(dirname(path), { recursive: true })
        temporaryPaths.set(relative_, _stageTempFile(dirname(path), content))
      }
      for (const [relative_, path] of targets) {
        relativePath = relative_
        replaceFile(temporaryPaths.get(relative_), path)
        written.push({ path: relative_, status: 'written' })
      }
    } catch (error) {
      // 源实现只捕获 `OSError`；Node 的 fs 失败一律带 `code`，其余异常照旧上抛。
      if (!isIoError(error)) throw error
      // 先钉住真正的失败键。早先的回滚循环复用 `relativePath`，于是失败报告里的
      // `path` 是 `targets` 的**最后一个**键 —— 与真正失败的文件无关，作者照着
      // 报告去修会修错地方。这是刻意保留的 Python 兼容行为，但它是真实缺陷。
      const failedPath = relativePath
      // Restore byte-for-byte originals so a multi-partition commit is
      // all-or-nothing even when one replacement fails midway.
      //
      // 每一项都必须单独隔离错误：回滚自身失败（同一个占用原因，Windows 上高度
      // 相关）时若让异常逃出去，回滚只完成前 k 个文件，项目进入半提交状态，
      // 「all-or-nothing」这条保证就失效了。回滚也走原子写，避免中途崩溃留下半截文件。
      /** @type {Array<Record<string, unknown>>} */
      const rollbackFailures = []
      for (const [rollbackPath, path] of targets) {
        const original = originals.get(rollbackPath)
        try {
          if (original === null) {
            if (existsSync(path)) unlinkSync(path)
          } else {
            atomicWriteBytes(path, original)
          }
        } catch (rollbackError) {
          rollbackFailures.push({ path: rollbackPath, message: errorMessage(rollbackError) })
        }
      }
      written = []
      failed.push({
        path: failedPath,
        status: 'failed',
        message: errorMessage(error),
        ...(rollbackFailures.length > 0 ? { rollback_failures: rollbackFailures } : {}),
      })
    } finally {
      for (const temporary of temporaryPaths.values()) {
        try {
          if (existsSync(temporary)) unlinkSync(temporary)
        } catch {
          // 清理失败不得顶替上面正在传播的根因。
        }
      }
    }

    /** @type {Record<string, unknown>} */
    const report = {
      status: failed.length > 0 ? 'memory 待同步' : '已同步',
      dry_run: false,
      chapter,
      written,
      failed,
      next: '运行结构校验并核对 Details 30 章边界',
    }
    if (failed.length === 0) {
      report.status = '已同步'
      report.validation_cmd = 'python novel-maker-skill/skills/novel-maker/scripts/validate_novel_project.py .'
      // M8.5 时效状态两阶段推进：正文写回全部成功后才合并本章 pending 激活集。
      // 失败分支（failed 非空）不推进；dry-run 在上面已提前 return，也不会推进。
      const timed = this._advanceTimedState(delta, chapter)
      if (timed !== null) report.timed_state = timed
    }
    return report
  }

  /**
   * `_advance_timed_state()`：提交成功后按本章 pending 激活集推进时效状态。
   *
   * 状态文件缺失时不做任何事（旧项目零影响，不凭空创建状态目录）。
   * 幂等：同 `(chapter, 状态)` 重复提交得到完全相同的结果文件。
   *
   * pending 条目可能是两种形态，均需兼容：
   * - `{"id": X, "activation": {...}}`（旧测试/fixture 直接构造）；
   * - `{"id": X, "sticky_chapters": n, ...}`（compiler 抽取的扁平形态）。
   * 统一归一为 `activation` 映射后再交给 activation_state 计算水位。
   *
   * @param {Record<string, unknown>} delta - Delta。
   * @param {number} chapter - 本章章号。
   * @returns {{activated: string[]}|null} 推进结果；无需推进时为 `null`。
   * @remarks 副作用：经 `activation_state.updateState` 在**跨进程锁内重读**后再写状态文件
   *   （避免两个进程同时提交时互相覆盖）。`state` 键缺失时按空处理（源实现会 `KeyError`）。
   */
  _timedStatePlan(delta, chapter) {
    const state = loadState(this.root)
    const stateEntries = isMapping(state) && isMapping(state.entries) ? state.entries : {}
    if (Object.keys(stateEntries).length === 0 && !existsSync(statePath(this.root))) {
      return null
    }
    const pending = delta.pending_activation === undefined || delta.pending_activation === null
      ? {}
      : delta.pending_activation
    const activated = isMapping(pending) ? pending.activated_entries : null
    if (!Array.isArray(activated) || activated.length === 0) return null
    /** @type {Array<Record<string, unknown>>} */
    const entries = []
    for (const item of activated) {
      if (!isMapping(item)) continue
      const entryId = pyText(item.id === undefined ? '' : item.id)
      if (!entryId) continue
      let activation = item.activation
      if (!isMapping(activation)) {
        activation = {}
        for (const field of ['sticky_chapters', 'cooldown_chapters', 'delay_until_chapter']) {
          if (Object.hasOwn(item, field)) activation[field] = item[field]
        }
      }
      entries.push({ id: entryId, activation })
    }
    if (entries.length === 0) return null
    return { entries, next: advanceState(state, entries, chapter) }
  }

  /** Apply the read-only timed plan inside the existing cross-process state lock. */
  _advanceTimedState(delta, chapter) {
    const plan = this._timedStatePlan(delta, chapter)
    if (plan === null) return null
    const { entries } = plan
    // 读-改-写放在跨进程锁里，并**在锁内重读**：两个进程同时提交不同章节时，
    // 各自读到同一份旧状态再整份写回，会把对方的推进覆盖掉（丢更新）。
    updateState(this.root, (latest) => advanceState(latest, entries, chapter))
    const activatedIds = [...new Set(entries.filter((item) => pyTruthy(item.id)).map((item) => pyText(item.id)))]
    return { activated: activatedIds.sort() }
  }
}

/**
 * 当前本地日期（`datetime.date.today().isoformat()` 的等价物）。
 * @returns {string} `YYYY-MM-DD`。
 */
function localIsoDate() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/**
 * 执行（或预览）一次 Delta 写回（{@link MemoryCommitter#apply} 的函数式入口）。
 *
 * @param {string|{toString: () => string}} root - novel 项目根。
 * @param {Record<string, unknown>} delta - Delta。
 * @param {object} options - 选项（同 {@link MemoryCommitter#apply}）。
 * @returns {Record<string, unknown>} 写回报告。
 * @throws {CommitError} 见 {@link MemoryCommitter#apply}。
 */
export function commit(root, delta, options = {}) {
  return new MemoryCommitter(root).apply(delta, options)
}

// --------------------------------------------------------------------------
// CLI（源实现的 `run_cli` / `__main__`）
// --------------------------------------------------------------------------

/** CLI 用法行（`argparse` 的 `prog` 为 `commit.py`）。 */
export const COMMIT_CLI_USAGE = 'commit.py [-h] --delta DELTA [--dry-run] [--approve] [--json] root'

/** CLI `--help` 的完整输出（逐字照抄 `argparse` 3.14）。 */
export const COMMIT_CLI_HELP = `${[
  `usage: ${COMMIT_CLI_USAGE}`,
  '',
  '执行（或预览）ChapterDelta 到 memory 的写回',
  '',
  'positional arguments:',
  '  root           novel 项目根目录',
  '',
  'options:',
  '  -h, --help     show this help message and exit',
  '  --delta DELTA  Delta JSON 文件',
  '  --dry-run      只预览不写文件',
  '  --approve      作者授权写回（缺省拒绝）',
  '  --json',
].join('\n')}\n`

/**
 * 解析写回 CLI 参数（`argparse` 的最小等价）。
 *
 * 错误文案按 `argparse` 的英文原文照抄。
 *
 * @param {string[]} argv - 参数（不含程序名）。
 * @returns {{ok: true, root: string, delta: string, dryRun: boolean, approve: boolean,
 *   asJson: boolean} | {ok: false, message: string}} 解析结果。
 */
export function parseCommitArgv(argv) {
  const args = Array.from(argv ?? []).map(String)
  let root = null
  let delta = null
  let dryRun = false
  let approve = false
  let asJson = false
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === '--delta') {
      if (index + 1 >= args.length) return { ok: false, message: 'argument --delta: expected one argument' }
      delta = args[index + 1]
      index += 1
      continue
    }
    if (token === '--dry-run') {
      dryRun = true
      continue
    }
    if (token === '--approve') {
      approve = true
      continue
    }
    if (token === '--json') {
      asJson = true
      continue
    }
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    if (token.startsWith('--delta=')) {
      delta = token.slice('--delta='.length)
      continue
    }
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    if (root === null) {
      root = token
      continue
    }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  const missing = []
  if (root === null) missing.push('root')
  if (delta === null) missing.push('--delta')
  if (missing.length > 0) {
    return { ok: false, message: `the following arguments are required: ${missing.join(', ')}` }
  }
  return { ok: true, root, delta, dryRun, approve, asJson }
}

/**
 * 组装一次 CLI 运行的结果（形状与 `PORTING.md` §5.10 的 `runXxx` 约定一致）。
 * @param {number} exitCode - 退出码。
 * @param {string[]} stdoutLines - stdout 行。
 * @param {string[]} stderrLines - stderr 行。
 * @param {unknown} data - 机器可读载荷。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
function cliResult(exitCode, stdoutLines, stderrLines, data) {
  const join = (lines) => (lines.length === 0 ? '' : `${lines.join('\n')}\n`)
  return { ok: exitCode === 0, exitCode, stdout: join(stdoutLines), stderr: join(stderrLines), data }
}

/**
 * 写回命令入口。
 *
 * 源实现：`python commit.py [-h] --delta DELTA [--dry-run] [--approve] [--json] root`。
 * 本移植返回 `{ok, exitCode, stdout, stderr, data}`（`PORTING.md` §5.9/§5.10），
 * **不解析进程参数**。
 *
 * 退出码照抄源实现：`0` 成功；`1` 校验未通过或写回有失败项；`2` 参数错误或
 * `COMMIT_INVALID: <原因>`；`3` 未授权（`COMMIT_DENIED: …`）。
 *
 * 与源实现的读取差异：`--delta` 文件的读取在 Node 侧把非法字节替换成 U+FFFD 而不抛错
 * （源实现会落在 `COMMIT_INVALID` 分支）；实际输入是 JSON 文本，影响可忽略。
 *
 * @param {string[]|null} [argv] - 参数（不含程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string, today?: string, replaceFile?: (source: string, target: string) => void}} [io]
 *   注入点：`cwd` 用于解析相对路径（缺省 `process.cwd()`），其余透传给
 *   {@link MemoryCommitter#apply}。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function runCommitCli(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : argv
  const parsed = parseCommitArgv(args)
  if (!parsed.ok) {
    if (parsed.message === 'help') {
      return { ok: true, exitCode: 0, stdout: COMMIT_CLI_HELP, stderr: '', data: null }
    }
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `usage: ${COMMIT_CLI_USAGE}\ncommit.py: error: ${parsed.message}\n`,
      data: null,
    }
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const root = resolve(cwd, parsed.root)
  const deltaPath = resolve(cwd, parsed.delta)
  const stdoutLines = []
  const stderrLines = []
  try {
    const deltaModuleRef = deltaModule()
    let delta = deltaModuleRef.load_delta(deltaPath)
    delta = deltaModuleRef.validate_delta(root, delta)
    if (delta.validation.status !== 'passed') {
      for (const issue of delta.validation.issues) {
        stderrLines.push(`${issue.code}: ${issue.message}`)
      }
      return cliResult(1, stdoutLines, stderrLines, delta)
    }
    if (!parsed.approve) {
      stderrLines.push('COMMIT_DENIED: 未授权（delta 未提交即丢弃）；使用 --approve 才写回')
      return cliResult(3, stdoutLines, stderrLines, { ok: false, error: 'COMMIT_DENIED' })
    }
    const report = commit(root, delta, {
      authorized: true,
      dryRun: parsed.dryRun,
      today: io.today,
      replaceFile: io.replaceFile,
    })
    if (parsed.asJson) {
      stdoutLines.push(jsonDumps(report, { indent: '  ' }))
    } else {
      for (const item of report.written ?? []) stdoutLines.push(`写入 ${item.path}`)
      for (const item of report.failed ?? []) stderrLines.push(`失败 ${item.path}: ${item.message}`)
      stdoutLines.push(`状态：${report.status}`)
      if (pyTruthy(report.validation_cmd)) stdoutLines.push(`下一步：${report.validation_cmd}`)
    }
    const failedExit = pyTruthy(report.failed) ? 1 : 0
    return cliResult(failedExit, stdoutLines, stderrLines, report)
  } catch (error) {
    const handled = error instanceof CommitError
      || error instanceof CommitDependencyError
      || error instanceof ContextContractError
      || error instanceof ActivationStateError
      || isValueErrorLike(error)
      || isIoError(error)
      || isDeltaError(error)
    if (!handled) throw error
    stderrLines.push(`COMMIT_INVALID: ${errorMessage(error)}`)
    return cliResult(2, stdoutLines, stderrLines, { ok: false, error: 'COMMIT_INVALID' })
  }
}

/**
 * 判定一个异常是否属于"源实现会捕获的 `OSError`"一族（Node 的 fs 失败都带 `code`）。
 * @param {unknown} error - 异常。
 * @returns {boolean} 属于时 true。
 */
function isIoError(error) {
  if (!isMapping(error)) return false
  const code = typeof error.code === 'string' ? error.code : ''
  return code !== '' && /^(E[A-Z]+|ERR_[A-Z_]+)$/u.test(code)
}

/**
 * 判定一个异常是否来自惰性加载的 `delta` 模块（`delta.DeltaError`）。
 *
 * 模块不可加载时返回 `false`（此时错误本身就是 {@link CommitDependencyError}）。
 *
 * @param {unknown} error - 异常。
 * @returns {boolean} 属于时 true。
 */
function isDeltaError(error) {
  let deltaErrorClass = null
  try {
    deltaErrorClass = DeltaErrorClass()
  } catch {
    deltaErrorClass = null
  }
  return deltaErrorClass !== null && error instanceof deltaErrorClass
}

/**
 * 判定一个异常是否属于源实现会捕获的 `ValueError` 一族（`JSONDecodeError` 等）。
 * @param {unknown} error - 异常。
 * @returns {boolean} 属于时 true。
 */
function isValueErrorLike(error) {
  return error instanceof SyntaxError
}

/**
 * 源实现 `run_cli` 的退出码入口（`if __name__ == "__main__": sys.exit(run_cli())`）。
 *
 * 与 {@link runCommitCli} 的区别只有返回形状：本函数返回**退出码整数**（源实现 `run_cli`
 * 的返回类型），`runCommitCli` 返回 `{ok, exitCode, stdout, stderr, data}`。
 *
 * @param {string[]|null} [argv] - 参数（不含程序名）。
 * @param {{cwd?: string, today?: string, replaceFile?: (source: string, target: string) => void}} [io]
 *   注入点，同 {@link runCommitCli}。
 * @returns {number} 退出码。
 */
export function runCli(argv = null, io = {}) {
  return runCommitCli(argv, io).exitCode
}

/** 源实现的同名 snake_case 别名（返回退出码整数）。 */
export const run_cli = runCli

/** {@link runCommitCli} 的 snake_case 别名（返回结构化结果）。 */
export const run_commit_cli = runCommitCli

export default {
  CommitError,
  CommitDependencyError,
  MemoryCommitter,
  commit,
  dependencies,
  runCli,
  runCommitCli,
  run_cli,
  run_commit_cli,
}
