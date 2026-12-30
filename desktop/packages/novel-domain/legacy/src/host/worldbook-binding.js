/**
 * Which world books participate, at each scope.
 *
 * The design document separates **binding** ("which books take part") from
 * **activation** ("which entries hit") from **compilation** ("where they are
 * inserted"), and requires that the three not be mixed into one keyword search
 * function (§7.1). The activation engine already takes an explicit `books` array;
 * this module is what decides its contents.
 *
 * ## Why it has to exist
 *
 * Before this module, "which books participate" had no answer at all: the tester
 * activated whatever the caller happened to pass, and the generation path either
 * activated nothing (the defect) or activated every book in the store (the
 * placeholder that replaced it). Neither is a binding layer.
 *
 * ## Scopes, most specific first
 *
 * §7.1 lists six: project global, current session, persona, character main and
 * additional books, volume override, and a one-off task set. They are resolved in
 * that order of **specificity**, and the order is part of the answer — a volume
 * override must be able to put a book ahead of a project default, and the result
 * has to say which scope each book came from.
 *
 * ## Deduplication is not just `bookId`
 *
 * §7.4 (`:441`) is explicit: the loading stage must keep the source scope of each
 * book, and when one book enters through several scopes it must be deduplicated
 * **and its ordering provenance recorded** — "not merely deduplicated by
 * `bookId + uid` and then ordered arbitrarily". So the return value carries a
 * `sources` entry per book listing every scope it entered from, in resolution
 * order, alongside the scope that decided its position.
 *
 * @module host/worldbook-binding
 */

import { join } from 'node:path'

import { atomicWriteJson, readTextIfExists } from '../lib/fsx.js'
import { listWorldbooks } from '../compat/worldbook-import.js'

/** Bindings file path relative to the work root. */
export const WORLDBOOK_BINDING_RELATIVE = '.novel-workshop/worldbook-bindings.json'

/**
 * The six scopes, **most specific first**.
 *
 * Order is precedence: when the same book is bound at more than one scope, the
 * earliest scope in this list decides where it sits in the resolved array. The
 * list is frozen because the order is a contract, not a convenience.
 *
 * @type {Readonly<string[]>}
 */
export const BINDING_SCOPES = Object.freeze(['task', 'volume', 'character', 'persona', 'session', 'project'])

/** Scopes that represent durable work configuration and can be edited in the UI. */
export const PERSISTED_BINDING_SCOPES = Object.freeze(['volume', 'character', 'project'])

/**
 * Where one work's project-level bindings live.
 * @param {string} root - work root.
 * @returns {string} the absolute path.
 */
export function worldbookBindingsPath(root) {
  return join(root, ...WORLDBOOK_BINDING_RELATIVE.split('/'))
}

/**
 * Read the bindings document, or an empty one.
 *
 * An unreadable document is treated as empty rather than fatal: losing the binding
 * degrades the result (fewer books) but must not stop a generation.
 *
 * @param {string} root - work root.
 * @returns {{version: number, scopes: Record<string, unknown>}} the document.
 */
export function readWorldbookBindings(root) {
  const empty = { version: 1, scopes: {} }
  if (typeof root !== 'string' || root === '') return empty
  let text
  try {
    text = readTextIfExists(worldbookBindingsPath(root))
  } catch {
    return empty
  }
  if (text === null || text === undefined || String(text).trim() === '') return empty
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    const scopes = parsed.scopes !== null && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes)
      ? parsed.scopes
      : {}
    return { version: 1, scopes }
  } catch {
    return empty
  }
}

/**
 * Write the bindings document.
 * @param {string} root - work root.
 * @param {object} scopes - the scope map.
 * @returns {void}
 */
export function writeWorldbookBindings(root, scopes) {
  atomicWriteJson(worldbookBindingsPath(root), { version: 1, scopes })
}

/**
 * The key a scope uses inside the document.
 *
 * `project` and `persona` are one list each; `volume` and `character` are maps keyed
 * by the volume id and resolved character display name. `task` is a per-call set,
 * while `session` is Host runtime state; neither is stored in this work file.
 *
 * @param {string} scope - one of {@link BINDING_SCOPES}.
 * @param {string} key - the scope's key, empty for the unkeyed scopes.
 * @returns {string} a stable storage key.
 */
function scopeSlot(scope, key) {
  return key === '' ? scope : `${scope}:${key}`
}

/**
 * Read one scope's book ids.
 * @param {object} scopes - the scope map.
 * @param {string} scope - the scope name.
 * @param {string} key - the scope's key.
 * @returns {string[]} the book ids, in stored order.
 */
function idsOf(scopes, scope, key) {
  const slot = scopes[scopeSlot(scope, key)]
  return Array.isArray(slot) ? slot.filter((id) => typeof id === 'string' && id !== '') : []
}

/**
 * Bind one book at one scope.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ scope, key, bookId }`.
 * @returns {{ok: boolean, reason: string, ids: string[]}} the scope's ids after the change.
 */
export function bindWorldbook(root, request) {
  const scope = request?.scope
  if (!BINDING_SCOPES.includes(scope)) {
    return { ok: false, reason: `未知作用域：${String(scope)}（可用：${BINDING_SCOPES.join(' / ')}）`, ids: [] }
  }
  if (scope === 'task') {
    return { ok: false, reason: 'task 是单次调用覆盖，请通过 taskBooks 传入，不会保存到作品绑定。', ids: [] }
  }
  if (scope === 'session') {
    return { ok: false, reason: 'session 绑定需要 Host 提供真实运行时会话来源；当前不可保存为作品绑定。', ids: [] }
  }
  if (scope === 'persona') {
    return { ok: false, reason: '当前生成链路没有独立 persona 来源；persona 绑定暂不可保存。', ids: [] }
  }
  const bookId = typeof request?.bookId === 'string' ? request.bookId : ''
  if (bookId === '') return { ok: false, reason: '缺少 bookId', ids: [] }
  const key = typeof request?.key === 'string' ? request.key : ''
  const document = readWorldbookBindings(root)
  const slot = scopeSlot(scope, key)
  const current = idsOf(document.scopes, scope, key)
  const ids = current.includes(bookId) ? current : [...current, bookId]
  writeWorldbookBindings(root, { ...document.scopes, [slot]: ids })
  return { ok: true, reason: '', ids }
}

/**
 * Unbind one book from one scope.
 * @param {string} root - work root.
 * @param {object} request - `{ scope, key, bookId }`.
 * @returns {{ok: boolean, reason: string, ids: string[]}} the scope's ids after the change.
 */
export function unbindWorldbook(root, request) {
  const scope = request?.scope
  if (!BINDING_SCOPES.includes(scope)) {
    return { ok: false, reason: `未知作用域：${String(scope)}`, ids: [] }
  }
  const bookId = typeof request?.bookId === 'string' ? request.bookId : ''
  if (bookId === '') return { ok: false, reason: '缺少 bookId', ids: [] }
  const key = typeof request?.key === 'string' ? request.key : ''
  const document = readWorldbookBindings(root)
  const slot = scopeSlot(scope, key)
  const ids = idsOf(document.scopes, scope, key).filter((id) => id !== bookId)
  const scopes = { ...document.scopes }
  if (ids.length === 0) delete scopes[slot]
  else scopes[slot] = ids
  writeWorldbookBindings(root, scopes)
  return { ok: true, reason: '', ids }
}

/**
 * List every stored binding in one work, flattened for display. Runtime-only
 * scopes are included when found in older files so the UI can offer cleanup.
 * @param {string} root - work root.
 * @returns {{scope: string, key: string, bookId: string}[]} one row per binding.
 */
export function listBindings(root) {
  const document = readWorldbookBindings(root)
  const rows = []
  for (const scope of BINDING_SCOPES) {
    for (const [slot, value] of Object.entries(document.scopes)) {
      if (!Array.isArray(value)) continue
      const separator = slot.indexOf(':')
      const slotScope = separator < 0 ? slot : slot.slice(0, separator)
      const slotKey = separator < 0 ? '' : slot.slice(separator + 1)
      if (slotScope !== scope) continue
      for (const bookId of value) {
        if (typeof bookId === 'string' && bookId !== '') rows.push({ scope, key: slotKey, bookId })
      }
    }
  }
  return rows
}

/**
 * Resolve the books that participate for one generation.
 *
 * @param {object} request - the binding request.
 * @param {string} request.root - work root.
 * @param {string} [request.volume] - the volume under generation.
 * @param {string} [request.characterName] - the focus character's display name.
 * @param {string} [request.characterId] - the explicitly selected stable identity.
 * @param {string[]} [request.characterNames] - unambiguous historical binding names.
 * @param {string} [request.characterKey] - the focus character's avatar key.
 * @param {string} [request.persona] - the active persona's name.
 * @param {string} [request.sessionId] - the session.
 * @param {string[]} [request.taskBooks] - a one-off set for this call only.
 * @param {Map<string, string[]>} [request.sessions] - session-scoped bindings, held by the Host.
 * @returns {{books: {bookId: string, revision: number|undefined}[], sources: {bookId: string, scopes: string[], decidedBy: string, position: number}[], missing: string[], available: number}} the resolution.
 */
export function resolveBoundBooks(request) {
  const root = typeof request?.root === 'string' ? request.root : ''
  const available = root === '' ? [] : listWorldbooks(root)
  const known = new Map(available.map((book) => [book.bookId, book]))

  const document = readWorldbookBindings(root)
  const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
  const sessions = request?.sessions instanceof Map ? request.sessions : new Map()
  const sessionIds = sessionId !== '' && sessions.has(sessionId) ? sessions.get(sessionId) : []
  const characterKeys = [...new Set([request?.characterId,request?.characterName,...(Array.isArray(request?.characterNames)?request.characterNames:[])])]
    .filter(key=>typeof key==='string'&&key!=='')

  /** The candidate sets, most specific first. `task` is per-call and never stored. */
  const candidates = [
    { scope: 'task', ids: Array.isArray(request?.taskBooks) ? request.taskBooks : [] },
    { scope: 'volume', ids: idsOf(document.scopes, 'volume', typeof request?.volume === 'string' ? request.volume : '') },
    { scope: 'character', ids: characterKeys.flatMap(key=>idsOf(document.scopes,'character',key)) },
    { scope: 'persona', ids: idsOf(document.scopes, 'persona', typeof request?.persona === 'string' ? request.persona : '') },
    { scope: 'session', ids: Array.isArray(sessionIds) ? sessionIds : [] },
    { scope: 'project', ids: idsOf(document.scopes, 'project', '') },
  ]

  /** @type {Map<string, {bookId: string, scopes: string[], decidedBy: string, position: number}>} */
  const seen = new Map()
  const missing = []
  for (const { scope, ids } of candidates) {
    for (const bookId of ids) {
      if (typeof bookId !== 'string' || bookId === '') continue
      if (!known.has(bookId)) {
        // A binding that names a book the store does not have is reported rather
        // than dropped: an author who bound a book and then deleted it needs to
        // know the binding is dangling, not silently lose the entry.
        if (!missing.includes(bookId)) missing.push(bookId)
        continue
      }
      const existing = seen.get(bookId)
      if (existing === undefined) {
        seen.set(bookId, { bookId, scopes: [scope], decidedBy: scope, position: seen.size })
      } else {
        // Entered through several scopes: record every one, but the position was
        // already decided by the most specific scope that named it.
        existing.scopes.push(scope)
      }
    }
  }

  const sources = [...seen.values()].sort((left, right) => left.position - right.position)
  return {
    books: sources.map((source) => ({
      bookId: source.bookId,
      revision: known.get(source.bookId)?.revision,
    })),
    sources,
    missing,
    available: available.length,
  }
}
