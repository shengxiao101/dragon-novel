/**
 * The `novel-workshop` settings namespace: the reader's own display preferences.
 *
 * These are preferences about *reading*, not facts about a work, so they belong
 * in the user-settings document rather than in any project's files (audit §6.4).
 * Registering the namespace on the Host is what lets the browser half reach them
 * through `ctx.settingsScope`: the scope derives from the served document, and a
 * namespace no Host plugin registered is simply absent from it.
 *
 * The schema is written by hand instead of imported from
 * `@deepseek-ai/schemastery`. This package ships no runtime dependency on the
 * Harness, and `settings.register` uses a schema in exactly two ways: it calls it
 * to resolve a section (`packages/settings/settings/src/index.ts:748`) and reads
 * `schema.toJSON()` for the wire envelope (`:520`). A callable node carrying
 * `toJSON` satisfies both. The browser half additionally passes its own `decode`,
 * which bypasses the envelope entirely (`settings-scope.ts:202-203`), so a
 * divergence in envelope formatting cannot break reads.
 *
 * @module src/host/reading-preferences
 */

/**
 * The settings namespace this plugin owns.
 *
 * Must match the namespace the browser half binds. The Host validates it against
 * `/^[a-z][a-z0-9-]*$/` (`packages/settings/settings/src/index.ts:20`), and the
 * name matches the package id so a configuration surface can pair the two.
 */
export const READING_NAMESPACE = 'novel-workshop'

/**
 * Field names inside the namespace section.
 *
 * Exported so the browser half and the tests name the same three fields; a
 * rename that misses one of them would silently persist nothing.
 */
export const READING_FIELDS = Object.freeze({
  fontSize: 'fontSize',
  lineHeight: 'lineHeight',
  width: 'width',
  // The two the design document adds on top of the original three.
  theme: 'theme',
  position: 'position',
})

/**
 * The theme values. `system` follows the reader's own setting, which is the default
 * because a reader who has already chosen a dark OS has answered this question.
 *
 * @type {readonly string[]}
 */
export const THEME_VALUES = Object.freeze(['system', 'light', 'dark'])

/** The theme used when the document carries no override. */
export const READING_THEME_DEFAULT = 'system'

/**
 * The reading position's own fields.
 *
 * The design document fixes the shape: 「位置按设计存『项目+分支+章节稳定 ID+段落锚点+
 * 相对偏移』，文件改动后恢复到邻近段落」. Each part is load-bearing:
 *
 * - `project` and `branch` because a position belongs to a **line of work**, not to the
 *   reader: opening a different work must not resume into this one's chapter.
 * - `chapterId` is the chapter's **stable id**, not its file name. A file name is not an
 *   identity across volumes (audit B16), and a renamed file would otherwise lose the
 *   reader's place.
 * - `anchor` is the paragraph's opening text, which is what survives an edit **above**
 *   it. An offset alone does not: inserting a paragraph near the top moves every offset
 *   below it.
 * - `offset` is the character offset **within** that paragraph, so a resumed position
 *   lands near where the reader stopped even if the paragraph itself was edited.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const POSITION_FIELDS = Object.freeze({
  project: 'project',
  branch: 'branch',
  chapterId: 'chapterId',
  anchor: 'anchor',
  offset: 'offset',
})

/** The longest anchor kept, so a hand-edited document cannot store a whole chapter. */
export const MAX_ANCHOR_LENGTH = 120

/**
 * Accepted ranges, and the value each field takes when the document carries no
 * override.
 *
 * The defaults are the sizes the design document fixes for prose: 18px with 1.85
 * leading (audit §6.4).
 */
export const READING_RANGE = Object.freeze({
  fontSize: Object.freeze({ min: 12, max: 24, step: 1, default: 18 }),
  lineHeight: Object.freeze({ min: 1.4, max: 2.4, step: 0.1, default: 1.85 }),
  width: Object.freeze({ min: 480, max: 960, step: 40, default: 720 }),
})

/**
 * The resolved section when the document carries no override.
 *
 * Every field the schema declares appears here, including the two that are not
 * numeric. It is used as the expected value in tests and as the fallback a reader
 * sees, so a field missing from it would be a field the plugin claims to have no
 * default for.
 */
export const READING_DEFAULTS = Object.freeze({
  ...Object.fromEntries(Object.entries(READING_RANGE).map(([key, range]) => [key, range.default])),
  theme: READING_THEME_DEFAULT,
  position: null,
})

/**
 * Build a schemastery-shaped node for one numeric field.
 *
 * The node is callable — `schema(value)` resolves the value, substituting the
 * default for an absent one and rejecting a value outside the range — and carries
 * `toJSON()` for the settings wire envelope. Rejecting rather than clamping is
 * deliberate on this side: the Host is the boundary that judges a hand-edited
 * document, and a section it cannot accept keeps the namespace's last good value
 * and warns (`packages/settings/settings/src/index.ts:60-71`). The browser half
 * clamps, because a running reader must not be left with an unusable canvas.
 *
 * @param {string} key - the field name; also the node's description source.
 * @param {{min: number, max: number, step: number, default: number}} range - the accepted range.
 * @returns {Function} the schema node.
 */
function numberField(key, range) {
  const node = (value) => {
    // `null`, `undefined` and `''` mean "no value", not zero: `Number(null)` is 0,
    // which would otherwise be rejected as below the minimum and turn an absent
    // field into a failed section. The browser half reads an absent value the same
    // way, so both sides agree on what an empty document means.
    const absent = value === undefined || value === null || value === ''
    const candidate = absent ? range.default : value
    const number = typeof candidate === 'number' ? candidate : Number(candidate)
    if (!Number.isFinite(number) || number < range.min || number > range.max) {
      throw new TypeError(`novel-workshop.${key} must be a number in ${range.min}..${range.max}`)
    }
    return number
  }
  node.meta = { description: `novel-workshop ${key}`, required: false }
  node.toJSON = () => ({
    type: 'number',
    meta: node.meta,
    min: range.min,
    max: range.max,
    step: range.step,
    default: range.default,
  })
  return node
}

/**
 * Resolve a stored position against a chapter's **current** text.
 *
 * The design document requires 「文件改动后恢复到邻近段落」 — a position must survive an
 * edit rather than be discarded. Three outcomes, and the middle one is the reason the
 * anchor exists:
 *
 * 1. The anchor is still present → the offset **within that paragraph** is honoured,
 *    clamped to the paragraph's new length.
 * 2. The anchor is gone (the paragraph was rewritten) → `exact: false` and the first
 *    paragraph that still shares a prefix, or failing that the paragraph the old
 *    offset lands in. The reader is told the place moved rather than being dropped at
 *    the top of the chapter.
 * 3. The chapter is empty → `null`.
 *
 * Paragraphs are split on blank lines, which is how the prose is written.
 *
 * @param {string} text - the chapter's current text.
 * @param {object|null} position - a resolved position from the schema.
 * @returns {{ok: boolean, exact: boolean, paragraph: number, offset: number, characters: number}|null} the resolved place.
 */
export function resolvePosition(text, position) {
  if (position === null || typeof position !== 'object') return null
  const source = String(text ?? '')
  if (source === '') return null
  const paragraphs = source.split(/\n\s*\n/)
  const anchor = typeof position.anchor === 'string' ? position.anchor : ''
  const storedOffset = Number.isInteger(position.offset) ? position.offset : 0

  if (anchor !== '') {
    const exactIndex = paragraphs.findIndex((paragraph) => paragraph.startsWith(anchor))
    if (exactIndex >= 0) {
      const length = paragraphs[exactIndex].length
      return {
        ok: true,
        exact: true,
        paragraph: exactIndex,
        offset: Math.min(storedOffset, length),
        characters: source.length,
      }
    }
    // The paragraph was edited. The closest thing to it is the one that shares the
    // longest prefix with the anchor — an edit usually changes the end of a
    // paragraph, not its opening words.
    let best = -1
    let bestScore = 0
    for (let index = 0; index < paragraphs.length; index += 1) {
      const score = commonPrefixLength(paragraphs[index], anchor)
      if (score > bestScore) { bestScore = score; best = index }
    }
    if (best >= 0 && bestScore >= 4) {
      return {
        ok: true,
        exact: false,
        paragraph: best,
        offset: Math.min(storedOffset, paragraphs[best].length),
        characters: source.length,
      }
    }
  }
  // No anchor, or nothing close to it: fall back to the paragraph the stored offset
  // lands in, counting paragraph breaks as one character each.
  let remaining = storedOffset
  for (let index = 0; index < paragraphs.length; index += 1) {
    if (remaining <= paragraphs[index].length) {
      return { ok: true, exact: false, paragraph: index, offset: remaining, characters: source.length }
    }
    remaining -= paragraphs[index].length + 2
  }
  const last = paragraphs.length - 1
  return { ok: true, exact: false, paragraph: last, offset: paragraphs[last].length, characters: source.length }
}

/**
 * The length of the shared prefix of two strings.
 * @param {string} left - one string.
 * @param {string} right - the other.
 * @returns {number} the shared prefix length.
 */
function commonPrefixLength(left, right) {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index += 1
  return index
}

/**
 * Build a schema node for one string field drawn from a fixed set.
 *
 * An unknown value is **rejected**, not coerced to the default. The Host is the
 * boundary that judges a hand-edited document, and silently turning a typo into
 * `system` would make the reader's choice look applied when it was not — the same
 * reasoning `numberField` gives for rejecting rather than clamping.
 *
 * @param {string} key - the field name.
 * @param {readonly string[]} values - the accepted values.
 * @param {string} fallback - the value used when the field is absent.
 * @returns {Function} the schema node.
 */
function enumField(key, values, fallback) {
  const node = (value) => {
    const absent = value === undefined || value === null || value === ''
    const candidate = absent ? fallback : String(value)
    if (!values.includes(candidate)) {
      throw new TypeError(`novel-workshop.${key} must be one of ${values.join(', ')}`)
    }
    return candidate
  }
  node.meta = { description: `novel-workshop ${key}`, required: false }
  node.toJSON = () => ({
    type: 'string',
    meta: node.meta,
    values: [...values],
    default: fallback,
  })
  return node
}

/**
 * Build a schema node for the reading position.
 *
 * Every part is optional, because a reader who has not scrolled has no position — and
 * a position demanding all five parts would make "no position yet" unrepresentable.
 * A position with no `chapterId` resolves to `null`: the chapter is what the other
 * four are relative to, so the rest without it means nothing.
 *
 * @returns {Function} the schema node.
 */
function positionField() {
  const node = (value) => {
    if (value === undefined || value === null || value === '') return null
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new TypeError('novel-workshop.position must be an object or null')
    }
    const text = (input, limit) => (typeof input === 'string' ? input.slice(0, limit) : '')
    const chapterId = text(value.chapterId, 200)
    if (chapterId === '') return null
    const rawOffset = Number(value.offset)
    return {
      project: text(value.project, 200),
      branch: text(value.branch, 200),
      chapterId,
      anchor: text(value.anchor, MAX_ANCHOR_LENGTH),
      // A negative or unparseable offset resolves to 0 rather than failing the whole
      // section: a position is a convenience, and losing the reader's font size
      // because their place in the text was malformed is the wrong trade.
      offset: Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0,
    }
  }
  node.meta = { description: 'novel-workshop position', required: false }
  node.toJSON = () => ({
    type: 'object',
    meta: node.meta,
    dict: {
      project: { type: 'string', meta: { required: false }, default: '' },
      branch: { type: 'string', meta: { required: false }, default: '' },
      chapterId: { type: 'string', meta: { required: false }, default: '' },
      anchor: { type: 'string', meta: { required: false }, default: '' },
      offset: { type: 'number', meta: { required: false }, default: 0 },
    },
    default: null,
  })
  return node
}

/**
 * Build the namespace schema: three numeric fields, a theme, and a reading position.
 *
 * @returns {Function} a callable schema node resolving the whole section.
 */
export function readingPreferencesSchema() {
  const fields = {
    ...Object.fromEntries(
      Object.entries(READING_RANGE).map(([key, range]) => [key, numberField(key, range)]),
    ),
    [READING_FIELDS.theme]: enumField(READING_FIELDS.theme, THEME_VALUES, READING_THEME_DEFAULT),
    [READING_FIELDS.position]: positionField(),
  }
  const node = (value) => {
    const section = typeof value === 'object' && value !== null ? value : {}
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field(section[key])]))
  }
  node.meta = { description: '小说工坊阅读偏好' }
  node.toJSON = () => ({
    type: 'object',
    meta: node.meta,
    dict: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.toJSON()])),
  })
  return node
}