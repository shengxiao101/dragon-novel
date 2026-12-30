/**
 * Durable world-book global settings.
 *
 * Why this exists (audit P2-4). `resolveSettings` in `worldbook-activate.js` reads
 * thirteen settings and takes them from its caller; nothing persisted them and
 * nothing showed them. So the values a generation actually ran with were whatever
 * the call site happened to pass — which is to say, the engine's defaults, always.
 * An author could not set scan depth, the token budget, the recursion cap or the
 * character strategy, and could not see that they were at their defaults.
 *
 * ## Defaults live in one place
 *
 * {@link DEFAULT_WORLDBOOK_SETTINGS} mirrors the defaults in `resolveSettings`
 * exactly. It is a **second** declaration, which this codebase treats as a defect
 * (ADR-008), so `tests/worldbook-settings.test.mjs` asserts the two agree by
 * calling `resolveSettings` with no overrides and comparing key by key. If the
 * engine's defaults move, that test fails rather than the product quietly running
 * on stale numbers.
 *
 * ## Types are declared, not inferred
 *
 * Each setting carries its type and, for the enum, its legal values. A stored value
 * of the wrong type is **rejected by name** rather than coerced: `world_info_depth`
 * of `"2"` would compare as a string against a number in the engine's depth
 * arithmetic, which is the kind of mismatch that produces a wrong scan window
 * without an error.
 *
 * ## `world_info_overflow_alert`
 *
 * The audit recorded this one as a **dead setting** — parsed, never read. In
 * SillyTavern it raises a toast when the world-info budget overflows
 * (`world-info.js:4569`). Here it gates a `WORLD_INFO_OVERFLOW` warning on an
 * activation whose budget overflowed, which is the same information delivered
 * through the channel this plugin actually has.
 *
 * @module host/worldbook-settings
 */

import { join } from 'node:path'

import { atomicWriteJson, readTextIfExists } from '../lib/fsx.js'

/** Settings file path relative to the work root. */
export const WORLDBOOK_SETTINGS_RELATIVE = '.novel-workshop/worldbook-settings.json'

/**
 * The thirteen settings, their types, and their legal values.
 *
 * `character_strategy` is the only enum: 0 = even, 1 = character-first,
 * 2 = global-first, 3 = character-only (`world-info.js:232-238`).
 *
 * @type {Readonly<Record<string, {type: string, values?: number[]}>>}
 */
export const WORLDBOOK_SETTING_SPECS = Object.freeze({
  world_info_depth: { type: 'number' },
  world_info_min_activations: { type: 'number' },
  world_info_min_activations_depth_max: { type: 'number' },
  world_info_budget: { type: 'number' },
  world_info_budget_cap: { type: 'number' },
  world_info_include_names: { type: 'boolean' },
  world_info_recursive: { type: 'boolean' },
  world_info_max_recursion_steps: { type: 'number' },
  world_info_character_strategy: { type: 'number', values: [0, 1, 2, 3] },
  world_info_case_sensitive: { type: 'boolean' },
  world_info_match_whole_words: { type: 'boolean' },
  world_info_use_group_scoring: { type: 'boolean' },
  world_info_overflow_alert: { type: 'boolean' },
})

/**
 * The engine's defaults, as `resolveSettings` declares them.
 *
 * Kept in step with `worldbook-activate.js` by a test, not by discipline.
 *
 * @type {Readonly<Record<string, number|boolean>>}
 */
export const DEFAULT_WORLDBOOK_SETTINGS = Object.freeze({
  world_info_depth: 2,
  world_info_min_activations: 0,
  world_info_min_activations_depth_max: 0,
  world_info_budget: 25,
  world_info_budget_cap: 0,
  world_info_include_names: true,
  world_info_recursive: false,
  world_info_max_recursion_steps: 0,
  world_info_character_strategy: 1,
  world_info_case_sensitive: false,
  world_info_match_whole_words: false,
  world_info_use_group_scoring: false,
  world_info_overflow_alert: false,
})

/**
 * Where one work's settings live.
 * @param {string} root - work root.
 * @returns {string} the absolute path.
 */
export function worldbookSettingsPath(root) {
  return join(root, ...WORLDBOOK_SETTINGS_RELATIVE.split('/'))
}

/**
 * Validate one setting value.
 *
 * @param {string} key - the setting name.
 * @param {unknown} value - the candidate.
 * @returns {{ok: boolean, reason: string}} the verdict.
 */
export function validateSetting(key, value) {
  const spec = WORLDBOOK_SETTING_SPECS[key]
  if (spec === undefined) return { ok: false, reason: `未知设置：${key}` }
  if (spec.type === 'boolean') {
    return typeof value === 'boolean'
      ? { ok: true, reason: '' }
      : { ok: false, reason: `${key} 必须是布尔值，实际是 ${value === null ? 'null' : typeof value}` }
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: `${key} 必须是有限数字，实际是 ${value === null ? 'null' : typeof value}` }
  }
  if (!Number.isInteger(value)) return { ok: false, reason: `${key} 必须是整数，实际是 ${value}` }
  if (value < 0) return { ok: false, reason: `${key} 不能为负，实际是 ${value}` }
  if (Array.isArray(spec.values) && !spec.values.includes(value)) {
    return { ok: false, reason: `${key} 只能是 ${spec.values.join(' / ')}，实际是 ${value}` }
  }
  return { ok: true, reason: '' }
}

/**
 * Load one work's settings, falling back to the engine's defaults.
 *
 * A value that fails validation is **dropped in favour of the default and
 * reported**, rather than loaded: a settings file edited by hand can contain
 * anything, and running a generation on a nonsense scan depth is worse than
 * running it on the default.
 *
 * @param {string} root - work root.
 * @returns {{settings: object, rejected: {key: string, reason: string}[], stored: boolean}} the settings and what was refused.
 */
export function loadWorldbookSettings(root) {
  const settings = { ...DEFAULT_WORLDBOOK_SETTINGS }
  const rejected = []
  if (typeof root !== 'string' || root === '') return { settings, rejected, stored: false }
  let text
  try {
    text = readTextIfExists(worldbookSettingsPath(root))
  } catch {
    return { settings, rejected, stored: false }
  }
  if (text === null || text === undefined || String(text).trim() === '') return { settings, rejected, stored: false }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { settings, rejected, stored: false }
  }
  const stored = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.settings !== null
    && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings)
    ? parsed.settings
    : {}
  for (const [key, value] of Object.entries(stored)) {
    const verdict = validateSetting(key, value)
    if (verdict.ok) settings[key] = value
    else rejected.push({ key, reason: verdict.reason })
  }
  return { settings, rejected, stored: true }
}

/**
 * Persist one work's settings.
 *
 * @param {string} root - work root.
 * @param {object} patch - the settings to change; anything absent keeps its stored
 *   or default value.
 * @returns {{ok: boolean, reason: string, settings: object, rejected: {key: string, reason: string}[]}} the outcome.
 */
export function saveWorldbookSettings(root, patch) {
  const failure = { ok: false, reason: '', settings: { ...DEFAULT_WORLDBOOK_SETTINGS }, rejected: [] }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ...failure, reason: '设置必须是一个对象' }
  }
  const current = loadWorldbookSettings(root)
  const next = { ...current.settings }
  const rejected = []
  for (const [key, value] of Object.entries(patch)) {
    const verdict = validateSetting(key, value)
    if (verdict.ok) next[key] = value
    else rejected.push({ key, reason: verdict.reason })
  }
  if (rejected.length > 0) {
    // Nothing is written when anything is rejected: a partial write would leave the
    // work on a mixture of old and new values, which is harder to reason about than
    // either state alone.
    return { ok: false, reason: rejected.map((item) => item.reason).join('；'), settings: current.settings, rejected }
  }
  atomicWriteJson(worldbookSettingsPath(root), { version: 1, settings: next })
  return { ok: true, reason: '', settings: next, rejected: [] }
}

/**
 * Reset one work's settings to the engine defaults.
 *
 * @param {string} root - work root.
 * @returns {{ok: boolean, reason: string, settings: object}} the outcome.
 */
export function resetWorldbookSettings(root) {
  if (typeof root !== 'string' || root === '') {
    return { ok: false, reason: '缺少作品根目录', settings: { ...DEFAULT_WORLDBOOK_SETTINGS } }
  }
  atomicWriteJson(worldbookSettingsPath(root), { version: 1, settings: { ...DEFAULT_WORLDBOOK_SETTINGS } })
  return { ok: true, reason: '', settings: { ...DEFAULT_WORLDBOOK_SETTINGS } }
}