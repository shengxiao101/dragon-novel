/**
 * Locate the shared porting fixtures.
 *
 * The plugin packages live inside the skill's package directory, so tests walk
 * upward looking for the workspace root's `golden/` directory instead of
 * hard-coding a fixed `../../..` depth, which breaks whenever a package moves.
 *
 * @module lib/fixtures
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Walk upward from a starting directory until a marker file exists.
 * @param {string} start - directory to begin at.
 * @param {string} marker - relative path that identifies the root.
 * @returns {string|null} the directory containing the marker, or `null`.
 */
export function findUp(start, marker) {
  let current = start
  for (;;) {
    if (existsSync(join(current, marker))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/**
 * Resolve a path inside the workspace `golden/` fixture directory.
 * @param {string} start - directory to begin the upward search at, usually the test file.
 * @param {string} name - fixture file name inside `golden/`.
 * @returns {string} absolute fixture path.
 * @throws {Error} with `code: 'FIXTURES_NOT_FOUND'` when no `golden/` directory exists.
 */
export function goldenPath(start, name) {
  const root = findUp(start, 'PORTING.md')
  if (root === null) {
    const failure = new Error('FIXTURES_NOT_FOUND: 找不到工作区根（缺少 PORTING.md），无法定位 golden 夹具')
    failure.code = 'FIXTURES_NOT_FOUND'
    throw failure
  }
  return join(root, 'golden', name)
}

/**
 * Read and parse a golden fixture.
 * @param {string} start - directory to begin the upward search at.
 * @param {string} name - fixture file name inside `golden/`.
 * @returns {unknown} parsed fixture value.
 */
export function readGolden(start, name) {
  return JSON.parse(readFileSync(goldenPath(start, name), 'utf8'))
}
