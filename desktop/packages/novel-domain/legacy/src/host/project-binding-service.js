/**
 * Session-to-project binding for the workshop.
 *
 * The audit's **B03** finding: screens passed `root` themselves, and an empty
 * root fell through to the Host's working directory. That means the interface
 * could show, and later write to, a work the author never opened — and two
 * sessions could not hold two different works at once.
 *
 * The fix is a binding layer with three rules:
 *
 * 1. A session is bound to a **projectId**, never to a path the client supplies.
 * 2. The Host resolves `projectId` → root from its own authorization record.
 * 3. An unbound session gets `PROJECT_UNBOUND`; it never falls back to `cwd`.
 *
 * `projectId` is derived from the root by {@link projectIdOf}, so the binding
 * store keeps only the mapping and can re-verify that a remembered root still
 * exists before answering.
 *
 * ## The audit's B12a: the store is a shared file, so it needs all four guards
 *
 * Every mutation here is a whole-file read-modify-write of one small map, and the
 * store lives under the **Host home** — one file shared by every session on the
 * machine, including sessions in different processes. Three things were wrong
 * with writing it with a bare `writeFileSync`:
 *
 * 1. **Lost updates.** Two sessions binding at the same moment each read the map,
 *    each add their own entry, and the second write erases the first. The session
 *    that lost the race then reads back `PROJECT_UNBOUND` for a work it just
 *    opened — and re-binding does not repair the other session's loss.
 * 2. **Torn writes.** A kill, a power loss or a full disk in the middle of the
 *    write leaves truncated JSON on disk. `readStore` correctly refuses to
 *    overwrite a corrupt store (that would lose *every* session's binding), so a
 *    torn write does not degrade to "one re-bind" — it degrades to a store that
 *    every later call refuses to touch until someone deletes it by hand.
 * 3. **No version check.** Nothing let a caller say "write this only if the store
 *    is still the one I read", so a stale writer could silently overwrite a
 *    newer decision.
 *
 * So a write is: **lock → re-read inside the lock → check the revision → write a
 * same-directory temporary → fsync → rename over the target**, with the store
 * carrying a monotonic `revision`. The atomic half is `lib/fsx.js`'s
 * `atomicWriteJson` — the package's existing publication helper, reused rather
 * than reimplemented. The cross-process half is `runtime/locking.js`'s
 * `pathLock`, which is the package's existing answer to exactly this problem (a
 * thread lock in front of an `mkdir` file lock, one shared timeout budget).
 *
 * A write whose `expectedRevision` no longer matches the on-disk revision is
 * refused with {@link BINDING_REVISION_CONFLICT} instead of overwriting.
 *
 * ## Old stores keep working
 *
 * The previous document had no `revision` field. A reader must not break for
 * users who already have one, so a store without the field is read as revision
 * `0`, and the first write upgrades it in place — atomically, after copying the
 * original to `session-bindings.json.bak` so the upgrade is reversible. The
 * backup is written **once**, on the migration; it is not a rolling backup of
 * every later write (a `.bak` rewritten on every bind would double the write
 * cost of a hot path for no recovery value).
 *
 * ## The audit's H03/H06: the binding stores a canonical root, and every read re-checks it
 *
 * Two defects, one root cause — the binding was a **string** that nothing ever
 * re-derived:
 *
 * 1. **H03.** `bindSession` checked `existsSync` + `looksLikeProject` + `inspectProject`
 *    and nothing else, so a junction pointing at a work somewhere else bound happily
 *    and the junction path went into the store. Every later `join(root, …)` then
 *    followed the reparse point. The bind now calls
 *    {@link module:lib/paths~projectBoundaryCheck} **first** — before any shape probe,
 *    because `looksLikeProject` itself walks through the link — and stores the
 *    `realpathSync.native` canonical root.
 * 2. **H06.** `getBinding` only asked whether the path still existed, which a junction
 *    swapped in after the bind answers "yes" to. Every read now re-runs the same
 *    boundary check and compares the freshly derived canonical root against the one
 *    recorded at bind time. See `getBinding` for the strategy choice and why the other
 *    two candidates (a directory handle, an opaque project id) were rejected.
 *
 * The same check is threaded through the read projections: `project-service.js` resolves
 * every directory and file through `lib/paths.js`'s `resolveProjectPathWithin`, so a
 * swapped `story-bible/` or `main/` refuses at the point of use rather than only at the
 * point of bind.
 *
 * @module host/project-binding-service
 */

import { copyFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteJson } from '../lib/fsx.js'
import { PATH_REPARSE } from '../lib/errors.js'
import { projectBoundaryCheck } from '../lib/paths.js'
import { LockError, LockTimeout, pathLock } from '../runtime/locking.js'

import { inspectProject, looksLikeProject, projectIdOf } from './project-service.js'

/** Stable codes reported by this service. */
export const PROJECT_UNBOUND = 'PROJECT_UNBOUND'
export const PROJECT_ROOT_MISSING = 'PROJECT_ROOT_MISSING'
export const PROJECT_NOT_A_PROJECT = 'PROJECT_NOT_A_PROJECT'
export const BINDING_STORE_CORRUPT = 'BINDING_STORE_CORRUPT'
/** The store changed under a writer that supplied an expected revision (audit B12a). */
export const BINDING_REVISION_CONFLICT = 'BINDING_REVISION_CONFLICT'
/** Another process holds the store lock and the budget ran out. */
export const BINDING_STORE_LOCKED = 'BINDING_STORE_LOCKED'
/** The bound root no longer resolves to the canonical root recorded at bind time. */
export const PROJECT_ROOT_MOVED = 'PROJECT_ROOT_MOVED'

/**
 * 绑定根目录是 reparse point 时返回的稳定码（审计 H03 称之为 `PROJECT_ROOT_REPARSE`）。
 *
 * **这是一个别名，不是第二个码。** `src/lib/paths.js` 已经用 `PATH_REPARSE` 表达同一件事，
 * 再造一个字符串会让"路径经由链接越界"有两个名字，调用方就得同时认两个。审计报告里的
 * `PROJECT_ROOT_REPARSE` 因此在这里指向同一个值，只为可检索。
 *
 * @type {string}
 */
export const PROJECT_ROOT_REPARSE = PATH_REPARSE

/** Where the binding store lives, relative to a work's runtime directory. */
export const BINDING_STORE_RELATIVE = '.novel-runtime/workshop/session-bindings.json'

/** Where the pre-migration document is preserved. Written once, on the upgrade. */
export const BINDING_STORE_BACKUP_SUFFIX = '.bak'

/** The document shape this module writes. A store without `revision` is version 1. */
export const BINDING_STORE_VERSION = 2

/**
 * How long a writer waits for the store lock before giving up, in seconds.
 *
 * The critical section is one small file read plus one small atomic write, so
 * this is a budget for "another process is doing the same thing right now", not
 * for a long operation. A caller that would rather fail fast than queue can pass
 * a smaller `timeout`; a test that must observe the contention does.
 */
export const BINDING_STORE_LOCK_TIMEOUT = 15.0

/**
 * The document revision of a parsed store.
 *
 * Anything that is not a non-negative integer — a missing field (the old shape),
 * a string, a float, a negative number — reads as `0`, which is the revision of
 * every store written before the field existed. Normalising here rather than
 * trusting the file keeps a hand-edited store from turning into a conflict that
 * no writer can ever satisfy.
 *
 * @param {unknown} value - the parsed `revision` field.
 * @returns {number} a non-negative integer revision.
 */
function revisionOf(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0
}

/**
 * Read the binding store, tolerating a missing or unreadable file.
 *
 * A corrupt store is reported rather than silently replaced: overwriting it would
 * lose every session's binding, and the caller can decide to re-bind.
 *
 * `migrated` is true when the file on disk is in the **old** shape (no `revision`
 * field, or a non-integer one). The caller does not have to act on it — reading
 * an old store works exactly like reading a new one — but the next successful
 * write will upgrade it and preserve a backup.
 *
 * @param {string} storePath - absolute path to the store.
 * @returns {{ok: boolean, bindings: Record<string, object>, revision: number, migrated: boolean, code?: string, reason?: string}} the store.
 */
function readStore(storePath) {
  if (!existsSync(storePath)) return { ok: true, bindings: {}, revision: 0, migrated: false }
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8').replace(/^\uFEFF/, ''))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        bindings: {},
        revision: 0,
        migrated: false,
        code: BINDING_STORE_CORRUPT,
        reason: '绑定存储的顶层不是对象',
      }
    }
    const bindings = parsed.bindings !== null && typeof parsed.bindings === 'object' && !Array.isArray(parsed.bindings)
      ? parsed.bindings
      : {}
    return {
      ok: true,
      bindings,
      revision: revisionOf(parsed.revision),
      migrated: !(Number.isInteger(parsed.revision) && parsed.revision >= 0),
    }
  } catch (error) {
    return {
      ok: false,
      bindings: {},
      revision: 0,
      migrated: false,
      code: BINDING_STORE_CORRUPT,
      reason: String(error?.message ?? error),
    }
  }
}

/**
 * Publish one store document, checking the revision and upgrading an old shape.
 *
 * **The caller must hold the store lock.** Everything in here is only correct
 * because no other process can be between its own read and its own write; see
 * {@link lockStore}.
 *
 * The order of the two guards matters: the revision is checked **before** the
 * backup is taken, so a refused write does not leave a `.bak` behind claiming a
 * migration that never happened.
 *
 * @param {string} storePath - absolute path to the store.
 * @param {Record<string, object>} bindings - the bindings to persist.
 * @param {{currentRevision: number, migrated: boolean, expectedRevision?: number}} options - the revision read inside the lock.
 * @returns {{ok: true, revision: number, migrated: boolean}|{ok: false, code: string, reason: string}} the outcome.
 */
function publishStore(storePath, bindings, options) {
  const { currentRevision, migrated, expectedRevision } = options
  if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
    return {
      ok: false,
      code: BINDING_REVISION_CONFLICT,
      reason: `绑定存储已被其他会话改写：期望修订 ${expectedRevision}，磁盘上是 ${currentRevision}；`
        + '请重新读取后再写入，不要覆盖其他会话的绑定',
    }
  }
  // One backup, on the upgrade only. It is taken before the replace so the old
  // document exists on disk even if the replace itself fails.
  if (migrated && existsSync(storePath)) {
    try {
      copyFileSync(storePath, `${storePath}${BINDING_STORE_BACKUP_SUFFIX}`)
    } catch {
      // A backup that cannot be taken must not block the write: the document on
      // disk is still the old one until the replace succeeds, so the only thing
      // lost is the convenience of a named copy.
    }
  }
  const revision = currentRevision + 1
  atomicWriteJson(storePath, {
    version: BINDING_STORE_VERSION,
    revision,
    bindings,
  })
  return { ok: true, revision, migrated }
}

/**
 * Run one read-modify-write against the store under the cross-process lock.
 *
 * The lock is `runtime/locking.js`'s `pathLock` — a thread lock in front of an
 * `mkdir` file lock, sharing one timeout budget — not a second lock written for
 * this module. Its handle is released in `finally`, so a body that returns a
 * structured refusal (a revision conflict) still releases.
 *
 * Every failure is a **returned** value, never a throw: these calls sit behind
 * Remote methods, where an exception becomes an uncaught error in the interface
 * rather than a message the author can read.
 *
 * @param {string} storePath - absolute path to the store.
 * @param {number} timeout - acquisition budget in seconds.
 * @param {(store: object) => object} body - the critical section; receives the fresh read.
 * @returns {object} whatever `body` returned, or a structured lock failure.
 */
function lockStore(storePath, timeout, body) {
  let handle
  try {
    handle = pathLock(storePath, { timeout })
  } catch (error) {
    if (error instanceof LockTimeout || error instanceof LockError) {
      return {
        ok: false,
        code: BINDING_STORE_LOCKED,
        reason: `绑定存储正被另一个会话写入，${timeout.toFixed(1)} 秒内没有拿到锁：${error.message}`,
      }
    }
    throw error
  }
  try {
    // The read happens **inside** the lock. Reading before it would be the exact
    // lost-update bug this function exists to close: the revision a writer checks
    // must be the revision it is about to overwrite.
    const store = readStore(storePath)
    if (!store.ok) return { ok: false, code: store.code, reason: store.reason }
    return body(store)
  } finally {
    handle.release()
  }
}

/**
 * The path of the binding store for a Host-chosen anchor directory.
 *
 * Bindings are per **Host installation**, not per work: a session binds to a work
 * that may live anywhere, so the store cannot live inside that work.
 *
 * @param {string} hostHome - the Host's home directory.
 * @returns {string} absolute store path.
 */
export function bindingStorePath(hostHome) {
  return join(hostHome, BINDING_STORE_RELATIVE)
}

/**
 * Bind one session to one work.
 *
 * The root is validated **before** it is stored: binding a session to a directory
 * that is not a work would move the failure to every later read.
 *
 * `expectedRevision` is optional and backward compatible — every existing caller
 * omits it and keeps the previous behaviour (bind, whatever the store holds now).
 * A caller that read the store earlier can pass the revision it saw, and a store
 * that has moved on since is then refused with {@link BINDING_REVISION_CONFLICT}
 * rather than silently overwritten.
 *
 * @param {object} options - binding request.
 * @param {string} options.storePath - absolute path to the binding store.
 * @param {string} options.sessionId - the session to bind.
 * @param {string} options.root - the work's root directory.
 * @param {number} [options.expectedRevision] - the revision the caller believes is on disk.
 * @param {number} [options.timeout] - lock acquisition budget in seconds.
 * @returns {{ok: true, binding: object, revision: number, migrated: boolean}|{ok: false, code: string, reason: string}} the binding or a rejection.
 */
export function bindSession({ storePath, sessionId, root, expectedRevision, timeout }) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    return { ok: false, code: PROJECT_UNBOUND, reason: '缺少 sessionId' }
  }
  if (typeof root !== 'string' || root.trim() === '') {
    return { ok: false, code: PROJECT_UNBOUND, reason: '缺少作品根目录' }
  }
  // 边界判定是**第一步**，在存在性与形状判断之前（审计 H03）。顺序不是风格问题：
  // `looksLikeProject` 会 `existsSync(join(root, marker))`，也就是先跟着 reparse point
  // 走了一遍，才轮到"要不要拒绝"。junction 根指向的任何目录只要长得像作品，
  // 形状检查就会通过，拒绝必须发生在这之前。
  const boundary = projectBoundaryCheck(root)
  if (boundary.ok !== true) {
    // 目录不在仍然是它自己的稳定码：`PATH_INVALID` 说的是"这个字符串不合法"，
    // 而这里的事实是"目录不在"。`remote-scope.js` 按 `PROJECT_ROOT_MISSING`
    // 区分 ROOT_MISSING 与 UNBOUND，所以这个映射是协议的一部分。
    const code = boundary.code === PATH_REPARSE ? boundary.code : PROJECT_ROOT_MISSING
    return { ok: false, code, reason: boundary.reason }
  }
  const canonicalRoot = boundary.root
  if (!looksLikeProject(canonicalRoot)) {
    return { ok: false, code: PROJECT_NOT_A_PROJECT, reason: `该目录不是小说作品根（缺少 story-bible/ 或 main/）：${root}` }
  }
  const manifest = inspectProject(canonicalRoot)
  const binding = {
    projectId: manifest.projectId,
    // **canonical root**，不是调用方给的字符串：绑定存的是"盘上的那个目录"，
    // 之后每次读取都拿它重新复核（见 getBinding 的 H06 策略说明）。
    root: manifest.root,
    canonicalRoot: manifest.root,
    title: manifest.title,
    boundAt: new Date().toISOString(),
  }
  const written = lockStore(storePath, lockBudgetOf(timeout), (store) => {
    const published = publishStore(storePath, { ...store.bindings, [sessionId]: binding }, {
      currentRevision: store.revision,
      migrated: store.migrated,
      expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : undefined,
    })
    return published.ok !== true ? published : { ...published, binding }
  })
  if (written.ok !== true) return written
  return { ok: true, binding, revision: written.revision, migrated: written.migrated }
}

/**
 * Read one session's binding, re-verifying the root **and** re-deriving its canonical path.
 *
 * ## The H06 strategy: re-check on every read, never trust the stored string
 *
 * The previous implementation answered "the path still exists" and stopped there. That
 * is not the same question. A bound root can be deleted and replaced by a junction to
 * another work, or `story-bible/` can be swapped for one, and `existsSync` says yes to
 * all of it. The audit's three candidate strategies and why this one was chosen are
 * written out on {@link module:lib/paths~resolveProjectPathWithin}; in one line: a
 * directory handle cannot outlive the process, an opaque project id would change the
 * Remote contract, and a `lstat` per read costs nothing next to the `readdir` that
 * follows it.
 *
 * So this function re-runs the **same** boundary check the bind did:
 *
 * - the root or one of its critical sub-directories is now a reparse point → `PATH_REPARSE`;
 * - the root is gone → {@link PROJECT_ROOT_MISSING};
 * - the canonical root is no longer the one recorded at bind time → {@link PROJECT_ROOT_MOVED}
 *   (the directory was replaced by a different real directory at the same path).
 *
 * The returned binding always carries the **freshly derived** canonical root, so a caller
 * that reads through it can never use a stale spelling.
 *
 * @param {object} options - lookup request.
 * @param {string} options.storePath - absolute path to the binding store.
 * @param {string} options.sessionId - the session to look up.
 * @returns {{ok: true, binding: object}|{ok: false, code: string, reason: string}} the binding or a rejection.
 */
export function getBinding({ storePath, sessionId }) {
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    return { ok: false, code: PROJECT_UNBOUND, reason: '缺少 sessionId' }
  }
  const store = readStore(storePath)
  if (!store.ok) return { ok: false, code: store.code, reason: store.reason }
  const binding = store.bindings[sessionId]
  if (binding === undefined || binding === null || typeof binding !== 'object') {
    return { ok: false, code: PROJECT_UNBOUND, reason: '本会话尚未绑定作品：请先打开或新建一个作品' }
  }
  if (typeof binding.root !== 'string' || binding.root.trim() === '') {
    return { ok: false, code: PROJECT_ROOT_MISSING, reason: '绑定的作品目录记录为空；请重新打开作品' }
  }
  const boundary = projectBoundaryCheck(binding.root)
  if (boundary.ok !== true) {
    if (boundary.code === PATH_REPARSE) {
      return {
        ok: false,
        code: PATH_REPARSE,
        reason: `绑定的作品目录已变成符号链接/Junction（目标可能已被替换）：${binding.root}；请重新打开作品`,
      }
    }
    return {
      ok: false,
      code: PROJECT_ROOT_MISSING,
      reason: `绑定的作品目录已不存在：${binding.root}；请重新打开作品`,
    }
  }
  // 记录里的 canonical root 与现在盘上的 canonical root 必须一致。旧格式的存储没有这个
  // 字段（见模块头部的迁移说明），此时以当前 canonical 结果为准并补写回去。
  const recorded = typeof binding.canonicalRoot === 'string' && binding.canonicalRoot !== ''
    ? binding.canonicalRoot
    : binding.root
  if (recorded !== boundary.root && !samePathIgnoringCase(recorded, boundary.root)) {
    return {
      ok: false,
      code: PROJECT_ROOT_MOVED,
      reason: `绑定的作品目录已被替换成另一个目录：绑定时是 ${recorded}，现在是 ${boundary.root}；请重新打开作品`,
    }
  }
  // Re-derive the id from the root rather than trusting the stored one: the store
  // is a convenience index, not an authority on identity.
  const projectId = projectIdOf(boundary.root)
  return { ok: true, binding: { ...binding, root: boundary.root, canonicalRoot: boundary.root, projectId } }
}

/**
 * Whether two paths name the same location, ignoring case.
 *
 * Windows filesystems are case-insensitive, so `D:\work\Novel` and `D:\work\novel` are one
 * directory while comparing unequal as strings. A stored binding written before
 * `realpathSync.native` was used can therefore differ from the canonical spelling by case
 * alone — that is a spelling difference, not a replaced directory.
 *
 * @param {string} left - first path.
 * @param {string} right - second path.
 * @returns {boolean} whether they differ by case only.
 */
function samePathIgnoringCase(left, right) {
  return left.toLowerCase() === right.toLowerCase()
}

/**
 * Remove one session's binding.
 *
 * Like {@link bindSession}, the whole read-modify-write runs under the store
 * lock, so an unbind cannot erase a bind another session made in the same
 * instant. The return shape is unchanged (`{ ok, removed }`) because it has no
 * field that could carry a code; a lock that cannot be taken reports `ok: false`
 * and the caller's next `getBinding` still sees the binding it tried to remove.
 *
 * @param {object} options - unbind request.
 * @param {string} options.storePath - absolute path to the binding store.
 * @param {string} options.sessionId - the session to unbind.
 * @param {number} [options.expectedRevision] - the revision the caller believes is on disk.
 * @param {number} [options.timeout] - lock acquisition budget in seconds.
 * @returns {{ok: boolean, removed: boolean}} whether a binding was removed.
 */
export function unbindSession({ storePath, sessionId, expectedRevision, timeout }) {
  const written = lockStore(storePath, lockBudgetOf(timeout), (store) => {
    if (store.bindings[sessionId] === undefined) return { ok: true, removed: false }
    const next = { ...store.bindings }
    delete next[sessionId]
    const published = publishStore(storePath, next, {
      currentRevision: store.revision,
      migrated: store.migrated,
      expectedRevision: Number.isInteger(expectedRevision) ? expectedRevision : undefined,
    })
    return published.ok !== true ? { ok: false, removed: false } : { ok: true, removed: true }
  })
  return { ok: written.ok === true, removed: written.removed === true }
}

/** Read a versioned binding baseline for one canonical project. */
export function projectBindingSnapshot({storePath,root}) {
  const store=readStore(storePath)
  if(!store.ok)return store
  return {ok:true,revision:store.revision,bindings:Object.fromEntries(Object.entries(store.bindings).filter(([,b])=>b?.root&&samePathIgnoringCase(b.root,root)))}
}

/** Clearing a project invalidates every session that could otherwise recreate its content. */
export function unbindProjectSessions({storePath,root,expectedRevision}) {
  return lockStore(storePath,lockBudgetOf(),store=>{
    const bindings=Object.fromEntries(Object.entries(store.bindings).filter(([,b])=>!b?.root||!samePathIgnoringCase(b.root,root)))
    return publishStore(storePath,bindings,{currentRevision:store.revision,migrated:store.migrated,expectedRevision})
  })
}

/**
 * Normalise a caller-supplied lock budget.
 *
 * A non-number, a zero or a negative value means "use the module default": the
 * lock's own `timeout: 0` means *non-blocking*, which is not a sensible default
 * for a store two sessions are expected to share, and silently turning an absent
 * option into a fail-fast one would make the binding path fail under the exact
 * concurrency it is meant to survive.
 *
 * @param {unknown} timeout - the caller's value, if any.
 * @returns {number} the budget in seconds.
 */
function lockBudgetOf(timeout) {
  return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
    ? timeout
    : BINDING_STORE_LOCK_TIMEOUT
}

/**
 * Resolve the root a query should read, refusing to guess.
 *
 * This is the function every read path should call. It returns a **rejection**
 * when the session is unbound, when the caller supplies a root that disagrees
 * with the binding, or when the bound root has gone missing — it never substitutes
 * the Host's working directory.
 *
 * A caller may pass a root explicitly, which is what the Chat tools do when the
 * author names a directory. That root is checked against the binding when one
 * exists, so a stale tab cannot read a work the session has since left.
 *
 * @param {object} options - resolution request.
 * @param {string} options.storePath - absolute path to the binding store.
 * @param {string} options.sessionId - the session asking.
 * @param {string} [options.root] - an explicitly named root, if any.
 * @returns {{ok: true, root: string, projectId: string, source: 'binding'|'explicit'}|{ok: false, code: string, reason: string}} the resolution.
 */
export function resolveProjectRoot({ storePath, sessionId, root }) {
  const explicit = typeof root === 'string' && root.trim() !== '' ? root : null
  const binding = getBinding({ storePath, sessionId })
  // 显式根走与绑定**同一道**边界判定：junction 根在这里也必须被拒，否则
  // "未绑定会话可以给一个链接路径"就成了绕过 H03 的第二扇门。
  const explicitBoundary = explicit === null ? null : projectBoundaryCheck(explicit)

  if (binding.ok !== true) {
    // No binding: an explicitly named root is still usable, but it must actually
    // be a work. This is the Chat-tool path, where the author typed a directory.
    if (explicit !== null) {
      if (explicitBoundary.ok !== true) {
        return { ok: false, code: explicitBoundary.code, reason: explicitBoundary.reason }
      }
      if (!looksLikeProject(explicitBoundary.root)) {
        return { ok: false, code: PROJECT_NOT_A_PROJECT, reason: `该目录不是小说作品根：${explicit}` }
      }
      return { ok: true, root: explicitBoundary.root, projectId: projectIdOf(explicitBoundary.root), source: 'explicit' }
    }
    return { ok: false, code: binding.code ?? PROJECT_UNBOUND, reason: binding.reason }
  }

  // A binding exists. An explicit root that names a *different* work is refused
  // rather than honoured: the interface is bound, and following the stale tab
  // would silently switch the work under the author.
  if (explicit !== null) {
    if (explicitBoundary.ok !== true) {
      return { ok: false, code: explicitBoundary.code, reason: explicitBoundary.reason }
    }
    if (projectIdOf(explicitBoundary.root) !== binding.binding.projectId) {
      return {
        ok: false,
        code: PROJECT_UNBOUND,
        reason: `请求的作品与本次会话绑定的作品不一致：会话绑定 ${binding.binding.projectId}，请求 ${projectIdOf(explicitBoundary.root)}`,
      }
    }
  }
  return { ok: true, root: binding.binding.root, projectId: binding.binding.projectId, source: 'binding' }
}
