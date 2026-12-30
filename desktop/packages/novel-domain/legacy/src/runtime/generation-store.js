/**
 * 可审计生成记录的原子存储。
 *
 * 每条记录是 `<project_root>/.novel-runtime/generations/<record_id>.json`。记录在落盘前
 * 会做**凭据脱敏**（`_SECRET_KEYS` 里的键整棵子树被丢弃），因此密钥不会进入审计产物。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/generation_store.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）：
 *
 * - `Path` 用绝对路径字符串 + `node:path` 复刻；`Path.is_symlink()` 用 `lstatSync` 复刻
 *   （`existsSync` 对悬空链接返回 `false`，不能替代）。
 * - `tempfile.NamedTemporaryFile(dir=self.root, suffix=".tmp")` 用同目录随机名临时文件复刻
 *   （名字随机、同目录、`.tmp` 后缀全部保留）；`json.dumps(..., ensure_ascii=False, indent=2)`
 *   用 `jsonDumps(value, { indent: '  ' })` 复刻（源实现此处**不排序键**）。
 *   `os.replace` → `rename`，Windows 上覆盖前先 `unlink`（与 `lib/fsx.js` 一致）。
 * - Python 侧 `update` 的 `expected_state` 是**关键字参数**；JS 没有关键字参数，
 *   故第三个参数改为选项对象，`{expected_state}` 与 `{expectedState}` 两种拼写都接受。
 *   读取时兼容两种字段名，源实现里对应 `expected_state=...`。
 * - Python 的 `json.dumps` 对不可序列化对象抛 `TypeError`；本移植用共享基础层的
 *   Python 兼容序列化器，对同类输入同样抛 `TypeError`（在**创建临时文件之前**抛出，
 *   因此不会留下 `.tmp` 残留，与源实现 R07-B 修正后的行为一致）。
 *
 * @module runtime/generation-store
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, basename, resolve as pathResolve } from 'node:path'
import { realpathSync } from 'node:fs'

import { jsonDumps } from '../lib/dsh.js'
import { pathLock } from './locking.js'
import {storeJsonTexts,restoreJsonTexts,TEXT_STORAGE_KEY} from '../lib/content-addressed-json.js'

/**
 * `Path.resolve()` 的等价：存在的部分解析符号链接，其余按字面规范化。
 * @param {string} value - 路径。
 * @returns {string} 绝对路径。
 */
function resolvePath(value) {
  const absolute = pathResolve(String(value))
  try {
    return realpathSync(absolute)
  } catch {
    return absolute
  }
}

/** 源实现的导出清单（`__all__` 之外还有 `GenerationStore`）。 */
export const __all__ = [
  'GenerationRecordExists', 'GenerationStore', 'UnsafeGenerationId',
]

/** 生成记录 ID 不是安全的单一文件名。 */
export class UnsafeGenerationId extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现，形如 `UNSAFE_GENERATION_ID: <repr>`）。
   */
  constructor(message) {
    super(message)
    this.name = 'UnsafeGenerationId'
    this.code = 'UnsafeGenerationId'
  }
}

/** 同 ID 的记录已经存在（拒绝覆盖。Python 侧是 `FileExistsError` 子类）。 */
export class GenerationRecordExists extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现，形如 `GENERATION_RECORD_EXISTS: <id>`）。
   */
  constructor(message) {
    super(message)
    this.name = 'GenerationRecordExists'
    this.code = 'GenerationRecordExists'
  }
}

/** 合法的记录 ID：单个文件名，不允许路径分隔符（正则逐字照抄源实现）。 */
const _SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** 落盘前整棵子树被丢弃的键（小写比较）。集合成员逐字照抄源实现。 */
const _SECRET_KEYS = new Set([
  'api_key', 'authorization', 'password', 'access_token', 'refresh_token',
])

/**
 * `Path.is_symlink()`：悬空链接也必须判为真。
 * @param {string} path - 路径。
 * @returns {boolean} 是否符号链接。
 */
function isSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * 递归丢弃凭据字段。
 *
 * 只处理映射与列表（与源实现一致）：其它值（含元组）原样返回，因为本模块的输入
 * 来自 JSON 反序列化，只可能是这两种容器。
 *
 * @param {unknown} value - 任意记录片段。
 * @returns {unknown} 脱敏后的**新**值（不修改入参）。
 */
function redact(value) {
  if (Array.isArray(value)) return value.map((item) => redact(item))
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (_SECRET_KEYS.has(String(key).toLowerCase())) continue
      out[key] = redact(item)
    }
    return out
  }
  return value
}

/**
 * `repr()` 的常用子集（仅用于诊断文案里的 ID 回显：`'../escape'`）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    return `${quote}${value.replace(/\\/g, '\\\\').replace(new RegExp(quote, 'g'), `\\${quote}`)}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'object') {
    return `{${Object.entries(value).map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`).join(', ')}}`
  }
  return String(value)
}

/**
 * 删除本次写的临时文件；清理失败只记录，不掩盖原始异常。
 * @param {string|null|undefined} path - 临时文件路径。
 * @returns {void}
 */
function discardTemporary(path) {
  if (path === null || path === undefined) return
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch { // pragma: no cover - 只在清理本身也失败时触发
    process.stderr.write(`GENERATION_CLEANUP_LEFTOVER: ${path}\n`)
  }
}

/**
 * 生成记录的存储（`<project_root>/.novel-runtime/generations/`）。
 */
export class GenerationStore {
  /**
   * @param {string} projectRoot - 项目根目录。
   */
  constructor(projectRoot) {
    /** 项目根目录（绝对、已解析）。 */
    this.project_root = resolvePath(projectRoot)
    /** 记录目录。 */
    this.root = join(this.project_root, '.novel-runtime', 'generations')
  }

  /**
   * 记录的最终路径。
   * @param {string} recordId - 记录 ID。
   * @returns {string} 记录文件路径。
   * @throws {UnsafeGenerationId} `recordId` 不是安全的单一文件名。
   */
  path(recordId) {
    if (typeof recordId !== 'string' || !_SAFE_ID.test(recordId)) {
      throw new UnsafeGenerationId(`UNSAFE_GENERATION_ID: ${pyRepr(recordId)}`)
    }
    return join(this.root, `${recordId}.json`)
  }

  /**
   * 创建一条新记录；同 ID 已存在时抛 {@link GenerationRecordExists}。
   *
   * `exists → 写入` 必须在**同一互斥区间**内：先检查再写入、两步之间没有锁，
   * 两个写入者都会看到"目标不存在"并双双成功，最后只剩一份记录（实测
   * `results=[ok, ok]`、最终记录数 = 1）。
   *
   * @param {string} recordId - 记录 ID。
   * @param {Record<string, unknown>} record - 记录内容（落盘前脱敏）。
   * @returns {string} 记录文件路径。
   * @throws {UnsafeGenerationId} 记录 ID 不安全。
   * @throws {GenerationRecordExists} 同 ID 记录已存在。
   * @throws {Error} 序列化或写入失败（已回收本次临时文件）。
   */
  save(recordId, record) {
    const target = this.path(recordId)
    mkdirSync(this.root, { recursive: true })
    const payload = { record_id: recordId, ...redact(record) }
    const lock = pathLock(target)
    try {
      if (existsSync(target)) {
        throw new GenerationRecordExists(`GENERATION_RECORD_EXISTS: ${recordId}`)
      }
      this._atomic_write(target, payload)
    } finally {
      lock.release()
    }
    return target
  }

  /**
   * 原子发布。**必须在持锁的临界区内调用**（锁由 {@link save} / {@link update} 取）。
   *
   * 两处修正（R07-B）：
   *
   * 1. 先在**内存里**序列化：纯类型错误（payload 里有不可序列化对象）发生在临时
   *    文件创建之前，根本不会产生临时文件。旧实现 `json.dump` 直接写临时文件，
   *    失败后 generations 目录留下 1 个 `.tmp`。
   * 2. 临时文件路径**一拿到就登记**，写入/flush/fsync/替换全在同一个生命周期里；
   *    旧实现 `temporary` 直到这些步骤之后才赋值，磁盘故障发生在同一区域时
   *    既拿不到路径、也进不了清理分支。
   *
   * @param {string} target - 目标文件路径。
   * @param {Record<string, unknown>} payload - 完整记录内容。
   * @returns {void}
   * @throws {UnsafeGenerationId} `target` 是符号链接（`UNSAFE_GENERATION_TARGET`）。
   * @throws {Error} 序列化或写入失败（已回收临时文件）。
   */
  _atomic_write(target, payload) {
    if (isSymlink(target)) {
      throw new UnsafeGenerationId(`UNSAFE_GENERATION_TARGET: ${basename(target)}`)
    }
    // 先序列化到内存：把纯 Python 层错误挡在临时文件之前。
    const normalized=JSON.parse(jsonDumps(payload))
    const stored=storeJsonTexts(this.project_root,normalized)
    const serialized = Object.hasOwn(stored,TEXT_STORAGE_KEY)?JSON.stringify(stored,null,2):jsonDumps(stored, { indent: '  ' })
    /** @type {string|null} */
    let temporary = null
    try {
      mkdirSync(this.root, { recursive: true })
      temporary = join(this.root, `.${basename(target)}.${randomUUID().replace(/-/g, '')}.tmp`)
      const descriptor = openSync(temporary, 'w')
      try {
        writeSync(descriptor, serialized, undefined, 'utf8')
        fsyncSync(descriptor)
      } finally {
        closeSync(descriptor)
      }
      // 不先 unlink：rename 本身就是原子替换；先删后改名会把一次原子调用拆成
      // 两步，中途失败即新旧两份同时丢失。
      renameSync(temporary, target)
      temporary = null
    } catch (error) {
      // 源实现捕 `BaseException`：Ctrl-C / 取消同样要清理。清理失败不掩盖根因。
      discardTemporary(temporary)
      throw error
    }
  }

  /**
   * 条件更新：`load → 核验 expected_state → replace` 全在同一互斥区间内。
   *
   * 否则两个基于同一 `expected_state='reviewed'` 的更新者会**双双成功**
   * （实测 `results=[ok, ok]`、`final_state=rejected`）——比较并更新失效。
   *
   * @param {string} recordId - 记录 ID。
   * @param {Record<string, unknown>} changes - 要合并的字段（落盘前脱敏）。
   * @param {object} [options] - 可选的条件参数。
   * @param {string|null} [options.expected_state] - 期望的当前 `state`；`null`/`undefined`
   *   表示不做条件检查。同时接受 camelCase 拼写 `expectedState`。
   * @returns {string} 记录文件路径。
   * @throws {UnsafeGenerationId} 记录 ID 不安全。
   * @throws {Error} `code` 无、`message` 以 `GENERATION_STATE_CONFLICT: ` 开头，当
   *   `state` 与 `expected_state` 不一致（Python 侧是 `ValueError`）。
   */
  update(recordId, changes, options = {}) {
    const expectedState = options.expected_state ?? options.expectedState ?? null
    const target = this.path(recordId)
    const redacted = redact(changes)
    const lock = pathLock(target)
    try {
      const current = this.load(recordId)
      if (expectedState !== null && current.state !== expectedState) {
        throw new GenerationStateConflict(
          `GENERATION_STATE_CONFLICT: expected=${expectedState}, `
          + `actual=${pyText(current.state)}`,
        )
      }
      const updated = { ...current, ...redacted, record_id: recordId }
      this._atomic_write(target, updated)
    } finally {
      lock.release()
    }
    return target
  }

  /**
   * 读取一条记录（按 `utf-8-sig` 解码，剥 BOM）。
   * @param {string} recordId - 记录 ID。
   * @returns {Record<string, unknown>} 记录内容。
   * @throws {UnsafeGenerationId} 记录 ID 不安全。
   * @throws {Error} 文件不存在或 JSON 不合法（源实现直接透传 `OSError` / `JSONDecodeError`）。
   */
  load(recordId) {
    const path = this.path(recordId)
    const text = readFileSync(path, 'utf8')
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    return restoreJsonTexts(this.project_root,JSON.parse(source))
  }
}

/**
 * `state` 与 `expected_state` 不一致。
 *
 * 源实现这里抛的是裸 `ValueError`（不带稳定码属性，只有 `message` 前缀
 * `GENERATION_STATE_CONFLICT: `）。本移植保留同一形状：类名区分类型、
 * `message` 逐字符照抄，并让 `code` 指向 `GENERATION_STATE_CONFLICT`。
 */
export class GenerationStateConflict extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'GenerationStateConflict'
    this.code = 'GENERATION_STATE_CONFLICT'
  }
}

/**
 * `str(value)` 的等价渲染（`None` → `None`，`True`/`False` 与 Python 一致）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return String(value)
}

export default {
  GenerationRecordExists,
  GenerationStateConflict,
  GenerationStore,
  UnsafeGenerationId,
}
