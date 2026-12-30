/**
 * Durable timed-effect state for world-book activation.
 *
 * Why this exists (audit P2-2). The activation engine computes sticky / cooldown /
 * delay correctly and returns the changes it *would* make as a `timedEffectDiff` —
 * deliberately **not** applying them, because an abandoned candidate must not
 * advance the world's clock (design §7.5). But nothing persisted the state either,
 * so every activation started from an empty clock: a `sticky: 2` entry stayed
 * active forever, a `cooldown: 3` entry never cooled down, and a `delay: 1` entry
 * never became available. The engine was right and the product had no memory.
 *
 * ## The two units, kept explicit
 *
 * §7.5 requires the unit to be visible rather than implied:
 *
 * - `chat_message` — tavern mode; the position advances per scanned message.
 * - `adopted_chapter_step` — novel mode; the position advances per **adopted
 *   chapter**, which is what a novel actually has instead of a chat log.
 *
 * The unit is stored with the state, and `loadWorldbookState` reports a unit
 * change rather than silently reinterpreting an existing position.
 *
 * ## Stage, then commit
 *
 * An activation computes a diff; generation **stages** it after compilation and
 * adoption **commits** it. Preview never stages; a rejected draft leaves the clock untouched;
 * a submission that is actually committed applies exactly the diff that was
 * staged for it. That is the whole contract, and it is why the pending diff is
 * stored beside the state instead of being applied on the spot.
 *
 * @module host/worldbook-state
 */

import { join } from 'node:path'
import { sha256Text } from '../lib/hashing.js'

import { atomicWriteJson, readTextIfExists } from '../lib/fsx.js'
import { createActivationState } from '../compat/worldbook-activate.js'

/** State file path relative to the work root. */
export const WORLDBOOK_STATE_RELATIVE = '.novel-workshop/worldbook-state.json'

/** The two units the engine recognises, with the meaning each carries. */
export const WORLDBOOK_STATE_UNITS = Object.freeze(['chat_message', 'adopted_chapter_step'])

/** Identity of the clock and timed effects used during one activation. */
export function worldbookStateFingerprint(state) {
  return sha256Text(JSON.stringify({
    unit: String(state?.unit ?? ''),
    position: Number.isFinite(state?.position) ? state.position : 0,
    sticky: state?.sticky ?? {},
    cooldown: state?.cooldown ?? {},
  }))
}

/**
 * Where one work's activation state lives.
 * @param {string} root - work root.
 * @returns {string} the absolute path.
 */
export function worldbookStatePath(root) {
  return join(root, ...WORLDBOOK_STATE_RELATIVE.split('/'))
}

/**
 * Read the state file, or `null` when it is absent or unreadable.
 *
 * An unreadable file is treated as absent rather than fatal: losing the timed
 * clock degrades activation (entries re-activate once) but must not stop a
 * generation, and the caller reports the reset.
 *
 * @param {string} root - work root.
 * @returns {object|null} the parsed document, or `null`.
 */
export function readWorldbookStateFile(root) {
  if (typeof root !== 'string' || root === '') return null
  let text
  try {
    text = readTextIfExists(worldbookStatePath(root))
  } catch {
    return null
  }
  if (text === null || text === undefined || String(text).trim() === '') return null
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Load the timed state for one work, ready to pass to `activate`.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ unit }`, the unit the caller is working in.
 * @returns {{state: object, unitChanged: boolean, previousUnit: string|null, pending: object|null}} the state and what was found.
 */
export function loadWorldbookState(root, options = {}) {
  const document = readWorldbookStateFile(root)
  const storedUnit = document !== null && typeof document.unit === 'string' ? document.unit : null
  // An explicit unit that differs from the stored one is a **unit change** and is
  // reported. Omitting the unit means "whatever this work is already counting" —
  // defaulting to the tavern unit instead silently rewrote a chapter-step clock as
  // a message clock and reset the position on every read.
  const explicit = WORLDBOOK_STATE_UNITS.includes(options.unit) ? options.unit : null
  const unit = explicit ?? storedUnit ?? WORLDBOOK_STATE_UNITS[0]
  if (document === null) {
    return { state: createActivationState({ unit }), unitChanged: false, previousUnit: null, pending: null }
  }
  const previousUnit = storedUnit
  const unitChanged = previousUnit !== null && explicit !== null && previousUnit !== explicit
  // Built directly rather than through `createActivationState`, which always
  // returns **empty** sticky / cooldown containers — it takes `unit` and
  // `position` only. Routing the persisted maps through it silently discarded the
  // whole clock on every load, which is the defect this module exists to fix.
  const state = {
    unit,
    position: unitChanged ? 0 : (Number.isFinite(document.position) ? document.position : 0),
    sticky: unitChanged ? {} : { ...(document.sticky ?? {}) },
    cooldown: unitChanged ? {} : { ...(document.cooldown ?? {}) },
    ...(Array.isArray(document.adoptedRecords) && !unitChanged
      ? { adoptedRecords: document.adoptedRecords.filter(id => typeof id === 'string') } : {}),
  }
  return { state, unitChanged, previousUnit, pending: document.pending ?? null }
}

/**
 * Write the timed state back.
 *
 * @param {string} root - work root.
 * @param {object} state - the state from {@link loadWorldbookState}.
 * @param {object} [options] - `{ pending }`, a staged diff to carry alongside.
 * @returns {void}
 */
export function saveWorldbookState(root, state, options = {}) {
  atomicWriteJson(worldbookStatePath(root), {
    version: 1,
    unit: state.unit,
    position: state.position,
    sticky: state.sticky ?? {},
    cooldown: state.cooldown ?? {},
    pending: options.pending ?? null,
    ...(Array.isArray(state.adoptedRecords) ? { adoptedRecords: [...new Set(state.adoptedRecords)] } : {}),
  })
}

/**
 * Record a diff as **pending** without applying it.
 *
 * Called by every activation that has not been adopted. The diff is stored beside
 * the state, so a later commit applies exactly what this activation computed even
 * if the state file moved on in between — and so a discarded draft can be dropped
 * without having touched the clock.
 *
 * @param {string} root - work root.
 * @param {object} diff - the `timedEffectDiff` from an activation.
 * @param {object} [options] - `{ unit, position, recordId }`.
 * @returns {{staged: boolean, ops: number, reason: string}} what happened.
 */
export function stageWorldbookEffects(root, diff, options = {}) {
  const ops = Array.isArray(diff?.ops) ? diff.ops : []
  if (ops.length === 0) return { staged: false, ops: 0, reason: 'nothing_to_stage' }
  const loaded = loadWorldbookState(root, { unit: options.unit ?? diff?.unit })
  const recordId = typeof options.recordId === 'string' && options.recordId !== '' ? options.recordId : null
  if (loaded.pending !== null) {
    const sameRecord = recordId !== null && loaded.pending.recordId === recordId
    const sameDiff = JSON.stringify(loaded.pending.ops) === JSON.stringify(ops)
    if (sameRecord && sameDiff) {
      return { staged: true, ops: ops.length, reason: 'already_staged' }
    }
    // The store has one pending slot. Never let a later candidate replace the diff
    // an earlier candidate is waiting to commit or discard.
    return { staged: false, ops: 0, reason: 'pending_effects_unresolved' }
  }
  // The staged diff carries the position it was computed at, so a commit can tell
  // whether the clock moved underneath it.
  saveWorldbookState(root, loaded.state, {
    pending: {
      ops,
      unit: loaded.state.unit,
      position: loaded.state.position,
      recordId,
      stagedAt: new Date().toISOString(),
    },
  })
  return { staged: true, ops: ops.length, reason: '' }
}

/**
 * Apply the pending diff and clear it.
 *
 * This is the adoption point. It applies the **staged** diff, not a freshly
 * computed one, so what is committed is what was approved.
 *
 * `advance` moves the clock by that many steps **after** the effects are applied,
 * and it matters more than it looks: `diffTimedEffects` treats an effect whose
 * `start` equals the current position as "not advanced" and deletes it
 * (`worldbook-activate.js:1390-1394`, mirroring the source). So a clock that never
 * advances has no stickiness at all — one step per adopted unit is what makes the
 * effect survive into the next activation.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ recordId, advance }`; record-scoped when pending has an owner.
 * @returns {{committed: boolean, ops: number, unit: string, position: number, reason: string}} what happened.
 */
export function commitWorldbookEffects(root, options = {}) {
  const loaded = loadWorldbookState(root)
  const pending = loaded.pending
  if (pending === null || !Array.isArray(pending.ops) || pending.ops.length === 0) {
    return { committed: false, ops: 0, unit: loaded.state.unit, position: loaded.state.position, reason: 'nothing_pending' }
  }
  if (typeof pending.recordId === 'string' && pending.recordId !== '') {
    if (typeof options.recordId !== 'string' || options.recordId === '') {
      return { committed: false, ops: 0, unit: loaded.state.unit, position: loaded.state.position, reason: 'record_id_required' }
    }
    if (pending.recordId !== options.recordId) {
      return { committed: false, ops: 0, unit: loaded.state.unit, position: loaded.state.position, reason: 'record_mismatch' }
    }
  }
  applyOps(loaded.state, pending.ops)
  const base = Number.isFinite(pending.position) ? pending.position : loaded.state.position
  const advance = Number.isFinite(options.advance) ? Math.max(0, options.advance) : 0
  loaded.state.position = base + advance
  if (typeof options.adoptionId === 'string' && options.adoptionId !== '') {
    loaded.state.adoptedRecords = [...new Set([...(loaded.state.adoptedRecords ?? []), options.adoptionId])]
  }
  saveWorldbookState(root, loaded.state, { pending: null })
  return { committed: true, ops: pending.ops.length, unit: loaded.state.unit, position: loaded.state.position, reason: '' }
}

/**
 * Drop the pending diff without applying it.
 *
 * The counterpart of {@link commitWorldbookEffects}: a rejected draft, a cancelled
 * run or a discarded candidate leaves the clock exactly where it was.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ recordId }`; record-scoped when pending has an owner.
 * @returns {{discarded: boolean, ops: number, reason: string}} what happened.
 */
export function discardWorldbookEffects(root, options = {}) {
  const loaded = loadWorldbookState(root)
  const pending = loaded.pending
  if (pending === null) return { discarded: false, ops: 0, reason: 'nothing_pending' }
  if (typeof pending.recordId === 'string' && pending.recordId !== '') {
    if (typeof options.recordId !== 'string' || options.recordId === '') {
      return { discarded: false, ops: 0, reason: 'record_id_required' }
    }
    if (pending.recordId !== options.recordId) {
      return { discarded: false, ops: 0, reason: 'record_mismatch' }
    }
  }
  saveWorldbookState(root, loaded.state, { pending: null })
  return { discarded: true, ops: Array.isArray(pending.ops) ? pending.ops.length : 0, reason: '' }
}

/**
 * Advance the clock by one step.
 *
 * The unit decides what a step is: a scanned message in tavern mode, an adopted
 * chapter in novel mode (design §7.5). Called once per committed step, after the
 * effects of that step have been applied.
 *
 * @param {string} root - work root.
 * @param {number} [steps] - how many steps to advance; defaults to one.
 * @returns {{unit: string, position: number}} the new clock reading.
 */
export function advanceWorldbookClock(root, steps = 1) {
  const loaded = loadWorldbookState(root)
  const by = Number.isFinite(steps) ? steps : 1
  loaded.state.position = Math.max(0, loaded.state.position + by)
  saveWorldbookState(root, loaded.state, { pending: loaded.pending })
  return { unit: loaded.state.unit, position: loaded.state.position }
}

/**
 * Apply one staged operation to a state object.
 *
 * The shape mirrors `applyTimedEffectDiff` in `worldbook-activate.js`; this local
 * copy exists so the store can commit a document it read from disk without
 * reaching into the engine's private clone helper. The two are kept in step by
 * `tests/worldbook-state.test.mjs`, which commits through both paths and compares.
 *
 * @param {object} state - the state to modify in place.
 * @param {object[]} ops - the staged operations.
 * @returns {void}
 */
function applyOps(state, ops) {
  for (const op of ops) {
    if (op.op === 'delete') {
      if (state[op.type] && op.key in state[op.type]) delete state[op.type][op.key]
    } else if (op.op === 'set') {
      state[op.type] = state[op.type] ?? {}
      state[op.type][op.key] = op.effect
    }
  }
}
