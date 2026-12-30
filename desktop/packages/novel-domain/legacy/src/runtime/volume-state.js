/**
 * 卷末状态包：把**已提交**正文与 memory 的卷末状态导出给设定侧。
 *
 * 为什么必须由创作侧导出、而不是让设定侧去读 memory：所有权不同。创作侧拥有已提交正文与
 * 其运行时状态；设定侧拥有计划与设定。两侧通过**可审阅的状态包**对接，谁也不直接改对方的
 * 文件（方案 9.5）。
 *
 * 三条硬规则：
 *
 * 1. **只从已提交状态导出**：`memory/state/current.md` 的「截至章节」与 `main/` 的章节文件
 *    是唯一的依据。未提交草稿、备选分支和生成器预测**不能**作为"上一卷已发生状态"（T40）。
 * 2. **必须写清依据**：分支、截止章节、每个被读文件的摘要都进包，设定侧据此判断状态包
 *    是否已经失效（正文回滚或分支切换后，旧包必须失效）。
 * 3. **不读时钟**：`exported_at` 由调用方显式传入，保证同一份输入导出逐字节一致。
 *
 * 移植说明：
 *
 * - 源实现是脚本 `runtime/volume_state.py`（`__all__` 见 {@link __all__}）。
 * - `hashlib.sha256` 分块读文件 → `lib/hashing.js` 的 `sha256FileSync`（同为**裸**十六进制）。
 * - `json.dumps(..., ensure_ascii=False, indent=2, sort_keys=True) + "\n"` →
 *   `lib/json.js` 的 `jsonText`；写入走 `lib/fsx.js` 的 `atomicWriteText`
 *   （同目录临时文件 → flush → fsync → 原子替换，与源实现一致）。
 * - 源实现的 `_CUTOFF_RE` / `_CHAPTER_RE` 用 Python `\d`，它按 Unicode 的 `Nd` 匹配
 *   （全角数字也算数字）；本移植用 ASCII `\d`，全角章号不会被识别。
 *
 * @module runtime/volume-state
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join, resolve as pathResolve } from 'node:path'

import { atomicWriteText, jsonText, relativePosix, sha256FileSync } from '../lib/dsh.js'
import { isSafeRelativePath } from '../lib/paths.js'

/**
 * 源实现的 `__all__` 等价清单。
 * @type {string[]}
 */
export const __all__ = [
  'EXPORT_DIRNAME', 'SCHEMA_VERSION', 'STATE_STATUSES', 'build_volume_end_state',
  'export_path', 'load_volume_end_state', 'memory_cutoff', 'validate_volume_end_state',
  'write_volume_end_state',
]

/** 状态包 schema 版本。 */
export const SCHEMA_VERSION = 1

/** 状态包的导出目录（相对项目根，POSIX 形式）。 */
export const EXPORT_DIRNAME = 'memory/exports'

/**
 * 状态包的状态取值。
 * - `committed`  来自正式 memory 与 main/ 正文，可作为 `committed-ending`；
 * - `uncommitted` 来自备选分支或尚未提交的草稿，**不能**当已发生事实；
 * - `planned`    明确是预规划推演，对应 `planned-ending`。
 * @type {readonly string[]}
 */
export const STATE_STATUSES = Object.freeze(['committed', 'uncommitted', 'planned'])

/** 默认分支名。 */
const FALLBACK_BRANCH = 'main'

/** 章号前缀匹配（源实现 `_CHAPTER_RE`，`re.IGNORECASE` → `i` 标志）。 */
const CHAPTER_RE = /^(?:第\s*)?(\d+)\s*(?:章|回|节)?/i

/** 「截至章节」匹配（源实现 `_CUTOFF_RE`）。 */
const CUTOFF_RE = /截至章节\s*[:：]\s*(\d+)/

/**
 * 结构校验失败（源实现的 `ValueError`）。
 *
 * `message` 逐字等于源实现的 `"; ".join(f"{item['code']}: {item['message']}")`，
 * 因此上层既能按 {@link VolumeStateInvalidError#code} 分支，也能照读原文。
 */
export class VolumeStateInvalidError extends Error {
  /**
   * @param {Array<{code: string, path: string, message: string}>} problems - 校验问题清单（非空）。
   */
  constructor(problems) {
    super(problems.map((item) => `${item.code}: ${item.message}`).join('; '))
    this.name = 'VolumeStateInvalidError'
    /** 首个问题的稳定码；源实现里总是 `VOLUME_STATE_INVALID`。 */
    this.code = problems.length > 0 ? problems[0].code : 'VOLUME_STATE_INVALID'
    /** 全部问题的原文原因（首条）。 */
    this.reason = problems.length > 0 ? problems[0].message : ''
    /** 本次抛出的完整问题清单。 */
    this.problems = problems
  }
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
 * `repr(value)` 的等价渲染（诊断文案里的 `{value!r}`）。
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
 * 按 `str.casefold()` 的近似的、稳定的名字排序（`String#toLowerCase`）。
 * @param {string[]} names - 名字数组。
 * @returns {string[]} 排序后的**新**数组。
 */
function sortedByCasefold(names) {
  const lower = (text) => text.toLowerCase()
  return [...names].sort((left, right) => {
    const a = lower(left)
    const b = lower(right)
    if (a < b) return -1
    if (a > b) return 1
    return 0
  })
}

/**
 * Python `os.path.splitext` 的 `stem`（前导点不算扩展名分隔符）。
 * @param {string} name - 文件名。
 * @returns {string} 去扩展名后的名字。
 */
function pyStem(name) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name
  if (name.slice(0, dot).split('').every((character) => character === '.')) return name
  return name.slice(0, dot)
}

/**
 * 文件字节的裸 SHA-256；读不到（源实现的 `OSError`）时返回 `null`。
 * @param {string} path - 文件路径。
 * @returns {string|null} 64 位小写十六进制摘要，或 `null`。
 */
function sha256OrNull(path) {
  try {
    return sha256FileSync(path)
  } catch {
    return null
  }
}

/**
 * 目录判定（不抛异常）。
 * @param {string} path - 目录路径。
 * @returns {boolean} 是目录时为 true。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 以 `utf-8-sig` 语义读取文本（剥掉 BOM）。
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本。
 * @throws {Error} 读取失败时抛出 Node 的 `fs` 错误（源实现是 `OSError`）。
 */
function readUtf8Sig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 从文件名取章号（源实现 `_chapter_number`）。
 * @param {string} name - 文件名。
 * @returns {number|null} 章号；无法识别时为 `null`。
 */
function chapterNumberOf(name) {
  const match = CHAPTER_RE.exec(pyStem(name).trim())
  if (match === null) return null
  return Number(match[1])
}

/**
 * `main/` 下的章节文件索引（源实现 `_chapter_index`）。
 *
 * 与 `Path.glob("*.md")` 一致：**目录名**以 `.md` 结尾也会被收进候选，只是它的摘要读不到
 * （`null`），因此不该指望这里只有文件。
 * @param {string} mainDir - `main/` 目录。
 * @returns {Map<number, {name: string, digest: string|null}>} 章号 → 文件名与摘要；
 *   同名章号只保留排序在前的那个。
 */
function chapterIndex(mainDir) {
  /** @type {Map<number, {name: string, digest: string|null}>} */
  const index = new Map()
  if (!isDirectory(mainDir)) return index
  let names
  try {
    names = readdirSync(mainDir)
  } catch {
    return index
  }
  for (const name of sortedByCasefold(names.filter((item) => item.endsWith('.md')))) {
    const number = chapterNumberOf(name)
    if (number === null || index.has(number)) continue
    index.set(number, { name, digest: sha256OrNull(join(mainDir, name)) })
  }
  return index
}

/**
 * `memory/state/current.md` 声明的「截至章节」；读不到返回 `null`。
 *
 * 为什么不能用"main/ 里最大的章号"兜底成截止点：正文可能已经写了第 11 章，而 memory
 * 只同步到第 10 章——把 11 章当已发生状态会让设定侧继承一个**还没进入记忆**的结局。
 * 两者不一致时如实分别记录，由调用方判断。
 *
 * @param {string} projectRoot - 项目根目录。
 * @returns {number|null} 截至章节，或 `null`。
 * @remarks 只读；不抛异常（源实现吞掉 `OSError` / `UnicodeError`）。
 */
export function memoryCutoff(projectRoot) {
  const path = join(projectRoot, 'memory', 'state', 'current.md')
  let text
  try {
    text = readUtf8Sig(path)
  } catch {
    return null
  }
  const match = CUTOFF_RE.exec(text)
  return match ? Number(match[1]) : null
}

/**
 * 记录本次导出**实际读取**的 memory 文件摘要（用于漂移检测）。
 *
 * `memory/exports/` 自身被排除：否则每次导出都会写进新文件、摘要表随之漂移。
 * @param {string} projectRoot - 项目根目录（已 resolve）。
 * @returns {Record<string, string>} `{相对 POSIX 路径: 摘要}`（按路径 casefold 升序插入）。
 */
function memoryDigests(projectRoot) {
  /** @type {Record<string, string>} */
  const digests = {}
  const memory = join(projectRoot, 'memory')
  if (!isDirectory(memory)) return digests
  /** @type {string[]} */
  const found = []
  const walk = (directory) => {
    let names
    try {
      names = readdirSync(directory)
    } catch {
      return
    }
    for (const name of names) {
      const child = join(directory, name)
      if (name.endsWith('.md')) found.push(child)
      if (isDirectory(child)) walk(child)
    }
  }
  walk(memory)
  const ordered = [...found].sort((left, right) => {
    const a = relativePosix(left, projectRoot).toLowerCase()
    const b = relativePosix(right, projectRoot).toLowerCase()
    if (a < b) return -1
    if (a > b) return 1
    return 0
  })
  for (const path of ordered) {
    const relative = relativePosix(path, projectRoot)
    if (relative.startsWith(EXPORT_DIRNAME + '/')) continue
    const digest = sha256OrNull(path)
    if (digest) digests[relative] = digest
  }
  return digests
}

/**
 * 构造卷末状态包（纯函数 + 只读 IO，**不写任何文件**）。
 *
 * `volume` 必须由调用方给出：从章号反推卷号需要卷纲，那属于设定侧的权威。
 *
 * `branch` 不是 `main` 时状态一律标成 `uncommitted`：备选分支尚未进入正式正文，
 * 把它当"上一卷已发生状态"正是方案 9.5 与 T40 要挡住的错。
 *
 * @param {string} projectRoot - 项目根目录。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {string} options.volume - 卷号（如 `volume-01`）；去空白后不能为空。
 * @param {string} [options.branch='main'] - 来源分支。
 * @param {string|null} [options.exportedAt=null] - 导出时间；**由调用方传入**，内核不读时钟。
 * @param {Record<string, unknown>|null} [options.source=null] - 来源描述；空对象按未提供处理。
 * @returns {Record<string, unknown>} 状态包（snake_case 字段）：`schema_version`、`volume`、
 *   `branch`、`state_status`、`exported_at`、`memory_through`、`main_through`、
 *   `chapter_count`、`chapter_digests`、`memory_digests`、`source`、`notes`。
 * @throws {Error} `必须显式给出卷号（如 volume-01）：从章号反推卷号需要卷纲，属于设定侧权威`
 *   （源实现的裸 `ValueError`）。
 * @remarks 只读项目目录；同一份输入逐字段一致。
 */
export function buildVolumeEndState(projectRoot, options = {}) {
  const volume = options.volume
  const branch = options.branch ?? FALLBACK_BRANCH
  const exportedAt = options.exportedAt ?? options.exported_at ?? null
  const source = options.source ?? null
  const root = pathResolve(projectRoot)
  if (typeof volume !== 'string' || !volume.trim()) {
    throw new Error('必须显式给出卷号（如 volume-01）：从章号反推卷号需要卷纲，属于设定侧权威')
  }
  const volumeToken = volume.trim()
  const index = chapterIndex(join(root, 'main'))
  const memoryThrough = memoryCutoff(root)
  const mainThrough = index.size > 0 ? Math.max(...index.keys()) : null
  const committed = branch === FALLBACK_BRANCH && memoryThrough !== null
  const stateStatus = committed ? 'committed' : 'uncommitted'
  /** @type {Record<string, unknown>} */
  const chapterDigests = {}
  for (const [number, entry] of [...index.entries()].sort((left, right) => left[0] - right[0])) {
    chapterDigests[String(number)] = { file: entry.name, sha256: entry.digest }
  }
  return {
    schema_version: SCHEMA_VERSION,
    volume: volumeToken,
    branch,
    state_status: stateStatus,
    exported_at: exportedAt,
    // 截止章节有两个来源，必须分别记录，不能合并成一个数字。
    memory_through: memoryThrough,
    main_through: mainThrough,
    chapter_count: index.size,
    chapter_digests: chapterDigests,
    memory_digests: memoryDigests(root),
    source: pyTruthy(source) ? { ...source } : { kind: 'maker-memory', root: basename(root) },
    notes: (
      '本包由创作侧从已提交 memory 与 main/ 正文导出；设定侧据此生成本卷角色对象，'
      + '不直接改写创作侧的事实记忆。正文回滚或分支切换后本包即失效。'
    ),
  }
}

/**
 * 结构校验卷末状态包；返回 `[{code, path, message}]`（源实现 `validate_volume_end_state`）。
 *
 * @param {unknown} payload - 待校验的状态包。
 * @returns {Array<{code: string, path: string, message: string}>} 问题清单；空数组表示通过。
 * @remarks 纯函数：不读盘、不抛异常。顶层不是对象时**立即返回**那一条问题。
 */
export function validateVolumeEndState(payload) {
  /** @type {Array<{code: string, path: string, message: string}>} */
  const problems = []
  const bad = (code, locator, message) => {
    problems.push({ code, path: locator, message })
  }
  if (!isMapping(payload)) {
    bad('VOLUME_STATE_INVALID', '卷末状态包', '顶层必须是对象')
    return problems
  }
  if (payload.schema_version !== SCHEMA_VERSION) {
    bad('VOLUME_STATE_INVALID', 'schema_version',
      `schema_version 必须为 ${SCHEMA_VERSION}：${pyRepr(payload.schema_version)}`)
  }
  if (!(typeof payload.volume === 'string' && payload.volume.trim())) {
    bad('VOLUME_STATE_INVALID', 'volume', '缺少卷号')
  }
  if (!(typeof payload.branch === 'string' && payload.branch.trim())) {
    bad('VOLUME_STATE_INVALID', 'branch',
      '必须写明来源分支：分支切换后旧包要能被判定失效')
  }
  if (!STATE_STATUSES.includes(payload.state_status)) {
    bad('VOLUME_STATE_INVALID', 'state_status',
      `state_status 必须是 ${STATE_STATUSES.join(' / ')}：${pyRepr(payload.state_status)}`)
  }
  for (const key of ['memory_through', 'main_through']) {
    const value = payload[key]
    if (value === null || value === undefined) continue
    if (typeof value === 'boolean' || !Number.isInteger(value) || value < 0) {
      bad('VOLUME_STATE_INVALID', key, `${key} 必须是非负整数或 null：${pyRepr(value)}`)
    }
  }
  const digests = payload.memory_digests
  if (!isMapping(digests) || Object.keys(digests).length === 0) {
    bad('VOLUME_STATE_INVALID', 'memory_digests',
      '必须记录本次导出实际读取的 memory 文件摘要，否则无法判断状态包是否已过期')
  }
  return problems
}

/**
 * 状态包的目标路径（源实现 `export_path`）：`<root>/memory/exports/<volume>-end-state.json`。
 *
 * **只算路径，不校验**：`--volume` 的合法性由 {@link writeVolumeEndState} 在写入前判定，
 * 只读计划路径只把它当回显字符串用（见 `commands/export-volume-end-state.js`），
 * 在那里抛会改变"计划命令永远 exitCode 0"的既有行为。
 *
 * @param {string} projectRoot - 项目根目录。
 * @param {string} volume - 卷号。
 * @returns {string} 目标路径。
 */
export function exportPath(projectRoot, volume) {
  return join(projectRoot, EXPORT_DIRNAME, `${volume}-end-state.json`)
}

/**
 * 把状态包写成确定性 JSON（原子替换）；只写创作侧自己的 `memory/exports/`。
 *
 * @param {string} projectRoot - 项目根目录。
 * @param {Record<string, unknown>} payload - 状态包；先校验，**不合法就一个字节也不写**。
 * @returns {string} 落盘路径（{@link exportPath} 的结果）。
 * @throws {VolumeStateInvalidError} 结构校验失败；`message` 为源实现的
 *   `"; ".join(f"{code}: {message}")`，`code` 为 `VOLUME_STATE_INVALID`。
 * @throws {Error} 写入失败时由 `atomicWriteText` 抛 `WRITE_FAILED`。
 * @remarks 副作用：创建 `memory/exports/` 并原子替换目标文件。
 *   文本口径 = `json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True) + "\n"`。
 */
export function writeVolumeEndState(projectRoot, payload) {
  const problems = validateVolumeEndState(payload)
  if (problems.length > 0) {
    throw new VolumeStateInvalidError(problems)
  }
  // `validateVolumeEndState` 只要求 `volume` 是**非空字符串**——那是对的，它是结构
  // 校验，不是路径校验。但 `exportPath` 把这个字符串当成 `<root>/memory/exports/` 下
  // 的一个路径分量拼进去，于是 `--volume ../../../pwned` 会被 `path.join` 老实归一化到
  // **项目根之外**，`atomicWriteText` 再把 `memory/exports/` 建到那里并写出状态包：
  // 一次 schema 完全合法的写入落到库外。判据复用 `lib/paths.js` 的
  // {@link isSafeRelativePath}（本包唯一一套路径分量规则），错误沿用本模块既有的
  // `VolumeStateInvalidError`，所以调用方不需要认识新的错误类型。
  const volume = String(payload.volume)
  if (volume.includes('/') || volume.includes('\\') || !isSafeRelativePath(volume)) {
    throw new VolumeStateInvalidError([{
      code: 'VOLUME_STATE_INVALID',
      path: 'volume',
      message: `卷号必须是单一安全的目录名（不得为空、不得含分隔符 / 盘符 / 上跳 / . 分量 / NTFS 数据流冒号 / Windows 设备名）：${pyRepr(payload.volume)}`,
    }])
  }
  const target = exportPath(projectRoot, volume)
  return atomicWriteText(target, jsonText(payload))
}

/**
 * 读取状态包；结构不合法时抛 {@link VolumeStateInvalidError}（不返回半份数据）。
 *
 * @param {string} path - 状态包路径。
 * @returns {Record<string, unknown>} 状态包的**独立副本**。
 * @throws {VolumeStateInvalidError} 结构校验失败。
 * @throws {Error} 文件读不到或 JSON 无法解析（源实现的 `OSError` / `JSONDecodeError`）。
 * @remarks 读取按 `utf-8-sig` 解码（剥 BOM），与源实现一致。
 */
export function loadVolumeEndState(path) {
  const payload = JSON.parse(readUtf8Sig(path))
  const problems = validateVolumeEndState(payload)
  if (problems.length > 0) {
    throw new VolumeStateInvalidError(problems)
  }
  return { ...payload }
}
