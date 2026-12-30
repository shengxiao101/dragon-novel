/**
 * 进程内文件文本缓存：同一"操作"内重复读同一文件只读一次。
 *
 * 为什么需要：一次统一审计会跑结构层、叙事层、卷层与副卡检查，各层都遍历同一批
 * `*.md`——实测一个 1684 文件的库会被读 3 遍，打开与解码占了可观比例。
 *
 * **为什么必须限定作用域**：单凭 `(路径, mtime_ns, 大小)` 做键是**不安全**的——
 * 本项目测试里有一条同尺寸改写（`AAAA` → `BBBB`）当场命中了旧缓存：同一时间刻度内的
 * 两次写入拿到相同的 `mtime_ns`，大小也一样。因此：
 *
 * 1. **作用域外一律直接读盘**，不缓存，语义与 `read_text` 完全相同；
 * 2. 只有 {@link readScope} / {@link scoped} 内部才去重，且**退出即清空**；
 * 3. {@link scoped} 只能套在**只读**操作上——作用域内写文件再读会拿到旧内容。
 *    当前使用方是 `validate` / `audit` / `audit_volume` / `list_cards` /
 *    `build_report`，全部只读。
 *
 * 嵌套作用域用计数处理：内层退出不清空，最外层退出才清。跨操作（先扫一遍、写文件、
 * 再扫一遍）必然重新读盘。
 *
 * 与 Python 的差异（唯一一处，必须知道）：缓存键的"时间"分量用 Node 的
 * `fs.Stats.mtimeMs`（毫秒，双精度）而不是 CPython 的 `st_mtime_ns`（Windows 上为
 * 100 纳秒刻度）。两者都要求"改写后时间键变化"，因此同尺寸改写的回归仍然成立；
 * 但**同一毫秒内**完成的同尺寸改写理论上仍可能命中旧键——Python 侧同样存在这个
 * 时间刻度窗口，缓解方式一致：作用域外不缓存，跨操作必重新读盘。
 *
 * @module story-bible/textcache
 */

import { readFileSync, statSync } from 'node:fs'
import { TextDecoder } from 'node:util'

/** 缓存条目上限，与 Python 的 `lru_cache(maxsize=4096)` 对齐。 */
const MAX_ENTRIES = 4096

/** 严格 UTF-8 解码器：非法字节序列抛错（等价 Python 的 `UnicodeDecodeError`）。 */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * 读文件字节并严格解码成 UTF-8 文本（剥 BOM）。
 *
 * 不能用 `readFileSync(path, 'utf8')`：Node 会把非法字节序列**静默**替换成 U+FFFD，
 * 而源实现的 `read_text(encoding="utf-8-sig")` 会抛 `UnicodeError`——静默替换会把
 * "文件损坏"变成"正文里有几个怪字符"，调用方再也发现不了。这里用
 * `TextDecoder(fatal)` 复刻抛出语义；BOM 由解码器默认剥掉（`ignoreBOM: false`）。
 * @param {string} pathText - 文件路径。
 * @returns {string} 文件文本。
 * @throws {TypeError} 字节不是有效 UTF-8 时。
 */
function readUtf8(pathText) {
  return UTF8.decode(readFileSync(pathText))
}

/** 当前读取作用域嵌套深度（Python 的 `threading.local().depth`）。 */
let depth = 0

/** `(路径, 时间键, 大小)` → 文本；Map 的插入顺序即 LRU 顺序。 */
const readCache = new Map()

/** 命中计数，仅用于 {@link cacheInfo} 的报告。 */
let hits = 0
/** 未命中计数，仅用于 {@link cacheInfo} 的报告。 */
let misses = 0

/**
 * 清空缓存并重置命中统计（不清零嵌套深度）。
 * @returns {void}
 */
export function clearCache() {
  readCache.clear()
  hits = 0
  misses = 0
}

/**
 * 缓存的命中统计，形状与 Python 的 `str(_read.cache_info())` 一致：
 * `CacheInfo(hits=N, misses=N, maxsize=4096, currsize=N)`。
 * @returns {string} 人类可读的统计文本。
 */
export function cacheInfo() {
  return `CacheInfo(hits=${hits}, misses=${misses}, maxsize=${MAX_ENTRIES}, currsize=${readCache.size})`
}

/**
 * 带容量上限的缓存读（对应 Python 中被 `lru_cache` 包装的 `_read`）。
 *
 * 命中判定用 `(pathText, mtime, size)` 三元组；超过 {@link MAX_ENTRIES} 时按插入
 * 顺序淘汰最旧条目（Python 的 `lru_cache` 淘汰的是最久未用项；此处不记录"重读"，
 * 因此淘汰的是最早写入项——两者在"读多写少"的扫描场景下等价）。
 * @param {string} pathText - 文件路径（绝对或相对，直接交给 `fs.readFileSync`）。
 * @returns {string} 文件文本（UTF-8，剥 BOM）。
 * @throws {Error} 文件不存在或不可读时抛 `ENOENT` 等 Node 错误，与 Python 抛
 *   `OSError` 对应；解码失败抛 `ERR_ENCODING_INVALID_ENCODED_DATA`（等价 `UnicodeError`）。
 */
function readCached(pathText, mtime, size) {
  const key = `${pathText}\u0000${mtime}\u0000${size}`
  const cached = readCache.get(key)
  if (cached !== undefined) {
    hits += 1
    readCache.delete(key)
    readCache.set(key, cached)
    return cached
  }
  misses += 1
  const text = readUtf8(pathText)
  const stripped = text
  if (readCache.size >= MAX_ENTRIES) {
    const oldest = readCache.keys().next()
    if (!oldest.done) readCache.delete(oldest.value)
  }
  readCache.set(key, stripped)
  return stripped
}

/**
 * 打开一次读取作用域：期内重复读同一文件只读一次，退出时清空缓存。
 *
 * 可嵌套；只有最外层退出时才真正清空，因此 `build_report` 里套着的
 * `validate` / `audit` 不会把外层的缓存提前清掉。
 *
 * 用法（JavaScript 没有 `with`，退出函数必须显式调用，建议放在 `finally` 里）：
 *
 * ```js
 * const exit = readScope()
 * try {
 *   // 期内重复读同一文件只读一次
 * } finally {
 *   exit()
 * }
 * ```
 *
 * @returns {() => void} 退出函数；重复调用是安全的（第二次起不再减深度）。
 */
export function readScope() {
  if (depth === 0) clearCache()
  depth += 1
  let exited = false
  return function exitScope() {
    if (exited) return
    exited = true
    depth -= 1
    if (depth <= 0) {
      depth = 0
      clearCache()
    }
  }
}

/**
 * 把入口函数整次调用包进一个读取作用域。
 *
 * 用包装函数而不是改函数体：不动逻辑，入口的签名由调用方保持不变。返回的函数
 * 同步或异步（返回 Promise）都支持，作用域在函数返回/拒绝后关闭，与 Python 的
 * `@scoped` 语义一致。
 * @template {(...args: any[]) => any} F
 * @param {F} func - 只读入口函数；**不得**在作用域内写文件再读。
 * @returns {F} 包好作用域的同一函数（同名即可，调用方无感）。
 */
export function scoped(func) {
  const wrapper = function scopedWrapper(...args) {
    const exit = readScope()
    let result
    try {
      result = func.apply(this, args)
    } catch (error) {
      exit()
      throw error
    }
    if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
      return result.then(
        (value) => {
          exit()
          return value
        },
        (error) => {
          exit()
          throw error
        },
      )
    }
    exit()
    return result
  }
  Object.defineProperty(wrapper, 'name', { value: func.name || 'scopedWrapper', configurable: true })
  return /** @type {F} */ (wrapper)
}

/**
 * 读文件文本（UTF-8，带 BOM 时剥掉）。
 *
 * - **不在**读取作用域内：直接读盘，语义与 `Path.read_text(encoding="utf-8-sig")`
 *   完全一致——永远不会返回缓存里的旧内容；
 * - **在**读取作用域内：同一版本只读一次（作用域用于一次只读操作内的多遍遍历）。
 *
 * `OSError` / `UnicodeError` 照常抛出，由调用方按原有方式处理。
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本。
 */
export function readSourceText(path) {
  if (depth === 0) return readUtf8(path)
  const stat = statSync(path)
  return readCached(path, stat.mtimeMs, stat.size)
}

/**
 * 读文件并按行切分（同样走缓存）。
 *
 * 切分口径对齐 Python 的 `str.splitlines()` 的常用子集：`\r\n`、`\r`、`\n` 都算断行，
 * 末尾的断行不产出空元素（`"a\nb\n"` → `["a", "b"]`，`""` → `[]`）。Unicode 行分隔符
 * （`\v`、`\f`、`\x1c`、`\u2028`…）不做断行——项目文件一律 LF，且写盘统一走
 * `atomicWriteText`。
 * @param {string} path - 文件路径。
 * @returns {string[]} 行列表。
 */
export function readSourceLines(path) {
  const text = readSourceText(path)
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}
