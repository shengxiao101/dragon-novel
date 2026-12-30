/**
 * Schema-backed Story Bible frontmatter contract.
 *
 * `story_bible/contracts.py` 的 ESM 移植：从 `schemas/story-bible.schema.json`
 * 读出**唯一权威**的枚举与形状契约（status/type/scope/state_basis/adoption、
 * `id` 与 `volume` 的 pattern、占位符 pattern、必需字段、映射型字段），再提供
 * frontmatter 的内联/嵌套解析原语。
 *
 * 等价要点（与 Python 逐字符一致）：
 *
 * - 诊断码与中文文案逐字符照抄：`FM_MISSING`、`FM_MALFORMED`、`FM_UNSUPPORTED`、
 *   `FM_DUPLICATE_FIELD`，以及每条 `message` 的原文（含全角标点）。
 * - `parseScalar` 的不可解析哨兵（Python `_UNSUPPORTED`）在**顶层**由
 *   `parseFrontmatter` 拦截报错，在**列表元素/内联映射**里由收口逻辑换成 `null`
 *   并报 `FM_UNSUPPORTED`，保证返回值永远可 JSON 序列化。
 * - `parseFrontmatter` 按**文本内容**缓存（容量 4096，对应 Python 的
 *   `lru_cache(maxsize=4096)`），并返回**深拷贝**，调用方可放心改写。
 * - 数值/布尔只在 `typed` 模式下取型（`-?\d+` 与 `true|false` 大小写不敏感），
 *   顶层裸标量仍按调用方传入的 `typed` 决定。
 *
 * @module story-bible/contracts
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { issue } from '../lib/diagnostics.js'

/** Re-exported so callers can use one import site, as Python's `__all__` allowed. */
export { VALID_LEVELS, issue } from '../lib/diagnostics.js'
/** `contracts.canonical_json` / `contracts.digest_json` 的共享基础层实现。 */
export { canonicalJson, digestJson } from '../lib/json.js'
/** `contracts.sha256` 对应 `hashing.sha256`：**裸十六进制**摘要。 */
export { sha256Text } from '../lib/hashing.js'
/** `contracts` 里 `__all__` 一并转出的路径原语。 */
export {
  hasReparseComponent,
  isReparsePoint,
  isSafeRelativePath,
  relativePosix,
  resolveInside,
} from '../lib/paths.js'

/**
 * One diagnostic finding, re-exported as a type only.
 * @typedef {import('../lib/diagnostics.js').Issue} Issue
 */

/** Raised when the machine-readable contract cannot be loaded. */
export class ContractError extends Error {
  /**
   * @param {string} message - 中文说明（Python 侧无诊断码前缀，此处同样不加）。
   * @param {Error} [cause] - 触发本次失败的底层错误（对应 `raise ... from exc`）。
   */
  constructor(message, cause) {
    super(message)
    this.name = 'ContractError'
    if (cause !== undefined) this.cause = cause
  }
}

/**
 * Candidate locations of the Story Bible schema, most specific first.
 *
 * The Python source located it as `Path(__file__).parents[2] / "schemas" / ...`,
 * i.e. the skill root that sits next to `scripts/`. The plugin ships the same
 * file, so the port accepts every layout it can legitimately appear in and
 * keeps the first that exists:
 *
 * 1. `<packages>/schemas/` — 本批次任务指定的相对位置；
 * 2. `<package>/schemas/`   — `package.json` 的 `files` 会把 `schemas` 装进包；
 * 3. `<skill-root>/schemas/` — 源码仓库布局，`scripts/` 与 `schemas/` 并列。
 *
 * @type {URL[]}
 */
const SCHEMA_CANDIDATES = [
  new URL('../../../schemas/story-bible.schema.json', import.meta.url),
  new URL('../../schemas/story-bible.schema.json', import.meta.url),
  new URL('../../../../schemas/story-bible.schema.json', import.meta.url),
]

/**
 * Absolute path of the schema that is actually present on disk.
 *
 * Falls back to the first candidate so a missing file produces the Python
 * error message (`无法读取 Story Bible schema：<path>`) instead of a silent
 * substitution.
 *
 * @type {string}
 */
export const SCHEMA_PATH = (() => {
  for (const candidate of SCHEMA_CANDIDATES) {
    const path = fileURLToPath(candidate)
    if (existsSync(path)) return path
  }
  return fileURLToPath(SCHEMA_CANDIDATES[0])
})()

/**
 * Load and validate the Story Bible schema document.
 *
 * Reads with plain UTF-8 (Python used `encoding="utf-8"`, **not** `utf-8-sig`,
 * so a byte-order mark is a parse failure here too).
 *
 * @param {string} [path] - schema file path; defaults to {@link SCHEMA_PATH}.
 * @returns {Record<string, any>} parsed schema object.
 * @throws {ContractError} `无法读取 Story Bible schema：<path>` when the file is
 *   unreadable or not valid JSON; `Story Bible schema 顶层必须是对象：<path>`
 *   when the top level is not a JSON object.
 */
export function loadStoryBibleSchema(path = SCHEMA_PATH) {
  let schema
  try {
    schema = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new ContractError(`无法读取 Story Bible schema：${path}`, error)
  }
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new ContractError(`Story Bible schema 顶层必须是对象：${path}`)
  }
  return schema
}

/** The loaded schema document. */
export const STORY_BIBLE_SCHEMA = loadStoryBibleSchema()

/** `properties` block of the schema; every enum below is read from here. */
export const SCHEMA_PROPERTIES = STORY_BIBLE_SCHEMA.properties ?? {}

/** Fields the schema requires; read as strings, in schema order. */
export const REQUIRED_FIELDS = Object.freeze(
  (STORY_BIBLE_SCHEMA.required ?? []).map((value) => String(value)),
)

/** Accepted `status` values. */
export const VALID_STATUSES = new Set(SCHEMA_PROPERTIES.status.enum)

/** Accepted `type` values (目录与字段结构维度）。 */
export const VALID_TYPES = new Set(SCHEMA_PROPERTIES.type.enum)

/** `id` pattern; identical for `entity_id`. */
export const ID_PATTERN = String(SCHEMA_PROPERTIES.id.pattern)

// --- 对象身份契约（与 schema 同源，杜绝"两边各写一份枚举"） -------------------
// 方案第 4.2 节把三个维度分开：type（目录与字段结构）、card_tier（权威层级）、
// scope+volume（时间范围）；再加 id（文件对象）与 entity_id（稳定实体）。
// 下面的枚举**全部从 schema 读出**：schema 改了而移植版没跟上时，parity 测试
// 会立刻失败。

/** `scope` 维度：global=整书恒定，volume=只在特定卷成立。 */
export const VALID_SCOPES = new Set(SCHEMA_PROPERTIES.scope.enum)

/** `state_basis` 的取值（本卷状态从哪个时点推出来）。 */
export const VALID_STATE_BASIS = Object.freeze(
  Array.from(SCHEMA_PROPERTIES.state_basis.enum, (value) => String(value)),
)

/** 副卡采用状态机 `adoption.status` 的取值。 */
export const VALID_ADOPTION_STATUSES = Object.freeze(
  Array.from(SCHEMA_PROPERTIES.adoption.properties.status.enum, (value) => String(value)),
)

/** 卡片作用域卷号 pattern，形如 `volume-01`。 */
export const VOLUME_PATTERN = String(SCHEMA_PROPERTIES.volume.pattern)

/**
 * 身份字段名清单，登记在 schema **顶层**的 `x-identity-fields`。
 *
 * 它是给人和测试看的说明表，**不是** frontmatter 校验规则；非对象时按 Python
 * 的 `if isinstance(..., dict)` 分支退化为空元组。
 */
export const IDENTITY_FIELD_NAMES = Object.freeze((() => {
  const block = STORY_BIBLE_SCHEMA['x-identity-fields']
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return []
  return Object.keys(block)
})())

/** 只表示来源沿革、**不**参与运行时依赖展开的字段。 */
export const PROVENANCE_FIELDS = Object.freeze(['derived_from'])

/** 只在本卷内解析、且解析前必须验证采用资格的引用字段。 */
export const SCOPED_REFERENCE_FIELDS = Object.freeze(['usage_refs'])

/** 占位符 pattern（`id` 里出现 XX/示例/测试 等一律视为无效）。 */
export const PLACEHOLDER_PATTERN = String(
  STORY_BIBLE_SCHEMA['x-id-placeholder-pattern'] ?? '(^|[-_])(XX|XXX|示例|例子|测试)([-_]|$)',
)

/** 编译后的 `id` pattern。 */
export const ID_RE = new RegExp(ID_PATTERN)

/** 编译后的占位符 pattern（Python `re.IGNORECASE` → 标志 `i`）。 */
export const PLACEHOLDER_RE = new RegExp(PLACEHOLDER_PATTERN, 'i')

/**
 * schema 中声明为 `object` 的顶层字段（如 `activation`、`adoption`）：
 * 值为空时开启一级嵌套 section，对应 Python 的 `frozenset`。
 * @type {Set<string>}
 */
export const MAPPING_FIELDS = new Set(
  Object.entries(SCHEMA_PROPERTIES)
    .filter(([, definition]) => (
      definition !== null
      && typeof definition === 'object'
      && !Array.isArray(definition)
      && definition.type === 'object'
    ))
    .map(([key]) => key),
)

/**
 * Characters Python's `str.isspace()` accepts.
 *
 * `String.prototype.trim` is not the same set: it strips a leading `U+FEFF` and
 * misses `U+001C`–`U+001F`, both of which the Python parser treats differently.
 */
const PY_SPACE_CLASS = '\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000'

/** Python `str.strip()` with no argument, applied to both ends. */
const PY_STRIP_RE = new RegExp(`^[${PY_SPACE_CLASS}]+|[${PY_SPACE_CLASS}]+$`, 'g')

/** Python `str.lstrip(" \t")`: only spaces and tabs. */
const PY_LSTRIP_SPACE_TAB_RE = /^[ \t]+/

/** Python `str.splitlines()` line boundaries. */
const PY_LINE_BREAK_RE = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/

/**
 * Python `str.strip()` with no argument.
 * @param {string} value - text to trim.
 * @returns {string} trimmed text.
 */
function pyStrip(value) {
  return value.replace(PY_STRIP_RE, '')
}

/**
 * Python `str.splitlines()`.
 * @param {string} value - text to split.
 * @returns {string[]} lines, without their terminators.
 */
function pySplitLines(value) {
  return value.split(PY_LINE_BREAK_RE)
}

/**
 * Assign one key the way Python's `dict.__setitem__` does.
 *
 * Plain `target[key] = value` is not equivalent for parsed input: a frontmatter
 * key named `__proto__` would silently rewrite the prototype instead of storing
 * a value, and the key would then look present via the prototype chain. Keys
 * here come from user files, so every write goes through an own property.
 *
 * @param {Record<string, any>} target - map to write into.
 * @param {string} key - key to set.
 * @param {any} value - value to store.
 * @returns {void}
 */
function setKey(target, key, value) {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true })
}

/**
 * Parse an inline list `[a, b, c]`.
 *
 * Returns `null` for anything that is not a well-formed inline list, so callers
 * can fall through to scalar parsing. Quote-aware and depth-aware: a comma
 * inside quotes, `[...]`, or `{...}` never splits an element.
 *
 * @param {string} value - raw text (leading/trailing whitespace ignored).
 * @param {{typed?: boolean}|boolean} [options] - `typed: true` 时元素按标量取型
 *   （整数/布尔/内联映射/嵌套数组）；对应 Python 的 keyword-only `typed`。
 *   也接受布尔简写。
 * @returns {any[]|null} parsed list, or `null` when the text is not a legal list.
 */
export function parseInlineList(value, options = {}) {
  const typed = typedFlag(options)
  let text = pyStrip(String(value))
  if (text === '[]') return []
  if (!(text.startsWith('[') && text.endsWith(']'))) return null
  const body = pyStrip(text.slice(1, -1))
  if (!body) return []
  /** @type {string[]} */
  const parts = []
  let current = ''
  /** @type {string|null} */
  let quote = null
  let escaped = false
  let depth = 0
  for (const char of body) {
    if (escaped) {
      current += char
      escaped = false
    } else if (char === '\\' && quote) {
      current += char
      escaped = true
    } else if (quote) {
      current += char
      if (char === quote) quote = null
    } else if (char === "'" || char === '"') {
      quote = char
      current += char
    } else if (char === '[' || char === '{') {
      // 进入嵌套容器（内联映射/数组）：其内部逗号属于元素内容，不参与顶层切分。
      depth += 1
      current += char
    } else if (char === ']' || char === '}') {
      depth = Math.max(depth - 1, 0)
      current += char
    } else if (char === ',' && depth === 0) {
      const item = pyStrip(current)
      if (!item) return null
      parts.push(item)
      current = ''
    } else {
      current += char
    }
  }
  if (quote) return null
  const item = pyStrip(current)
  if (!item) return null
  parts.push(item)
  const stripped = parts.map((part) => pyStrip(part).replace(/^["']+|["']+$/g, ''))
  if (typed) {
    // 与嵌套块解析对齐：数组元素也按标量取型（整数/布尔/内联映射），
    // 这样 volume_range: [2, 3] 能读出 [2, 3]，changelog: [{date:…, note:…}]
    // 能读出映射列表，而不是字符串碎片。
    return stripped.map((part) => parseScalar(part, { typed: true }))
  }
  // 非 typed（顶层字段）：`{...}` 元素仍解析为映射（如 changelog），
  // 其余元素保持字符串，兼容既有 `keywords: [a, b]` 行为。
  /** @type {any[]} */
  const result = []
  for (const part of stripped) {
    if (part.startsWith('{') && part.endsWith('}')) {
      const mapping = parseInlineMapping(part, { typed })
      if (mapping !== null) {
        result.push(mapping)
        continue
      }
    }
    result.push(part)
  }
  return result
}

/** Marker for "the parser could not turn this text into a value". */
class Unsupported {}

/**
 * The one "不可解析" sentinel, standing in for Python's `_UNSUPPORTED`.
 *
 * Python kept it module-private; the JS export exists so tests can assert the
 * invariant "哨兵永不逃出 `parseFrontmatter`" the same way the Python test did.
 */
export const UNSUPPORTED = new Unsupported()

/**
 * Whether a value is the unparsable sentinel.
 *
 * Type-based on purpose: Python's `copy.deepcopy` clones the sentinel, so an
 * identity check would be vacuous after a deep copy (the Python tests hit this).
 *
 * @param {unknown} value - value to test.
 * @returns {boolean} true when the value is an `Unsupported` instance.
 */
export function isUnsupported(value) {
  return value instanceof Unsupported
}

/**
 * Replace every unparsable sentinel with `null`, recording that one was found.
 *
 * Why this step must exist: `parseScalar` uses the sentinel to mean "解析不了".
 * **Top-level** values are consumed by `parseFrontmatterUncached`, which reports
 * `FM_UNSUPPORTED`; but list elements and inline-mapping values originally had
 * no consumer at all, so
 * `changelog: [{date: 2026-01-01, note: 说明, 补充}]` (a stray half-width comma
 * inside `note`) produced **no diagnostic** and handed the sentinel downstream —
 * `json.dumps` then blew up with a bare traceback. Collapsing it to `null`
 * keeps the value JSON-serializable while the validation layer can say
 * "changelog[i] 必须是 {date, note} 对象".
 *
 * @param {unknown} value - value to scrub.
 * @param {boolean[]} found - accumulator; one entry is appended per sentinel.
 * @returns {unknown} the scrubbed value (the same reference when nothing was found).
 */
function scrubUnsupported(value, found) {
  if (value === UNSUPPORTED) {
    found.push(true)
    return null
  }
  if (Array.isArray(value)) {
    let dirty = false
    /** @type {any[]} */
    const result = []
    for (const item of value) {
      const before = found.length
      result.push(scrubUnsupported(item, found))
      dirty = dirty || found.length !== before
    }
    // 没有哨兵就原样返回：避免给每个字段都重建一遍容器（本函数在整库解析的热路径上）。
    return dirty ? result : value
  }
  if (value !== null && typeof value === 'object') {
    let dirty = false
    /** @type {Record<string, any>} */
    const mapping = {}
    for (const [key, item] of Object.entries(value)) {
      const before = found.length
      setKey(mapping, key, scrubUnsupported(item, found))
      dirty = dirty || found.length !== before
    }
    return dirty ? mapping : value
  }
  return value
}

/**
 * Parse an inline mapping `{a: [1], b: 2}`.
 *
 * Values go through {@link parseScalar}, so inline arrays and scalars keep their
 * types; keys stay strings. Returns `null` for anything that is not a legal
 * mapping.
 *
 * @param {string} value - raw text (leading/trailing whitespace ignored).
 * @param {{typed?: boolean}|boolean} [options] - 值部分的取型开关，对应 Python 的
 *   keyword-only `typed`；也接受布尔简写。
 * @returns {Record<string, any>|null} parsed mapping, or `null` when illegal.
 */
export function parseInlineMapping(value, options = {}) {
  const typed = typedFlag(options)
  const text = pyStrip(String(value))
  if (!(text.startsWith('{') && text.endsWith('}'))) return null
  const body = pyStrip(text.slice(1, -1))
  if (!body) return {}
  /** @type {Record<string, any>} */
  const result = {}
  for (const part of splitTopLevel(body)) {
    if (!part.includes(':')) return null
    const index = part.indexOf(':')
    const key = pyStrip(part.slice(0, index)).replace(/^["']+|["']+$/g, '')
    if (!key) return null
    setKey(result, key, parseScalar(part.slice(index + 1), { typed }))
  }
  return result
}

/**
 * Split on top-level commas, ignoring commas inside quotes and `[] {}`.
 *
 * Unlike {@link parseInlineList} this never reports failure: empty parts are
 * dropped and an unterminated quote simply leaves the rest as the last part
 * (Python `_split_top_level` behaves exactly the same way).
 *
 * @param {string} body - container body text.
 * @returns {string[]} trimmed, non-empty parts.
 */
function splitTopLevel(body) {
  /** @type {string[]} */
  const parts = []
  let current = ''
  /** @type {string|null} */
  let quote = null
  let escaped = false
  let depth = 0
  for (const char of body) {
    if (escaped) {
      current += char
      escaped = false
    } else if (char === '\\' && quote) {
      current += char
      escaped = true
    } else if (quote) {
      current += char
      if (char === quote) quote = null
    } else if (char === "'" || char === '"') {
      quote = char
      current += char
    } else if (char === '[' || char === '{') {
      depth += 1
      current += char
    } else if (char === ']' || char === '}') {
      depth = Math.max(depth - 1, 0)
      current += char
    } else if (char === ',' && depth === 0) {
      parts.push(pyStrip(current))
      current = ''
    } else {
      current += char
    }
  }
  const tail = pyStrip(current)
  if (tail) parts.push(tail)
  return parts.filter((part) => part)
}

/**
 * Parse one scalar value.
 *
 * Inline containers are always typed internally (their leaves are structured
 * data), while a **bare** top-level scalar keeps the caller's `typed` flag: a
 * nested `always_on: true` becomes a boolean, but a top-level `always_on: true`
 * stays the string `"true"` unless the caller asked for typing.
 *
 * @param {string} value - raw text after the first `:`.
 * @param {{typed?: boolean}|boolean} [options] - 对应 Python 的 keyword-only
 *   `typed`；也接受布尔简写。
 * @returns {any} parsed value; `null`-like text (`''`, `null`, `~`) becomes `''`,
 *   and unparsable text (`|`, `>`, malformed `{...}`) becomes {@link UNSUPPORTED}.
 */
export function parseScalar(value, options = {}) {
  const typed = typedFlag(options)
  const text = pyStrip(String(value))
  if (text === '' || text === 'null' || text === '~') return ''
  // 内联容器的**叶子一律取型**（与创作侧编译器一致）：容器是结构化数据，
  // 里面放的就是布尔/整数/列表，不该因为容器出现在顶层就退化成字符串——
  // 否则 `activation: {always_on: true}` 会被读成字符串 'true'，
  // 结构校验随即报 ACTIVATION_TYPE_INVALID，而同样的 `always_on: true`
  // 写在缩进块里却能通过。顶层 **裸标量** 仍按调用方的 typed 决定，不动。
  const inline = parseInlineList(text, { typed: true })
  if (inline !== null) return inline
  if (text.startsWith('{')) {
    const mapping = parseInlineMapping(text, { typed: true })
    if (mapping !== null) return mapping
    return UNSUPPORTED
  }
  if (text.startsWith('|') || text.startsWith('>')) return UNSUPPORTED
  if (text.length > 0 && text[0] === text[text.length - 1] && (text[0] === "'" || text[0] === '"')) {
    return text.slice(1, -1)
  }
  if (typed) {
    // 与创作侧编译器对齐：把 true/false、整数与 -0 取成 bool/int，
    // 让嵌套块与内联映射里的扫描跨度、布尔开关等能直接参与运算。
    const folded = text.toLowerCase()
    if (folded === 'true' || folded === 'false') return folded === 'true'
    if (/^-?\d+$/.test(text)) {
      const parsed = Number.parseInt(text, 10)
      // Python 的 int 没有负零（`int("-0") == 0`），JS 的 parseInt("-0") 却是 -0；
      // 不归一化会让落盘 JSON 写出 `-0`，与 Python 的 `0` 不逐字节一致。
      return parsed === 0 ? 0 : parsed
    }
  }
  return text
}

/**
 * Read the `typed` flag from either an options object or a bare boolean.
 *
 * Python's parameter is keyword-only; the boolean form is accepted so a caller
 * that writes `parseScalar(raw, true)` is not silently treated as untyped.
 * @param {{typed?: boolean}|boolean|undefined|null} options - flag carrier.
 * @returns {boolean} the effective flag.
 */
function typedFlag(options) {
  if (options === true) return true
  if (options === false || options === undefined || options === null) return false
  return options.typed === true
}

/**
 * Parse a frontmatter block.
 *
 * Cached by **text content**, so parsing the same file three times (structure,
 * narrative, secondary checks) costs one parse; the returned values are a
 * **deep copy**, so a caller may mutate them freely without poisoning the cache.
 *
 * @param {string} text - whole card text.
 * @returns {[Record<string, any>, Issue[]]} metadata and diagnostics; metadata
 *   never contains the unparsable sentinel and is always JSON-serializable. The
 *   findings are fresh objects, so mutating one cannot reach the cache (Python's
 *   `Issue` is a frozen dataclass and could not be mutated at all).
 */
export function parseFrontmatter(text) {
  const cached = parseFrontmatterCached(String(text))
  return [deepCopy(cached.values), cached.issues.map((entry) => ({ ...entry }))]
}

/** Capacity of the parse cache; mirrors Python's `lru_cache(maxsize=4096)`. */
const PARSE_CACHE_MAXSIZE = 4096

/** @type {Map<string, {values: Record<string, any>, issues: Issue[]}>} */
const parseCache = new Map()

/**
 * Parse via the LRU cache, keyed by text content.
 *
 * Content is a safe cache key: identical text must produce identical output.
 *
 * @param {string} text - whole card text.
 * @returns {{values: Record<string, any>, issues: Issue[]}} cached result.
 */
function parseFrontmatterCached(text) {
  const hit = parseCache.get(text)
  if (hit !== undefined) {
    parseCache.delete(text)
    parseCache.set(text, hit)
    return hit
  }
  const [metadata, issues] = parseFrontmatterUncached(text)
  const entry = { values: metadata, issues }
  parseCache.set(text, entry)
  if (parseCache.size > PARSE_CACHE_MAXSIZE) {
    parseCache.delete(parseCache.keys().next().value)
  }
  return entry
}

/**
 * Deep-copy parsed metadata, mirroring Python's `copy.deepcopy`.
 *
 * A shallow `{...values}` would be a bug: the cached `values` hold nested lists
 * and maps (`depends_on`, `activation`, `changelog`), so one
 * `metadata.depends_on.push(x)` would pollute the cache and every later parse of
 * the same text would return the dirty result.
 *
 * @param {any} value - value to copy.
 * @returns {any} an independent copy.
 */
function deepCopy(value) {
  if (value instanceof Unsupported) return new Unsupported()
  if (Array.isArray(value)) return value.map((item) => deepCopy(item))
  if (value !== null && typeof value === 'object') {
    /** @type {Record<string, any>} */
    const copy = {}
    for (const [key, item] of Object.entries(value)) setKey(copy, key, deepCopy(item))
    return copy
  }
  return value
}

/**
 * The uncached frontmatter parser.
 *
 * Only one level of nesting is supported: an indented line is accepted only
 * while the previous top-level key opened a section (a mapping-typed field
 * written with an empty value); anything deeper, `- ` list items, or a scalar
 * parent produce `FM_UNSUPPORTED`.
 *
 * @param {string} text - whole card text.
 * @returns {[Record<string, any>, Issue[]]} metadata and diagnostics.
 */
function parseFrontmatterUncached(text) {
  if (!text.startsWith('---')) return [{}, [issue('FM_MISSING', '', '文件缺少 frontmatter')]]
  const lines = pySplitLines(text)
  if (lines.length === 0 || pyStrip(lines[0]) !== '---') {
    return [{}, [issue('FM_MALFORMED', '', 'frontmatter 起始标记无效')]]
  }
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (pyStrip(lines[index]) === '---') {
      end = index
      break
    }
  }
  if (end < 0) return [{}, [issue('FM_MALFORMED', '', 'frontmatter 缺少结束标记')]]
  /** @type {Record<string, any>} */
  const values = {}
  /** @type {Issue[]} */
  const issues = []
  // 每个顶层键对应哪一行——收口嵌套哨兵时要拿它当诊断位置。
  /** @type {Record<string, number>} */
  const keyLines = {}
  /** @type {string|null} */
  let sectionKey = null
  /** @type {number|null} */
  let childIndent = null
  for (let index = 1; index < end; index += 1) {
    const line = lines[index]
    const lineNumber = index + 1
    if (!pyStrip(line)) continue
    const indent = line.length - line.replace(PY_LSTRIP_SPACE_TAB_RE, '').length
    if (indent > 0) {
      // 缩进行：仅当上一行开启了 section（一级嵌套）时才允许；
      // 否则（section 未开启，或缩进深于一级子键）一律报错。
      if (sectionKey === null) {
        issues.push(issue('FM_UNSUPPORTED', String(lineNumber), '不支持多行或嵌套 frontmatter 值'))
        continue
      }
      if (childIndent !== null && indent > childIndent) {
        issues.push(issue('FM_UNSUPPORTED', String(lineNumber), '不支持三级及更深的 frontmatter 嵌套'))
        continue
      }
      if (childIndent === null) childIndent = indent
      const subLine = pyStrip(line)
      if (subLine.startsWith('- ') || subLine.startsWith('* ')) {
        // 嵌套块内不使用列表项语法：请写成 key: [a, b] 或 key: 值。
        issues.push(issue('FM_UNSUPPORTED', String(lineNumber), '嵌套 frontmatter 值必须使用 子键: 值 格式'))
        continue
      }
      if (!subLine.includes(':')) {
        issues.push(issue('FM_UNSUPPORTED', String(lineNumber), '不支持多行或嵌套 frontmatter 值'))
        continue
      }
      const parent = values[sectionKey]
      if (parent === null || typeof parent !== 'object' || Array.isArray(parent)) {
        // 父级同名键并非对象（例如被标量覆盖）：嵌套无处安放，报错而不静默吞掉。
        issues.push(issue('FM_UNSUPPORTED', String(lineNumber), '不支持多行或嵌套 frontmatter 值'))
        continue
      }
      const colon = subLine.indexOf(':')
      const subKey = pyStrip(subLine.slice(0, colon))
      if (!subKey) {
        issues.push(issue('FM_MALFORMED', String(lineNumber), 'frontmatter 子键名不能为空'))
        continue
      }
      if (Object.hasOwn(parent, subKey)) {
        issues.push(issue(
          'FM_DUPLICATE_FIELD',
          String(lineNumber),
          `frontmatter 子键重复：${sectionKey}.${subKey}`,
        ))
      }
      const parsed = parseScalar(subLine.slice(colon + 1), { typed: true })
      if (parsed === UNSUPPORTED) {
        issues.push(issue(
          'FM_UNSUPPORTED',
          String(lineNumber),
          `不支持的 frontmatter 值：${sectionKey}.${subKey}`,
        ))
        continue
      }
      setKey(parent, subKey, parsed)
      continue
    }
    // 非缩进行：关闭当前 section，回到顶层解析。
    sectionKey = null
    childIndent = null
    if (!line.includes(':')) {
      issues.push(issue('FM_MALFORMED', String(lineNumber), 'frontmatter 字段必须使用 key: value 格式'))
      continue
    }
    const colon = line.indexOf(':')
    const key = pyStrip(line.slice(0, colon))
    if (!key) {
      issues.push(issue('FM_MALFORMED', String(lineNumber), 'frontmatter 字段名不能为空'))
      continue
    }
    const raw = line.slice(colon + 1)
    if (Object.hasOwn(values, key)) {
      issues.push(issue('FM_DUPLICATE_FIELD', String(lineNumber), `frontmatter 字段重复：${key}`))
    }
    if (!pyStrip(raw)) {
      if (MAPPING_FIELDS.has(key)) {
        // 值为空且是映射型字段（如 activation）→ 开启 section，对齐创作侧
        // compiler.py::_parse_frontmatter 的 section 机制。
        setKey(values, key, {})
        sectionKey = key
      } else {
        // 其它字段保持旧语义：空值仍是空字符串（如 draft 的 `source:`）。
        setKey(values, key, '')
      }
      setKey(keyLines, key, lineNumber)
      continue
    }
    const parsed = parseScalar(raw)
    if (parsed === UNSUPPORTED) {
      issues.push(issue('FM_UNSUPPORTED', String(lineNumber), `不支持的 frontmatter 值：${key}`))
      continue
    }
    setKey(values, key, parsed)
    setKey(keyLines, key, lineNumber)
  }

  // 收口：**嵌套**在列表元素或内联映射里的哨兵。顶层那种（上两处 `=== UNSUPPORTED`）会
  // 直接丢键并报错；但 `changelog: [{date: …, note: a, b}]` 这种写法里，哨兵藏在列表元素中，
  // 原先既不报诊断、又原样交给下游（导出的 json.dumps 会炸）。这里统一报 FM_UNSUPPORTED
  // 并把哨兵清成 null，保证 parseFrontmatter 的返回值永远可 JSON 序列化。
  for (const key of Object.keys(values)) {
    /** @type {boolean[]} */
    const found = []
    const scrubbed = scrubUnsupported(values[key], found)
    if (found.length === 0) continue
    issues.push(issue(
      'FM_UNSUPPORTED',
      String(keyLines[key] ?? '?'),
      `不支持的 frontmatter 值：${key}`
      + '（列表元素或内联映射里的值无法解析，常见于内联写法里混入未转义的半角逗号；'
      + '改成缩进块或用引号包住该值）',
    ))
    setKey(values, key, scrubbed)
  }
  return [values, issues]
}

/**
 * Whether a date string is a valid ISO 8601 calendar date.
 *
 * Mirrors `datetime.date.fromisoformat` as Python 3.11+ implements it. Four
 * shapes are accepted, and the separators must be consistent within one value
 * (Python rejects `202609-01` and `2026W01-1`):
 *
 * - extended calendar `YYYY-MM-DD`;
 * - basic calendar `YYYYMMDD`;
 * - extended ISO week `YYYY-Www` / `YYYY-Www-D`;
 * - basic ISO week `YYYYWww` / `YYYYWwwD`.
 *
 * Everything else is rejected, including year `0000`, week `00`, weekday
 * `0`/`8`, and week 53 in a 52-week ISO year.
 *
 * @param {string} value - candidate date text.
 * @returns {boolean} true when the text is a valid date.
 */
export function parseIsoDate(value) {
  if (typeof value !== 'string') return false
  const calendar = /^(?:(\d{4})-(\d{2})-(\d{2})|(\d{4})(\d{2})(\d{2}))$/.exec(value)
  if (calendar !== null) {
    const year = Number(calendar[1] ?? calendar[4])
    const month = Number(calendar[2] ?? calendar[5])
    const day = Number(calendar[3] ?? calendar[6])
    if (year < 1 || year > 9999) return false
    if (month < 1 || month > 12) return false
    return day >= 1 && day <= daysInMonth(year, month)
  }
  const week = /^(?:(\d{4})-W(\d{2})(?:-(\d))?|(\d{4})W(\d{2})(\d)?)$/.exec(value)
  if (week !== null) {
    const year = Number(week[1] ?? week[4])
    const weekNumber = Number(week[2] ?? week[5])
    const weekday = Number(week[3] ?? week[6] ?? 1)
    if (year < 1 || year > 9999) return false
    if (weekNumber < 1 || weekNumber > isoWeeksInYear(year)) return false
    return weekday >= 1 && weekday <= 7
  }
  return false
}

/**
 * Number of days in a month, honouring leap years.
 * @param {number} year - proleptic Gregorian year.
 * @param {number} month - 1-based month.
 * @returns {number} day count.
 */
function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
}

/**
 * Whether a year is a leap year in the proleptic Gregorian calendar.
 * @param {number} year - year to test.
 * @returns {boolean} true for leap years.
 */
function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

/**
 * Number of ISO-8601 weeks in an ISO week-numbering year (52 or 53).
 * @param {number} year - ISO week-numbering year.
 * @returns {number} 53 or 52.
 */
function isoWeeksInYear(year) {
  const p = (value) => (value + Math.floor(value / 4) - Math.floor(value / 100) + Math.floor(value / 400)) % 7
  return p(year) === 4 || p(year - 1) === 3 ? 53 : 52
}

/**
 * Whether a value is an acceptable Story Bible object ID.
 *
 * Rejects anything that fails the schema `id` pattern and anything carrying a
 * placeholder marker (`XX`, `示例`, `测试`, …).
 *
 * @param {string} value - candidate ID.
 * @returns {boolean} true when the ID is valid; falsy input is invalid.
 */
export function isValidId(value) {
  return Boolean(value) && ID_RE.test(value) && !PLACEHOLDER_RE.test(value)
}
