/**
 * 按来源清单核验 story-bible/_sources，检查路径、大小和 SHA-256。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/sources.py`。
 *
 * 两条调用链共用本模块：
 *
 * - `verifySources` 只**报告**问题，返回 `{code, path, message}` 列表，不抛异常；
 *   调用方（`commands/verify-sources.js`）按码决定退出码。
 * - `generateManifest` / `writeManifest` **拒绝**不安全的情形，抛 {@link ManifestError}。
 *
 * 落盘格式与 Python 一致：`json.dumps(v, ensure_ascii=False, indent=2) + "\n"`——
 * 注意源实现**没有** `sort_keys=True`，因此键序是插入序（version / root /
 * source_root / files），与 `lib/json.js` 的 `jsonText`（按键排序）不同。
 *
 * @module story-bible/sources
 */

import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, win32 as winPath } from 'node:path'

import { atomicWriteText } from '../lib/fsx.js'
import { sha256FileSync } from '../lib/hashing.js'
import { dumps, parse } from '../lib/python-json.js'
import { hasReparseComponent, isReparsePoint } from '../lib/paths.js'

/** 合法的 SHA-256 十六进制字样（源 `HASH_RE`）。 */
const HASH_RE = /^[0-9a-fA-F]{64}$/

/** "来源清单路径是绝对路径"的第二条规则：形如 `C:/x` 的盘符写法。 */
const DRIVE_RE = /^[A-Za-z]:\//

/**
 * 来源清单的一个条目。
 * @typedef {object} ManifestEntry
 * @property {string} path - `_sources` 内的规范化相对路径（`/` 分隔）。
 * @property {number} size - 文件字节数。
 * @property {string} sha256 - 小写十六进制 SHA-256。
 */

/**
 * 一份来源清单。
 * @typedef {object} Manifest
 * @property {number} version - 清单版本，源实现只写 1 或 2。
 * @property {string} root - 固定为 `"story-bible"`。
 * @property {string} source_root - 固定为 `"_sources"`。
 * @property {ManifestEntry[]} files - 按 `(路径 casefold, 路径)` 升序排列的条目。
 */

/**
 * 一条来源诊断。
 * @typedef {object} SourceIssue
 * @property {string} code - 稳定诊断码，例如 `SOURCE_HASH_MISMATCH`。
 * @property {string} path - 出问题的相对路径（或绝对路径，视诊断而定）。
 * @property {string} message - 中文原因说明。
 */

/**
 * 来源清单无法安全生成时抛出的错误。
 *
 * 源实现是 `class ManifestError(Exception)`；这里保持可 `instanceof` 判定的独立类型，
 * `message` 就是那句中文说明（源实现没有加稳定码前缀），`name` 为 `ManifestError`。
 */
export class ManifestError extends Error {
  /**
   * @param {string} message - 中文原因，与源实现的 f-string 逐字一致。
   */
  constructor(message) {
    super(message)
    this.name = 'ManifestError'
  }
}

/**
 * 构造一条来源诊断。
 * @param {string} code - 稳定诊断码。
 * @param {string} path - 相关路径。
 * @param {string} message - 中文原因。
 * @returns {SourceIssue} 诊断对象。
 */
function issue(code, path, message) {
  return { code, path, message }
}

/**
 * 文件字节的 SHA-256（源 `hashing.sha256(path)`）。
 *
 * 与源实现同为**同步**读取，因此 `verifySources` / `generateManifest` 也是同步函数。
 * @param {string} path - 文件路径。
 * @returns {string} 小写十六进制摘要。
 */
export function sha256(path) {
  return sha256FileSync(path)
}

/**
 * 把 `_sources` 下的 POSIX 相对路径拼到根目录上。
 *
 * 清单里的路径一律是 `/` 分隔，而 Windows 的 `path.join` 会把它原样保留成混合分隔符
 * 写法，所以这里显式逐段拼接。
 * @param {string} root - 绝对根目录。
 * @param {string} relative - `/` 分隔的相对路径。
 * @returns {string} 平台形式的绝对路径。
 */
function joinRelative(root, relative) {
  return winPath.join(root, ...relative.split('/'))
}

/**
 * 近似 Python `Path.resolve()`：先解析已存在的最近祖先，再拼回剩余分量。
 *
 * Python 的 `Path.resolve()` 会跟随符号链接，`node:path` 的 `resolve` 不会。
 * 差别只在"叶子还不存在"时体现（指向不存在的 story-bible 的报错路径），此时逐级
 * 上溯到第一个存在的祖先再取真实路径，与 Python 的结果一致。
 * @param {string} candidate - 待解析路径（可含 `/` 分隔的尾巴）。
 * @returns {string} 解析后的绝对路径。
 */
function resolveWithLinks(candidate) {
  const absolute = winPath.isAbsolute(candidate) ? winPath.normalize(candidate) : winPath.resolve(candidate)
  if (pathExists(absolute)) return winPath.resolve(realPathOr(absolute))
  const tail = []
  let current = absolute
  for (;;) {
    const parent = winPath.dirname(current)
    if (parent === current) break
    tail.unshift(winPath.basename(current))
    current = parent
    if (pathExists(current)) return winPath.resolve(realPathOr(current), ...tail)
  }
  return winPath.resolve(absolute)
}

/**
 * `realpathSync` 的宽松版本：失败时返回原路径。
 *
 * Python 的 `Path.resolve()`（`strict=False`）在无法解析链接时退回原路径而不抛异常。
 * @param {string} candidate - 已存在的路径。
 * @returns {string} 解析后的路径或原路径。
 */
function realPathOr(candidate) {
  try {
    return realpathSync(candidate)
  } catch {
    return candidate
  }
}

/**
 * 该路径是否是普通文件（`Path.is_file()` 语义：跟随链接、失败即为假）。
 * @param {string} candidate - 待检查路径。
 * @returns {boolean} true 表示是普通文件。
 */
function isFile(candidate) {
  try {
    return statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * 该路径是否是目录（`Path.is_dir()` 语义：跟随链接、失败即为假）。
 * @param {string} candidate - 待检查路径。
 * @returns {boolean} true 表示是目录。
 */
function isDirectory(candidate) {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

/**
 * 该路径是否存在（`Path.exists()` 语义：跟随链接、失败即为假）。
 * @param {string} candidate - 待检查路径。
 * @returns {boolean} true 表示存在。
 */
function pathExists(candidate) {
  try {
    statSync(candidate)
    return true
  } catch {
    return false
  }
}

/**
 * 递归枚举目录下的文件（对应 `Path.rglob("*")` 里 `is_file()` 为真的那一批）。
 *
 * **不跟随符号链接目录**：Python 3.13+ 的 `rglob` 明确"除非迭代到符号链接本身，
 * 否则不递归进入符号链接目录"。`node:fs` 的 `readdirSync({recursive: true})`
 * 会跟随并可能死循环，所以这里手写一遍。
 * @param {string} root - 起始目录。
 * @returns {string[]} 绝对文件路径（未排序）。
 */
function walkFiles(root) {
  const found = []
  const stack = [root]
  while (stack.length > 0) {
    const current = /** @type {string} */ (stack.pop())
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(child)
        continue
      }
      if (isFile(child)) found.push(child)
    }
  }
  return found
}

/**
 * 源实现里那两处排序键：先按 `casefold()` 路径，再按原样路径。
 * @param {string} left - 相对路径。
 * @param {string} right - 相对路径。
 * @returns {number} 负 / 零 / 正。
 */
function compareSourcePaths(left, right) {
  const foldedLeft = left.toLowerCase()
  const foldedRight = right.toLowerCase()
  if (foldedLeft < foldedRight) return -1
  if (foldedLeft > foldedRight) return 1
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * 是否为普通对象（对应 Python 的 `isinstance(x, dict)`）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} true 表示是对象字面量。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 是否为 Python 意义上的 `int`。
 *
 * 源实现用 `isinstance(item["size"], int)` 判定，而 JS 只有一个 number 类型，
 * 因此用 `Number.isInteger` 近似：`1.0` 在 Python 侧会落到 `MANIFEST_SIZE_INVALID`，
 * 在 JS 侧被接受（`1.0` 与 `1` 不可区分）。见模块报告的已知差异。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} true 表示整数值。
 */
function isInteger(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

/**
 * 路径是否位于根之内（源模块的 `resolve_inside`）。
 * @param {string} candidate - 待测路径（已解析）。
 * @param {string} root - 根目录（已解析）。
 * @returns {boolean} true 表示在根内。
 */
function isInside(candidate, root) {
  const relative = winPath.relative(root, candidate)
  if (relative === '') return true
  if (winPath.isAbsolute(relative)) return false
  return relative.split(winPath.sep)[0] !== '..'
}

/**
 * 相对根的 POSIX 路径；不在根内时返回 `null`。
 * @param {string} candidate - 绝对路径。
 * @param {string} root - 绝对根目录。
 * @returns {string|null} `/` 分隔的相对路径，或 `null`。
 */
function relativePosixOf(candidate, root) {
  const relative = winPath.relative(root, candidate)
  if (relative === '') return ''
  if (winPath.isAbsolute(relative) || relative.split(winPath.sep)[0] === '..') return null
  return relative.split(winPath.sep).join('/')
}

/**
 * 把抛出的值渲染成 Python `str(exception)` 的形状。
 * @param {unknown} error - 抛出的值。
 * @returns {string} 文本。
 */
function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 文件字节数（`Path.stat().st_size`）。
 * @param {string} candidate - 文件路径。
 * @returns {number} 字节数。
 */
function statSize(candidate) {
  return statSync(candidate).size
}

/**
 * 把 `_sources` 下的文件排成与源实现完全一致的顺序。
 * @param {string} sourceRoot - `_sources` 目录。
 * @returns {{absolute: string, relative: string}[]} 排序后的条目（相对路径非空）。
 */
function sortedSourceEntries(sourceRoot) {
  return walkFiles(sourceRoot)
    .filter((candidate) => isFile(candidate))
    .map((candidate) => ({ absolute: candidate, relative: relativePosixOf(candidate, sourceRoot) }))
    .filter((entry) => entry.relative !== null)
    .map((entry) => ({ absolute: entry.absolute, relative: /** @type {string} */ (entry.relative) }))
    .sort((left, right) => compareSourcePaths(left.relative, right.relative))
}

/**
 * 按来源清单核验 story-bible/_sources，检查路径、大小和 SHA-256。
 *
 * **永不抛异常**：所有失败都变成一条诊断，调用方自己决定退出码。
 * 诊断顺序与源实现一致（先按清单条目顺序，最后统一追加未登记文件）。
 * @param {string} storyBible - story-bible 目录。
 * @param {string} manifestPath - 来源清单 JSON 路径。
 * @returns {SourceIssue[]} 诊断列表，空数组表示通过。
 */
export function verifySources(storyBible, manifestPath) {
  const storyBibleInput = String(storyBible)
  if (isReparsePoint(storyBibleInput)) {
    return [issue('STORY_BIBLE_REPARSE', storyBibleInput, 'story-bible 不能是符号链接或 Junction')]
  }
  const storyBibleResolved = resolveWithLinks(storyBibleInput)
  const sourceRootRaw = join(storyBibleResolved, '_sources')
  /** @type {SourceIssue[]} */
  const issues = []
  if (!pathExists(storyBibleResolved) || !isDirectory(storyBibleResolved)) {
    return [issue('STORY_BIBLE_MISSING', storyBibleResolved, 'story-bible 目录不存在')]
  }
  if (isReparsePoint(sourceRootRaw)) {
    return [issue('SOURCE_ROOT_REPARSE', sourceRootRaw, '_sources 不能是符号链接或 Junction')]
  }
  const sourceRoot = resolveWithLinks(sourceRootRaw)
  if (!pathExists(sourceRoot) || !isDirectory(sourceRoot)) {
    return [issue('SOURCE_ROOT_MISSING', sourceRoot, '缺少 story-bible/_sources 目录')]
  }
  /** @type {unknown} */
  let manifest
  try {
    manifest = parse(readFileSync(String(manifestPath), 'utf8')).value
  } catch (error) {
    return [issue('MANIFEST_INVALID', String(manifestPath), `无法读取来源清单：${messageOf(error)}`)]
  }
  if (!isPlainObject(manifest)) {
    return [issue('MANIFEST_NOT_OBJECT', String(manifestPath), '来源清单顶层必须是对象')]
  }
  const document = /** @type {Record<string, unknown>} */ (manifest)
  const version = document.version
  if ((version !== 1 && version !== 2) || !Array.isArray(document.files)) {
    return [issue('MANIFEST_INVALID', String(manifestPath), '来源清单必须包含 version=1/2 和 files 数组')]
  }
  /** @type {Set<string>} */
  const listed = new Set()
  for (const entry of /** @type {unknown[]} */ (document.files)) {
    if (!isPlainObject(entry)) {
      issues.push(issue('MANIFEST_ENTRY_INVALID', '', '来源清单条目必须是对象'))
      continue
    }
    const item = /** @type {Record<string, unknown>} */ (entry)
    const rawRelative = item.path
    if (typeof rawRelative !== 'string' || rawRelative.trim() === '') {
      if (rawRelative !== undefined && rawRelative !== null) {
        issues.push(issue('MANIFEST_PATH_INVALID', String(rawRelative), '来源条目的 path 必须是非空相对字符串'))
      } else {
        issues.push(issue('MANIFEST_FIELD_MISSING', '', '来源条目缺少 path'))
      }
      continue
    }
    const relative = rawRelative.replace(/\\/g, '/')
    // `posixpath.normpath`：折叠 `.` 与重复分隔符、消解 `..`（不越过根）。
    const normalized = winPath.normalize(relative).replace(/\\/g, '/')
    if (relative.startsWith('/') || DRIVE_RE.test(relative) || normalized === '' || normalized === '.') {
      issues.push(issue('MANIFEST_PATH_INVALID', relative, '来源条目的 path 必须位于 _sources 内且不能是绝对路径'))
      continue
    }
    if (normalized !== relative) {
      issues.push(issue('MANIFEST_PATH_INVALID', relative, '来源条目的 path 必须使用规范化相对路径'))
      continue
    }
    if (!relative) {
      issues.push(issue('MANIFEST_FIELD_MISSING', '', '来源条目缺少 path'))
      continue
    }
    if (!Object.hasOwn(item, 'size')) {
      issues.push(issue('MANIFEST_FIELD_MISSING', relative, '来源条目缺少 size'))
    } else if (!isInteger(item.size) || /** @type {number} */ (item.size) < 0) {
      issues.push(issue('MANIFEST_SIZE_INVALID', relative, 'size 必须是非负整数'))
    }
    if (!Object.hasOwn(item, 'sha256')) {
      issues.push(issue('MANIFEST_FIELD_MISSING', relative, '来源条目缺少 sha256'))
    } else if (typeof item.sha256 !== 'string' || !HASH_RE.test(item.sha256)) {
      issues.push(issue('MANIFEST_HASH_INVALID', relative, 'sha256 必须是 64 位十六进制字符串'))
    }
    const candidateRaw = joinRelative(sourceRootRaw, relative)
    if (isReparsePoint(candidateRaw)) {
      issues.push(issue('SOURCE_SYMLINK', relative, '归档来源不能是符号链接或 Junction'))
      continue
    }
    if (hasReparseComponent(candidateRaw, storyBibleResolved)) {
      issues.push(issue('SOURCE_PATH_REPARSE', relative, '来源路径包含符号链接或 Junction'))
      continue
    }
    const candidate = resolveWithLinks(candidateRaw)
    if (!isInside(candidate, sourceRoot)) {
      issues.push(issue('SOURCE_PATH_ESCAPE', relative, '来源路径超出 _sources'))
      continue
    }
    if (listed.has(candidate)) {
      issues.push(issue('MANIFEST_DUPLICATE_PATH', relative, '来源清单 path 重复'))
    }
    listed.add(candidate)
    if (!pathExists(candidate) || !isFile(candidate)) {
      issues.push(issue('SOURCE_MISSING', relative, '来源文件不存在'))
      continue
    }
    if (isReparsePoint(candidate)) {
      issues.push(issue('SOURCE_SYMLINK', relative, '归档来源不能是符号链接'))
      continue
    }
    const expectedSize = item.size
    if (isInteger(expectedSize) && statSize(candidate) !== expectedSize) {
      issues.push(issue('SOURCE_SIZE_MISMATCH', relative, `大小不一致：实际 ${statSize(candidate)}，预期 ${expectedSize}`))
    }
    const expectedHash = String(item.sha256 ?? '')
    if (HASH_RE.test(expectedHash) && sha256(candidate) !== expectedHash) {
      issues.push(issue('SOURCE_HASH_MISMATCH', relative, 'SHA-256 不一致，来源可能已被修改'))
    }
  }
  if (pathExists(sourceRoot)) {
    for (const candidate of sortedSourceEntries(sourceRoot)) {
      if (!listed.has(resolveWithLinks(candidate.absolute))) {
        issues.push(issue('SOURCE_UNLISTED', candidate.relative, '归档文件未登记在来源清单中'))
      }
    }
  }
  return issues
}

/**
 * 生成确定性的来源清单。
 *
 * 不做任何写入；失败时抛 {@link ManifestError}，`message` 与源实现逐字一致。
 * 文件顺序是 `(路径 casefold, 路径)` 升序，因此同一棵树在两次调用间逐字节一致。
 * @param {string} storyBible - story-bible 目录。
 * @param {number} [version] - 清单版本，源实现默认 1。
 * @returns {Manifest} 来源清单对象（键序与源实现一致：version / root / source_root / files）。
 * @throws {ManifestError} 目录是重解析点、目录缺失、`_sources` 越界或来源文件不安全时。
 */
export function generateManifest(storyBible, version = 1) {
  const storyBibleInput = String(storyBible)
  if (isReparsePoint(storyBibleInput)) {
    throw new ManifestError(`story-bible 不能是符号链接或 Junction：${storyBibleInput}`)
  }
  const storyBibleResolved = resolveWithLinks(storyBibleInput)
  if (!pathExists(storyBibleResolved) || !isDirectory(storyBibleResolved)) {
    throw new ManifestError(`story-bible 目录不存在：${storyBibleResolved}`)
  }
  const sourcePath = join(storyBibleResolved, '_sources')
  if (isReparsePoint(sourcePath)) {
    throw new ManifestError(`_sources 不能是符号链接或 Junction：${sourcePath}`)
  }
  const sourceRoot = resolveWithLinks(sourcePath)
  if (!isInside(sourceRoot, storyBibleResolved)) {
    throw new ManifestError(`_sources 超出 story-bible：${sourceRoot}`)
  }
  if (!pathExists(sourceRoot) || !isDirectory(sourceRoot)) {
    throw new ManifestError(`缺少来源目录：${sourceRoot}`)
  }
  /** @type {ManifestEntry[]} */
  const files = []
  for (const entry of sortedSourceEntries(sourceRoot)) {
    if (isReparsePoint(entry.absolute) || !isInside(resolveWithLinks(entry.absolute), sourceRoot)) {
      throw new ManifestError(`来源文件不是安全的普通文件：${entry.absolute}`)
    }
    files.push({
      path: entry.relative,
      size: statSize(entry.absolute),
      sha256: sha256(entry.absolute),
    })
  }
  return { version, root: 'story-bible', source_root: '_sources', files }
}

/**
 * 生成来源清单并落盘。
 *
 * 落盘顺序：输出路径必须位于 story-bible 且不在 `_sources` 内 → 目标父目录不得含
 * 重解析点 → 已存在且未 `force` 时拒绝覆盖 → 原子写（UTF-8/LF，先临时文件再替换）。
 * 序列化与源实现一致：`ensure_ascii=False, indent=2`（**不排序键**）+ 单个 `\n`。
 * @param {string} storyBible - story-bible 目录。
 * @param {string|null} [output] - 输出路径；省略/空时写 `<story-bible>/_meta/来源清单.json`。
 * @param {boolean} [force] - 允许覆盖已有清单。
 * @returns {string} 实际写出的绝对路径。
 * @throws {ManifestError} 路径越界、父目录含链接或目标已存在且未 `force` 时。
 */
export function writeManifest(storyBible, output = null, force = false) {
  const storyBibleInput = String(storyBible)
  if (isReparsePoint(storyBibleInput)) {
    throw new ManifestError(`story-bible 不能是符号链接或 Junction：${storyBibleInput}`)
  }
  const storyBibleResolved = resolveWithLinks(storyBibleInput)
  const target = output
    ? resolveWithLinks(String(output))
    : resolveWithLinks(join(storyBibleResolved, '_meta', '来源清单.json'))
  const sourceRoot = resolveWithLinks(join(storyBibleResolved, '_sources'))
  if (!isInside(target, storyBibleResolved) || isInside(target, sourceRoot)) {
    throw new ManifestError(`来源清单输出路径必须位于 story-bible 且不能位于 _sources：${target}`)
  }
  const targetParent = winPath.dirname(target)
  if (hasReparseComponent(targetParent, storyBibleResolved)) {
    throw new ManifestError(`来源清单目录包含符号链接或 Junction：${targetParent}`)
  }
  if (pathExists(target) && !force) {
    throw new ManifestError(`来源清单已存在，拒绝覆盖：${target}`)
  }
  const manifest = generateManifest(storyBibleResolved)
  const payload = `${dumps(manifest, { sortKeys: false, indent: '  ', separators: [',', ': '] })}\n`
  return atomicWriteText(target, payload)
}

/** 源实现里的 `verify = verify_sources` 别名，保留给按 Python 名字取用的调用方。 */
export const verify = verifySources

/** `verify_sources` 的 snake_case 名字（源导出名逐字保留）。 */
export const verify_sources = verifySources

/** `generate_manifest` 的 snake_case 名字（源导出名逐字保留）。 */
export const generate_manifest = generateManifest

/** `write_manifest` 的 snake_case 名字（源导出名逐字保留）。 */
export const write_manifest = writeManifest
