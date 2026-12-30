/**
 * Shared diagnostics and exit-code policy.
 *
 * Every ported module reports findings as {@link Issue} values and lets the
 * caller turn them into an exit code, matching the Python behaviour where a
 * command collected issues, printed them, and returned 0/1/2.
 *
 * @module lib/diagnostics
 */

/** Severity order; lower sorts first in every report. */
export const LEVEL_ORDER = { error: 0, warning: 1, advisory: 2, info: 3 }

/** Accepted severity levels. */
export const VALID_LEVELS = new Set(Object.keys(LEVEL_ORDER))

/**
 * One diagnostic finding.
 * @typedef {object} Issue
 * @property {string} code - stable diagnostic code, e.g. `FM_MISSING`.
 * @property {string} level - one of `error`, `warning`, `advisory`, `info`.
 * @property {string} path - project-relative path the finding belongs to, or `''`.
 * @property {string} message - Chinese explanation shown to the author.
 */

/**
 * Build one {@link Issue}; an unknown level degrades to `error` exactly as the
 * Python helper did.
 * @param {string} code - stable diagnostic code.
 * @param {string} path - project-relative path or line marker.
 * @param {string} message - Chinese explanation.
 * @param {string} [level] - severity level.
 * @returns {Issue} the finding.
 */
export function issue(code, path, message, level = 'error') {
  const normalized = VALID_LEVELS.has(level) ? level : 'error'
  return { code, level: normalized, path, message }
}

/**
 * Convert one issue to its JSON dictionary form.
 * @param {Issue} item - finding to convert.
 * @returns {{code: string, level: string, path: string, message: string}} dictionary.
 */
export function issueAsDict(item) {
  return { code: item.code, level: item.level, path: item.path, message: item.message }
}

/**
 * Order findings by severity, then case-insensitive path, then path, then code.
 * @param {Iterable<Issue>} items - findings to sort.
 * @returns {Issue[]} a new sorted array.
 */
export function sortIssues(items) {
  return [...items].sort((left, right) => {
    const byLevel = LEVEL_ORDER[left.level] - LEVEL_ORDER[right.level]
    if (byLevel !== 0) return byLevel
    const leftFolded = left.path.toLowerCase()
    const rightFolded = right.path.toLowerCase()
    if (leftFolded < rightFolded) return -1
    if (leftFolded > rightFolded) return 1
    if (left.path < right.path) return -1
    if (left.path > right.path) return 1
    if (left.code < right.code) return -1
    if (left.code > right.code) return 1
    return 0
  })
}

/**
 * Whether any finding blocks execution.
 * @param {Iterable<Issue>} items - findings to inspect.
 * @returns {boolean} true when at least one finding is an error.
 */
export function hasBlockingIssues(items) {
  for (const item of items) if (item.level === 'error') return true
  return false
}

/**
 * Map findings onto the command exit code.
 * @param {Iterable<Issue>} items - findings that were collected.
 * @param {{executionBlocked?: boolean}} [options] - `executionBlocked` reports a stop that no finding describes.
 * @returns {number} 2 when execution was blocked, 1 for blocking findings, else 0.
 */
export function exitCode(items, options = {}) {
  if (options.executionBlocked) return 2
  return hasBlockingIssues(items) ? 1 : 0
}

/**
 * Render findings as the four-column table the CLI printed, so captured output
 * stays comparable with the Python implementation.
 * @param {Iterable<Issue>} items - findings to render.
 * @returns {string} newline-terminated table text, empty when there are none.
 */
export function formatIssues(items) {
  const sorted = sortIssues(items)
  if (sorted.length === 0) return ''
  const rows = sorted.map((item) => [item.level, item.code, item.path, item.message])
  const header = ['级别', '代码', '路径', '说明']
  const widths = header.map((cell, index) =>
    Math.max(displayWidth(cell), ...rows.map((row) => displayWidth(row[index]))),
  )
  const line = (cells) =>
    cells.map((cell, index) => pad(cell, widths[index])).join('  ')
  return `${[line(header), ...rows.map(line)].join('\n')}\n`
}

/**
 * Count the display width of a cell, treating every code point as one column.
 * @param {string} value - cell text.
 * @returns {number} code-point count.
 */
function displayWidth(value) {
  return [...String(value)].length
}

/**
 * Right-pad a cell to a fixed display width.
 * @param {string} value - cell text.
 * @param {number} width - target display width.
 * @returns {string} padded text.
 */
function pad(value, width) {
  const text = String(value)
  const missing = width - displayWidth(text)
  return missing > 0 ? text + ' '.repeat(missing) : text
}
