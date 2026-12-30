/**
 * 确定性上下文编译器 v1：ContextRequest -> ChapterContextPacket。
 *
 * 只使用确定性检索（文件路径、ID、分区、最近章节），不做 embedding。
 * 输入：novel 项目根（含 main/、memory/、可选 story-bible/）+ ContextRequest dict。
 * 输出：符合 context-packet.schema.json 的 dict，可 JSON 序列化用于调试与审计。
 *
 * 数据源与读写边界：
 * - main/           只读：定位正文终点（manifest 之外的事实来源，本版仅用于校验范围）
 * - memory/         只读：state/current、state/progression、knowledge、threads、arcs、timeline
 * - story-bible/    只读：按请求实体 ID 定位 canon 对象（frontmatter id 精确匹配）
 * 本模块绝不写任何文件。
 *
 * 模块分工（R3 整理后）
 * --------------------
 * - {@link module:runtime/compiler-knowledge} —— knowledge 解析、truth 关联、POV 可见性判定（纯解析，不读文件）；
 * - `compiler-sources` —— Story Bible 扫描、memory 历史读取、激活登记（取数）；
 * - 本模块 —— 读取作用域、编排（`compileContext`）、预算/检索接线与 CLI。
 *
 * **读取原语只在本模块**：`readScope` / `_readText` 是唯一读取路径，取数层通过参数接收它们，
 * 因此"作用域内同一文件只读一次、退出即清空、作用域外一律读盘"的语义没有第二份实现。
 * 旧私有名（`_storyBibleEntries` 等）全部保留为转发同名，外部调用与测试不受影响。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/compiler.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）
 * ------------------------------------------
 *
 * - **跨批次协作者惰性加载**：源实现顶层 `from .activation import ...` /
 *   `from .budget import ...` / `from .compiler_sources import ...` 中的 `activation`、
 *   `activation-state`、`authoring-policy`、`budget`、`compiler-sources`、`canon-recall`、
 *   `retrieval` 属其它批次的目标文件；静态 import 会让本模块在它们落盘前整体无法加载。
 *   这里改为**惰性同步加载**（`createRequire` + 记忆化），并导出 {@link dependencies}
 *   作为注入点。已落盘的 `./frontmatter.js`、`./contracts.js`、`./cli-io.js`、
 *   `./serialization.js`、`./compiler-knowledge.js` 照常静态 import。
 * - **contextmanager → 回调**：`read_scope()` 移植成 `readScope(body)`（返回 `body()` 的返回值），
 *   与 `locking.js` 的 `withFileLock(target, options, body)` 同一风格。
 * - **`threading.local()` 的读取深度**：Node 每个 isolate 单线程，用普通计数器等价
 *   （`worker_threads` 各自持有独立模块实例，同样不会互相污染）。
 * - **`functools.lru_cache(maxsize=4096)`**：用 `Map` 复刻，命中即移到末尾，超限淘汰最久未用。
 * - **Python `float` 没有 JS 对应类型**：包内以数字承载 `score: 0.0`（下游取数层与
 *   `budget` 要对它做算术），只在**序列化**时由 {@link packetJsonText} 按 Python 浮点
 *   字面量渲染，保证 JSON 文本逐字节一致（见 `PORTING.md` §3.2 与 §9.1）。
 * - **Python 真值 → `pyTruthy`**：`[]`/`{}`/`""` 在 Python 为假、在 JS 为真，
 *   所有可能拿到容器（list/dict）的判断都走 {@link pyTruthy}，避免"给了空列表"被当成
 *   "给了值"。字符串与数字的真值两侧一致，按原值判断。
 * - **`str(None)` 在 Python 是 `"None"`**：请求里显式写 `null` 的 `volume_id` 会让源实现
 *   把字符串 `"None"` 传下去，本移植得到 `"null"`（两者都是"非法输入下的垃圾进垃圾出"）；
 *   键**缺失**时两侧一致（`None` / `null`）。其余 id 字段对"缺省或 None"统一按空串处理
 *   （Python 的 `"None"` 会变成一条永远匹配不上的伪 id）。
 * - **`re.search(r"(\d+)$", ...)` 的 `\d`** 在 Python 是 Unicode 数字类，本移植用
 *   `[\p{Nd}]+$/u` 匹配；转换时只认 ASCII 与全角数字，其余（如阿拉伯-印度数字）
 *   退化为 `NaN`——Python 的 `int()` 能转换它们。
 *
 * @module runtime/compiler
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve as pathResolve } from 'node:path'

import {
  NovelError,
  RawNumber,
  compareCodePoints,
  errorMessage,
  formatFloat,
  jsonDumps,
  parseJson,
  relativePosix,
} from '../lib/dsh.js'
import { configureUtf8Stdio } from './cli-io.js'
import {
  KNOWN_ANNOTATORS,
  UNKNOWN_ANNOTATORS,
  knowledgeEntries as knowledgeEntriesImpl,
  knowledgeTruthLinks as knowledgeTruthLinksImpl,
} from './compiler-knowledge.js'
import { ContextContractError, validateContextPacket, validateContextRequest } from './contracts.js'
import {
  parseFrontmatter as fmParseFrontmatter,
  parseScalar as fmParseScalar,
  splitInlineItems as fmSplitInlineItems,
} from './frontmatter.js'
import { writeTextAtomic } from './serialization.js'

// 源实现的顶层 `from .cli_io import configure_utf8_stdio` 在本模块里只被 CLI 使用，
// 但导入进命名空间这件事本身对外可见（`compiler.configure_utf8_stdio`），因此照旧再导出。
export { configureUtf8Stdio }

/** 源实现 `KNOWN_ANNOTATORS` / `UNKNOWN_ANNOTATORS` 的再导出（`from .compiler_knowledge import ...`）。 */
export { KNOWN_ANNOTATORS, UNKNOWN_ANNOTATORS }

/** 找不到协作者模块/导出时的稳定诊断码（移植层新增；Python 侧 import 一定成功）。 */
export const COMPILER_DEPENDENCY_MISSING = 'COMPILER_DEPENDENCY_MISSING'

/**
 * 跨批次协作者缺失。
 *
 * 源实现里这些名字都是模块级 import，Python 只有"导入成功"一种结果，因此本类**没有**
 * Python 对应物：它只服务于"另一批次的目标文件还没落盘"这一移植期状态，`message`
 * 保持 `"<CODE>: <中文原因>"` 形状供上层按码分支。
 *
 * @extends NovelError
 */
export class CompilerDependencyError extends NovelError {
  /**
   * @param {string} code - 稳定诊断码，本模块只发 {@link COMPILER_DEPENDENCY_MISSING}。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文（`specifier` / `name` / `cause`）。
   */
  constructor(code, reason, details = {}) {
    super(code, reason, details)
    this.name = 'CompilerDependencyError'
  }
}

const require = createRequire(import.meta.url)

/**
 * 依赖导出名 → 相对 specifier（相对本文件，带 `.js` 后缀）。
 *
 * 键名就是 {@link dependencies} 的键名，也是各模块的**导出名**（camelCase）。
 * @type {Record<string, string>}
 */
const LAZY_SPECIFIERS = {
  activateStoryBible: './activation.js',
  applyTimedEffects: './activation-state.js',
  entryTiming: './activation-state.js',
  loadState: './activation-state.js',
  statePath: './activation-state.js',
  normalizeVolumeToken: './authoring-policy.js',
  resolveForChapter: './authoring-policy.js',
  applyBudget: './budget.js',
  recallCanon: './canon-recall.js',
  chapterSummaries: './compiler-sources.js',
  historyScanText: './compiler-sources.js',
  iterBibleFiles: './compiler-sources.js',
  lastActivation: './compiler-sources.js',
  placementFields: './compiler-sources.js',
  resetEntryCache: './compiler-sources.js',
  setReadDepthProbe: './compiler-sources.js',
  storyBibleEntries: './compiler-sources.js',
  storyBibleLookup: './compiler-sources.js',
  storyBibleTruthLookup: './compiler-sources.js',
  threadItems: './compiler-sources.js',
  search: './retrieval.js',
}

/** `compiler_sources.js` 的 specifier（登记读取深度探针时要用到）。 */
const SOURCES_SPECIFIER = './compiler-sources.js'

/**
 * 候选导出名（跨批次拼写兜底）。
 *
 * 源实现的 `from .activation import activate_story_bible` 等名字，在目标模块里可能以
 * 源实现的等价别名出现（`activation.py` 里 `activate_story_bible = activate`），
 * 因此查表时按顺序尝试。未列出的名字只认 {@link LAZY_SPECIFIERS} 里的那一个。
 * @type {Record<string, string[]>}
 */
const LAZY_ALIASES = {
  activateStoryBible: ['activateStoryBible', 'activate', 'selectActiveEntries'],
  applyTimedEffects: ['applyTimedEffects', 'applyTimed'],
  recallCanon: ['recallCanon', 'recall_canon'],
  applyBudget: ['applyBudget', 'apply_budget'],
  resolveForChapter: ['resolveForChapter', 'resolve_for_chapter'],
  normalizeVolumeToken: ['normalizeVolumeToken', 'normalize_volume_token'],
}

/**
 * 跨批次协作者注入点，键为导出名（见 {@link LAZY_SPECIFIERS}）。
 *
 * 生产运行时全部保持 `null`（由惰性加载解析）；测试可临时替换为行为等价的替身，
 * 替换后请复原。注入 `null`/`undefined` 等价于"未注入"。
 *
 * 注意：`readScope` 在进入与退出时都会调用 `resetEntryCache`，因此**完整**替换取数层
 * 的测试必须同时提供它（缺省时会把作用域清理动作抛成
 * {@link CompilerDependencyError}）。
 *
 * @type {Record<string, Function|null>}
 */
export const dependencies = {
  activateStoryBible: null,
  applyTimedEffects: null,
  entryTiming: null,
  loadState: null,
  statePath: null,
  normalizeVolumeToken: null,
  resolveForChapter: null,
  applyBudget: null,
  recallCanon: null,
  chapterSummaries: null,
  historyScanText: null,
  iterBibleFiles: null,
  lastActivation: null,
  placementFields: null,
  resetEntryCache: null,
  setReadDepthProbe: null,
  storyBibleEntries: null,
  storyBibleLookup: null,
  storyBibleTruthLookup: null,
  threadItems: null,
  search: null,
}

/**
 * 已加载的跨批次模块（按 specifier 记忆化）。
 * @type {Map<string, Record<string, unknown>>}
 */
const lazyModules = new Map()

/** 源实现 `compiler.py:179` 的 `_set_read_depth_probe(_read_depth)`：只登记一次。 */
let readDepthProbeRegistered = false

/**
 * 源实现的旧私有名再导出：`from .compiler_sources import _LAST_ACTIVATION_STATE`。
 *
 * 该对象在取数层里是 `threading.local()`，本移植在 `compiler-sources.js` 落盘并首次被
 * 使用时把它**同一个实例**挂到这里（`export let` 是活绑定，导入方拿到的是同一对象）。
 * 取数层未加载前为 `null`——源实现里它必定在导入期就存在，这是移植期的唯一差别。
 *
 * @type {unknown}
 */
export let _LAST_ACTIVATION_STATE = null

/**
 * 惰性加载一个跨批次模块。
 *
 * @param {string} specifier - 相对 specifier（带 `.js` 后缀）。
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {CompilerDependencyError} 模块缺失或加载失败（Python 侧不可能出现，这里选择大声失败）。
 */
function loadLazyModule(specifier) {
  let loaded = lazyModules.get(specifier)
  if (loaded === undefined) {
    try {
      loaded = require(specifier)
    } catch (error) {
      throw new CompilerDependencyError(
        COMPILER_DEPENDENCY_MISSING,
        `依赖模块无法加载：${specifier}：${errorMessage(error)}`,
        { specifier, cause: error },
      )
    }
    lazyModules.set(specifier, loaded)
    if (specifier === SOURCES_SPECIFIER) {
      // 源实现在模块级调用 `_set_read_depth_probe(_read_depth)`（`compiler.py:179`）：
      // 取数层据此决定要不要复用 Story Bible 条目，所以必须在首次使用前登记。
      if (!readDepthProbeRegistered) {
        const probe = loaded?.setReadDepthProbe
        if (typeof probe === 'function') {
          probe(readDepth)
          readDepthProbeRegistered = true
        }
      }
      if (loaded !== null && loaded !== undefined && Object.hasOwn(loaded, '_LAST_ACTIVATION_STATE')) {
        _LAST_ACTIVATION_STATE = loaded._LAST_ACTIVATION_STATE
      }
    }
  }
  return loaded
}

/**
 * 解析一个跨批次协作者：先看注入点，再惰性加载同目录模块。
 *
 * @param {string} name - 导出名，必须是 {@link LAZY_SPECIFIERS} 的键。
 * @returns {Function} 协作者。
 * @throws {CompilerDependencyError} 模块缺失或缺少该导出。
 */
function collaborator(name) {
  const injected = dependencies[name]
  if (injected !== null && injected !== undefined) return injected
  const specifier = LAZY_SPECIFIERS[name]
  const loaded = loadLazyModule(specifier)
  for (const candidate of LAZY_ALIASES[name] ?? [name]) {
    const value = loaded?.[candidate]
    if (value !== null && value !== undefined) return value
  }
  throw new CompilerDependencyError(
    COMPILER_DEPENDENCY_MISSING,
    `依赖缺少导出：${specifier} 的 ${name}`,
    { specifier, name },
  )
}

/**
 * 小型共享工具（Python 惯用法的等价物）。
 * ---------------------------------------------------------------------------
 */

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义：`[]` / `{}` / `""` / `0` / `None` 为假，其余为真。
 *
 * 必须显式实现——JS 里 `[]` 与 `{}` 是**真值**，直接把 `if request.get("location")`
 * 翻成 `if (request.location)` 会让"给了空列表"走进"给了地点"的分支。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 按 Python 的 `bool(value)` 判定的结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 // NaN：Python 的 bool(nan) 为 True
  if (typeof value === 'bigint') return value !== 0n
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `value` 是数组时原样返回，否则返回空数组。
 *
 * 源实现里 `.get(key, [])` 只会对"键不存在"给缺省值；键存在但是 `null` 时 Python 会
 * `TypeError`。本移植把"缺省或 null"统一按缺省处理（见模块头的移植层差异）。
 * @param {unknown} value - 任意值。
 * @returns {unknown[]} 数组。
 */
function listOf(value) {
  return Array.isArray(value) ? value : []
}

/**
 * `dict.get(key, fallback)`：只在键**不存在**时才用 fallback（与 JS 的 `??` 不同，
 * 后者会把显式的 `null` 也替换掉）。
 * @param {unknown} object - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function getOr(object, key, fallback) {
  if (!isMapping(object)) return fallback
  return Object.hasOwn(object, key) ? object[key] : fallback
}

/**
 * `str(item.get("id", "")).strip()` 的等价（缺省或 None 按空串）。
 * @param {unknown} item - 实体引用对象。
 * @returns {string} 去除首尾空白的 id。
 */
function strippedId(item) {
  if (!isMapping(item)) return ''
  const value = item.id
  return value === null || value === undefined ? '' : String(value).trim()
}

/**
 * `str(item.get("id", ""))`（不去空白，`event_ids` / `location_ids` 用的是这一支）。
 * @param {unknown} item - 实体引用对象。
 * @returns {string} 文本形式的 id。
 */
function rawId(item) {
  if (!isMapping(item)) return ''
  const value = item.id
  return value === null || value === undefined ? '' : String(value)
}

/**
 * `dict.get(key)` / `Map.get(key)` 的统一查表（跨批次形状兜底）。
 *
 * 源实现的取数层返回 `dict`，但 JS 移植件更可能用 `Map`（例如
 * `compiler-knowledge.js` 的 `knowledgeTruthLinks` 就返回 `Map`）。返回 `null` 表示缺项。
 * @param {unknown} table - 映射或 `Map`。
 * @param {string} key - 键。
 * @returns {unknown} 命中的值，或 `null`。
 */
function lookupEntry(table, key) {
  if (table instanceof Map) return table.get(key) ?? null
  if (isMapping(table) && Object.hasOwn(table, key)) return table[key]
  return null
}

/**
 * `int(value)` 的等价：取整数部分；无法转换时返回 `NaN`（Python 会抛 ValueError/TypeError）。
 * @param {unknown} value - 任意值。
 * @param {number} [fallback] - 缺省值（值缺失或为 null 时使用）。
 * @returns {number} 整数或 `NaN`。
 */
function toInt(value, fallback) {
  if (value === null || value === undefined) return fallback === undefined ? Number.NaN : fallback
  if (typeof value === 'boolean') return value ? 1 : 0
  const number = Number(value)
  return Number.isNaN(number) ? Number.NaN : Math.trunc(number)
}

/** Python `str.splitlines()` 认的换行集合（比 JS 的 `\n` 宽）。 */
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/u

/** 文本是否以换行结尾（`splitlines()` 不为结尾换行产生空尾项）。 */
const LINE_BREAK_AT_END_RE = /(?:\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029])$/u

/**
 * `str.splitlines()` 的等价实现。
 * @param {string} text - 文本。
 * @returns {string[]} 行列表（结尾换行不产生空尾项）。
 */
function splitLines(text) {
  if (text === '') return []
  const lines = text.split(LINE_BREAK_RE)
  if (LINE_BREAK_AT_END_RE.test(text)) lines.pop()
  return lines
}

/**
 * `Path.resolve()` 的等价：存在的部分解析符号链接，其余按字面规范化。
 * @param {unknown} value - 路径。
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
 * `Path.is_file()`：普通文件（符号链接指向文件也算，与 Python 的 `is_file()` 一致）。
 * @param {string} path - 路径。
 * @returns {boolean} 是文件时为 true。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}
/**
 * 常量。
 * ---------------------------------------------------------------------------
 */

/**
 * 标识行模式（与 `compiler-knowledge.js` 的 `ID_LINE_PATTERN` 同源；源实现在两处各有一份）。
 *
 * Python `\u4e00-\u9fff` 在 JS 正则里同样写作 `\u4e00-\u9fff`。
 * @type {string}
 */
export const ID_LINE_PATTERN = '^[-*]?\\s*([A-Z]{1,6}-\\d{3,}|[A-Z]{2,}-[A-Z0-9\\u4e00-\\u9fff-]+)\\s*(?:[:：]\\s*)?(.*)$'

/** 标识行正则。 */
export const ID_LINE_RE = new RegExp(ID_LINE_PATTERN)

/** 标题行：`^#{1,6}\s+(.+)$`（Python 的 `re.match` 等价于 JS 的 `^` 锚定）。 */
export const HEADING_RE = /^#{1,6}\s+(.+)$/

/**
 * `memory/state/current.md` 的 `键：值` 行：全角与半角冒号都接受。
 */
export const STATE_LINE_SPLIT_RE = /[:：]/u

/** 源实现的私有名 `_STATE_LINE_SPLIT_RE` 的同义导出。 */
export const _STATE_LINE_SPLIT_RE = STATE_LINE_SPLIT_RE

/** `_read_text_cached` 的 `lru_cache(maxsize=4096)`。 */
const READ_TEXT_CACHE_MAXSIZE = 4096

/**
 * 读取原语。
 * ---------------------------------------------------------------------------
 *
 * 源实现的 `_read_text_cached` 用 `functools.lru_cache(maxsize=4096)`；本移植用 `Map`
 * 复刻（命中即移到末尾，超限淘汰最久未用）。`threading.local()` 的深度计数在单线程
 * isolate 里等价于普通计数器（见模块头）。
 */

/** 读取作用域深度（源实现 `_READ_STATE.depth`）。 */
const readState = { depth: 0 }

/** 文本缓存（键：`<路径>\0<mtime_ns>\0<大小>`）。 */
const readTextCache = new Map()

/**
 * `_read_depth()`：当前读取作用域深度，作用域外为 0。
 * @returns {number} 深度。
 */
export function _readDepth() {
  return readState.depth
}

/** 源实现的 `read_depth` 私有名同义导出（外部模块按私有名导入时使用）。 */
export const readDepth = _readDepth

/**
 * 读一个文件（`utf-8-sig` 语义：剥一个前导 BOM，严格解码），失败返回空串。
 *
 * 严格解码是必须的：Python 的 `read_text(encoding="utf-8-sig")` 用 strict 错误处理器，
 * 遇到非法字节抛 `UnicodeDecodeError`；`TextDecoder` 默认会把它们替换成 U+FFFD，
 * 因此这里开 `fatal`。BOM 则用 `ignoreBOM` 关掉解码器的自动剥离，改为自己剥**一个**
 * （与 `utf-8-sig` 完全一致：双 BOM 只剥第一个）。
 *
 * @param {string} pathText - 文件路径。
 * @returns {string} 文件文本；不存在 / 不可读 / 非法 UTF-8 时为空串。
 */
function readTextRaw(pathText) {
  try {
    const bytes = readFileSync(pathText)
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  } catch {
    return ''
  }
}

/**
 * 带缓存的读取（源实现 `_read_text_cached`）。
 *
 * 键就是 `(路径, mtime_ns, 大小)`——源实现明确记录过这样"并不安全"：同一时间刻度内的
 * 同尺寸改写会命中同一键。**照抄该行为**，安全性由"作用域外一律读盘、退出即清空"保证。
 *
 * @param {string} pathText - 文件路径。
 * @param {bigint|number} mtimeNs - `st_mtime_ns`。
 * @param {bigint|number} size - `st_size`。
 * @returns {string} 文件文本。
 */
function readTextCached(pathText, mtimeNs, size) {
  const key = `${pathText}\u0000${mtimeNs}\u0000${size}`
  const cached = readTextCache.get(key)
  if (cached !== undefined) {
    readTextCache.delete(key)
    readTextCache.set(key, cached)
    return cached
  }
  const value = internals.readTextRaw(pathText)
  if (readTextCache.size >= READ_TEXT_CACHE_MAXSIZE) {
    const excess = readTextCache.size - READ_TEXT_CACHE_MAXSIZE + 1
    let removed = 0
    for (const oldest of readTextCache.keys()) {
      if (removed >= excess) break
      readTextCache.delete(oldest)
      removed += 1
    }
  }
  readTextCache.set(key, value)
  return value
}

/**
 * 清空文本缓存（源实现 `_read_text_cached.cache_clear()`）。
 * @returns {void}
 */
function clearReadTextCache() {
  readTextCache.clear()
}

/**
 * 读 Story Bible / memory 文本。
 *
 * 一次 `compileContext` 会多遍遍历 Story Bible（激活条目、truth 记录各走一遍），
 * 每遍都重新打开并解码同一批文件——作用域内去重，作用域外逐次读盘（读失败仍返回空串）。
 *
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本。
 */
function readText(path) {
  const pathText = String(path)
  if (readState.depth === 0) return internals.readTextRaw(pathText)
  let info
  try {
    info = statSync(pathText, { bigint: true })
  } catch {
    return ''
  }
  return internals.readTextCached(pathText, info.mtimeNs, info.size)
}

/**
 * 源实现的 `_read_text`：**受控内部入口**。
 *
 * `illustration_tags.py` 等模块按私有名 `from .compiler import _parse_frontmatter, _read_text`
 * 导入它，因此此处保留同名导出；新代码请优先用 {@link internals} 的注入点而不是直接调用。
 *
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本（读失败为空串，不抛异常）。
 */
export function _readText(path) {
  return internals.readText(path)
}

/** 源实现的同名 snake_case 别名。 */
export const _read_text = _readText

/**
 * 测试/诊断注入点：源 Python 测试通过 monkeypatch `compiler._parse_frontmatter` 与
 * 替换 `_read_text` 来观察解析与读取次数；ESM 的模块命名空间是只读的，因此把这两个
 * 原语放到一个**可变对象**上，内部调用一律经由它。
 *
 * 生产路径不要改写这里的字段；测试改完请复原。
 *
 * @type {{readTextRaw: Function, readTextCached: Function, readText: Function,
 *   parseFrontmatter: Function, parseFrontmatterScalar: Function, splitInlineItems: Function}}
 */
export const internals = {
  readTextRaw,
  readTextCached,
  readText,
  parseFrontmatter: _parseFrontmatter,
  parseFrontmatterScalar: _parseFrontmatterScalar,
  splitInlineItems: _splitInlineItems,
}

/**
 * 取数层的 Story Bible 条目缓存**与本作用域同生命周期**：进入时清空、退出时清空。
 * @returns {void}
 */
function resetEntryCache() {
  collaborator('resetEntryCache')()
}

/**
 * 一次只读操作内的读取作用域：期内同一文件只读一次，退出即清空（源实现 `read_scope`）。
 *
 * 为什么必须限定作用域：只按 `(路径, mtime_ns, 大小)` 取键并不安全——同一时间刻度内的
 * 同尺寸改写会拿到相同的键（本项目测试里确有此例）。作用域外一律直接读盘，
 * 所以"先读、写文件、再读"永远看得到新内容。
 *
 * `contextmanager` 在本移植里落成**回调**：`body` 的返回值即 `readScope` 的返回值，
 * 抛出异常时同样先做退出清理（`finally`）。
 *
 * @template T
 * @param {() => T} body - 作用域内要执行的只读操作。
 * @returns {T} `body()` 的返回值。
 * @throws {CompilerDependencyError} 取数层尚未落盘且未注入 `resetEntryCache` 时。
 */
export function readScope(body) {
  const depth = readState.depth
  if (depth === 0) {
    clearReadTextCache()
    resetEntryCache()
  }
  readState.depth = depth + 1
  try {
    return body()
  } finally {
    readState.depth = readState.depth - 1
    if (readState.depth === 0) {
      clearReadTextCache()
      resetEntryCache()
    }
  }
}

/** 源实现的同名 snake_case 别名。 */
export const read_scope = readScope

/**
 * 解析原语（转发到 `frontmatter.js`，旧私有名保留）。
 * ---------------------------------------------------------------------------
 */

/**
 * 取首个标题行的标题文本（源实现 `_heading_of`）。
 * @param {string} content - 文档文本。
 * @returns {string} 标题文本；没有标题时为空串。
 */
export function _headingOf(content) {
  for (const line of splitLines(content)) {
    const match = HEADING_RE.exec(line.trim())
    if (match !== null) return match[1].trim()
  }
  return ''
}

/** 源实现的同名 snake_case 别名。 */
export const _heading_of = _headingOf

/**
 * 按顶层逗号切分内联容器（实现已抽到 `frontmatter.js`，此处保留私有别名）。
 *
 * `canon_recall` 曾有第三份实现且语义漂移（裸 `split(",")` 会拆坏带引号的元素，
 * 且不认内联映射），现在三处共用 `frontmatter.splitInlineItems`。
 *
 * @param {string} body - 内联容器内容（不含外层括号）。
 * @returns {string[]} 切分结果。
 */
export function _splitInlineItems(body) {
  return fmSplitInlineItems(body)
}

/** 源实现的同名 snake_case 别名。 */
export const _split_inline_items = _splitInlineItems

/**
 * 解析单个标量/内联容器（实现见 `frontmatter.parseScalar`）。
 * @param {string} raw - 原始文本。
 * @returns {unknown} 解析结果。
 */
export function _parseFrontmatterScalar(raw) {
  return fmParseScalar(raw)
}

/** 源实现的同名 snake_case 别名。 */
export const _parse_frontmatter_scalar = _parseFrontmatterScalar

/**
 * 解析 `---` 包围的一级 frontmatter（实现见 `frontmatter.parseFrontmatter`）。
 *
 * **受控内部入口**：`illustration_tags.py` 等模块按私有名导入它
 * （`from .compiler import _parse_frontmatter, _read_text`），因此这里保留同名导出；
 * 内部转发一律经过 {@link internals}，以便测试替换（源 Python 测试正是 monkeypatch
 * `compiler._parse_frontmatter` 来统计解析次数）。
 *
 * @param {string} content - 完整文档文本。
 * @returns {Record<string, unknown>} 解析出的顶层字段。
 */
export function _parseFrontmatter(content) {
  return fmParseFrontmatter(content)
}

/** 源实现的同名 snake_case 别名。 */
export const _parse_frontmatter = _parseFrontmatter

/**
 * `path.relative_to(root).as_posix()` 的等价（源实现 `_safe_relative`）。
 *
 * 差异：Python 在 `path` 不在 `root` 之下时抛 `ValueError`，本移植按共享基础层的
 * `relativePosix` 返回 `../` 形式的相对路径（本模块内部不使用它）。
 * @param {string} root - 基准目录。
 * @param {string} path - 目标路径。
 * @returns {string} POSIX 形式的相对路径。
 */
export function _safeRelative(root, path) {
  return relativePosix(path, root)
}

/** 源实现的同名 snake_case 别名。 */
export const _safe_relative = _safeRelative

/**
 * 取数层转发（旧私有名保留：外部模块与测试仍按这些名字调用）。
 *
 * 实现在 `compiler-sources` / `compiler-knowledge`；这里只把本模块的读取原语与
 * 激活函数注入进去，保证"读取原语只有一份"。
 *
 * **跨批次拼写兜底**：取数层由另一批次移植，关键字既可能按 Python 的 snake_case
 * 保留、也可能按 PORTING 规范改成 camelCase，因此这里**两种拼写都传**
 * （与 `versioning.js` 的 `expected_state`/`expectedState` 同一做法）。
 * ---------------------------------------------------------------------------
 */

/**
 * 构造取数层的注入参数（读取原语与解析原语）。
 * @returns {Record<string, unknown>} 参数对象。
 */
function primitiveInjection() {
  return {
    read_text: internals.readText,
    readText: internals.readText,
    parse_frontmatter: internals.parseFrontmatter,
    parseFrontmatter: internals.parseFrontmatter,
  }
}

/**
 * 转发：枚举 Story Bible 下的候选文件（源实现 `_iter_bible_files`）。
 * @param {string} bible - `story-bible/` 目录。
 * @param {{scanChapterCards?: boolean, scan_chapter_cards?: boolean}} [options] - 是否扫描章节卡。
 * @returns {string[]} 文件路径列表。
 */
export function _iterBibleFiles(bible, options = {}) {
  const scanChapterCards = options.scanChapterCards ?? options.scan_chapter_cards ?? false
  return collaborator('iterBibleFiles')(bible, {
    scan_chapter_cards: scanChapterCards,
    scanChapterCards,
  })
}

/** 源实现的同名 snake_case 别名（关键字参数以选项对象承载）。 */
export const _iter_bible_files = _iterBibleFiles

/**
 * 转发：扫描 Story Bible 得到 canon 条目（源实现 `_story_bible_entries`）。
 * @param {string} root - 项目根。
 * @param {{scanChapterCards?: boolean, scan_chapter_cards?: boolean, volume?: string|null}} [options] - 扫描范围。
 * @returns {Record<string, unknown>[]} 条目列表。
 */
export function _storyBibleEntries(root, options = {}) {
  const scanChapterCards = options.scanChapterCards ?? options.scan_chapter_cards ?? false
  const volume = options.volume ?? null
  return collaborator('storyBibleEntries')(root, {
    scan_chapter_cards: scanChapterCards,
    scanChapterCards,
    volume,
    ...primitiveInjection(),
  })
}

/** 源实现的同名 snake_case 别名（关键字参数以选项对象承载）。 */
export const _story_bible_entries = _storyBibleEntries

/**
 * 转发：按请求实体 ID 定位 canon 对象（源实现 `_story_bible_lookup`）。
 *
 * @param {string} root - 项目根。
 * @param {Set<string>} wantedIds - 显式请求的实体 ID 集合。
 * @param {object} [options] - 检索上下文。
 * @param {Set<string>} [options.characters] - 角色 ID 集合。
 * @param {Set<string>} [options.locations] - 地点 ID 集合。
 * @param {Set<string>} [options.events] - 事件 ID 集合。
 * @param {number|null} [options.chapter] - 当前章号。
 * @param {number|null} [options.volume] - 规范化卷号。
 * @param {string|null} [options.volumeId] - 规范化卷 token（`volume-01`）。
 * @param {string} [options.text] - 激活判定用的文本。
 * @param {Record<string, unknown>|null} [options.activationState] - 时效状态。
 * @returns {Record<string, unknown>[]} canon 条目。
 */
export function _storyBibleLookup(root, wantedIds, options = {}) {
  const volumeId = options.volumeId ?? options.volume_id ?? null
  const activationState = options.activationState ?? options.activation_state ?? null
  const activate = collaborator('activateStoryBible')
  const applyTimed = collaborator('applyTimedEffects')
  return collaborator('storyBibleLookup')(root, wantedIds, {
    characters: options.characters ?? null,
    locations: options.locations ?? null,
    events: options.events ?? null,
    chapter: options.chapter ?? null,
    volume: options.volume ?? null,
    volume_id: volumeId,
    volumeId,
    text: options.text ?? '',
    activation_state: activationState,
    activationState,
    activate,
    apply_timed: applyTimed,
    applyTimed,
    ...primitiveInjection(),
  })
}

/** 源实现的同名 snake_case 别名。 */
export const _story_bible_lookup = _storyBibleLookup

/**
 * 转发：计算 canon 条目的 placement/tier/slot/预算豁免附加字段（源实现 `_placement_fields`）。
 * @param {Record<string, unknown>} entry - canon 条目。
 * @returns {Record<string, unknown>} 附加字段。
 */
export function _placementFields(entry) {
  return collaborator('placementFields')(entry)
}

/** 源实现的同名 snake_case 别名。 */
export const _placement_fields = _placementFields

/**
 * 转发：按 truth 对象 ID 取原文（源实现 `_story_bible_truth_lookup`）。
 *
 * 返回形状：源实现是 `dict[id, {text, evidence}]`，本模块一律经 `lookupEntry` 查表，
 * 因此取数层用普通对象或 `Map` 都能工作。
 *
 * @param {string} root - 项目根。
 * @param {Set<string>} wantedIds - truth 对象 ID 集合。
 * @param {{scanChapterCards?: boolean, scan_chapter_cards?: boolean}} [options] - 扫描范围。
 * @returns {Record<string, {text: string, evidence: string}>|Map<string, {text: string, evidence: string}>} ID → truth 记录。
 */
export function _storyBibleTruthLookup(root, wantedIds, options = {}) {
  const scanChapterCards = options.scanChapterCards ?? options.scan_chapter_cards ?? false
  return collaborator('storyBibleTruthLookup')(root, wantedIds, {
    scan_chapter_cards: scanChapterCards,
    scanChapterCards,
    ...primitiveInjection(),
  })
}

/** 源实现的同名 snake_case 别名。 */
export const _story_bible_truth_lookup = _storyBibleTruthLookup

/**
 * 转发：读取历史窗口文本（源实现 `_history_scan_text`）。
 * @param {string} root - 项目根。
 * @param {number} chapter - 当前章号。
 * @param {number} span - 扫描跨度（0 表示不扫描）。
 * @returns {string} 拼接后的历史文本。
 */
export function _historyScanText(root, chapter, span) {
  return collaborator('historyScanText')(root, chapter, span, primitiveInjection())
}

/** 源实现的同名 snake_case 别名。 */
export const _history_scan_text = _historyScanText

/**
 * 转发：读取最近章节摘要（源实现 `_chapter_summaries`）。
 * @param {string} root - 项目根。
 * @param {number} history - 需要回顾的章节数。
 * @returns {Record<string, string>[]} 摘要条目。
 */
export function _chapterSummaries(root, history) {
  return collaborator('chapterSummaries')(root, history, primitiveInjection())
}

/** 源实现的同名 snake_case 别名。 */
export const _chapter_summaries = _chapterSummaries

/**
 * 转发：读取活跃线程条目（源实现 `_thread_items`）。
 * @param {string} root - 项目根。
 * @param {Set<string>} activeIds - 活跃线程 ID 集合。
 * @returns {Record<string, string>[]} 线程条目。
 */
export function _threadItems(root, activeIds) {
  return collaborator('threadItems')(root, activeIds, primitiveInjection())
}

/** 源实现的同名 snake_case 别名。 */
export const _thread_items = _threadItems

/**
 * knowledge 解析（源实现 `_knowledge_entries`，实现已抽到 `compiler_knowledge`）。
 * @param {string} content - `character-knowledge.md` 的文本。
 * @param {Set<string>|null} [povLabels] - POV 视角标签集合。
 * @returns {{knows: Record<string, string>[], does_not_know: Record<string, string>[]}} 解析结果。
 */
export function _knowledgeEntries(content, povLabels = null) {
  return knowledgeEntriesImpl(content, povLabels)
}

/** 源实现的同名 snake_case 别名。 */
export const _knowledge_entries = _knowledgeEntries

/**
 * truth 关联解析（源实现 `_knowledge_truth_links`，实现已抽到 `compiler_knowledge`）。
 *
 * 返回形状：源实现是 `dict[str, dict[str, set[str]]]`，已落盘的 `compiler-knowledge.js`
 * 用 `Map<string, {known: Set<string>, unknown: Set<string>}>` 承载（本模块的查表
 * 一律经 `lookupEntry`，两种形状都能用）。
 *
 * @param {string} content - `character-knowledge.md` 的文本。
 * @returns {Map<string, {known: Set<string>, unknown: Set<string>}>} truth ID → 已知/未知者集合。
 */
export function _knowledgeTruthLinks(content) {
  return knowledgeTruthLinksImpl(content)
}

/** 源实现的同名 snake_case 别名。 */
export const _knowledge_truth_links = _knowledgeTruthLinks

/**
 * 解析本章有效的作者创作约束（只读；失败时返回带诊断的块，不抛异常）。
 *
 * `volume_id` 由请求给出；旧请求没有它时按"未指定卷"处理：此时仍会读取项目配置，
 * 但**不**做卷级覆盖解析——猜一个卷号会把别卷的局部例外应用到本章。
 *
 * @param {string} root - 项目根。
 * @param {Record<string, unknown>} request - ContextRequest。
 * @param {number} chapter - 当前章号（源实现的形参，函数体内**未使用**；保留签名以便逐字对照）。
 * @returns {Record<string, unknown>} `{ok, code, message, policy, ...}`。
 * @throws {CompilerDependencyError} `authoring-policy.js` 未落盘且未注入时。
 */
export function _authoringPolicyBlock(root, request, chapter) {
  void chapter
  const resolveForChapter = collaborator('resolveForChapter')
  const volume = getOr(request, 'volume_id', null)
  if (volume === null || volume === undefined) {
    return {
      ok: false,
      code: 'AUTHORING_POLICY_UNRESOLVED',
      message: '请求未给出 volume_id：无法判断本章属于哪一卷，也就无法解析'
        + '卷级/章级局部覆盖。请在 ContextRequest 里声明 volume_id。',
      policy: null,
    }
  }
  const rawChapterId = getOr(request, 'chapter_id', null)
  // 章节 ID 是**章级局部覆盖**的定位符；请求没给就按"本章没有章级覆盖"处理，
  // 由调用方在需要章级例外时显式传入。
  const chapterId = typeof rawChapterId === 'string' && rawChapterId.trim() !== ''
    ? rawChapterId
    : null
  const expectedDigest = getOr(request, 'policy_digest', null)
  return resolveForChapter(root, {
    volume,
    chapter_id: chapterId,
    chapterId,
    expected_digest: expectedDigest,
    expectedDigest,
  })
}

/** 源实现的同名 snake_case 别名。 */
export const _authoring_policy_block = _authoringPolicyBlock

/**
 * 软关联检索轮；`maxChapter` 是"此前历史"的覆盖上界。
 *
 * `maxChapter <= 0` 表示**没有更早的章节**（写第 1 章时 `chapter - 1 = 0`），
 * 此时直接返回空：检索层的 `max_chapter` 沿用"0 = 不限"的既有约定，不在这里改写它，
 * 因为注入的检索器（含语义向量检索器）只保证实现 `retrieve(...)` 的既有签名。
 * 不短路的话，第一章会召回第 80 章以后的细节，把还没发生的结局当作"已回顾的历史"
 * （方案 8.4 / T56）。
 *
 * **检索器调用协议**：源实现是关键字调用
 * `retriever.retrieve(queries, top_k=…, max_chapter=…, exclude_ids=…)`；JS 侧的
 * 检索器协议是位置参数（见 `retrieval.js` 的 `Retriever.retrieve`），因此这里按位置传入，
 * 未在源实现里指定的 `kind_filter` / `min_chapter` / `chapter_bound` 一律取源实现的缺省值
 * （`None` / `0` / `false`）。
 *
 * @param {string} root - 项目根。
 * @param {string[]} queries - 查询文本。
 * @param {number} topK - 召回条数上限。
 * @param {Set<string>} excludeIds - 需要排除的 ID。
 * @param {number} maxChapter - 覆盖上界；`<= 0` 直接返回空数组。
 * @param {{retrieve: Function}|null} [retriever] - 注入的检索器；缺省走 `retrieval.search`。
 * @returns {Record<string, unknown>[]} 命中条目。
 */
export function _semanticSearch(root, queries, topK, excludeIds, maxChapter, retriever = null) {
  if (maxChapter <= 0) return []
  if (retriever !== null && retriever !== undefined) {
    return retriever.retrieve(queries, topK, null, 0, maxChapter, excludeIds, false)
  }
  return collaborator('search')(root, queries, {
    top_k: topK,
    topK,
    max_chapter: maxChapter,
    maxChapter,
    exclude_ids: excludeIds,
    excludeIds,
    chapter_bound: true,
    chapterBound: true,
  })
}

/** 源实现的同名 snake_case 别名。 */
export const _semantic_search = _semanticSearch

/**
 * 软关联轮无命中时的查询占位项（`kind=note`）。
 *
 * 语义检索是"软关联补充"，优先级最低；命中不足时上下文包退化为查询占位，
 * 而不是静默留空——留空会让"查过但没查到"与"根本没查"无法区分。
 *
 * @param {string[]} queries - 查询文本。
 * @returns {Record<string, unknown>[]} 占位条目（`score` 在 Python 侧是 `float`，此处承载为数字 `0`）。
 */
export function queryPlaceholders(queries) {
  return queries.map((query, index) => ({
    id: `query.${index + 1}`,
    kind: 'note',
    text: `[待检索] ${query}`,
    score: 0.0,
    evidence: '',
    retrieval_kind: 'query-placeholder',
  }))
}

/** 源实现的同名 snake_case 别名。 */
export const query_placeholders = queryPlaceholders
/**
 * 编译编排。
 * ---------------------------------------------------------------------------
 */

/**
 * 取 `(\d+)$` 的 Unicode 数字类（Python 的 `\d`），并补上 Python `$` 多出来的那个位置。
 *
 * 源实现是 `re.search(r"(\d+)$", str(volume_id))`。Python 的 `$`（无 `MULTILINE`）
 * 匹配**串尾**或**结尾换行之前**；JS 的 `$` 只匹配串尾，所以 `/[\p{Nd}]+$/u` 比源实现
 * 少一个位置：`"volume-01\n"` 在 Python 命中 `01`、在这里不命中。该差异有实际后果——
 * `validateContextRequest` 只要求 `normalizeVolumeToken(volume_id) !== null`，而它对结尾
 * 换行是宽容的（`"volume-01\n"` 规范化为 `"volume-01"`），于是同一个请求会拿到
 * `volumeId: 'volume-01'` 却拿到 `volume: null`，卷级作用域判定少了一半依据。
 * `(?=\n?$)` 把那个位置补回来；其余写法（尾部空格、尾部 `\r`）两侧仍然一致：都不命中。
 */
const DIGIT_RUN_AT_END_RE = /[\p{Nd}]+(?=\n?$)/u

/**
 * Python `int(token)` 对数字串的等价转换：只认 ASCII 与全角数字。
 * @param {string} token - 纯数字串（已由 {@link DIGIT_RUN_AT_END_RE} 保证）。
 * @returns {number} 数值；无法转换时为 `NaN`。
 */
function parseDigitRun(token) {
  let digits = ''
  for (const character of token) {
    const code = character.codePointAt(0)
    if (code >= 0x30 && code <= 0x39) {
      digits += character
      continue
    }
    if (code >= 0xff10 && code <= 0xff19) {
      digits += String(code - 0xff10)
      continue
    }
    return Number.NaN
  }
  return digits === '' ? Number.NaN : Number(digits)
}

/**
 * 集合的并集（`a | b`）。
 * @param {Set<string>} left - 左集合。
 * @param {Set<string>} right - 右集合。
 * @returns {Set<string>} 新集合。
 */
function setUnion(left, right) {
  return new Set([...left, ...right])
}

/**
 * `next(iter(value), None)` 的等价。
 *
 * 差异：Python 的 `set` 迭代顺序由字符串哈希决定（默认随机化），因此源实现这里取到的
 * 是**任意一个** POV；本移植取插入顺序里的第一个，结果确定且仍在同一取值范围内。
 * @param {Set<string>} value - 集合。
 * @returns {string|null} 首个元素，空集合为 `null`。
 */
function firstOf(value) {
  for (const item of value) return item
  return null
}

/**
 * 从项目根与 ContextRequest 生成 ChapterContextPacket（只读、确定性）。
 *
 * `canonRecallEmbedder` 为 M9.3 设定层召回兜底的可选注入点：仅当显式提供
 * 且 `request["semantic_canon_top_k"] > 0` 时才启用，缺省整轮关闭。
 *
 * 整次编译在一个读取作用域内：多遍遍历 Story Bible 时只读一次盘。
 *
 * @param {string} root - 项目根（`Path(root).resolve()` 后使用）。
 * @param {Record<string, unknown>} request - 通过 `validateContextRequest` 的请求。
 * @param {object} [options] - 可选注入点。
 * @param {{retrieve: Function}|null} [options.semanticRetriever] - 软关联检索器。
 * @param {unknown} [options.canonRecallEmbedder] - 设定层召回兜底的 embedder。
 * @returns {Record<string, unknown>} ChapterContextPacket。
 * @throws {ContextContractError} 请求或产物不合契约时（请求先校验，产物在 `finally` 中校验）。
 * @throws {CompilerDependencyError} 依赖的跨批次模块尚未落盘且未注入时。
 */
export function compileContext(root, request, options = {}) {
  return readScope(() => _compileContextScoped(root, request, options))
}

/** 源实现的同名 snake_case 别名。 */
export const compile_context = compileContext

/**
 * `compileContext` 的作用域内实现（源实现 `_compile_context_scoped`）。
 *
 * 单独导出是为了让"已经在作用域里"的调用方（例如嵌套在别的只读流程中）复用同一实现，
 * 调用它**不会**自己开作用域。
 *
 * @param {string} root - 项目根。
 * @param {Record<string, unknown>} request - ContextRequest。
 * @param {object} [options] - 同 {@link compileContext}。
 * @returns {Record<string, unknown>} ChapterContextPacket。
 */
export function _compileContextScoped(root, request, options = {}) {
  validateContextRequest(request)
  const projectRoot = resolvePath(root)
  const semanticRetriever = options.semanticRetriever ?? options.semantic_retriever ?? null
  const canonRecallEmbedder = options.canonRecallEmbedder ?? options.canon_recall_embedder ?? null

  const chapter = toInt(request.chapter)
  const history = toInt(getOr(request, 'history', 3), 3)
  const povIds = new Set()
  for (const item of listOf(request.pov)) {
    if (isMapping(item) && item.id) povIds.add(strippedId(item))
  }
  const castIds = new Set(povIds)
  for (const item of listOf(request.cast)) {
    if (isMapping(item) && item.id) castIds.add(strippedId(item))
  }
  const threadIds = new Set()
  for (const item of listOf(request.active_threads)) {
    if (isMapping(item) && item.id) threadIds.add(strippedId(item))
  }

  const locationValue = request.location
  let locationIds = new Set()
  if (isMapping(locationValue)) {
    locationIds = new Set([rawId(locationValue)])
  } else if (Array.isArray(locationValue)) {
    locationIds = new Set(locationValue.filter((item) => isMapping(item)).map(rawId))
  }
  locationIds.delete('')

  const eventIds = new Set()
  for (const item of listOf(request.events)) {
    if (isMapping(item) && item.id) eventIds.add(rawId(item))
  }

  const volumeMatch = DIGIT_RUN_AT_END_RE.exec(String(getOr(request, 'volume_id', '')))
  const volumeNumber = volumeMatch === null ? null : parseDigitRun(volumeMatch[0])
  // 规范化卷号（volume-01）：作用域**硬资格**用它判定，不靠正则切片猜。
  const volumeToken = collaborator('normalizeVolumeToken')(getOr(request, 'volume_id', null))

  // A · 历史窗口扫描：请求级 scan_span 覆盖条目级设置；缺省 0 保持旧行为。
  const rawScanSpan = getOr(request, 'scan_span', 0)
  const scanSpan = Number.isInteger(rawScanSpan) ? rawScanSpan : 0
  const scanText = _historyScanText(projectRoot, chapter, scanSpan)
  const activationText = [
    String(getOr(request, 'objective', '')),
    ...listOf(request.queries).filter((item) => typeof item === 'string'),
    scanText,
  ].join('\n')

  // M8.5 时效状态：只读加载（缺失/损坏退化为空状态），不在此推进——推进只在章节
  // 提交成功后由 commit.MemoryCommitter.apply() 执行。
  const activationState = collaborator('loadState')(projectRoot)
  const canon = _storyBibleLookup(projectRoot, setUnion(castIds, locationIds), {
    characters: castIds,
    locations: locationIds,
    events: eventIds,
    chapter,
    volume: volumeNumber,
    volumeId: volumeToken,
    text: activationText,
    activationState,
  })

  const stateText = internals.readText(join(projectRoot, 'memory', 'state', 'current.md')).trim()
  const currentState = []
  if (stateText) {
    for (const line of splitLines(stateText)) {
      const stripped = line.trim()
      if (stripped === '' || stripped.startsWith('#')) continue
      // 全角『：』是模板写法，半角『:』同样接受——只认前者会让作者/模型写下的
      // `截至章节: 12`、`当前主线目标: 找到旧钥匙` 整条静默消失（无任何告警），
      // 而这两项正是写作必需的骨架信息。
      const index = stripped.search(STATE_LINE_SPLIT_RE)
      if (index < 0) continue
      const key = stripped.slice(0, index)
      const value = stripped.slice(index + 1)
      if (key.trim() === '') continue
      currentState.push({ id: `state.${key.trim()}`, kind: 'state', text: value.trim() })
    }
  }

  const povLabels = new Set(povIds)
  for (const item of listOf(request.pov)) {
    if (!isMapping(item)) continue
    for (const key of ['alias', 'label', 'name']) {
      if (pyTruthy(item[key])) povLabels.add(String(item[key]))
    }
  }

  let knowledge = { knows: [], does_not_know: [] }
  const knowledgeText = internals.readText(
    join(projectRoot, 'memory', 'knowledge', 'character-knowledge.md'),
  )
  if (knowledgeText) {
    const parsed = _knowledgeEntries(knowledgeText, povLabels)
    knowledge = { knows: parsed.knows, does_not_know: parsed.does_not_know }
  }

  // A2 真相区：perspective 决定 story-bible truth 对象以何种可见性进入包。
  const perspective = String(getOr(request, 'perspective', 'pov') ?? 'pov')
  const requestedTruthIds = new Set()
  for (const item of listOf(request.truth_ids)) {
    if (pyTruthy(item)) requestedTruthIds.add(String(item))
  }
  const packetConstraints = Array.isArray(request.constraints)
    ? request.constraints.map((item) => String(item))
    : []
  const truthPayload = []
  /** 请求点名、但 Story Bible 里找不到的 truth ID（见下方诊断）。 */
  const missingTruthIds = []
  if (requestedTruthIds.size > 0) {
    const truthObjects = _storyBibleTruthLookup(projectRoot, requestedTruthIds)
    const truthLinks = knowledgeText ? _knowledgeTruthLinks(knowledgeText) : null
    for (const truthId of [...requestedTruthIds].sort(compareCodePoints)) {
      const obj = lookupEntry(truthObjects, truthId)
      if (obj === undefined || obj === null) {
        // 找不到就跳过（不编造原文），但**不能连"找过、没找到"一起丢掉**。
        // 本模块对软关联检索专门立了这条规矩（见 {@link queryPlaceholders}：
        // 「留空会让『查过但没查到』与『根本没查』无法区分」），而 truth 是
        // 调用方**点名要**的：静默丢弃会让"ID 写错/真相在别卷/还没写"三种情况
        // 在上下文包里长得一模一样 —— 包合法、`truth` 是空数组，作者只会以为
        // 这一章本来就没有真相要交代。诊断在循环后统一写入 `constraints`。
        missingTruthIds.push(truthId)
        continue
      }
      const links = lookupEntry(truthLinks, truthId)
      const knownNames = links?.known instanceof Set ? links.known : new Set(listOf(links?.known))
      const unknownNames = links?.unknown instanceof Set ? links.unknown : new Set(listOf(links?.unknown))
      const povKnows = intersects(povLabels, knownNames) && !intersects(povLabels, unknownNames)
      if (perspective === 'author' || perspective === 'writer') {
        truthPayload.push({
          id: truthId,
          text: obj.text,
          visibility: perspective,
          evidence: obj.evidence,
        })
        if (perspective === 'writer' && !povKnows) {
          // writer 可见真相但不得向当前 POV 角色泄露（knowledge 未确认其已知）。
          packetConstraints.push(`真相 ${truthId}（${obj.text}）不得向本视角角色揭示或暗示。`)
        }
      } else if (povKnows) {
        // pov：只有角色 knowledge 已知的真相原文才进入；未知的一律只走 does_not_know 掩码。
        truthPayload.push({ id: truthId, text: obj.text, visibility: 'pov', evidence: obj.evidence })
      }
    }
  }
  if (missingTruthIds.length > 0) {
    // 与作者配置不可用同一处置：**不静默继续**，写成一条硬约束，让报告里留下痕迹。
    packetConstraints.push(
      `请求的真相 ${missingTruthIds.join('、')} 在 Story Bible 中找不到（ID 拼写、所在卷或尚未建立）：`
      + '本轮上下文不包含它们的原文。在补齐之前，不得假定这些真相已经交代过，也不得凭印象替它们补写内容。',
    )
  }

  const recentContinuity = _chapterSummaries(projectRoot, history)
  const threads = _threadItems(projectRoot, threadIds)
  const queries = listOf(request.queries)
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => String(item))

  let packet = {
    version: 1,
    chapter,
    contract: {
      pov: listOf(request.pov).map((item) => ({
        id: item.id,
        label: getOr(item, 'alias', item.id),
      })),
      objective: String(getOr(request, 'objective', '')),
    },
    canon,
    truth: truthPayload,
    current_state: currentState,
    knowledge,
    active_threads: threads,
    recent_continuity: recentContinuity,
    retrieved_context: [],
    constraints: packetConstraints,
    budget: {
      allocated: toInt(getOr(request, 'budget_tokens', 0), 0),
      used: 0,
      truncated: false,
    },
  }
  if (pyTruthy(request.location)) {
    const location = request.location
    // `locationIds` above already filters non-mappings before reading `id`; this
    // branch must be the same reader, because `request.location` is **not** covered
    // by `validateContextRequest` (unlike `pov`, `cast` and `active_threads`).
    // Unguarded, `"location": [null]` escaped as a bare `TypeError: Cannot read
    // properties of null` from the middle of the compiler — past the CLI's
    // `ContextContractError` branch, which only catches contract failures — and
    // `"location": ["LOC-A"]` produced `{ id: undefined }`, which serializes as
    // `"location": {}`: a location the packet claims to have and cannot name.
    const ids = (isMapping(location) ? [location] : listOf(location))
      .filter((item) => isMapping(item))
      .map(rawId)
      .filter((item) => item !== '')
    packet.contract.location = ids.length > 0 ? { id: ids[0] } : null
  }

  // 作者创作约束：**独立区块**，不伪装成一张 activation.always_on 副卡
  // （副卡还要过状态筛选、激活规则与预算，承担不了全局配置职责）。
  // 请求里的 policy_digest 只是期望值：这里重新读真实配置再比较，不符就明确失败。
  packet.authoring_policy = _authoringPolicyBlock(projectRoot, request, chapter)
  if (!packet.authoring_policy.ok) {
    // 配置缺失/未决/漂移时**不静默继续**：把它写成硬约束，让正式生成停下来说明原因。
    const reason = String(packet.authoring_policy.message || '作者配置不可用')
    packetConstraints.push(
      `作者创作约束不可用（${packet.authoring_policy.code}）：${reason}`
      + '；在修复之前不得按默认档继续正式生成。',
    )
    packet.constraints = packetConstraints
  }

  // 第四轮（双轨软关联检索）：queries 驱动，只查已完成章节（结束章 < 本章）的
  // 情节层语料，并排除已由确定性层注入的 ID（canon / thread / recent）与调用方
  // 显式排除的 ID（semantic_exclude_ids），防重复。
  //
  // 命中不足时**保留查询占位**（kind=note）：软关联是"可有可无"的补充，但作者与
  // 调试者必须能看出"这一轮查过、只是没查到"，而不是看到一片空白。
  if (queries.length > 0) {
    const rawSemanticTopK = getOr(request, 'semantic_top_k', 0)
    const semanticTopK = Number.isInteger(rawSemanticTopK) ? rawSemanticTopK : 0
    const excluded = new Set()
    for (const section of ['canon', 'active_threads', 'recent_continuity']) {
      for (const item of listOf(packet[section])) excluded.add(rawId(item))
    }
    for (const item of listOf(request.semantic_exclude_ids)) {
      if (pyTruthy(item)) excluded.add(String(item))
    }
    const hits = semanticTopK > 0
      ? _semanticSearch(projectRoot, queries, semanticTopK, excluded, chapter - 1, semanticRetriever)
      : []
    packet.retrieved_context = pyTruthy(hits) ? hits : queryPlaceholders(queries)
  }

  // M9.3 设定层召回兜底：作为「软关联补充」并入 retrieved_context（标 kind=canon-recall），
  // **绝不写进 canon**——语义结果只补充确定性结果，不能覆盖 canon。
  // 缺省整轮关闭（没有 embedder 或 semantic_canon_top_k<=0 时不产出）。
  const rawCanonTopK = getOr(request, 'semantic_canon_top_k', 0)
  const canonTopK = Number.isInteger(rawCanonTopK) ? rawCanonTopK : 0
  if (canonRecallEmbedder !== null && canonRecallEmbedder !== undefined && canonTopK > 0
    && queries.length > 0) {
    const rejected = []
    const recallCanon = collaborator('recallCanon')
    const excluded = new Set()
    for (const section of ['canon', 'active_threads', 'recent_continuity', 'retrieved_context']) {
      for (const item of listOf(packet[section])) excluded.add(rawId(item))
    }
    const volumeIdOrNull = String(getOr(request, 'volume_id', '')) || null
    const povId = firstOf(povIds)
    const recalled = recallCanon(projectRoot, queries, {
      top_k: canonTopK,
      topK: canonTopK,
      pov_id: povId,
      povId,
      volume_id: volumeIdOrNull,
      volumeId: volumeIdOrNull,
      exclude_ids: excluded,
      excludeIds: excluded,
      embedder: canonRecallEmbedder,
      diagnostics: rejected,
    })
    packet.retrieved_context = [
      ...listOf(packet.retrieved_context),
      ...listOf(recalled).map((item) => ({ ...item, kind: 'canon-recall' })),
    ]
    if (pyTruthy(rejected)) {
      // 拒选必须留下可读说明：否则"读错了卷（被挡住）"与"确实没有相关设定"
      // 在报告里长得一模一样，作者无从判断该不该补设定。
      packet.retrieved_context.push({
        id: 'canon-recall.skipped',
        kind: 'note',
        text: '设定语义召回跳过 ' + String(rejected.length) + ' 个不属于本卷或未取得采用资格的对象：'
          + rejected.map((item) => `${item.id}（${item.code}）`).join('、'),
        score: 0.0,
        evidence: '',
        retrieval_kind: 'canon-recall-skip',
      })
    }
  }

  // M8.5 时效推进：把本轮实际生效的 activation 登记成 pending 集，交给 commit 应用。
  packet.activated_entries = _activatedEntries(projectRoot, chapter, listOf(packet.canon))

  try {
    packet = collaborator('applyBudget')(packet)
  } finally {
    validateContextPacket(packet)
  }
  return packet
}

/** 源实现的同名 snake_case 别名。 */
export const _compile_context_scoped = _compileContextScoped

/**
 * 两个集合是否有交集（`bool(a & b)`）。
 * @param {Set<string>} left - 左集合。
 * @param {Set<string>} right - 右集合。
 * @returns {boolean} 有交集时为 true。
 */
function intersects(left, right) {
  for (const item of left) {
    if (right.has(item)) return true
  }
  return false
}

/**
 * 从本轮的激活登记表抽取 M8.5 pending 激活集（只读，不推进状态）。
 *
 * 登记表由 `_storyBibleLookup` 在本次调用内写入；这里只按 canon 顺序取值，
 * 保证输出稳定。状态推进仍由 `commit.MemoryCommitter.apply()` 在用户授权后执行。
 *
 * **只在时效状态文件存在时产出**：没有 `memory/state/activation.json` 就没有
 * 任何已生效的时效状态，凭空产出 pending 集会让 commit 去推进一个不存在的状态。
 * 只收有实际时效字段（sticky / cooldown / delay 有其一）的条目。
 *
 * @param {string} root - 项目根。
 * @param {number} chapter - 当前章号。
 * @param {Record<string, unknown>[]} canon - 本轮 canon 条目。
 * @returns {Record<string, unknown>[]} pending 激活集。
 */
export function _activatedEntries(root, chapter, canon) {
  if (!isFile(collaborator('statePath')(root))) return []
  const table = collaborator('lastActivation')()
  const entryTiming = collaborator('entryTiming')
  const pending = []
  for (const item of listOf(canon)) {
    const itemId = rawId(item)
    const activation = lookupEntry(table, itemId)
    if (!isMapping(activation)) continue
    const [sticky, cooldown, delay] = normalizeTiming(entryTiming({ activation }))
    if (!sticky && !cooldown && !delay) continue // 无时效字段：不进入 pending 集
    pending.push({
      id: itemId,
      chapter: toInt(chapter, 0),
      sticky_chapters: sticky,
      cooldown_chapters: cooldown,
      delay_until_chapter: delay,
    })
  }
  return pending
}

/** 源实现的同名 snake_case 别名。 */
export const _activated_entries = _activatedEntries

/**
 * `entry_timing(...)` 返回值的归一化。
 *
 * 源实现返回三元组，本移植接受数组（同形状）或对象（按 camelCase / snake_case 读字段），
 * 以便与 `activation-state.js` 的实际形状解耦（跨批次拼写兜底）。
 * @param {unknown} value - `entryTiming()` 的返回值。
 * @returns {[unknown, unknown, unknown]} `[sticky, cooldown, delay]`。
 */
function normalizeTiming(value) {
  if (Array.isArray(value)) return [value[0] ?? null, value[1] ?? null, value[2] ?? null]
  if (isMapping(value)) {
    return [
      value.sticky ?? value.sticky_chapters ?? null,
      value.cooldown ?? value.cooldown_chapters ?? null,
      value.delay ?? value.delay_until_chapter ?? null,
    ]
  }
  return [null, null, null]
}

/**
 * 编译并以紧凑 JSON 返回（键序固定，便于差分比较）。
 *
 * 源实现是 `json.dumps(..., ensure_ascii=False, sort_keys=True, indent=2)`：**不含**结尾换行。
 *
 * @param {string} root - 项目根。
 * @param {Record<string, unknown>} request - ContextRequest。
 * @returns {string} JSON 文本。
 */
export function compileToJson(root, request) {
  return packetJsonText(compileContext(root, request))
}

/** 源实现的同名 snake_case 别名。 */
export const compile_to_json = compileToJson

/**
 * 上下文包的 JSON 文本（移植层新增，无 Python 对应函数）。
 *
 * Python 的 `json.dumps` 会把**浮点** `0.0` 写成 `0.0`；JS 里 `0.0 === 0`，直接序列化
 * 会写成 `0`（`PORTING.md` §3.2 / §9.1）。上下文包里由编译器自己构造的浮点字段只有
 * `retrieved_context[*].score`（`query_placeholders` / canon-recall 跳过说明），因此
 * 这里只在**序列化视图**中把它们换成保留字面量的 `RawNumber`，包内的数字值不变，
 * 下游（预算裁剪、提示渲染）照旧做算术。
 *
 * 取数层若在 canon 条目里塞入其它 Python 浮点，本函数不做处理（那是取数层的字面量，
 * 本模块无从判断哪些是 float）。
 *
 * @param {unknown} packet - ChapterContextPacket。
 * @returns {string} `json.dumps(packet, ensure_ascii=False, sort_keys=True, indent=2)` 的等价文本（无结尾换行）。
 */
export function packetJsonText(packet) {
  return jsonDumps(pinFloatScores(packet), {
    sortKeys: true,
    indent: '  ',
    separators: [',', ': '],
  })
}

/**
 * 把 `retrieved_context[*].score` 换成保留 Python 浮点字面量的 `RawNumber`。
 * @param {unknown} packet - ChapterContextPacket。
 * @returns {unknown} 供序列化使用的视图（其余字段原样）。
 */
function pinFloatScores(packet) {
  if (!isMapping(packet) || !Array.isArray(packet.retrieved_context)) return packet
  return {
    ...packet,
    retrieved_context: packet.retrieved_context.map((item) => {
      if (!isMapping(item) || typeof item.score !== 'number') return item
      return { ...item, score: new RawNumber(formatFloat(item.score)) }
    }),
  }
}

/**
 * 把多次 `print()` 的输出拼成 stdout 文本（每段各带一个结尾换行）。
 * @param {string[]} chunks - 片段。
 * @returns {string} stdout 文本。
 */
function printLines(chunks) {
  return chunks.length === 0 ? '' : `${chunks.join('\n')}\n`
}

/**
 * 组装一次 CLI 运行的结果（形状与 DSH 工具的 `runXxx` 约定一致，见 `PORTING.md` §5.10）。
 * @param {number} exitCode - 退出码。
 * @param {string[]} stdoutLines - stdout 行。
 * @param {string[]} stderrLines - stderr 行。
 * @param {unknown} data - 机器可读载荷。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
function cliResult(exitCode, stdoutLines, stderrLines, data) {
  return {
    ok: exitCode === 0,
    exitCode,
    stdout: printLines(stdoutLines),
    stderr: printLines(stderrLines),
    data,
  }
}

/**
 * CLI（源实现的 `_run_cli` / `__main__`）。
 * ---------------------------------------------------------------------------
 */

/**
 * 上下文编译命令入口。
 *
 * 源实现是 `python compiler.py <novel-root> --request <request.json> [--out packet.json]`：
 * 手写的参数循环（不是 `argparse`），`print()` 进 stdout、`print(..., file=sys.stderr)`
 * 进 stderr，`return 2` 表示输入不可用。本移植据此返回
 * `{ok, exitCode, stdout, stderr, data}`（`PORTING.md` §5.10），**不解析进程参数**。
 *
 * 与源实现一致的行为契约：
 * - 用法/未知参数/缺少 `--request`/请求文件不可用/请求不是对象 → `exitCode: 2`，理由写进 **stdout**；
 * - 请求或产物不合契约（`ContextContractError`）→ `exitCode: 2`，stderr 为
 *   `COMPILE_INVALID: <原因>`；其它异常照旧**上抛**（源实现会打印 traceback）；
 * - 给了 `--out` 就把上下文包**原子写入**该路径（UTF-8、LF、无结尾换行，与
 *   `json.dumps` 的文本一致），并把 `已写出上下文包：<原样参数>` 写进 stdout；
 *   否则把包文本打到 stdout（`print` 会补一个换行）。
 *
 * 请求文件的读取差异：Python 用 `utf-8-sig` 严格解码（非法字节抛 `UnicodeDecodeError`，
 * 落在 `请求文件不可用：` 分支）；Node 的 `readFileSync(..., 'utf8')` 把非法字节替换成
 * U+FFFD，于是"整串仍是合法 JSON"的输入可能被接受。实际输入是 JSON 文本，影响可忽略。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string}} [io] - 注入点：`cwd` 用于解析相对路径（缺省 `process.cwd()`）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果；
 *   `data` 成功时为 `{packet, root, request_path, out_path}`，失败时为 `{ok: false, error, ...}`。
 * @throws {Error} 非契约类异常原样上抛（与源实现一致）。
 */
export function runCompilerCli(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  const stdoutLines = []
  const stderrLines = []
  if (args.length === 0) {
    stdoutLines.push('用法：python compiler.py <novel-root> --request <request.json> [--out packet.json]')
    return cliResult(2, stdoutLines, stderrLines, { ok: false, error: 'MISSING_ARGUMENTS' })
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const root = pathResolve(cwd, args[0])
  let requestPath = null
  let outToken = null
  let outPath = null
  let index = 1
  while (index < args.length) {
    const token = args[index]
    if (token === '--request' && index + 1 < args.length) {
      requestPath = args[index + 1]
      index += 2
      continue
    }
    if (token === '--out' && index + 1 < args.length) {
      outToken = args[index + 1]
      outPath = pathResolve(cwd, outToken)
      index += 2
      continue
    }
    stdoutLines.push(`未知参数：${token}`)
    return cliResult(2, stdoutLines, stderrLines, { ok: false, error: 'UNKNOWN_ARGUMENT', token })
  }
  if (!requestPath) {
    stdoutLines.push('缺少 --request')
    return cliResult(2, stdoutLines, stderrLines, { ok: false, error: 'MISSING_REQUEST' })
  }
  const requestFile = pathResolve(cwd, requestPath)
  let request
  try {
    request = parseJson(readFileSync(requestFile, 'utf8')).value
  } catch (error) {
    stdoutLines.push(`请求文件不可用：${errorMessage(error)}`)
    return cliResult(2, stdoutLines, stderrLines, { ok: false, error: 'REQUEST_UNAVAILABLE' })
  }
  if (!isMapping(request)) {
    stdoutLines.push('请求必须是 JSON 对象')
    return cliResult(2, stdoutLines, stderrLines, { ok: false, error: 'REQUEST_NOT_OBJECT' })
  }
  let packet
  try {
    packet = compileContext(root, request)
  } catch (error) {
    if (error instanceof ContextContractError) {
      // 请求/产物不合契约属于**输入不可用**，按既有 CLI 约定用 rc 2，
      // 并以稳定的机器码开头，便于脚本分流（rc 1 留给"检查未通过"）。
      stderrLines.push(`COMPILE_INVALID: ${errorMessage(error)}`)
      return cliResult(2, stdoutLines, stderrLines, {
        ok: false,
        error: 'COMPILE_INVALID',
        message: errorMessage(error),
      })
    }
    throw error
  }
  const text = packetJsonText(packet)
  if (outPath !== null) {
    writeTextAtomic(outPath, text)
    stdoutLines.push(`已写出上下文包：${outToken}`)
  } else {
    stdoutLines.push(text)
  }
  return cliResult(0, stdoutLines, stderrLines, {
    packet,
    root,
    request_path: requestFile,
    out_path: outPath,
  })
}

/** 源实现的同名 snake_case 别名。 */
export const run_compiler_cli = runCompilerCli





