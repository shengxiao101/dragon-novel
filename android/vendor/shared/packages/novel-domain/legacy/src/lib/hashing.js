/**
 * Stable hashing helpers used by plans, manifests, and context packs.
 *
 * Digests produced here must equal the ones the legacy Python implementation
 * wrote into existing projects, so canonical JSON comes from
 * {@link module:lib/python-json} rather than `JSON.stringify`.
 *
 * @module lib/hashing
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { canonicalJson } from './python-json.js'

const CHUNK_BYTES = 1024 * 1024

/**
 * SHA-256 of a file's raw bytes, streamed in 1 MiB chunks.
 * @param {string} path - file path.
 * @returns {Promise<string>} lowercase hex digest.
 */
export async function sha256File(path) {
  const handle = await open(path, 'rb')
  try {
    const digest = createHash('sha256')
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, null)
      if (bytesRead === 0) break
      digest.update(buffer.subarray(0, bytesRead))
    }
    return digest.digest('hex')
  } finally {
    await handle.close()
  }
}

/**
 * SHA-256 of a file's raw bytes.
 * @param {string} path - file path.
 * @returns {string} lowercase hex digest.
 */
export function sha256FileSync(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * SHA-256 of a UTF-8 string.
 * @param {string} text - text to hash.
 * @returns {string} lowercase hex digest.
 */
export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * SHA-256 of a value's canonical JSON encoding.
 * @param {unknown} value - value to hash.
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - number handling.
 * @returns {string} lowercase hex digest.
 */
export function digestJson(value, options) {
  return sha256Text(canonicalJson(value, options))
}

/**
 * Short display form of a digest, used in human-facing plan summaries.
 * @param {string} digest - full hex digest.
 * @param {number} [length] - number of leading characters to keep.
 * @returns {string} truncated digest.
 */
export function shortDigest(digest, length = 12) {
  return typeof digest === 'string' ? digest.slice(0, length) : ''
}
