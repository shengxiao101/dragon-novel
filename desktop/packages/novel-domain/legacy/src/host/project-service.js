/**
 * Project binding and read-only queries for the novel workshop.
 *
 * This is the Host-side owner of "which work is open, and what does it currently
 * contain". It reads the same project files the ported domain kernel writes, but
 * it never writes: every mutation goes through the domain command registry
 * ({@link module:operations}) or a controlled change plan.
 *
 * Three rules from the design document drive the implementation:
 *
 * 1. **Facts stay distinguishable.** A plan recorded in `story-bible/` and a
 *    fact established by committed prose in `main/` are different things, and
 *    every projection keeps them in separate fields (`planState` vs
 *    `actualState`, `chapterCards` vs `committedChapters`).
 * 2. **The original text is authoritative.** Projections are derived data. A
 *    file that fails to parse keeps its last readable view and is reported as
 *    stale rather than silently dropped.
 * 3. **Chapter order is numeric.** `main/` filenames are parsed for their
 *    chapter number so `2` sorts before `10`, and a chapter card is never
 *    counted as committed prose.
 *
 * @module host/project-service
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'

import {
  isNonAuthoritativeSettingPath,
  projectBoundaryCheck,
  resolveAndValidateProjectPath,
  resolveInsideSubRoot,
  resolveProjectPathWithin,
} from '../lib/paths.js'
import { PATH_ESCAPE, PATH_OUTSIDE_ROOT, PATH_REPARSE } from '../lib/errors.js'
import { nextActions } from './next-actions.js'
// The domain parser, not a second implementation. The audit's B13 finding was
// that this projection layer carried its own simplified frontmatter reader,
// which silently dropped nested blocks and inline containers; two readers for
// one file format drift, and the projection then disagrees with the kernel that
// validates the same file.
import { parseFrontmatter as parseDomainFrontmatter } from '../runtime/frontmatter.js'
// The registry that decides which illustration states count as an accepted
// resource. Imported rather than restated so the roster cannot disagree with
// the handoff gate about what "has a portrait" means.
import {
  ILLUSTRATION_RECORD_PATH,
  ILLUSTRATION_STATES,
} from '../story-bible/artifacts.js'
import { withRegularFileSync } from './regular-file.js'
import { FIELDS as CHARACTER_STATE_FIELDS, stableEntityId } from '../runtime/character-state.js'

/** Stable codes reported by this service. */
export const PROJECT_NOT_FOUND = 'PROJECT_NOT_FOUND'
export const PROJECT_INCOMPATIBLE = 'PROJECT_INCOMPATIBLE'
export const PATH_REJECTED = 'PATH_REJECTED'
/** A chapter card claimed by more than one card, or by none: the link is not provable. */
export const OUTLINE_AMBIGUOUS_CHAPTER = 'OUTLINE_AMBIGUOUS_CHAPTER'

/** Directories that are never part of the authoritative project data. */
const IGNORED_DIRECTORIES = new Set(['.git', 'node_modules', '.workbuddy', '__pycache__', '.novel-workshop'])

/** Directory names the scanner treats as evidence of an existing novel project. */
const PROJECT_MARKERS = ['story-bible', 'main', 'memory']

/** Sub-directories of `story-bible/` that hold confirmed setting objects. */
const OBJECT_DIRECTORIES = ['project', 'world', 'factions', 'locations', 'items', 'plot', 'characters']

/** Directory under a volume that holds unit (episode) ledgers. */
const UNIT_DIRECTORY = '单元'

/** Directory under a volume that holds chapter cards. */
const CHAPTER_CARD_DIRECTORY = '章节'

/** The volume outline document's file name. */
const VOLUME_OUTLINE_FILE = '卷纲.md'

/**
 * Image extensions the roster will offer as a portrait resource.
 *
 * A file that is not one of these is reported as `broken` rather than handed to
 * an `<img>` tag: the browser would render a broken-image glyph, which the
 * design document forbids.
 */
const PORTRAIT_EXTENSIONS = Object.freeze(new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']))

/**
 * Extension → MIME type for the media channel.
 *
 * Only formats every target browser renders natively are listed; anything else
 * is refused with `MEDIA_TYPE_UNSUPPORTED` rather than sent as a guess, because
 * a wrong MIME produces exactly the broken image the design document forbids.
 */
const PORTRAIT_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
})

/**
 * Field names of {@link projectionCounters}, in report order.
 *
 * Kept as data so `reset()` and `snapshot()` cannot drift from the object's own
 * shape: adding a counter means adding one string here, and a counter that is
 * never incremented is visible as a permanent zero in every report.
 */
const COUNTER_KEYS = Object.freeze([
  'directoryScans',
  'fileOpens',
  'parses',
  'stats',
  'filePathResolutions',
  'indexHits',
  'indexMisses',
  'invalidations',
])

/**
 * Real, in-process counters for the projection read path (audit §6.2).
 *
 * ## Why an exported object and not a patched `node:fs`
 *
 * `tools/benchmark-datasets.mjs` documents why it could not measure scans at all:
 * an ESM namespace object is frozen, so `readFileSync` cannot be wrapped after the
 * fact, and every domain module captured its binding at import time. The way out
 * is not a loader-level remap — that adds a moving part to the benchmark which
 * then needs its own debugging. It is to count at this module's own chokepoints,
 * of which there are exactly four for the two list paths under measurement:
 *
 * | field | incremented in | counts |
 * |---|---|---|
 * | `directoryScans` | `listDirectoryEntries`, `listDirectoryNames` | one `readdirSync` |
 * | `fileOpens` | `readTextOrNull` | one `readFileSync` (open + read + close) |
 * | `parses` | `parseObjectFrontmatter` | one frontmatter parse |
 * | `stats` | `isDirectory`, `statSync` probes | one metadata read |
 * | `filePathResolutions` | `resolveProjectFile` | one per-file boundary walk |
 * | `indexHits` / `indexMisses` | the metadata index | a reused / recomputed entry |
 * | `invalidations` | `invalidateProjectIndex` | index entries dropped |
 *
 * These are **measured**, not derived: every increment sits on the call that does
 * the work. `tools/benchmark-lists.mjs` reads them; no projection reads them, so
 * they cannot change a returned object.
 *
 * @type {{directoryScans: number, fileOpens: number, parses: number, stats: number, filePathResolutions: number,
 *   indexHits: number, indexMisses: number, invalidations: number,
 *   reset: () => void, snapshot: () => Record<string, number>}}
 */
export const projectionCounters = {
  directoryScans: 0,
  fileOpens: 0,
  parses: 0,
  stats: 0,
  filePathResolutions: 0,
  indexHits: 0,
  indexMisses: 0,
  invalidations: 0,
  /** Zero every counter. @returns {void} */
  reset() {
    for (const key of COUNTER_KEYS) projectionCounters[key] = 0
  },
  /** @returns {Record<string, number>} a copy of the current counts. */
  snapshot() {
    /** @type {Record<string, number>} */
    const out = {}
    for (const key of COUNTER_KEYS) out[key] = projectionCounters[key]
    return out
  },
}

/**
 * Upper bound on indexed files per project root.
 *
 * A projection cache with no ceiling is a memory leak that looks like a speedup:
 * the work that reads 100 000 chapters once will keep all 100 000 derived records
 * alive for the life of the process. The ceiling is far above any real work, and
 * crossing it degrades to "evict the oldest and recompute", never to a wrong
 * answer.
 */
const INDEX_FILE_CAP = 20000

/** Upper bound on indexed project roots. The oldest root is dropped first. */
const INDEX_ROOT_CAP = 8

/**
 * The read-only metadata index: `rootKey` → `relativePath` → cached projection.
 *
 * ## What it stores, and what it deliberately does not
 *
 * The value is the **derived scalar record** for one file — for a chapter, the
 * frontmatter/heading/word-count fields; for a character, the identity fields.
 * It is never the file's text and never an authorization verdict.
 *
 * ## The key, and why it is three fields and not two
 *
 * `mtimeMs` + `size` is the documented key, and it is what the audit asked for.
 * Measured on this machine it is **not sufficient on its own**, for two distinct
 * reasons:
 *
 * 1. **Windows updates last-write time lazily.** Two writes inside the same flush
 *    window report the *same* `mtimeMs`, the same `ctimeMs` and — when the new
 *    text has the same byte length — the same `size`. A probe writing `AAAA` then
 *    `BBBB` 200 times found `mtimeMs`+`size` identical in 188 of them. So a
 *    same-length in-place edit can be invisible to a two-field key.
 * 2. **The plugin's own writes are atomic replaces.** `lib/fsx.js`'s
 *    `atomicWriteText` writes a sibling temporary file and renames it over the
 *    target. A probe confirmed that after such a replace `mtimeMs` and `size` were
 *    both unchanged while the file index changed
 *    (`6755399442344320` → `5066549582080385`).
 *
 * `ino` closes case 2 completely, and it is exactly the shape every plugin write
 * takes — so the plugin's own writes are detected by the stamp itself, without
 * depending on anyone remembering to invalidate. Case 1 is closed for plugin
 * writes by {@link invalidateProjectFile} (see {@link module:host/project-service}
 * `invalidateProjectFile`), and remains a narrow, measured residual for an
 * *external* same-length in-place edit landing inside the OS flush window. That
 * residual is stated in the module's report rather than papered over.
 *
 * ## Why the root key is lowercased
 *
 * The same work can be reached as `C:\Work\Novel` and `c:\work\novel`; on a
 * case-insensitive filesystem those are one work, and two index buckets for it
 * would be two chances to disagree. `projectIdOf` already normalizes the same
 * way, so the two agree about what "the same root" means.
 *
 * @type {Map<string, Map<string, {mtimeMs: number, size: number, ino: number, derived: object}>>}
 */
const projectionIndex = new Map()

/**
 * The index key for one project root.
 * @param {string} root - project root, absolute.
 * @returns {string} the normalized key.
 */
function rootKeyOf(root) {
  return resolve(root).toLowerCase().split(sep).join('/')
}

/**
 * Normalize a project-relative path so a write path and a read path agree on the key.
 * @param {unknown} relativePath - a project-root-relative path.
 * @returns {string} the key form, or `''` when it is not a usable path.
 */
function indexKeyOf(relativePath) {
  if (typeof relativePath !== 'string') return ''
  const slashed = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return slashed
}

/**
 * Read one file's change stamp, or `null` when it cannot be used as a key.
 *
 * `null` means "do not consult the index for this file": the caller then takes the
 * original path — read the file, derive from whatever came back. That keeps the
 * unreadable case byte-identical to the pre-index behaviour instead of giving it a
 * second, subtly different code path.
 *
 * @param {string} absolute - absolute file path.
 * @returns {{mtimeMs: number, size: number, ino: number}|null} the stamp, or `null`.
 */
function indexedProjection(absolute, rootKey, relativePath, derive) {
  return withRegularFileSync(absolute, ({ stamp, readText }) => {
    projectionCounters.stats += 1
    let derived = indexLookup(rootKey, relativePath, stamp)
    if (derived !== null) return derived
    projectionCounters.fileOpens += 1
    const text = readText() ?? ''
    derived = derive(text)
    indexStore(rootKey, relativePath, stamp, derived)
    return derived
  })
}

/**
 * Look one file's derived record up.
 * @param {string} rootKey - index root key.
 * @param {string} relativePath - project-relative path used as the key.
 * @param {{mtimeMs: number, size: number, ino: number}} stamp - the file's current stamp.
 * @returns {object|null} the cached record, or `null` on a miss.
 */
function indexLookup(rootKey, relativePath, stamp) {
  const cached = projectionIndex.get(rootKey)?.get(relativePath)
  if (cached !== undefined
    && cached.mtimeMs === stamp.mtimeMs
    && cached.size === stamp.size
    && cached.ino === stamp.ino) {
    projectionCounters.indexHits += 1
    return cached.derived
  }
  projectionCounters.indexMisses += 1
  return null
}

/**
 * Store one file's derived record, evicting the oldest entries past the ceiling.
 * @param {string} rootKey - index root key.
 * @param {string} relativePath - project-relative path used as the key.
 * @param {{mtimeMs: number, size: number, ino: number}} stamp - the file's current stamp.
 * @param {object} derived - the scalar record derived from the file's text.
 * @returns {void}
 */
function indexStore(rootKey, relativePath, stamp, derived) {
  let bucket = projectionIndex.get(rootKey)
  if (bucket === undefined) {
    if (projectionIndex.size >= INDEX_ROOT_CAP) {
      const oldest = projectionIndex.keys().next().value
      projectionIndex.delete(oldest)
    }
    bucket = new Map()
    projectionIndex.set(rootKey, bucket)
  }
  // Re-insert so the entry moves to the young end: a plain `set` on an existing
  // key keeps its original position, which would let a hot file be evicted as if
  // it were the coldest one.
  bucket.delete(relativePath)
  bucket.set(relativePath, { mtimeMs: stamp.mtimeMs, size: stamp.size, ino: stamp.ino, derived })
  while (bucket.size > INDEX_FILE_CAP) {
    bucket.delete(bucket.keys().next().value)
  }
}

/**
 * Drop one file's cached projection, after a write to it has succeeded.
 *
 * ## 为什么写侧要显式失效，而不是只靠时间戳
 *
 * 见 {@link projectionIndex} 上方的实测：Windows 的 last-write time 是**延迟更新**的，
 * 同长度原地重写在同一个刷新窗口内 `mtimeMs` 与 `size` 都不变。原子替换（本包
 * `atomicWriteText` 的写法）虽然会换掉文件索引从而被时间戳发现，但"发现"的前提是
 * 下一次读盘时真的去 `statSync`。写侧显式失效把这件事变成**不需要推理**的：写成功的那一刻
 * 这条记录就没了，之后无论谁来读都会重新解析。
 *
 * 它**不是**授权：失效只影响派生数据，`resolveProjectFile` / `resolveInsideSubRoot` /
 * 重解析点拒绝照旧每次调用都跑。
 *
 * @param {string} root - project root.
 * @param {string} relativePath - the written file's project-root-relative path.
 * @returns {number} how many entries were dropped (0 or 1).
 */
export function invalidateProjectFile(root, relativePath) {
  const key = indexKeyOf(relativePath)
  if (key === '') return 0
  const bucket = projectionIndex.get(rootKeyOf(root))
  if (bucket === undefined) return 0
  const dropped = bucket.delete(key) ? 1 : 0
  projectionCounters.invalidations += dropped
  return dropped
}

/**
 * Drop every cached projection for one project root.
 *
 * For a write that cannot name a single file — a directory rename, an import that
 * rewrote a whole volume, a plan that applied many edits at once.
 *
 * @param {string} root - project root.
 * @returns {number} how many entries were dropped.
 */
export function invalidateProjectIndex(root) {
  const rootKey = rootKeyOf(root)
  const dropped = projectionIndex.get(rootKey)?.size ?? 0
  projectionIndex.delete(rootKey)
  projectionCounters.invalidations += dropped
  return dropped
}

/**
 * Drop every cached projection, for every root.
 *
 * Exists because a test and a benchmark both need a defined cold state, and
 * because "the cache is wrong and I cannot tell why" needs an escape hatch that
 * is one call wide. It is not on any product path.
 *
 * @returns {number} how many entries were dropped.
 */
export function resetProjectionIndex() {
  let dropped = 0
  for (const bucket of projectionIndex.values()) dropped += bucket.size
  projectionIndex.clear()
  projectionCounters.invalidations += dropped
  return dropped
}

/**
 * Frontmatter keys a chapter card may use to name its committed prose file.
 *
 * An explicit pointer is the strongest evidence available for the card ↔ prose
 * link, so it is tried before any inferred match (audit B16).
 */
const CARD_PROSE_KEYS = Object.freeze(['committed_file', 'main_file', 'prose_file', 'source_file'])

/**
 * @typedef {object} ProjectManifest
 * @property {string} projectId - stable identifier derived from the absolute root.
 * @property {string} title - display title (the root directory name unless a
 *   `project/` object declares one).
 * @property {string} root - absolute project root.
 * @property {string} contractVersion - declared `contract_version`, or `''`.
 * @property {string} currentPhase - declared `current_phase`, or `''`.
 * @property {string} lastCompletedPhase - declared `last_completed_phase`, or `''`.
 * @property {Record<string, boolean>} present - which of `story-bible` / `main` /
 *   `memory` / `.novel-runtime` exist.
 * @property {string[]} issues - blocking findings, each a stable code plus text.
 * @property {string} scannedAt - ISO timestamp of this scan.
 */

/**
 * @typedef {object} ProjectCapabilities
 * @property {boolean} canRead - always true once a manifest exists.
 * @property {boolean} canEditSettings - `story-bible/` exists and is writable-shaped.
 * @property {boolean} canWriteProse - the project root exists (prose targets `main/`).
 * @property {boolean} canGenerate - false until a model connection is configured;
 *   generation, not reading, is what a missing connection blocks.
 * @property {string[]} notes - Chinese explanations for anything unavailable.
 */

/**
 * Stable project id: a short digest of the absolute root path.
 *
 * The design document requires an identifier that survives renaming the work,
 * so it is derived from the location rather than the title.
 *
 * @param {string} root - absolute project root.
 * @returns {string} stable id.
 */
export function projectIdOf(root) {
  const normalized = resolve(root).toLowerCase().split(sep).join('/')
  let hash = 0x811c9dc5
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `proj-${hash.toString(16).padStart(8, '0')}`
}

/**
 * Whether a directory holds a novel project.
 *
 * A project is recognised by any of the three authoritative directories, so a
 * settings-only work (no prose yet) and a prose-only work (settings imported
 * later) are both discovered.
 *
 * The markers are probed **after** the root boundary check (audit H03): the
 * probes themselves are `existsSync(join(root, marker))`, which follows a
 * reparse point, so running them first would walk outside the project before
 * anyone decided whether that was allowed.
 *
 * @param {string} root - candidate directory.
 * @returns {boolean} whether the directory looks like a project.
 */
export function looksLikeProject(root) {
  const boundary = projectBoundaryCheck(root)
  if (boundary.ok !== true) return false
  return PROJECT_MARKERS.some((marker) => existsSync(join(boundary.root, marker)))
}

/**
 * The **only** way this module turns a project root plus a relative path into an
 * absolute target (audit H03/H06).
 *
 * Every read and every scan below goes through it. The reason is not stylistic:
 * `join(root, …)` followed by `readdirSync` follows a junction that was swapped in
 * after the bind, and there is no single call site where that is obvious. Routing
 * all of them through one function means the boundary is re-checked per operation
 * (the H06 strategy — see `lib/paths.js`'s `resolveProjectPathWithin` for why the
 * other two strategies were rejected) and there is exactly one place to audit.
 *
 * @param {string} root - project root.
 * @param {string} relativePath - project-root-relative path.
 * @param {keyof typeof OPERATION_LABELS|string} [operation] - operation label key.
 * @param {{mustExist?: boolean}} [options] - `mustExist` requires the target to exist.
 * @returns {{ok: true, root: string, absolute: string, relative: string}|{ok: false, code: string, reason: string}} verdict.
 */
function resolveWithin(root, relativePath, operation = 'read', options = {}) {
  return resolveProjectPathWithin(root, relativePath, operation, options)
}

/**
 * Resolve a **directory** below the project root that a projection is about to scan.
 *
 * A missing directory is not an error: `listSettingObjects` on a work whose
 * `story-bible/` has not been created yet is an empty library, not a failure. What
 * *is* an error is a directory that resolves outside the project or through a
 * reparse point, and that is what this refuses.
 *
 * @param {string} root - project root.
 * @param {string} relativeDirectory - project-root-relative directory path.
 * @returns {{ok: true, absolute: string, root: string}|{ok: false, code: string, reason: string}} verdict.
 */
function resolveProjectDirectory(root, relativeDirectory) {
  const resolved = resolveWithin(root, relativeDirectory, 'read')
  if (resolved.ok !== true) return resolved
  return { ok: true, absolute: resolved.absolute, root: resolved.root }
}

/**
 * Resolve a **file** below the project root that a projection is about to read.
 *
 * @param {string} root - project root.
 * @param {string} relativePath - project-root-relative file path.
 * @param {{mustExist?: boolean}} [options] - `mustExist` requires the file to exist.
 * @returns {{ok: true, absolute: string, root: string}|{ok: false, code: string, reason: string}} verdict.
 */
function resolveProjectFile(root, relativePath, options = {}) {
  projectionCounters.filePathResolutions += 1
  const resolved = resolveWithin(root, relativePath, 'read', options)
  if (resolved.ok !== true) return resolved
  return { ok: true, absolute: resolved.absolute, root: resolved.root }
}

/**
 * Resolve one regular child yielded by an already validated directory scan.
 *
 * POSIX can safely skip the repeated parent walk because the final open uses
 * `O_NOFOLLOW`. Windows has no equivalent Node flag, so repeat the full boundary
 * check immediately before opening to preserve the previous junction checks.
 * @param {string} root - project root.
 * @param {string} directory - already validated directory.
 * @param {string} relativePath - project-relative child path.
 * @param {string} name - regular Dirent name.
 * @returns {string|null} safe absolute file path, or `null` if it no longer resolves inside the project.
 */
function resolveEnumeratedFile(root, directory, relativePath, name) {
  if (process.platform === 'win32') {
    const resolved = resolveProjectFile(root, relativePath)
    return resolved.ok === true ? resolved.absolute : null
  }
  return join(directory, name)
}

/**
 * List candidate project roots below a workspace directory.
 *
 * The scan is depth-limited and skips dependency/build directories, so pointing
 * it at a large workspace stays cheap.
 *
 * ## 预算在**遍历中**查询（审计 HOST-05）
 *
 * `options.budget` 是一个可选的 {@link ScanBudget}-形状的对象（`step()` / `expired()`），由
 * `src/host/workspace-grant.js` 提供。它在这里被查询两次：进入一个目录之前查 `expired()`，
 * 每走过一个目录项查 `step()`。
 *
 * 为什么必须下沉到这里而不是留在调用方：这个函数是**同步递归**的，调用方只能在它返回之后
 * 看到时钟。一个指向慢盘或网络盘的根会让单次 `readdirSync` 阻塞很久，而"返回之后再检查"
 * 对已经发生的阻塞毫无作用 —— 调用方在拿到答案之前，Host 一直是卡住的。
 *
 * 它做不到的是**中断**一个已经进入的系统调用：同步 `fs` 没有取消接口。所以这里的语义是
 * "不再发起新的调用"，这仍然把"深目录树 + 大量无效项目"这类放大情形变成有界的。
 *
 * @param {string} workspaceRoot - directory to scan.
 * @param {{maxDepth?: number, budget?: {step: () => boolean, expired: () => boolean}}} [options] - scan depth and an optional traversal budget.
 * @returns {string[]} absolute project roots, sorted.
 */
export function discoverProjects(workspaceRoot, options = {}) {
  const maxDepth = options.maxDepth ?? 3
  const budget = options.budget ?? null
  const found = []
  const visit = (dir, depth) => {
    if (depth > maxDepth) return
    // 进入目录之前查一次墙钟：一个目录自身可能是慢的（网络盘、休眠的机械盘），而
    // `readdirSync` 一旦开始就不可中断。
    if (budget !== null && budget.expired()) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (looksLikeProject(dir) && dir !== workspaceRoot) {
      found.push(dir)
      return
    }
    for (const entry of entries) {
      // 每走过一个条目问一次预算。它同时是墙钟检查与条目上限检查：两者都会让 `step()`
      // 返回 false，而这里的语义只有一个 —— "停下来"。
      if (budget !== null && !budget.step()) return
      if (!entry.isDirectory()) continue
      if (IGNORED_DIRECTORIES.has(entry.name)) continue
      if (entry.name.startsWith('.') && entry.name !== '.novel-runtime') continue
      visit(join(dir, entry.name), depth + 1)
    }
  }
  visit(resolve(workspaceRoot), 0)
  return found.sort()
}

/**
 * List the works under a workspace as **bindable records**.
 *
 * {@link discoverProjects} returns bare paths, which is right for a CLI that will
 * then inspect each one. A picker needs more: it must show a title, and it must
 * hand the binding service an identity the Host can re-derive. Inspecting every
 * candidate is the cost of that, and it is bounded by the discovery depth.
 *
 * A candidate that fails inspection is still listed, with its issues, rather than
 * dropped: a work whose `story-bible/` is mid-migration is exactly the one an
 * author needs to see.
 *
 * @param {string} workspaceRoot - directory to search.
 * @param {{maxDepth?: number}} [options] - discovery options.
 * @returns {object[]} one record per discovered work, sorted by root.
 */
export function listWorks(workspaceRoot, options = {}) {
  return discoverProjects(workspaceRoot, options).map((root) => {
    const manifest = inspectProject(root)
    return {
      projectId: manifest.projectId,
      root: manifest.root,
      title: manifest.title,
      phase: manifest.currentPhase,
      contractVersion: manifest.contractVersion,
      present: manifest.present,
      issues: manifest.issues,
    }
  })
}

/**
 * Read and validate one project root.
 *
 * Contract: a missing directory reports `PROJECT_NOT_FOUND`; a directory that
 * exists but holds none of the authoritative sub-directories reports
 * `PROJECT_INCOMPATIBLE`. Both are findings on the manifest, never exceptions,
 * because the workshop screen has to render the reason.
 *
 * @param {string} root - project root to inspect.
 * @returns {ProjectManifest} the manifest, with `issues` describing problems.
 */
export function inspectProject(root) {
  const absolute = resolve(root)
  const issues = []
  if (!existsSync(absolute) || !isDirectory(absolute)) {
    return {
      projectId: projectIdOf(absolute),
      title: basename(absolute),
      root: absolute,
      contractVersion: '',
      currentPhase: '',
      lastCompletedPhase: '',
      present: { storyBible: false, main: false, memory: false, runtime: false },
      issues: [`${PROJECT_NOT_FOUND}: 目录不存在或不是目录：${absolute}`],
      scannedAt: new Date().toISOString(),
    }
  }

  // 根目录被换成链接（或 `story-bible/` 等关键子目录被换成链接）时，这份清单本身就是
  // 不可信的：下面每一个 `existsSync`/`readJsonOrNull` 都会跟着链接走到项目之外。
  // 因此这里在**任何**探测之前先做一次边界判定，并把失败当作一条 finding 报出来，
  // 而不是抛异常 —— 本模块的契约是"读不了的作品被报告，而不是抛出去"。
  const boundary = projectBoundaryCheck(absolute)
  if (boundary.ok !== true) {
    return {
      projectId: projectIdOf(absolute),
      title: basename(absolute),
      root: absolute,
      contractVersion: '',
      currentPhase: '',
      lastCompletedPhase: '',
      present: { storyBible: false, main: false, memory: false, runtime: false },
      issues: [`${boundary.code}: ${boundary.reason}`],
      scannedAt: new Date().toISOString(),
    }
  }
  const trusted = boundary.root

  const present = {
    storyBible: existsSync(join(trusted, 'story-bible')),
    main: existsSync(join(trusted, 'main')),
    memory: existsSync(join(trusted, 'memory')),
    runtime: existsSync(join(trusted, '.novel-runtime')),
  }
  if (!present.storyBible && !present.main && !present.memory) {
    issues.push(`${PROJECT_INCOMPATIBLE}: 未找到 story-bible/、main/ 或 memory/，该目录不是小说作品根`)
  }
  if (present.storyBible && !existsSync(join(trusted, 'story-bible', '索引.md'))) {
    issues.push('INDEX_MISSING: story-bible/ 缺少入口文件 索引.md')
  }

  const progress = readProjectJsonOrNull(trusted, 'story-bible/_meta/建库进度.json') ?? {}
  return {
    projectId: projectIdOf(trusted),
    title: basename(trusted),
    root: trusted,
    contractVersion: String(progress.contract_version ?? ''),
    currentPhase: String(progress.current_phase ?? ''),
    lastCompletedPhase: String(progress.last_completed_phase ?? ''),
    present,
    issues,
    scannedAt: new Date().toISOString(),
  }
}

/**
 * Read one JSON file inside the project through the unified boundary helper.
 * @param {string} root - project root.
 * @param {string} relativePath - project-root-relative path.
 * @returns {unknown|null} parsed value, or `null` when it cannot be read or parsed.
 */
function readProjectJsonOrNull(root, relativePath) {
  const resolved = resolveProjectFile(root, relativePath)
  if (resolved.ok !== true) return null
  return readJsonOrNull(resolved.absolute)
}

/**
 * Capability report for one manifest.
 *
 * The design document is explicit that an unavailable model connection blocks
 * generation only: reading, editing settings and reading prose stay available.
 *
 * @param {ProjectManifest} manifest - manifest to describe.
 * @param {{modelConnected?: boolean}} [options] - deployment facts the caller owns.
 * @returns {ProjectCapabilities} capability report.
 */
export function capabilitiesOf(manifest, options = {}) {
  const notes = []
  const canRead = manifest.issues.every((issue) => !issue.startsWith(PROJECT_NOT_FOUND))
  if (!canRead) notes.push('目录不存在，无法读取。')
  if (!manifest.present.storyBible) notes.push('尚无 story-bible/，设定侧写入会先创建骨架。')
  if (!manifest.present.main) notes.push('尚无 main/，正文屏将显示为空。')
  if (!manifest.present.memory) notes.push('尚无 memory/，可创建空记忆骨架；空骨架不代表故事事件已经发生。')
  const modelConnected = options.modelConnected === true
  if (!modelConnected) notes.push('未连接模型：阅读、编辑与建库仍可用，只有生成类任务会被阻塞。')
  return {
    canRead,
    canEditSettings: canRead,
    canWriteProse: canRead,
    canGenerate: canRead && modelConnected,
    notes,
  }
}

/**
 * 从 manifest 的一行里取出「当前正文终点」那个**完整路径**（审计 DOMAIN-01）。
 *
 * ## 它修的是什么
 *
 * 上一版的正则逐字是 `^当前正文终点[：:]\s*([^\s（(]+)`，注释却写着「路径本身可能含空格，
 * 所以停在括号处而不是第一个空白」—— **正则和注释说的是两件事**：`[^\s（(]+` 恰好在
 * 第一个空白处停下。于是
 *
 * ```text
 * 当前正文终点：main/15_他 夺回的是一个人.md（第 15 章 · 单元 01 收束）
 * ```
 *
 * 解析出来的是 `main/15_他`，而章节号仍然是 15（`chapterNumberOf` 只看开头的数字），
 * 于是「游标指向的文件」是错的，`synced` 却可以是 `true`。**一个坏的路径配上正确的章节号，
 * 比一个读不出来的游标更危险**：它看起来是核对过的。
 *
 * ## 现在的取法：先取整行，再按约定的尾部说明分离
 *
 * 1. 取 `当前正文终点：` 之后的**整行**（不再是"到第一个空白为止"）。
 * 2. 从行尾剥掉约定形态的说明：`（第 N 章 · 单元 NN 收束）`、`(第 N 章)`、`【第 N 章】`，
 *    全角/半角括号都认。**只剥行尾那一处**：文件名自己可以含括号（`15_雪停（修订）.md`），
 *    在第一个括号处盲目截断会切掉真实文件名。
 * 3. 剩下的就是路径本身，其中可以有空格。
 *
 * 剥不掉约定说明时（例如作者手写成 `main/15_x.md 第 15 章`）不猜：把整行原样返回，
 * 由调用方的路径校验去判断它是不是一个现存文件 —— 一个读不出来的游标要报 `unverified`，
 * 而不是被"修"成一个看似合理的路径。
 *
 * @param {string} line - 「当前正文终点」那一行的原始文本。
 * @returns {string|null} 完整路径，或 `null`（该行没有值）。
 */
export function parseCursorPath(line) {
  const value = /^当前正文终点[：:]\s*(.*)$/u.exec(String(line ?? ''))?.[1]
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  // 约定说明：`（第 15 章 · 单元 01 收束）` / `(第 15 章)` / `【第 15 章】`。
  // `$` 锚定让它只吃**行尾**那一处 —— 文件名中间的括号不受影响。
  const withoutNote = trimmed.replace(/[（(【]\s*第\s*\d+\s*章[^）)】]*[）)】]\s*$/u, '').trim()
  const candidate = withoutNote === '' ? trimmed : withoutNote
  // 全/半角尾注之外的写法（`main/x.md 第 15 章`）不在这里猜：原样交出去，
  // 让路径校验说它不是一个现存文件。见上面注释。
  return candidate
}

/**
 * Parse a chapter number out of a `main/` filename.
 *
 * Accepts the shapes the skill produces (`12_章名.md`, `第12章.md`, `12.md`) and
 * returns `null` when no leading number exists, so an unnumbered file is not
 * silently ordered as chapter 0.
 *
 * @param {string} fileName - file name, with or without the extension.
 * @returns {number|null} the chapter number, or `null`.
 */
export function chapterNumberOf(fileName) {
  const stem = fileName.replace(/\.md$/i, '')
  const direct = /^(\d+)/.exec(stem)
  if (direct !== null) return Number.parseInt(direct[1], 10)
  const bracketed = /^第\s*(\d+)\s*章/.exec(stem)
  if (bracketed !== null) return Number.parseInt(bracketed[1], 10)
  return null
}

/**
 * Count visible, non-whitespace characters in one Markdown document.
 *
 * The design document requires one fixed, reproducible word-count rule: strip
 * Markdown syntax, drop whitespace, count the rest. Advanced statistics that
 * include punctuation or model tokens are reported separately and are never
 * mixed into this number.
 *
 * @param {string} markdown - document text.
 * @returns {number} visible non-whitespace character count.
 */
export function countVisibleCharacters(markdown) {
  const stripped = markdown
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/[*_~]{1,3}/g, '')
  return [...stripped].filter((char) => !/\s/u.test(char)).length
}

/**
 * Resolve a chapter's display title.
 *
 * Order: the document's first level-one heading (what the skill writes), then the
 * filename with its leading chapter number stripped.
 *
 * @param {string} text - chapter text.
 * @param {string} fileName - file name inside `main/`.
 * @returns {string} the display title.
 */
function chapterTitleOf(text, fileName) {
  const heading = /^#\s+(.+)$/m.exec(text)
  if (heading !== null && heading[1].trim() !== '') return heading[1].trim()
  // Strip the `第 N 章` form **before** the bare-number prefix: `12_第 12 章 重复`
  // would otherwise lose the `12_` first and leave a stray `第 12 章`.
  const fromName = fileName
    .replace(/\.md$/i, '')
    .replace(/^第\s*\d+\s*章[_\-\s]*/, '')
    .replace(/^\d+[_\-\s]*/, '')
  return fromName === '' ? fileName : fromName
}

/**
 * Resolve a setting object's display title.
 *
 * Order: the frontmatter `title:` or `name:` key, then the document's first
 * level-one heading, then the file stem. The audit's B04 asks the setting list to
 * show a human-readable title rather than a full path, and most objects carry
 * neither `title` nor `name` — the heading is where the skill writes it.
 *
 * @param {string} text - the object's raw Markdown.
 * @param {string} relativePath - path below `story-bible/`.
 * @returns {string} the display title.
 */
export function settingTitleOf(text, relativePath) {
  const frontmatter = parseFrontmatter(text)
  for (const key of ['title', 'name']) {
    const value = frontmatter[key]
    if (value !== undefined && String(value).trim() !== '') return String(value).trim()
  }
  const heading = /^#\s+(.+)$/m.exec(text)
  if (heading !== null && heading[1].trim() !== '') return heading[1].trim()
  const stem = String(relativePath).split('/').pop().replace(/\.md$/i, '')
  return stem === '' ? String(relativePath) : stem
}

/**
 * List committed chapters from `main/`.
 *
 * Only `main/` is scanned: drafts live in `.novel-runtime/` and are read from
 * the authoring screen, so they can never inflate the committed chapter count.
 *
 * `chapterId` and `declaredNumber` are the **stable identity** a chapter card is
 * matched against, and they exist because a file name is not one. The audit's
 * B16 finding is that the outline matched cards to prose by a bare chapter
 * *number*, which is only unique inside one volume: volume 02's card `01-01`
 * and volume 01's card `01-01` both read as "chapter 1", so both were reported
 * as committed off a single `main/1_….md`. A declared identity is either present
 * or absent; when it is absent the outline says so instead of guessing.
 *
 * @param {string} root - project root.
 * @returns {{number: number|null, chapterId: string, declaredNumber: number|null,
 *   volume: string, fileName: string, title: string, characters: number, bytes: number}[]}
 *   chapters in numeric order; unnumbered files sort last by name.
 */
export function listCommittedChapters(root) {
  const mainDir = resolveProjectDirectory(root, 'main')
  if (mainDir.ok !== true) return []
  const rootKey = rootKeyOf(mainDir.root)
  const files = listDirectoryEntries(mainDir.absolute)
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => entry.name)
  return files
    .map((fileName) => {
      const relativePath = `main/${fileName}`
      // Dirent excludes symlinks, and POSIX O_NOFOLLOW protects the final path
      // component at open time. Windows lacks O_NOFOLLOW, so it repeats the
      // project boundary walk immediately before opening to preserve the old
      // parent-path recheck.
      const absolute = resolveEnumeratedFile(root, mainDir.absolute, relativePath, fileName)
      const number = chapterNumberOf(fileName)
      const derived = absolute === null ? null : indexedProjection(absolute, rootKey, relativePath, (text) => {
        const frontmatter = parseFrontmatter(text)
        return {
          // The card-side identity, if the prose declares one. This is the only
          // field that can survive two volumes numbering chapters independently.
          chapterId: String(frontmatter.chapter_id ?? frontmatter.id ?? ''),
          // The number the document itself claims, which is checked against the
          // file name rather than trusted: a mismatch is a real inconsistency and
          // the outline reports it instead of silently picking one.
          declaredNumber: chapterNumberOfFromHeading(text),
          volume: String(frontmatter.volume ?? ''),
          title: chapterTitleOf(text, fileName),
          characters: countVisibleCharacters(text),
          bytes: Buffer.byteLength(text, 'utf8'),
        }
      }) ?? {
        chapterId: '',
        declaredNumber: null,
        volume: '',
        title: chapterTitleOf('', fileName),
        characters: 0,
        bytes: 0,
      }
      // Field order is written out literally rather than spread. `JSON.stringify`
      // follows insertion order, and the wire shape must not shift just because
      // the values now arrive from two places.
      return {
        number,
        chapterId: derived.chapterId,
        declaredNumber: derived.declaredNumber,
        volume: derived.volume,
        fileName,
        title: derived.title,
        characters: derived.characters,
        bytes: derived.bytes,
      }
    })
    .sort((left, right) => {
      if (left.number !== null && right.number !== null) return left.number - right.number
      if (left.number !== null) return -1
      if (right.number !== null) return 1
      return left.fileName < right.fileName ? -1 : left.fileName > right.fileName ? 1 : 0
    })
}

/**
 * Read the chapter number a document declares in its first level-one heading.
 *
 * The skill writes `# 第 12 章 章名` in `main/` and `# 第 12 章 · 章名` on a
 * chapter card, so the same expression reads both. `null` means the document
 * declares no number, which is different from declaring zero.
 *
 * @param {string} text - document text.
 * @returns {number|null} the declared number, or `null`.
 */
export function chapterNumberOfFromHeading(text) {
  if (typeof text !== 'string') return null
  const heading = /^#\s+(.+)$/m.exec(text)
  if (heading === null) return null
  return chapterNumberOf(heading[1])
}

/**
 * Normalize a chapter title for equality comparison across the two sides.
 *
 * Prose writes `第 1 章 衣襟是别人理好的`; the card writes
 * `第 1 章 · 衣襟是别人理好的`. Stripping the chapter prefix and the separator
 * leaves the narrative title, which is what actually has to be equal. The
 * comparison is a *confirmation* of a declared number, never the primary key —
 * two chapters may legitimately share a title.
 *
 * @param {string} title - raw title.
 * @returns {string} the comparable title, lowercased and stripped of punctuation runs.
 */
export function normalizeChapterTitle(title) {
  return String(title ?? '')
    .replace(/^第\s*\d+\s*章[\s·:：、.,，—-]*/u, '')
    .replace(/[\s·:：、.,，—-]+/gu, '')
    .toLowerCase()
}

/**
 * Render one frontmatter value as a display string, or `''` when it is not a scalar.
 *
 * `String({})` yields `[object Object]`, which reads as a real value and hides the
 * fact that the key was a nested block. Returning `''` makes the caller fall
 * through to its own default instead.
 *
 * @param {unknown} value - a frontmatter value.
 * @returns {string} the scalar as a string, or `''`.
 */
function scalarString(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return ''
  return String(value)
}

/**
 * Read one integer field, accepting a number or a numeric string.
 * @param {Record<string, unknown>} frontmatter - parsed frontmatter.
 * @param {string} key - field name.
 * @returns {number|null} the integer, or `null`.
 */
function integerField(frontmatter, key) {
  const value = frontmatter[key]
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10)
  return null
}

/**
 * Read one volume's outline nodes: volume → units → chapter cards.
 *
 * Structure comes from the directory layout the skill actually writes
 * (`volumes/<volume>/卷纲.md`, `单元/NN.md`, `章节/NN-MM.md`), and every node's
 * identity comes from its frontmatter where present. The audit's **B13** finding
 * was that chapter cards were pushed into a flat `units` array with a
 * file-name-derived number, so a unit could not be expanded and `10` sorted
 * before `2` in a name-ordered listing. Units are real nodes here, and every
 * numeric ordering is numeric.
 *
 * Cards whose `parent_unit_id` names no unit in the same volume are collected in
 * the volume's `unassigned` list rather than being dropped: a card the author
 * wrote but the index cannot place is exactly the thing they need to see.
 *
 * @param {string} root - project root.
 * @returns {{volumes: object[], chapterCards: number}} volume nodes and the card total.
 */
export function readVolumeIndex(root) {
  const volumes = []
  let cardCount = 0
  const volumesDir = resolveProjectDirectory(root, 'story-bible/volumes')
  if (volumesDir.ok !== true) return { volumes, chapterCards: 0 }

  for (const volumeName of listDirectoryNames(volumesDir.absolute)) {
    const volumeBase = `story-bible/volumes/${volumeName}`
    const volumeDir = resolveProjectDirectory(root, volumeBase)
    if (volumeDir.ok !== true) continue
    if (!isDirectory(volumeDir.absolute)) continue
    const outlineFile = resolveProjectFile(root, `${volumeBase}/${VOLUME_OUTLINE_FILE}`)
    const outlineText = outlineFile.ok === true ? (readTextOrNull(outlineFile.absolute) ?? '') : ''
    // The rich parser, not the flat map: chapter numbers are numbers here, and
    // nested blocks are preserved rather than dropped (audit B13).
    const outlineFrontmatter = parseObjectFrontmatter(outlineText)

    const units = []
    const unitsByKey = new Map()
    const unitsBase = `${volumeBase}/${UNIT_DIRECTORY}`
    const unitsDir = resolveProjectDirectory(root, unitsBase)
    if (unitsDir.ok === true) {
      for (const fileName of sortByNumericStem(listDirectoryNames(unitsDir.absolute), /\.md$/i)) {
        const unitFile = resolveProjectFile(root, `${unitsBase}/${fileName}`)
        const text = unitFile.ok === true ? (readTextOrNull(unitFile.absolute) ?? '') : ''
        const frontmatter = parseObjectFrontmatter(text)
        const stem = fileName.replace(/\.md$/i, '')
        const node = {
          kind: 'unit',
          id: scalarString(frontmatter.id) || scalarString(frontmatter.episode_id) || `${volumeName}/${stem}`,
          episodeId: scalarString(frontmatter.episode_id),
          number: chapterNumberOf(stem),
          title: nodeTitleOf(frontmatter, text, stem),
          planState: scalarString(frontmatter.status) || 'unknown',
          sourcePath: `story-bible/volumes/${volumeName}/${UNIT_DIRECTORY}/${fileName}`,
          chapters: [],
        }
        units.push(node)
        // A card may address its unit by either identity the skill writes.
        unitsByKey.set(node.id, node)
        if (node.episodeId !== '') unitsByKey.set(node.episodeId, node)
      }
    }

    const unassigned = []
    const cards = []
    const chaptersBase = `${volumeBase}/${CHAPTER_CARD_DIRECTORY}`
    const chaptersDir = resolveProjectDirectory(root, chaptersBase)
    if (chaptersDir.ok === true) {
      for (const fileName of listDirectoryNames(chaptersDir.absolute)) {
        if (!fileName.toLowerCase().endsWith('.md')) continue
        const cardFile = resolveProjectFile(root, `${chaptersBase}/${fileName}`)
        const text = cardFile.ok === true ? (readTextOrNull(cardFile.absolute) ?? '') : ''
        const frontmatter = parseObjectFrontmatter(text)
        const stem = fileName.replace(/\.md$/i, '')
        const parts = /^(\d+)-(\d+)$/.exec(stem)
        const heading = /^#\s+(.+)$/m.exec(text)
        cardCount += 1
        cards.push({
          kind: 'chapter',
          id: scalarString(frontmatter.chapter_id) || scalarString(frontmatter.id) || `${volumeName}/${stem}`,
          // The number the card itself declares. For volume 01 unit 02 the card
          // reads `第 16 章`, so this is the project-wide chapter number and it
          // comes from the setting side — which is the only authority for it.
          declaredNumber: integerField(frontmatter, 'chapter_number') ?? chapterNumberOfFromHeading(text),
          title: nodeTitleOf(frontmatter, text, stem),
          planState: scalarString(frontmatter.status) || 'unknown',
          unitNumber: parts === null ? null : Number.parseInt(parts[1], 10),
          chapterInUnit: parts === null ? null : Number.parseInt(parts[2], 10),
          parentUnitId: scalarString(frontmatter.parent_unit_id),
          sourcePath: `story-bible/volumes/${volumeName}/${CHAPTER_CARD_DIRECTORY}/${fileName}`,
          heading: heading === null ? '' : heading[1].trim(),
          // Filled by {@link linkCommittedProse}; `planned` is the honest default
          // until a link is proven.
          proseStatus: 'planned',
          committedFile: null,
          committedChapterId: '',
          // The strongest evidence a card can carry: an explicit pointer to the
          // prose file it is the plan for.
          explicitProse: explicitProsePointer(frontmatter),
        })
      }
    }

    // Sort cards numerically by (unit, chapter-in-unit), then by declared number,
    // then by name, so `10-01` never precedes `2-01`.
    cards.sort((left, right) => compareCardOrder(left, right))
    for (const card of cards) {
      const unit = card.parentUnitId === '' ? undefined : unitsByKey.get(card.parentUnitId)
      if (unit === undefined) {
        unassigned.push(card)
        continue
      }
      unit.chapters.push(card)
    }

    volumes.push({
      kind: 'volume',
      // The directory name stays the id: it is what a session, a URL and the
      // volume filter already carry, and changing it would break the filter.
      id: volumeName,
      declaredId: scalarString(outlineFrontmatter.id),
      title: nodeTitleOf(outlineFrontmatter, outlineText, volumeName),
      planState: scalarString(outlineFrontmatter.status),
      status: outlineFile.ok === true && existsSync(outlineFile.absolute) ? 'outlined' : 'planned',
      sourcePath: `story-bible/volumes/${volumeName}`,
      units,
      unassigned,
    })
  }
  return { volumes, chapterCards: cardCount }
}

/**
 * Order two chapter cards by unit, then chapter-in-unit, then declared number, then name.
 * @param {object} left - a card node.
 * @param {object} right - a card node.
 * @returns {number} comparator result.
 */
function compareCardOrder(left, right) {
  const pairs = [
    [left.unitNumber, right.unitNumber],
    [left.chapterInUnit, right.chapterInUnit],
    [left.declaredNumber, right.declaredNumber],
  ]
  for (const [a, b] of pairs) {
    if (a !== null && b !== null && a !== b) return a - b
    if (a !== null && b === null) return -1
    if (a === null && b !== null) return 1
  }
  return left.sourcePath < right.sourcePath ? -1 : left.sourcePath > right.sourcePath ? 1 : 0
}

/**
 * Match committed prose to chapter cards by declared identity.
 *
 * The audit's **B16** finding: the outline built one global set of committed
 * chapter *numbers* and marked every card whose file name carried one of those
 * numbers, so a same-numbered card in a later volume was reported as committed
 * off another volume's prose. Matching by number across volumes is not a
 * conservative approximation of the truth; it is a wrong answer that the author
 * cannot see.
 *
 * Rules, applied per committed chapter and in this order:
 *
 * 1. the card names the prose file explicitly (`committed_file` / `main_file` /
 *    …), which is the strongest evidence available;
 * 2. the card declares a project-wide chapter number that equals the chapter's
 *    own number, **and** the two titles agree once the `第 N 章` prefix is
 *    stripped — a number alone is not enough, because a copy-pasted card in a
 *    later volume would otherwise claim it;
 * 3. the card's stable id appears in the prose's own frontmatter.
 *
 * A chapter claimed by exactly one card marks that card `committed`. A chapter
 * claimed by more than one card marks **every** claimant `ambiguous` and is
 * reported, and a chapter no card claims is reported as unattributed. Neither
 * ambiguity nor a missing claim is allowed to look like success.
 *
 * The converse is enforced too: a card that has already claimed one file is not
 * offered to a second one, so a card cannot quietly absorb an extra prose file
 * and leave it out of `unattributed`.
 *
 * @param {{number: number|null, chapterId: string, declaredNumber: number|null, fileName: string, title: string}[]} chapters - committed prose.
 * @param {object[]} volumes - volume nodes from {@link readVolumeIndex}.
 * @returns {{ambiguous: object[], unattributed: object[]}} the findings.
 */
export function linkCommittedProse(chapters, volumes) {
  const cards = []
  for (const volume of volumes) {
    for (const unit of volume.units) {
      for (const card of unit.chapters) cards.push({ card, volume })
    }
    for (const card of volume.unassigned) cards.push({ card, volume })
  }

  // Claim index: committed chapter file name → the cards claiming it.
  /** @type {Map<string, {card: object, volume: object}[]>} */
  const claims = new Map()
  // One card is the plan for **one** chapter, so a card that has already claimed
  // a file must not claim a second one. Without this set, a card whose declared
  // number and title matched two committed files (two `main/` files that both
  // read `# 第 1 章 …`, say `01_a.md` and `001_a.md`) claimed both: each file then
  // had exactly one claimant, so **both** were marked `committed`, the second file
  // never appeared in `unattributedChapters`, and `card.committedFile` was
  // whichever file happened to be walked last. The author was shown one card
  // pointing at one file while a second file silently rode along with it.
  const claimedCards = new Set()
  const claim = (fileName, entry) => {
    claimedCards.add(entry.card)
    const list = claims.get(fileName)
    if (list === undefined) claims.set(fileName, [entry])
    else list.push(entry)
  }

  // Rule 1: an explicit pointer from the card to the prose file.
  const byFileName = new Map(chapters.map((chapter) => [chapter.fileName, chapter]))
  for (const entry of cards) {
    const pointer = entry.card.explicitProse
    if (pointer === null) continue
    const target = byFileName.get(pointer)
    if (target === undefined) continue
    claim(target.fileName, entry)
  }

  // Rule 2: declared number plus agreeing title.
  const claimedOnce = new Set()
  for (const [fileName] of claims) claimedOnce.add(fileName)
  for (const chapter of chapters) {
    if (claimedOnce.has(chapter.fileName)) continue
    const wanted = chapter.declaredNumber ?? chapter.number
    if (wanted === null) continue
    const wantedTitle = normalizeChapterTitle(chapter.title)
    for (const entry of cards) {
      if (claimedCards.has(entry.card)) continue
      if (entry.card.declaredNumber === null || entry.card.declaredNumber !== wanted) continue
      if (wantedTitle !== '' && normalizeChapterTitle(entry.card.title) !== wantedTitle) continue
      claim(chapter.fileName, entry)
    }
  }

  // Rule 3: the card's stable id appears in the prose frontmatter.
  for (const chapter of chapters) {
    if (claimedOnce.has(chapter.fileName) && claims.has(chapter.fileName)) continue
    if (chapter.chapterId === '') continue
    for (const entry of cards) {
      if (claimedCards.has(entry.card)) continue
      if (entry.card.id !== chapter.chapterId) continue
      claim(chapter.fileName, entry)
    }
  }

  const ambiguous = []
  const claimedFiles = new Set()
  for (const [fileName, entries] of claims) {
    claimedFiles.add(fileName)
    const chapter = byFileName.get(fileName)
    if (entries.length === 1) {
      entries[0].card.proseStatus = 'committed'
      entries[0].card.committedFile = fileName
      entries[0].card.committedChapterId = chapter === undefined ? '' : chapter.chapterId
      continue
    }
    for (const entry of entries) {
      entry.card.proseStatus = 'ambiguous'
      entry.card.committedFile = null
    }
    ambiguous.push({
      code: OUTLINE_AMBIGUOUS_CHAPTER,
      fileName,
      chapterNumber: chapter === undefined ? null : chapter.number,
      // The claimants are named so the author can go and fix the duplicate
      // rather than being told "something is ambiguous".
      claimants: entries.map((entry) => ({
        volumeId: entry.volume.id,
        cardId: entry.card.id,
        sourcePath: entry.card.sourcePath,
      })),
      reason: `第 ${chapter === undefined ? '?' : chapter.number} 章正文被 ${entries.length} 张章节卡同时认领：${entries.map((entry) => entry.card.id).join('、')}；在解决之前不标记任何一张为已提交`,
    })
  }

  const unattributed = chapters
    .filter((chapter) => !claimedFiles.has(chapter.fileName))
    .map((chapter) => ({
      fileName: chapter.fileName,
      chapterNumber: chapter.number,
      reason: `main/${chapter.fileName} 没有被任何章节卡认领：可能是自由写作、外部导入，或章节卡的声明与正文不一致`,
    }))

  return { ambiguous, unattributed }
}

/**
 * Read a card's explicit pointer to its committed prose file, if it declares one.
 *
 * This is the strongest evidence for the card ↔ prose link, so it is tried before
 * any inferred match. The value may be a bare file name, a `main/…` relative path
 * or an absolute-looking path; only the last segment is used, because the pointer
 * is a *claim* about which file, not a path the card gets to choose.
 *
 * @param {Record<string, unknown>} frontmatter - the card's parsed frontmatter.
 * @returns {string|null} the bare `main/` file name, or `null`.
 */
function explicitProsePointer(frontmatter) {
  for (const key of CARD_PROSE_KEYS) {
    const value = scalarString(frontmatter[key]).trim()
    if (value === '') continue
    const name = value.replace(/\\/g, '/').split('/').pop()
    if (name !== '') return name
  }
  return null
}

/**
 * Build the outline projection: work → volumes → units → chapter cards.
 *
 * Chapter cards are reported as `proseStatus`, never as committed prose, and the
 * status is only ever `committed` when a specific card has been linked to a
 * specific file in `main/`. Unlinked, ambiguous and unattributed links are all
 * reported as findings rather than folded into a count.
 *
 * @param {string} root - project root.
 * @returns {{volumes: object[], chapterCards: number, committedChapters: number,
 *   ambiguousChapters: object[], unattributedChapters: object[]}} outline projection.
 */
export function buildOutline(root) {
  const chapters = listCommittedChapters(root)
  const index = readVolumeIndex(root)
  const links = linkCommittedProse(chapters, index.volumes)
  return {
    volumes: index.volumes,
    chapterCards: index.chapterCards,
    committedChapters: chapters.length,
    ambiguousChapters: links.ambiguous,
    unattributedChapters: links.unattributed,
  }
}

/**
 * Count the chapter cards in one volume node, including unplaced cards.
 * @param {object} volume - volume node.
 * @returns {number} the card count.
 */
export function countVolumeCards(volume) {
  const assigned = volume.units.reduce((sum, unit) => sum + unit.chapters.length, 0)
  return assigned + volume.unassigned.length
}

/**
 * Count the committed cards in one volume node.
 * @param {object} volume - volume node.
 * @returns {number} the committed card count.
 */
export function countVolumeCommitted(volume) {
  const assigned = volume.units.reduce(
    (sum, unit) => sum + unit.chapters.filter((card) => card.proseStatus === 'committed').length,
    0,
  )
  return assigned + volume.unassigned.filter((card) => card.proseStatus === 'committed').length
}

/**
 * List a directory's entry names, sorted, or `[]` when it cannot be read.
 * @param {string} directory - directory path.
 * @returns {string[]} entry names.
 */
function listDirectoryNames(directory) {
  projectionCounters.directoryScans += 1
  try {
    return readdirSync(directory).sort()
  } catch {
    return []
  }
}

/**
 * Read a directory's entries, or `[]` when it is not a directory that can be listed.
 *
 * `existsSync` answers "is something there", not "is this a directory I can list":
 * a **file** named `main`, `memory` or `characters` passes it, and the following
 * `readdirSync` then throws `ENOTDIR` out of the whole projection. That matters
 * because every one of these projections is rendered by a screen, and this
 * module's own contract is that an unreadable project is *reported* as a finding
 * rather than thrown — {@link inspectProject} says so in as many words. The rest
 * of the module already reads directories this way (`listDirectoryNames`,
 * `readVolumeIndex`'s `isDirectory` guard, `readBranchState`'s `try`); these three
 * call sites were the ones that did not.
 *
 * The `try` also closes the window between "the entry exists" and "the entry can
 * be listed", in which a concurrent writer can delete or replace it (TOCTOU).
 *
 * @param {string} directory - directory path.
 * @returns {import('node:fs').Dirent[]} entries, or `[]` when unreadable.
 */
function listDirectoryEntries(directory) {
  projectionCounters.directoryScans += 1
  try {
    return readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * Order file names by their leading integer, then by name.
 *
 * Plain string sorting puts `10` before `2`, which is how a unit list ends up
 * showing unit 10 before unit 2 (audit B13).
 * @param {string[]} names - entry names.
 * @param {RegExp} [filter] - pattern an entry must match to be kept.
 * @returns {string[]} sorted names.
 */
function sortByNumericStem(names, filter) {
  const kept = filter === undefined ? [...names] : names.filter((name) => filter.test(name))
  return kept.sort((left, right) => {
    const a = chapterNumberOf(left.replace(/\.md$/i, ''))
    const b = chapterNumberOf(right.replace(/\.md$/i, ''))
    if (a !== null && b !== null && a !== b) return a - b
    if (a !== null && b === null) return -1
    if (a === null && b !== null) return 1
    return left < right ? -1 : left > right ? 1 : 0
  })
}

/**
 * Whether a path names a directory.
 * @param {string} path - path to test.
 * @returns {boolean} whether it is a directory.
 */
function isDirectory(path) {
  projectionCounters.stats += 1
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve a node's display title: declared `title`, then `name`, then the first
 * level-one heading, then the file stem.
 *
 * The heading fallback strips a leading `第 N 章` / `第 N 单元` and its separator,
 * because the skill writes chapter cards as `# 第 1 章 · 衣襟是别人理好的` and the
 * number is already shown in its own column. Keeping it would print the chapter
 * number twice on every row and would make the card's title disagree with the
 * committed chapter's title, which is what the link rule compares.
 *
 * @param {Record<string, unknown>} frontmatter - parsed frontmatter.
 * @param {string} text - document text.
 * @param {string} stem - fallback stem.
 * @returns {string} the display title.
 */
function nodeTitleOf(frontmatter, text, stem) {
  for (const key of ['title', 'name']) {
    const value = scalarString(frontmatter[key]).trim()
    if (value !== '') return value
  }
  const heading = /^#\s+(.+)$/m.exec(text)
  if (heading !== null) {
    const raw = heading[1].trim()
    const stripped = raw.replace(/^第\s*[\d一二三四五六七八九十百零]+\s*(章|单元|巻|卷)[\s·:：、.,，—-]*/u, '').trim()
    if (stripped !== '') return stripped
    if (raw !== '') return raw
  }
  return stem
}

/**
 * The page size a catalogue uses when the caller names none.
 *
 * Chosen so a first screen is immediate even on a thousand-chapter work, while
 * staying large enough that ordinary works arrive in one page.
 */
export const DEFAULT_PAGE_SIZE = 200

/** The largest page a caller may ask for, so one request cannot pull a whole book. */
export const MAX_PAGE_SIZE = 1000

/**
 * Slice a list for one page, with an opaque cursor.
 *
 * The audit's **B08** finding: the interface hard-sliced at 60/200/300 with no way
 * to reach the rest, so chapter 61 and setting 301 were simply unreachable. A
 * cursor fixes that without exposing an offset the client could misuse as an index
 * into data it never received.
 *
 * The cursor is the next start index, base64url-encoded so it reads as a token
 * rather than a number a caller might do arithmetic on. A malformed cursor is
 * rejected rather than silently treated as zero: resuming from the wrong place
 * would show the author a plausible but wrong page.
 *
 * @param {unknown[]} items - the full list.
 * @param {{limit?: unknown, cursor?: unknown}} [options] - page request.
 * @returns {{ok: true, items: unknown[], total: number, nextCursor: string|null}|{ok: false, code: string, reason: string}} the page.
 */
export function paginate(items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const requested = Number(options.limit)
  const limit = Number.isInteger(requested) && requested > 0
    ? Math.min(requested, MAX_PAGE_SIZE)
    : DEFAULT_PAGE_SIZE
  let start = 0
  if (options.cursor !== undefined && options.cursor !== null && options.cursor !== '') {
    if (typeof options.cursor !== 'string') {
      return { ok: false, code: 'CURSOR_INVALID', reason: '游标必须是字符串' }
    }
    let decoded
    try {
      decoded = Buffer.from(options.cursor, 'base64url').toString('utf8')
    } catch {
      return { ok: false, code: 'CURSOR_INVALID', reason: `游标无法解码：${options.cursor}` }
    }
    if (!/^\d+$/.test(decoded)) {
      return { ok: false, code: 'CURSOR_INVALID', reason: `游标格式非法：${options.cursor}` }
    }
    start = Number.parseInt(decoded, 10)
    if (start > list.length) {
      return { ok: false, code: 'CURSOR_OUT_OF_RANGE', reason: `游标超出范围：${start} > ${list.length}` }
    }
  }
  const page = list.slice(start, start + limit)
  const next = start + page.length
  return {
    ok: true,
    items: page,
    total: list.length,
    nextCursor: next < list.length ? Buffer.from(String(next), 'utf8').toString('base64url') : null,
  }
}

/**
 * Walk `story-bible/` and return every **authored** Markdown object with its relative path.
 *
 * Registry and provenance roots (`_meta`, `_sources`) and derived/migration areas
 * are excluded through {@link isNonAuthoritativeSettingPath}: they are read *by* the
 * pipeline, but counting `_meta/索引.md` as a setting overstates the library and
 * listing `_sources/作者确认/…` invites the author to edit an archive. They stay
 * reachable in the diagnostic view instead.
 *
 * @param {string} root - project root.
 * @returns {{path: string, type: string, text: string}[]} object files.
 */
export function listSettingObjects(root) {
  // 这条目录扫描以前是 `join(root, 'story-bible')` + 递归 `readdirSync`（审计 H03 点名），
  // 也就是说它是整份文件里唯一一条完全不经过边界函数的读取路径。现在它和其余读取一样
  // 走统一助手：根与 `story-bible/` 都必须先通过复核，之后每一个文件再单独解析一次。
  const bibleRoot = resolveProjectDirectory(root, 'story-bible')
  if (bibleRoot.ok !== true) return []
  const out = []
  // 顶层用 `story-bible` 本身，子层拼成 `story-bible/<相对路径>`：空字符串不是合法相对路径
  // （`resolveAndValidateProjectPath` 会以 `PATH_INVALID` 拒绝），所以这里不能靠"空前缀"
  // 表示根。
  const visit = (relative) => {
    const directory = resolveProjectDirectory(root, relative === '' ? 'story-bible' : `story-bible/${relative}`)
    if (directory.ok !== true) return
    let entries
    try {
      entries = readdirSync(directory.absolute, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue
        if (isNonAuthoritativeSettingPath(child)) continue
        visit(child)
        continue
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
      if (isNonAuthoritativeSettingPath(child)) continue
      const file = resolveProjectFile(root, `story-bible/${child}`)
      if (file.ok !== true) continue
      const type = child.includes('/') ? child.slice(0, child.indexOf('/')) : 'root'
      out.push({ path: child, type, text: readTextOrNull(file.absolute) ?? '' })
    }
  }
  visit('')
  return out.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

/**
 * Build the character projection for one volume.
 *
 * Identity is aggregated by `entity_id` and current-volume state is shown per
 * `id + volume`; a later volume's planned state never overwrites the current
 * volume's entry.
 *
 * @param {string} root - project root.
 * @param {string} [volume] - volume token, for example `volume-01`; omitted reads every volume.
 * @returns {object[]} character entries.
 */
export function listCharacters(root, volume) {
  const charactersDir = resolveProjectDirectory(root, 'story-bible/characters')
  if (charactersDir.ok !== true) return []
  if (!isDirectory(charactersDir.absolute)) return []
  const rootKey = rootKeyOf(charactersDir.root)
  // One read of the illustration registry for the whole roster.
  const portraitIndex = readIllustrationRecords(root)
  const entries = []
  for (const entry of listDirectoryEntries(charactersDir.absolute)) {
    if (entry.isDirectory()) {
      if (volume !== undefined && entry.name !== volume) continue
      const directory = resolveProjectDirectory(root, `story-bible/characters/${entry.name}`)
      if (directory.ok !== true) continue
      for (const fileEntry of listDirectoryEntries(directory.absolute)) {
        if (!fileEntry.isFile()) continue
        const file = fileEntry.name
        if (!file.toLowerCase().endsWith('.md')) continue
        // `directory` is already boundary-checked and a regular Dirent cannot be
        // a symlink. Resolve the directory once, then use its contained children
        // directly instead of rewalking the same parent chain for every card.
        const relativePath = `story-bible/characters/${entry.name}/${file}`
        const absolute = resolveEnumeratedFile(root, directory.absolute, relativePath, file)
        entries.push(readCharacter(
          root,
          absolute,
          `${entry.name}/${file}`,
          portraitIndex,
          rootKey,
        ))
      }
      continue
    }
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
    if (volume !== undefined) continue
    const relativePath = `story-bible/characters/${entry.name}`
    const absolute = resolveEnumeratedFile(root, charactersDir.absolute, relativePath, entry.name)
    entries.push(readCharacter(root, absolute, entry.name, portraitIndex, rootKey))
  }
  return entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

/**
 * Read one character object into its projection.
 *
 * @param {string} root - project root, needed to resolve the portrait record.
 * @param {string} fullPath - absolute file path.
 * @param {string} relativePath - path below `story-bible/characters/`.
 * @param {object|null} [portraitIndex] - the record index, loaded once per roster query.
 * @returns {object} character entry.
 */
function readCharacter(root, fullPath, relativePath, portraitIndex = null, rootKey = null) {
  const stem = relativePath.replace(/\.md$/i, '')
  const projectPath = `story-bible/characters/${relativePath}`
  // `rootKey === null` means the caller did not ask for indexing; the read path
  // then runs unconditionally, exactly as it did before the index existed.
  const derived = fullPath === null
    ? {
      id: stem,
      entityId: null,
      name: displayNameOf({}, '', stem),
      type: 'character',
      volume: null,
      planState: 'unknown',
      adoption: null,
    }
    : rootKey === null
    ? (() => {
      const text = readTextOrNull(fullPath) ?? ''
      const frontmatter = parseFrontmatter(text)
      return {
        id: String(frontmatter.id ?? stem),
        entityId: frontmatter.entity_id === undefined ? null : String(frontmatter.entity_id),
        // The skill writes the display name as the document's first heading; only
        // some objects also carry a `name:` key. Falling back to the filename would
        // show `volume-01/CHAR-上官琉璃-V01`, which is an identifier, not a name.
        name: displayNameOf(frontmatter, text, stem),
        type: String(frontmatter.type ?? 'character'),
        volume: frontmatter.volume === undefined ? null : String(frontmatter.volume),
        planState: String(frontmatter.status ?? 'unknown'),
        adoption: frontmatter.adoption === undefined ? null : String(frontmatter.adoption),
      }
    })()
    : indexedProjection(fullPath, rootKey, projectPath, (text) => {
      const frontmatter = parseFrontmatter(text)
      return {
        id: String(frontmatter.id ?? stem),
        entityId: frontmatter.entity_id === undefined ? null : String(frontmatter.entity_id),
        name: displayNameOf(frontmatter, text, stem),
        type: String(frontmatter.type ?? 'character'),
        volume: frontmatter.volume === undefined ? null : String(frontmatter.volume),
        planState: String(frontmatter.status ?? 'unknown'),
        adoption: frontmatter.adoption === undefined ? null : String(frontmatter.adoption),
      }
    }) ?? {
      id: stem,
      entityId: null,
      name: displayNameOf({}, '', stem),
      type: 'character',
      volume: null,
      planState: 'unknown',
      adoption: null,
    }
  return {
    id: derived.id,
    entityId: derived.entityId,
    name: derived.name,
    type: derived.type,
    volume: derived.volume,
    // The portrait is **deliberately not cached** with the rest of the record.
    // It is not derived from this card: it depends on `story-bible/_meta/立绘记录.json`
    // and on whether the image it names still exists. Keying it under the card's
    // own mtime would serve a stale portrait whenever the record file was edited
    // and the card was not — the exact staleness `readPortraitBytes` exists to
    // refuse. Recomputing it per call keeps that dependency honest.
    //
    // The portrait is a **status object**, not a path (audit B07). The previous
    // `portrait: null` / `''` contract could not distinguish "no record", "the
    // author waived it" and "the record points at a file that is gone", so the
    // screen had to render all three the same way and could not say why. It also
    // invited the client to put a Host path straight into `<img src>`, which is
    // both a broken-image risk and a path the browser must never receive.
    portrait: resolvePortrait(root, derived.id, derived.volume, portraitIndex),
    planState: derived.planState,
    adoption: derived.adoption,
    sourcePath: projectPath,
  }
}

/**
 * Load `story-bible/_meta/立绘记录.json` into lookup maps.
 *
 * Both indexes are returned because a record may be bound to a specific volume
 * (`object_id` + `volume`) or, for a volume-independent character, carry a
 * volume that does not match the card being rendered. A volume-scoped lookup is
 * tried first so a later volume's illustration never stands in for the current
 * volume's, and the unscoped index is only a fallback.
 *
 * @param {string} root - project root.
 * @returns {{byVolume: Map<string, object>, byObject: Map<string, object>, reason: string}}
 *   the indexes and a reason when the record file could not be used.
 */
export function readIllustrationRecords(root) {
  const byVolume = new Map()
  const byObject = new Map()
  const file = resolveProjectFile(root, `story-bible/${ILLUSTRATION_RECORD_PATH}`)
  if (file.ok !== true) {
    return { byVolume, byObject, reason: '没有 story-bible/_meta/立绘记录.json，无法判断立绘状态' }
  }
  if (!existsSync(file.absolute)) {
    return { byVolume, byObject, reason: '没有 story-bible/_meta/立绘记录.json，无法判断立绘状态' }
  }
  const text = readTextOrNull(file.absolute)
  if (text === null) {
    return { byVolume, byObject, reason: 'story-bible/_meta/立绘记录.json 无法读取' }
  }
  let payload
  try {
    payload = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    return { byVolume, byObject, reason: `立绘记录不是合法 JSON：${error?.message ?? error}` }
  }
  const records = payload !== null && typeof payload === 'object' && Array.isArray(payload.records)
    ? payload.records
    : null
  if (records === null) {
    return { byVolume, byObject, reason: '立绘记录必须是含 records 数组的对象' }
  }
  for (const record of records) {
    if (record === null || typeof record !== 'object') continue
    const objectId = typeof record.object_id === 'string' ? record.object_id : ''
    if (objectId === '') continue
    const volume = typeof record.volume === 'string' ? record.volume : ''
    // A duplicate binding is not silently resolved by "last one wins": the first
    // record for a key is kept and the collision is reported by the caller that
    // needs it, because two records for one character is a data problem.
    if (volume !== '' && !byVolume.has(`${volume}:${objectId}`)) byVolume.set(`${volume}:${objectId}`, record)
    if (!byObject.has(objectId)) byObject.set(objectId, record)
  }
  return { byVolume, byObject, reason: '' }
}

/**
 * Resolve one character's portrait state against the illustration registry.
 *
 * Statuses, and what each one obliges the interface to do:
 *
 * - `ready` — a record names an image that exists inside the project and has an
 *   image extension. The screen may show it, and `verified` says whether the
 *   registry considers it reviewed.
 * - `waived` — the author explicitly waived the illustration. The screen shows
 *   an **empty frame**, and the waiver reason belongs in the detail pane, not
 *   inside the image box.
 * - `missing` — no record at all. Empty frame.
 * - `broken` — a record exists but its image is absent, unreadable, outside the
 *   project, or not an image. Empty frame plus a specific reason; never an
 *   `<img>` with a path that cannot load.
 *
 * @param {string} root - project root.
 * @param {string} objectId - the character object id.
 * @param {string|null} [volume] - the volume the card belongs to.
 * @returns {{status: string, state: string, verified: boolean, resourceId: string|null,
 *   sourcePath: string|null, waiverRef: string|null, imageDigest: string|null, reason: string}}
 *   the portrait projection.
 */
export function resolvePortrait(root, objectId, volume, index = null) {
  const empty = {
    status: 'missing',
    state: '',
    verified: false,
    resourceId: null,
    sourcePath: null,
    waiverRef: null,
    imageDigest: null,
    reason: '没有立绘记录：该角色尚未登记立绘状态',
  }
  if (typeof objectId !== 'string' || objectId === '') return empty
  // The record file is read once per roster query and threaded through, rather
  // than re-read for every character: the audit asks query cost to scale with the
  // size of the change, not with the size of the work.
  const loaded = index ?? readIllustrationRecords(root)
  const scoped = volume === null || volume === undefined ? undefined : loaded.byVolume.get(`${volume}:${objectId}`)
  const record = scoped ?? loaded.byObject.get(objectId)
  if (record === undefined) {
    return { ...empty, reason: loaded.reason === '' ? empty.reason : loaded.reason }
  }
  const state = typeof record.state === 'string' ? record.state : ''
  const recordVolume = typeof record.volume === 'string' ? record.volume : ''
  if (!ILLUSTRATION_STATES.includes(state)) {
    return {
      ...empty,
      status: 'broken',
      state,
      reason: `立绘记录的 state 不是已登记的状态（${state === '' ? '缺失' : state}）：无法判断这张图是否可用`,
    }
  }
  if (state === 'waived') {
    return {
      ...empty,
      status: 'waived',
      state,
      waiverRef: typeof record.waiver_ref === 'string' ? record.waiver_ref : null,
      reason: '作者已明确免生成立绘：图框保持空白，这是登记在案的处置，不是缺失',
    }
  }
  const image = typeof record.image === 'string' ? record.image.trim() : ''
  if (image === '') {
    return { ...empty, status: 'missing', state, reason: `立绘记录状态为 ${state}，但没有登记图片` }
  }
  // The image path is resolved and validated by the same boundary as every other
  // read: a record cannot point outside the project, and it cannot point through
  // a junction either.
  const relative = image.replace(/\\/g, '/').replace(/^\.\//, '')
  const resolved = resolveWithin(root, relative, 'read', { mustExist: true })
  if (resolved.ok !== true) {
    return {
      ...empty,
      status: 'broken',
      state,
      reason: `立绘记录指向的图片不可读（${resolved.code}）：${image}`,
    }
  }
  const extension = extname(resolved.absolute).toLowerCase()
  if (!PORTRAIT_EXTENSIONS.has(extension)) {
    return {
      ...empty,
      status: 'broken',
      state,
      reason: `立绘记录指向的文件不是可显示的图片类型（${extension === '' ? '无扩展名' : extension}）：${image}`,
    }
  }
  const imageDigest = typeof record.image_digest === 'string' ? record.image_digest : null
  return {
    status: 'ready',
    state,
    verified: state === 'verified',
    // Opaque and Host-resolvable: the browser gets a token, never a path it
    // could join or mutate into a different file.
    resourceId: portraitResourceId(recordVolume === '' ? volume ?? '' : recordVolume, objectId, imageDigest, image),
    sourcePath: `story-bible/${relative}`,
    waiverRef: null,
    imageDigest,
    reason: state === 'verified' ? '' : `立绘状态是 ${state}：图片可用，但尚未通过核验`,
  }
}

/**
 * Build the opaque token that stands for one portrait resource.
 *
 * The token names the **record**, not the file: it carries the volume, the
 * object id, a digest prefix and the record's own `image` value, and the Host
 * re-resolves it through the registry on every read. A forged token therefore
 * cannot reach a file no record points at, which is what makes it safe to hand
 * to a browser.
 *
 * The `image` value is carried because the digest is **not always there**:
 * `image_digest` is required only for the `generated` / `verified` / `stale` /
 * `needs-review` states (`schemas/illustration-records.schema.json`), so a
 * `ready` or `submitted` record that already names an image has no digest to
 * compare against. With only the digest in the token, such a record could be
 * repointed at a different image and the old token still served it — the exact
 * "a different image than the one the screen described" that
 * {@link readPortraitBytes} exists to refuse.
 *
 * @param {string} volume - volume token, or `''`.
 * @param {string} objectId - character object id.
 * @param {string|null} imageDigest - the record's image digest, if any.
 * @param {string} [imagePath] - the record's own `image` value, if any.
 * @returns {string} the resource token.
 */
export function portraitResourceId(volume, objectId, imageDigest, imagePath = '') {
  const payload = JSON.stringify({
    v: String(volume ?? ''),
    o: String(objectId ?? ''),
    d: typeof imageDigest === 'string' ? imageDigest.slice(0, 16) : '',
    b: typeof imagePath === 'string' ? imagePath : '',
  })
  return `il.${Buffer.from(payload, 'utf8').toString('base64url')}`
}

/**
 * Decode a portrait resource token back to its record coordinates.
 * @param {string} resourceId - the token.
 * @returns {{ok: true, volume: string, objectId: string, digestPrefix: string, imageBinding: string}|{ok: false, code: string, reason: string}} the coordinates or a rejection.
 */
export function parsePortraitResourceId(resourceId) {
  if (typeof resourceId !== 'string' || !resourceId.startsWith('il.')) {
    return { ok: false, code: 'MEDIA_RESOURCE_INVALID', reason: '资源标识格式非法：必须是本插件签发的立绘资源标识' }
  }
  let decoded
  try {
    decoded = Buffer.from(resourceId.slice(3), 'base64url').toString('utf8')
  } catch {
    return { ok: false, code: 'MEDIA_RESOURCE_INVALID', reason: `资源标识无法解码：${resourceId}` }
  }
  let payload
  try {
    payload = JSON.parse(decoded)
  } catch {
    return { ok: false, code: 'MEDIA_RESOURCE_INVALID', reason: `资源标识内容非法：${resourceId}` }
  }
  if (payload === null || typeof payload !== 'object' || typeof payload.o !== 'string' || payload.o === '') {
    return { ok: false, code: 'MEDIA_RESOURCE_INVALID', reason: `资源标识缺少角色标识：${resourceId}` }
  }
  return {
    ok: true,
    volume: typeof payload.v === 'string' ? payload.v : '',
    objectId: payload.o,
    digestPrefix: typeof payload.d === 'string' ? payload.d : '',
    // Absent on a token minted before the binding existed: `''`, which no record
    // can match, so such a token is refused as stale and the screen re-reads.
    imageBinding: typeof payload.b === 'string' ? payload.b : '',
  }
}

/**
 * Read the bytes behind a portrait resource token.
 *
 * This is the only channel that hands image data to the browser, and it is
 * deliberately a **lookup**, not a path read: the token is decoded, the
 * illustration registry is consulted again, the resulting file is re-validated
 * against the project boundary, and only then are bytes returned. A token whose
 * record has since changed is refused as stale rather than serving a different
 * image than the one the screen described.
 *
 * @param {string} root - project root (the bound work, chosen by the Host).
 * @param {string} resourceId - token from {@link resolvePortrait}.
 * @param {{maxBytes?: number}} [options] - size ceiling.
 * @returns {{ok: true, mime: string, bytes: number, base64: string, sourcePath: string}|{ok: false, code: string, reason: string}} the payload or a rejection.
 */
export function readPortraitBytes(root, resourceId, options = {}) {
  const maxBytes = Number.isInteger(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 8 * 1024 * 1024
  const parsed = parsePortraitResourceId(resourceId)
  if (parsed.ok !== true) return parsed
  const index = readIllustrationRecords(root)
  const scoped = parsed.volume === '' ? undefined : index.byVolume.get(`${parsed.volume}:${parsed.objectId}`)
  const record = scoped ?? index.byObject.get(parsed.objectId)
  if (record === undefined) {
    return { ok: false, code: 'MEDIA_RESOURCE_MISSING', reason: `资源标识指向的角色 ${parsed.objectId} 没有立绘记录` }
  }
  const imageDigest = typeof record.image_digest === 'string' ? record.image_digest : ''
  // Symmetric, not "only when the token has a prefix": a token minted without a
  // digest against a record that has since gained or changed one is exactly the
  // change this check exists to catch.
  if (parsed.digestPrefix !== imageDigest.slice(0, 16)) {
    return {
      ok: false,
      code: 'MEDIA_RESOURCE_STALE',
      reason: '立绘记录自界面读取后已经改变：请重新加载角色页，不要显示与描述不符的图片',
    }
  }
  const image = typeof record.image === 'string' ? record.image.trim() : ''
  if (image === '') {
    return { ok: false, code: 'MEDIA_RESOURCE_MISSING', reason: `立绘记录没有登记图片：${parsed.objectId}` }
  }
  // The record must still name the same file. This is the only half of the
  // staleness contract that works for a record carrying no `image_digest`.
  if (parsed.imageBinding !== image) {
    return {
      ok: false,
      code: 'MEDIA_RESOURCE_STALE',
      reason: '立绘记录指向的图片自界面读取后已经改变：请重新加载角色页，不要显示与描述不符的图片',
    }
  }
  const relative = image.replace(/\\/g, '/').replace(/^\.\//, '')
  const resolved = resolveWithin(root, relative, 'read', { mustExist: true })
  if (resolved.ok !== true) {
    return { ok: false, code: resolved.code ?? 'MEDIA_RESOURCE_INVALID', reason: resolved.reason }
  }
  const extension = extname(resolved.absolute).toLowerCase()
  const mime = PORTRAIT_MIME[extension]
  if (mime === undefined) {
    return { ok: false, code: 'MEDIA_TYPE_UNSUPPORTED', reason: `不是可显示的图片类型：${extension}` }
  }
  let payload
  try {
    payload = readFileSync(resolved.absolute)
  } catch (error) {
    return { ok: false, code: 'MEDIA_READ_FAILED', reason: `图片读取失败：${error?.message ?? error}` }
  }
  if (payload.byteLength > maxBytes) {
    return {
      ok: false,
      code: 'MEDIA_TOO_LARGE',
      reason: `图片 ${payload.byteLength} 字节超过上限 ${maxBytes} 字节；请压缩后再上传`,
    }
  }
  return {
    ok: true,
    mime,
    bytes: payload.byteLength,
    base64: payload.toString('base64'),
    sourcePath: `story-bible/${relative}`,
  }
}

/**
 * Resolve a character's display name.
 *
 * Order: an explicit `name:` frontmatter key, then the document's first
 * level-one heading (what the skill writes), then the filename stem with its
 * `CHAR-` prefix and volume suffix stripped.
 *
 * @param {Record<string, string>} frontmatter - parsed frontmatter fields.
 * @param {string} text - full document text.
 * @param {string} stem - path stem, used as the last resort.
 * @returns {string} the display name.
 */
function displayNameOf(frontmatter, text, stem) {
  if (frontmatter.name !== undefined && String(frontmatter.name).trim() !== '') {
    return String(frontmatter.name)
  }
  const heading = /^#\s+(.+)$/m.exec(text)
  if (heading !== null && heading[1].trim() !== '') return heading[1].trim()
  return stem.split('/').pop().replace(/^CHAR-/, '').replace(/-V\d+$/, '')
}

/**
 * Parse the frontmatter block of one Markdown document into a rich map.
 *
 * This is the projection's real parser: it delegates to the domain reader in
 * `runtime/frontmatter.js`, which handles nested sections, inline mappings and
 * inline arrays with the same value semantics the validation kernel uses. The
 * audit's **B13** finding was that this service carried its own simplified
 * reader that skipped every indented line, so a card whose `activation:` block
 * was written as a nested mapping reported no `keywords` and no `always_on` —
 * the projection and the kernel then disagreed about the same file.
 *
 * Scalars come back as `string` / `number` / `boolean`, nested sections as
 * objects, inline lists as arrays. Nothing is coerced to a string here: callers
 * that want a display string do the coercion at the point of use.
 *
 * @param {string} text - document text.
 * @returns {Record<string, unknown>} parsed fields; `{}` when there is no block.
 */
export function parseObjectFrontmatter(text) {
  if (typeof text !== 'string' || text === '') return {}
  // Counted on the branch that actually parses: an empty document returns before
  // this line, and counting it would report a parse that never ran.
  projectionCounters.parses += 1
  return parseDomainFrontmatter(text)
}

/**
 * Parse the frontmatter block of one Markdown document into a flat string map.
 *
 * The flat map is the convenience view kept for the many call sites that read a
 * single scalar (`title`, `volume`, `status`). Values that are not scalars —
 * nested sections and inline containers — are **omitted** rather than stringified,
 * because `String({...})` produces `[object Object]` and that silently reads as
 * a real value. Callers that need the nested structure use
 * {@link parseObjectFrontmatter}.
 *
 * @param {string} text - document text.
 * @returns {Record<string, string>} flat field map of scalar values.
 */
export function parseFrontmatter(text) {
  const fields = parseObjectFrontmatter(text)
  /** @type {Record<string, string>} */
  const flat = {}
  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'object') continue
    flat[key] = String(value)
  }
  return flat
}

/**
 * Summarize one project for the main screen.
 *
 * Planning progress, committed prose and memory synchronization are reported
 * separately and never averaged into one number.
 *
 * @param {string} root - project root.
 * @returns {object} main-screen projection.
 */
export function summarizeProject(root) {
  const manifest = inspectProject(root)
  const chapters = listCommittedChapters(root)
  const outline = buildOutline(root)
  const characters = listCharacters(root)
  const settings = listSettingObjects(root)
  const memoryDir = resolveProjectDirectory(root, 'memory')
  const memoryFiles = memoryDir.ok === true
    ? listDirectoryEntries(memoryDir.absolute).filter((entry) => entry.isFile()).length
    : 0
  const memory = readMemoryProjection(root, memoryFiles, chapters)
  const proseCharacters = chapters.reduce((sum, item) => sum + item.characters, 0)
  return {
    manifest,
    planning: {
      phase: manifest.currentPhase,
      lastCompletedPhase: manifest.lastCompletedPhase,
      contractVersion: manifest.contractVersion,
    },
    prose: {
      committedChapters: chapters.length,
      characters: proseCharacters,
      // The **newest numbered** chapter, not the last entry in list order: see
      // {@link newestNumberedChapter} for why the two differ.
      latestChapter: newestNumberedChapter(chapters)
        ?? (chapters.length === 0 ? null : chapters[chapters.length - 1]),
    },
    memory,
    outline: { volumes: outline.volumes.length, chapterCards: outline.chapterCards },
    library: { settings: settings.length, characters: characters.length },
    nextStep: nextStepOf(manifest, chapters, outline, memory),
  }
}

/**
 * The newest committed chapter that actually declares a chapter number.
 *
 * {@link listCommittedChapters} sorts **unnumbered files last** — an unnumbered
 * file is not a chapter in any orderable sense, so putting it first would be
 * worse. But "last in list order" and "the newest chapter" are then two different
 * things, and every consumer here read the list's tail as if they were the same.
 * A work whose `main/` holds `01_开篇.md` plus a `作者后记.md` therefore reported
 * the afterword as 「最新已提交正文」, and — because that file declares no number
 * — the memory projection compared a real cursor against `null`, declared the
 * work unsynchronised, and printed 「最新已提交正文是第 null 章」.
 *
 * @param {{number: number|null}[]} chapters - committed chapters, in list order.
 * @returns {object|null} the newest numbered chapter, or `null` when none is numbered.
 */
function newestNumberedChapter(chapters) {
  for (let index = chapters.length - 1; index >= 0; index -= 1) {
    if (chapters[index].number !== null) return chapters[index]
  }
  return null
}

/**
 * Read the memory layer's own sync state.
 *
 * The audit's **B09** finding: the summary counted memory *files* and reported
 * `present` from the directory's existence, which cannot distinguish "the memory
 * layer tracks the prose" from "there are some files in `memory/`". The screen
 * then showed 「上一章已提交，可以准备下一章」 for a work whose memory had never
 * been synchronised — the exact advice the design document forbids.
 *
 * The authority is `memory/manifest.md`, which the maker domain writes. Two of its
 * lines matter:
 *
 * ```text
 * 当前正文终点：main/15_他夺回的是一个人.md（第 15 章 · 单元 01 收束）
 * 记忆健康状态：正文已保存，memory 已同步
 * ```
 *
 * The cursor is compared against the newest committed chapter: only an exact
 * match counts as synchronised. Anything else — a stale cursor, a missing
 * manifest, an unreadable file — reports a **specific** reason rather than a
 * confident `false`, because "we could not read the sync state" and "the sync
 * state says we are behind" call for different actions from the author.
 *
 * "The newest committed chapter" means the newest **numbered** one
 * ({@link newestNumberedChapter}), and the reason text never renders a `null`
 * number: the comparison operand used to be the list tail, whose `number` is
 * `null` for any unnumbered file in `main/`.
 *
 * @param {string} root - project root.
 * @param {number} fileCount - number of files directly under `memory/`.
 * @param {{number: number|null, fileName: string}[]} chapters - committed chapters.
 * @returns {object} the memory projection.
 */
export function readMemoryProjection(root, fileCount, chapters) {
  const manifestFile = resolveProjectFile(root, 'memory/manifest.md')
  const memoryDir = resolveProjectDirectory(root, 'memory')
  const present = memoryDir.ok === true && existsSync(memoryDir.absolute)
  const newest = newestNumberedChapter(chapters)
  if (manifestFile.ok !== true || !existsSync(manifestFile.absolute)) {
    return {
      present,
      fileCount,
      cursor: null,
      synchronizedThrough: null,
      synced: false,
      // A missing manifest is *unverified*, not "behind": the author may have a
      // memory layer this build cannot read.
      status: 'unverified',
      reason: 'memory/manifest.md 不存在：无法核对记忆同步位置，不能据此认为正文与记忆一致',
    }
  }
  const text = readTextOrNull(manifestFile.absolute)
  if (text === null) {
    return {
      present: true,
      fileCount,
      cursor: null,
      synchronizedThrough: null,
      synced: false,
      status: 'unverified',
      reason: 'memory/manifest.md 无法读取：无法核对记忆同步位置',
    }
  }
  // The line reads `当前正文终点：main/15_他夺回的是一个人.md（第 15 章 · 单元 01 收束）`.
  //
  // **先取整行，再剥离行尾的章节说明**（审计 DOMAIN-01）。上一版的正则 `[^\s（(]+` 在第一个
  // 空白处就断了，于是含空格的真实文件名被截成 `main/15_他` —— 而章节号仍然解析得出 15，
  // `synced` 因此可以是 `true`。一个错的路径配一个对的章节号，比读不出来更危险。
  const cursorLine = /^当前正文终点[：:].*$/mu.exec(text)?.[0] ?? null
  const cursorFile = cursorLine === null ? null : parseCursorPath(cursorLine)
  const healthMatch = /^记忆健康状态[：:]\s*(.+)$/m.exec(text)
  const health = healthMatch === null ? '' : healthMatch[1].trim()
  if (cursorFile === null) {
    return {
      present: true,
      fileCount,
      cursor: null,
      synchronizedThrough: null,
      synced: false,
      status: 'unverified',
      reason: 'memory/manifest.md 未记录「当前正文终点」：无法核对同步位置',
    }
  }
  // `chapterNumberOf` reads a bare file name; the manifest records a project
  // relative path (`main/15_…md`), so drop the directory first.
  const cursorChapter = chapterNumberOf(cursorFile.split('/').pop())
  // -------------------------------------------------------------------------
  // 定位游标指向的那份正文（审计 DOMAIN-01 第 3、4 条）
  // -------------------------------------------------------------------------
  //
  // 两件事必须真的做到，而不只是"章节号对得上"：
  //
  // 1. **以项目根解析 `main/...`。** `src/runtime/commit.js:593-598` 写入的是
  //    `main/${sourceName}`，也就是**项目相对路径** —— 相对 memory 目录解析会指向一个
  //    不存在的 `memory/main/...`，而那种错误在只比较章节号时永远暴露不出来。
  // 2. **校验文件存在性。** 文件不在（被改名、被删、只是笔误）时结论是 `unverified`，
  //    不是 `behind`：作者需要知道的是"我核对不了"，而不是"你落后了"。
  //
  // 路径本身走**已有的安全解析器**（`resolveWithin` 的 read 模式）：它同时做词法规范化与
  // reparse 解析，因此 `main/../../x.md` 这类逃逸不会被当成一个合法游标。
  const cursorResolved = resolveProjectFile(root, cursorFile, { mustExist: true })
  const cursorExists = cursorResolved.ok === true
  const matchesNewest = newest !== null && cursorChapter !== null && cursorChapter === newest.number
  const healthSaysSynced = health.includes('已同步')
  // `newest` is `null` for two different states — "no prose at all" and "prose
  // that declares no chapter number" — and they call for different sentences. The
  // previous template interpolated `newest.number` directly, so the second state
  // printed the literal `null` at the author.
  const newestNumberLabel = newest !== null
    ? String(newest.number)
    : (chapters.length === 0 ? '?' : '未编号')
  const newestFileLabel = newest !== null
    ? newest.fileName
    : (chapters.length === 0 ? '无' : chapters[chapters.length - 1].fileName)
  // 游标指向的文件读不出来时，整条结论降级为 `unverified`：**章节号相等不再足以声称同步**。
  if (!cursorExists) {
    return {
      present: true,
      fileCount,
      cursor: { fileName: cursorFile, chapterNumber: cursorChapter, resolved: false },
      synchronizedThrough: cursorChapter,
      synced: false,
      status: 'unverified',
      health,
      reason: `memory/manifest.md 记录的正文终点「${cursorFile}」在作品里找不到（第 ${cursorChapter ?? '?'} 章）：无法核对同步位置。最新已提交正文是第 ${newestNumberLabel} 章（${newestFileLabel}）。`,
    }
  }
  const synced = matchesNewest && healthSaysSynced
  return {
    present: true,
    fileCount,
    cursor: { fileName: cursorFile, chapterNumber: cursorChapter, resolved: true },
    synchronizedThrough: cursorChapter,
    synced,
    status: synced ? 'synced' : 'behind',
    health,
    reason: synced
      ? ''
      : `记忆同步到第 ${cursorChapter ?? '?'} 章（${cursorFile}），最新已提交正文是第 ${newestNumberLabel} 章（${newestFileLabel}）`,
  }
}

/**
 * Read one setting object by its project-relative path.
 *
 * Contract: the path must resolve inside `story-bible/` **after** lexical
 * normalisation *and* reparse-point resolution, and must not be a registry,
 * provenance or history file. The returned record keeps the raw Markdown
 * alongside the parsed frontmatter, because the design document makes the
 * original text authoritative and requires unknown frontmatter keys and custom
 * sections to survive.
 *
 * Why the sub-root check is separate from `resolveInsideProject`: that function
 * answers "is this inside the project", so `story-bible/../memory/x.md`
 * normalises to a legal project path and passes. A setting query needs the
 * stricter question, and only `resolveInsideSubRoot` also rejects a junction
 * inside `story-bible/` that points outside it.
 *
 * @param {string} root - project root.
 * @param {string} relativePath - path below `story-bible/`, for example `world/volume-01/WB-X.md`.
 * @returns {{ok: true, object: object}|{ok: false, code: string, reason: string}} the object or a rejection.
 */
export function getSetting(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return { ok: false, code: 'SETTING_PATH_REQUIRED', reason: '缺少设定对象路径' }
  }
  const relative = relativePath.split('\\').join('/')
  if (!relative.startsWith('story-bible/')) {
    return { ok: false, code: 'SETTING_OUTSIDE_STORY_BIBLE', reason: `设定对象必须在 story-bible/ 下：${relative}` }
  }
  const resolved = resolveInsideSubRoot(root, relative, 'story-bible', { mustExist: true })
  if (resolved.ok !== true) {
    return {
      ok: false,
      code: resolved.code === PATH_OUTSIDE_ROOT || resolved.code === PATH_ESCAPE || resolved.code === PATH_REPARSE
        ? 'SETTING_OUTSIDE_STORY_BIBLE'
        : resolved.code,
      reason: resolved.reason,
    }
  }
  const inner = resolved.relative.replace(/^story-bible\//, '')
  if (isNonAuthoritativeSettingPath(inner)) {
    return {
      ok: false,
      code: 'SETTING_NOT_AUTHORITATIVE',
      reason: `该路径属于登记表、来源归档或历史区，不是可编辑的设定对象：${relative}`,
    }
  }
  const text = readTextOrNull(resolved.absolute)
  if (text === null) {
    // "Exists but cannot be read" is a third state, and it is not "empty". The
    // `?? ''` that used to sit here turned a locked, permission-denied or
    // not-a-file target into `ok: true` with zero characters and empty
    // frontmatter — the setting editor then opened an object that looked blank
    // and would have written that blankness back over the author's text. The
    // module already treats an unreadable `memory/manifest.md` as `unverified`
    // with a reason instead of as an empty memory layer; the same rule applies here.
    return {
      ok: false,
      code: 'SETTING_UNREADABLE',
      reason: `设定对象存在但无法作为文本读取（可能被其他程序占用、权限不足，或该路径是一个目录）：${relative}`,
    }
  }
  const segments = inner.split('/')
  return {
    ok: true,
    object: {
      path: relative,
      type: segments.length > 1 ? segments[0] : 'root',
      frontmatter: parseFrontmatter(text),
      text,
      characters: countVisibleCharacters(text),
      // Unknown frontmatter keys and custom sections are preserved verbatim in
      // `text`; the screen renders them under 「其他设定」 rather than dropping them.
      modifiedAt: statMtimeOrNull(resolved.absolute),
    },
  }
}

/**
 * Read one character object by its id, preferring the requested volume.
 *
 * Identity is aggregated by `entity_id`; a later volume's planned state must not
 * overwrite the current volume's entry, so when `volume` is given only that
 * volume's directory is searched.
 *
 * @param {string} root - project root.
 * @param {string} id - object id or entity id to match.
 * @param {string} [volume] - volume token to restrict the search to.
 * @returns {{ok: true, character: object}|{ok: false, code: string, reason: string}} the character or a rejection.
 */
export function getCharacter(root, id, volume) {
  if (typeof id !== 'string' || id.trim() === '') {
    return { ok: false, code: 'CHARACTER_ID_REQUIRED', reason: '缺少角色 id' }
  }
  const candidates = listCharacters(root, volume === undefined ? undefined : volume)
  const match = candidates.find((item) => item.id === id || item.entityId === id)
  if (match === undefined) {
    const scope = volume === undefined ? '全部卷' : volume
    return { ok: false, code: 'CHARACTER_MISSING', reason: `未找到角色 ${id}（范围：${scope}）` }
  }
  return { ok: true, character: match }
}

const CHARACTER_FACTS_PATH = 'memory/roles/dynamic.md'
const CHARACTER_FACT_LABELS = new Map(
  Object.entries(CHARACTER_STATE_FIELDS).map(([key, label]) => [label, key]),
)

/**
 * Read the latest complete dynamic-state append for one stable character identity.
 *
 * The file path is deliberately fixed. `entityId` is preferred; old cards without
 * one use only their object `id`, normalized with the same suffix rule as the
 * writer. Display names never participate in matching.
 *
 * @param {string} root - project root.
 * @param {{id?: string, entityId?: string|null}} identity - roster character identity.
 * @returns {{status: string, entityId: string, sourcePath: string, fields: object[], evidence: string, objectId: string, code: string, reason: string}} facts projection.
 */
export function readCharacterFacts(root, identity = {}) {
  const explicitEntityId = typeof identity?.entityId === 'string' ? identity.entityId.trim() : ''
  const entityId = stableEntityId(explicitEntityId || identity?.id || '')
  const result = (status, code = '', reason = '', fields = [], evidence = '', objectId = '') => ({
    status, entityId, sourcePath: CHARACTER_FACTS_PATH, fields, evidence, objectId, code, reason,
  })
  if (!entityId) {
    return result('unavailable', 'CHARACTER_FACTS_ID_MISSING', '角色没有可用于关联事实的稳定 ID')
  }
  if (typeof root !== 'string' || root.trim() === '') {
    return result('unavailable', 'CHARACTER_FACTS_ROOT_REQUIRED', '缺少作品根目录')
  }

  const resolved = resolveInsideSubRoot(root, CHARACTER_FACTS_PATH, 'memory')
  if (resolved.ok !== true) {
    return result('unavailable', 'CHARACTER_FACTS_PATH_REJECTED', resolved.reason)
  }
  if (!existsSync(resolved.absolute)) return result('empty')

  const text = withRegularFileSync(resolved.absolute, ({ readText }) => readText())
  if (typeof text !== 'string') {
    return result('unavailable', 'CHARACTER_FACTS_UNREADABLE', 'memory/roles/dynamic.md 存在但无法作为普通文本文件读取')
  }

  const wantedHeading = `## ROLE-${entityId} 动态人物状态`
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const blocks = []
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trimEnd() !== wantedHeading) continue
    const blockLines = []
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (/^## ROLE-.+ 动态人物状态\s*$/u.test(lines[cursor])) break
      blockLines.push(lines[cursor])
    }
    blocks.push(blockLines)
  }
  if (blocks.length === 0) return result('empty')

  // Appends are ordered history. The newest block is the current assertion; if
  // it is malformed, an older complete block must not masquerade as current.
  const latest = blocks[blocks.length - 1]
  const values = new Map()
  const evidenceLines = []
  let objectId = ''
  let sawEvidence = false
  let sawObjectId = false
  let pendingLines = null
  for (let lineIndex = 0; lineIndex < latest.length; lineIndex += 1) {
    const line = latest[lineIndex]
    const match = /^-\s+([^：:]+)[：:](.*)$/u.exec(line)
    if (match === null) {
      if (pendingLines !== null) pendingLines.push(line)
      continue
    }
    const label = match[1].trim()
    const value = match[2].trim()
    const key = CHARACTER_FACT_LABELS.get(label)
    if (key !== undefined) {
      if (values.has(key)) {
        return result('unavailable', 'CHARACTER_FACTS_FIELD_DUPLICATE', `最新事实块重复字段「${label}」`)
      }
      pendingLines = [value]
      values.set(key, pendingLines)
    } else if (label === '证据') {
      if (sawEvidence) {
        return result('unavailable', 'CHARACTER_FACTS_FIELD_DUPLICATE', '最新事实块重复字段「证据」')
      }
      sawEvidence = true
      pendingLines = evidenceLines
      evidenceLines.push(value)
    } else if (label === '本卷对象'
      && sawEvidence
      && value !== entityId
      && stableEntityId(value) === entityId
      && latest.slice(lineIndex + 1).every((remaining) => remaining.trim() === '')) {
      if (sawObjectId) {
        return result('unavailable', 'CHARACTER_FACTS_FIELD_DUPLICATE', '最新事实块重复字段「本卷对象」')
      }
      sawObjectId = true
      objectId = value
      pendingLines = null
    } else if (pendingLines !== null) {
      // State values are interpolated verbatim by the writer. A continuation
      // line can itself look like a Markdown label, so unknown labels remain
      // part of the preceding value instead of being silently discarded. In
      // writer output the optional volume ID is after evidence; before then the
      // same label can be literal multiline field content.
      pendingLines.push(line)
    }
  }
  const evidence = evidenceLines.join('\n').trim()
  const fieldValues = new Map([...values].map(([key, parts]) => [key, parts.join('\n').trim()]))
  if (evidence === '') {
    return result('unavailable', 'CHARACTER_FACTS_EVIDENCE_MISSING', '最新事实块缺少非空正文证据')
  }
  const missing = Object.entries(CHARACTER_STATE_FIELDS)
    .filter(([key]) => !fieldValues.has(key) || fieldValues.get(key) === '')
  if (missing.length > 0) {
    return result(
      'unavailable',
      'CHARACTER_FACTS_FIELDS_MISSING',
      `最新事实块缺少字段：${missing.map(([, label]) => label).join('、')}`,
    )
  }
  const fields = Object.entries(CHARACTER_STATE_FIELDS).map(([key, label]) => ({
    key, label, value: fieldValues.get(key),
  }))
  return result('available', '', '', fields, evidence, objectId)
}

/**
 * Read the outline projection, optionally restricted to one volume.
 *
 * The volume filter must not change what the two chapter counts *mean*. The
 * audit's **B16** finding was that a filtered outline returned the project-wide
 * `committedChapters` alongside a volume-scoped card count, so the screen showed
 * "3 cards, 15 committed" for a volume with no prose in it at all. Both numbers
 * are now reported, each named for its scope, so a caller cannot read one as the
 * other.
 *
 * @param {string} root - project root.
 * @param {string} [volume] - volume token to keep.
 * @returns {object} the outline projection; `volumes` is filtered when `volume` is given.
 */
export function getOutline(root, volume) {
  const outline = buildOutline(root)
  if (volume === undefined) {
    return {
      ...outline,
      // Unfiltered, the two scopes coincide, and saying so explicitly keeps the
      // field list identical between the filtered and unfiltered shapes.
      committedChaptersInVolume: outline.committedChapters,
      committedChaptersTotal: outline.committedChapters,
      volume: null,
    }
  }
  const kept = outline.volumes.filter((item) => item.id === volume)
  const cards = kept.reduce((sum, item) => sum + countVolumeCards(item), 0)
  const committedInVolume = kept.reduce((sum, item) => sum + countVolumeCommitted(item), 0)
  const inVolume = new Set()
  for (const item of kept) {
    for (const unit of item.units) {
      for (const card of unit.chapters) if (card.committedFile !== null) inVolume.add(card.committedFile)
    }
    for (const card of item.unassigned) if (card.committedFile !== null) inVolume.add(card.committedFile)
  }
  return {
    volumes: kept,
    chapterCards: cards,
    // `committedChapters` keeps its old name but now means the **total**, which
    // is what its name always claimed; the two scoped fields are unambiguous.
    committedChapters: outline.committedChapters,
    committedChaptersInVolume: inVolume.size,
    committedChaptersTotal: outline.committedChapters,
    volume,
    ambiguousChapters: outline.ambiguousChapters,
    unattributedChapters: outline.unattributedChapters,
  }
}

/**
 * Read the modification time of a file, or `null` when it cannot be read.
 * @param {string} path - file path.
 * @returns {string|null} ISO timestamp, or `null`.
 */
function statMtimeOrNull(path) {
  try {
    return statSync(path).mtime.toISOString()
  } catch {
    return null
  }
}

/**
 * Decide the single most important next action.
 *
 * Priority follows the design document: unbound project → incompatible structure
 * → no settings library → incomplete volume outline → prepare the next chapter.
 * Reading and editing are never blocked by a missing model connection.
 *
 * @param {ProjectManifest} manifest - project manifest.
 * @param {{number: number|null}[]} chapters - committed chapters.
 * @param {{volumes: object[], chapterCards: number}} outline - outline projection.
 * @returns {{id: string, label: string, reason: string}} the recommended action.
 */
export function nextStepOf(manifest, chapters, outline, memory = null, extra = {}) {
  // Delegated rather than duplicated. The order **is** the specification (§4.1), and two
  // copies of an order is how one of them comes to be missing a step — which is exactly
  // what happened: this function answered four of the seven and never mentioned
  // 未完成事务 or 未完成交接条件. The rules live in `./next-actions.js` as a pure function
  // so the order can be tested by feeding each state in turn.
  const { primary } = nextActions({
    bound: true,
    manifest,
    chapters,
    outline,
    memory,
    jobs: extra.jobs ?? [],
    progress: extra.progress ?? null,
    gates: extra.gates ?? null,
  })
  return primary
}

/**
 * Resolve a caller-supplied path against a project root, refusing escapes.
 *
 * Contract: the resolved path must stay inside `root`; anything else reports
 * `PATH_REJECTED` rather than reading outside the work.
 *
 * @param {string} root - project root.
 * @param {string} relativePath - caller-supplied relative path.
 * @returns {{ok: true, path: string}|{ok: false, code: string, reason: string}} resolution result.
 */
/**
 * Resolve a caller-supplied relative path against the project root.
 *
 * Delegates to {@link resolveAndValidateProjectPath}, which rejects `..`
 * components, absolute paths and drive letters, and refuses a path whose
 * resolved parent escapes the root through a symlink or junction. The earlier
 * string-prefix check this replaces accepted `story-bible/../memory/x.md`,
 * because lexical normalisation makes it a legal path *inside* the project —
 * correct for "is this inside the work", wrong for "is this the object the
 * caller asked for". Callers that need the narrower question use
 * {@link resolveInsideSubRoot}.
 *
 * @param {string} root - project root.
 * @param {string} relativePath - caller-supplied relative path.
 * @returns {{ok: true, path: string}|{ok: false, code: string, reason: string}} resolution result.
 */
export function resolveInsideProject(root, relativePath) {
  const report = resolveWithin(root, relativePath, 'read')
  if (report.ok !== true) {
    return { ok: false, code: report.code ?? PATH_REJECTED, reason: report.reason }
  }
  return { ok: true, path: report.absolute }
}

/**
 * Read a UTF-8 text file, returning `null` when it cannot be read.
 * @param {string} path - file path.
 * @returns {string|null} contents, or `null`.
 */
function readTextOrNull(path) {
  // The single choke point for every content read in this module, which is what
  // makes `projectionCounters.fileOpens` a real count rather than a guess.
  projectionCounters.fileOpens += 1
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * Read a JSON file, returning `null` when it cannot be read or parsed.
 * @param {string} path - file path.
 * @returns {unknown|null} parsed value, or `null`.
 */
function readJsonOrNull(path) {
  const text = readTextOrNull(path)
  if (text === null) return null
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    return null
  }
}

/**
 * Read the branch layer's own state.
 *
 * The toolbar carried a 「当前分支」 cell that could never be filled: no Host
 * projection exposed a branch fact, so the client read `data.manifest.branch`,
 * a field that never exists, and printed 「未绑定」 forever. The cell is worth
 * keeping — branching is a real feature of the runtime
 * ({@link module:runtime/branches}) — but only if it reports something true.
 *
 * This reads `<root>/.novel-runtime/branches/*.json` and returns what is
 * actually on disk. `current` is the **most recently modified open branch**, and
 * `null` means "no open branch record exists", which the screen renders as
 * 「主线」. That is a statement about the work, not a placeholder: a project with
 * no branch record is being written on the formal mainline.
 *
 * @param {string} root - project root.
 * @returns {object} the branch projection.
 */
export function readBranchState(root) {
  const directory = resolveProjectDirectory(root, '.novel-runtime/branches')
  if (directory.ok !== true || !existsSync(directory.absolute)) {
    return { present: false, count: 0, open: 0, current: null, branches: [] }
  }
  let names
  try {
    names = readdirSync(directory.absolute).filter((name) => name.endsWith('.json'))
  } catch {
    return { present: true, count: 0, open: 0, current: null, branches: [], reason: '分支目录无法读取' }
  }
  const records = []
  for (const name of names) {
    const file = resolveProjectFile(root, `.novel-runtime/branches/${name}`)
    if (file.ok !== true) continue
    const path = file.absolute
    const record = readJsonOrNull(path)
    if (record === null || typeof record !== 'object') continue
    let modified = 0
    try {
      modified = statSync(path).mtimeMs
    } catch {
      modified = 0
    }
    records.push({
      id: typeof record.branch_id === 'string' && record.branch_id !== '' ? record.branch_id : name.slice(0, -'.json'.length),
      status: typeof record.status === 'string' ? record.status : 'unknown',
      baseRef: typeof record.base_ref === 'string' ? record.base_ref : '',
      candidateId: typeof record.candidate_id === 'string' ? record.candidate_id : '',
      modified,
    })
  }
  records.sort((left, right) => right.modified - left.modified || left.id.localeCompare(right.id))
  const openRecords = records.filter((record) => record.status === 'open')
  return {
    present: true,
    count: records.length,
    open: openRecords.length,
    current: openRecords.length === 0 ? null : openRecords[0].id,
    branches: records.map((record) => ({
      id: record.id,
      status: record.status,
      baseRef: record.baseRef,
      candidateId: record.candidateId,
    })),
  }
}

/** Exported so callers can name the directories this service treats as data. */
export { OBJECT_DIRECTORIES, PROJECT_MARKERS, IGNORED_DIRECTORIES, dirname, chapterTitleOf }
