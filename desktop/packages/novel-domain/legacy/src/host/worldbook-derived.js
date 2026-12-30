/**
 * Story Bible reference / derived world-book entries.
 *
 * Why this exists (audit P2-3). `worldbook-import.js` produced exactly one kind of
 * entry: an externally imported one. There was no way to say "this entry *is* the
 * 长街 setting object", so the only way to get a setting into a world book was to
 * copy its text — and a copy is a **second authority**. The design document forbids
 * exactly that:
 *
 * - §4.7 (`:229`): 「『从设定创建世界书条目』默认建立引用或派生关系，不复制出第二个
 *   事实权威」 — creating an entry from a setting establishes a reference or a
 *   derivation by default; it does not copy out a second authority.
 * - §7.2 (`:416`): a Story Bible reference entry additionally stores `objectId`,
 *   `sectionAnchor`, `sourceDigest`, `scope` and `projectionPolicy`. When the object
 *   changes, the index marks the derived content **stale**, and it is regenerated
 *   before the next task compiles.
 *
 * ## What is stored, and what is derived
 *
 * The entry stores **where its content comes from** plus the digest of what was
 * there when it was generated. The content itself is a projection, and it is
 * regenerated rather than edited: editing a derived entry would be editing a copy,
 * which is the thing §4.7 rules out. Changing the content is a decision about the
 * **source**, so it belongs to the source — the world-book screen's note says so.
 *
 * ## Three kinds of entry, one question
 *
 * §4.7 also requires the entry to show its **source type**: 外部导入条目 /
 * 设定引用条目 / 插件独立条目. {@link entrySourceOf} answers that from the entry's
 * own markers rather than from a heuristic over its shape, because a shape guess is
 * how an imported entry with a `derived` field would be misreported.
 *
 * @module host/worldbook-derived
 */

import { digestJson } from '../lib/json.js'
import { getSetting } from './project-service.js'

/**
 * The projection policies, i.e. **how much** of the source object an entry carries.
 *
 * - `whole` — the object's body with the frontmatter stripped. The default.
 * - `section` — one `##` section of it, named by `sectionAnchor`.
 * - `summary` — the object's `title` / first heading only, for an entry that should
 *   remind rather than inform.
 *
 * @type {Readonly<string[]>}
 */
export const PROJECTION_POLICIES = Object.freeze(['whole', 'section', 'summary'])

/** The three source types §4.7 requires the entry to display. */
export const ENTRY_SOURCE_TYPES = Object.freeze({
  IMPORTED: 'imported',
  DERIVED: 'derived',
  STANDALONE: 'standalone',
})

/**
 * The digest of one Story Bible object's **authoritative content**.
 *
 * The raw text and the frontmatter both count: a change to either is a change to
 * the fact, and a digest that watched only the body would call an entry fresh while
 * its `entity_id` had moved.
 *
 * @param {object} object - a `getSetting` result object.
 * @returns {string} the digest.
 */
export function sourceDigestOf(object) {
  return digestJson({
    path: String(object?.path ?? ''),
    text: String(object?.text ?? ''),
    frontmatter: object?.frontmatter ?? {},
  })
}

/**
 * The object's stable identity.
 *
 * `frontmatter.entity_id` when the author declared one, because that is the id the
 * rest of the project refers to and it survives a file rename; the path otherwise.
 *
 * @param {object} object - a `getSetting` result object.
 * @returns {string} the id.
 */
export function objectIdOf(object) {
  const declared = object?.frontmatter?.entity_id
  if (typeof declared === 'string' && declared !== '') return declared
  return String(object?.path ?? '')
}

/**
 * Strip the YAML frontmatter block from a Markdown document.
 *
 * @param {string} text - the raw Markdown.
 * @returns {string} the body.
 */
export function bodyOf(text) {
  const source = String(text ?? '')
  if (!source.startsWith('---')) return source
  const end = source.indexOf('\n---', 3)
  if (end < 0) return source
  const after = source.indexOf('\n', end + 1)
  return after < 0 ? '' : source.slice(after + 1)
}

/**
 * One `##` section's body, by anchor.
 *
 * Matched on the heading text with surrounding whitespace trimmed, so an author who
 * wrote `## 地理` and one who wrote `##  地理 ` get the same section.
 *
 * @param {string} body - the document body (frontmatter already stripped).
 * @param {string} anchor - the heading text.
 * @returns {string|null} the section body, or `null` when there is no such heading.
 */
export function sectionOf(body, anchor) {
  const wanted = String(anchor ?? '').trim()
  if (wanted === '') return null
  const lines = String(body ?? '').split('\n')
  let start = -1
  let end = lines.length
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^##\s+(.*)$/.exec(lines[index])
    if (match === null) continue
    if (start < 0) {
      if (match[1].trim() === wanted) start = index
      continue
    }
    end = index
    break
  }
  if (start < 0) return null
  return lines.slice(start + 1, end).join('\n').trim()
}

/**
 * Project one object's content under a policy.
 *
 * @param {object} object - a `getSetting` result object.
 * @param {string} policy - one of {@link PROJECTION_POLICIES}.
 * @param {string} sectionAnchor - the section name, for `section`.
 * @returns {{ok: boolean, reason: string, content: string}} the projection.
 */
export function projectContent(object, policy, sectionAnchor) {
  const body = bodyOf(object?.text)
  if (policy === 'summary') {
    const title = object?.frontmatter?.title
    if (typeof title === 'string' && title !== '') return { ok: true, reason: '', content: title }
    const heading = /^#\s+(.*)$/m.exec(body)
    return { ok: true, reason: '', content: heading === null ? String(object?.path ?? '') : heading[1].trim() }
  }
  if (policy === 'section') {
    const section = sectionOf(body, sectionAnchor)
    if (section === null) {
      // Reported, not silently emptied: an entry that projects a section that does
      // not exist would activate on its key and deliver nothing, which reads as a
      // broken world book rather than as a missing heading.
      return { ok: false, reason: `设定对象里没有小节「${String(sectionAnchor)}」`, content: '' }
    }
    return { ok: true, reason: '', content: section }
  }
  return { ok: true, reason: '', content: body.trim() }
}

/**
 * Build a derived entry from a Story Bible object.
 *
 * The entry carries the §7.2 metadata (`objectId`, `sectionAnchor`, `sourceDigest`,
 * `scope`, `projectionPolicy`) so staleness is decidable from the entry alone,
 * without re-reading anything the caller did not ask for.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ objectPath, key, comment, sectionAnchor, projectionPolicy, scope, position, order, depth, role }`.
 * @returns {{ok: boolean, reason: string, entry: object|null}} the entry.
 */
export function buildDerivedEntry(root, request) {
  const failure = { ok: false, reason: '', entry: null }
  const objectPath = typeof request?.objectPath === 'string' ? request.objectPath : ''
  if (objectPath === '') return { ...failure, reason: '缺少 objectPath（设定对象路径）' }
  const result = getSetting(root, objectPath)
  if (result.ok !== true) return { ...failure, reason: result.reason ?? '设定对象不可读' }

  const object = result.object
  const projectionPolicy = PROJECTION_POLICIES.includes(request?.projectionPolicy) ? request.projectionPolicy : 'whole'
  const sectionAnchor = typeof request?.sectionAnchor === 'string' ? request.sectionAnchor : ''
  if (projectionPolicy === 'section' && sectionAnchor === '') {
    return { ...failure, reason: 'projectionPolicy 为 section 时必须给 sectionAnchor' }
  }
  const projection = projectContent(object, projectionPolicy, sectionAnchor)
  if (projection.ok !== true) return { ...failure, reason: projection.reason }

  const keys = Array.isArray(request?.key)
    ? request.key.filter((item) => typeof item === 'string' && item !== '')
    : []
  // A derived entry with no key of its own inherits the object's title: an entry
  // that can never activate is not a reference to anything.
  const title = typeof object.frontmatter?.title === 'string' ? object.frontmatter.title : ''
  const effectiveKeys = keys.length > 0 ? keys : [title !== '' ? title : objectIdOf(object)].filter((item) => item !== '')

  return {
    ok: true,
    reason: '',
    entry: {
      key: effectiveKeys,
      keysecondary: [],
      comment: typeof request?.comment === 'string' && request.comment !== '' ? request.comment : title,
      content: projection.content,
      position: Number.isInteger(request?.position) ? request.position : 0,
      depth: Number.isInteger(request?.depth) ? request.depth : 4,
      order: Number.isInteger(request?.order) ? request.order : 100,
      role: Number.isInteger(request?.role) ? request.role : 0,
      disable: false,
      // §7.2's five fields, plus what a reader needs to explain the entry.
      derived: {
        objectId: objectIdOf(object),
        objectPath: String(object.path),
        sectionAnchor,
        sourceDigest: sourceDigestOf(object),
        scope: typeof request?.scope === 'string' && request.scope !== '' ? request.scope : 'story-bible',
        projectionPolicy,
      },
    },
  }
}

/**
 * Whether one entry's projected content is still current.
 *
 * @param {string} root - work root.
 * @param {object} entry - a world-book entry.
 * @returns {{derived: boolean, stale: boolean, reason: string, objectId: string, sourceDigest: string, currentDigest: string}} the verdict.
 */
export function checkStaleness(root, entry) {
  const derived = entry?.derived
  if (derived === null || typeof derived !== 'object' || typeof derived.sourceDigest !== 'string') {
    return { derived: false, stale: false, reason: '', objectId: '', sourceDigest: '', currentDigest: '' }
  }
  const result = getSetting(root, String(derived.objectPath ?? ''))
  if (result.ok !== true) {
    // A source that has been deleted is stale in the strongest sense: the entry
    // still activates on its key and still delivers text whose authority is gone.
    return {
      derived: true,
      stale: true,
      reason: `来源设定不可读：${result.reason ?? ''}`,
      objectId: String(derived.objectId ?? ''),
      sourceDigest: derived.sourceDigest,
      currentDigest: '',
    }
  }
  const currentDigest = sourceDigestOf(result.object)
  return {
    derived: true,
    stale: currentDigest !== derived.sourceDigest,
    reason: currentDigest === derived.sourceDigest ? '' : '来源设定已改变，派生内容过期',
    objectId: String(derived.objectId ?? ''),
    sourceDigest: derived.sourceDigest,
    currentDigest,
  }
}

/**
 * Regenerate one derived entry from its current source.
 *
 * Returns the entry to write; the caller saves it, so this stays a pure read of the
 * source plus a projection. The entry's own identity and placement are preserved —
 * a refresh must not silently move an entry the author positioned.
 *
 * @param {string} root - work root.
 * @param {object} entry - the stored derived entry.
 * @returns {{ok: boolean, reason: string, entry: object|null, changed: boolean}} the refreshed entry.
 */
export function refreshDerivedEntry(root, entry) {
  const derived = entry?.derived
  if (derived === null || typeof derived !== 'object') {
    return { ok: false, reason: '该条目不是派生条目', entry: null, changed: false }
  }
  const rebuilt = buildDerivedEntry(root, {
    objectPath: derived.objectPath,
    key: entry.key,
    comment: entry.comment,
    sectionAnchor: derived.sectionAnchor,
    projectionPolicy: derived.projectionPolicy,
    scope: derived.scope,
    position: entry.position,
    depth: entry.depth,
    order: entry.order,
    role: entry.role,
  })
  if (rebuilt.ok !== true) return { ok: false, reason: rebuilt.reason, entry: null, changed: false }
  return {
    ok: true,
    reason: '',
    // Only the projected content and source metadata belong to the source.
    // Activation, timing, placement and identity remain the author's entry settings.
    entry: { ...entry, content: rebuilt.entry.content, derived: { ...derived, ...rebuilt.entry.derived } },
    changed: rebuilt.entry.content !== entry.content || rebuilt.entry.derived.sourceDigest !== derived.sourceDigest,
  }
}

/**
 * The entry's source type, as §4.7 requires it to be displayed.
 *
 * Read from the entry's own markers rather than guessed from its shape: an imported
 * entry that happens to carry a `derived` key must not be reported as a reference,
 * and a hand-written entry must not be reported as imported.
 *
 * @param {object} entry - a world-book entry.
 * @returns {{type: string, objectId: string, detail: string}} the classification.
 */
export function entrySourceOf(entry) {
  const derived = entry?.derived
  if (derived !== null && typeof derived === 'object' && typeof derived.sourceDigest === 'string') {
    return {
      type: ENTRY_SOURCE_TYPES.DERIVED,
      objectId: String(derived.objectId ?? ''),
      detail: `${String(derived.objectId ?? '')}${derived.sectionAnchor ? `#${derived.sectionAnchor}` : ''}`,
    }
  }
  // `origin.kind === 'authored'` is stamped by the editor when it creates an entry.
  // Everything else arrived through the import path, which is the only other way an
  // entry gets in — so the classification is a read of a marker, not a guess about
  // which fields happen to be present.
  const origin = entry?.origin
  if (origin !== null && typeof origin === 'object' && origin.kind === 'authored') {
    return { type: ENTRY_SOURCE_TYPES.STANDALONE, objectId: '', detail: '' }
  }
  return { type: ENTRY_SOURCE_TYPES.IMPORTED, objectId: '', detail: '' }
}
