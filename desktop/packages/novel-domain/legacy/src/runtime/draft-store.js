/**
 * 已生成章节草稿的原子、路径安全存储。
 *
 * 草稿由**两个文件**组成：`<draft_id>.md`（正文）与 `<draft_id>.json`（元数据）。
 * 读方以"元数据在盘上"作为完整性的判定依据，因此发布顺序固定为"先元数据、后正文"。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/draft_store.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）：
 *
 * - `pathlib.Path` 用绝对路径字符串 + `node:path` 复刻；`Path.resolve()` 用
 *   `realpathSync` 兜底 `path.resolve`（存在的部分解析符号链接）。
 * - `str` / 文本写盘：源实现用普通 `open(..., newline="\n")` + `flush` + `fsync` +
 *   `Path.replace()`；本移植经 `runtime/serialization.js` 的 `writeTextAtomic`
 *   （即共享基础层的原子写）产出同样的保证：UTF-8 无 BOM、LF、fsync、同目录原子替换。
 * - `tempfile.mkstemp` 的随机段用 `node:crypto` 的 `randomUUID().replace(/-/g, '')` 复刻
 *   （随机、同目录、前缀 `.{draft_id}.{role}.`、后缀 `.tmp` 全部保留）。
 * - JS 没有多重继承：`DraftExistsError` 直接继承 `Error`，只有名字保留下来；
 *   Python 侧它是 `FileExistsError` 子类。
 *
 * @module runtime/draft-store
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
import { join, resolve as pathResolve } from 'node:path'
import { realpathSync } from 'node:fs'

import { jsonDumps } from '../lib/dsh.js'
import { writeTextAtomic } from './serialization.js'
import { pathLock } from './locking.js'
import { parse as parsePythonJson } from '../lib/dsh.js'

/** 源实现的导出清单（`__all__` 之外还有 `DraftStore` 与 `DraftIncompleteError`）。 */
export const __all__ = [
  'DraftExistsError', 'DraftIncompleteError', 'DraftStore', 'UnsafeDraftId',
]

/** 草稿 ID 不是安全的单一文件名。 */
export class UnsafeDraftId extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现，形如 `UNSAFE_DRAFT_ID: <repr>`）。
   * @param {{cause?: unknown}} [options] - 可选的底层错误（对应 Python 的 `raise ... from exc`）。
   */
  constructor(message, options) {
    super(message)
    this.name = 'UnsafeDraftId'
    this.code = 'UnsafeDraftId'
    if (options !== undefined && options.cause !== undefined) this.cause = options.cause
  }
}

/** 同一草稿 ID 的产物已经存在（拒绝覆盖。Python 侧是 `FileExistsError` 子类）。 */
export class DraftExistsError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现，形如 `DRAFT_EXISTS: <draft_id>`）。
   */
  constructor(message) {
    super(message)
    this.name = 'DraftExistsError'
    this.code = 'DraftExistsError'
  }
}

/** 草稿的正文与元数据没有配对（只有一个在盘上）。 */
export class DraftIncompleteError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'DraftIncompleteError'
    this.code = 'DraftIncompleteError'
  }
}

/** 合法的草稿 ID：单个文件名，不允许路径分隔符（正则逐字照抄源实现）。 */
const _SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
// 互斥与临时文件都放进这个私有子目录：`drafts/` 本身是被读方列举的内容目录，
// 往里塞 `.lock` 目录与 `.tmp` 文件会污染"这里有哪些草稿"这件事。
const _WORK_DIR = '.work'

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

/**
 * `os.replace(src, dst)` 的等价：Windows 上 `rename` 拒绝覆盖已存在目标，
 * 所以先 `unlink` 再 `rename`（与 `lib/fsx.js` 的处理一致）。
 * @param {string} source - 源路径（临时文件）。
 * @param {string} target - 目标路径。
 * @returns {void}
 */
function replacePath(source, target) {
  // 不先 unlink：rename 本身就是原子替换；先删后改名会让「失败时目标仍是旧内容」
  // 这条保证失效（中途失败即新旧两份同时丢失）。
  renameSync(source, target)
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
 * 默认的元数据写入器：`json.dumps(data, ensure_ascii=False, indent=2)` 的等价文本。
 *
 * 源实现此处**不排序键**（与 `runtime/serialization.py` 的其余写入器不同），
 * 因此用 `jsonDumps` 的默认 `sortKeys: false` + `indent: '  '` 复刻。
 * @param {string} path - 目标（临时）文件路径。
 * @param {Record<string, unknown>} data - 元数据对象。
 * @returns {void}
 */
function defaultJsonWriter(path, data) {
  writeTextAtomic(path, jsonDumps(data, { indent: '  ' }))
}

/**
 * 草稿的元数据落盘形状。
 * @typedef {object} DraftMetadata
 * @property {string} draft_id - 草稿 ID。
 * @property {string} generation_record_id - 关联的生成记录 ID。
 * @property {string} status - 固定为 `"draft"`。
 */

/** 与已发布草稿合并后的读取结果。 */
/**
 * @typedef {DraftMetadata & {text: string}} LoadedDraft
 */

/**
 * 章节草稿的原子存储（`<project_root>/.novel-runtime/drafts/`）。
 */
export class DraftStore {
  /**
   * @param {string} projectRoot - 项目根目录（`Path` 语义的绝对化会在此完成）。
   * @param {object} [options] - 可选注入点。
   * @param {(path: string, data: Record<string, unknown>) => void} [options.json_writer] -
   *   元数据写入器；测试用它注入写入失败（源侧的 `json_writer` 关键字参数）。
   *   同时接受 camelCase 拼写 `jsonWriter`。
   */
  constructor(projectRoot, options = {}) {
    /** 项目根目录（绝对、已解析）。 */
    this.project_root = resolvePath(projectRoot)
    /** 草稿目录。 */
    this.root = join(this.project_root, '.novel-runtime', 'drafts')
    /** 私有工作目录（互斥目录与临时文件）。 */
    this.work_root = join(this.root, _WORK_DIR)
    /** 元数据写入器。 */
    this.json_writer = options.json_writer ?? options.jsonWriter ?? defaultJsonWriter
  }

  /**
   * 正文与元数据的最终路径。
   *
   * @param {string} draftId - 草稿 ID。
   * @returns {{text: string, metadata: string}} 正文路径与元数据路径。
   * @throws {UnsafeDraftId} `draftId` 不是安全的单一文件名。
   */
  paths(draftId) {
    if (typeof draftId !== 'string' || !_SAFE_ID.test(draftId)) {
      throw new UnsafeDraftId(`UNSAFE_DRAFT_ID: ${pyRepr(draftId)}`)
    }
    return {
      text: join(this.root, `${draftId}.md`),
      metadata: join(this.root, `${draftId}.json`),
    }
  }

  /**
   * 跨进程锁的锁目录落点（`<work>/.<draft_id>.lock`）。
   *
   * 为什么不用最终路径本身：`draft_id.md` 正是读方要看的内容，锁目录贴着它
   * 会让"文件清单"随锁的存在与否变化。放私有子目录里，发布的产物保持干净。
   *
   * @param {string} draftId - 草稿 ID。
   * @returns {string} 锁目标路径。
   * @throws {UnsafeDraftId} `draftId` 不是安全的单一文件名。
   */
  lockTarget(draftId) {
    if (typeof draftId !== 'string' || !_SAFE_ID.test(draftId)) {
      throw new UnsafeDraftId(`UNSAFE_DRAFT_ID: ${pyRepr(draftId)}`)
    }
    return join(this.work_root, `.${draftId}.lock`)
  }

  /**
   * 本次事务**唯一**的临时路径。
   *
   * 此前元数据临时路径被硬编码成 `.{draft_id}.metadata.tmp`：两个并发写入者
   * 共享同一个工作文件，先写者的内容会被后写者覆盖，失败清理时还会互相删掉
   * 对方正在用的文件。这里改用随机唯一名字，并给角色前缀便于排查。
   *
   * 测试可以通过替换本方法注入分配失败（源测试的通行做法）。
   *
   * @param {string} draftId - 草稿 ID。
   * @param {string} role - 角色前缀（`text` / `metadata`）。
   * @returns {string} 临时文件路径（文件已在盘上，长度为 0）。
   */
  _temporary(draftId, role) {
    mkdirSync(this.work_root, { recursive: true })
    const name = `.${draftId}.${role}.${randomUUID().replace(/-/g, '')}.tmp`
    const path = join(this.work_root, name)
    closeSync(openSync(path, 'w'))
    return path
  }

  /**
   * 保存一份草稿（正文 + 元数据）；失败时只回收**本次事务**创建的文件。
   *
   * 三件事必须在同一个互斥区间里：存在性检查、两个文件的发布、失败恢复。
   * 此前它们各自独立，于是 A 成功写入后，B 的异常清理会把 A 的**成功产物**
   * 一起删掉（清理循环里含最终路径，却不验证这些文件是否由本次事务创建）——
   * 实测 `results=[ok, OSError]`、`final_files=[]`。
   *
   * @param {string} draftId - 草稿 ID（不安全时抛 {@link UnsafeDraftId}）。
   * @param {string} text - 正文文本。
   * @param {object} options - 参数（snake_case 拼写同样接受）。
   * @param {string} options.generation_record_id - 关联的生成记录 ID。
   * @returns {string} 正文最终路径。
   * @throws {UnsafeDraftId} 草稿 ID 不安全。
   * @throws {DraftExistsError} 正文或元数据已经存在（不覆盖）。
   * @throws {Error} 写入/发布失败时原样抛出（临时文件与本次发布的产物已被回收）。
   */
  save(draftId, text, options = {}) {
    const generationRecordId = options.generation_record_id ?? options.generationRecordId
    mkdirSync(this.root, { recursive: true })
    mkdirSync(this.work_root, { recursive: true })
    const { text: target, metadata: metadataTarget } = this.paths(draftId)

    const lock = pathLock(this.lockTarget(draftId))
    try {
      if (existsSync(target) || existsSync(metadataTarget)) {
        throw new DraftExistsError(`DRAFT_EXISTS: ${draftId}`)
      }

      // 所有权从**第一次成功获得**临时文件身份就开始登记：两次分配都放在 try 之外时，
      // 第二次分配失败不会进入清理逻辑，正文临时文件就留在工作目录里（实测残留
      // `.ALLOC.text.<随机串>.tmp`）。这里把分配、写入、发布放进同一个生命周期。
      /** @type {string|null} */
      let textTemp = null
      /** @type {string|null} */
      let metadataTemp = null
      /** 本事务**实际发布**的最终文件：只有出现在这里的路径才允许在回滚里删除。 */
      const published = []
      try {
        textTemp = this._temporary(draftId, 'text')
        metadataTemp = this._temporary(draftId, 'metadata')
        this.json_writer(metadataTemp, {
          draft_id: draftId,
          generation_record_id: generationRecordId,
          status: 'draft',
        })
        const descriptor = openSync(textTemp, 'w')
        try {
          writeSync(descriptor, text, undefined, 'utf8')
          fsyncSync(descriptor)
        } finally {
          closeSync(descriptor)
        }
        // 发布顺序固定为"先元数据、后正文"：元数据在盘上时正文**必然**也已发布
        // （只要调用方不崩在两步之间——那是下面回滚要处理的），读方据此判断完整性。
        replacePath(metadataTemp, metadataTarget)
        published.push(metadataTarget)
        replacePath(textTemp, target)
        published.push(target)
      } catch (error) {
        // 源实现捕 `BaseException`：Ctrl-C / 取消同样要清理，否则一样留下残留。
        // JS 侧 `finally` 语义等价，故对所有异常统一清理后重抛。
        DraftStore._discardTemporaries([textTemp, metadataTemp])
        // 只回收本事务发布的最终文件：并发的另一个写入者成功保存的草稿，
        // 不属于本次事务，绝不能被这里的清理删掉。
        DraftStore._discardTemporaries(published)
        throw error
      }
    } finally {
      lock.release()
    }
    return target
  }

  /**
   * 删除本事务的临时文件；清理失败**不掩盖**原始异常，只记录残留路径。
   *
   * 清理本身再抛错会把真正的根因（磁盘满、序列化失败…）挤掉，排查时看到的
   * 全是"清理也失败了"。这里吞掉清理期异常，但把路径写到 stderr 供排查。
   *
   * @param {Array<string|null|undefined>} paths - 待删除路径。
   * @returns {void}
   */
  static _discardTemporaries(paths) {
    const leftovers = []
    for (const path of paths) {
      if (path === null || path === undefined) continue
      try {
        if (existsSync(path)) unlinkSync(path)
      } catch {
        leftovers.push(String(path))
      }
    }
    if (leftovers.length > 0) { // pragma: no cover - 只在清理本身也失败时触发
      process.stderr.write(`DRAFT_CLEANUP_LEFTOVER: ${leftovers.join(', ')}\n`)
    }
  }

  /**
   * 读取一份草稿；只有正文与元数据**成对存在**时才成功。
   *
   * @param {string} draftId - 草稿 ID。
   * @returns {LoadedDraft} 元数据字段加上 `text` 正文。
   * @throws {UnsafeDraftId} 草稿 ID 不安全。
   * @throws {DraftIncompleteError} 正文或元数据缺失。
   */
  load(draftId) {
    const { text: target, metadata: metadataTarget } = this.paths(draftId)
    if (!isFile(metadataTarget) || !isFile(target)) {
      throw new DraftIncompleteError(
        `DRAFT_INCOMPLETE: ${draftId}（正文与元数据必须成对存在）`,
      )
    }
    const metadata = parsePythonJson(readUtf8Sig(metadataTarget)).value
    return { ...metadata, text: readUtf8Sig(target) }
  }
}

/**
 * `Path.is_file()`：要求存在**且**是普通文件（目录返回假）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否普通文件。
 */
function isFile(path) {
  try {
    return lstatSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 按 `utf-8-sig` 读取文本（剥 BOM，与 `Path.read_text(encoding="utf-8-sig")` 一致）。
 * @param {string} path - 文件路径。
 * @returns {string} 文本内容。
 */
function readUtf8Sig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export default {
  DraftExistsError,
  DraftIncompleteError,
  DraftStore,
  UnsafeDraftId,
}
