/**
 * M6 候选正文记录。
 *
 * 候选是独立的、尚未进入正式正文或 memory 的生成结果。模块只管理
 * `.novel-runtime/candidates` 下的 JSON 记录，并将显式选择单独记录。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/candidates.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）：
 *
 * - `Path` 用绝对路径字符串 + `node:path` 复刻；`Path.relative_to` 的越界检查改用
 *   `node:path.relative` 判定（以 `..` 开头即越界），与源实现"解析后必须仍在候选
 *   目录内"的语义一致。
 * - `tempfile.NamedTemporaryFile(dir=..., prefix=f".{name}.", suffix=".tmp")` 用同目录
 *   随机名临时文件复刻（随机段来自 `node:crypto`）。
 * - `json.dump(payload, handle, ensure_ascii=False, indent=2, sort_keys=True)` + `"\n"`
 *   用 `jsonDumps(payload, { indent: '  ', sortKeys: true, trailingNewline: true })` 复刻；
 *   `os.replace` → `rename`，Windows 上覆盖前先 `unlink`（与 `lib/fsx.js` 一致）。
 * - `uuid.uuid4().hex` 用 `randomUUID().replace(/-/g, '')` 复刻（32 位小写十六进制）。
 * - `copy.deepcopy` 用 {@link deepCopy}（JSON 形状）近似；`repr` 用 {@link pyRepr} 近似。
 * - `difflib.SequenceMatcher(a, b, autojunk=False).get_opcodes()` 用本文件内的
 *   {@link sequenceOpcodes} 复刻：最长匹配块递归 + 块间区间归并，`equal`/`replace`/
 *   `delete`/`insert` 的标签与区间与源实现一致（区块选择按 difflib 的同一顺序规则）。
 * - `checkpoints` 的 `find_longest_match` 用的是"i 相等时取更小的 j"这一确定性规则，
 *   本实现在歧义（长度相同）时同样取最小的 `i`、再取最小的 `j`。
 * - JS 没有多重继承：`CandidateNotFound` / `UnsafeCandidateId` 直接继承 `CandidateError`
 *   （Python 侧还分别继承 `FileNotFoundError` / `ValueError`）；`FileExistsError` 也只能
 *   用自定义类 {@link CandidateFileExists} 近似（名字与文案照抄）。
 *
 * @module runtime/candidates
 */

import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, relative as pathRelative, resolve as pathResolve } from 'node:path'
import { realpathSync } from 'node:fs'

import { jsonDumps } from '../lib/dsh.js'
import { sha256Text as sha256_text } from './hashing.js'

export { sha256_text, sha256_text as sha256Text }

/** 源实现的公开名清单。 */
export const __all__ = [
  'CandidateError', 'CandidateNotFound', 'CandidateStore', 'UnsafeCandidateId',
  'create_candidate', 'select_candidate', 'sha256_text',
]

/** 候选操作失败。 */
export class CandidateError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   * @param {{cause?: unknown}} [options] - 可选的底层错误（对应 Python 的 `raise ... from exc`）。
   */
  constructor(message, options) {
    super(message)
    this.name = 'CandidateError'
    this.code = 'CandidateError'
    if (options !== undefined && options.cause !== undefined) this.cause = options.cause
  }
}

/** 候选 ID 不存在。 */
export class CandidateNotFound extends CandidateError {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现，形如 `候选不存在：<id>`）。
   * @param {{cause?: unknown}} [options] - 可选的底层错误。
   */
  constructor(message, options) {
    super(message, options)
    this.name = 'CandidateNotFound'
  }
}

/** 候选 ID 不是安全的单一文件名。 */
export class UnsafeCandidateId extends CandidateError {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现，形如 `不安全的候选 ID：<repr>`）。
   * @param {{cause?: unknown}} [options] - 可选的底层错误。
   */
  constructor(message, options) {
    super(message, options)
    this.name = 'UnsafeCandidateId'
  }
}

/**
 * 同 ID 的候选已经存在。
 *
 * 源实现抛的是内置 `FileExistsError(f"候选已存在：{id}")`；JS 没有对应内置类，
 * 这里用同名类复刻（`name` 为 `FileExistsError`，`code` 为 `EEXIST`）。
 */
export class CandidateFileExists extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'FileExistsError'
    this.code = 'EEXIST'
  }
}

/** 合法的候选 ID：单个文件名，不允许路径分隔符（正则逐字照抄源实现）。 */
const _SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * 候选记录的落盘形状。
 * @typedef {object} CandidateRecord
 * @property {number} schema_version - 记录版本，恒为 `1`。
 * @property {string} candidate_id - 候选 ID。
 * @property {number} chapter - 章号。
 * @property {string} design_id - 设计文档 ID。
 * @property {string} text - 候选正文。
 * @property {string} content_hash - 正文摘要（`runtime/hashing.js` 的 `sha256_text`，带 `sha256:` 前缀）。
 * @property {Record<string, unknown>} metadata - 调用方附加的元数据（深拷贝）。
 * @property {string} status - 恒为 `"available"`。
 */

/**
 * 显式选择记录的落盘形状。
 * @typedef {object} SelectionRecord
 * @property {number} schema_version - 恒为 `1`。
 * @property {string} candidate_id - 被选中的候选 ID。
 */

/**
 * 一个 opcode：`tag` 与两个半开区间。
 * @typedef {object} Opcode
 * @property {'equal'|'replace'|'delete'|'insert'} tag - 差异类型。
 * @property {number} i1 - 左侧起点（含）。
 * @property {number} i2 - 左侧终点（不含）。
 * @property {number} j1 - 右侧起点（含）。
 * @property {number} j2 - 右侧终点（不含）。
 */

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
 * `Path.is_file()`。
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
 * `repr()` 的常用子集（仅用于诊断文案里的取值回显）。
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
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是否可当作映射。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 校验候选 ID 是安全的单一文件名。
 * @param {unknown} value - 候选 ID。
 * @returns {string} 原样返回的 ID。
 * @throws {UnsafeCandidateId} 不是字符串或不匹配安全 ID 正则。
 */
function safeId(value) {
  if (typeof value !== 'string' || !_SAFE_ID.test(value)) {
    throw new UnsafeCandidateId(`不安全的候选 ID：${pyRepr(value)}`)
  }
  return value
}

/**
 * 原子写 JSON（2 空格缩进、键排序、单个尾随换行）。
 *
 * 与源实现一致：目标父目录会被创建；目标是符号链接时**拒绝写入**；先把完整内容
 * 写进同目录临时文件并 fsync，再原子替换；无论成败都清理临时文件。
 *
 * @param {string} path - 目标文件路径。
 * @param {Record<string, unknown>} payload - 序列化内容。
 * @returns {void}
 * @throws {CandidateError} 目标是符号链接（`拒绝写入符号链接：<path>`）。
 * @throws {Error} 写入或替换失败（临时文件已清理）。
 */
function atomicWriteJson(path, payload) {
  mkdirSync(dirname(path), { recursive: true })
  if (isSymlink(path)) {
    throw new CandidateError(`拒绝写入符号链接：${path}`)
  }
  const tempPath = join(dirname(path), `.${basename(path)}.${randomUUID().replace(/-/g, '')}.tmp`)
  try {
    const descriptor = openSync(tempPath, 'w')
    try {
      writeSync(
        descriptor,
        jsonDumps(payload, { indent: '  ', sortKeys: true, trailingNewline: true }),
        undefined,
        'utf8',
      )
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    // 不先 unlink：rename 本身就是原子替换（Windows 走
    // MoveFileEx + MOVEFILE_REPLACE_EXISTING，POSIX 走 rename(2)）。
    // 先删后改名会让「失败时目标仍是旧内容」这条保证失效。
    renameSync(tempPath, path)
  } finally {
    if (existsSync(tempPath)) {
      try {
        unlinkSync(tempPath)
      } catch {
        // 临时文件清理失败不能掩盖写入失败。
      }
    }
  }
}

/**
 * `str.splitlines()` 的等价：按 `\n`、`\r\n`、`\r`、`\v`、`\f`、`\x1c`-`\x1e`、
 * `\x85`、`\u2028`、`\u2029` 切分，行尾**不**保留。
 *
 * `str.splitlines()` 不留"行尾换行符造成的空尾行"（`"a\n"` → `["a"]`），
 * 而 `String.split` 会留下，因此末尾的空元素必须去掉；空串给出空数组
 * （Python `"".splitlines()` 也是 `[]`）。
 *
 * @param {string} text - 文本。
 * @returns {string[]} 行数组。
 */
function splitLines(text) {
  if (text === '') return []
  const parts = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (parts[parts.length - 1] === '') parts.pop()
  return parts
}

/**
 * 找出 `left[loid:hi]` 与 `right[loj:hj]` 的**最长匹配块**。
 *
 * 复刻 `difflib.SequenceMatcher.find_longest_match` 的主体：按 `j` 递增扫描，
 * 维护"以 `j-1` 结尾的匹配长度"表；长度严格更大时更新结果，
 * 于是并列时保留**最小 `i`、再最小 `j`** 的那个块（与源实现同一顺序规则）。
 *
 * @param {string[]} left - 左侧序列。
 * @param {string[]} right - 右侧序列。
 * @param {number} loI - 左侧子区间起点。
 * @param {number} hiI - 左侧子区间终点。
 * @param {number} loJ - 右侧子区间起点。
 * @param {number} hjJ - 右侧子区间终点。
 * @returns {{i: number, j: number, size: number}} 匹配块；没有匹配时为 `{i: loI, j: loJ, size: 0}`。
 */
function findLongestMatch(left, right, loI, hiI, loJ, hjJ) {
  let bestI = loI
  let bestJ = loJ
  let bestSize = 0
  /** @type {Map<number, number>} `j` → 以该位置结尾的匹配长度。 */
  let previous = new Map()
  for (let i = loI; i < hiI; i += 1) {
    const current = new Map()
    const item = left[i]
    for (let j = loJ; j < hjJ; j += 1) {
      if (right[j] === item) {
        const size = (previous.get(j - 1) ?? 0) + 1
        current.set(j, size)
        if (size > bestSize) {
          bestI = i - size + 1
          bestJ = j - size + 1
          bestSize = size
        }
      }
    }
    previous = current
  }
  return { i: bestI, j: bestJ, size: bestSize }
}

/**
 * 收集匹配块（`difflib.SequenceMatcher.get_matching_blocks` 的等价实现）。
 *
 * 用显式待办栈替代源实现的递归 + `matching_blocks` 缓存：后进先出的顺序与递归的
 * 左侧优先一致，因此结果序列相同。零长块被跳过，末尾追加终止块 `(len(a), len(b), 0)`。
 *
 * @param {string[]} left - 左侧序列。
 * @param {string[]} right - 右侧序列。
 * @returns {Array<{i: number, j: number, size: number}>} 按位置递增的匹配块（含终止块）。
 */
function matchingBlocks(left, right) {
  const cache = new Map()
  const blocks = []
  const pending = [[0, left.length, 0, right.length]]
  while (pending.length > 0) {
    const [loI, hiI, loJ, hjJ] = pending.pop()
    const key = `${loI},${hiI},${loJ},${hjJ}`
    let match = cache.get(key)
    if (match === undefined) {
      match = findLongestMatch(left, right, loI, hiI, loJ, hjJ)
      cache.set(key, match)
    }
    if (match.size > 0) {
      // 右侧子区间先入栈（后出），保证左侧子区间先被处理：与源实现的递归顺序一致。
      pending.push([match.i + match.size, hiI, match.j + match.size, hjJ])
      pending.push([loI, match.i, loJ, match.j])
      blocks.push(match)
    }
  }
  blocks.sort((a, b) => (a.i - b.i) || (a.j - b.j))
  blocks.push({ i: left.length, j: right.length, size: 0 })
  return blocks
}

/**
 * 把最长匹配块转换成 opcode 列表（`difflib.SequenceMatcher.get_opcodes` 的等价实现）。
 *
 * 两个相邻匹配块之间的差集按"有删有插 → `replace`、只删 → `delete`、只插 → `insert`"
 * 归成一个 opcode；游标前进时用"下一块的起点"作上界，并在两个序列各自剩下元素的
 * 首元素中选择较小者所在的一侧前进（字典序比较，与源实现的朴素匹配一致）。
 *
 * @param {string[]} left - 左侧序列。
 * @param {string[]} right - 右侧序列。
 * @returns {Opcode[]} opcode 列表（无差异时只有单个 `equal`）。
 */
function sequenceOpcodes(left, right) {
  const blocks = matchingBlocks(left, right)
  const opcodes = []
  let i = 0
  let j = 0
  for (const block of blocks) {
    // 走到本块起点之前，两个序列各自成一段"没有匹配"的区间：
    // 有删有插 → replace、只删 → delete、只插 → insert。
    const gapI = block.i
    const gapJ = block.j
    let tag = ''
    if (i < gapI && j < gapJ) tag = 'replace'
    else if (i < gapI) tag = 'delete'
    else if (j < gapJ) tag = 'insert'
    if (tag !== '') opcodes.push({ tag, i1: i, i2: gapI, j1: j, j2: gapJ })
    const size = block.size
    if (size > 0) {
      opcodes.push({ tag: 'equal', i1: gapI, i2: gapI + size, j1: gapJ, j2: gapJ + size })
      i = gapI + size
      j = gapJ + size
    } else {
      i = gapI
      j = gapJ
    }
  }
  // 收尾：最后一块之后的剩余元素归成一个 opcode。
  if (i < left.length && j < right.length) {
    opcodes.push({ tag: 'replace', i1: i, i2: left.length, j1: j, j2: right.length })
  } else if (i < left.length) {
    opcodes.push({ tag: 'delete', i1: i, i2: left.length, j1: j, j2: right.length })
  } else if (j < right.length) {
    opcodes.push({ tag: 'insert', i1: i, i2: left.length, j1: j, j2: right.length })
  }
  return opcodes
}

/**
 * 在项目运行时目录中保存候选和显式选择。
 */
export class CandidateStore {
  /**
   * @param {string} projectRoot - 项目根目录（构造时即创建候选目录）。
   */
  constructor(projectRoot) {
    /** 项目根目录（绝对、已解析）。 */
    this.project_root = resolvePath(projectRoot)
    /** 候选目录。 */
    this.directory = join(this.project_root, '.novel-runtime', 'candidates')
    /** 显式选择记录路径。 */
    this.selection_path = join(this.directory, 'selection.json')
    mkdirSync(this.directory, { recursive: true })
  }

  /**
   * 候选记录的最终路径（解析后必须仍在候选目录内）。
   * @param {string} candidateId - 候选 ID。
   * @returns {string} 记录文件路径。
   * @throws {UnsafeCandidateId} ID 不是安全的单一文件名，或解析后越出候选目录。
   */
  _path(candidateId) {
    const safe = safeId(candidateId)
    const directory = resolvePath(this.directory)
    const path = resolvePath(join(directory, `${safe}.json`))
    const relative = pathRelative(directory, path)
    if (relative === '' || relative.startsWith('..') || pathResolve(relative) === relative) {
      throw new UnsafeCandidateId(candidateId)
    }
    return path
  }

  /**
   * 新建一个候选记录。
   *
   * @param {number} chapter - 章号，必须是正整数。
   * @param {string} designId - 设计文档 ID，不能为空（只含空白也算空）。
   * @param {string} text - 候选正文。
   * @param {object} [options] - 可选参数（snake_case 拼写同样接受）。
   * @param {string|null} [options.candidate_id] - 候选 ID；缺省时生成 `cand-<32 位十六进制>`。
   * @param {Record<string, unknown>|null} [options.metadata] - 附加元数据（深拷贝后落盘）。
   * @returns {CandidateRecord} 落盘记录的**独立副本**。
   * @throws {Error} `chapter 必须是正整数` / `design_id 不能为空`。
   * @throws {TypeError} `text 必须是字符串`。
   * @throws {UnsafeCandidateId} 候选 ID 不安全。
   * @throws {CandidateFileExists} `候选已存在：<id>`。
   * @throws {CandidateError} 目标路径是符号链接。
   */
  create(chapter, designId, text, options = {}) {
    if (!Number.isInteger(chapter) || chapter < 1) {
      throw new Error('chapter 必须是正整数')
    }
    if (typeof designId !== 'string' || designId.trim() === '') {
      throw new Error('design_id 不能为空')
    }
    if (typeof text !== 'string') {
      throw new TypeError('text 必须是字符串')
    }
    const requested = options.candidate_id ?? options.candidateId ?? null
    const candidateId = safeId(requested || `cand-${randomUUID().replace(/-/g, '')}`)
    const path = this._path(candidateId)
    if (existsSync(path)) {
      throw new CandidateFileExists(`候选已存在：${candidateId}`)
    }
    const metadata = options.metadata ?? null
    const record = {
      schema_version: 1,
      candidate_id: candidateId,
      chapter,
      design_id: designId,
      text,
      content_hash: sha256_text(text),
      metadata: deepCopy(isMapping(metadata) ? metadata : {}),
      status: 'available',
    }
    atomicWriteJson(path, record)
    return deepCopy(record)
  }

  /**
   * 读取一个候选记录。
   * @param {string} candidateId - 候选 ID。
   * @returns {CandidateRecord} 记录。
   * @throws {CandidateNotFound} 记录不存在、是符号链接或不是普通文件（`候选不存在：<id>`）。
   * @throws {CandidateError} 记录无法解析（`候选记录损坏：<id>`）或 ID 不一致
   *   （`候选记录 ID 不一致：<id>`）。
   */
  get(candidateId) {
    const path = this._path(candidateId)
    if (!isFile(path) || isSymlink(path)) {
      throw new CandidateNotFound(`候选不存在：${candidateId}`)
    }
    let record
    try {
      record = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      throw new CandidateError(`候选记录损坏：${candidateId}`, { cause: error })
    }
    if (record.candidate_id !== candidateId) {
      throw new CandidateError(`候选记录 ID 不一致：${candidateId}`)
    }
    return record
  }

  /**
   * 按文件名排序遍历全部候选（跳过 `selection.json`）。
   *
   * 与源实现一致：排序按文件名（即 ID 字典序），并且在遍历时**即时**读取每条记录，
   * 因此遍历期间新增/损坏的记录会体现在结果里（抛错）。
   *
   * @returns {Generator<CandidateRecord>} 惰性生成器。
   * @throws {CandidateNotFound} 列举到的记录已消失。
   * @throws {CandidateError} 列举到的记录损坏。
   */
  * list() {
    const names = readdirSync(this.directory).filter((name) => name.endsWith('.json')).sort()
    for (const name of names) {
      if (name === basename(this.selection_path)) continue
      yield this.get(name.slice(0, -'.json'.length))
    }
  }

  /**
   * 显式选择一个候选，并把选择单独记一份。
   * @param {string} candidateId - 候选 ID。
   * @returns {CandidateRecord} 被选中的候选记录。
   * @throws {CandidateNotFound} 候选不存在。
   * @throws {CandidateError} 候选记录损坏/ID 不一致，或选择记录写入失败。
   */
  select(candidateId) {
    const record = this.get(candidateId)
    atomicWriteJson(this.selection_path, {
      schema_version: 1,
      candidate_id: record.candidate_id,
    })
    return record
  }

  /**
   * 读取当前被显式选择的候选。
   * @returns {CandidateRecord|null} 候选记录；没有选择记录时返回 `null`。
   * @throws {CandidateError} `候选选择记录损坏` 当选择文件不可读、不可解析或缺少
   *   `candidate_id` 字段（`candidate_id` 也会交给 {@link CandidateStore#get} 再校验）。
   */
  selected() {
    if (!isFile(this.selection_path) || isSymlink(this.selection_path)) return null
    let candidateId
    try {
      const selection = JSON.parse(readFileSync(this.selection_path, 'utf8'))
      candidateId = selection.candidate_id
      if (typeof candidateId !== 'string') throw new TypeError('candidate_id 必须是字符串')
    } catch (error) {
      throw new CandidateError('候选选择记录损坏', { cause: error })
    }
    return this.get(candidateId)
  }

  /**
   * 逐行比较两个候选的正文。
   *
   * @param {Record<string, unknown>} left - 左侧候选记录。
   * @param {Record<string, unknown>} right - 右侧候选记录。
   * @returns {{left_candidate_id: unknown, right_candidate_id: unknown, changed: boolean,
   *   changes: Array<{kind: 'replace'|'delete'|'insert', left: string[], right: string[]}>}}
   *   差异报告；`changes` 只含非 `equal` 段。`text` 缺失时按空串处理。
   */
  static difference(left, right) {
    const leftLines = splitLines(pyText(left.text))
    const rightLines = splitLines(pyText(right.text))
    const changes = []
    for (const opcode of sequenceOpcodes(leftLines, rightLines)) {
      if (opcode.tag !== 'equal') {
        changes.push({
          kind: opcode.tag,
          left: leftLines.slice(opcode.i1, opcode.i2),
          right: rightLines.slice(opcode.j1, opcode.j2),
        })
      }
    }
    return {
      left_candidate_id: left.candidate_id,
      right_candidate_id: right.candidate_id,
      changed: changes.length > 0,
      changes,
    }
  }
}

/**
 * `str(value)` 的等价渲染（源实现对缺省 `text` 用 `""`，故 `None` 渲染为空串）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
 */
function pyText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  return typeof value === 'object' ? pyRepr(value) : String(value)
}

/**
 * 新建一个候选（源实现 `create_candidate` 的逐字对应）。
 * @param {string} projectRoot - 项目根目录。
 * @param {number} chapter - 章号。
 * @param {string} designId - 设计文档 ID。
 * @param {string} text - 候选正文。
 * @param {Record<string, unknown>} [options] - 其余关键字参数（`candidate_id` / `metadata`）。
 * @returns {CandidateRecord} 落盘记录的副本。
 */
export function create_candidate(projectRoot, chapter, designId, text, options = {}) {
  return new CandidateStore(projectRoot).create(chapter, designId, text, options)
}

/**
 * 显式选择一个候选（源实现 `select_candidate` 的逐字对应）。
 * @param {string} projectRoot - 项目根目录。
 * @param {string} candidateId - 候选 ID。
 * @returns {CandidateRecord} 被选中的候选记录。
 */
export function select_candidate(projectRoot, candidateId) {
  return new CandidateStore(projectRoot).select(candidateId)
}

export default {
  CandidateError,
  CandidateFileExists,
  CandidateNotFound,
  CandidateStore,
  UnsafeCandidateId,
  create_candidate,
  select_candidate,
  sha256_text,
}
