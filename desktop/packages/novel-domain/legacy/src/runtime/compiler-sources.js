/**
 * 编译器取数层：Story Bible 扫描、memory 历史读取与激活登记。
 *
 * 本模块是 `compiler.py` 拆分出来的**取数下层**（扫描 + 读取），编排与 CLI 仍在
 * `compiler.py`。它只依赖 `compiler-knowledge`（纯解析）与注入进来的读取原语。
 *
 * 边界（整理时冻结，不得顺手改动）：
 *
 * - **读取作用域不在这里**：`read_scope` / `_read_text` 仍由 `compiler.py` 拥有并按参数传入，
 *   本模块**不自建第二条读取路径**，因此"作用域内去重、作用域外逐次读盘"的语义不变。
 * - **扫描顺序**与 `sorted(bible.rglob("*.md"))` 逐项相同；`scan_chapter_cards=false`
 *   的目录剪枝只影响"扫哪些文件"，命中集合与投放结果逐字节不变（有等价性测试钉住）。
 * - **激活登记表挂在 threading.local**，不能用模块级 dict（会跨调用互相 clear）。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/compiler_sources.py`。
 *
 * 移植层差异（不影响任何可见文案、字段名与扫描结果）：
 *
 * - `threading.local()` 在 JS 里没有同名机制。默认实现退化为**模块级存储**，因此
 *   "同一调用内先 clear 再登记"的既有语义完整保留；需要真正的并发隔离时，由调用方
 *   用 {@link setActivationTls} / {@link setScopedEntryCache} 分别注入
 *   `node:async_hooks` 的 `AsyncLocalStorage`（见 `compiler.js` 的 `read_scope` 对应实现）。
 *   两个 setter 都是**移植新增**，不改变默认行为。
 * - `pathlib.Path` 用 {@link PyPath} 复刻：它是 `String` 的子类，因此既是可读文本
 *   （`fs` 原语直接可用、`JSON.stringify` 直接可用），又保留 `.name` / `.relative_to()` /
 *   `.as_posix()` / `.parent` / `.glob()` 这些源实现真实调用到的方法。
 *   `Path` 的排序规则（逐组件比较）由 {@link pyPathCompare} 复刻；
 *   `Path.relative_to()` 的 ValueError 用 {@link RelativePathError} 保留同名类型与文案。
 * - `os.walk` 的遍历顺序未定义，源实现最后统一 `sorted()`；本移植用同名的
 *   {@link walk} 生成器 + 同样的 `sorted()`，因此结果顺序逐项相同。
 * - `os.path.normcase` 在 POSIX 上是恒等函数、在 Windows 上折叠大小写并转反斜杠，
 *   已按平台复刻（见 {@link normcase}）：这正是"`CHAR-A.MD` 在 Windows 上必须被扫到"的来源。
 * - `typing.Mapping` 判定用 {@link isMapping}（非 null 对象且非数组），
 *   `typing.Callable` 参数（`read_text` / `parse_frontmatter` / `activate` / `apply_timed`）
 *   照旧由调用方注入，模块内不自建第二条读取路径。
 *
 * @module runtime/compiler-sources
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve as pathResolve, sep } from 'node:path'

import { errorMessage } from '../lib/dsh.js'
import { ID_LINE_PATTERN, idLineMatches } from './compiler-knowledge.js'

/** 源实现的 `__all__`。 */
export const __all__ = [
  'iterBibleFiles',
  'resetEntryCache',
  'setReadDepthProbe',
  'storyBibleEntries',
  'storyBibleLookup',
  'storyBibleTruthLookup',
  'historyScanText',
  'chapterSummaries',
  'threadItems',
  'lastActivation',
  'placementFields',
]

// --------------------------------------------------------------------------
// 常量
// --------------------------------------------------------------------------

/**
 * `ID_LINE_RE` 由 `compiler_knowledge` 提供，本模块转发以保持单一来源
 * （源实现 `compiler_sources.py:50` 是同一行转发）。
 */
export const ID_LINE_RE = new RegExp(ID_LINE_PATTERN)

export const HEADING_RE = /^#{1,6}\s+(.+)$/u
/** `memory/state/current.md` 的 `键：值` 行：全角与半角冒号都接受（由 `compiler.py` 使用）。 */
export const STATE_LINE_SPLIT_RE = /[:：]/u

export const SKIPPED_ROOT_PARTS = ['_meta', '_sources']
export const CHAPTER_DIRNAME = '章节'
/** 与 rglob 的平台语义对齐：Windows 上 normcase 折叠大小写，POSIX 上保持不变。 */
const MD_SUFFIX = normcase('.md')

/**
 * F · 注入位点：placement 映射到 prompt_sections 既有 L0–L3 tier 体系，不自建新层级。
 * @type {{[key: string]: string}}
 */
export const PLACEMENT_TIERS = { volume_head: 'L2', task_adjacent: 'L0' }

/** 预置 slot 名（named_slot 落点）。 */
export const DEFAULT_SLOTS = ['voice_style', 'taboo_list', 'pov_rules', 'current_conflict']

/** details 块文件名形如 `1-30_details.md` / `121-150_details.md`。 */
export const DETAILS_NAME_RE = /^(?<start>\d{1,4})-(?<end>\d{1,4})_details\.md$/u

/**
 * timeline 散文事件行：`- [C001—C010] 标题：正文` 或 `- [C026] 标题：正文`
 * （与 retrieval 同构）。源实现里的 `(?:C|第)?` 是**占有量词**，JS 无对应语法，
 * 但它后面紧跟 `\s*` 与数字，回溯等价，故直接写成可选组。
 */
export const TIMELINE_LINE_RE = /^-\s*\[(?:C|第)?\s*(?<start>\d{1,4})(?:\s*[—\-至到]\s*(?:C|第)?\s*(?<end>\d{1,4}))?\s*\]/u

/** 副卡采用状态里"可以正式使用"的取值。 */
const ADOPTION_ACCEPTED = ['compatible', 'adopted']

// --------------------------------------------------------------------------
// 跨批次协作者（惰性解析 + 注入点）
// --------------------------------------------------------------------------

const require = createRequire(import.meta.url)

/**
 * 跨批次协作者加载结果（按 specifier 记忆化）。
 * @type {Map<string, unknown>}
 */
const moduleCache = new Map()

/**
 * 跨批次协作者注入点，键为导出名。
 *
 * `normalizeVolumeToken` 属**其它批次**的目标文件（`runtime/story-bible-contract.js`）；
 * 生产运行时保持 `null`（由惰性加载解析），测试可临时替换为替身，替换后请复原。
 * @type {{normalizeVolumeToken: Function|null}}
 */
export const dependencies = {
  normalizeVolumeToken: null,
}

/**
 * 解析一个跨批次协作者：先看注入点，再惰性加载同目录模块。
 *
 * 缺失时**大声失败**：源实现在这里只会得到 `ImportError`（不可能出现），
 * 静默返回 `null` 会让"按卷管理却没有 volume"的对象被错误放行。
 * @param {'normalizeVolumeToken'} key - 导出名。
 * @param {string} specifier - 相对 specifier（带 `.js` 后缀）。
 * @returns {Function} 协作者函数。
 * @throws {Error} 模块缺失或缺少该导出（`code` 为 `DEPENDENCY_MISSING`）。
 */
function collaborator(key, specifier) {
  const injected = dependencies[key]
  if (injected) return injected
  let loaded = moduleCache.get(specifier)
  if (loaded === undefined) {
    try {
      loaded = require(specifier)
    } catch (error) {
      const failure = new Error(`DEPENDENCY_MISSING: 依赖模块无法加载：${specifier}：${errorMessage(error)}`)
      failure.code = 'DEPENDENCY_MISSING'
      failure.cause = error
      throw failure
    }
    moduleCache.set(specifier, loaded)
  }
  const value = loaded?.[key]
  if (!value) {
    const failure = new Error(`DEPENDENCY_MISSING: 依赖缺少导出：${specifier} 的 ${key}`)
    failure.code = 'DEPENDENCY_MISSING'
    throw failure
  }
  return value
}

/**
 * 清空跨批次协作者的加载缓存（**移植新增**，只为测试可重复）。
 *
 * 生产运行时不需要调用：协作者一旦解析成功就不该换。测试在临时改动
 * {@link dependencies} 之后调用它，避免命中上一次的加载结果。
 * @returns {void}
 */
export function resetDependencyCache() {
  moduleCache.clear()
}

/**
 * 取 `story-bible-contract` 的 `normalizeVolumeToken`（等效源实现的
 * `from .story_bible_contract import normalize_volume_token`）。
 * @returns {Function} 卷号规范化函数。
 */
function normalizeVolumeToken() {
  return collaborator('normalizeVolumeToken', './story-bible-contract.js')
}

// --------------------------------------------------------------------------
// 小型等价层：normcase / Path / 排序
// --------------------------------------------------------------------------

/**
 * `os.path.normcase` 的等价物。
 *
 * Windows 上折叠为小写并把 `/` 换成 `\`；POSIX 上是恒等函数。
 * @param {string} value - 路径或后缀文本。
 * @returns {string} 规范化文本。
 */
export function normcase(value) {
  const text = String(value)
  if (process.platform !== 'win32') return text
  return text.toLowerCase().replace(/\//gu, '\\')
}

/** `path.relative_to` 失败时抛出的错误（Python 侧是 `ValueError`，文案照抄）。 */
export class RelativePathError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄 Python `ValueError` 的文案结构）。
   */
  constructor(message) {
    super(message)
    this.name = 'RelativePathError'
  }
}

/**
 * `pathlib.Path` 的移植复刻（只覆盖源实现真实用到的成员）。
 *
 * 它是 `String` 的子类：`fs.readFileSync(p)`、`path.join(p, x)`、`JSON.stringify(p)` 都直接可用，
 * 同时保留 `.name` / `.stem` / `.parent` / `.parts` / `.as_posix()` / `.relative_to()` / `.glob()`。
 */
export class PyPath extends String {
  /**
   * @param {string|PyPath} value - 路径文本（相对路径保持相对，与 `Path()` 一致）。
   */
  constructor(value) {
    super(String(value))
  }

  /** @returns {string} 末段名字（`Path.name`）。 */
  get name() {
    const trimmed = this.replace(/[\\/]+$/u, '')
    const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    return index < 0 ? trimmed : trimmed.slice(index + 1)
  }

  /** @returns {string} 去扩展名的名字（`Path.stem`）。 */
  get stem() {
    const name = this.name
    const index = name.lastIndexOf('.')
    return index <= 0 ? name : name.slice(0, index)
  }

  /** @returns {PyPath} 父目录（`Path.parent`）。 */
  get parent() {
    const trimmed = this.replace(/[\\/]+$/u, '')
    const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
    if (index < 0) return new PyPath('.')
    if (index === 0) return new PyPath(trimmed.slice(0, 1))
    return new PyPath(trimmed.slice(0, index))
  }

  /** @returns {string[]} 路径组件（`Path.parts`，含根与锚点，与源实现仅用于层级判定）。 */
  get parts() {
    const normalized = this.replace(/\\/gu, '/')
    const out = []
    let rest = normalized
    const anchor = rest.match(/^([A-Za-z]:)?\/?/u)
    if (anchor && anchor[0]) {
      out.push(anchor[0])
      rest = rest.slice(anchor[0].length)
    }
    for (const piece of rest.split('/')) if (piece) out.push(piece)
    return out
  }

  /**
   * 追加路径组件（`Path.__truediv__`）。
   * @param {string|PyPath} other - 追加的组件。
   * @returns {PyPath} 新路径。
   */
  join(other) {
    return new PyPath(join(this, String(other)))
  }

  /**
   * 相对化（`Path.relative_to`）。
   * @param {string|PyPath} base - 基准目录。
   * @returns {PyPath} 相对路径。
   * @throws {RelativePathError} 自身不在 `base` 之下时（源实现抛 `ValueError`）。
   */
  relativeTo(base) {
    const text = this.toString()
    const baseText = String(base)
    if (baseText === '' || baseText === '.') {
      if (!isAbsolute(text)) return new PyPath(text)
    }
    const absoluteSelf = isAbsolute(text) ? text : pathResolve(text)
    const absoluteBase = isAbsolute(baseText) ? baseText : pathResolve(baseText)
    const diff = relative(absoluteBase, absoluteSelf)
    if (diff === '' || diff === '.') return new PyPath('.')
    if (diff === '..' || diff.startsWith(`..${sep}`) || isAbsolute(diff)) {
      throw new RelativePathError(`${text} 不在 ${baseText} 之下`)
    }
    return new PyPath(diff)
  }

  /**
   * POSIX 形式（`Path.as_posix()`）。
   * @returns {string} 用 `/` 分隔的路径文本。
   */
  asPosix() {
    return this.replace(/\\/gu, '/')
  }

  /**
   * 是否目录（`Path.is_dir()`）。
   * @returns {boolean} 真为目录。
   */
  isDir() {
    try {
      return statSync(this.toString()).isDirectory()
    } catch {
      return false
    }
  }

  /**
   * 是否普通文件（`Path.is_file()`）。
   * @returns {boolean} 真为文件。
   */
  isFile() {
    try {
      return statSync(this.toString()).isFile()
    } catch {
      return false
    }
  }

  /**
   * 单层 glob（`Path.glob(pattern)`，仅支持源实现用到的 `*_suffix` 形式）。
   * @param {string} pattern - 形如 `*_details.md` 的模式。
   * @returns {PyPath[]} 当前目录下的匹配项（**不排序**，与 `glob` 的枚举顺序无关语义一致）。
   */
  glob(pattern) {
    const star = pattern.indexOf('*')
    if (star < 0) return []
    const prefix = pattern.slice(0, star)
    const suffix = pattern.slice(star + 1)
    let names = []
    try {
      names = readdirSync(this.toString())
    } catch {
      return []
    }
    return names
      .filter((name) => name.startsWith(prefix) && name.endsWith(suffix))
      .map((name) => new PyPath(join(this.toString(), name)))
  }

  /** @returns {string} 显示文本（`str(Path)`）。 */
  toString() {
    return String.prototype.toString.call(this)
  }
}

/**
 * 把任意路径喂给 `PyPath`。
 * @param {string|PyPath} value - 路径文本。
 * @returns {PyPath} Path 对象。
 */
export function asPath(value) {
  return value instanceof PyPath ? value : new PyPath(String(value))
}

/**
 * `Path` 的排序比较器（`PurePath._str_normcase.split(sep)` 逐组件比较）。
 * @param {string|PyPath} left - 左路径。
 * @param {string|PyPath} right - 右路径。
 * @returns {number} 负数/0/正数。
 */
export function pyPathCompare(left, right) {
  const a = normcase(asPath(left).asPosix()).split('/')
  const b = normcase(asPath(right).asPosix()).split('/')
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    if (a[index] < b[index]) return -1
    if (a[index] > b[index]) return 1
  }
  return a.length - b.length
}

/**
 * Python 元组比较的等价物（逐位比较；数字与字符串各自按 `<` 的语义）。
 *
 * 源实现用它给 `historyScanText` 的 `(start, end, text)` 三元组排序。
 * @param {Array<number|string|Array>} left - 左元组。
 * @param {Array<number|string|Array>} right - 右元组。
 * @returns {number} 负数/0/正数。
 */
export function comparePyTuples(left, right) {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (Array.isArray(a) && Array.isArray(b)) {
      const inner = comparePyTuples(a, b)
      if (inner !== 0) return inner
      continue
    }
    if (a < b) return -1
    if (a > b) return 1
  }
  return left.length - right.length
}

/**
 * 按键做 Python 风格排序（`sorted()` 返回新数组，不改原数组）。
 * @template T
 * @param {T[]} items - 待排序数组。
 * @param {(item: T) => Array<number|string>} keyOf - 取键函数。
 * @returns {T[]} 新数组。
 */
export function sortedBy(items, keyOf) {
  return items.slice().sort((left, right) => comparePyTuples(keyOf(left), keyOf(right)))
}

/**
 * `typing.Mapping` 判定：非 null 对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是否可当作映射。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * `os.walk` 的等价生成器（topdown=True，`dirnames` 原地可见以便剪枝）。
 *
 * 目录名与文件名按 `normcase` 排序后枚举，与 `os.walk` 的排序行为一致；
 * 遍历顺序本身不影响任何结果（调用方最后统一 `sorted()`）。
 * @param {string|PyPath} top - 起始目录。
 * @yields {{dirpath: PyPath, dirnames: string[], filenames: string[]}} 一层目录。
 */
export function* walk(top) {
  const root = asPath(top)
  let entries
  try {
    entries = readdirSync(root.toString(), { withFileTypes: true })
  } catch {
    return
  }
  const dirnames = []
  const filenames = []
  for (const entry of entries) {
    if (entry.isDirectory()) dirnames.push(entry.name)
    else filenames.push(entry.name)
  }
  dirnames.sort((a, b) => (normcase(a) < normcase(b) ? -1 : normcase(a) > normcase(b) ? 1 : 0))
  filenames.sort((a, b) => (normcase(a) < normcase(b) ? -1 : normcase(a) > normcase(b) ? 1 : 0))
  yield { dirpath: root, dirnames, filenames }
  for (const name of dirnames.slice()) {
    yield* walk(join(root.toString(), name))
  }
}

// --------------------------------------------------------------------------
// 激活登记表（threading.local 的移植等价）
// --------------------------------------------------------------------------

/**
 * 按异步上下文隔离的存储（注入点，默认 `null` = 退化为模块级存储）。
 *
 * 源实现把登记表挂在 `threading.local` 上，理由是模块级 dict 是"跨调用"的：
 * 两个线程各自 `compile_context(不同 root)` 时会互相 `clear`。JS 的对应机制是
 * `node:async_hooks` 的 `AsyncLocalStorage`；默认不用它，是为了让**单调用语义**与
 * Python 完全一致，需要并发隔离的调用方（`compiler.js`）再用下面两个 setter 注入。
 *
 * @type {AsyncLocalStorage<object>|null}
 */
let activationStorage = null

/**
 * 按异步上下文隔离的条目缓存（注入点，默认 `null` = 退化为模块级存储）。
 * @type {AsyncLocalStorage<object>|null}
 */
let entryCacheStorage = null

/** 无注入时使用的模块级存储（等价于 Python 模块级 dict 的可见性）。 @type {Map<string, object>} */
const moduleLevel = new Map()

/**
 * 取当前上下文的具名存储（首次访问时创建），等价于 `getattr(tls, name, None)` 的惰性建表。
 * @param {'table'|'entry'} name - 存储名。
 * @returns {object} 存储对象（普通对象，键为字符串）。
 */
function tlsStore(name) {
  const storage = name === 'table' ? activationStorage : entryCacheStorage
  if (storage !== null) {
    let store = storage.getStore()
    if (store === undefined) {
      store = {}
      storage.enterWith(store)
    }
    if (store[name] === undefined) store[name] = {}
    return store[name]
  }
  if (!moduleLevel.has(name)) moduleLevel.set(name, {})
  return moduleLevel.get(name)
}

/**
 * 注入激活登记表的按上下文隔离存储（**移植新增**，默认 `null` 保持源行为）。
 * @param {AsyncLocalStorage<object>|null} storage - 上下文存储实例，或 `null` 复原默认。
 * @returns {void}
 */
export function setActivationTls(storage) {
  activationStorage = storage
}

/**
 * 注入条目缓存的按上下文隔离存储（**移植新增**，默认 `null` 保持源行为）。
 * @param {AsyncLocalStorage<object>|null} storage - 上下文存储实例，或 `null` 复原默认。
 * @returns {void}
 */
export function setScopedEntryCache(storage) {
  entryCacheStorage = storage
}

/**
 * 取本线程的激活登记表（首次访问时创建）。
 *
 * **兼容别名**：源实现里这张表叫 `_LAST_ACTIVATION_STATE`（`threading.local()`），
 * 且**刻意保留了这个旧私有名**——`compiler.py:65/99` 明确
 * `from compiler_sources import _LAST_ACTIVATION_STATE  # noqa: F401  旧私有名保留`，
 * 而它**不在 `__all__` 里**。按 `PORTING.md §3` 的私有名约定，本移植把它导出为
 * {@link _LAST_ACTIVATION_STATE} 这一**同名兼容别名**（复刻 `compiler.py` 的那行 import），
 * 但**不放进 {@link __all__}**。
 *
 * 用途：`_story_bible_lookup` 选中的条目 -> 其 activation 原文，仅作为同一次调用的
 * 内部通道（先 clear 再登记），供抽取 M8.5 pending 激活集而不重复扫盘。
 *
 * @returns {{[key: string]: any}} 登记表（可原地 clear / 赋值）。
 */
export function lastActivation() {
  return tlsStore('table')
}

/**
 * 源实现私有名 `_LAST_ACTIVATION_STATE` 的兼容别名。
 *
 * 在源实现里它是 `threading.local()` 实例，调用方只做 `getattr(..., "table", None)` /
 * `.table = {}`。本移植把它表示为一个带 `table` 访问器的**同名对象**，
 * 语义与 `lastActivation()` 相同（同一张表，不是副本）。
 * @type {{table: {[key: string]: any}}}
 */
export const _LAST_ACTIVATION_STATE = {
  get table() {
    return tlsStore('table')
  },
  set table(value) {
    const store = tlsStore('table')
    for (const key of Object.keys(store)) delete store[key]
    for (const [key, item] of Object.entries(value ?? {})) store[key] = item
  },
}

// --------------------------------------------------------------------------
// Story Bible 扫描
// --------------------------------------------------------------------------

/**
 * 列出需要读取的 story-bible 文件，顺序与 `sorted(bible.rglob("*.md"))` 完全一致。
 *
 * 关于卷内章节卡目录（`<卷>` 目录下的 `章节`）的目录剪枝（`scan_chapter_cards=false`，默认开启）：
 * 章节卡按契约**不带 `activation`**，而 `activation.py` 的注入门在无 activation 时
 * 三条全不命中、一律出局——也就是说这些文件读进来解析完，结论永远是"选不中"。
 * 实测它们占库内文件数的九成以上，是"每写一章都要全库扫描"的主要来源。
 *
 * 这条跳过的**前提是一条可校验的约定**：章节卡不得声明 `activation`
 * （由设定侧的结构校验 `CHAPTER_CARD_ACTIVATION_FORBIDDEN` 钉住）。
 * 真需要按章激活时，把 activation 写到该章所属的卷纲或单元卡上（那里允许），
 * 或传 `scan_chapter_cards=true` 关掉本剪枝。
 *
 * 为什么不用 `rglob`：它会把章节卡目录里的每一个文件都枚举出来再让我们丢掉。
 * 实测 2 万文件的库里，光这一步就占约 0.8 s。这里改用 {@link walk} 并在遍历时**剪枝**，
 * 压根不进入不需要的目录；最后仍 `sorted()`（对 `Path` 对象排序，与原来同一套比较规则）
 * 恢复原有顺序，因此结果顺序逐项相同。
 *
 * @param {string|PyPath} bible - story-bible 目录。
 * @param {{scanChapterCards: boolean}} options - `scan_chapter_cards`：是否连章节卡一起扫。
 * @returns {PyPath[]} 需要读取的文件清单（按 Path 排序，未去重）。
 */
export function iterBibleFiles(bible, options) {
  const scanChapterCards = options.scanChapterCards
  const root = asPath(bible)
  const collected = []
  for (const level of walk(root)) {
    const current = level.dirpath
    const parts = current.relativeTo(root).parts
    if (parts.length > 0 && SKIPPED_ROOT_PARTS.includes(parts[0])) {
      level.dirnames.length = 0
      continue
    }
    if (!scanChapterCards && parts.length === 2 && parts[0] === 'volumes') {
      // 卷内直接剪掉章节卡目录：那里可能有上万文件，且按契约不可能被选中。
      const kept = level.dirnames.filter((name) => name !== CHAPTER_DIRNAME)
      level.dirnames.length = 0
      level.dirnames.push(...kept)
    }
    for (const name of level.filenames) {
      // 必须与原 `rglob("*.md")` 的**平台语义**一致：glob 内部走 `os.path.normcase`，
      // 因此在 Windows 上大小写不敏感（`CHAR-A.MD` 会被匹配），在 POSIX 上敏感。
      // 直接写 `name.endsWith(".md")` 会在 Windows 上**静默漏掉大写扩展名的对象**。
      if (normcase(name).endsWith(MD_SUFFIX)) collected.push(join(current.toString(), name))
    }
  }
  return sortedBy(collected, (item) => [asPath(item).asPosix()]).map((item) => asPath(item))
}

/**
 * 退化为文件内首个标题（与 `compiler.py` 的 `_heading_of` 同义）。
 * @param {string} content - 文件全文。
 * @returns {string} 首个标题文本，无标题时为空串。
 */
export function headingOf(content) {
  for (const line of content.split(/\r\n|\r|\n/u)) {
    const match = HEADING_RE.exec(line.trim())
    if (match) return match[1].trim()
  }
  return ''
}

/**
 * 一次扫描 + 解析的 Story Bible 文档：`[绝对路径, metadata, 原文]` 三元组列表。
 *
 * 这是两遍扫描（激活条目一遍、truth 记录一遍）真正**共享**的那一步：文本读取由
 * `read_scope` 去重，而 frontmatter 解析原本仍要重复整遍（实测 2000 对象库
 * 4002 次解析对 2004 个文件）。缓存生命周期跟随读取作用域（进出即清空），
 * **作用域外不缓存**，因此"先读、改文件、再读"永远看得到新内容。
 *
 * 只缓存 `(路径, metadata, 原文)` 三元组，不缓存各调用点自己的过滤结论——
 * 条目层要 confirmed+有 id，truth 层要 type=truth 且命中 wanted_ids，过滤仍各自执行。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {{scanChapterCards: boolean, readText: Function, parseFrontmatter: Function}} options - 注入的读取原语。
 * @returns {Array<[PyPath, object, string]>} 文档三元组（保序）。
 */
function parsedBibleDocuments(root, options) {
  const bible = asPath(join(String(root), 'story-bible'))
  if (!bible.isDir()) return []
  const cacheKey = `${bible.toString()}|${options.scanChapterCards ? 1 : 0}`
  const cache = entryCache()
  const cached = cache[cacheKey]
  if (cached !== undefined) return cached
  const documents = []
  for (const path of iterBibleFiles(bible, { scanChapterCards: options.scanChapterCards })) {
    const content = options.readText(path)
    documents.push([path, options.parseFrontmatter(content), content])
  }
  if (readDepthProbe() > 0) cache[cacheKey] = documents
  return documents
}

/**
 * 作用域**硬资格**：这个对象是否适用于目标卷。
 *
 * 方案 9.3 要求按"稳定实体 ID + 目标卷 + 当前正文分支"选择角色状态，并明确
 * **正式写作不得回退到根目录旧卡或上一卷卡**。这里是那道门：
 *
 * - 未声明 `scope`（旧卡）→ 视为全局，适用于任何卷（旧库不能被判死）；
 * - `scope: global` → 适用于任何卷；
 * - `scope: volume` → 必须声明 `volume` 且与目标卷一致。
 *
 * `volume` 为 `null`（旧请求没给卷）时**一律放行**：没有目标卷就无从判断资格，
 * 此时假装过滤反而会静默丢掉本该注入的设定。
 *
 * @param {object} metadata - 对象 frontmatter。
 * @param {string|null} volume - 目标卷 token。
 * @returns {{eligible: boolean, code: string|null, message: string}} 资格结论（字段名照抄源实现）。
 */
export function entryVolumeEligible(metadata, volume) {
  if (volume === null || volume === undefined) {
    return entryAdoptionEligible(metadata, volume ?? null)
  }
  const scope = metadata?.scope
  const trimmed = typeof scope === 'string' ? scope.trim() : null
  if (trimmed === null || (trimmed !== 'global' && trimmed !== 'volume')) {
    return entryAdoptionEligible(metadata, volume)
  }
  if (trimmed === 'global') return entryAdoptionEligible(metadata, volume)
  const declared = normalizeVolumeToken()(metadata?.volume)
  if (declared === null || declared === undefined) {
    return {
      eligible: false,
      code: 'SCOPE_INVALID',
      message: '对象声明为按卷管理却没有 volume；缺卷声明不能按目标卷放行',
    }
  }
  if (declared !== volume) {
    return {
      eligible: false,
      code: 'VOLUME_METADATA_MISMATCH',
      message: `对象属于 ${declared}，不能用于 ${volume}`,
    }
  }
  return entryAdoptionEligible(metadata, volume)
}

/**
 * 副卡采用资格：**未采用的副卡不得进入正式事实上下文**（方案 9.3 第 8 条 / T35）。
 *
 * 只在卡**显式声明** `adoption` 时判定：旧副卡没有这个字段，它们的存在早于采用状态机，
 * 按 candidate 一律挡掉会把旧项目整库判死。新协议下导入/拆分产物一律带
 * `adoption: {status: candidate}`，所以"声明了才是候选"这条判据既安全又有效。
 *
 * @param {object} metadata - 对象 frontmatter。
 * @param {string|null} volume - 目标卷 token。
 * @returns {{eligible: boolean, code: string|null, message: string}} 资格结论。
 */
export function entryAdoptionEligible(metadata, volume) {
  const adoption = metadata?.adoption
  if (!isMapping(adoption)) return { eligible: true, code: null, message: '' }
  const status = String(adoption.status ?? '').trim()
  if (!status) return { eligible: true, code: null, message: '' }
  if (!ADOPTION_ACCEPTED.includes(status)) {
    return {
      eligible: false,
      code: 'SECONDARY_NOT_ADOPTED',
      message: `副卡采用状态是 ${status}：兼容校验不等于作者采用，`
        + '未采用的副卡不得作为正式设定进入写作上下文',
    }
  }
  const declared = adoption.volume
  if (volume !== null && volume !== undefined && typeof declared === 'string' && declared.trim()) {
    const normalized = normalizeVolumeToken()(declared)
    if (normalized !== null && normalized !== undefined && normalized !== volume) {
      return {
        eligible: false,
        code: 'VOLUME_METADATA_MISMATCH',
        message: `副卡的采用记录属于 ${declared}，不能用于 ${volume}`,
      }
    }
  }
  return { eligible: true, code: null, message: '' }
}

/**
 * 解析带 activation 元数据的 Story Bible 对象。
 *
 * `scan_chapter_cards=false`（默认）按目录跳过卷内章节卡目录（`volumes/<卷>/章节`）：规则与理由见
 * {@link iterBibleFiles}。**结果等价**——那批条目没有 activation，注入门一律不放行，
 * 因此选中集合与投放结果逐字节不变（有等价性测试钉住）。
 *
 * 扫描与解析结果在**一次读取作用域内**复用（见 {@link parsedBibleDocuments}）。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {{scanChapterCards?: boolean, readText: Function, parseFrontmatter: Function, volume?: string|null}} options - 注入的读取原语与目标卷。
 * @returns {Array<{id: string, type: string, text: string, evidence: string, activation: any, depends_on: any}>}
 *   条目列表（**字段名照抄源实现**，落盘/packet 形状不变）；story-bible 目录不存在时返回空数组。
 */
export function storyBibleEntries(root, options) {
  const scanChapterCards = options.scanChapterCards ?? false
  const volume = options.volume ?? null
  const bible = asPath(join(String(root), 'story-bible'))
  if (!bible.isDir()) return []
  const entries = []
  for (const [path, metadata, content] of parsedBibleDocuments(root, {
    scanChapterCards,
    readText: options.readText,
    parseFrontmatter: options.parseFrontmatter,
  })) {
    if (String(metadata?.status ?? '').toLowerCase() !== 'confirmed') continue
    const itemId = String(metadata?.id ?? '')
    if (!itemId) continue
    // 作用域过滤在**召回之前**：合格性先于关键词、always_on 与预算豁免。
    const eligibility = entryVolumeEligible(metadata, volume)
    if (!eligibility.eligible) continue
    let body = content
    if (content.startsWith('---')) {
      const parts = pySplitMax(content, '---', 2)
      if (parts.length === 3) body = parts[2].trim()
    }
    // 源实现是 `metadata.get("activation")`：缺键得到 `None`（不是"键不存在"）。
    // JS 的 `metadata?.activation` 缺键给 `undefined`，会让下游的 `"activation" in entry`
    // 判定与 JSON 形状和 Python 不一致，因此这里显式归一为 `null`。
    const activation = metadata?.activation ?? null
    entries.push({
      id: itemId,
      type: String(metadata?.type ?? 'object'),
      text: body || headingOf(content) || `${metadata?.type ?? 'object'} ${itemId}`,
      evidence: `story-bible/${path.relativeTo(bible).asPosix()}`,
      activation,
      depends_on: metadata?.depends_on ?? [],
    })
  }
  return entries
}

/**
 * Python `str.split(sep, maxsplit)` 的等价物。
 *
 * 关键点：`maxsplit` 是**切刀数**，最后一段是余下**全部**原文（不再切）。
 * JS 的 `String.prototype.split(sep, limit)` 的第二个参数是"结果条数上限"，
 * 语义不同，会把余文丢掉，因此这里不能直接用。
 * @param {string} text - 原文。
 * @param {string} sep - 分隔符。
 * @param {number} maxsplit - 最多切几刀。
 * @returns {string[]} 分段结果。
 */
export function pySplitMax(text, sep, maxsplit) {
  const parts = []
  let rest = text
  for (let index = 0; index < maxsplit; index += 1) {
    const at = rest.indexOf(sep)
    if (at < 0) break
    parts.push(rest.slice(0, at))
    rest = rest.slice(at + sep.length)
  }
  parts.push(rest)
  return parts
}

// --------------------------------------------------------------------------
// 作用域内的 Story Bible 条目缓存
// --------------------------------------------------------------------------

/**
 * 取本线程的条目缓存（首次访问时创建）。
 *
 * 作用域内的 Story Bible 条目缓存。与文本缓存一样挂在 threading.local 上，
 * 并同样由 `read_scope` 的进出清空——生命周期完全一致，不引入第二套失效策略。
 * @returns {{[key: string]: Array<[PyPath, object, string]>}} 缓存表（可原地 clear）。
 */
export function entryCache() {
  return tlsStore('entry')
}

/**
 * 清空本线程的条目缓存（由 `compiler.read_scope` 在进出作用域时调用）。
 * @returns {void}
 */
export function resetEntryCache() {
  const cache = entryCache()
  for (const key of Object.keys(cache)) delete cache[key]
}

/** 读取作用域深度探针，未注入时为 `null`（视为作用域外，一律不缓存）。 @type {Function|null} */
let readDepthProbeFn = null

/**
 * 注入"当前读取作用域深度"的探针。
 *
 * 读取作用域（`read_scope`）归 `compiler.py` 所有，本模块不自建第二套；
 * 由 compiler 在导入后注入真实实现。未注入时视为"作用域外"，一律不缓存。
 * @param {Function} probe - 返回当前作用域深度的函数。
 * @returns {void}
 */
export function setReadDepthProbe(probe) {
  readDepthProbeFn = probe
}

/**
 * 取当前读取作用域深度。
 * @returns {number} 深度（未注入探针时为 0）。
 */
function readDepthProbe() {
  if (readDepthProbeFn === null || readDepthProbeFn === undefined) return 0
  return Number(readDepthProbeFn())
}

// --------------------------------------------------------------------------
// placement / tier / slot
// --------------------------------------------------------------------------

/**
 * 计算 canon 条目的 placement/tier/slot/预算豁免附加字段。
 *
 * 无对应 activation 字段时输出空 dict，不污染旧输出、保持字节级兼容。
 *
 * @param {object} entry - canon 条目（可选带 `activation`）。
 * @returns {{tier?: string, slot_name?: string, ignore_budget?: true}} 附加字段（可能为空对象）。
 */
export function placementFields(entry) {
  const [tier, slot] = placementOf(entry)
  const fields = {}
  if (tier !== null) fields.tier = tier
  if (slot !== null) fields.slot_name = slot
  const activation = entry?.activation
  if (isMapping(activation) && activation.ignore_budget === true) fields.ignore_budget = true
  return fields
}

/**
 * 返回 `[tier, slot_name]`；无 placement 时 `[null, null]`，保持默认。
 * @param {object} entry - canon 条目。
 * @returns {[string|null, string|null]} tier 与 slot 名。
 */
export function placementOf(entry) {
  const activation = entry?.activation
  const placement = isMapping(activation) ? activation.placement : null
  if (typeof placement !== 'string' || !placement) return [null, null]
  if (placement === 'named_slot') {
    const slot = isMapping(activation) ? activation.slot_name : null
    return [null, typeof slot === 'string' && slot ? slot : null]
  }
  const tier = Object.prototype.hasOwnProperty.call(PLACEMENT_TIERS, placement)
    ? PLACEMENT_TIERS[placement]
    : undefined
  return [tier ?? null, null]
}

// --------------------------------------------------------------------------
// 激活登记（lookup）
// --------------------------------------------------------------------------

/**
 * 选出显式点名与动态激活的**非 truth** Story Bible 对象。
 *
 * M8.5 章级时效：`delay` 压制 / `cooldown` 静默先于 `activate()` 生效；
 * `sticky` 通过预置 `forced_ids` 强制激活（绕过关键词检查）。`state` 只读、不在此推进。
 *
 * 副作用：把本轮实际生效的条目登记进 {@link lastActivation}（先 clear 再登记），
 * 供 `compile_context` 抽取 M8.5 pending 激活集；只读登记，不改变 canon 输出结构。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {Set<string>} wantedIds - 显式点名的 ID 集合。
 * @param {{characters?: Iterable<string>, locations?: Iterable<string>, events?: Iterable<string>, chapter?: number|null, volume?: number|null, volumeId?: string|null, text?: string, activationState?: object|null, readText: Function, parseFrontmatter: Function, activate: Function, applyTimed: Function}} options
 *   注入的读取原语与激活函数；`activate` / `apply_timed` 归 `activation.py` 所有。
 * @returns {Array<{id: string, kind: string, text: string, evidence: string, reason: string, priority: number, activation_depth: number, tier?: string, slot_name?: string, ignore_budget?: true}>}
 *   canon 条目（字段名照抄源实现）。
 */
export function storyBibleLookup(root, wantedIds, options) {
  const characters = options.characters ?? null
  const locations = options.locations ?? null
  const events = options.events ?? null
  const chapter = options.chapter ?? null
  const volume = options.volume ?? null
  const volumeId = options.volumeId ?? null
  const text = options.text ?? ''
  const activationState = options.activationState ?? null
  let entries = storyBibleEntries(root, {
    readText: options.readText,
    parseFrontmatter: options.parseFrontmatter,
    volume: volumeId,
  }).filter((entry) => entry.type !== 'truth')

  const forcedIds = new Set()
  if (isMapping(activationState) && chapter !== null && chapter !== undefined) {
    const filtered = []
    for (const entry of entries) {
      const [next] = options.applyTimed([entry], activationState, Number(chapter))
      if (!next || next.length === 0) continue // delay / cooldown 命中：本条移出候选
      if (next[0]?.forced_sticky) forcedIds.add(String(entry.id))
      filtered.push(entry)
    }
    entries = filtered
  }
  const explicit = new Set(wantedIds)
  for (const id of forcedIds) explicit.add(id)
  const selected = options.activate(entries, {
    characters: characters ?? [],
    locations: locations ?? [],
    events: events ?? [],
    chapter,
    volume,
    text,
    explicit_ids: explicit,
  })
  // 把「实际生效条目的 activation 原文」登记到副作用通道，供 compile_context 抽取
  // M8.5 pending 激活集；只读登记，不改变 canon 输出结构（保持字节级兼容）。
  const registration = lastActivation()
  for (const key of Object.keys(registration)) delete registration[key]
  for (const entry of selected) registration[String(entry.id)] = entry.activation ?? null
  return selected.map((entry) => ({
    id: String(entry.id),
    kind: 'canon',
    text: String(entry.text),
    evidence: String(entry.evidence),
    reason: (entry.activation_reasons ?? []).length > 0
      ? entry.activation_reasons.join('; ')
      : 'explicit_id',
    priority: Number(entry.activation_priority ?? 0),
    activation_depth: Number(entry.activation_depth ?? 0),
    ...placementFields(entry),
  }))
}

/**
 * 按 ID 读取 `story-bible/` 的 truth 对象（`type: truth`），返回 id -> `{id, text, evidence}`。
 *
 * 只读 canon 层：truth 记录的是"作者层客观真相"及其可见范围，
 * 不与任何角色认知混淆。`text` 优先取『一句话真相』列表项，退化为文件标题。
 *
 * 与 {@link storyBibleEntries} 一样按目录跳过章节卡：那里的契约类型是 chapter-card，
 * 不可能是 truth；跳过只影响"扫哪些文件"，命中集合不变。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {Set<string>} wantedIds - 关注的 truth ID 集合。
 * @param {{scanChapterCards?: boolean, readText: Function, parseFrontmatter: Function}} options - 注入的读取原语。
 * @returns {Map<string, {id: string, text: string, evidence: string}>} 命中结果（`story-bible/` 不存在或集合为空时为空 Map）。
 */
export function storyBibleTruthLookup(root, wantedIds, options) {
  const scanChapterCards = options.scanChapterCards ?? false
  const bible = asPath(join(String(root), 'story-bible'))
  if (!bible.isDir() || wantedIds.size === 0) return new Map()
  const found = new Map()
  for (const [path, metadata, content] of parsedBibleDocuments(root, {
    scanChapterCards,
    readText: options.readText,
    parseFrontmatter: options.parseFrontmatter,
  })) {
    const itemId = String(metadata?.id ?? '')
    if (String(metadata?.type ?? '') !== 'truth' || !wantedIds.has(itemId)) continue
    // 取"## 本体"下的『一句话真相：…』行；找不到就用文件内首个标题。
    // 全角与半角冒号都接受，与设定侧 `_check_truth_card_body` 的判定保持一致
    // （两侧对同一种写法给不同结论，就是"设定侧校验通过、创作侧静默退化"的来源）。
    let text = ''
    let inBody = false
    for (const line of content.split(/\r\n|\r|\n/u)) {
      const stripped = line.trim()
      if (stripped.startsWith('## ')) {
        inBody = stripped.includes('本体')
        continue
      }
      if (!inBody || !stripped.includes('一句话真相')) continue
      // `re.split(r"[:：]", stripped, maxsplit=1)`：全角与半角冒号都是分隔符。
      const at = stripped.search(/[:：]/u)
      if (at >= 0) {
        const tail = stripped.slice(at + 1)
        if (tail.trim()) {
          text = tail.trim()
          break
        }
      }
    }
    if (!text) text = headingOf(content)
    found.set(itemId, {
      id: itemId,
      text: text || `truth ${itemId}`,
      evidence: `story-bible/${path.relativeTo(bible).asPosix()}`,
    })
  }
  return found
}

// --------------------------------------------------------------------------
// memory 读取
// --------------------------------------------------------------------------

/**
 * A · 历史窗口扫描：取 `[chapter-span, chapter-1]` 区间的历史**正文**，仅供激活匹配。
 *
 * 取数（严格确定性，全部 `sorted()`）：
 * - `memory/details/*_details.md` 中覆盖区间与窗口相交的块，取正文（非标题）；
 * - `memory/timeline/events.md` 落在窗口内的事件行。
 *
 * 按章号升序拼接。**绝不取** `memory/knowledge/`（POV 保密）与 story-bible
 * 的 truth 对象（真相隔离）。返回文本只并入 `activation_text` 参与匹配，
 * 绝不进入 packet——因此不涨 token，只涨召回。`span<=0` 时直接返回空串，等价于旧行为。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {number} chapter - 当前章号。
 * @param {number} span - 回溯跨度。
 * @param {{readText: Function}} options - 注入的读取原语。
 * @returns {string} 拼接后的历史正文（`\n` 分隔）。
 */
export function historyScanText(root, chapter, span, options) {
  if (span <= 0) return ''
  const lower = Math.max(1, chapter - span)
  const upper = chapter - 1
  if (upper < lower) return ''
  const blocks = []

  const detailsDir = asPath(join(String(root), 'memory', 'details'))
  if (detailsDir.isDir()) {
    for (const path of sortedBy(detailsDir.glob('*_details.md'), (item) => [item.asPosix()])) {
      const match = DETAILS_NAME_RE.exec(path.name)
      if (!match) continue
      const start = Number(match.groups.start)
      const end = Number(match.groups.end)
      if (end < lower || start > upper) continue
      const body = stripFrontmatterAndHeading(options.readText(path)).trim()
      if (body) blocks.push([start, end, body])
    }
  }

  const eventsPath = asPath(join(String(root), 'memory', 'timeline', 'events.md'))
  const eventsContent = options.readText(eventsPath)
  if (eventsContent) {
    for (const line of eventsContent.split(/\r\n|\r|\n/u)) {
      const stripped = line.trim()
      const match = TIMELINE_LINE_RE.exec(stripped)
      if (!match) continue
      const start = Number(match.groups.start)
      const end = match.groups.end ? Number(match.groups.end) : start
      if (end < lower || start > upper) continue
      blocks.push([start, end, stripped.replace(/^-\s*/u, '').trim()])
    }
  }

  return sortedBy(blocks, (item) => [item[0], item[1], item[2]])
    .map((item) => item[2])
    .filter((text) => text)
    .join('\n')
}

/**
 * 去掉 frontmatter 与首个标题行，只留 details 块正文供扫描。
 * @param {string} content - 原文。
 * @returns {string} 正文（`\n` 分隔）。
 */
export function stripFrontmatterAndHeading(content) {
  let body = content
  if (body.startsWith('---')) {
    const parts = pySplitMax(body, '---', 2)
    if (parts.length === 3) body = parts[2]
  }
  const lines = body.split(/\r\n|\r|\n/u)
  while (lines.length > 0 && (!lines[0].trim() || HEADING_RE.exec(lines[0].trim()))) lines.shift()
  return lines.join('\n')
}

/**
 * recent_continuity 来源：details 区块（覆盖到 X 章），按覆盖章号降序取最近 `history` 个。
 *
 * MVP 不解析整章正文；真实逐章 summary 由写作流程写入 details / manifest。
 * 找不到摘要时返回空列表，由调用侧决定是否降级。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {number} history - 需要的条数（`<=0` 时返回 `[]`）。
 * @param {{readText: Function}} options - 注入的读取原语。
 * @returns {Array<{chapter: number, summary: string, ref: string}>} 摘要列表（字段名照抄源实现）。
 */
export function chapterSummaries(root, history, options) {
  if (history <= 0) return []
  const summaries = []
  const detailsDir = asPath(join(String(root), 'memory', 'details'))
  if (detailsDir.isDir()) {
    for (const path of sortedBy(detailsDir.glob('*_details.md'), (item) => [item.asPosix()])) {
      const content = options.readText(path)
      const title = headingOf(content)
      const numbers = path.name.match(/\d+/gu) ?? []
      if (numbers.length === 0 || !title) continue
      // details 文件名形如 1-30_details.md / 121-150_details.md；末尾数字为覆盖上界。
      const coverEnd = Number(numbers[numbers.length - 1])
      summaries.push({
        chapter: coverEnd,
        summary: title,
        ref: path.relativeTo(asPath(String(root))).asPosix(),
      })
    }
  }
  summaries.sort((left, right) => right.chapter - left.chapter)
  return summaries.slice(0, history)
}

/**
 * 从 memory 的 `threads/open.md` 与 `arcs/progress.md` 按 ID 取活跃条目。
 *
 * memory 模板的标准写法是小节标题行（`## F-001 线索名`），正文中也可出现
 * 编译器单行引用（`- F-001：…`）。两种形式都解析；ID 不匹配活动请求时跳过。
 * 注意：只读，不写文件。
 *
 * @param {string|PyPath} root - 项目根。
 * @param {Set<string>} activeIds - 活动 ID 集合（空集时返回 `[]`）。
 * @param {{readText: Function}} options - 注入的读取原语。
 * @returns {Array<{id: string, kind: string, text: string}>} 条目（字段名照抄源实现）。
 */
export function threadItems(root, activeIds, options) {
  if (activeIds.size === 0) return []
  const items = []
  const seen = new Set()
  for (const rel of ['threads/open.md', 'arcs/progress.md']) {
    const path = asPath(join(String(root), 'memory', rel))
    const content = options.readText(path)
    if (!content) continue
    for (const line of content.split(/\r\n|\r|\n/u)) {
      const stripped = line.trim()
      if (!stripped) continue
      let match = null
      if (stripped.startsWith('## ')) match = idLineMatches(stripped.slice(3).trim())
      else if (stripped.startsWith('-') || stripped.startsWith('*')) {
        match = idLineMatches(stripped.replace(/^[-*]+/u, '').trim())
      } else continue
      if (!match) continue
      const itemId = match[1]
      if (!activeIds.has(itemId)) continue
      const text = (match[2] ?? '').trim() || itemId
      const key = `${rel}\u0000${itemId}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ id: itemId, kind: 'thread', text })
    }
  }
  return items
}
