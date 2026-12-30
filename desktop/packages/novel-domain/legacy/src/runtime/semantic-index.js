/**
 * Pluggable, persistent semantic index with pre-ranking POV filters.
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/semantic_index.py`。
 *
 * 语义契约（不要"顺手优化"，每一步都对调用方可见）：
 *
 * - 索引是**整份读进来、整份写回去**的结构，落盘形态 `{"version": 1, "entries": [...]}`；
 *   `entries` 按 id 升序（Python `sorted()` = UTF-16 / 码点序，此处与 `compareCodePoints` 一致）。
 * - {@link SemanticIndex.upsert} 在**跨进程文件锁内重读并合并**，避免并发 upsert 互相覆盖；
 *   无文档时**不取锁也不落盘**，直接返回全零统计。
 * - `upsert` 的计数键固定为 `inserted` / `updated` / `unchanged`；
 *   只有"已有条目的 `source_hash` 与新值相同"才算 `unchanged`。
 * - 任一文档缺 `id` / `text` / `source_hash`（`trim` 后为空）→ 抛
 *   {@link SemanticIndexError} `SEMANTIC_DOCUMENT_FIELDS_REQUIRED`；
 *   **锁已在临界区内获取，抛错时由 `withFileLock` 的 `finally` 释放**，此时本次调用
 *   已经写入的条目仍在内存里但**没有落盘**（与源实现同为"半途中断"，未做补偿）。
 * - 向量必须是**非空**且全部有限的 `number` 序列；空数组与 `NaN` / `Infinity` 都拒绝。
 * - 查询结果的 `score` 是 `round(score, 8)`；`metadata` 是**深拷贝**，改返回值不会回头改索引。
 *
 * 移植层差异（不影响任何可见文本与落盘字段）：
 *
 * - Python `tempfile.NamedTemporaryFile(delete=False, dir=parent, suffix=".tmp")` +
 *   `flush` + `fsync` + `replace` → 包内 `lib/fsx.js` 的 `atomicWriteText`
 *   （同目录临时文件 + fsync + rename），"先落盘再替换"的可见结果一致。
 * - 源实现用 `json.dump(..., ensure_ascii=False, indent=2)`（无 `sort_keys`，**dict 插入序**，
 *   末尾无换行）；本模块用 `jsonDumps(..., { indent: '  ' })`，
 *   并把 `version` 钉成字面量 `1`、向量按 Python `float` 规则渲染（`1.0` 不会写成 `1`）。
 * - `Path.is_file()` / `Path.exists()` → `statSync` + `isFile()`（目录同名时不当作索引文件）。
 *
 * @module runtime/semantic-index
 */

import { existsSync, readFileSync, statSync } from 'node:fs'

import { atomicWriteText, compareCodePoints, jsonDumps, RawNumber } from '../lib/dsh.js'
import { withFileLock } from './locking.js'

/** 源实现的导出清单。 */
export const __all__ = ['SemanticIndexError', 'SemanticIndex', 'mergeRetrieval']

/**
 * 语义索引的非法输入：向量缺失/非有限/维度不一致、top_k 为负、文档关键字段缺失。
 * 源实现继承 `ValueError`，这里继承 `Error`（JS 无 `ValueError`）。
 */
export class SemanticIndexError extends Error {
  /**
   * @param {string} message - 稳定诊断码文本（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'SemanticIndexError'
  }
}

/** 索引文件里 `version` 字段的字面量（源实现写死 `1`，且必须是整数形态）。 */
const INDEX_VERSION = 1

/** 落盘缩进：源实现 `json.dump(..., indent=2)`。 */
const INDEX_INDENT = '  '

/**
 * 把任意输入规整为"非空且全部有限的 float 向量"。
 *
 * @param {unknown} value - 候选向量（Python 侧接受 `list` 与 `tuple`，此处只接受数组）。
 * @returns {number[]} 逐项 `Number(...)` 后的向量。
 * @throws {SemanticIndexError} `SEMANTIC_VECTOR_REQUIRED`：非数组或空数组。
 * @throws {SemanticIndexError} `SEMANTIC_VECTOR_MUST_BE_FINITE`：任一项为 NaN/±Infinity。
 */
function toVector(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new SemanticIndexError('SEMANTIC_VECTOR_REQUIRED')
  }
  const result = value.map((item) => Number(item))
  if (!result.every((item) => Number.isFinite(item))) {
    throw new SemanticIndexError('SEMANTIC_VECTOR_MUST_BE_FINITE')
  }
  return result
}

/**
 * 余弦相似度。**任一向量范数为 0 或非有限时返回 `0.0`**（不是抛错，也不返回 NaN）——
 * 源实现 `if not left_norm or not right_norm: return 0.0` 覆盖了 0 与 NaN 两种情况。
 *
 * @param {number[]} left - 左向量。
 * @param {number[]} right - 右向量。
 * @returns {number} 余弦相似度（可能为负）。
 * @throws {SemanticIndexError} `SEMANTIC_VECTOR_DIMENSION_MISMATCH`：两者长度不同。
 */
function cosine(left, right) {
  if (left.length !== right.length) {
    throw new SemanticIndexError('SEMANTIC_VECTOR_DIMENSION_MISMATCH')
  }
  const leftNorm = Math.sqrt(left.reduce((total, item) => total + item * item, 0))
  const rightNorm = Math.sqrt(right.reduce((total, item) => total + item * item, 0))
  if (!leftNorm || !rightNorm) {
    return 0.0
  }
  let dot = 0
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index]
  }
  return dot / (leftNorm * rightNorm)
}

/**
 * `round(value, 8)` 的等价实现（Python 的 banker's rounding 在 8 位小数上，
 * 与 `Number.toFixed` 的差异只在恰好半格且二进制不可表示时出现，概率可忽略；
 * 这里按源实现可观察的"保留 8 位小数"行为实现）。
 *
 * @param {number} value - 原值。
 * @returns {number} 保留 8 位小数的数值。
 */
function round8(value) {
  return Number(value.toFixed(8))
}

/**
 * JSON 形状的深拷贝（源实现 `copy.deepcopy`）。索引条目只含 JSON 可表示的值。
 *
 * @param {unknown} value - 任意 JSON 形状的值。
 * @returns {unknown} 拷贝；非对象原样返回。
 */
function deepCopy(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => deepCopy(item))
  if (value instanceof RawNumber) return new RawNumber(value.token)
  const output = {}
  for (const [key, item] of Object.entries(value)) {
    output[key] = deepCopy(item)
  }
  return output
}

/**
 * 作用域为「可空集合参数」的幂等归一化：`null` / `undefined` → 空集，
 * 其余按原样交给 `new Set(...)`。
 *
 * **为什么需要它**：源实现里 `exclude_ids or set()` 与 `if source_kinds` 走的是
 * Python 真值判断——空集合**为假**，`source_kinds=set()` 等价于"不限制"。
 * 若直接写 `source_kinds ? ...`，JS 里 `new Set()` 恒为真，语义会从
 * "不限制"变成"任何 kind 都不匹配"，静默返回空结果。
 *
 * @param {Set<string>|string[]|null|undefined} value - 候选集合。
 * @returns {Set<string>} 归一化后的集合。
 */
function toSet(value) {
  if (value === null || value === undefined) return new Set()
  return new Set(value)
}

/**
 * 类空值判定（对应 Python 的假值判断）：`null` / `undefined` / 空字符串 / `0` / `false`。
 * @param {unknown} value - 候选值。
 * @returns {boolean} 是否按"未给出"处理。
 */
function isBlank(value) {
  return value === null || value === undefined || value === '' || value === 0 || value === false
}

/**
 * 是否存在一个**普通文件**（对应 `Path.is_file()`；目录不算）。
 * @param {string} path - 目标路径。
 * @returns {boolean} 是否为普通文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 持久向量索引：整份读入内存，按 `id` 去重，增量 upsert，带前置过滤的余弦查询。
 *
 * `embedder` 由调用方注入（本模块不内置任何向量后端），签名 `(text) => number[]`；
 * 若返回的向量空/非有限，会立即抛 {@link SemanticIndexError}，**不会**写入索引。
 */
export class SemanticIndex {
  /**
   * 打开（或新建）索引。**构造函数只读不写**：文件不存在时不落盘，
   * 首次写入发生在 {@link SemanticIndex.upsert}。
   *
   * @param {string} path - 索引文件路径。
   * @param {{embedder: (text: string) => number[]}} options - 必需；文本向量化函数。
   *   `embedder` 在构造时**不调用**，只在 upsert/query 时调用。
   * @throws {Error} 索引文件存在但不是合法 JSON 时（源实现 `json.loads` 直接抛）。
   */
  constructor(path, { embedder } = {}) {
    this.path = String(path)
    this.embedder = embedder
    /**
     * id → entry.
     *
     * A null-prototype object, not `{}`: with a normal prototype an entry whose
     * id is `__proto__` is assigned onto the prototype instead of becoming a
     * key, so the document is silently dropped while the counters still report
     * it as inserted. `Object.keys` on a null-prototype object has no
     * inherited keys to worry about either.
     * @type {Record<string, Record<string, unknown>>}
     */
    this.entries = Object.create(null)
    if (isFile(this.path)) {
      const payload = JSON.parse(readUtf8Sig(this.path))
      for (const item of payload?.entries ?? []) {
        if (item !== null && typeof item === 'object' && !Array.isArray(item) && item.id) {
          this.entries[String(item.id)] = item
        }
      }
    }
  }

  /**
   * 把全部条目按 id 升序写回磁盘（同目录临时文件 → fsync → rename）。
   *
   * @returns {void}
   * @throws {Error} 父目录无法创建或临时文件无法替换（不吞异常）。
   */
  save() {
    const payload = {
      version: new RawNumber(String(INDEX_VERSION)),
      entries: Object.keys(this.entries)
        .sort(compareCodePoints)
        .map((key) => this.entries[key]),
    }
    atomicWriteText(this.path, jsonDumps(payload, { indent: INDEX_INDENT, numbers: 'float' }))
  }

  /**
   * 重新从磁盘读取索引条目（用于持锁后合并，避免覆盖别人的写入）。
   *
   * **失败一律吞成空映射**：文件不存在、读不了、不是 JSON、解析结果不是对象，
   * 都返回 `{}`；调用方的 `|| this.entries` 兜底因此能保住内存里已有的条目。
   *
   * @returns {Record<string, Record<string, unknown>>} id → entry；无内容时 `{}`。
   */
  reloadEntries() {
    if (!isFile(this.path)) {
      return {}
    }
    let payload
    try {
      payload = JSON.parse(readUtf8Sig(this.path))
    } catch {
      return {}
    }
    /** @type {Record<string, Record<string, unknown>>} */
    const entries = Object.create(null)
    const items = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload.entries ?? [])
      : []
    for (const item of items) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item) && item.id) {
        entries[String(item.id)] = item
      }
    }
    return entries
  }

  /**
   * 增量写入索引。**在跨进程锁内重读并合并**，避免并发 upsert 互相覆盖。
   *
   * 索引是"整份读进来、整份写回去"的结构：两个进程同时 upsert 时，
   * 后写的会把先写的新增条目整段丢掉。持锁后先重读磁盘上的最新版本，
   * 再把本次改动并进去，才能既保留别人的写入又不丢自己的。
   *
   * @param {Iterable<{id: string, text: string, source_hash: string, metadata?: object}>} documents
   *   文档流；`id` / `text` / `source_hash` 三者缺一即抛错。空流**不取锁、不落盘**。
   * @returns {{inserted: number, updated: number, unchanged: number}} 计数；
   *   空流返回 `{inserted: 0, updated: 0, unchanged: 0}`。
   * @throws {SemanticIndexError} `SEMANTIC_DOCUMENT_FIELDS_REQUIRED` 或向量非法。
   * @throws {Error} 取锁失败（`LockError` / `LockTimeout`）或落盘失败。
   */
  upsert(documents) {
    const list = Array.from(documents ?? [])
    if (list.length === 0) {
      return { inserted: 0, updated: 0, unchanged: 0 }
    }
    return withFileLock(this.path, {}, () => {
      const reloaded = this.reloadEntries()
      this.entries = Object.keys(reloaded).length > 0 ? reloaded : this.entries
      return this.upsertLocked(list)
    })
  }

  /**
   * 临界区内的实际写入（调用方**必须已持锁**）。公开以便既有调用点对齐源实现
   * 的下划线函数 `_upsert_locked`；生产代码请走 {@link SemanticIndex.upsert}。
   *
   * @param {Iterable<{id: string, text: string, source_hash: string, metadata?: object}>} documents
   *   文档流。
   * @returns {{inserted: number, updated: number, unchanged: number}} 计数。
   * @throws {SemanticIndexError} `SEMANTIC_DOCUMENT_FIELDS_REQUIRED` 或向量非法。
   */
  upsertLocked(documents) {
    const stats = { inserted: 0, updated: 0, unchanged: 0 }
    let changed = false
    for (const document of documents) {
      const itemId = String(document?.id ?? '').trim()
      const text = String(document?.text ?? '').trim()
      const sourceHash = String(document?.source_hash ?? '').trim()
      if (!itemId || !text || !sourceHash) {
        throw new SemanticIndexError('SEMANTIC_DOCUMENT_FIELDS_REQUIRED')
      }
      const previous = this.entries[itemId]
      if (previous && previous.source_hash === sourceHash) {
        stats.unchanged += 1
        continue
      }
      this.entries[itemId] = {
        id: itemId,
        text,
        source_hash: sourceHash,
        metadata: deepCopy(document.metadata ?? {}) ?? {},
        vector: toVector(this.embedder(text)),
      }
      stats[previous ? 'updated' : 'inserted'] += 1
      changed = true
    }
    if (changed || !existsSync(this.path)) {
      this.save()
    }
    return stats
  }

  /**
   * 删除「还在索引里、但已经不在 live 集合里」的条目。
   *
   * 索引是**当前真相的投影**，不是历史日志。`upsert` 只会新增和覆盖：一张被改成
   * `type: truth`（模块声明的「绝对排除」类型）、被降级为 `draft`、或**直接被删除**
   * 的卡，不再出现在 `buildCanonDocuments` 的输出里，因此永远不会被覆盖 ——
   * 旧条目永久留在索引里继续被召回，真相卡正文以 `retrieved_context` 形式进入
   * 生成上下文，直接击穿保密不变量。
   *
   * 与 `upsert` 一样**在跨进程锁内重读后合并**：裁剪是整份读、整份写，不持锁会
   * 丢掉并发 upsert 刚写进去的条目。
   *
   * @param {Iterable<string>} liveIds - 本次仍然有效的文档 id。
   * @param {{where?: (entry: Record<string, unknown>) => boolean}} [options] - `where`
   *   限定本次裁剪只作用于哪些条目；缺省作用于全部。**必须给**，否则一次针对某类
   *   文档的调用会把别类文档一并删掉。
   * @returns {{removed: string[]}} 被移除的 id（升序）。
   * @throws {Error} 取锁失败或落盘失败。
   */
  prune(liveIds, options = {}) {
    const keep = toSet(liveIds)
    const where = options.where === undefined ? () => true : options.where
    return withFileLock(this.path, {}, () => {
      const reloaded = this.reloadEntries()
      this.entries = Object.keys(reloaded).length > 0 ? reloaded : this.entries
      return this.pruneLocked(keep, where)
    })
  }

  /**
   * 临界区内的实际裁剪（调用方**必须已持锁**）。
   *
   * @param {Set<string>} keep - 仍然有效的 id。
   * @param {(entry: Record<string, unknown>) => boolean} where - 本次裁剪的作用范围。
   * @returns {{removed: string[]}} 被移除的 id（升序）。
   */
  pruneLocked(keep, where) {
    const removed = []
    for (const key of Object.keys(this.entries)) {
      if (keep.has(key)) continue
      if (!where(this.entries[key])) continue
      delete this.entries[key]
      removed.push(key)
    }
    removed.sort(compareCodePoints)
    if (removed.length > 0) {
      this.save()
    }
    return { removed }
  }

  /**
   * 余弦检索：**先做前置过滤再算分**（POV / kind / 章区间 / 排除 id），
   * 因此被过滤掉的条目不会因为低分而"挤掉"别的候选。
   *
   * @param {string} text - 查询文本（原样交给 `embedder`，不做分词）。
   * @param {object} [options] - 过滤与排序选项。
   * @param {number} [options.top_k] - 返回条数上限，默认 5；为负抛错，
   *   为 `0` 时**先算分再切片**（返回空数组，但过滤逻辑照跑）。
   * @param {string|null} [options.pov_id] - 当前 POV；条目声明了 `allowed_pov` 且不含它则跳过。
   *   `allowed_pov` 不是数组时**不限制**（源实现只识别 `list`）。
   * @param {Set<string>|string[]|null} [options.source_kinds] - 只保留 `metadata.kind` 在其中者；
   *   空集合/`null` 表示不限制。
   * @param {number} [options.threshold] - 分数下限，默认 `-1.0`；`score < threshold` 者跳过。
   * @param {number} [options.min_chapter] - 章区间下界，默认 0；**0 表示不限制**。
   * @param {number} [options.max_chapter] - 章区间上界，默认 0；**0 表示不限制**。
   * @param {Set<string>|string[]|null} [options.exclude_ids] - 排除的条目 id。
   * @returns {Array<{id: string, text: string, score: number, source_hash: string,
   *   metadata: object, retrieval_kind: string}>} 按 `(-score, id)` 升序排列的结果；
   *   `retrieval_kind` 恒为 `"semantic"`；`metadata` 为深拷贝。
   * @throws {SemanticIndexError} `SEMANTIC_TOP_K_NON_NEGATIVE`：`top_k < 0`。
   * @throws {SemanticIndexError} 向量非法或维度不一致。
   */
  query(text, options = {}) {
    const {
      top_k: topK = 5,
      pov_id: povId = null,
      source_kinds: sourceKinds = null,
      threshold = -1.0,
      min_chapter: minChapter = 0,
      max_chapter: maxChapter = 0,
      exclude_ids: excludeIds = null,
    } = options
    if (topK < 0) {
      throw new SemanticIndexError('SEMANTIC_TOP_K_NON_NEGATIVE')
    }
    const queryVector = toVector(this.embedder(text))
    const exclude = toSet(excludeIds)
    // Python `if source_kinds:`：空集合为假 = 不限制；这里必须显式判长度，见 {@link toSet}。
    const kinds = toSet(sourceKinds)
    const kindsActive = kinds.size > 0
    /** @type {Array<Record<string, unknown>>} */
    const results = []
    for (const entry of Object.values(this.entries)) {
      if (exclude.has(entry.id)) {
        continue
      }
      const metadata = entry.metadata !== null && typeof entry.metadata === 'object'
        && !Array.isArray(entry.metadata)
        ? entry.metadata
        : {}
      const allowed = metadata.allowed_pov
      if (!isBlank(povId) && Array.isArray(allowed) && !allowed.includes(povId)) {
        continue
      }
      if (kindsActive && !kinds.has(metadata.kind)) {
        continue
      }
      const chapter = chapterOf(metadata.chapter ?? 0)
      if (minChapter && chapter < minChapter) {
        continue
      }
      if (maxChapter && chapter > maxChapter) {
        continue
      }
      const score = cosine(queryVector, toVector(entry.vector))
      if (score < threshold) {
        continue
      }
      results.push({
        id: entry.id,
        text: entry.text,
        score: round8(score),
        source_hash: entry.source_hash,
        metadata: deepCopy(metadata),
        retrieval_kind: 'semantic',
      })
    }
    results.sort((left, right) => (
      right.score - left.score || compareCodePoints(left.id, right.id)
    ))
    return results.slice(0, topK)
  }
}

/**
 * 读取 UTF-8（可带 BOM）文本文件，等价 Python `Path.read_text(encoding="utf-8-sig")`。
 *
 * @param {string} path - 文件路径。
 * @returns {string} 剥掉 BOM 后的文本。
 * @throws {Error} 读取失败时（源实现同样不吞 `OSError`）。
 */
function readUtf8Sig(path) {
  const raw = readFileSync(path, 'utf8')
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
}

/**
 * `int(metadata.get("chapter", 0) or 0)` 的等价实现。
 *
 * **刻意不对非数字输入做宽容处理**：源实现对 `"abc"` 会抛 `ValueError`，
 * 这里同样抛错（悄悄算成 0 会让"章节元数据写坏了"变成"静默按第 0 章过滤"，
 * 比报错危险得多）。源实现允许浮点字符串（`int("1.5")` 也抛错，故与源一致）。
 *
 * @param {unknown} value - 元数据里的 chapter 值。
 * @returns {number} 整数章节号。
 * @throws {Error} 值不是数字、数字字符串或数字字面量时。
 */
function chapterOf(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : 0
  }
  const text = String(value ?? '').trim()
  if (text === '') return 0
  if (!/^[+-]?\d+$/.test(text)) {
    throw new TypeError(`invalid literal for int() with base 10: ${JSON.stringify(text)}`)
  }
  return Number.parseInt(text, 10)
}

/**
 * 合并确定性检索结果与语义检索结果：**确定性事实优先**，语义命中只补新 id。
 *
 * @param {Iterable<object>} deterministic - 确定性层结果（保序、优先）。
 * @param {Iterable<object>} semantic - 语义层结果（追加）。
 * @returns {object[]} 去重后的结果；`id` 缺失或重复的条目被丢弃；
 *   返回的是**深拷贝**，改返回值不影响输入。
 */
export function mergeRetrieval(deterministic, semantic) {
  const output = []
  const seen = new Set()
  for (const item of [...Array.from(deterministic ?? []), ...Array.from(semantic ?? [])]) {
    const itemId = String(item?.id ?? '')
    if (!itemId || seen.has(itemId)) {
      continue
    }
    seen.add(itemId)
    output.push(deepCopy(item))
  }
  return output
}

/** 源实现的公开名 `merge_retrieval` 的 snake_case 别名。 */
export const merge_retrieval = mergeRetrieval
