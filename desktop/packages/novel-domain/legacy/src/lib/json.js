/**
 * Python-compatible JSON I/O for story-bible and memory files.
 *
 * The serialization rules live in {@link module:lib/python-json}; this module
 * adds file I/O and makes the parsed number tokens available to callers that
 * re-serialize a file they just read, so a round trip stays byte-identical.
 *
 * @module lib/json
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { canonicalJson as canonicalize, dumps, parse, text } from './python-json.js'

/**
 * @typedef {object} ParsedFile
 * @property {unknown} value - parsed JSON value.
 * @property {Map<number, string>} rawNumbers - source tokens for every parsed
 *   number, so `1.0` does not come back as `1` when the file is rewritten.
 */

/**
 * Read a UTF-8 (optionally BOM-prefixed) JSON file.
 * @param {string} path - file path, or a path relative to `base`.
 * @param {string} [base] - directory to resolve `path` against.
 * @returns {ParsedFile} parsed value plus its number tokens.
 * @throws {Error} with `code: 'JSON_READ_FAILED'` when the file cannot be read,
 *   or `code: 'JSON_PARSE_FAILED'` when it is not valid JSON.
 */
export function readJsonFile(path, base) {
  const target = base === undefined ? path : join(base, path)
  let content
  try {
    content = readFileSync(target, 'utf8')
  } catch (error) {
    const failure = new Error(`JSON_READ_FAILED: 无法读取 JSON 文件：${target}`)
    failure.code = 'JSON_READ_FAILED'
    failure.cause = error
    throw failure
  }
  try {
    return parse(content)
  } catch (error) {
    const failure = new Error(`JSON_PARSE_FAILED: JSON 无法解析：${target}`)
    failure.code = 'JSON_PARSE_FAILED'
    failure.cause = error
    throw failure
  }
}

/**
 * Read a UTF-8 JSON file and return only its value.
 * @param {string} path - file path, or a path relative to `base`.
 * @param {string} [base] - directory to resolve `path` against.
 * @returns {unknown} parsed value.
 */
export function readJson(path, base) {
  return readJsonFile(path, base).value
}

/**
 * Parse JSON text, stripping a leading BOM as Python's `utf-8-sig` codec does.
 * @param {string} text_ - JSON text.
 * @returns {ParsedFile} parsed value plus its number tokens.
 */
export function parseJson(text_) {
  return parse(text_)
}

/**
 * Serialize a value with Python `json.dumps` semantics.
 * @param {unknown} value - value to serialize.
 * @param {object} [options] - formatting options; see {@link module:lib/python-json.dumps}.
 * @returns {string} serialized JSON text.
 */
export function jsonDumps(value, options) {
  return dumps(value, options)
}

/**
 * Compact, key-sorted JSON used for digests and plan fingerprints.
 * @param {unknown} value - value to serialize.
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - number handling.
 * @returns {string} canonical JSON text.
 */
export function canonicalJson(value, options) {
  return canonicalize(value, options)
}

/**
 * Human-facing JSON file text: 2-space indent, sorted keys, one trailing newline.
 * @param {unknown} value - value to serialize.
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - number handling.
 * @returns {string} file text.
 */
export function jsonText(value, options) {
  return text(value, options)
}

/**
 * SHA-256 of a value's canonical JSON encoding.
 * @param {unknown} value - value to hash.
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - number handling.
 * @returns {string} lowercase hex digest.
 */
export function digestJson(value, options) {
  return createHash('sha256').update(canonicalize(value, options), 'utf8').digest('hex')
}

export { JsonSyntaxError, formatFloat, formatInt, quoteString } from './python-json.js'
