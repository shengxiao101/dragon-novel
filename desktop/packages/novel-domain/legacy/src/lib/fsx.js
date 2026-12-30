/**
 * Atomic file publication for story-bible and memory writes.
 *
 * Every write goes through a same-directory temporary file that is flushed and
 * fsynced before the rename, so an interrupted process leaves either the old
 * file or the complete new file — never a half-written one.
 *
 * **The rename replaces an existing target directly; this module never unlinks
 * the target first.** An earlier revision did, on the belief that Windows
 * `rename` refuses to clobber an existing target. That belief is wrong: Node
 * maps `renameSync` onto `MoveFileEx(..., MOVEFILE_REPLACE_EXISTING)` on
 * Windows and `rename(2)` on POSIX, both of which replace atomically. The
 * unlink was therefore not merely redundant — it split one atomic system call
 * into two, creating a window where a failure (a scanner or sync client holding
 * the target, a killed process, a power loss) left the old content already
 * deleted and the temporary file already cleaned up, so **both versions were
 * gone**. `lib/paths.js`'s `atomicReplaceWithRecheck` had this exact fix and the
 * lesson written beside it; the shared foundation here and the prose-commit
 * path were left behind. `tools/check-atomic-replace.mjs` now guards the
 * invariant.
 *
 * Transient Windows sharing violations (`EPERM`/`EBUSY`) are retried a bounded
 * number of times. A retry that still fails is a **safe** failure: the target
 * keeps its old content.
 *
 * @module lib/fsx
 */

import { mkdirSync, renameSync, unlinkSync, writeFileSync, openSync, fsyncSync, closeSync, existsSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { jsonText } from './json.js'

/** How many times a transient rename failure is retried before giving up. */
const RENAME_ATTEMPTS = 4

/** Base delay between rename retries, in milliseconds; grows linearly per attempt. */
const RENAME_RETRY_DELAY_MS = 50

/**
 * Create the parent directory chain for a target path.
 * @param {string} target - file path whose parent must exist.
 * @returns {void}
 */
function ensureParent(target) {
  mkdirSync(dirname(target), { recursive: true })
}

/**
 * Sleep synchronously.
 *
 * The publication path is fully synchronous, so the retry cannot await; a
 * `SharedArrayBuffer` + `Atomics.wait` is the only portable way to block without
 * spinning. It is used for a few tens of milliseconds at most, only after a
 * rename already failed.
 *
 * @param {number} milliseconds - duration to block.
 * @returns {void}
 */
function sleepSync(milliseconds) {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, milliseconds)
}

/**
 * Replace `target` with `temporary` in a single atomic step, retrying transient
 * Windows sharing violations.
 *
 * The retry loop exists because a scanner, a sync client or an open editor can
 * hold the target for a few milliseconds. Retrying is safe in the direction that
 * matters: while the rename has not succeeded, the target still holds its old
 * content. Nothing here ever deletes the target.
 *
 * @param {string} temporary - fully written temporary file beside the target.
 * @param {string} target - destination path.
 * @returns {void}
 * @throws {Error} the last rename failure, when it is not transient or retries are exhausted.
 */
export function replaceAtomically(temporary, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(temporary, target)
      return
    } catch (error) {
      const transient = error?.code === 'EPERM' || error?.code === 'EBUSY'
      if (attempt >= RENAME_ATTEMPTS - 1 || !transient) throw error
      sleepSync(RENAME_RETRY_DELAY_MS * (attempt + 1))
    }
  }
}

/**
 * Build the same-directory temporary path for one publication.
 *
 * `randomUUID` rather than a monotonic counter: a crashed run leaves its
 * temporary file behind, and a counter that restarts at zero in a later process
 * would collide with that residue and fail the whole write with `EEXIST`.
 *
 * @param {string} target - destination path.
 * @returns {string} a temporary path in the target's directory.
 */
function temporaryPathFor(target) {
  const suffix = `${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}`
  return `${target}.${suffix}.tmp`
}

/**
 * Publish a file atomically, given a writer for the already-open temporary.
 * @param {string} target - destination path.
 * @param {(descriptor: number) => void} write - writes and flushes the temporary.
 * @returns {string} the destination path.
 * @throws {Error} with `code: 'WRITE_FAILED'` when publication fails.
 */
function publish(target, write) {
  ensureParent(target)
  const temporary = temporaryPathFor(target)
  let descriptor
  try {
    descriptor = openSync(temporary, 'w')
    write(descriptor)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    // No unlink of the target: see the module docstring. One rename is atomic.
    replaceAtomically(temporary, target)
    return target
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // The descriptor is already unusable; the original failure is the root cause.
      }
    }
    try {
      if (existsSync(temporary)) unlinkSync(temporary)
    } catch {
      // Cleanup failure must not mask the write failure the caller needs to see.
    }
    const failure = new Error(`WRITE_FAILED: 无法原子写入：${target}`)
    failure.code = 'WRITE_FAILED'
    failure.cause = error
    throw failure
  }
}

/**
 * Publish a text file atomically with UTF-8 encoding.
 * @param {string} target - destination path.
 * @param {string} content - complete file text.
 * @returns {string} the destination path.
 * @throws {Error} with `code: 'WRITE_FAILED'` when publication fails.
 */
export function atomicWriteText(target, content) {
  return publish(target, (descriptor) => {
    writeFileSync(descriptor, content, { encoding: 'utf8' })
  })
}

/**
 * Publish a binary file atomically (illustration PNGs and archived sources).
 * @param {string} target - destination path.
 * @param {Buffer|Uint8Array} content - complete file bytes.
 * @returns {string} the destination path.
 * @throws {Error} with `code: 'WRITE_FAILED'` when publication fails.
 */
export function atomicWriteBytes(target, content) {
  return publish(target, (descriptor) => {
    writeFileSync(descriptor, content)
  })
}

/**
 * Publish a value as `json_text`-formatted JSON, atomically.
 * @param {string} target - destination path.
 * @param {unknown} value - value to serialize.
 * @returns {string} the destination path.
 */
export function atomicWriteJson(target, value) {
  return atomicWriteText(target, jsonText(value))
}

/**
 * Read a UTF-8 text file, returning `undefined` instead of throwing when absent.
 * @param {string} target - file path.
 * @returns {string|undefined} file text without a BOM, or `undefined`.
 */
export function readTextIfExists(target) {
  if (!existsSync(target)) return undefined
  const text = readFileSync(target, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Read a binary file, returning `undefined` instead of throwing when absent.
 * @param {string} target - file path.
 * @returns {Buffer|undefined} file bytes, or `undefined`.
 */
export function readBytesIfExists(target) {
  return existsSync(target) ? readFileSync(target) : undefined
}
