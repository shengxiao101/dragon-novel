/**
 * Field-catalog access for the Tavern compatibility layer.
 *
 * The catalogs under `assets/compat/` were extracted from the frozen local
 * SillyTavern source (1.18.0) and carry one entry per setting: its JSON path, its
 * type, its default, the source file and line that define it, and a confidence
 * marker. They are the evidence behind every compatibility claim the plugin
 * makes, so the layer reads them instead of restating field names in code.
 *
 * The catalogs are **data**: this module only loads, indexes, and validates
 * them. It never writes, and it never invents an entry that the extraction did
 * not find.
 *
 * @module compat/field-catalog
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Directory holding the extracted catalogs, relative to the package root. */
export const CATALOG_DIR = join(here, '..', '..', 'assets', 'compat')

/**
 * The directory the catalogs are read from.
 *
 * `DSH_NOVEL_WORKSHOP_CATALOG_DIR` overrides the shipped directory, and it is
 * read at **call time** rather than at module load.
 *
 * The override exists because the only way to exercise a *malformed* catalog used
 * to be rewriting the shipped one in place. `assets/compat/*.json` is the
 * evidence behind every compatibility claim the plugin makes, so a test that
 * corrupts it and restores it in a `finally` leaves the release tree holding a
 * broken evidence file if the process dies in between — and it churns the file's
 * timestamp on every single run, which shows up as a meaningless diff in a
 * release tree. A scratch directory has neither problem.
 *
 * @returns {string} an absolute directory path.
 */
export function catalogDirectory() {
  const override = process.env.DSH_NOVEL_WORKSHOP_CATALOG_DIR
  if (typeof override === 'string' && override.trim() !== '') return override
  return CATALOG_DIR
}

/**
 * @typedef {object} CatalogField
 * @property {string} source - Tavern source file the field was found in.
 * @property {number} line - line that defines or reads it.
 * @property {string} path - JSON path, for example `data.prompts[].identifier`.
 * @property {string} type - JSON type or literal enum.
 * @property {string} [default] - value the source writes.
 * @property {string} area - functional area, for example `采样与长度`.
 * @property {string} [ui] - suggested control.
 * @property {string} stage - when it takes effect: `导入` / `编译` / `发送` / `仅展示`.
 * @property {string} [backend] - backend condition.
 * @property {string} [acceptance] - acceptance id from the design document.
 * @property {'high'|'medium'|'low'} [confidence] - extraction confidence.
 * @property {string} [note] - Chinese explanation.
 */

/** Catalog file names, keyed by the area they describe. */
export const CATALOGS = Object.freeze({
  prompts: 'preset-prompts.json',
  sampling: 'preset-sampling.json',
  worldbook: 'worldbook-fields.json',
  macros: 'macro-environment.json',
})

/** Loaded catalogs, keyed by area. Populated on first access. */
const cache = new Map()

/**
 * Load one catalog.
 *
 * Contract: a missing or malformed catalog is a hard failure with a stable
 * code, not a silent empty result. Compatibility claims rest on this data, so a
 * deployment that cannot read it must say so rather than report "no
 * incompatibilities".
 *
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {object} the parsed catalog.
 * @throws {Error} with `code: 'CATALOG_MISSING'` or `code: 'CATALOG_INVALID'`.
 */
export function loadCatalog(area) {
  if (cache.has(area)) return cache.get(area)
  const fileName = CATALOGS[area]
  if (fileName === undefined) {
    throw catalogError('CATALOG_UNKNOWN', `未知的字段目录：${area}`)
  }
  const path = join(catalogDirectory(), fileName)
  if (!existsSync(path)) {
    throw catalogError('CATALOG_MISSING', `字段目录缺失：${path}`)
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw catalogError('CATALOG_INVALID', `字段目录无法解析：${path}（${error.message}）`)
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.fields)) {
    throw catalogError('CATALOG_INVALID', `字段目录结构非法（缺少 fields 数组）：${path}`)
  }
  // 逐条检查，而不是只看 `fields` 是不是数组。目录的**条目**才是调用方解引用的对象：
  // `preset-revision.js` 的 `knownPathsFor` 直接读 `field.path` 并调用
  // `path.startsWith(...)`。一个 `null` 条目或一个缺 `path` 的条目会让那句变成
  // `TypeError: Cannot read properties of null`，从兼容层里冒出来 —— 而本模块的契约
  // 恰恰是"目录读不动就是带稳定码的硬失败，不是静默空结果"（见 {@link loadCatalog}）。
  // 缺 `path` 的条目没有任何合法含义：它是这张表里唯一的定位键。
  for (let index = 0; index < parsed.fields.length; index += 1) {
    const entry = parsed.fields[index]
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw catalogError('CATALOG_INVALID', `字段目录第 ${index} 条不是对象：${path}`)
    }
    if (typeof entry.path !== 'string' || entry.path === '') {
      throw catalogError('CATALOG_INVALID', `字段目录第 ${index} 条缺少非空字符串 path：${path}`)
    }
  }
  cache.set(area, parsed)
  return parsed
}

/**
 * Every field of one catalog.
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {CatalogField[]} field entries.
 */
export function fieldsOf(area) {
  return loadCatalog(area).fields
}

/**
 * Index one catalog's fields by their JSON path.
 *
 * A path that appears more than once keeps the first entry; the extraction
 * reports duplicates separately, so this is a lookup convenience rather than a
 * uniqueness guarantee.
 *
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {Map<string, CatalogField>} path → field.
 */
export function fieldsByPath(area) {
  const index = new Map()
  for (const field of fieldsOf(area)) {
    if (!index.has(field.path)) index.set(field.path, field)
  }
  return index
}

/**
 * Fields whose `stage` marks them as sent to the backend.
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {CatalogField[]} fields applied when the request is compiled or sent.
 */
export function transmissionFields(area) {
  return fieldsOf(area).filter((field) => field.stage === '发送' || field.stage === '编译')
}

/**
 * Fields the extraction could not fully confirm.
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {CatalogField[]} entries marked `confidence: 'low'`.
 */
export function lowConfidenceFields(area) {
  return fieldsOf(area).filter((field) => field.confidence === 'low')
}

/**
 * Distinct functional areas present in one catalog, in first-seen order.
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {string[]} area names.
 */
export function areasOf(area) {
  const seen = []
  for (const field of fieldsOf(area)) {
    if (!seen.includes(field.area)) seen.push(field.area)
  }
  return seen
}

/**
 * Constants declared alongside one catalog.
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @returns {Record<string, unknown>} constants table, or `{}` when none exist.
 */
export function constantsOf(area) {
  const catalog = loadCatalog(area)
  return catalog.constants ?? {}
}

/**
 * Look up one constant by name.
 * @param {'prompts'|'sampling'|'worldbook'|'macros'} area - catalog area.
 * @param {string} name - constant name.
 * @returns {unknown} the value, or `undefined` when the catalog does not declare it.
 */
export function constantValue(area, name) {
  return constantsOf(area)[name]
}

/**
 * Summary of every catalog, for the compatibility report and diagnostics.
 * @returns {{area: string, file: string, fields: number, areas: number, lowConfidence: number}[]} one row per catalog.
 */
export function catalogSummary() {
  const rows = []
  for (const [area, file] of Object.entries(CATALOGS)) {
    try {
      const fields = fieldsOf(area)
      rows.push({
        area,
        file,
        fields: fields.length,
        areas: areasOf(area).length,
        lowConfidence: lowConfidenceFields(area).length,
      })
    } catch (error) {
      rows.push({ area, file, fields: 0, areas: 0, lowConfidence: 0, error: error.message })
    }
  }
  return rows
}

/**
 * Clear the load cache. Exported for tests that swap the catalog on disk.
 * @returns {void}
 */
export function resetCatalogCache() {
  cache.clear()
}

/**
 * Build one catalog failure.
 * @param {string} code - stable diagnostic code.
 * @param {string} reason - Chinese explanation.
 * @returns {Error} the error, with `code` set.
 */
function catalogError(code, reason) {
  const error = new Error(`${code}: ${reason}`)
  error.code = code
  return error
}