/**
 * Preview what the world books would inject for **one chapter task**.
 *
 * ## Why this module exists
 *
 * Design §4.7 asks the activation tester for two things and the product offered
 * neither: 「选择一次**章节任务**或输入样本上下文」. What it had was a tester that ran
 * `activate({ mode: 'tavern', messages })` against `props.messages` — and
 * `props.messages` came from a `useState([])` in the view whose setter was **never
 * called** (`client.js:7739`). So the scan source was permanently empty: a
 * keyword-activated book could only ever report 「本次扫描没有命中任何条目」, and the
 * author had no way to tell that from "my keywords are wrong".
 *
 * The chapter task is the design's **first** choice, and it is also the only one that
 * predicts the thing worth predicting: what the **next generation** will inject. The
 * tester therefore runs the same activation engine, in the same mode, over the same
 * books, as `activateForGeneration` — with `stageEffects: false`, because a test pass
 * is not an adoption and must not leave a timed-effect diff behind.
 *
 * ## Novel mode, and why it matters here
 *
 * Generation is novel semantics (§7.3): the scan source is the structured
 * `NovelActivationContext`, and the knowledge-boundary filters run before keyword
 * matching. A tester that ran tavern semantics against the same books would report
 * entries the generation would never inject — a preview that disagrees with the run
 * it is previewing is worse than no preview.
 *
 * @module host/worldbook-preview
 */

import { activateForGeneration } from './generation-worldbook.js'
import { getOutline, getSetting } from './project-service.js'

/**
 * The chapter card's `##` headings, and the design field each one feeds.
 *
 * A **second declaration** of the map the author screen carries (`client.js`'s
 * `CARD_SECTIONS`), and the reason it is acceptable here is the same reason ADR-008
 * gives elsewhere: the two are not the same table. The client's maps a card to an
 * *editable form* — it needs the six fields a person types. This one maps a card to
 * an *activation context* — it needs the fields the scan reads, which includes
 * `## 信息回报` and `## 关系回报` (the reader's expectation, `§4.2`'s
 * `reader_expectation`) and excludes the ones only the generator validates.
 * `tests/worldbook-preview.test.mjs` asserts the headings that appear in both tables
 * agree, so a template rename cannot move one without the other.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CHAPTER_CARD_SECTIONS = Object.freeze({
  disturbance: '开篇扰动',
  goal: '即时目标',
  opponent: '对手动作',
  escalation: '压力升级',
  choice: '主角选择',
  reward: '信息回报',
  relationship: '关系回报',
  cost: '结果与代价',
  stateChange: '持久状态变化',
  hook: '章末钩子',
})

/**
 * Read the `##` sections of a chapter card.
 *
 * A card is markdown with one heading per field, and the fields are prose — so the
 * section body is the value, trimmed. A heading that appears twice keeps the first:
 * the template has one of each, and a duplicated heading is a hand-edit that the
 * author can see in the file.
 *
 * @param {string} text - the card's markdown.
 * @returns {Record<string, string>} heading → body.
 */
export function cardSections(text) {
  const sections = {}
  const source = typeof text === 'string' ? text : ''
  const pattern = /^##[ \t]+(.+?)[ \t]*$/gm
  const found = []
  let match = pattern.exec(source)
  while (match !== null) {
    found.push({ title: match[1].trim(), headingStart: match.index, bodyStart: pattern.lastIndex })
    match = pattern.exec(source)
  }
  for (const [index, heading] of found.entries()) {
    const end = index + 1 < found.length ? found[index + 1].headingStart : source.length
    const body = source.slice(heading.bodyStart, end).trim()
    if (!Object.hasOwn(sections, heading.title)) sections[heading.title] = body
  }
  return sections
}

/**
 * Build the activation context's design half from one chapter card.
 *
 * Only the fields `buildNovelContext` reads are produced. Producing a full
 * `ChapterDesign` would be a lie: five of its nine required fields are not in the
 * card, and filling them with placeholders would make the tester report on a chapter
 * the author never wrote.
 *
 * @param {object} input - `{ text, frontmatter, chapterNumber }`.
 * @returns {object} the design-shaped object.
 */
export function designFromChapterCard(input) {
  const sections = cardSections(input?.text)
  const front = input?.frontmatter !== null && typeof input?.frontmatter === 'object' ? input.frontmatter : {}
  const section = (key) => {
    const heading = CHAPTER_CARD_SECTIONS[key]
    const value = sections[heading]
    return typeof value === 'string' ? value.trim() : ''
  }
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  const opposition = [section('opponent'), section('escalation')].filter((part) => part !== '').join('；')
  // The reader's expectation is the two reward headings: the card template splits
  // "what the reader learns" from "what the relationship gains", and the design
  // document's `reader_expectation` is the sum of the two.
  const expectation = [section('reward'), section('relationship')].filter((part) => part !== '').join('；')
  const beats = [section('disturbance'), section('hook')].filter((part) => part !== '')
  // Character identity (audit B-01). The tester must read the **same** fields the send
  // path reads, or the preview would describe a different character filter than the run
  // it is meant to predict — which is the whole defect this module exists to avoid.
  // Both spellings are accepted, exactly as `resolveGenerationCharacterIdentity` does.
  const characterKey = text(front.character_key) || text(front.characterKey)
  const characterName = text(front.character_name) || text(front.characterName)
  const strictIdentity = front.character_identity_strict === true || front.characterIdentityStrict === true
  return {
    ...(Number.isInteger(input?.chapterNumber) ? { chapter: input.chapterNumber } : {}),
    pov: text(front.pov),
    location: text(front.location),
    ...(characterKey === '' ? {} : { character_key: characterKey }),
    ...(characterName === '' ? {} : { character_name: characterName }),
    ...(strictIdentity ? { character_identity_strict: true } : {}),
    immediate_goal: section('goal'),
    opposition,
    choice: section('choice'),
    cost: section('cost'),
    reader_expectation: expectation,
    ending_effect: section('hook'),
    forbidden_revelations: section('stateChange') === '' ? [] : [section('stateChange')],
    scene_beats: beats.map((purpose) => ({ purpose, turn: purpose, cause: purpose })),
  }
}

/**
 * Find the chapter card for a chapter number or a committed prose file.
 *
 * The card is what carries the task, and the prose file is what the author has
 * selected in the other screens — so both are accepted and both resolve through the
 * outline, which is the one thing that knows the card ↔ prose mapping. Guessing from
 * a file name would make 「第 3 章」 mean two different cards on two works.
 *
 * @param {string} root - work root.
 * @param {object} input - `{ chapterFile, chapterNumber }`.
 * @returns {{card: object|null, reason: string}} the card row or why none was found.
 */
export function findChapterCard(root, input) {
  const outline = getOutline(root)
  const cards = []
  for (const volume of outline.volumes ?? []) {
    for (const unit of volume.units ?? []) {
      for (const card of unit.chapters ?? []) cards.push({ card, volume, unit })
    }
    for (const card of volume.unassigned ?? []) cards.push({ card, volume, unit: null })
  }
  const byFile = typeof input?.chapterFile === 'string' && input.chapterFile !== ''
    ? cards.find((entry) => entry.card.committedFile === input.chapterFile)
    : undefined
  if (byFile !== undefined) return { card: byFile, reason: '' }
  const number = Number.isInteger(input?.chapterNumber) ? input.chapterNumber : null
  if (number !== null) {
    const byNumber = cards.find((entry) => declaredNumberOf(entry.card) === number)
    if (byNumber !== undefined) return { card: byNumber, reason: '' }
    return { card: null, reason: `大纲里没有第 ${number} 章的章节卡` }
  }
  if (cards.length === 0) return { card: null, reason: '本作品还没有章节卡' }
  return { card: null, reason: '请先选择要测试的章节' }
}

/**
 * The chapter number a card declares, or `null`.
 *
 * `buildOutline` names this field **`declaredNumber`**; the Remote projection renames
 * it to `chapterNumber` (`index.js:903`). This module calls `getOutline` directly —
 * it is Host code, not a screen — so it reads the internal name. Reading the wire
 * name here would silently match nothing, which is how 「第 ? 章」 gets rendered for
 * every card.
 *
 * @param {object} card - one outline card row.
 * @returns {number|null} the declared number.
 */
function declaredNumberOf(card) {
  const value = card?.declaredNumber
  return Number.isInteger(value) && value > 0 ? value : null
}

/**
 * Project an activation outcome into the flat shape the tester renders.
 *
 * The field names match `activateWorldbook`'s projection on purpose: the screen has
 * one result renderer, and two shapes for one table is how a column comes to be
 * blank in one mode and filled in the other.
 *
 * @param {object} activation - the `activateForGeneration` outcome.
 * @returns {object} the projection.
 */
export function projectPreview(activation) {
  const report = activation.report ?? {}
  const placement = {
    before: (activation.before ?? []).length,
    after: (activation.after ?? []).length,
    atDepth: (activation.atDepth ?? []).length,
    authorNote: (activation.anTop ?? []).length + (activation.anBottom ?? []).length,
    examples: (activation.emTop ?? []).length + (activation.emBottom ?? []).length,
    outlets: Object.keys(activation.outlets ?? {}).length,
    unsupported: (activation.unsupported ?? []).length,
  }
  const entries = (activation.before ?? [])
    .concat(activation.after ?? [], activation.atDepth ?? [], activation.anTop ?? [],
      activation.anBottom ?? [], activation.emTop ?? [], activation.emBottom ?? [])
    .map((message) => ({
      // A placed entry is a **message**, not the engine's entry row: it carries
      // `name` (the entry's comment), `identity` (`bookId::uid`) and the keywords
      // under `key`. Reading `entry.comment` here yields `undefined` for every row,
      // which is how a table of hits comes out blank while the count says otherwise.
      key: String(message.identity ?? ''),
      world: message.world,
      comment: message.name === undefined ? '' : String(message.name),
      content: message.content === undefined ? '' : String(message.content),
      order: Number.isFinite(message.order) ? message.order : 0,
      position: message.position,
      depth: message.depth,
      role: message.role,
      keywords: Array.isArray(message.key) ? message.key.map((word) => String(word)) : [],
    }))
  return {
    mode: 'novel',
    unit: report.unit ?? 'adopted_chapter_step',
    activated: entries.length,
    excluded: activation.excluded ?? 0,
    entries,
    // The reasons, not just the count. 「3 条被排除」 is the same sentence whether the
    // keywords missed or the knowledge boundary filtered them, and only one of those
    // is something the author can fix.
    excludedEntries: activation.excludedEntries ?? [],
    budgetDetail: report.budgetDetail,
    recursion: report.recursion,
    conflicts: report.conflicts,
    warnings: activation.warnings ?? [],
    // §4.7 asks the tester to show 注入位置. The tavern projection never carried it,
    // so the answer to "where would this land" was only available by reading the
    // engine's source.
    placement,
    // A preview stages nothing (see `activateForGeneration`). Saying so explicitly is
    // what keeps 「暂存差异」 on the clock panel from being blamed for a tester run.
    effectsStaged: false,
    derivedRefreshes: activation.derivedRefreshes ?? [],
    // Character-filter identity (audit B-01). The tester must be able to say **which
    // string** the filter compared against and whether that was the avatar key
    // SillyTavern would have used — otherwise a degraded run is indistinguishable from
    // a book whose `characterFilter.names` simply did not match.
    characterFilter: activation.characterFilter ?? null,
    // Set only in strict mode: the run was refused rather than degraded. Surfaced so the
    // tester's result says "blocked" instead of "zero entries", which reads as "your
    // keywords are wrong".
    blocked: activation.blocked ?? null,
  }
}

/**
 * Preview the world books' activation for one chapter task.
 *
 * @param {object} input - `{ root, chapterFile, chapterNumber, chapterPath, volume, sessionId, budget }`.
 * @returns {object} the flat preview result.
 */
export function previewChapterActivation(input) {
  const root = typeof input?.root === 'string' ? input.root : ''
  if (root === '') return { ok: false, reason: '缺少作品根目录' }

  // The card may be named directly (the outline's own path) or resolved from the
  // chapter the author has selected. `chapterPath` wins because it is unambiguous.
  let cardPath = typeof input.chapterPath === 'string' ? input.chapterPath : ''
  let cardNumber = Number.isInteger(input.chapterNumber) ? input.chapterNumber : null
  let cardTitle = ''
  if (cardPath === '') {
    const found = findChapterCard(root, {
      chapterFile: input.chapterFile,
      chapterNumber: input.chapterNumber,
    })
    if (found.card === null) return { ok: false, reason: found.reason }
    cardPath = String(found.card.card.sourcePath ?? '')
    cardNumber = declaredNumberOf(found.card.card)
    cardTitle = String(found.card.card.title ?? '')
  }

  const read = getSetting(root, cardPath)
  if (read.ok !== true) return { ok: false, reason: read.reason }

  const chapterDesign = designFromChapterCard({
    text: read.object.text,
    frontmatter: read.object.frontmatter,
    chapterNumber: cardNumber,
  })

  const activation = activateForGeneration({
    root,
    chapterDesign,
    ...(typeof input.volume === 'string' && input.volume !== '' ? { volume: input.volume } : {}),
    ...(typeof input.sessionId === 'string' && input.sessionId !== '' ? { sessionId: input.sessionId } : {}),
    ...(input.budget === undefined ? {} : { budget: input.budget }),
    // Character identity (audit B-01). The design already carries the explicit fields
    // (`designFromChapterCard` reads them from the card frontmatter); passing the same
    // volume the binding layer uses keeps the record lookup scoped identically.
    ...(typeof input.volume === 'string' && input.volume !== '' ? { characterVolume: input.volume } : {}),
    ...(typeof input.characterKey === 'string' && input.characterKey !== '' ? { characterKey: input.characterKey } : {}),
    ...(typeof input.characterName === 'string' && input.characterName !== '' ? { characterName: input.characterName } : {}),
    ...(input.strictCharacterIdentity === true ? { strictCharacterIdentity: true } : {}),
    // The line that keeps a preview from being an adoption.
    stageEffects: false,
  })

  const binding = activation.binding ?? { sources: [], missing: [], available: true }
  const chapter = cardNumber === null
    ? { path: cardPath, title: cardTitle, number: null }
    : { path: cardPath, title: cardTitle, number: cardNumber }
  if (activation.enabled !== true) {
    // "No books bound" is a configuration answer, not a failure of the tester, so it
    // is reported with the same shape as a successful run and an empty result — the
    // screen then shows the reason in its own note rather than an error box.
    return {
      ok: true,
      reason: activation.reason,
      chapter,
      binding,
      books: binding.sources ?? [],
      missing: binding.missing ?? [],
      ...projectPreview({ ...activation, activated: 0, excluded: 0 }),
    }
  }

  return {
    ok: true,
    reason: '',
    chapter,
    binding,
    books: binding.sources ?? [],
    missing: binding.missing ?? [],
    ...projectPreview(activation),
  }
}