/**
 * 旧库 → 分卷身份契约的**迁移计划与执行**（方案第 12 节）。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/migration_plan.py`。
 *
 * 这是一条**专用迁移流程**，不是普通变更计划：它要搬走根目录里的旧角色正文，
 * 而普通执行器的动作集里没有"移动/删除"——那是有意的（普通写集不该能删东西）。
 *
 * 迁移的硬性顺序（方案 12.2）：
 *
 * 1. **先盘点**，不能简单剪切目录：记录内容摘要、原 ID、状态、引用、图片绑定与历史记录；
 * 2. 以**当前第一卷 confirmed 卡为优先保留的有效版本**，禁止用旧 draft 覆盖已确认卡；
 * 3. 建立实体映射（旧根 ID / 本卷 `-V1` ID → 稳定 `entity_id`）；
 * 4. 回填第一卷对象元数据（`entity_id` / `scope` / `volume` / `state_basis` / `derived_from`）；
 * 5. 把不再生效的根卡**退出到历史区**（`_meta/迁移备份/<migration-id>/`），并保留映射；
 * 6. 重跑完整审计；迁移封口必须硬校验：`characters/` 根目录不得残留角色正文 Markdown。
 *
 * **历史区必须被所有扫描器排除**（`lib/paths.js` 的 `isExcludedHistoryPath`），
 * 否则"迁移完成"只是设定侧不再看它、创作侧照样读进来。
 *
 * 与源实现的差异（必须知道）：
 *
 * - `folder.glob("*.md")` / `"*.json"` / `"*.png"` 在 Windows 上大小写不敏感，
 *   这里按 `toLowerCase()` 比较扩展名；`pathlib` 3.11+ 也匹配隐藏文件，这里不排除点文件。
 * - `re.sub(r"-V\d+$", ...)` 里的 `\d` 在 Python 是 Unicode 数字，这里用 `\p{Nd}` 保持等价。
 * - `preconditions` 里 Python 用 `item["path"]`（缺键会 KeyError）；JS 缺键时取
 *   `"undefined"` 并落进"路径不在 story-bible 前缀下"，即**拒绝**而不是崩溃。
 * - `applyVersionBump` 的日志文件名用 `plan.get('plan_digest','')[:12]`；Python 在
 *   `plan_digest` 为 `None` 时会 `TypeError`，这里退化为空串前缀（不再崩溃）。
 * - 重新序列化刚读入的 JSON 时会把 `parseJson` 的数字 token 传回 `dumps`，
 *   因此 `1.0` 不会被写成 `1`（与 Python 一致）。
 *
 * @module story-bible/migration-plan
 */

import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { basename, dirname, join, resolve, win32 as winPath } from 'node:path'

import { digestJson, sha256FileSync as sha256 } from '../lib/hashing.js'
import { jsonDumps, parseJson } from '../lib/json.js'
import {
  MIGRATION_BACKUP_ROOT,
  MIGRATION_LOG_DIR,
  isExcludedHistoryPath,
  isSafeRelativePath,
  resolveInside,
} from '../lib/paths.js'
import { AUTHORING_POLICY_PATH, emptyPolicy } from './authoring-policy.js'
import { auditContract } from './contract-audit.js'
import { ENTITY_REGISTRY_PATH, VOLUME_MANIFEST_DIR } from './identity.js'
import { atomicWriteText, jsonText } from './io.js'
import {
  CONTRACT_VERSION,
  PREVIOUS_CONTRACT_VERSION,
  PROGRESS_PATH,
  contractVersionPosition,
  normalizeVolumeToken,
  readContractVersion,
} from './object-paths.js'
import { readSourceText } from './textcache.js'
import { validate } from './validation.js'

/** 迁移计划与迁移日志的 schema 版本。 */
export const MIGRATION_SCHEMA_VERSION = 1

/** 需要类型目录的对象类型（迁移时按这个清单找"落错目录"的对象）。 */
export const TYPE_DIRS = Object.freeze([
  'characters', 'world', 'plot', 'factions', 'locations', 'items',
])

/** 回填的元数据字段（按对象类型）。主卡：整书恒定；角色状态卡：按卷管理。 */
export const BACKFILL_SCOPE = Object.freeze({
  character: 'volume',
  'world-domain': 'global',
  'plot-arc': 'global',
  faction: 'global',
  location: 'global',
  'item-or-ability': 'global',
})

/** 对象类型 → 类型目录（迁移时判断"是不是落在该类型的目录里"）。 */
export const BACKFILL_TYPE_DIRS = Object.freeze({
  character: 'characters',
  'world-domain': 'world',
  'plot-arc': 'plot',
  faction: 'factions',
  location: 'locations',
  'item-or-ability': 'items',
})

/**
 * 源实现定义的分隔线正则。
 * @todo 源实现定义但未使用（frontmatter 拆分走的是 `strip() == "---"`），照抄以保持结构一致。
 */
const _FM_RE = /^---\s*$/

/**
 * 迁移未通过门禁时抛出。
 *
 * 源实现是 `class MigrationError(RuntimeError)`。唯一带诊断码前缀的文案是
 * `CARD_FRONTMATTER_MISSING`：码写进 `message` 前缀，同时作为 `code` 暴露，便于上层按码分支。
 */
export class MigrationError extends Error {
  /**
   * @param {string} message - 中文原因（逐字保留源实现文案）。
   * @param {string|null} [code] - 稳定诊断码；源实现只在 frontmatter 缺失时把码写进文案。
   */
  constructor(message, code = null) {
    super(message)
    this.name = 'MigrationError'
    this.code = code
  }
}

/**
 * 重序列化时把刚读入的 JSON 写回文件：`ensure_ascii=False, indent=2`（**不排序键**）
 * 加一个结尾 `\n`，与源实现的 `json.dumps(...) + "\n"` 一致。
 * @param {unknown} value - 值。
 * @param {Map<number, string>|null} [rawNumbers] - `parseJson` 记录的原始数字 token。
 * @returns {string} 文件文本。
 */
function plainJson(value, rawNumbers = null) {
  return jsonDumps(value, {
    sortKeys: false,
    indent: '  ',
    separators: [',', ': '],
    trailingNewline: true,
    rawNumbers,
  })
}

/**
 * 是否是普通文件（`Path.is_file()`）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否为普通文件。
 */
function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * 是否是目录（`Path.is_dir()`）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否为目录。
 */
function isDir(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * 取选项；同时接受 camelCase 与源实现的 snake_case 拼写（与包内其它模块一致）。
 * @param {object|undefined|null} options - 选项对象。
 * @param {string} camel - camelCase 键。
 * @param {string} snake - snake_case 键。
 * @param {unknown} fallback - 都没有时的取值。
 * @returns {unknown} 选项值。
 */
function option(options, camel, snake, fallback) {
  if (options === null || options === undefined) return fallback
  if (options[camel] !== undefined) return options[camel]
  if (options[snake] !== undefined) return options[snake]
  return fallback
}

/**
 * 是否是 JSON 对象（Python `Mapping` 的等价判定）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为对象。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * POSIX 形式的相对路径（`Path.relative_to(...).as_posix()`）。
 * @param {string} target - 目标路径。
 * @param {string} root - 根路径。
 * @returns {string} `/` 分隔的相对路径。
 */
function posixRelative(target, root) {
  return winPath.relative(root, target).split(winPath.sep).join('/')
}

/**
 * `Path.as_posix()` 的等价实现。
 * @param {string} target - 路径。
 * @returns {string} `/` 分隔的路径。
 */
function posixPath(target) {
  return String(target).split(winPath.sep).join('/')
}

/**
 * 把计划里自带的路径解析成绝对路径，并核对它**真的**落在 story-bible 内。
 *
 * 计划是**外部输入**：`--plan-in` 可以读一份手写或从别处拿来的 JSON，`plan_digest`
 * 只防漂移、不防篡改（谁都能重算一遍）。原先的判据只有
 * `relative.startsWith(prefix)`，于是 `story-bible/../outside.md` 通过检查，
 * `join(base, relative.slice(prefix.length))` 把它解析到库外：
 * `backfill` 会**改写库外的文件**，`relocate` 会 `unlinkSync` 掉库外的文件，
 * `retire` 会把卡 `renameSync` 到库外，而整件事在结果里报成 `complete`。
 *
 * 判据交给 `lib/paths.js` 的 `isSafeRelativePath`（拒绝绝对路径、盘符、`..` 上跳、
 * `.` 分量、NTFS 备用数据流的 `:`、Windows 设备名、尾点与尾空格、保留字符），
 * 而不是在这里再写一份自己的清单。
 * @param {string} base - story-bible 根目录。
 * @param {string} prefix - 计划的 `<story-bible 目录名>/` 前缀。
 * @param {unknown} value - 计划里的路径。
 * @returns {{ok: boolean, absolute: string|null, reason: string}} 解析结果。
 */
function resolvePlanPath(base, prefix, value) {
  const raw = String(value ?? '')
  if (!raw.startsWith(prefix)) {
    return { ok: false, absolute: null, reason: '路径不在 story-bible 前缀下' }
  }
  const relative = raw.slice(prefix.length)
  if (!isSafeRelativePath(relative)) {
    return {
      ok: false,
      absolute: null,
      reason: `路径不是 story-bible 内的规范化相对路径（不得绝对 / 含盘符 / 上跳 / 含 . 分量）：${pyRepr(raw)}`,
    }
  }
  const absolute = join(base, ...relative.split('/'))
  if (!resolveInside(absolute, resolve(base))) {
    return { ok: false, absolute: null, reason: `路径解析后落到 story-bible 之外：${pyRepr(raw)}` }
  }
  return { ok: true, absolute, reason: '' }
}

/**
 * 演练工作副本目录的核对。
 *
 * `rehearsal` 的第一件事是 `rmSync(workDir, {recursive: true, force: true})`，然后
 * 才 `cpSync(sourceRoot, workDir)`。而 `workDir` 来自命令行 `--work-copy`（用户在
 * 终端里手打的路径）。于是：
 *
 * - `--work-copy <story-bible 本身>`（复制粘贴参数时最自然的笔误）会**先删掉整个
 *   源库**，`cpSync` 随即因源不存在而失败——作者拿到的是一句 ENOENT，而库已经没了；
 * - `--work-copy <story-bible>/characters` 之类**库内的既有目录**会先被递归删掉，
 *   再由 Node 抛出 `ERR_FS_CP_EINVAL`（不能复制到自身子目录）；
 * - 忘了给 `workDir` 时 `String(undefined)` 是字面量 `"undefined"`，于是当前工作
 *   目录下会凭空出现一个叫 `undefined` 的目录（若它已存在则先被删掉），整库被复制
 *   进去。
 *
 * 三种都指向同一件事：删除动作发生在**没有任何边界核对**的路径上。这里补上。
 * @param {string} source - 源 story-bible 目录。
 * @param {unknown} workDir - 调用方给出的工作副本目录。
 * @returns {string} 解析后的绝对工作副本路径。
 * @throws {MigrationError} 工作副本缺省、等于源库、位于源库内、或是源库的上级时。
 */
function resolveWorkDir(source, workDir) {
  if (typeof workDir !== 'string' || workDir.trim() === '') {
    throw new MigrationError(
      '演练必须给出工作副本目录（workDir）：缺省会把库复制到相对路径 "./undefined" 下，'
      + '并先删掉同名目录',
    )
  }
  const sourceAbsolute = resolve(source)
  const workAbsolute = resolve(workDir)
  if (workAbsolute === sourceAbsolute) {
    throw new MigrationError(
      `演练的工作副本不能就是源库本身：${workDir}；那会先递归删掉源库再复制`,
    )
  }
  if (resolveInside(workAbsolute, sourceAbsolute)) {
    throw new MigrationError(
      `演练的工作副本不能位于源库内部：${workDir}；`
      + '那会先递归删掉这个目录，再试图把库复制到自己的子目录',
    )
  }
  if (resolveInside(sourceAbsolute, workAbsolute)) {
    throw new MigrationError(
      `演练的工作副本不能是源库的上级目录：${workDir}；那会先递归删掉整个上级目录`,
    )
  }
  return workAbsolute
}

/**
 * 按 UTF-16 码元比较（项目里 `sorted(...)` 的既有口径）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * `sorted(set(values))`。
 * @param {Iterable<string>} values - 取值。
 * @returns {string[]} 去重并升序排列的数组。
 */
function sortedUnique(values) {
  return [...new Set(values)].sort(compareStrings)
}

/**
 * Python `repr()` 的等价文本（诊断里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value !== 'string') return String(value)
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

/**
 * Python `str()` 的等价文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python 真值判定（`[]` / `{}` / `""` / `0` 都是假）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为真。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `or` 的等价取值。
 * @param {unknown} left - 首选值。
 * @param {unknown} right - 回退值。
 * @returns {unknown} 首个真值。
 */
function pyOr(left, right) {
  return pyTruthy(left) ? left : right
}

/**
 * 异常文本（Python `str(exc)` 的位置）。
 * @param {unknown} error - 抛出值。
 * @returns {string} 文本。
 */
function errorMessageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 对应的 Python 异常类名（诊断里只回显类名，不回显自述文本）。
 * @param {unknown} error - 抛出值。
 * @returns {string} Python 异常名。
 */
function pythonExceptionName(error) {
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  // `textcache.readSourceText` 用 `TextDecoder(fatal)` 严格解码，失败时抛 `TypeError`，
  // 对应 Python 的 `UnicodeDecodeError`。
  if (error instanceof TypeError) return 'UnicodeDecodeError'
  if (error?.code === 'ENOENT') return 'FileNotFoundError'
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'PermissionError'
  if (error?.code === 'EISDIR') return 'IsADirectoryError'
  if (error?.name && error.name !== 'Error') return error.name
  return 'OSError'
}

/**
 * `Path.suffix` 的等价实现。
 * @param {string} name - 文件名的最后一段。
 * @returns {string} 扩展名（含点），没有则空串。
 */
function pySuffix(name) {
  const index = name.lastIndexOf('.')
  if (index > 0 && index < name.length - 1) return name.slice(index)
  return ''
}

/**
 * `Path.stem` 的等价实现。
 * @param {string} target - 路径。
 * @returns {string} 去掉最后一个扩展名的文件名。
 */
function pyStem(target) {
  const name = basename(target)
  const suffix = pySuffix(name)
  return suffix === '' ? name : name.slice(0, name.length - suffix.length)
}

/**
 * 读卡文本，并把 CRLF / 单独的 CR 归一成 LF。
 *
 * Python 的 `Path.read_text()` 走的是**通用换行**（`newline=None`），源实现拿到的文本里
 * CRLF 已经变成 LF；共享层 `textcache.readSourceText` 不做这层翻译，这里显式补上，
 * 否则 Windows 上手写的 CRLF 卡会让回填结果与 Python 逐字节不同（多余的 `\r` 还会进摘要）。
 * @param {string} target - 卡路径。
 * @returns {string} 换行归一后的文本。
 */
function readCardText(target) {
  return readSourceText(target).replace(/\r\n?/g, '\n')
}

/**
 * 目录下按扩展名匹配的直接子条目，按名字大小写折叠序排序（`sorted(dir.glob("*.ext"))`）。
 *
 * Windows 上 Python 的 `glob` 大小写不敏感，因此用 `toLowerCase()` 比较扩展名。
 * @param {string} folder - 目录。
 * @param {string} suffix - 扩展名（含点，小写）。
 * @returns {string[]} 绝对路径数组。
 */
function globBySuffix(folder, suffix) {
  if (!isDir(folder)) return []
  /** @type {import('node:fs').Dirent[]} */
  let entries
  try {
    entries = readdirSync(folder, { withFileTypes: true })
  } catch {
    return []
  }
  /** @type {string[]} */
  const found = []
  for (const entry of entries) {
    if (pySuffix(entry.name).toLowerCase() !== suffix) continue
    found.push(join(folder, entry.name))
  }
  found.sort((left, right) => {
    const folded = compareStrings(basename(left).toLowerCase(), basename(right).toLowerCase())
    if (folded !== 0) return folded
    return compareStrings(basename(left), basename(right))
  })
  return found
}

/**
 * 拆出 frontmatter 行与正文行。
 * @param {string} text - 卡文本。
 * @returns {[string[], string[], boolean]} `(头部行, 正文行, ok)`。
 */
function frontmatter(text) {
  const lines = String(text).split('\n')
  if (lines.length === 0 || lines[0].trim() !== '---') return [[], lines, false]
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      return [lines.slice(1, index), lines.slice(index), true]
    }
  }
  return [[], lines, false]
}

/**
 * `re.escape` 的等价实现（键名都是标识符，这里只保证特殊字符不被当元字符）。
 * @param {string} text - 文本。
 * @returns {string} 转义后的文本。
 */
function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 读一行 frontmatter 字段值（`^\s*key\s*:\s*(.*)$`）。
 *
 * **必须用 `[^\n]` 而不是 `.`**：Python 的 `.` 匹配 `\r`，JS 的 `.` 不匹配任何行终止符。
 * 作者在 Windows 上写出的 CRLF 卡会让 `.` 版本整条匹配失败（`$` 落不到行尾），
 * 于是所有元数据都读成空——那会把"有卡"误判成"没有卡"。
 * @param {string[]} lines - 头部行。
 * @param {string} key - 字段名。
 * @returns {string|null} 去空白后的值，找不到则 `null`。
 */
function getValue(lines, key) {
  const pattern = new RegExp(`^\\s*${escapeRe(key)}\\s*:\\s*([^\\n]*)$`)
  for (const line of lines) {
    const match = pattern.exec(line)
    if (match !== null) return match[1].trim()
  }
  return null
}

/**
 * 写入一行 frontmatter 字段（存在则整行替换，否则追加）。
 * @param {string[]} lines - 头部行（**原地修改**）。
 * @param {string} key - 字段名。
 * @param {string} value - 字段值。
 * @returns {string[]} 同一个数组。
 */
function setValue(lines, key, value) {
  const pattern = new RegExp(`^\\s*${escapeRe(key)}\\s*:`)
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index])) {
      lines[index] = `${key}: ${value}`
      return lines
    }
  }
  lines.push(`${key}: ${value}`)
  return lines
}

/**
 * 给旧卡回填身份元数据；**正文逐字节不动**。
 *
 * `depends_on` 里指向即将退出的根卡时，把它改写成 `derived_from`：
 * 那是**来源沿革**，不是运行时依赖——留着 `depends_on` 会让"根卡被退出"变成断链，
 * 而混用两者正是方案 4.2 明确禁止的。
 * @param {string} text - 原卡文本。
 * @param {{entityId: string, volume: string, scope: string, stateBasis?: string,
 *   derivedFrom?: string[]|null, note: string, date: string}} options - 回填参数
 *   （源实现的 `entity_id` / `state_basis` / `derived_from` 在这里是 camelCase 形参，
 *   落盘字段仍是 snake_case）。
 * @returns {string} 回填后的卡文本。
 * @throws {MigrationError} `code: 'CARD_FRONTMATTER_MISSING'` 卡缺少 frontmatter 时。
 */
export function backfillCardText(text, options) {
  const {
    entityId, volume, scope, stateBasis = 'initial', derivedFrom = null, note, date,
  } = options
  const [head, tail, ok] = frontmatter(text)
  if (!ok) {
    throw new MigrationError('CARD_FRONTMATTER_MISSING: 卡缺少 frontmatter，无法回填', 'CARD_FRONTMATTER_MISSING')
  }
  let lines = head
  const provenance = (derivedFrom ?? [])
    .map((item) => String(item))
    .filter((item) => item.trim() !== '')
  const dependencies = getValue(lines, 'depends_on')
  /** @type {string[]} */
  const remaining = []
  if (dependencies && dependencies.startsWith('[') && dependencies.endsWith(']')) {
    for (const item of dependencies.slice(1, -1).split(',')) {
      const token = item.trim()
      if (token && !provenance.includes(token)) remaining.push(token)
    }
  }
  lines = setValue(lines, 'entity_id', entityId)
  lines = setValue(lines, 'scope', scope)
  if (scope === 'volume') {
    lines = setValue(lines, 'volume', volume)
    // state_basis 描述"本卷状态从哪个时点推出来"，只对按卷对象有意义。
    lines = setValue(lines, 'state_basis', stateBasis)
  }
  if (provenance.length > 0) {
    // 来源沿革进 derived_from，**不**进 depends_on：退出的根卡不是可以解析的依赖，
    // 留着它只会变成断链（方案 4.2 明确禁止混用两者）。
    lines = setValue(lines, 'derived_from', `[${sortedUnique(provenance).join(', ')}]`)
  }
  lines = setValue(lines, 'depends_on', `[${sortedUnique(remaining).join(', ')}]`)
  const changelog = getValue(lines, 'changelog')
  const entry = `{date: ${date}, note: ${note}}`
  if (changelog && changelog.startsWith('[') && changelog.endsWith(']')) {
    lines = setValue(lines, 'changelog',
      changelog.slice(0, -1) + (changelog !== '[]' ? ', ' : '') + entry + ']')
  } else {
    lines = setValue(lines, 'changelog', `[${entry}]`)
  }
  return ['---', ...lines, ...tail].join('\n')
}

/**
 * 确保来源素材带着**候选**标记：未取得本卷采用资格之前不得进入正式上下文。
 *
 * 兼容校验（`secondary_compat`）只证明"检查过冲突"，不等于作者采用；
 * 所以这里补的是 `adoption: {status: candidate}`，而不是替作者决定采用。
 * @param {string} text - 卡文本。
 * @param {{volume: string}} options - 目标卷。
 * @returns {string} 带候选标记的卡文本（无 frontmatter 时原样返回）。
 */
function ensureAdoptionCandidate(text, options) {
  const [head, tail, ok] = frontmatter(text)
  if (!ok) return text
  let lines = head
  if (getValue(lines, 'adoption') === null) {
    lines = setValue(lines, 'adoption', `{status: candidate, volume: ${options.volume}}`)
  }
  if (getValue(lines, 'card_tier') === null) {
    lines = setValue(lines, 'card_tier', 'secondary')
  }
  return ['---', ...lines, ...tail].join('\n')
}

/**
 * 盘点：逐文件摘要 + 类型目录里"落错位置"的根级对象（**只读**）。
 * @param {string} root - story-bible 根目录。
 * @returns {{schema_version: number, files: Array<Record<string, any>>,
 *   type_root_objects: Array<Record<string, any>>, inventory_digest: string}} 盘点结果。
 */
export function inventory(root) {
  const base = String(root)
  /** @type {Array<Record<string, any>>} */
  const entries = []
  /** @type {Array<Record<string, any>>} */
  const rootLevel = []
  for (const directory of TYPE_DIRS) {
    const folder = join(base, directory)
    if (!isDir(folder)) continue
    for (const path of globBySuffix(folder, '.md')) {
      const relative = posixRelative(path, base)
      const text = readCardText(path)
      const [head, , ok] = frontmatter(text)
      const identifier = getValue(head, 'id') || ''
      const itemType = getValue(head, 'type') || ''
      const entry = {
        path: relative,
        id: identifier,
        type: itemType,
        status: getValue(head, 'status') || '',
        card_tier: getValue(head, 'card_tier') || 'primary',
        entity_id: getValue(head, 'entity_id'),
        volume: getValue(head, 'volume'),
        sha256: sha256(path),
        in_type_root: ok && Object.hasOwn(BACKFILL_SCOPE, itemType),
      }
      entries.push(entry)
      if (entry.in_type_root) rootLevel.push(entry)
    }
  }
  return {
    schema_version: MIGRATION_SCHEMA_VERSION,
    files: entries,
    type_root_objects: rootLevel,
    inventory_digest: digestJson(entries),
  }
}

/**
 * 从本卷对象 ID 推出稳定实体 ID：`CHAR-林见微-V1` → `CHAR-林见微`。
 *
 * 只剥掉结尾的卷后缀（`-V<数字>`），不改其它部分——宁可保留原样的长 ID，
 * 也不要为了外观统一批量改 ID（那会让所有既有引用失效）。
 * @param {string} identifier - 对象 ID。
 * @returns {string} 稳定实体 ID。
 */
function entityOf(identifier) {
  // Python 的 `\d` 对 str 模式匹配 Unicode 数字，`\p{Nd}` 是它的等价类。
  return String(identifier).replace(/-V\p{Nd}+$/u, '')
}

/**
 * 类型目录名（`BACKFILL_TYPE_DIRS.get(type, type)`）。
 * @param {string} objectType - 对象类型。
 * @returns {string} 目录名。
 */
function typeDirectoryOf(objectType) {
  return Object.hasOwn(BACKFILL_TYPE_DIRS, objectType)
    ? BACKFILL_TYPE_DIRS[objectType]
    : objectType
}

/**
 * 计划里的路径统一相对**项目根**（写集与执行器同一口径）。
 *
 * 目录名取实际值：迁移场景允许 story-bible 改名，写死会写到另一个目录去。
 * @param {string} base - story-bible 根目录。
 * @returns {string} `<story-bible 目录名>/`。
 */
export function storyBiblePrefix(base) {
  return `${basename(String(base))}/`
}

/**
 * 生成迁移计划（**只读**，不写任何文件）。
 *
 * 返回 `{inventory, entity_map, entities, backfill, retire, relocate, pictures,
 * manifest_roles, unresolved, plan_digest, …}`。
 *
 * `projectRoot` 参数源实现接受但**从未使用**（保留签名以便调用方无感迁移）。
 * @param {string} root - story-bible 根目录。
 * @param {{volume?: string, migrationId?: string, date?: string, projectRoot?: string|null}} [options]
 *   卷号（默认 `volume-01`）、迁移 ID（默认 `MIG-<卷号>`）、日期（默认 `1970-01-01`）。
 * @returns {Record<string, any>} 迁移计划。
 * @throws {MigrationError} 卷号无法规范化时。
 */
export function planMigration(root, options = {}) {
  const volume = option(options, 'volume', 'volume', 'volume-01')
  const migrationId = option(options, 'migrationId', 'migration_id', null)
  const date = option(options, 'date', 'date', '1970-01-01')
  const base = String(root)
  const token = normalizeVolumeToken(volume)
  if (token === undefined) throw new MigrationError(`卷号无法规范化：${pyRepr(volume)}`)
  const id = migrationId || `MIG-${token}`
  const data = inventory(base)

  const volumeDir = join(base, 'characters', token)
  /** @type {Array<Record<string, any>>} */
  const kept = []
  /**
   * 本卷目录里**读不成卡**的文件（没有 frontmatter）。
   *
   * 原先这里是一句 `continue`：文件不进 `kept`、不进 `manifest_roles`、不进任何
   * 诊断。后果不是"少了一张卡"，而是**本卷的角色清单一整块少了一个人**：清单里
   * 没有它的 `required` 行，后续"required 角色是否齐全"就永远不会为它报错，
   * 迁移照样报 `complete`。空数组对任何 schema 都合法，所以这个缺口不会自己暴露。
   */
  const unreadableCards = []
  if (isDir(volumeDir)) {
    for (const path of globBySuffix(volumeDir, '.md')) {
      const text = readCardText(path)
      const [head, , ok] = frontmatter(text)
      if (!ok) {
        unreadableCards.push(posixRelative(path, base))
        continue
      }
      kept.push({
        path: posixRelative(path, base),
        id: getValue(head, 'id') || pyStem(path),
        status: getValue(head, 'status') || '',
        text,
        sha256: sha256(path),
      })
    }
  }

  /** @type {Map<string, string>} */
  const entityMap = new Map()
  for (const item of kept) {
    if (!entityMap.has(item.id)) entityMap.set(item.id, entityOf(item.id))
  }
  for (const item of data.type_root_objects) {
    if (item.id && item.type === 'character' && !entityMap.has(item.id)) {
      entityMap.set(item.id, entityOf(item.id))
    }
  }

  // 「类型根目录」在两类对象上含义不同：
  // - **角色**（characters/）：根目录只承担容器作用，正文卡必须退出；
  // - **世界/剧情/势力/地点/物品**：根目录是合法的 `scope: global` 位置，
  //   整书恒定的规则留在原地即可——把它们也搬走会打断大量既有引用。
  const rootObjects = data.type_root_objects
  /**
   * 有 `type` 却没有 `id` 的根级对象。
   *
   * `globalRoot` 与 `misplaced` 都要用 `item.id` 当 `entity_id` 回填进卡里。id 为空
   * 时回填的是 `entity_id: `（空值），而同一份计划里的登记表又写着
   * `if (!entityId ...) continue` —— 卡片于是自称一个**从未登记**的身份，正是本文件
   * 下面那条注释（"回填了 entity_id 却不登记，就等于卡片自建身份"）要防的事。
   * 这类对象不进回填/重落点，改成一条明确的待办。
   */
  const unidentifiable = rootObjects.filter((item) => String(item.id ?? '').trim() === '')
  const identifiableRoots = rootObjects.filter((item) => String(item.id ?? '').trim() !== '')
  // 落错目录的非角色对象（例如 `type: world-domain` 却躺在 characters/ 根目录）：
  // 它们既不能留在原处（类型目录不符），也不能当全局权威（那是来源素材）。
  // 按类型与卷路由搬到 `<类型目录>/<卷>/`，并保持 `card_tier: secondary` +
  // `adoption: candidate`——未取得本卷采用资格之前不会进入正式上下文。
  const misplaced = identifiableRoots.filter((item) => item.type !== 'character'
    && !item.path.startsWith(`${typeDirectoryOf(item.type)}/`))
  const misplacedPaths = new Set(misplaced.map((item) => item.path))
  const characterRoot = rootObjects.filter((item) => item.type === 'character')
  const globalRoot = identifiableRoots.filter(
    (item) => item.type !== 'character' && !misplacedPaths.has(item.path),
  )

  const prefix = storyBiblePrefix(base)
  /** @type {Array<Record<string, any>>} */
  const backfill = []
  for (const item of kept) {
    const entity = entityMap.get(item.id) ?? entityOf(item.id)
    const derived = characterRoot
      .filter((rootItem) => rootItem.id && entityOf(rootItem.id) === entity)
      .map((rootItem) => rootItem.id)
    const content = backfillCardText(item.text, {
      entityId: entity,
      volume: token,
      scope: 'volume',
      stateBasis: 'initial',
      derivedFrom: derived,
      note: `迁移回填分卷身份（${id}）：entity_id/scope/volume/state_basis`,
      date,
    })
    backfill.push({
      action: 'backfill',
      path: `${prefix}${item.path}`,
      object_id: item.id,
      entity_id: entity,
      scope: 'volume',
      before_sha256: item.sha256,
      content,
    })
  }
  for (const item of globalRoot) {
    const text = readCardText(join(base, item.path))
    const content = backfillCardText(text, {
      entityId: item.id,
      volume: token,
      scope: 'global',
      note: `迁移登记全局作用域（${id}）：整书恒定对象留在类型根目录`,
      date,
    })
    backfill.push({
      action: 'globalize',
      path: `${prefix}${item.path}`,
      object_id: item.id,
      entity_id: item.id,
      scope: 'global',
      before_sha256: item.sha256,
      content,
    })
  }

  // 退出的角色根卡：新契约下 characters/ 根目录不再有权威位置。
  /** @type {Array<Record<string, any>>} */
  const retire = []
  for (const item of characterRoot) {
    const target = `${MIGRATION_BACKUP_ROOT}/${id}/${item.path}`
    retire.push({
      action: 'retire',
      path: `${prefix}${item.path}`,
      backup_path: `${prefix}${target}`,
      object_id: item.id,
      type: item.type,
      card_tier: item.card_tier,
      sha256: item.sha256,
      reason: 'characters/ 根目录只承担容器作用：该角色正文退出到历史区并保留映射',
    })
  }

  // 落错目录的非角色对象：搬到本类型的**卷目录**，并按来源素材处理。
  /** @type {Array<Record<string, any>>} */
  const relocate = []
  for (const item of misplaced) {
    const directory = typeDirectoryOf(item.type)
    const filename = String(item.path).split('/').pop()
    const target = `${directory}/${token}/${filename}`
    const text = readCardText(join(base, item.path))
    let content = backfillCardText(text, {
      entityId: item.id,
      volume: token,
      scope: 'volume',
      stateBasis: 'initial',
      note: `迁移按类型与卷重新落点（${id}）：${item.path} → ${target}`,
      date,
    })
    content = ensureAdoptionCandidate(content, { volume: token })
    relocate.push({
      action: 'relocate',
      path: `${prefix}${item.path}`,
      target_path: `${prefix}${target}`,
      object_id: item.id,
      type: item.type,
      card_tier: item.card_tier,
      sha256: item.sha256,
      content,
      reason: `${item.type} 不能放在 characters/ 根目录：`
        + '按类型与卷路由搬到本卷目录，并保持候选状态等待重新拆分与采用',
    })
  }

  /** @type {Array<Record<string, any>>} */
  const pictures = []
  const illustrationDir = join(base, 'characters', token, 'character-illustrations')
  for (const path of globBySuffix(illustrationDir, '.png')) {
    pictures.push({
      path: posixRelative(path, base),
      sha256: sha256(path),
      state: 'needs-review',
      note: '保留既有图片，但没有视觉核验证据：只记 needs-review，不伪造 verified',
    })
  }

  /** @type {Array<Record<string, any>>} */
  const entities = []
  for (const item of kept) {
    const entityId = entityMap.get(item.id) ?? entityOf(item.id)
    const members = [...entityMap.entries()]
      .filter(([key, value]) => value === entityId && key !== entityId)
      .map(([key]) => key)
    entities.push({
      entity_id: entityId,
      type: 'character',
      name: entityId.replace(/^(CHAR|WB|FAC|LOC|ITEM|ARC)-/, ''),
      legacy_ids: sortedUnique([entityId, ...members]),
      instances: [{ volume: token, object_id: item.id }],
    })
  }
  // 全局对象与重新落点的来源对象同样要登记：回填了 entity_id 却不登记，
  // 就等于"卡片自建身份"——那正是登记表要防的事。
  for (const item of [...backfill, ...relocate]) {
    const entityId = String(pyOr(item.entity_id, pyOr(item.object_id, '')))
    if (!entityId || entities.some((entry) => entry.entity_id === entityId)) continue
    entities.push({
      entity_id: entityId,
      type: String(pyOr(item.type, 'world-domain')),
      name: entityId.replace(/^(CHAR|WB|FAC|LOC|ITEM|ARC)-/, ''),
      legacy_ids: [entityId],
      instances: [],
    })
  }

  const manifestRoles = kept.map((item) => ({
    entity_id: entityMap.get(item.id) ?? entityOf(item.id),
    object_id: item.id,
    path: item.path,
    type: 'character',
    card_tier: 'primary',
    role_state: 'required',
    adoption: 'adopted',
    state_basis: 'initial',
    object_digest: item.sha256,
    preparation: item.status === 'confirmed' ? 'ready' : 'pending',
    illustration: item.id,
  }))

  /** @type {Array<{topic: string, action: string}>} */
  const unresolved = []
  if (kept.length === 0) {
    unresolved.push({
      topic: '本卷没有可保留的角色状态卡',
      action: '先用 prepare_volume_characters.py 建立本卷角色对象',
    })
  }
  // 读不成卡的文件、以及迁移后仍留在 characters/ 根目录的 .md，都要说出来：
  // 「没找到」与「没有」是两件事，而本卷清单少一个人不会自己暴露。
  for (const path of unreadableCards) {
    unresolved.push({
      topic: `本卷目录里的文件缺少 frontmatter，没有被当成角色状态卡：${path}`,
      action: '补上 `---` frontmatter（id / type / status）后重新生成迁移计划；'
        + '不要把它读成"本卷没有这张卡"',
    })
  }
  for (const item of unidentifiable) {
    unresolved.push({
      topic: `根级对象没有 id，无法回填 entity_id、也不进登记表：${item.path}`,
      action: '补上 `id` 后重新生成迁移计划；'
        + '空 entity_id 会让卡片自称一个未登记的身份',
    })
  }
  {
    // 计划跑完之后 characters/ 根目录还会剩下什么：退出的那些不算，其余都留下。
    // `retire` 的 `path` 带 `<story-bible>/` 前缀，`inventory` 的 `path` 不带，
    // 两边必须先对齐再比。
    const retiredPaths = new Set(
      retire.map((item) => String(item.path).slice(prefix.length)),
    )
    for (const item of data.files) {
      const rest = String(item.path).slice('characters/'.length)
      if (!String(item.path).startsWith('characters/') || rest.includes('/')) continue
      if (retiredPaths.has(item.path)) continue
      unresolved.push({
        topic: `characters/ 根目录里的文件不在退出清单里，封口后仍留在原处：${item.path}`,
        action: '补上可识别的 `type`（或把它移进 characters/<卷>/）后重新生成迁移计划；'
          + '封口检查只认得带 type 的卡，其余文件会一直留在根目录',
      })
    }
  }
  for (const item of retire) {
    if (item.card_tier === 'secondary') {
      unresolved.push({
        topic: `来源复合卡尚未完成多对象拆分：${item.object_id}`,
        action: '退出到历史区后按 tavern_extraction_plan.py 重新拆分；'
          + '不能把整卡当成拆分已完成',
      })
    }
  }

  const plan = {
    schema_version: MIGRATION_SCHEMA_VERSION,
    mode: 'contract-migration',
    migration_id: id,
    story_bible_dir: basename(base),
    volume: token,
    target_contract_version: CONTRACT_VERSION,
    date,
    inventory: data,
    entity_map: Object.fromEntries(entityMap),
    entities,
    backfill,
    retire,
    relocate,
    pictures,
    manifest_roles: manifestRoles,
    unresolved,
    story_bible_prefix: prefix,
    writes_files: false,
    notes: '只读计划；执行见 apply_migration_plan()。迁移**不修改正文事实**，'
      + '只回填身份元数据、退出旧位置并建立登记表/清单。',
  }
  plan.plan_digest = digestJson(
    Object.fromEntries(Object.entries(plan).filter(([key]) => key !== 'plan_digest')),
  )
  return plan
}

/**
 * 核对计划里每个前置摘要；失配即拒绝执行（不静默覆盖作者的改动）。
 *
 * 同时核对计划自带的**每一个**路径（源、`backup_path`、`target_path`）：这是任何
 * 副作用之前唯一一次能把"计划要把内容写到库外"拦下来的地方，而计划是外部输入。
 * @param {string} root - story-bible 根目录。
 * @param {Record<string, any>} plan - 迁移计划。
 * @returns {Array<{path: string, reason: string}>} 失配列表（空表示全部对得上）。
 */
export function preconditions(root, plan) {
  const base = String(root)
  const prefix = String(plan.story_bible_prefix || 'story-bible/')
  /** @type {Array<{path: string, reason: string}>} */
  const mismatches = []
  const items = [
    ...(plan.backfill ?? []), ...(plan.retire ?? []), ...(plan.relocate ?? []),
  ]
  for (const item of items) {
    const relative = String(item.path)
    const source = resolvePlanPath(base, prefix, relative)
    if (!source.ok) {
      mismatches.push({ path: relative, reason: source.reason })
      continue
    }
    for (const field of ['backup_path', 'target_path']) {
      if (item[field] === undefined || item[field] === null) continue
      const destination = resolvePlanPath(base, prefix, item[field])
      if (!destination.ok) mismatches.push({ path: String(item[field]), reason: destination.reason })
    }
    const expected = item.before_sha256 || item.sha256
    const actual = isFile(source.absolute) ? sha256(source.absolute) : null
    if (actual !== expected) {
      mismatches.push({
        path: relative,
        reason: actual ? '目标在计划生成之后被改动' : '目标在计划生成之后被删除',
      })
    }
  }
  return mismatches
}

/**
 * 执行迁移：回填 → 退出旧位置 → 建立登记表/清单/配置骨架 → 记录事务日志。
 *
 * 每一步都先核对摘要；失败时保留明确的 `partial` 状态与已完成的清单。
 *
 * 副作用：写 `story-bible/**` 与 `_meta/迁移日志/<migration-id>.json`（**逐步 flush**，
 * 因此中途失败时日志已记下"做到哪一步"）。
 * @param {string} root - story-bible 根目录。
 * @param {Record<string, any>} plan - 迁移计划。
 * @param {{confirmation?: string|null}} [options] - 作者确认的计划摘要；给了就必须匹配。
 * @returns {{migration_id: string, status: string, written: string[], backfilled: string[],
 *   retired: Array<{from: string, to: string}>, conflicts: Array<{path: string, reason: string}>,
 *   relocated: Array<{from: string, to: string}>,
 *   preserved: Array<{path: string, backup: string}>, log: string, complete: boolean}} 执行结果。
 *   `preserved` 是被覆盖前存进迁移备份区的文件（目前只有已存在的分卷清单）。
 * @throws {MigrationError} 摘要不一致或前置条件失配时。
 */
export function applyMigrationPlan(root, plan, options = {}) {
  const confirmation = option(options, 'confirmation', 'confirmation', null)
  const base = String(root)
  if (confirmation !== null && confirmation !== plan.plan_digest) {
    throw new MigrationError('确认摘要与计划摘要不一致：计划内容已变化，请重新生成并重新审阅')
  }
  const mismatches = preconditions(base, plan)
  if (mismatches.length > 0) {
    throw new MigrationError('迁移前置条件失配：' + mismatches
      .map((item) => `${item.path}（${item.reason}）`).join('；'))
  }

  const prefix = String(plan.story_bible_prefix || 'story-bible/')
  const migrationId = String(plan.migration_id)
  const logPath = join(base, MIGRATION_LOG_DIR, `${migrationId}.json`)
  /** @type {Record<string, any>} */
  const log = {
    schema_version: 1,
    migration_id: migrationId,
    plan_digest: plan.plan_digest ?? null,
    status: 'partial',
    backfilled: [],
    retired: [],
    created: [],
    conflicts: [],
    preserved: [],
  }
  /** @type {string[]} */
  const written = []

  /** 把当前日志刷到盘上（源实现同样是"每步一刷"）。 */
  const flush = () => {
    mkdirSync(dirname(logPath), { recursive: true })
    atomicWriteText(logPath, jsonText(log))
  }

  flush()

  for (const item of plan.backfill ?? []) {
    const resolved = resolvePlanPath(base, prefix, item.path)
    if (!resolved.ok) {
      log.conflicts.push({ path: String(item.path), reason: resolved.reason })
      continue
    }
    const target = resolved.absolute
    const current = isFile(target) ? sha256(target) : null
    if (current !== item.before_sha256) {
      log.conflicts.push({ path: item.path, reason: '回填前目标已被改动' })
      continue
    }
    atomicWriteText(target, String(item.content))
    log.backfilled.push(item.path)
    written.push(item.path)
    flush()
  }

  for (const item of plan.retire ?? []) {
    const resolvedSource = resolvePlanPath(base, prefix, item.path)
    const resolvedBackup = resolvePlanPath(base, prefix, item.backup_path)
    if (!resolvedSource.ok || !resolvedBackup.ok) {
      log.conflicts.push({
        path: String(item.path),
        reason: resolvedSource.ok ? resolvedBackup.reason : resolvedSource.reason,
      })
      continue
    }
    const source = resolvedSource.absolute
    const backup = resolvedBackup.absolute
    const current = isFile(source) ? sha256(source) : null
    if (current !== item.sha256) {
      log.conflicts.push({ path: item.path, reason: '退出前源文件已被改动' })
      continue
    }
    mkdirSync(dirname(backup), { recursive: true })
    renameSync(source, backup)
    log.retired.push({ from: item.path, to: item.backup_path })
    written.push(item.backup_path)
    flush()
  }

  for (const item of plan.relocate ?? []) {
    const resolvedSource = resolvePlanPath(base, prefix, item.path)
    const resolvedTarget = resolvePlanPath(base, prefix, item.target_path)
    if (!resolvedSource.ok || !resolvedTarget.ok) {
      log.conflicts.push({
        path: String(item.path),
        reason: resolvedSource.ok ? resolvedTarget.reason : resolvedSource.reason,
      })
      continue
    }
    const source = resolvedSource.absolute
    const target = resolvedTarget.absolute
    const current = isFile(source) ? sha256(source) : null
    if (current !== item.sha256) {
      log.conflicts.push({ path: item.path, reason: '重新落点前源文件已被改动' })
      continue
    }
    mkdirSync(dirname(target), { recursive: true })
    atomicWriteText(target, String(item.content))
    unlinkSync(source)
    if (!Array.isArray(log.relocated)) log.relocated = []
    log.relocated.push({ from: item.path, to: item.target_path })
    written.push(item.target_path)
    flush()
  }

  // 登记表 / 分卷清单 / 配置骨架：都写成"已确认事实之外"的中性内容。
  const registry = join(base, ENTITY_REGISTRY_PATH)
  if (!isFile(registry)) {
    const payload = {
      schema_version: 1,
      contract_version: CONTRACT_VERSION,
      entities: plan.entities ?? [],
    }
    const target = join(base, ENTITY_REGISTRY_PATH)
    mkdirSync(dirname(target), { recursive: true })
    atomicWriteText(target, plainJson(payload))
    log.created.push(`${prefix}${ENTITY_REGISTRY_PATH}`)
    written.push(`${prefix}${ENTITY_REGISTRY_PATH}`)
    flush()
  }

  const manifest = join(base, VOLUME_MANIFEST_DIR, `${plan.volume}.json`)
  mkdirSync(dirname(manifest), { recursive: true })
  const manifestPayload = {
    schema_version: 1,
    contract_version: CONTRACT_VERSION,
    volume: plan.volume,
    state_basis: 'initial',
    roles: plan.manifest_roles ?? [],
    unresolved: plan.unresolved ?? [],
    source: { kind: 'migration', migration_id: migrationId },
  }
  const manifestText = plainJson(manifestPayload)
  // 分卷清单是"本卷采用与有效对象选择"的权威文件，作者可能已经策展过它
  // （`role_state` 改 optional、加过角色、写过 unresolved）。原先这里无条件覆写，
  // 而且没有任何诊断：作者的手工决定被替换成迁移推导出来的一份，`status` 照样报
  // `complete`。登记表那边有 `if (!isFile(registry))` 守着不覆写，清单这边没有——
  // 两处的差别没有理由。清单必须写成迁移推导的结果（它就是迁移建立的），但**覆盖前
  // 先把旧内容存进迁移备份区并记进日志**，让"被替换掉的是什么"可查。
  if (isFile(manifest) && readSourceText(manifest) !== manifestText) {
    const preserved = join(
      base, MIGRATION_BACKUP_ROOT, migrationId, VOLUME_MANIFEST_DIR, `${plan.volume}.json`,
    )
    mkdirSync(dirname(preserved), { recursive: true })
    copyFileSync(manifest, preserved)
    log.preserved.push({
      path: `${prefix}${VOLUME_MANIFEST_DIR}/${plan.volume}.json`,
      backup: posixRelative(preserved, base),
    })
  }
  atomicWriteText(manifest, manifestText)
  log.created.push(`${prefix}${VOLUME_MANIFEST_DIR}/${plan.volume}.json`)
  written.push(`${prefix}${VOLUME_MANIFEST_DIR}/${plan.volume}.json`)
  flush()

  const progress = join(base, '_meta', '建库进度.json')
  if (isFile(progress)) {
    // 解析失败不能直接抛出：这一步发生在 backfill / retire / relocate 已经落盘并
    // flush 之后，一句 JSONDecodeError 会把"迁移做到哪一步"从结果里抹掉。记成冲突，
    // 让状态诚实地停在 `partial`。
    let parsed = null
    try {
      parsed = parseJson(readSourceText(progress))
    } catch (error) {
      log.conflicts.push({
        path: `${prefix}_meta/建库进度.json`,
        reason: `进度文件无法解析（${pythonExceptionName(error)}），未改写它的契约版本声明`,
      })
    }
    if (parsed !== null) {
      const payload = parsed.value
      if (isMapping(payload) && payload.contract_version !== CONTRACT_VERSION) {
        payload.contract_version = CONTRACT_VERSION
        atomicWriteText(progress, plainJson(payload, parsed.rawNumbers))
        log.created.push(`${prefix}_meta/建库进度.json`)
        written.push(`${prefix}_meta/建库进度.json`)
        flush()
      }
    }
  }

  // 作者配置：从散文里"推导"档位属于模型任务，脚本只建**未决骨架**并把待确认项记下来。
  // 迁移不替作者决定档位——那会是"看起来像默认档"的静默替答。
  const policyPath = join(base, AUTHORING_POLICY_PATH)
  if (!isFile(policyPath)) {
    const skeleton = emptyPolicy()
    skeleton.migration_notes = [
      '本文件由迁移建立，状态是 unresolved：档位与频率尚未经作者确认。',
      '请对照 project/作品定位.md、作者确认记录与局部裁定完成 P0 确认；',
      '存在冲突或表述不明确时保持 unresolved，不要按最贴近的标签补齐。',
    ]
    mkdirSync(dirname(policyPath), { recursive: true })
    atomicWriteText(policyPath, plainJson(skeleton))
    log.created.push(`${prefix}${AUTHORING_POLICY_PATH}`)
    written.push(`${prefix}${AUTHORING_POLICY_PATH}`)
    flush()
  }

  log.status = log.conflicts.length === 0 ? 'complete' : 'partial'
  flush()
  return {
    migration_id: migrationId,
    status: log.status,
    written,
    backfilled: log.backfilled,
    retired: log.retired,
    conflicts: log.conflicts,
    relocated: log.relocated ?? [],
    preserved: log.preserved,
    log: `${prefix}${MIGRATION_LOG_DIR}/${migrationId}.json`,
    complete: log.status === 'complete',
  }
}

/**
 * 迁移封口硬校验：`characters/` 根目录**不得**残留角色正文 Markdown。
 * @param {string} root - story-bible 根目录。
 * @returns {{ok: boolean, leftovers: string[], message: string}} 封口结论。
 */
export function sealCheck(root) {
  const base = String(root)
  /** @type {string[]} */
  const leftovers = []
  for (const path of globBySuffix(join(base, 'characters'), '.md')) {
    const text = readCardText(path)
    const [head, , ok] = frontmatter(text)
    if (ok && Object.hasOwn(BACKFILL_SCOPE, getValue(head, 'type') || '')) {
      leftovers.push(posixRelative(path, base))
    }
  }
  return {
    ok: leftovers.length === 0,
    leftovers,
    message: leftovers.length > 0
      ? 'characters/ 根目录仍有角色/世界正文卡：迁移未完成'
      : 'characters/ 根目录只承担容器作用，封口通过',
  }
}

/**
 * 契约层审计里**不算阻塞**的诊断码（演练通过判定时排除）。
 *
 * 这些是"还没做"（未决配置、未生成/未核验立绘、required 角色缺失）——它们是待办，
 * 不是迁移本身把库改坏了。
 */
const REHEARSAL_ALLOWED_CONTRACT_CODES = Object.freeze(new Set([
  'AUTHORING_POLICY_UNRESOLVED', 'AUTHORING_POLICY_MISSING',
  'ILLUSTRATION_MISSING', 'ILLUSTRATION_UNVERIFIED',
  'ILLUSTRATION_MATERIAL_MISSING', 'ROLE_REQUIRED_MISSING',
]))

/**
 * 在**工作副本**上跑完整迁移并给出报告；源库全程只读。
 *
 * 副作用：删除并重建 `workDir`，然后在副本里写入。`sourceRoot` 只被读取。
 * @param {string} sourceRoot - 源 story-bible 目录。
 * @param {{workDir: string} & Record<string, any>} options - `workDir` 是工作副本路径，
 *   其余字段原样透传给 {@link planMigration}（`volume` / `migrationId` / `date` / `projectRoot`）。
 * @returns {Record<string, any>} 演练报告（`mode: "migration-rehearsal"`）。
 */
export function rehearsal(sourceRoot, options) {
  const workDir = option(options, 'workDir', 'work_dir', undefined)
  const kwargs = { ...options }
  delete kwargs.workDir
  delete kwargs.work_dir
  const source = String(sourceRoot)
  const work = resolveWorkDir(source, workDir)
  if (existsSync(work)) rmSync(work, { recursive: true, force: true })
  cpSync(source, work, { recursive: true })
  const plan = planMigration(work, kwargs)
  const result = applyMigrationPlan(work, plan)
  const seal = sealCheck(work)

  const structureErrors = validate(work).filter((item) => item.level === 'error')
  const contract = auditContract(work, plan.volume)
  const contractErrors = (contract.findings ?? []).filter((item) => item.level === 'error')
  return {
    mode: 'migration-rehearsal',
    source: posixPath(source),
    work_copy: posixPath(work),
    plan_digest: plan.plan_digest ?? null,
    migration: result,
    seal,
    structure_errors: structureErrors.map((item) => ({ ...item })),
    contract_errors: contractErrors,
    backfilled: result.backfilled.length,
    retired: result.retired.length,
    passed: Boolean(result.complete) && seal.ok && structureErrors.length === 0
      && !contractErrors.some((item) => !REHEARSAL_ALLOWED_CONTRACT_CODES.has(item.code)),
  }
}

// --------------------------------------------------------------------------- //
// 契约版本提升（v2 → v3）
// --------------------------------------------------------------------------- //

/**
 * 声明契约版本的文件（相对 story-bible）。三处必须**同时**改：任何一处落后都会让
 * "当前版本是多少"取决于读哪一份文件。
 */
export const CONTRACT_DECLARATION_FILES = Object.freeze([
  PROGRESS_PATH,
  ENTITY_REGISTRY_PATH,
  `${VOLUME_MANIFEST_DIR}/*.json`,
])

/**
 * 库里**实际声明了** `contract_version` 的文件（确定性排序，不含历史区）。
 * @param {string} base - story-bible 根目录。
 * @returns {string[]} 绝对路径列表。
 */
function declaredVersionFiles(base) {
  /** @type {string[]} */
  const found = []
  const progress = join(base, PROGRESS_PATH)
  if (isFile(progress)) found.push(progress)
  const registry = join(base, ENTITY_REGISTRY_PATH)
  if (isFile(registry)) found.push(registry)
  const manifestDir = join(base, VOLUME_MANIFEST_DIR)
  if (isDir(manifestDir)) found.push(...globBySuffix(manifestDir, '.json'))
  return found.filter((path) => !isExcludedHistoryPath(posixRelative(path, base)))
}

/**
 * 生成"契约版本提升"计划（**只读**）。
 *
 * 为什么版本提升要单独走一遍计划而不是直接改数字：声明版本本身就是**权威状态**。
 * 在没有任何核对的情况下把它从 2 改成 3，等于向所有读者宣称"这个库满足证据契约"，
 * 而库里的内容可能根本不符合。计划因此先做三件事：
 *
 * 1. 读出**所有**声明处，确认它们彼此一致（不一致先解决，不允许"改了新的、旧的还留着"）；
 * 2. 跑一次结构审计与封口检查：有阻塞项时**拒绝**提升，并逐条列出原因；
 * 3. 给出逐文件的目标版本与摘要，供作者审阅后再执行。
 *
 * `target` 默认为本实现支持的版本；不允许**降级**（那会静默丢弃 v3 才有的约束）。
 * @param {string} root - story-bible 根目录。
 * @param {{target?: number, date?: string}} [options] - 目标版本与日期。
 * @returns {Record<string, any>} 版本提升计划。
 */
export function planVersionBump(root, options = {}) {
  const target = option(options, 'target', 'target', CONTRACT_VERSION)
  const date = option(options, 'date', 'date', '1970-01-01')
  const base = String(root)
  const current = readContractVersion(base)
  const position = contractVersionPosition(current)

  /** @type {Array<Record<string, any>>} */
  const declarations = []
  /** @type {Set<number>} */
  const seenVersions = new Set()
  for (const path of declaredVersionFiles(base)) {
    let payload
    try {
      payload = parseJson(readSourceText(path)).value
    } catch (error) {
      declarations.push({
        path: posixRelative(path, base),
        version: null,
        error: `${pythonExceptionName(error)}: ${errorMessageOf(error)}`,
        sha256: sha256(path),
      })
      continue
    }
    const version = isMapping(payload) ? payload.contract_version : null
    const isInt = typeof version === 'number' && Number.isInteger(version)
    if (isInt) seenVersions.add(version)
    declarations.push({
      path: posixRelative(path, base),
      version: isInt ? version : null,
      sha256: sha256(path),
      target,
      changed: version !== target,
    })
  }

  /** @type {string[]} */
  const blocking = []
  if (position === 'unsupported') {
    blocking.push(
      `库声明的契约版本 ${current} 高于本实现支持的 ${CONTRACT_VERSION}：`
      + '版本提升无从谈起，请先升级设定侧技能',
    )
  }
  if (target < CONTRACT_VERSION) {
    blocking.push(
      `目标版本 ${target} 低于本实现支持的 ${CONTRACT_VERSION}：`
      + '降级会静默丢弃新版本的约束，必须显式走迁移而不是改数字',
    )
  }
  if (target <= current) {
    blocking.push(`当前版本已经是 ${current}，无需提升（目标 ${target}）`)
  }
  if (seenVersions.size > 1) {
    blocking.push(
      '库内契约版本声明不一致（'
      + [...seenVersions].sort((left, right) => left - right).map(String).join('、')
      + '）：先统一再提升，不能一部分文件留在旧版本',
    )
  }
  if (declarations.length === 0) {
    blocking.push('库里找不到任何契约版本声明文件：这不是版本提升，而是建库')
  }
  for (const item of declarations) {
    if (item.error) blocking.push(`${item.path} 无法解析：${item.error}`)
  }

  // 结构门禁：只有在库里**当前就**没有结构错误时才允许宣称它满足新契约。
  /** @type {Array<{code: string, path: string, message: string}>} */
  let structureErrors = []
  /** @type {{ok: boolean, leftovers: string[], message: string}} */
  let seal = { ok: true, leftovers: [], message: '' }
  if (blocking.length === 0) {
    structureErrors = validate(base)
      .filter((item) => item.level === 'error')
      .map((item) => ({ code: item.code, path: item.path, message: item.message }))
    seal = sealCheck(base)
    if (structureErrors.length > 0) {
      blocking.push(`结构审计仍有 ${structureErrors.length} 个错误：版本提升不得掩盖它们`)
    }
    if (!seal.ok) blocking.push(`封口检查未通过：${seal.message}`)
  }

  const plan = {
    schema_version: MIGRATION_SCHEMA_VERSION,
    mode: 'contract-version-bump',
    story_bible_dir: basename(base),
    story_bible_prefix: storyBiblePrefix(base),
    date,
    current_contract_version: current,
    current_position: position,
    target_contract_version: target,
    previous_contract_version: PREVIOUS_CONTRACT_VERSION,
    declarations,
    structure_errors: structureErrors,
    seal,
    blocking_reasons: blocking,
    ready_to_apply: blocking.length === 0,
    writes_files: false,
    notes: '版本提升只改声明，不改正文事实。执行前请先跑 '
      + '`validate_story_bible.py` 与 `audit_story_bible.py`；'
      + '有阻塞项时提升被拒绝，而不是带着错误宣称合规。',
  }
  plan.plan_digest = digestJson(
    Object.fromEntries(Object.entries(plan).filter(([key]) => key !== 'plan_digest')),
  )
  return plan
}

/**
 * 执行版本提升：逐文件改 `contract_version`，先备份、后校验、写事务日志。
 *
 * 顺序刻意固定（方案 11.3）：
 *
 * `校验计划 → 复核前置摘要 → 备份 → 逐文件改写 → 重新读回核对 → 写日志`
 *
 * 重新读回核对是关键：只写不读的话，"某个文件其实没写进去"会被报告成成功，
 * 而版本声明**正是**后续所有读取的依据。
 * @param {string} root - story-bible 根目录。
 * @param {Record<string, any>} plan - 版本提升计划。
 * @param {{confirmation?: string|null}} [options] - 作者确认的计划摘要；给了就必须匹配。
 * @returns {Record<string, any>} 执行日志（含 `log` 字段指向落盘路径）。
 * @throws {MigrationError} 计划不是版本提升、有阻塞项、或库版本已变时。
 */
export function applyVersionBump(root, plan, options = {}) {
  const confirmation = option(options, 'confirmation', 'confirmation', null)
  const base = String(root)
  if (confirmation !== null && confirmation !== plan.plan_digest) {
    throw new MigrationError('版本提升计划摘要与计划本身不一致：计划内容已变化，请重新审阅')
  }
  if (plan.mode !== 'contract-version-bump') {
    throw new MigrationError('计划不是 contract-version-bump：拒绝执行')
  }
  if (!plan.ready_to_apply) {
    throw new MigrationError(
      '版本提升计划仍有阻塞项，拒绝执行：' + (plan.blocking_reasons ?? []).join('；'),
    )
  }
  const current = readContractVersion(base)
  if (current !== plan.current_contract_version) {
    throw new MigrationError(
      `库的契约版本已从 ${pyStr(plan.current_contract_version)} 变为 ${current}：`
      + '请重新生成计划',
    )
  }

  /** @type {Record<string, any>} */
  const log = {
    schema_version: MIGRATION_SCHEMA_VERSION,
    mode: 'contract-version-bump',
    story_bible_dir: basename(base),
    date: plan.date ?? null,
    plan_digest: plan.plan_digest ?? null,
    from: plan.current_contract_version ?? null,
    to: plan.target_contract_version ?? null,
    backups: [],
    written: [],
    conflicts: [],
    undo: [],
  }
  const target = Number(plan.target_contract_version)
  for (const item of plan.declarations ?? []) {
    const relative = String(item.path ?? '')
    // 计划自带的路径同样是外部输入：没有这一步，`../../../x.json` 会被当成
    // story-bible 内的声明处，先被备份、再被改写。
    if (!isSafeRelativePath(relative)) {
      log.conflicts.push({
        path: relative,
        reason: `路径不是 story-bible 内的规范化相对路径：${pyRepr(relative)}`,
      })
      continue
    }
    const path = join(base, ...relative.split('/'))
    if (!isFile(path)) {
      log.conflicts.push({ path: relative, reason: '文件在计划生成之后消失' })
      continue
    }
    if (sha256(path) !== item.sha256) {
      log.conflicts.push({ path: relative, reason: '文件在计划生成之后被改动' })
      continue
    }
    const parsed = parseJson(readSourceText(path))
    const payload = parsed.value
    if (!isMapping(payload)) {
      log.conflicts.push({ path: relative, reason: '顶层不是对象' })
      continue
    }
    const before = payload.contract_version
    if (before === target) continue
    const backup = join(
      base, MIGRATION_BACKUP_ROOT, `contract-version-${Number(plan.current_contract_version)}`, relative,
    )
    mkdirSync(dirname(backup), { recursive: true })
    copyFileSync(path, backup)
    log.backups.push({
      path: relative,
      backup: posixRelative(backup, base),
      sha256: item.sha256,
    })
    payload.contract_version = target
    atomicWriteText(path, plainJson(payload, parsed.rawNumbers))
    log.written.push(relative)
    log.undo.push({ path: relative, contract_version: before })
  }

  // 重新读回核对：声明类文件"写了但没写进去"必须被发现。
  /** @type {string[]} */
  const verified = []
  for (const relative of log.written) {
    const payload = parseJson(readSourceText(join(base, relative))).value
    if (isMapping(payload) && payload.contract_version === target) verified.push(relative)
    else log.conflicts.push({ path: relative, reason: '改后读回的版本不是目标版本' })
  }
  log.verified = verified
  const finalVersion = readContractVersion(base)
  log.complete = log.conflicts.length === 0
    && finalVersion === target
    && verified.length === log.written.length
  log.final_contract_version = finalVersion

  const logPath = join(
    base, MIGRATION_LOG_DIR,
    `contract-version-${String(plan.plan_digest ?? '').slice(0, 12)}.json`,
  )
  mkdirSync(dirname(logPath), { recursive: true })
  atomicWriteText(logPath, plainJson(log))
  return { ...log, log: posixRelative(logPath, base) }
}

/**
 * 在**工作副本**上演练版本提升；源库全程只读。
 *
 * 演练不是可选项：版本提升会让之后所有读取都按新契约进行，一旦库其实不满足新要求，
 * 问题会在**别的**环节（审计、交接、创作侧预检）才炸出来。先在副本上确认它能通过
 * 结构与封口检查，再动真库。
 * @param {string} sourceRoot - 源 story-bible 目录。
 * @param {{workDir: string, target?: number, date?: string}} options - 工作副本与目标版本。
 * @returns {Record<string, any>} 演练报告（`mode: "contract-version-bump-rehearsal"`）。
 */
export function rehearsalVersionBump(sourceRoot, options) {
  const workDir = option(options, 'workDir', 'work_dir', undefined)
  const target = option(options, 'target', 'target', CONTRACT_VERSION)
  const date = option(options, 'date', 'date', '1970-01-01')
  const source = String(sourceRoot)
  const work = resolveWorkDir(source, workDir)
  if (existsSync(work)) rmSync(work, { recursive: true, force: true })
  cpSync(source, work, { recursive: true })
  const plan = planVersionBump(work, { target, date })
  if (!plan.ready_to_apply) {
    return {
      mode: 'contract-version-bump-rehearsal',
      source: posixPath(source),
      work_copy: posixPath(work),
      plan_digest: plan.plan_digest ?? null,
      passed: false,
      blocking_reasons: plan.blocking_reasons,
      plan,
      result: null,
    }
  }
  const result = applyVersionBump(work, plan, { confirmation: plan.plan_digest })

  const structureErrors = validate(work).filter((item) => item.level === 'error')
  const seal = sealCheck(work)
  // 演练的意义在于"提升之后仍然读得通"：因此按新版本重新判定一次位置。
  const positionAfter = contractVersionPosition(readContractVersion(work))
  return {
    mode: 'contract-version-bump-rehearsal',
    source: posixPath(source),
    work_copy: posixPath(work),
    plan_digest: plan.plan_digest ?? null,
    result,
    from: plan.current_contract_version,
    to: plan.target_contract_version,
    position_after: positionAfter,
    seal,
    structure_errors: structureErrors
      .map((item) => ({ code: item.code, path: item.path, message: item.message })),
    passed: Boolean(result.complete) && seal.ok && structureErrors.length === 0
      && positionAfter === 'supported',
  }
}

/** 本模块的公开名字（对应源 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'BACKFILL_SCOPE',
  'CONTRACT_DECLARATION_FILES',
  'MIGRATION_SCHEMA_VERSION',
  'MigrationError',
  'applyMigrationPlan',
  'applyVersionBump',
  'backfillCardText',
  'inventory',
  'planMigration',
  'planVersionBump',
  'preconditions',
  'rehearsal',
  'rehearsalVersionBump',
  'sealCheck',
  'storyBiblePrefix',
])