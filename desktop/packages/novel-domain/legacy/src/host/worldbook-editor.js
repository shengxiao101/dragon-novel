/**
 * Book- and entry-level editing for the world-book library.
 *
 * Why this exists (audit P1-1d / P1-1e). The store could be written and read, but
 * only whole — there was no way to create an empty book, delete one, or change a
 * single entry. So the library was append-only from the import path, and the
 * world-book screen had no editor to offer: the third pane was a hardcoded
 * "the editor is not wired up" note.
 *
 * ## Editing produces a revision, never an overwrite
 *
 * `saveWorldbook` already refuses to reuse an occupied revision number, so every
 * edit here lands as a **new** revision with the previous one still on disk. That
 * is the property the design document requires, and it is why an edit is a `save`
 * rather than a patch-in-place.
 *
 * ## The original stays the original
 *
 * `rawOriginal` is what `exportRaw` promises to return byte-for-byte, so an edit
 * does **not** rewrite it: the raw file keeps the imported bytes and the normalized
 * copy carries the edit. That keeps the two exports meaning what they say — "the
 * file you imported" and "the current state" — instead of quietly making the first
 * one a lie. Each edit records what it changed in `edits`, so a revision can
 * explain itself.
 *
 * @module host/worldbook-editor
 */

import { existsSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  bookEntryKey,
  exportNormalized,
  exportRaw,
  importWorldbook,
  loadWorldbook,
  listWorldbooks,
  listWorldbookRevisions,
  saveWorldbook,
} from '../compat/worldbook-import.js'
import { buildDerivedEntry, checkStaleness, refreshDerivedEntry } from './worldbook-derived.js'
import { readWorldbookBindings, writeWorldbookBindings } from './worldbook-binding.js'

/**
 * An entry's stable identity inside its book.
 *
 * **Not `entry.entryKey`** — that field does not exist. The store attaches the key
 * at `entry._plugin.key`, formatted `bookId::uid` (`worldbook-import.js:1866`), and
 * a parallel `entryKeys` array carries the same strings in entry order. Addressing
 * entries by a field the store never writes is how an editor silently creates a
 * duplicate instead of updating: the lookup finds nothing and the write adds.
 *
 * @param {object} entry - one entry record.
 * @returns {string} the key, or `''` when the entry carries none.
 */
export function entryIdentity(entry) {
  const key = entry !== null && typeof entry === 'object' && entry._plugin !== null && typeof entry._plugin === 'object'
    ? entry._plugin.key
    : undefined
  return typeof key === 'string' ? key : ''
}

/**
 * Export one immutable world-book revision.
 *
 * @param {string} root - the work root.
 * @param {{bookId?: unknown, revision?: unknown, form?: unknown}} request - export selection.
 * @returns {{ok: boolean, code: string, reason: string, text: string, bytes: number, form: string, revision: number, bookId: string, sourceFormat: string}} result.
 */
export function exportWorldbook(root, request = {}) {
  const input = request !== null && typeof request === 'object' ? request : {}
  const bookId = typeof input.bookId === 'string' ? input.bookId : ''
  const form = typeof input.form === 'string' ? input.form : ''
  const failed = (code, reason, details = {}) => ({
    ok: false,
    code,
    reason,
    text: '',
    bytes: 0,
    form,
    revision: details.revision ?? 0,
    bookId: details.bookId ?? bookId,
    sourceFormat: details.sourceFormat ?? '',
  })

  if (typeof root !== 'string' || root === '' || bookId === '') {
    return failed('INPUT_INVALID', '缺少 root 或 bookId')
  }
  if (form !== 'raw' && form !== 'normalized') {
    return failed('EXPORT_FORM_INVALID', 'form 必须是 raw 或 normalized')
  }
  if (input.revision !== undefined && input.revision !== null
    && (!Number.isSafeInteger(input.revision) || input.revision < 1)) {
    return failed('REVISION_INVALID', 'revision 必须是正整数')
  }

  try {
    const record = loadWorldbook(root, bookId, input.revision ?? undefined)
    if (form === 'normalized' && record.rawOnly === true) {
      return failed(
        'WORLDBOOK_RAW_ONLY',
        `这本书是 raw-only，只能逐字节导出原件；规范化导出会丢失未映射条目。${record.conversionGap ?? ''}`,
        { revision: record.revision, bookId: record.bookId, sourceFormat: record.sourceFormat },
      )
    }
    const text = form === 'raw' ? exportRaw(record) : exportNormalized(record)
    return {
      ok: true,
      code: '',
      reason: '',
      text,
      bytes: Buffer.byteLength(text, 'utf8'),
      form,
      revision: record.revision,
      bookId: record.bookId,
      sourceFormat: record.sourceFormat,
    }
  } catch (error) {
    return failed(String(error?.code ?? 'WORLDBOOK_EXPORT_FAILED'), String(error?.message ?? error))
  }
}

/**
 * The same 28 fields, grouped and typed for a form.
 *
 * ## Why the grouping lives on the Host
 *
 * The form rendered six of the twenty-eight fields — key, comment, content, position,
 * depth, order — and the other twenty-two were unreachable. Writing a second list in
 * the client to fix that is how a screen comes to offer a field the Host drops, or to
 * omit one it accepts: the two lists drift the moment either changes.
 *
 * So the groups are declared here, beside {@link EDITABLE_ENTRY_FIELDS}, and a test
 * asserts the two agree — every editable field appears in exactly one group, and no
 * group names a field the Host would drop.
 *
 * ## The groups are the design document's own
 *
 * 「按『基础/位置/高级激活/时效』分组，避免挤成一张长表」. A twenty-eight-row form is
 * one nobody reads; four short ones are navigable.
 *
 * `kind` is what the form needs to render the control: a boolean is a checkbox, a
 * number is a numeric input, `text` is a single line and `multiline` is a textarea.
 * `position` is an enum whose values are the engine's own
 * (`world_info_position`), so the form does not invent a second vocabulary.
 *
 * @type {Readonly<Array<{id: string, fields: ReadonlyArray<{name: string, kind: string, values?: ReadonlyArray<number>}>}>>}
 */
export const ENTRY_FIELD_GROUPS = Object.freeze([
  {
    "id": "basic",
    "fields": [
      {
        "name": "comment",
        "kind": "text"
      },
      {
        "name": "key",
        "kind": "multiline"
      },
      {
        "name": "keysecondary",
        "kind": "multiline"
      },
      {
        "name": "content",
        "kind": "multiline"
      },
      {
        "name": "disable",
        "kind": "boolean"
      },
      {
        "name": "constant",
        "kind": "boolean"
      },
      {
        "name": "addMemo",
        "kind": "boolean"
      }
    ]
  },
  {
    "id": "position",
    "fields": [
      {
        "name": "position",
        "kind": "enum",
        "values": [
          0,
          1,
          2,
          3,
          4,
          5,
          6,
          7
        ]
      },
      {
        "name": "depth",
        "kind": "number",
        "min": 0,
        "max": 1000
      },
      {
        "name": "order",
        "kind": "number"
      },
      {
        "name": "role",
        "kind": "enum",
        "values": [
          0,
          1,
          2
        ]
      },
      {
        "name": "outletName",
        "kind": "text"
      },
      {
        "name": "displayIndex",
        "kind": "number"
      },
      {
        "name": "ignoreBudget",
        "kind": "boolean"
      }
    ]
  },
  {
    "id": "activation",
    "fields": [
      {
        "name": "selective",
        "kind": "boolean"
      },
      {
        "name": "selectiveLogic",
        "kind": "enum",
        "values": [
          0,
          1,
          2,
          3
        ]
      },
      {
        "name": "caseSensitive",
        "kind": "boolean",
        "nullable": true
      },
      {
        "name": "matchWholeWords",
        "kind": "boolean",
        "nullable": true
      },
      {
        "name": "useGroupScoring",
        "kind": "boolean",
        "nullable": true
      },
      {
        "name": "scanDepth",
        "kind": "number",
        "nullable": true,
        "min": 0,
        "max": 1000
      },
      {
        "name": "vectorized",
        "kind": "boolean"
      },
      {
        "name": "group",
        "kind": "text"
      },
      {
        "name": "groupOverride",
        "kind": "boolean"
      },
      {
        "name": "groupWeight",
        "kind": "number",
        "min": 1
      },
      {
        "name": "automationId",
        "kind": "text"
      }
    ]
  },
  {
    "id": "filters",
    "fields": [
      {
        "name": "matchPersonaDescription",
        "kind": "boolean"
      },
      {
        "name": "matchCharacterDescription",
        "kind": "boolean"
      },
      {
        "name": "matchCharacterPersonality",
        "kind": "boolean"
      },
      {
        "name": "matchCharacterDepthPrompt",
        "kind": "boolean"
      },
      {
        "name": "matchScenario",
        "kind": "boolean"
      },
      {
        "name": "matchCreatorNotes",
        "kind": "boolean"
      },
      {
        "name": "characterFilter",
        "kind": "characterFilter"
      },
      {
        "name": "triggers",
        "kind": "multiselect",
        "values": [
          "normal",
          "continue",
          "impersonate",
          "swipe",
          "regenerate",
          "quiet"
        ]
      }
    ]
  },
  {
    "id": "timing",
    "fields": [
      {
        "name": "probability",
        "kind": "number",
        "min": 0,
        "max": 100
      },
      {
        "name": "useProbability",
        "kind": "boolean"
      },
      {
        "name": "sticky",
        "kind": "number",
        "nullable": true,
        "min": 0
      },
      {
        "name": "cooldown",
        "kind": "number",
        "nullable": true,
        "min": 0
      },
      {
        "name": "delay",
        "kind": "number",
        "nullable": true,
        "min": 0
      },
      {
        "name": "excludeRecursion",
        "kind": "boolean"
      },
      {
        "name": "preventRecursion",
        "kind": "boolean"
      },
      {
        "name": "delayUntilRecursion",
        "kind": "number",
        "min": 0,
        "legacyBoolean": true
      }
    ]
  }
].map(group=>Object.freeze({...group,fields:Object.freeze(group.fields.map(field=>Object.freeze(field)))})))

export const EDITABLE_ENTRY_FIELDS = Object.freeze(ENTRY_FIELD_GROUPS.flatMap(group=>group.fields.map(field=>field.name)))

/**
 * Create an empty world book and persist it.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ name, entries }`.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, entryCount: number}} the outcome.
 */
export function createBook(root, options = {}) {
  if (typeof root !== 'string' || root === '') return { ok: false, reason: '缺少作品根目录', bookId: '', revision: 0, entryCount: 0 }
  const name = typeof options.name === 'string' && options.name !== '' ? options.name : '新建世界书'
  const entries = options.entries !== null && typeof options.entries === 'object' && !Array.isArray(options.entries)
    ? options.entries
    : {}
  try {
    // Built through `importWorldbook` so a created book carries the same shape,
    // ids and warnings as an imported one. A hand-built object here would be the
    // second place that knows what a book record looks like.
    const imported = importWorldbook({ entries }, { sourceName: name })
    const saved = saveWorldbook(root, imported)
    return { ok: true, reason: '', bookId: saved.bookId, revision: saved.revision, entryCount: saved.entries.length }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), bookId: '', revision: 0, entryCount: 0 }
  }
}

/**
 * Delete a book and every revision of it.
 *
 * The store had no delete at all, so an import was permanent — which is also why
 * a wrong import was a wrong import forever.
 *
 * @param {string} root - work root.
 * @param {string} bookId - the book to remove.
 * @returns {{ok: boolean, reason: string, removed: number}} the outcome.
 */
export function deleteBook(root, bookId) {
  if (typeof root !== 'string' || root === '') return { ok: false, reason: '缺少作品根目录', removed: 0 }
  if (typeof bookId !== 'string' || bookId === '') return { ok: false, reason: '缺少 bookId', removed: 0 }
  const known = listWorldbooks(root).some((book) => book.bookId === bookId)
  if (!known) return { ok: false, reason: `世界书不存在：${bookId}`, removed: 0 }
  const revisions = listWorldbookRevisions(root, bookId)
  // Located through the store rather than by rebuilding the path here, so this
  // cannot delete a directory the store does not own. `dirname` rather than a
  // separator scan: the record's paths are platform-native.
  const record = loadWorldbook(root, bookId)
  const directory = dirname(record.files.normalized)
  if (!existsSync(directory)) return { ok: false, reason: `世界书目录不存在：${directory}`, removed: 0 }
  rmSync(directory, { recursive: true, force: true })
  const bindings=readWorldbookBindings(root),scopes={}
  for(const [key,ids] of Object.entries(bindings.scopes)){
    const remaining=Array.isArray(ids)?ids.filter(id=>id!==bookId):ids
    if(!Array.isArray(remaining)||remaining.length)scopes[key]=remaining
  }
  writeWorldbookBindings(root,scopes)
  return { ok: true, reason: '', removed: revisions.length }
}

/**
 * Duplicate a book, entries and all.
 *
 * The store had create and delete and nothing in between, so "try a variant of this
 * book" meant exporting it and re-importing it under a new name — which is a round trip
 * through the interface to do something the store could do.
 *
 * The copy is rebuilt through `importWorldbook`, like {@link createBook}, so it carries
 * the same shape and warnings rather than being a second thing that knows what a book
 * record looks like. The entries' `_plugin.key` values are therefore **reassigned**:
 * they are `bookId::uid`, and the copy has a new `bookId`, so keeping the old keys would
 * leave every entry addressing the original book.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ bookId, name }`.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, entryCount: number}} the outcome.
 */
export function copyBook(root, request) {
  const failure = { ok: false, reason: '', bookId: '', revision: 0, entryCount: 0 }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const bookId = typeof request?.bookId === 'string' ? request.bookId : ''
  if (bookId === '') return { ...failure, reason: '缺少 bookId' }
  let record
  try {
    record = loadWorldbook(root, bookId)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  if (record === null || typeof record !== 'object') return { ...failure, reason: `世界书不可读：${bookId}` }
  const entries = Array.isArray(record.entries) ? record.entries : []
  const name = typeof request?.name === 'string' && request.name !== ''
    ? request.name
    : `${String(record.sourceName ?? '世界书')} 副本`
  try {
    // Keyed by index because `importWorldbook` reads an entries **map**, which is the
    // shape `createBook` passes and the shape the importer is written against.
    const mapped = Object.fromEntries(entries.map((entry, index) => [String(index), entry]))
    const imported = importWorldbook({ entries: mapped }, { sourceName: name })
    const saved = saveWorldbook(root, imported)
    return { ok: true, reason: '', bookId: saved.bookId, revision: saved.revision, entryCount: saved.entries.length }
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
}

/**
 * Apply one entry-field change to many entries at once.
 *
 * ## Why a batch is not a loop over `upsertEntry`
 *
 * Each `upsertEntry` lands a new revision. Twenty edits would leave twenty revisions
 * for one intention, and the revision history — which exists so the author can go back —
 * would become a log of the interface's clicks rather than of their decisions. This
 * writes **one** revision containing every change, and reports which entries it touched.
 *
 * ## Only the fields it was given
 *
 * A field the caller omits is left as it was: a batch is a targeted change, and filling
 * in absent fields with defaults would silently rewrite the rest of every matched entry.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ bookId, entryKeys, fields, expectedRevision? }`.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, changed: number, skipped: string[]}} the outcome.
 */
export function batchEditEntries(root, request) {
  const failure = { ok: false, code: '', reason: '', bookId: '', revision: 0, changed: 0, skipped: [] }
  if (request?.expectedRevision !== undefined
    && (!Number.isInteger(request.expectedRevision) || request.expectedRevision < 1)) {
    return { ...failure, code: 'WORLD_BOOK_REVISION_INVALID', reason: 'expectedRevision 必须是正整数' }
  }
  const keys = Array.isArray(request?.entryKeys) ? request.entryKeys.filter((key) => typeof key === 'string' && key !== '') : []
  if (keys.length === 0) return { ...failure, reason: '没有选中任何条目' }
  const fields = request?.fields !== null && typeof request?.fields === 'object' && !Array.isArray(request.fields)
    ? request.fields
    : {}
  const editable = Object.keys(fields).filter((key) => EDITABLE_ENTRY_FIELDS.includes(key))
  if (editable.length === 0) return { ...failure, reason: '没有可改的字段' }
  const invalid=validateEntryFields(fields);if(invalid)return {...failure,reason:invalid}

  const skipped = []
  // `editBook` takes `(root, bookId, mutate)` and reports `entryKey` / `created`, which
  // are per-entry facts. A batch has per-**batch** facts instead, so they are collected
  // in the closure and read after the call rather than threaded through `editBook` —
  // widening its signature would make every single-entry caller answer a question it
  // does not have.
  let changed = 0
  const result = editBook(root, request?.bookId, (entries, bookId) => {
    for (const key of keys) {
      // `entries` is an **array**, and an entry is addressed by `entryIdentity` — the
      // same accessor `upsertEntry` uses. Indexing it as a map silently matched nothing
      // and reported every key as missing.
      const entry = entries.find((item) => entryIdentity(item) === key)
      if (entry === undefined) {
        // Reported rather than ignored: an entry key that no longer exists is a fact
        // about the batch the author needs, not a silent no-op.
        skipped.push(key)
        continue
      }
      for (const field of editable) {
        // `null` removes the field rather than setting it to null, which is the same
        // convention `setPresetSampling` uses for removal.
        if (fields[field] === null) delete entry[field]
        else entry[field] = fields[field]
      }
      changed += 1
    }
    return { ok: true, entries, bookId }
  }, request?.expectedRevision)
  if (result.ok !== true) return { ...failure, code: result.code ?? '', reason: result.reason, revision: result.revision ?? 0, skipped }
  return { ok: true, reason: '', bookId: result.bookId, revision: result.revision, changed, skipped }
}

/**
 * Add or replace one entry, landing as a new revision.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ bookId, entry }`.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, entryKey: string, created: boolean}} the outcome.
 */
export function upsertEntry(root, request) {
  return editBook(root, request?.bookId, (entries, bookId) => {
    const incoming = request?.entry
    if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return { ok: false, reason: '缺少 entry（待写入的条目对象）' }
    }
    const invalid=validateEntryFields(incoming);if(invalid)return {ok:false,reason:invalid}
    const entryKey = typeof incoming.entryKey === 'string' && incoming.entryKey !== '' ? incoming.entryKey : ''
    const index = entryKey === '' ? -1 : entries.findIndex((entry) => entryIdentity(entry) === entryKey)
    if(entryKey&&index<0)return {ok:false,reason:`条目不存在：${entryKey}`}
    if (index < 0) {
      // A new entry gets the next uid, so ids stay dense and a removed entry's id is
      // not silently reused by an unrelated one. The key is derived with the store's
      // own helper rather than formatted here — a second formatter is how the two
      // ends drift apart.
      const nextUid = entries.reduce((max, entry) => Math.max(max, Number(entry.uid) || 0), -1) + 1
      const created = {
        ...pickEditable(incoming),
        uid: nextUid,
        _plugin: { key: bookEntryKey(bookId, nextUid) },
        ...provenanceOf(incoming),
      }
      return { ok: true, entries: [...entries, created], entryKey: created._plugin.key, created: true }
    }
    const merged = { ...entries[index], ...pickEditable(incoming), ...provenanceOf(incoming, entries[index]) }
    const next = [...entries]
    next[index] = merged
    return { ok: true, entries: next, entryKey: entryIdentity(merged), created: false }
  },request?.expectedRevision)
}

/**
 * The provenance block an entry should carry after a write.
 *
 * §4.7 requires the entry to display whether it is imported, derived or the plugin's
 * own, so the marker has to survive the write. Two cases:
 *
 * - **A derived entry** keeps its `derived` block. Losing it would make a reference
 *   to a Story Bible object look like hand-written text, and `refreshDerivedEntries`
 *   would then find nothing to refresh — which is exactly what happened when this
 *   went through the plain editable-field filter.
 * - **Anything else** gets the authored marker, unless it already has one (an
 *   imported entry keeps whatever it arrived with).
 *
 * @param {object} incoming - the caller's entry.
 * @param {object} [existing] - the stored entry, when updating.
 * @returns {object} the provenance fields to merge.
 */
function provenanceOf(incoming, existing) {
  const derived = incoming?.derived
  if (derived !== null && typeof derived === 'object' && typeof derived.sourceDigest === 'string') {
    return { derived }
  }
  if (existing !== undefined && existing?.derived !== undefined) return { derived: existing.derived }
  if (existing !== undefined && existing?.origin !== undefined) return { origin: existing.origin }
  return { origin: { kind: 'authored', at: new Date().toISOString() } }
}

/**
 * Remove one entry, landing as a new revision.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ bookId, entryKey }`.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, entryKey: string}} the outcome.
 */
export function deleteEntry(root, request) {
  return editBook(root, request?.bookId, (entries) => {
    const entryKey = typeof request?.entryKey === 'string' ? request.entryKey : ''
    if (entryKey === '') return { ok: false, reason: '缺少 entryKey' }
    const next = entries.filter((entry) => entryIdentity(entry) !== entryKey)
    if (next.length === entries.length) return { ok: false, reason: `条目不存在：${entryKey}` }
    return { ok: true, entries: next, entryKey, created: false }
  },request?.expectedRevision)
}

/**
 * Read one entry by key.
 *
 * @param {string} root - work root.
 * @param {string} bookId - the book.
 * @param {string} entryKey - the entry.
 * @returns {{ok: boolean, reason: string, entry: object|null}} the entry.
 */
export function readEntry(root, bookId, entryKey) {
  if (typeof root !== 'string' || root === '') return { ok: false, reason: '缺少作品根目录', entry: null }
  try {
    const record = loadWorldbook(root, bookId)
    const entry = record.entries.find((item) => entryIdentity(item) === entryKey)
    if (entry === undefined) return { ok: false, reason: `条目不存在：${entryKey}`, entry: null }
    return { ok: true, reason: '', entry }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), entry: null }
  }
}

/**
 * Create an entry from a Story Bible object, as a **derived** entry.
 *
 * §4.7 (`:229`) requires 「『从设定创建世界书条目』默认建立引用或派生关系，不复制出
 * 第二个事实权威」 — creating an entry from a setting establishes a reference or a
 * derivation by default. So this is not a text import: the entry records where its
 * content comes from, and refreshing it re-projects rather than re-copies.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ bookId, objectPath, key, comment, sectionAnchor, projectionPolicy, scope, position, order }`.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, entryKey: string, created: boolean}} the outcome.
 */
export function deriveEntry(root, request) {
  const bookId = typeof request?.bookId === 'string' ? request.bookId : ''
  if (bookId === '') {
    return { ok: false, reason: '缺少 bookId', bookId: '', revision: 0, entryKey: '', created: false }
  }
  const built = buildDerivedEntry(root, request)
  if (built.ok !== true) {
    return { ok: false, reason: built.reason, bookId, revision: 0, entryKey: '', created: false }
  }
  return upsertEntry(root, { bookId, entry: built.entry })
}

/**
 * Refresh every derived entry in one book whose source has changed.
 *
 * §7.2 (`:416`) requires the index to mark derived content **stale** when the object
 * changes, "and regenerate it before the next task compiles". This is that
 * regeneration, and it is called from the generation path so a stale projection
 * cannot reach a prompt.
 *
 * @param {string} root - work root.
 * @param {string} bookId - the book to refresh.
 * @returns {{ok: boolean, reason: string, checked: number, stale: number, refreshed: number, failures: {entryKey: string, reason: string}[], revision: number}} the outcome.
 */
export function refreshDerivedEntries(root, bookId) {
  const failure = { ok: false, reason: '', checked: 0, stale: 0, refreshed: 0, failures: [], revision: 0 }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  if (typeof bookId !== 'string' || bookId === '') return { ...failure, reason: '缺少 bookId' }
  let record
  try {
    record = loadWorldbook(root, bookId)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const derived = record.entries.filter((entry) => entry?.derived !== null && typeof entry?.derived === 'object')
  if (derived.length === 0) {
    return { ...failure, ok: true, revision: record.revision }
  }
  const failures = []
  const next = [...record.entries]
  let refreshed = 0
  let stale = 0
  for (const entry of derived) {
    const verdict = checkStaleness(root, entry)
    if (verdict.derived !== true) continue
    if (verdict.stale) stale += 1
    else continue
    const rebuilt = refreshDerivedEntry(root, entry)
    if (rebuilt.ok !== true) {
      failures.push({ entryKey: entryIdentity(entry), reason: rebuilt.reason })
      continue
    }
    const index = next.findIndex((item) => entryIdentity(item) === entryIdentity(entry))
    if (index < 0) continue
    // The refreshed entry keeps the identity the stored one had, so a reference to
    // it from elsewhere stays valid across a refresh.
    next[index] = { ...rebuilt.entry, uid: entry.uid, _plugin: entry._plugin }
    refreshed += 1
  }
  const reason = failures.length > 0
    ? `世界书派生设定刷新失败（已刷新${refreshed}条，失败${failures.length}条）：${failures.map((item) => `${item.entryKey}：${item.reason}`).join('；')}`
    : ''
  if (refreshed === 0) {
    return { ok: failures.length === 0, reason, checked: derived.length, stale, refreshed: 0, failures, revision: record.revision }
  }
  try {
    const saved = saveWorldbook(root, {
      ...record,
      entries: next,
      rawOriginal: record.rawOriginal,
      edits: [
        ...(Array.isArray(record.edits) ? record.edits : []),
        { at: new Date().toISOString(), kind: 'refresh-derived', refreshed },
      ],
    })
    return { ok: failures.length === 0, reason, checked: derived.length, stale, refreshed, failures, revision: saved.revision }
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error), checked: derived.length, stale, failures }
  }
}

/**
 * The editable subset of an incoming entry, with unknown keys dropped.
 * @param {object} incoming - the caller's entry.
 * @returns {object} the fields an editor owns.
 */
function pickEditable(incoming) {
  const out = {}
  for (const field of EDITABLE_ENTRY_FIELDS) {
    if (incoming[field] !== undefined) out[field] = incoming[field]
  }
  return out
}

function validateEntryFields(incoming){
  for(const field of ENTRY_FIELD_GROUPS.flatMap(group=>group.fields)){
    const value=incoming[field.name]
    if(value===undefined||value===null)continue
    let valid=true
    if(field.kind==='boolean')valid=typeof value==='boolean'
    else if(field.kind==='number')valid=field.legacyBoolean&&typeof value==='boolean'||Number.isFinite(value)&&(field.min===undefined||value>=field.min)&&(field.max===undefined||value<=field.max)
    else if(field.kind==='enum')valid=field.values.includes(value)
    else if(field.kind==='characterFilter')valid=typeof value==='object'&&!Array.isArray(value)&&['names','tags'].every(key=>value[key]===undefined||Array.isArray(value[key])&&value[key].every(v=>typeof v==='string'))&&(value.isExclude===undefined||typeof value.isExclude==='boolean')
    else if(field.kind==='multiselect'||['key','keysecondary'].includes(field.name))valid=Array.isArray(value)&&value.every(v=>typeof v==='string')
    else valid=typeof value==='string'
    if(!valid)return `世界书字段 ${field.name} 的类型或取值无效，请检查后保存`
  }
  return ''
}

/**
 * Load a book, apply a mutation to its entries, and save the result as a new
 * revision.
 *
 * @param {string} root - work root.
 * @param {string} bookId - the book to edit.
 * @param {(entries: object[]) => {ok: boolean, reason?: string, entries?: object[], entryKey?: string, created?: boolean}} mutate - the mutation.
 * @param {number} [expectedRevision] - refuse to edit if the latest revision changed.
 * @returns {{ok: boolean, reason: string, bookId: string, revision: number, entryKey: string, created: boolean}} the outcome.
 */
function editBook(root, bookId, mutate, expectedRevision) {
  const failure = { ok: false, reason: '', bookId: typeof bookId === 'string' ? bookId : '', revision: 0, entryKey: '', created: false }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  if (typeof bookId !== 'string' || bookId === '') return { ...failure, reason: '缺少 bookId' }
  let record
  try {
    record = loadWorldbook(root, bookId)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  if (expectedRevision !== undefined && expectedRevision !== record.revision) {
    return {
      ...failure,
      code: 'WORLD_BOOK_REVISION_CONFLICT',
      reason: `世界书修订已变化：预览基于 r${expectedRevision}，当前是 r${record.revision}`,
      revision: record.revision,
    }
  }
  const outcome = mutate(record.entries, bookId)
  if (outcome.ok !== true) return { ...failure, reason: outcome.reason ?? '编辑被拒绝' }
  try {
    const saved = saveWorldbook(root, {
      ...record,
      entries: outcome.entries,
      // The raw bytes are the imported file, so they stay as they were; the edit
      // lives in the normalized copy. Rewriting the original would make `exportRaw`
      // return something the author never imported.
      rawOriginal: record.rawOriginal,
      edits: [
        ...(Array.isArray(record.edits) ? record.edits : []),
        { at: new Date().toISOString(), entryKey: outcome.entryKey, created: outcome.created === true },
      ],
    })
    return {
      ok: true,
      reason: '',
      bookId: saved.bookId,
      revision: saved.revision,
      entryKey: outcome.entryKey ?? '',
      created: outcome.created === true,
    }
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
}
