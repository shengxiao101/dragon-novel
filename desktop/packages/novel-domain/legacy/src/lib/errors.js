/**
 * Stable error type for story-bible operations.
 *
 * The Python implementation raised `ValueError(f"{code}: {reason}")` and relied
 * on the leading code to branch. `NovelError` keeps both halves addressable:
 * `code` carries the stable diagnostic code and `message` keeps the
 * `"<CODE>: <原因>"` shape so authors and tests that read the text are unaffected.
 *
 * @module lib/errors
 */

/** Raised for a rejected operation that carries a stable diagnostic code. */
export class NovelError extends Error {
  /**
   * @param {string} code - stable diagnostic code, for example `PATH_ESCAPE`.
   * @param {string} reason - Chinese explanation shown to the author.
   * @param {object} [details] - optional structured context for programmatic callers.
   */
  constructor(code, reason, details = {}) {
    super(`${code}: ${reason}`)
    this.name = 'NovelError'
    this.code = code
    this.reason = reason
    this.details = details
  }
}

/**
 * Throw a {@link NovelError} when a condition does not hold.
 * @param {unknown} condition - value that must be truthy.
 * @param {string} code - stable diagnostic code.
 * @param {string} reason - Chinese explanation.
 * @param {object} [details] - optional structured context.
 * @returns {void}
 * @throws {NovelError} when `condition` is falsy.
 */
export function assertNovel(condition, code, reason, details) {
  if (!condition) throw new NovelError(code, reason, details)
}

/**
 * Render a thrown value the way Python's `str(exception)` would, so diagnostics
 * survive a caught-and-reported path unchanged.
 * @param {unknown} error - thrown value.
 * @returns {string} message text.
 */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Path validation failure codes, shared by the planner, validator, and writers. */
export const PATH_INVALID = 'PATH_INVALID'
/** Path escapes the project root by structure (absolute, drive, `..`, `.`). */
export const PATH_ESCAPE = 'PATH_ESCAPE'
/** A path component is a symbolic link, junction, or reparse point. */
export const PATH_REPARSE = 'PATH_REPARSE'
/** The resolved parent directory is not inside the project root. */
export const PATH_OUTSIDE_ROOT = 'PATH_OUTSIDE_ROOT'
