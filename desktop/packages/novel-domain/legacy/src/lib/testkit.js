/**
 * In-process test runner.
 *
 * `node --test` spawns a child process per file, which the DSH file sandbox
 * refuses with `EPERM` (piped stdio is a blocked operation). This runner
 * registers named checks in memory and executes them in the current process, so
 * `node tools/run-tests.mjs` works under the sandbox without weakening it.
 *
 * @module lib/testkit
 */

import { strict as nodeAssert } from 'node:assert'

/** Registered checks, in declaration order. */
const checks = []

/** Set true by `--filter <substring>` handling in the runner entry point. */
let nameFilter = null

/**
 * Register one named check.
 * @param {string} title - human-readable check name.
 * @param {() => void|Promise<void>} body - check body; a throw or rejection fails it.
 * @returns {void}
 */
export function test(title, body) {
  checks.push({ title, body })
}

/**
 * Drop every registered check.
 *
 * A runner that imports several test files into one process **must** call this
 * between files. `checks` is module-level state and ESM caches the module, so
 * every file registers into the same array: the second file's `run()` re-runs
 * the first file's checks, its count is the running total, and a single failure
 * is reported once per file that follows it. The shipped compat runner did
 * exactly that and reported 919 checks where 244 exist.
 *
 * @returns {void}
 */
export function reset() {
  checks.length = 0
}

/**
 * How many checks are registered right now.
 *
 * A runner that drives several test files in one process uses this as a
 * **post-condition**: after a file's `run()` has finished, the registry must be
 * empty. If it is not, the next file's `run()` re-runs the leftovers, and the
 * per-file counts become running totals — which is exactly how the shipped
 * compat runner reported 919 checks where 244 exist. `reset()` alone does not
 * catch that: it makes the numbers *look* right while the leak is still there.
 *
 * @returns {number} the number of registered, not-yet-run checks.
 */
export function pending() {
  return checks.length
}

/**
 * Restrict execution to checks whose title contains a substring.
 * @param {string|null} substring - filter text, or `null` to run everything.
 * @returns {void}
 */
export function filter(substring) {
  nameFilter = substring
}

/**
 * Run every registered check and report a summary.
 * @param {{filter?: string|null}} [options] - runner options.
 * @returns {Promise<{passed: number, failed: number, failures: {title: string, error: Error}[]}>} results.
 */
export async function run(options = {}) {
  const active = options.filter === undefined || options.filter === null
    ? checks
    : checks.filter((check) => check.title.includes(options.filter))
  const failures = []
  let passed = 0
  for (const check of active) {
    try {
      await check.body()
      passed += 1
      process.stdout.write(`  ok   ${check.title}\n`)
    } catch (error) {
      failures.push({ title: check.title, error })
      process.stdout.write(`  FAIL ${check.title}\n`)
    }
  }
  return { passed, failed: failures.length, failures }
}

/**
 * Render failures and return the process exit code the runner should use.
 * @param {{passed: number, failed: number, failures: {title: string, error: Error}[]}} result - runner result.
 * @returns {number} 0 when every check passed, otherwise 1.
 */
export function report(result) {
  process.stdout.write(`\n${result.passed} passed, ${result.failed} failed\n`)
  for (const failure of result.failures) {
    process.stdout.write(`\n--- ${failure.title}\n${failure.error?.stack ?? failure.error}\n`)
  }
  return result.failed === 0 ? 0 : 1
}

/**
 * Find the filter argument passed after `--filter`.
 * @param {string[]} argv - process arguments.
 * @returns {string|null} filter text, or `null`.
 */
export function filterFromArgv(argv) {
  const index = argv.indexOf('--filter')
  return index >= 0 ? (argv[index + 1] ?? null) : nameFilter
}

/** Assertions re-exported so test files import one module. */
export const assert = nodeAssert
