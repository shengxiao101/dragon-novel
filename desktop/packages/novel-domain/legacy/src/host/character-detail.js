/**
 * One character's detail, for the roster's inspector pane.
 *
 * ## Why this module exists
 *
 * The character screen's detail pane renders the roster projection's own fields and
 * nothing else, and that projection has no document text in it. So the pane could say
 * a character's `type` and `volume` and never show **what the character is** — the
 * prose an author actually wrote about them.
 *
 * `getCharacter` already existed as a **Chat tool** (`index.js:388`) and had no Remote,
 * so the browser could not reach it. That alone would not have been worth wiring: it
 * returns the same projection the roster already carries. What was missing is the
 * document, and the document is reachable through a service that already validates
 * paths.
 *
 * ## Composed, not re-implemented
 *
 * This module reads no files and validates no paths of its own. It calls
 * `getCharacter` for the identity and `getSetting` for the document, and both already
 * refuse a path outside `story-bible/` — including the junction case, which a lexical
 * check misses. A second reader here would be a second opinion about what a legal
 * character path is, and the weaker one would win.
 *
 * ## `adoption` is surfaced because it decides whether the character is real
 *
 * The projection carries `adoption`, which the pane never rendered. It is the field
 * that separates a character the author adopted into the work from a candidate the
 * planner proposed, and reading the two as one is what makes a roster look larger
 * than the story is.
 *
 * @module host/character-detail
 */

import { getCharacter, getSetting, readCharacterFacts } from './project-service.js'

/**
 * Read one character in full: identity, adoption, and the document.
 *
 * @param {string} root - work root.
 * @param {string} id - object id or entity id.
 * @param {string} [volume] - volume token to restrict the identity search to.
 * @returns {{ok: boolean, code: string, reason: string, character: object|null, document: object|null, facts: object|null}} the detail.
 */
export function readCharacterDetail(root, id, volume) {
  const failure = { ok: false, code: '', reason: '', character: null, document: null, facts: null }
  if (typeof root !== 'string' || root === '') return { ...failure, code: 'ROOT_REQUIRED', reason: '缺少作品根目录' }

  const found = getCharacter(root, id, volume === undefined || volume === '' ? undefined : volume)
  if (found.ok !== true) return { ...failure, code: found.code, reason: found.reason }

  const character = found.character
  const facts = readCharacterFacts(root, character)
  const sourcePath = typeof character?.sourcePath === 'string' ? character.sourcePath : ''
  if (sourcePath === '') {
    // A roster row with no source is a row the index produced without a file behind
    // it. Reported as itself rather than as an empty document: "the character exists
    // and has no file" is a different fact from "the character has an empty file".
    return {
      ok: false,
      code: 'CHARACTER_SOURCE_MISSING',
      reason: '这个角色没有源文件路径（索引里没有对应文件）',
      character,
      document: null,
      facts,
    }
  }

  const document = getSetting(root, sourcePath)
  if (document.ok !== true) {
    // The identity resolved and the document did not. The character is returned
    // anyway: the pane can still show what the roster knows, and hiding it would
    // trade one missing fact for two.
    return { ok: false, code: document.code, reason: document.reason, character, document: null, facts }
  }

  return {
    ok: true,
    code: '',
    reason: '',
    character,
    facts,
    document: {
      path: document.object.path,
      text: document.object.text,
      frontmatter: document.object.frontmatter ?? {},
      characters: document.object.characters ?? 0,
      modifiedAt: document.object.modifiedAt ?? '',
    },
  }
}
