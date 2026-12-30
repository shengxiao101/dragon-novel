/**
 * 对 story-bible 目录执行无依赖的结构检查。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/validation.py`（850 行）。
 *
 * 本模块是**只读**的：入口 {@link validate} 用 `@scoped` 等价物包住整次遍历，
 * 用 `textcache` 按文件记忆读取结果（同一目标文件在锚点检查里被反复取用）。
 *
 * 行为契约：
 * - 所有返回值都是 {@link import('../lib/diagnostics.js').Issue} 数组，按产生顺序排列，
 *   **不排序**（调用方用 `sortIssues` 自行排序）；诊断码与中文文案与源实现逐字符一致。
 * - 路径一律以 `/` 拼接（Python `Path` 在 Windows 上 `str()` 产出 `\`，但源实现里
 *   逐文件相对路径一律经 `relative_to()` 后用于构造 POSIX 风格比较键；JS 侧统一
 *   `/`，避免同一库在两侧产出不同的诊断 path 文本）。
 *
 * @module story-bible/validation
 */

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

import {
  ID_RE,
  PLACEHOLDER_RE,
  REQUIRED_FIELDS,
  VALID_ADOPTION_STATUSES,
  VALID_SCOPES,
  VALID_STATE_BASIS,
  VALID_STATUSES,
  VALID_TYPES,
  isValidId,
  parseFrontmatter as parseContractFrontmatter,
} from './contracts.js'
import { issue } from '../lib/diagnostics.js'
import {
  entityAliasIndex,
  isValidEntityId,
  loadEntityRegistry,
  roleConflicts,
} from './identity.js'
import {
  CONTAINER_ONLY_TYPES,
  SCOPE_GLOBAL,
  isNewContract,
  normalizeVolumeToken,
  pathMatchesRouting,
  typeDirectory,
} from './object-paths.js'
import {
  DERIVED_ROOT_PARTS,
  hasReparseComponent,
  isExcludedHistoryPath,
  isReparsePoint,
} from '../lib/paths.js'
import { readSourceText, scoped } from './textcache.js'

/** 索引必须包含的章节标题（依次检查，缺一个报一条）。 */
export const INDEX_SECTIONS = Object.freeze(['使用边界', '目录地图', '按任务加载', '当前状态'])

/** 被当作 story-bible 入口、因此不参与逐文件扫描的文件名。 */
export const INDEX_NAMES = Object.freeze(new Set(['索引.md', 'INDEX.md']))

/** `_meta/` 下豁免扫描的模板类文件。 */
const META_TEMPLATE_NAMES = Object.freeze(
  new Set(['契约.md', '决策记录.md', 'ID登记表.md', '变更计划协议.md', '篇幅规划.md']),
)

/** 卷纲索引（同样不参与逐文件扫描）。 */
const VOLUME_INDEX_NAME = '卷纲索引.md'

/** Markdown 行内链接；`(?<!!)` 排除图片语法。 */
export const LINK_RE = /(?<!!)\[[^\]]*\]\(([^)]+)\)/g

/** ID 登记表里的反引号 token。 */
export const REGISTRY_TOKEN_RE = /`([^`]+)`/g

/** ISO 日期的字面形状（不判月份/日号的合法性）。 */
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// 预编译：原来在按文件调用的热路径里用字符串模式走 re.sub/match，每次都要过一遍 re 缓存。
const FENCE_BACKTICK_RE = /```[\s\S]*?```/g
const FENCE_TILDE_RE = /~~~[\s\S]*?~~~/g
const FRAGMENT_STRIP_RE = /[^a-z0-9\u4e00-\u9fff -]/g

// activation 深校验：字段名白名单与枚举，与 schemas/story-bible.schema.json 保持对等。
export const ACTIVATION_ARRAY_FIELDS = Object.freeze([
  'keywords', 'aliases', 'characters', 'locations', 'events', 'secondary_keywords', 'inclusion_group',
])
export const ACTIVATION_BOOLEAN_FIELDS = Object.freeze([
  'always_on', 'never', 'recursive', 'group_override', 'prevent_recursion', 'exclude_recursion', 'ignore_budget',
])
export const ACTIVATION_COUNT_FIELDS = Object.freeze([
  'scan_span', 'recursion_max_depth', 'recursion_delay', 'sticky_chapters', 'cooldown_chapters',
])
export const ACTIVATION_RANGE_FIELDS = Object.freeze(['volume_range', 'chapter_range'])
export const ACTIVATION_SELECTIVE_LOGIC = Object.freeze(['AND_ANY', 'ALL', 'NOT_ANY', 'NOT_ALL'])
export const ACTIVATION_PLACEMENTS = Object.freeze(['volume_head', 'task_adjacent', 'named_slot'])
export const ACTIVATION_KNOWN_FIELDS = Object.freeze(new Set([
  ...ACTIVATION_ARRAY_FIELDS,
  ...ACTIVATION_BOOLEAN_FIELDS,
  ...ACTIVATION_COUNT_FIELDS,
  ...ACTIVATION_RANGE_FIELDS,
  'priority', 'selective_logic', 'delay_until_chapter', 'placement', 'slot_name',
]))

// ID 类字段（characters/locations/events/inclusion_group）：
// 仅当条目落在已登记的 Story Bible ID 命名空间内（如 CHAR-/LOC-/ITEM-）才用
// is_valid_id 校验格式；其余（自由关键词、EVENT-/GRP- 这类文档级标签）放行。
export const ACTIVATION_ID_FIELDS = Object.freeze(['characters', 'locations', 'events', 'inclusion_group'])
const ACTIVATION_ID_NAMESPACE_RE = /^(SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL)-/

/** ID 登记表里的命名空间前缀 token（单独出现时不算登记项）。 */
const REGISTRY_PREFIX_TOKENS = Object.freeze(
  new Set(['SB-', 'WB-', 'CHAR-', 'FAC-', 'LOC-', 'ITEM-', 'ARC-', 'VOL-']),
)

// --------------------------------------------------------------------------- #
// 小工具
// --------------------------------------------------------------------------- #

/**
 * 建一条诊断（薄封装，保留 Python 里 `_issue` 的默认 `level="error"` 语义）。
 * @param {string} code - 稳定诊断码。
 * @param {string} pathText - 项目相对路径或行标记。
 * @param {string} message - 中文说明。
 * @param {string} [level] - 严重级别，默认 `error`。
 * @returns {import('../lib/diagnostics.js').Issue} 诊断条目。
 */
function makeIssue(code, pathText, message, level = 'error') {
  return issue(code, pathText, message, level)
}

/**
 * Python `repr()` 的等价文本，用于诊断文案里的取值回显。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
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
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'object') {
    const body = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${body.join(', ')}}`
  }
  return String(value)
}

/**
 * Python `isinstance(value, Mapping)`：字典类对象（数组不算）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为映射。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python `dict.get`：只有**键不存在**时才用默认值。
 * @param {unknown} mapping - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺键时的默认值。
 * @returns {unknown} 取到的值。
 */
function getOr(mapping, key, fallback) {
  if (!isMapping(mapping)) return fallback
  return Object.hasOwn(mapping, key) ? mapping[key] : fallback
}

/**
 * Python `Path.parts`（`/` 与 `\` 都算分隔符；`/`、`.` 这类空段被丢掉）。
 * @param {string} value - 路径文本。
 * @returns {string[]} 段列表。
 */
function pathParts(value) {
  return String(value).replace(/\\/g, '/').split('/').filter((part) => part !== '' && part !== '.')
}

/**
 * 本机分隔符拼接（诊断 `path` 里回显的**字面量**路径用它）。
 *
 * 源实现写 `str(registry.relative_to(root))` 这种"字面量相对路径"，在 Windows 上
 * 产出 `_meta\ID登记表.md`。用 `path.join` 复刻同一规则。
 * @param {...string} segments - 段。
 * @returns {string} 拼接结果。
 */
function joinNative(...segments) {
  return path.join(...segments)
}

/**
 * 绝对路径 → 以 `root` 为基准的相对路径，分隔符用**本机路径分隔符**。
 *
 * 这是刻意的：源实现到处写 `str(path.relative_to(root))`，而 Python 的
 * `str(Path)` 在 Windows 上产出 `world\dup-a.md`、在 POSIX 上产出 `world/dup-a.md`。
 * 诊断 `path` 字段因此跟随平台，JS 侧用 `win32.sep` 复刻同一规则。
 * 唯一例外是 {@link pathMatchesRouting} 与 `roleConflicts` 的产出口径（它们内部
 * 已经 `replace("\\", "/")`），那两处的 `/` 由调用方直接使用，不走本函数。
 *
 * @param {string} candidate - 目标路径。
 * @param {string} root - 基准根目录。
 * @returns {string} 相对路径文本。
 */
function relTo(candidate, root) {
  const relative = path.relative(root, candidate)
  if (relative === '') return ''
  // Python 的 relative_to 在跨盘符时会抛 ValueError；源实现只在自己构造的路径上
  // 调用它，因此这条回退分支不可达，保留为防御性行为，不改变正常路径结果。
  if (relative.startsWith('..') || path.isAbsolute(relative)) return candidate
  return path.sep === '/' ? relative : relative.replace(/\//g, path.sep)
}

/**
 * 诊断用的绝对路径文本：与 Python `str(Path)` 一致（Windows 上用 `\`）。
 * @param {string} value - 路径。
 * @returns {string} 文本。
 */
function strPath(value) {
  return String(value)
}

/**
 * 遍历扫描范围内的 Markdown 正文文件。
 *
 * 排序口径对齐 Python：`sorted(root.rglob("*.md"), key=lambda item: (str(item).casefold(), str(item)))`。
 *
 * @param {string} root - story-bible 根目录（已 resolve）。
 * @param {string[]} rootParts - `root` 的绝对路径段（避免逐文件重复 split）。
 * @returns {string[]} 相对路径列表（`/` 分隔，已排序）。
 */
function detailFiles(root) {
  /** @type {string[]} */
  const kept = []
  /**
   * 递归遍历；`relativeDir` 是**相对 root 的 POSIX 目录**（根为 `''`）。
   * @param {string} current - 当前绝对目录。
   * @param {string} relativeDir - 相对 root 的 POSIX 目录。
   * @returns {void}
   */
  const walk = (current, relativeDir) => {
    let entries
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        // `rglob` 在 Windows 上把 Junction 当目录、把文件符号链接当文件。
        try {
          const status = fs.statSync(absolute)
          isDirectory = status.isDirectory()
          isFile = status.isFile()
        } catch {
          continue
        }
      }
      if (isDirectory) {
        walk(absolute, relative)
        continue
      }
      if (!isFile || !entry.name.endsWith('.md')) continue
      // 只扫正文卡：`_sources/`（来源归档）、`_exports/`（派生产物）、
      // `_meta/` 下的模板与清单都不是事实源，扫进来只会产出假缺陷。
      if (INDEX_NAMES.has(entry.name) || entry.name === VOLUME_INDEX_NAME) continue
      if (relativeDir === '_meta' && META_TEMPLATE_NAMES.has(entry.name)) continue
      const parts = relative.split('/')
      if (parts.includes('_meta') && parts.includes('templates')) continue
      // 迁移历史区：退出的旧对象正文只作历史证据，任何扫描都必须排除它。
      if (isExcludedHistoryPath(relative)) continue
      if (parts[0] === '_sources') continue
      // 派生产物（_exports/）：导出器产出的卡面没有 frontmatter，扫进来会变成
      // 12 条 FM_MISSING / FM_MISSING_FIELD —— 那是"派生物不是事实源"，不是缺陷。
      if (parts.length > 0 && DERIVED_ROOT_PARTS.has(parts[0])) continue
      kept.push(relative)
    }
  }
  walk(root, '')
  const decorated = kept.map((relative, index) => ({
    relative,
    absolute: path.join(root, ...relative.split('/')),
    // Python 排序键是含根目录的绝对路径；同根下与相对路径同序。
    sortKey: `${root}/${relative}`.toLowerCase(),
    index,
  }))
  decorated.sort((left, right) => {
    if (left.sortKey !== right.sortKey) return left.sortKey < right.sortKey ? -1 : 1
    if (left.absolute !== right.absolute) return left.absolute < right.absolute ? -1 : 1
    return left.index - right.index
  })
  return decorated.map((entry) => entry.relative)
}

/**
 * frontmatter 值 → 逐字段比较用的文本。
 *
 * 与 Python 的 `_metadata_text` 一致：列表渲染成 `[a,b]`（**无空格**），
 * `None` 渲染成空串，其余走 `str()`；映射值走 `repr()`（源实现里 `str(dict)`
 * 与 `repr(dict)` 同形）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function metadataText(value) {
  if (Array.isArray(value)) return `[${value.map((item) => pyStr(item)).join(',')}]`
  if (value === null || value === undefined) return ''
  if (isMapping(value)) return pyRepr(value)
  return pyStr(value)
}

/**
 * Python `str()` 的等价文本（`None` 渲染成 `None`）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  return pyRepr(value)
}

/**
 * Python `isinstance(value, int) and not isinstance(value, bool)`。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否是非布尔整数。
 */
function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

/** 每月天数（非闰年）；`_isValidDate` 用。 */
const MONTH_DAYS = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31])

/**
 * 是否为闰年（与 `datetime.date.fromisoformat` 的接受范围一致）。
 * @param {number} year - 年份。
 * @returns {boolean} 是否闰年。
 */
function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

/**
 * Python `datetime.date.fromisoformat(value)` 的可接受性判定。
 *
 * 只接受 `YYYY-MM-DD`：零填充必填、月 1–12、日 1–当月天数、闰年按公历。
 * 超出范围时源实现捕获 `ValueError` 返回 `false`，这里等价的返回 `false`。
 * @param {unknown} value - 日期文本。
 * @returns {boolean} 是否为有效日期。
 */
function isValidIsoDate(value) {
  if (typeof value !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12) return false
  let limit = MONTH_DAYS[month - 1]
  if (month === 2 && isLeapYear(year)) limit = 29
  return day >= 1 && day <= limit
}

/**
 * 某个 md 的行列表（走 textcache，同一目标文件在锚点检查里被反复取用）。
 *
 * Python 侧是 `lru_cache(maxsize=1024)`；这里用同容量的 Map 复刻 LRU 语义
 * （命中重排到末尾，超容逐出最旧键）。
 * @param {string} absolute - 绝对路径。
 * @returns {string[]} 行列表。
 */
const headingsCache = new Map()
const HEADINGS_CACHE_MAXSIZE = 1024

function headingsOf(absolute) {
  const hit = headingsCache.get(absolute)
  if (hit !== undefined) {
    headingsCache.delete(absolute)
    headingsCache.set(absolute, hit)
    return hit
  }
  const lines = splitLines(readSourceText(absolute))
  headingsCache.set(absolute, lines)
  if (headingsCache.size > HEADINGS_CACHE_MAXSIZE) {
    headingsCache.delete(headingsCache.keys().next().value)
  }
  return lines
}

/**
 * Python `str.splitlines()` 里项目文件会走到的子集：`\r\n`、`\r`、`\n` 都算断行。
 * @param {string} text - 文本。
 * @returns {string[]} 行列表。
 */
function splitLines(text) {
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * 标题行 → 锚点 slug。
 * @param {string} line - 原文行。
 * @returns {string} slug。
 */
function headingSlug(line) {
  let title = line.replace(/^[\s]+/, '').replace(/^#+/, '')
  title = title.replace(/^\s+/, '').replace(/\s+$/, '')
  title = title.replace(/\s+#+\s*$/, '')
  return title.toLowerCase().replace(FRAGMENT_STRIP_RE, '').replace(/ /g, '-')
}

/**
 * 链接片段 → slug。
 * @param {string} fragment - 片段文本。
 * @returns {string} slug。
 */
function slugifyFragment(fragment) {
  return String(fragment).toLowerCase().replace(FRAGMENT_STRIP_RE, '').replace(/ /g, '-')
}

/**
 * 同页 / 跨页锚点是否存在。
 *
 * 无片段、或目标不是文件时一律返回 `true`（源实现的宽松口径）。
 * @param {string} absolute - 目标文件绝对路径。
 * @param {string} fragment - 片段文本。
 * @returns {boolean} 锚点是否存在。
 */
function anchorExists(absolute, fragment) {
  if (!fragment || !isFileSync(absolute)) return true
  let headings
  try {
    headings = headingsOf(absolute)
  } catch {
    return false
  }
  const slug = slugifyFragment(fragment)
  const fragmentText = String(fragment).trim().toLowerCase()
  return headings.some((line) => (
    line.trim().toLowerCase() === fragmentText
    || (line.replace(/^\s+/, '').startsWith('#') && Boolean(slug) && slug === headingSlug(line))
  ))
}

/**
 * 文件 hash 是否存在（`Path.is_file()`，跟随链接）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否为普通文件。
 */
function isFileSync(target) {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * 目录是否存在（`Path.is_dir()`，跟随链接）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否为目录。
 */
function isDirSync(target) {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * 路径是否存在（`Path.exists()`，跟随链接）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否存在。
 */
function existsSync(target) {
  try {
    fs.statSync(target)
    return true
  } catch {
    return false
  }
}

/**
 * 分块 sha256（与 `hashlib.sha256` 的逐块读法一致，结果相同）。
 * @param {string} absolute - 文件绝对路径。
 * @returns {string} 小写十六进制摘要。
 */
function sha256FileHex(absolute) {
  const digest = createHash('sha256')
  const handle = fs.openSync(absolute, 'r')
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const read = fs.readSync(handle, chunk, 0, chunk.length, null)
      if (read <= 0) break
      digest.update(chunk.subarray(0, read))
    }
  } finally {
    fs.closeSync(handle)
  }
  return digest.digest('hex')
}

// --------------------------------------------------------------------------- #
// 链接检查
// --------------------------------------------------------------------------- #

/**
 * 检查一个文件的链接。
 *
 * `projectRoot` 由调用方算好传进来：原先每个文件都做一次 `root.parent.resolve()`，
 * 1684 个文件的库就是 1684 次多余的路径解析。
 *
 * @param {string} absolute - 文件绝对路径。
 * @param {string} root - story-bible 根目录（已 resolve）。
 * @param {string} projectRoot - 项目根目录（已 resolve）。
 * @param {string} nativeRelative - 该文件的**本机分隔符**相对路径（诊断 `path` 用它）。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkLinks(absolute, root, projectRoot, nativeRelative) {
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  const relative = nativeRelative
  let text
  try {
    text = readSourceText(absolute)
  } catch (error) {
    if (isEncodingError(error)) {
      return [makeIssue('FILE_ENCODING_INVALID', relative, '文件不是有效 UTF-8 文本')]
    }
    return [makeIssue('FILE_UNREADABLE', relative, `无法读取文件：${osErrorText(error)}`)]
  }
  text = text.replace(FENCE_BACKTICK_RE, '')
  text = text.replace(FENCE_TILDE_RE, '')
  LINK_RE.lastIndex = 0
  let match
  while ((match = LINK_RE.exec(text)) !== null) {
    const target = match[1].trim().replace(/^<+/, '').replace(/>+$/, '')
    if (target.startsWith('http://') || target.startsWith('https://')
      || target.startsWith('mailto:') || target.startsWith('//')) continue
    const hashAt = target.indexOf('#')
    const targetPath = (hashAt === -1 ? target : target.slice(0, hashAt)).split('?')[0]
    const fragment = hashAt === -1 ? '' : target.slice(hashAt + 1)
    if (!targetPath) {
      if (fragment && !anchorExists(absolute, fragment)) {
        issues.push(makeIssue('ANCHOR_MISSING', relative, `找不到同页锚点：${target}`))
      }
      continue
    }
    const resolved = path.resolve(path.dirname(absolute), ...targetPath.replace(/\\/g, '/').split('/'))
    const inside = path.relative(projectRoot, resolved)
    if (inside.startsWith('..') || path.isAbsolute(inside)) {
      issues.push(makeIssue('LINK_ESCAPE', relative, `链接超出项目根目录：${targetPath}`))
      continue
    }
    if (!existsSync(resolved)) {
      issues.push(makeIssue('LINK_BROKEN', relative, `断链：${targetPath}`))
      continue
    }
    if (isDirSync(resolved)) {
      if (!targetPath.endsWith('/')) {
        issues.push(makeIssue('LINK_TARGET_NOT_FILE', relative, `目录链接应以 / 结尾：${targetPath}`))
      }
      continue
    }
    if (!isFileSync(resolved)) {
      issues.push(makeIssue('LINK_TARGET_NOT_FILE', relative, `链接目标不是文件：${targetPath}`))
      continue
    }
    if (fragment && path.extname(resolved).toLowerCase() === '.md') {
      const headings = headingsOf(resolved)
      const slug = slugifyFragment(fragment)
      const found = headings.some((line) => (
        line.replace(/^\s+/, '').startsWith('#') && Boolean(slug) && slug === headingSlug(line)
      ))
      if (!found) issues.push(makeIssue('ANCHOR_MISSING', relative, `找不到锚点：${target}`))
    }
  }
  return issues
}

// --------------------------------------------------------------------------- #
// 来源清单
// --------------------------------------------------------------------------- #

/**
 * 读 `_meta/来源清单.json`。
 *
 * 返回 `[entries, issues]`：文件缺失**不是错误**（返回 `[null, []]`），解析失败或
 * 结构非法返回 `[null, [一条诊断]]`。
 *
 * @param {string} root - story-bible 根目录（已 resolve）。
 * @returns {[Record<string, Record<string, any>>|null, import('../lib/diagnostics.js').Issue[]]}
 *   清单条目（键是 `/` 分隔的相对路径）与诊断。
 */
function loadSourceManifest(root) {
  const manifestPath = path.join(root, '_meta', '来源清单.json')
  const manifestRelative = joinNative('_meta', '来源清单.json')
  if (!existsSync(manifestPath)) return [null, []]
  let payload
  try {
    payload = JSON.parse(readSourceText(manifestPath))
  } catch (error) {
    return [null, [makeIssue('SOURCE_MANIFEST_INVALID', manifestRelative, `来源清单无法读取：${errorText(error)}`)]]
  }
  if (!isMapping(payload) || !(payload.version === 1 || payload.version === 2) || !Array.isArray(payload.files)) {
    return [null, [makeIssue('SOURCE_MANIFEST_INVALID', manifestRelative, '来源清单必须包含 version=1/2 和 files 数组')]]
  }
  /** @type {Record<string, Record<string, any>>} */
  const entries = {}
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  for (const item of payload.files) {
    if (!isMapping(item) || typeof item.path !== 'string') {
      issues.push(makeIssue('SOURCE_MANIFEST_ENTRY_INVALID', manifestRelative, '来源清单条目必须包含字符串 path'))
      continue
    }
    const relative = item.path.replace(/\\/g, '/')
    if (Object.hasOwn(entries, relative)) {
      issues.push(makeIssue('SOURCE_MANIFEST_DUPLICATE_PATH', relative, '来源清单 path 重复'))
    }
    entries[relative] = item
  }
  return [entries, issues]
}

/**
 * 诊断里的异常文本：Python `f"{exc}"` 对应 `Error.message`，裸字符串异常取原文。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 文本。
 */
function errorText(error) {
  if (error instanceof Error) return error.message
  return pyStr(error)
}

/**
 * `OSError` 文案：Python 渲染成 `[Errno 2] 说明: '路径'`（Windows 上则是
 * `[WinError 2] 说明: '路径'`）。
 *
 * 说明文本取自 Node 错误的 `message`（`ENOENT: no such file or directory, open '…'`
 * 的中间段），与 CPython 用的系统错误串**在 Windows 上可能不同**（CPython 走宽字符
 * API、Node 走 ANSI API，中文系统下分别是"系统找不到指定的文件。"与 GBK 版本）。
 * 这一分支只在文件真的读不出来时走到，属尽力等价。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 文本。
 */
function osErrorText(error) {
  const code = error?.code
  const target = error?.path
  if (typeof code === 'string' && Object.hasOwn(ERRNO_BY_CODE, code) && typeof target === 'string') {
    const errno = ERRNO_BY_CODE[code]
    const label = process.platform === 'win32' ? `WinError ${errno}` : `Errno ${errno}`
    const message = String(error?.message ?? '')
    const firstComma = message.indexOf(', ')
    const secondComma = firstComma === -1 ? -1 : message.indexOf(', ', firstComma + 2)
    const detail = secondComma === -1
      ? message
      : message.slice(firstComma + 2, secondComma)
    return `[${label}] ${detail}: ${pyRepr(target)}`
  }
  return errorText(error)
}

/** Node 错误码 → POSIX errno。
 *
 * Windows 上 CPython 的 `errno` 是 C 运行时的 POSIX 号（缺文件 = 2），
 * 与 Node 的 `E.errno`（-4058，即 `0x10000 | 2` 的补码）**不同**，所以这张表
 * 以 POSIX 号为准，不从 Node 错误里取。
 */
const ERRNO_BY_CODE = Object.freeze({
  EPERM: 1, ENOENT: 2, ESRCH: 3, EINTR: 4, EIO: 5, ENXIO: 6, E2BIG: 7, ENOEXEC: 8,
  EBADF: 9, ECHILD: 10, EAGAIN: 11, ENOMEM: 12, EACCES: 13, EFAULT: 14, EBUSY: 16,
  EEXIST: 17, EXDEV: 18, ENODEV: 19, ENOTDIR: 20, EISDIR: 21, EINVAL: 22, ENFILE: 23,
  EMFILE: 24, ENOTTY: 25, EFBIG: 27, ENOSPC: 28, ESPIPE: 29, EROFS: 30, EMLINK: 31,
  EPIPE: 32, EDOM: 33, ERANGE: 34, ENAMETOOLONG: 36, ENOSYS: 38, ENOTEMPTY: 39,
  ELOOP: 40, EOVERFLOW: 75,
})

/**
 * 是否为 UTF-8 解码失败（对应 Python 的 `UnicodeError`）。
 * @param {unknown} error - 捕获到的异常。
 * @returns {boolean} 是否编码错误。
 */
function isEncodingError(error) {
  return error instanceof TypeError
    || error?.constructor?.name === 'InvalidCharacterError'
    || error?.name === 'InvalidCharacterError'
}

// --------------------------------------------------------------------------- #
// ID 登记表
// --------------------------------------------------------------------------- #

/**
 * 校验 `_meta/ID登记表.md` 的「## 当前登记」小节。
 *
 * 只检查反引号包裹的 token：非法/占位报 `ID_REGISTRY_INVALID`，重复报
 * `ID_REGISTRY_DUPLICATE`（重复项**同时**计数，因此三处重复会报两条）。
 * 登记表缺失时返回空数组。
 *
 * @param {string} root - story-bible 根目录（已 resolve）。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkIdRegistry(root) {
  const registry = path.join(root, '_meta', 'ID登记表.md')
  const registryRelative = joinNative('_meta', 'ID登记表.md')
  if (!existsSync(registry)) return []
  let text
  try {
    text = readSourceText(registry)
  } catch (error) {
    return [makeIssue('ID_REGISTRY_UNREADABLE', registryRelative, `ID 登记表无法读取：${osErrorText(error)}`)]
  }
  /** @type {Record<string, number>} */
  const seen = {}
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  let inCurrentSection = false
  for (const line of splitLines(text)) {
    if (line.startsWith('## ')) {
      inCurrentSection = line.trim() === '## 当前登记'
      continue
    }
    if (!inCurrentSection || !/^[-*|]/.test(line.replace(/^\s+/, ''))) continue
    REGISTRY_TOKEN_RE.lastIndex = 0
    let match
    while ((match = REGISTRY_TOKEN_RE.exec(line)) !== null) {
      const token = match[1].trim()
      if (REGISTRY_PREFIX_TOKENS.has(token)) continue
      if (!ID_RE.test(token) || PLACEHOLDER_RE.test(token)) {
        issues.push(makeIssue('ID_REGISTRY_INVALID', registryRelative, `ID 登记表包含非法或占位 ID：${token}`))
        continue
      }
      if (Object.hasOwn(seen, token)) {
        issues.push(makeIssue('ID_REGISTRY_DUPLICATE', registryRelative, `ID 登记表重复登记：${token}`))
      }
      seen[token] = (seen[token] ?? 0) + 1
    }
  }
  return issues
}

// --------------------------------------------------------------------------- #
// changelog / activation / allowed_pov
// --------------------------------------------------------------------------- #

/**
 * 轻量校验 changelog：数组、每项 `{date, note}`、date 为 ISO 日期。缺省即跳过。
 *
 * 源实现注释里记录的坑：`CHANGELOG_ITEM_INVALID` 分支曾因 f-string 花括号未转义而抛
 * `NameError`；本移植按**修正后**的源实现（花括号已转义）产出诊断，不复制崩溃。
 *
 * @param {string} relative - 项目相对路径。
 * @param {unknown} value - `changelog` 原始值。
 * @param {import('../lib/diagnostics.js').Issue[]} issues - 收集容器（**原地追加**）。
 * @returns {void}
 */
function checkChangelog(relative, value, issues) {
  if (!Array.isArray(value)) {
    issues.push(makeIssue('CHANGELOG_TYPE_INVALID', relative, 'changelog 必须是 {date, note} 数组'))
    return
  }
  value.forEach((item, index) => {
    if (!isMapping(item)) {
      issues.push(makeIssue('CHANGELOG_ITEM_INVALID', relative, `changelog[${index}] 必须是 {date, note} 对象`))
      return
    }
    const itemDate = getOr(item, 'date', '')
    const itemNote = getOr(item, 'note', '')
    if (!(typeof itemDate === 'string' && DATE_RE.test(itemDate))) {
      issues.push(makeIssue('CHANGELOG_DATE_INVALID', relative, `changelog[${index}].date 不是 ISO 日期：${pyStr(itemDate)}`))
    } else if (!isValidIsoDate(itemDate)) {
      issues.push(makeIssue('CHANGELOG_DATE_INVALID', relative, `changelog[${index}].date 不是有效日期：${itemDate}`))
    }
    if (!(typeof itemNote === 'string' && itemNote.trim() !== '')) {
      issues.push(makeIssue('CHANGELOG_NOTE_MISSING', relative, `changelog[${index}] 缺少非空 note`))
    }
  })
}

/**
 * 深校验单个对象的 activation 块。
 *
 * 与 schema 白名单/枚举保持对等：未知字段、类型不符、非法枚举、named_slot
 * 缺 slot_name 都报错；ID 类字段只校验 ID 格式，自由关键词放行。
 * `scan_span` 合法但**不生效**，始终额外产出一条 warning。
 *
 * @param {string} relative - 项目相对路径。
 * @param {unknown} activation - `activation` 原始值。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkActivation(relative, activation) {
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  if (!isMapping(activation)) {
    return [makeIssue('ACTIVATION_TYPE_INVALID', relative, 'activation 必须是映射（object），不能是字符串或数组')]
  }

  for (const [field, value] of Object.entries(activation)) {
    if (!ACTIVATION_KNOWN_FIELDS.has(field)) {
      issues.push(makeIssue('ACTIVATION_UNKNOWN_FIELD', relative, `activation 未登记字段：${field}`))
      continue
    }
    if (ACTIVATION_ARRAY_FIELDS.includes(field)) {
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, `activation.${field} 必须是字符串数组`))
        continue
      }
      if (value.length !== new Set(value).size) {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, `activation.${field} 不能包含重复项`))
      }
      if (ACTIVATION_ID_FIELDS.includes(field)) {
        for (const item of value) {
          // 只有落在已登记 ID 命名空间时才校验格式；自由关键词放行。
          if (ACTIVATION_ID_NAMESPACE_RE.test(item) && !isValidId(item)) {
            issues.push(makeIssue('ACTIVATION_ID_INVALID', relative, `activation.${field} 含非法 ID：${item}`))
          }
        }
      }
    } else if (ACTIVATION_BOOLEAN_FIELDS.includes(field)) {
      if (typeof value !== 'boolean') {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, `activation.${field} 必须是布尔值`))
      }
    } else if (ACTIVATION_COUNT_FIELDS.includes(field)) {
      if (!isInt(value) || value < 0) {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, `activation.${field} 必须是非负整数`))
      }
    } else if (ACTIVATION_RANGE_FIELDS.includes(field)) {
      if (!Array.isArray(value) || value.length !== 2 || value.some((item) => !isInt(item) || item < 1)) {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, `activation.${field} 必须是两个正整数的数组`))
      }
    } else if (field === 'priority') {
      if (!isInt(value)) {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, 'activation.priority 必须是整数'))
      }
    } else if (field === 'selective_logic') {
      if (!ACTIVATION_SELECTIVE_LOGIC.includes(value)) {
        issues.push(makeIssue('ACTIVATION_LOGIC_INVALID', relative, `activation.selective_logic 非法：${pyStr(value)}`))
      }
    } else if (field === 'delay_until_chapter') {
      if (!isInt(value) || value < 1) {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, 'activation.delay_until_chapter 必须是 ≥1 的整数'))
      }
    } else if (field === 'placement') {
      if (!ACTIVATION_PLACEMENTS.includes(value)) {
        issues.push(makeIssue('ACTIVATION_PLACEMENT_INVALID', relative, `activation.placement 非法：${pyStr(value)}`))
      }
    } else if (field === 'slot_name') {
      if (typeof value !== 'string') {
        issues.push(makeIssue('ACTIVATION_TYPE_INVALID', relative, 'activation.slot_name 必须是字符串'))
      }
    }
  }

  if (getOr(activation, 'placement', undefined) === 'named_slot') {
    const slotName = getOr(activation, 'slot_name', undefined)
    if (typeof slotName !== 'string' || slotName.trim() === '') {
      issues.push(makeIssue('ACTIVATION_SLOT_REQUIRED', relative, 'placement=named_slot 时必须提供非空 slot_name'))
    }
  }

  // scan_span 是**请求级**字段（ContextRequest.scan_span）：一次编译只有一份历史扫描
  // 文本，它同时喂给所有条目的关键词匹配，因此不存在"条目级 scan_span"这回事。
  // 创作侧只读 request.get("scan_span")，写了 activation.scan_span 也不会被读。
  // 这里保留字段（旧卡片不该因为一个无害字段突然报错），但必须让人看见它没生效——
  // 否则就是"文档 + schema 都认、运行时静默忽略"。
  if (Object.hasOwn(activation, 'scan_span')) {
    issues.push(makeIssue(
      'ACTIVATION_SCAN_SPAN_INERT', relative,
      'activation.scan_span 不生效：scan_span 是请求级字段（ContextRequest.scan_span），'
      + '一次编译只有一份历史扫描文本，无法按条目区分。请改在 ContextRequest 上声明',
      'warning',
    ))
  }
  return issues
}

/**
 * 校验顶层 `allowed_pov`（语义召回的 POV 白名单）。
 *
 * 这个字段此前只存在于创作侧：`novel-maker/runtime/canon_recall.py` 把它写进
 * SemanticIndex 文档的 metadata，`semantic_index.py` 据此过滤，而设定侧的 schema、
 * 模板与文档完全没有它——作者无从知道要写，第三道过滤因此恒为 `null`（不过滤）。
 * 现在登记进 schema 并在这里校验，消费方与产出方对齐。
 *
 * @param {string} relative - 项目相对路径。
 * @param {unknown} value - `allowed_pov` 原始值。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkAllowedPov(relative, value) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item)) {
    return [makeIssue(
      'ALLOWED_POV_INVALID', relative,
      'allowed_pov 必须是非空字符串数组（POV 角色 ID，如 [CHAR-SULI]）',
    )]
  }
  if (value.length !== new Set(value).size) {
    return [makeIssue('ALLOWED_POV_INVALID', relative, 'allowed_pov 不能包含重复项')]
  }
  return value
    .filter((item) => ACTIVATION_ID_NAMESPACE_RE.test(item) && !isValidId(item))
    .map((item) => makeIssue('ALLOWED_POV_ID_INVALID', relative, `allowed_pov 含非法 ID：${item}`))
}

/**
 * 章节卡不得声明 `activation`。
 *
 * 这不是洁癖，而是创作侧一条性能约定的**前提**：`compiler._story_bible_entries`
 * 按目录跳过 `volumes/<卷>/章节/`（那里的文件占库内文件数的九成以上）。跳过之所以
 * 与逐文件扫描**结果等价**，依据正是"章节卡不带 activation，注入门一律不放行"。
 *
 * 一旦有章节卡打破这条约定，创作侧会**静默地**不再注入它——所以在这里当错误报出来，
 * 而不是留到运行时才发现。要按章激活，把 activation 写到该章所属的**卷纲或单元卡**上
 * （那里允许声明）。
 *
 * @param {string} relative - 项目相对路径。
 * @param {Record<string, any>} metadata - 原始 frontmatter。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkChapterCardActivation(relative, metadata) {
  const parts = pathParts(String(relative).replace(/\\/g, '/'))
  if (!(parts.length >= 3 && parts[0] === 'volumes' && parts[2] === '章节')) return []
  if (!Object.hasOwn(metadata, 'activation')) return []
  return [makeIssue(
    'CHAPTER_CARD_ACTIVATION_FORBIDDEN', relative,
    '章节卡不得声明 activation：创作侧按目录跳过 volumes/<卷>/章节/，声明了也不会被注入。'
    + '要按章激活，请把 activation 写到该章所属的卷纲或单元卡上',
  )]
}

/**
 * 真相卡必须按模板写明 `## 本体` 下的『一句话真相：…』。
 *
 * 这不是格式洁癖：创作侧 `compiler._story_bible_truth_lookup` 正是从这一行取真相
 * 正文，取不到时**静默退化为文件标题**——于是注入给模型的"真相"只剩一个标题，
 * 真正的事实句从未进入写作上下文，而两侧都不报错。这里把该退化的前提机器化。
 *
 * `confirmed` 的真相卡缺这一行按**错误**报；草稿态按**警告**报，不阻塞"先建骨架、
 * 后补内容"的流程。
 *
 * @param {string} relative - 项目相对路径。
 * @param {Record<string, any>} metadata - 原始 frontmatter。
 * @param {string} text - 整卡文本。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkTruthCardBody(relative, metadata, text) {
  if (String(getOr(metadata, 'type', '')).trim() !== 'truth') return []
  let inBody = false
  for (const line of splitLines(text)) {
    const stripped = line.trim()
    if (stripped.startsWith('## ')) {
      inBody = stripped.includes('本体')
      continue
    }
    if (!inBody || !stripped.includes('一句话真相')) continue
    const parts = splitFirst(stripped, /[:：]/)
    if (parts.length === 2 && parts[1].trim() !== '') return []
  }
  const level = String(getOr(metadata, 'status', '')).trim() === 'confirmed' ? 'error' : 'warning'
  return [makeIssue(
    'TRUTH_CARD_BODY_INCOMPLETE', relative,
    '真相卡缺少 `## 本体` 下的『一句话真相：…』（且取值非空）：创作侧取不到这一行时'
    + '会静默退化成文件标题，真正的事实句不会进入写作上下文',
    level,
  )]
}

/**
 * `re.split(pattern, text, maxsplit=1)`：最多切一刀。
 * @param {string} text - 文本。
 * @param {RegExp} pattern - 分隔符（**不带** `g` 标志）。
 * @returns {string[]} 切片；无匹配时是单元素数组。
 */
function splitFirst(text, pattern) {
  const match = pattern.exec(text)
  if (match === null) return [text]
  return [text.slice(0, match.index), text.slice(match.index + match[0].length)]
}

/**
 * 主卡/副卡分层与兼容状态的静态校验（缺省无 card_tier 即主卡，保持旧项目不变）。
 *
 * 常量与 `./secondary-cards.js` 保持同源（`card_tier`、`secondary_compat`、`adjusted`）。
 * @param {string} relative - 项目相对路径。
 * @param {Record<string, any>} metadata - 原始 frontmatter。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkCardTier(relative, metadata) {
  const CARD_TIER_KEY = 'card_tier'
  const COMPAT_KEY = 'secondary_compat'
  const PRIMARY = 'primary'
  const SECONDARY = 'secondary'
  const COMPAT_ADJUSTED = 'adjusted'
  const TIERS = new Set([PRIMARY, SECONDARY])
  const COMPAT_STATUSES = new Set(['pending', COMPAT_ADJUSTED, 'kept', 'deprecated'])

  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  if (!Object.hasOwn(metadata, CARD_TIER_KEY)) return issues
  const tier = metadata[CARD_TIER_KEY]
  if (typeof tier !== 'string' || !TIERS.has(tier.trim().toLowerCase())) {
    issues.push(makeIssue('CARD_TIER_INVALID', relative,
      `${CARD_TIER_KEY} 只能是 ${PRIMARY} 或 ${SECONDARY}：${pyRepr(tier)}`))
    return issues
  }
  if (tier.trim().toLowerCase() !== SECONDARY) return issues
  const compat = getOr(metadata, COMPAT_KEY, undefined)
  if (compat !== undefined && compat !== null && !isMapping(compat)) {
    issues.push(makeIssue('SECONDARY_COMPAT_INVALID', relative, `${COMPAT_KEY} 必须是对象`))
    return issues
  }
  const status = String(getOr(compat ?? {}, 'status', undefined) || 'pending').trim()
  if (!COMPAT_STATUSES.has(status)) {
    issues.push(makeIssue('SECONDARY_COMPAT_INVALID', relative,
      `${COMPAT_KEY}.status 非法：${pyRepr(status)}`))
  }
  if (getOr(metadata, 'status', undefined) === 'confirmed' && status !== COMPAT_ADJUSTED) {
    issues.push(makeIssue(
      'SECONDARY_CARD_CONFIRMED_WITHOUT_COMPAT', relative,
      '副卡在完成兼容调整前不得标记 confirmed；请先跑 scripts/sync_secondary_cards.py',
    ))
  }
  return issues
}

/**
 * 对象身份字段的**字段级**校验（只要写了就查，与契约版本无关）。
 *
 * 为什么字段级与目录级要分开：字段级判定是"这个值本身合不合法"，任何库都该查——
 * 写错了 `volume: volume-1` 或 `scope: globl` 是明确的笔误；而目录级判定
 * （"角色卡该不该待在这个目录"）牵涉历史布局，只在严格模式下才报错。
 *
 * @param {string} relative - 项目相对路径。
 * @param {Record<string, any>} metadata - 原始 frontmatter。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkIdentityFields(relative, metadata) {
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  if (Object.hasOwn(metadata, 'entity_id')) {
    const entityId = metadata.entity_id
    if (!isValidEntityId(entityId)) {
      issues.push(makeIssue(
        'ENTITY_ID_INVALID', relative,
        `entity_id 必须是合法且非占位的稳定实体 ID（如 CHAR-A）：${pyRepr(entityId)}`,
      ))
    }
  }
  if (Object.hasOwn(metadata, 'scope')) {
    const scope = metadata.scope
    if (typeof scope !== 'string' || !VALID_SCOPES.has(scope.trim())) {
      issues.push(makeIssue(
        'SCOPE_INVALID', relative,
        `scope 只能是 ${[...VALID_SCOPES].sort().join(' / ')}：${pyRepr(scope)}`
        + '（缺失按 volume 处理，global 必须是明确声明）',
      ))
    }
  }
  if (Object.hasOwn(metadata, 'volume')) {
    const volume = metadata.volume
    const normalized = normalizeVolumeToken(volume)
    if (normalized === undefined) {
      issues.push(makeIssue(
        'VOLUME_INVALID', relative,
        `volume 必须是卷号（如 volume-01／01／volume-1）：${pyRepr(volume)}`,
      ))
    } else if (typeof volume === 'string' && volume.trim() !== normalized) {
      issues.push(makeIssue(
        'VOLUME_NOT_NORMALIZED', relative,
        `volume 写法不规范：${pyRepr(volume)}，规范形式是 ${normalized}；`
        + '同一卷出现多种写法会让按字面比对的前置条件漏判',
        'warning',
      ))
    }
    // 声明了 volume 却又声明 global：两句话互相矛盾，必须定点报出来。
    if (String(getOr(metadata, 'scope', '')).trim() === SCOPE_GLOBAL) {
      issues.push(makeIssue(
        'SCOPE_VOLUME_CONFLICT', relative,
        'scope=global 与 volume 同时出现：全局对象不应绑定单一卷；'
        + '若要限定在本卷，请写 scope: volume',
      ))
    }
  }
  for (const field of ['derived_from', 'usage_refs']) {
    if (!Object.hasOwn(metadata, field)) continue
    const value = metadata[field]
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
      issues.push(makeIssue('IDENTITY_REFERENCE_INVALID', relative, `${field} 必须是非空字符串 ID 数组`))
      continue
    }
    if (value.length !== new Set(value).size) {
      issues.push(makeIssue('IDENTITY_REFERENCE_INVALID', relative, `${field} 不能包含重复 ID`))
    }
  }
  if (Object.hasOwn(metadata, 'state_basis')) {
    const stateBasis = metadata.state_basis
    if (!VALID_STATE_BASIS.includes(stateBasis)) {
      issues.push(makeIssue(
        'STATE_BASIS_INVALID', relative,
        `state_basis 只能是 ${VALID_STATE_BASIS.join(' / ')}：${pyRepr(stateBasis)}`,
      ))
    }
  }
  if (Object.hasOwn(metadata, 'source_refs')) {
    issues.push(...checkSourceRefs(relative, metadata.source_refs))
  }
  if (Object.hasOwn(metadata, 'adoption')) {
    issues.push(...checkAdoption(relative, metadata.adoption))
  }
  if (Object.hasOwn(metadata, 'visual_fingerprint')) {
    const value = metadata.visual_fingerprint
    if (!(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))) {
      issues.push(makeIssue(
        'VISUAL_FINGERPRINT_INVALID', relative,
        'visual_fingerprint 必须是 64 位小写十六进制摘要（它要与整卡摘要分开保存）',
      ))
    }
  }
  return issues
}

/**
 * `source_refs` 把卡上的内容指回来源片段；定位必须完整，否则追溯是假的。
 * @param {string} relative - 项目相对路径。
 * @param {unknown} value - `source_refs` 原始值。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkSourceRefs(relative, value) {
  if (!Array.isArray(value)) return [makeIssue('SOURCE_REFS_INVALID', relative, 'source_refs 必须是数组')]
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  value.forEach((item, index) => {
    if (!isMapping(item) || typeof item.source_id !== 'string' || String(item.source_id).trim() === '') {
      issues.push(makeIssue('SOURCE_REFS_INVALID', relative, `source_refs[${index}] 缺少非空 source_id`))
      return
    }
    if (typeof item.pointer !== 'string' || String(item.pointer).trim() === '') {
      issues.push(makeIssue('SOURCE_REFS_INVALID', relative,
        `source_refs[${index}] 缺少非空 pointer（如 /data/character_book/entries/3/content）`))
    }
  })
  return issues
}

/**
 * 副卡采用状态机校验。
 *
 * `adopted` 必须能指出**依据**（against/evidence），否则"已采用"只是一个词：
 * 未取得本卷采用资格的副卡不得进入正式上下文，而资格恰恰由这些证据支撑。
 * @param {string} relative - 项目相对路径。
 * @param {unknown} value - `adoption` 原始值。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkAdoption(relative, value) {
  if (!isMapping(value)) return [makeIssue('ADOPTION_INVALID', relative, 'adoption 必须是对象')]
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  const status = getOr(value, 'status', undefined)
  if (!VALID_ADOPTION_STATUSES.includes(status)) {
    issues.push(makeIssue('ADOPTION_INVALID', relative,
      `adoption.status 只能是 ${VALID_ADOPTION_STATUSES.join(' / ')}：${pyRepr(status)}`))
    return issues
  }
  const volume = getOr(value, 'volume', undefined)
  if (volume !== undefined && volume !== null && normalizeVolumeToken(volume) === undefined) {
    issues.push(makeIssue('ADOPTION_INVALID', relative, `adoption.volume 非法：${pyRepr(volume)}`))
  }
  if (status === 'compatible' || status === 'adopted') {
    const against = getOr(value, 'against', undefined)
    if (!Array.isArray(against) || against.length === 0) {
      issues.push(makeIssue(
        'ADOPTION_EVIDENCE_MISSING', relative,
        `adoption.status=${status} 必须给出 against（本次采用所依据的本卷主对象 ID）`,
      ))
    }
    const evidence = getOr(value, 'evidence', undefined)
    if (!(typeof evidence === 'string' && evidence.trim() !== '')) {
      issues.push(makeIssue(
        'ADOPTION_EVIDENCE_MISSING', relative,
        `adoption.status=${status} 必须给出非空 evidence（兼容/采用依据）`,
      ))
    }
  }
  return issues
}

/**
 * 目录所有权校验：类型、作用域与卷必须与落点一致。
 *
 * `strict=false`（旧契约版本）时**不产生任何诊断**：现有库里有已确认的第一卷卡、
 * 根目录 draft 卡和历史生成摘要，默认按严格规则判会让它们全部变成错误，而迁移还没做。
 * 旧库的盘点结论由 `identity.directoryMismatches` 与审计报告单独给出——那里
 * 说清了"这是待迁移项"，而不是把旧库判死。
 *
 * @param {string} relative - 项目相对路径。
 * @param {Record<string, any>} metadata - 原始 frontmatter。
 * @param {{strict: boolean}} options - 是否按严格规则判定。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function checkDirectoryOwnership(relative, metadata, options) {
  if (!options.strict) return []
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  const normalised = String(relative).replace(/\\/g, '/')
  const verdict = pathMatchesRouting(normalised, metadata)
  if (verdict.checked && !verdict.ok) {
    const objectType = String(getOr(metadata, 'type', undefined))
    const parts = pathParts(normalised)
    let code = 'OBJECT_DIRECTORY_MISMATCH'
    if (
      CONTAINER_ONLY_TYPES.has(objectType)
      && parts.length === 2
      && parts[0] === typeDirectory(objectType)
    ) {
      code = 'CHARACTER_ROOT_CARD_FORBIDDEN'
    }
    issues.push(makeIssue(code, normalised, String(verdict.reason)))
  }
  return issues
}

// --------------------------------------------------------------------------- #
// 入口
// --------------------------------------------------------------------------- #

/**
 * 对 story-bible 目录执行结构校验。
 *
 * 只读、幂等；每次调用开启一个读取作用域（`textcache`），作用域结束即清空
 * 内部读取缓存。**不排序**返回值，顺序即产生顺序。
 *
 * `root` 是 reparse point（符号链接 / Junction）或跨了 reparse 组件时返回单条
 * `ROOT_REPARSE`；目录不存在时返回单条 `ROOT_MISSING`。两者都不抛异常。
 *
 * @param {string} root - story-bible 目录（相对路径按当前工作目录解析）。
 * @returns {import('../lib/diagnostics.js').Issue[]} 诊断列表。
 */
function validateImpl(root) {
  const rawRoot = String(root)
  if (isReparsePoint(rawRoot) || hasReparseComponent(rawRoot, path.dirname(path.resolve(rawRoot)))) {
    return [makeIssue('ROOT_REPARSE', strPath(rawRoot), 'story-bible 路径不能包含符号链接或 Junction')]
  }
  const resolvedRoot = path.resolve(rawRoot)
  /** @type {import('../lib/diagnostics.js').Issue[]} */
  const issues = []
  if (!existsSync(resolvedRoot) || !isDirSync(resolvedRoot)) {
    return [makeIssue('ROOT_MISSING', strPath(resolvedRoot), 'story-bible 目录不存在')]
  }
  // 项目根在整次校验里是常量：算一次，传进逐文件的链接检查，省掉每文件一次 resolve()。
  const projectRoot = path.resolve(path.dirname(resolvedRoot))
  // `_sources/` 根同理。它此前写在逐文件的 source 分支里，于是 1200 张卡的库要算 1200 次。
  const sourcesRoot = path.resolve(resolvedRoot, '_sources')

  let index = path.join(resolvedRoot, '索引.md')
  if (!existsSync(index)) index = path.join(resolvedRoot, 'INDEX.md')
  if (!existsSync(index)) {
    issues.push(makeIssue('INDEX_MISSING', '索引.md', '缺少 story-bible 入口文件'))
  } else {
    let indexText = null
    try {
      indexText = readSourceText(index)
    } catch (error) {
      if (isEncodingError(error)) {
        issues.push(makeIssue('FILE_ENCODING_INVALID', relTo(index, resolvedRoot), '索引不是有效 UTF-8 文本'))
      } else {
        issues.push(makeIssue('FILE_UNREADABLE', relTo(index, resolvedRoot), `无法读取索引：${osErrorText(error)}`))
      }
    }
    if (indexText !== null) {
      for (const section of INDEX_SECTIONS) {
        if (!indexText.includes(`## ${section}`)) {
          issues.push(makeIssue('INDEX_CONTRACT_MISSING', relTo(index, resolvedRoot), `索引缺少必需章节：${section}`))
        }
      }
    }
  }

  /** @type {Record<string, string>} */
  const ids = {}
  /** @type {Record<string, string[]>} */
  const dependencies = {}
  /** @type {Record<string, string>} */
  const replacements = {}
  /** @type {Set<string>} */
  const secondaryIds = new Set()
  // 契约版本决定目录所有权是否按严格规则判定（旧库只读盘点）。
  const strictIdentity = isNewContract(resolvedRoot)
  // 实体登记表是 entity_id 的权威；缺失时只能按 frontmatter 解析，如实降级。
  const [entityRegistry, registryProblems] = loadEntityRegistry(resolvedRoot)
  const aliases = entityAliasIndex(entityRegistry)
  for (const message of registryProblems) {
    issues.push(makeIssue('ENTITY_REGISTRY_INVALID', '_meta/实体登记表.json', message))
  }
  // `_sources/<文件>` → 解析后的绝对路径。一次校验内恒定，逐文件复用。
  /** @type {Record<string, string>} */
  const sourceCache = {}
  const [sourceManifest, manifestIssues] = loadSourceManifest(resolvedRoot)
  issues.push(...manifestIssues)
  issues.push(...checkIdRegistry(resolvedRoot))

  for (const relative of detailFiles(resolvedRoot)) {
    const absolute = path.join(resolvedRoot, ...relative.split('/'))
    const nativeRelative = relTo(absolute, resolvedRoot)
    let text
    try {
      text = readSourceText(absolute)
    } catch (error) {
      if (isEncodingError(error)) {
        issues.push(makeIssue('FILE_ENCODING_INVALID', nativeRelative, '文件不是有效 UTF-8 文本'))
        continue
      }
      issues.push(makeIssue('FILE_UNREADABLE', nativeRelative, `无法读取文件：${osErrorText(error)}`))
      continue
    }
    const [metadataRaw, frontmatterIssues] = parseContractFrontmatter(text)
    /** @type {Record<string, string>} */
    const metadata = {}
    for (const [key, value] of Object.entries(metadataRaw)) metadata[key] = metadataText(value)
    if (frontmatterIssues.length > 0) {
      for (const frontmatterIssue of frontmatterIssues) {
        issues.push(makeIssue(frontmatterIssue.code, nativeRelative, frontmatterIssue.message))
      }
    }
    if (Object.keys(metadataRaw).length === 0 && frontmatterIssues.length === 0) {
      issues.push(makeIssue('FM_MALFORMED', nativeRelative, '缺少或格式错误的 frontmatter'))
    } else {
      for (const field of REQUIRED_FIELDS) {
        const required = field !== 'source'
          || ['confirmed', 'needs-review', 'deprecated'].includes(metadata.status)
        if (!Object.hasOwn(metadata, field) || (required && !metadata[field])) {
          issues.push(makeIssue('FM_MISSING_FIELD', nativeRelative, `缺少 frontmatter 字段：${field}`))
        }
      }
      const status = metadata.status
      if (status && !VALID_STATUSES.has(status)) {
        issues.push(makeIssue('STATUS_INVALID', nativeRelative, `非法状态：${status}`))
      }
      const itemType = getOr(metadata, 'type', '')
      if (itemType && !VALID_TYPES.has(itemType)) {
        issues.push(makeIssue('TYPE_INVALID', nativeRelative, `未登记的对象类型：${itemType}`))
      }
      const itemId = getOr(metadata, 'id', '')
      if (itemId && (!ID_RE.test(itemId) || PLACEHOLDER_RE.test(itemId))) {
        issues.push(makeIssue('ID_INVALID', nativeRelative, `ID 格式非法或仍是占位符：${itemId}`))
      }
      if (itemId) {
        if (Object.hasOwn(ids, itemId)) {
          issues.push(makeIssue('ID_DUPLICATE', nativeRelative, `重复 ID：${itemId}（另见 ${relTo(ids[itemId], resolvedRoot)}）`))
        } else {
          ids[itemId] = absolute
        }
      }
      const reviewed = getOr(metadata, 'last_reviewed', '')
      if (reviewed) {
        if (typeof reviewed !== 'string' || !DATE_RE.test(reviewed)) {
          issues.push(makeIssue('DATE_INVALID', nativeRelative, `last_reviewed 不是 ISO 日期：${pyStr(reviewed)}`))
        } else if (!isValidIsoDate(reviewed)) {
          issues.push(makeIssue('DATE_INVALID', nativeRelative, `last_reviewed 不是有效日期：${reviewed}`))
        }
      }
      const versionValue = getOr(metadataRaw, 'version', undefined)
      if (versionValue !== undefined && versionValue !== null
        && !(typeof versionValue === 'string' && versionValue.trim() !== '')) {
        issues.push(makeIssue('VERSION_INVALID', nativeRelative, 'version 必须是非空字符串（如 0.1.0）'))
      }
      const changelogValue = getOr(metadataRaw, 'changelog', undefined)
      if (changelogValue !== undefined && changelogValue !== null) {
        checkChangelog(nativeRelative, changelogValue, issues)
      }
      const source = getOr(metadata, 'source', '').replace(/\\/g, '/')
      const sourceKind = source.toLowerCase()
      if (source && !(sourceKind.startsWith('_sources/') || sourceKind.startsWith('http://') || sourceKind.startsWith('https://'))) {
        issues.push(makeIssue('SOURCE_FORMAT_INVALID', nativeRelative, `来源必须是 _sources/ 或 http(s) URL：${source}`))
      }
      if (sourceKind.startsWith('_sources/')) {
        const hashAt = source.indexOf('#')
        const sourceFile = hashAt === -1 ? source : source.slice(0, hashAt)
        const sourceFragment = hashAt === -1 ? '' : source.slice(hashAt + 1)
        // 同一份来源常被多张卡引用（整库往往共用一两个 _sources/*.md），
        // 解析结果在一次校验内是常量：按 source_file 记忆，避免重复 resolve()。
        let sourcePath = sourceCache[sourceFile]
        if (sourcePath === undefined) {
          sourcePath = path.resolve(resolvedRoot, ...sourceFile.split('/'))
          sourceCache[sourceFile] = sourcePath
        }
        const insideSources = path.relative(sourcesRoot, sourcePath)
        if (insideSources.startsWith('..') || path.isAbsolute(insideSources)) {
          issues.push(makeIssue('SOURCE_ESCAPE', nativeRelative, `来源路径不在 _sources 内：${source}`))
        } else {
          if (!existsSync(sourcePath)) {
            issues.push(makeIssue('SOURCE_MISSING', nativeRelative, `缺少来源归档：${source}`))
          } else if (sourceFragment && path.extname(sourcePath).toLowerCase() === '.md'
            && !anchorExists(sourcePath, sourceFragment)) {
            issues.push(makeIssue('SOURCE_ANCHOR_MISSING', nativeRelative, `找不到来源锚点：${source}`))
          }
          if (sourceManifest !== null) {
            const manifestKey = sourceFile.startsWith('_sources/') ? sourceFile.slice('_sources/'.length) : sourceFile
            const manifestEntry = Object.hasOwn(sourceManifest, manifestKey) ? sourceManifest[manifestKey] : null
            if (manifestEntry === null) {
              issues.push(makeIssue('SOURCE_NOT_IN_MANIFEST', nativeRelative, `来源未登记在清单中：${manifestKey}`))
            } else {
              const expectedSize = getOr(manifestEntry, 'size', undefined)
              const expectedHash = getOr(manifestEntry, 'sha256', undefined)
              const mismatch = (
                isInt(expectedSize) && existsSync(sourcePath)
                && fs.statSync(sourcePath).size !== expectedSize
              ) || (
                typeof expectedHash === 'string' && existsSync(sourcePath)
                && expectedHash.length === 64 && sha256FileHex(sourcePath) !== expectedHash
              )
              if (mismatch) {
                issues.push(makeIssue('SOURCE_MANIFEST_MISMATCH', nativeRelative, `来源与清单不一致：${manifestKey}`))
              }
            }
          }
        }
      }
      if (status === 'deprecated' && !(metadata.replaced_by || metadata.deprecation_reason)) {
        issues.push(makeIssue('DEPRECATED_UNEXPLAINED', nativeRelative, 'deprecated 必须提供 replaced_by 或 deprecation_reason'))
      }
      if (status === 'deprecated' && metadata.replaced_by) {
        replacements[itemId] = metadata.replaced_by
      }
      const rawDependencies = getOr(metadataRaw, 'depends_on', [])
      if (!Array.isArray(rawDependencies)) {
        issues.push(makeIssue('DEPENDENCY_TYPE_INVALID', nativeRelative, 'depends_on 必须是数组'))
        dependencies[itemId] = []
      } else if (rawDependencies.some((value) => typeof value !== 'string' || value.trim() === '')) {
        // 元素必须先确认是字符串，再谈去重。旧实现在这一行直接
        // `len(set(raw_dependencies))`：`depends_on: [{a: 1}]` 这种写法会抛
        // `TypeError: cannot use 'dict' as a set element (unhashable type: 'dict')`，
        // 整个结构校验裸崩溃——而 schema 只说 `items: {type: string}`，
        // 内联映射是解析器能产出的合法结构，不是"不可能发生"。
        issues.push(makeIssue('DEPENDENCY_TYPE_INVALID', nativeRelative, 'depends_on 的元素必须是非空字符串 ID'))
        dependencies[itemId] = []
      } else if (rawDependencies.length !== new Set(rawDependencies).size) {
        issues.push(makeIssue('DEPENDENCY_DUPLICATE', nativeRelative, 'depends_on 不能包含重复 ID'))
        dependencies[itemId] = [...rawDependencies]
      } else {
        dependencies[itemId] = [...rawDependencies]
      }
      if (Object.hasOwn(metadataRaw, 'activation')) {
        issues.push(...checkActivation(nativeRelative, metadataRaw.activation))
      }
      if (Object.hasOwn(metadataRaw, 'allowed_pov')) {
        issues.push(...checkAllowedPov(nativeRelative, metadataRaw.allowed_pov))
      }
      issues.push(...checkCardTier(nativeRelative, metadataRaw))
      issues.push(...checkIdentityFields(nativeRelative, metadataRaw))
      issues.push(...checkDirectoryOwnership(nativeRelative, metadataRaw, { strict: strictIdentity }))
      // entity_id 是**受校验的引用**：登记表存在却没登记它，说明卡片私自创建了身份。
      // 登记表为空时只提醒——那表示"还没有权威可依据"，不是"这个引用是错的"；
      // 一旦表里有条目，未登记的引用就是悬空引用，按错误报。
      if (Object.hasOwn(metadataRaw, 'entity_id')) {
        const entityId = metadataRaw.entity_id
        if (typeof entityId === 'string' && entityId.trim() !== ''
          && !Object.hasOwn(aliases, entityId.trim())) {
          const registered = Object.keys(entityRegistry).length > 0
          issues.push(makeIssue(
            'ENTITY_ID_UNREGISTERED', nativeRelative,
            `entity_id ${entityId.trim()} `
            + (registered
              ? '未登记在 _meta/实体登记表.json'
              : '无处可查：_meta/实体登记表.json 尚无任何实体')
            + '；身份只能由登记表建立，卡片不得自建或改变身份',
            registered ? 'error' : 'warning',
          ))
        }
      }
      issues.push(...checkChapterCardActivation(nativeRelative, metadataRaw))
      issues.push(...checkTruthCardBody(nativeRelative, metadataRaw, text))
      if (String(getOr(metadataRaw, 'card_tier', '')).trim().toLowerCase() === 'secondary' && itemId) {
        secondaryIds.add(itemId)
      }
    }
    issues.push(...checkLinks(absolute, resolvedRoot, projectRoot, nativeRelative))
  }

  // 同一 entity_id + volume 只允许一个**有效**角色状态对象。冲突必须显式报出：
  // 创作侧的激活器此前"遇到重复条目保留首项"，于是"读到哪张卡"取决于排序，
  // 这正是"根目录初始卡 + 卷目录派生卡"能长期共存还不报警的原因。
  for (const conflict of roleConflicts(resolvedRoot)) {
    const objects = conflict.objects
    const locator = objects.length > 0 ? String(objects[0].path) : 'characters/'
    issues.push(makeIssue(
      'ROLE_SNAPSHOT_AMBIGUOUS', locator,
      `实体 ${conflict.entity_id} 在 ${conflict.volume || '（未声明卷）'} 有多个有效状态对象：`
      + objects.map((item) => `${item.id}（${item.path}）`).join('、')
      + '；请明确保留哪一个并弃用其余，不能按路径顺序选首项',
    ))
  }
  for (const [itemId, requiredIds] of Object.entries(dependencies)) {
    for (const dependency of requiredIds) {
      if (!Object.hasOwn(ids, dependency)) {
        issues.push(makeIssue(
          'DEPENDENCY_MISSING',
          Object.hasOwn(ids, itemId) ? relTo(ids[itemId], resolvedRoot) : '未知文件',
          `依赖 ID 不存在：${dependency}`,
        ))
      }
    }
  }
  // 隔离：主卡不得依赖副卡，副卡不得进入主卡的依赖链。
  for (const [itemId, requiredIds] of Object.entries(dependencies)) {
    if (secondaryIds.has(itemId)) continue
    for (const dependency of requiredIds) {
      if (secondaryIds.has(dependency)) {
        const source = Object.hasOwn(ids, itemId) ? relTo(ids[itemId], resolvedRoot) : '未知文件'
        issues.push(makeIssue(
          'PRIMARY_DEPENDS_ON_SECONDARY', source,
          `主卡 ${itemId} 依赖副卡 ${dependency}；副卡不得影响主卡构建`,
        ))
      }
    }
  }
  for (const [itemId, replacement] of Object.entries(replacements)) {
    const sourcePath = Object.hasOwn(ids, itemId) ? relTo(ids[itemId], resolvedRoot) : '未知文件'
    if (replacement === itemId) {
      issues.push(makeIssue('DEPRECATED_SELF_REPLACEMENT', sourcePath, 'deprecated 条目不能把自己作为替代项'))
    } else if (!Object.hasOwn(ids, replacement)) {
      issues.push(makeIssue('DEPRECATED_REPLACEMENT_MISSING', sourcePath, `替代 ID 不存在：${replacement}`))
    }
  }
  /** @type {Set<string>} */
  const visiting = new Set()
  /** @type {Set<string>} */
  const visited = new Set()

  /**
   * 深度优先找依赖环；进入栈中就报环并回溯打印路径。
   * @param {string} itemId - 当前 ID。
   * @param {string[]} trail - 已经过的 ID。
   * @returns {void}
   */
  const visit = (itemId, trail) => {
    if (visiting.has(itemId)) {
      issues.push(makeIssue('DEPENDENCY_CYCLE', relTo(ids[itemId], resolvedRoot),
        `依赖形成环：${[...trail, itemId].join(' → ')}`))
      return
    }
    if (visited.has(itemId) || !Object.hasOwn(dependencies, itemId)) return
    visiting.add(itemId)
    for (const dependency of dependencies[itemId]) {
      visit(dependency, [...trail, itemId])
    }
    visiting.delete(itemId)
    visited.add(itemId)
  }

  for (const itemId of Object.keys(dependencies).sort(comparePythonStrings)) {
    visit(itemId, [])
  }
  if (existsSync(index)) {
    issues.push(...checkLinks(index, resolvedRoot, projectRoot, relTo(index, resolvedRoot)))
  }
  return issues
}

/**
 * Python 字符串排序（UTF-16 码元序与码点序在 BMP 内一致；项目路径全在 BMP）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function comparePythonStrings(left, right) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 对 story-bible 目录执行结构校验（带读取作用域的入口）。
 *
 * 附件 `@scoped`：整次调用共用一个 `textcache` 读取作用域，返回后作用域关闭。
 *
 * 每次调用都必须先清空 {@link headingsCache}：它以**绝对路径**为键，而目标文件的内容
 * 完全可能在两次调用之间改变（典型时序：`validate` → 应用变更计划 → 再 `validate`）。
 * 不清空时第二次调用会拿上一次的标题行回答锚点问题——刚修好的锚点继续报
 * `ANCHOR_MISSING`，刚删掉的标题继续被当成存在。`textcache` 的作用域只保证**单次调用
 * 内**的一致读取，管不到这个进程级缓存，所以清理必须由本入口负责。
 *
 * @type {(root: string) => import('../lib/diagnostics.js').Issue[]}
 */
export const validate = scoped((root) => {
  headingsCache.clear()
  return validateImpl(root)
})
