/**
 * Editing one Story Bible object.
 *
 * ## Why this module exists
 *
 * The settings screen could read a work's objects and not change one. There was **no
 * setting write service anywhere** — `listSettingObjects`, `getSetting` and
 * `settingTitleOf` were the only exports that touched settings — so the design
 * document's 「设定屏…可编辑」 had nothing behind it.
 *
 * ## The frontmatter block is never regenerated
 *
 * The design document makes the original text authoritative and requires unknown
 * frontmatter keys and custom sections to survive (「原文权威：未知 frontmatter 键与
 * 自定义段必须存活」). The way to guarantee that is **not to re-serialise the block at
 * all**:
 *
 * - The body is replaced wholesale, because that is what the author edited.
 * - A frontmatter value is changed by substituting **that one line**, so every other
 *   line — including keys this module has never heard of, and their order, comments
 *   and quoting — is copied through byte for byte.
 *
 * A parser-and-serialiser round trip would satisfy the same requirement *today* and
 * fail the first time the serialiser disagreed with the author's formatting. Copying
 * lines cannot disagree.
 *
 * ## The path is validated by the service that already validates paths
 *
 * `resolveInsideSubRoot` answers the question a setting edit needs — "is this inside
 * `story-bible/`", including the junction case that a lexical check misses — and
 * `isNonAuthoritativeSettingPath` refuses the registries, source archives and history
 * areas. Both are called rather than re-implemented; a second opinion here would be
 * the weaker one.
 *
 * @module host/setting-editor
 */

import { readFileSync } from 'node:fs'
import { sha256Text } from '../lib/hashing.js'

import { isNonAuthoritativeSettingPath, resolveInsideSubRoot } from '../lib/paths.js'
import { writeTextAtomic } from '../runtime/serialization.js'
import { getSetting } from './project-service.js'

/** Codes this module can return. */
export const SETTING_PATH_REQUIRED = 'SETTING_PATH_REQUIRED'
export const SETTING_OUTSIDE_STORY_BIBLE = 'SETTING_OUTSIDE_STORY_BIBLE'
export const SETTING_NOT_AUTHORITATIVE = 'SETTING_NOT_AUTHORITATIVE'
export const SETTING_EDIT_INVALID = 'SETTING_EDIT_INVALID'
export const SETTING_NOT_FOUND = 'SETTING_NOT_FOUND'
/**
 * The file moved between the read and the write.
 *
 * 保存有**版本冲突检查** (§5.4 设定 验收). Without a token the write was pure
 * last-writer-wins: `writeSettingObject` re-read the file and wrote unconditionally, so an
 * edit made from a stale form silently replaced whatever had landed in between — including
 * an edit made in another window, or by a tool.
 *
 * It is a **hash of the text**, not an mtime: a timestamp changes when a file is touched
 * without changing, and two machines editing the same work through a sync folder disagree
 * about mtimes more often than about content.
 */
export const SETTING_VERSION_CONFLICT = 'SETTING_VERSION_CONFLICT'

/**
 * Split a document into its frontmatter block and its body.
 *
 * The block is returned **verbatim**, delimiters included, because the caller copies
 * it through. `null` means the document has no frontmatter, which is different from
 * having an empty one.
 *
 * @param {string} text - the document.
 * @returns {{block: string|null, body: string}} the two parts.
 */
export function splitDocument(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  if (!source.startsWith('---')) return { block: null, body: source }
  // The closing delimiter must be a line of its own: a `---` inside the body is a
  // horizontal rule, and treating it as the end would truncate the document.
  const lines = source.split('\n')
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trimEnd() === '---') { end = index; break }
  }
  if (end < 0) return { block: null, body: source }
  return {
    block: lines.slice(0, end + 1).join('\n'),
    body: lines.slice(end + 1).join('\n').replace(/^\n+/, ''),
  }
}

/**
 * Replace one frontmatter key's value, in place.
 *
 * Only the matching line changes. A key that is not present is **not added**: adding
 * a key means deciding where it goes and how it is quoted, and that is a decision the
 * author's file should make, not this function.
 *
 * @param {string} block - the frontmatter block, verbatim.
 * @param {string} key - the key to replace.
 * @param {string} value - the new value, unquoted.
 * @returns {{ok: boolean, block: string}} the result.
 */
export function replaceFrontmatterValue(block, key, value) {
  const lines = block.split('\n')
  const pattern = new RegExp(`^(\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:\\s*)(.*)$`)
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index])
    if (match === null) continue
    // The existing value's quoting style is kept: an author who wrote `"雪律"` gets
    // `"雪律"` back, not a bare `雪律` that their own tooling may read differently.
    const previous = match[2].trim()
    const quoted = (previous.startsWith('"') && previous.endsWith('"'))
      || (previous.startsWith("'") && previous.endsWith("'"))
    const rendered = quoted ? `${previous[0]}${value}${previous[0]}` : value
    const next = [...lines]
    next[index] = `${match[1]}${rendered}`
    return { ok: true, block: next.join('\n') }
  }
  return { ok: false, block }
}

/**
 * Apply an edit to one setting object and write it back.
 *
 * @param {string} root - work root.
 * @param {object} edit - `{ path, body, frontmatter }`.
 * @returns {{ok: boolean, code: string, reason: string, path: string, bytes: number, changed: boolean}} the outcome.
 */
export function writeSettingObject(root, edit) {
  const failure = { ok: false, code: '', reason: '', path: '', bytes: 0, changed: false, version: '' }
  if (typeof root !== 'string' || root === '') {
    return { ...failure, code: 'ROOT_REQUIRED', reason: '缺少作品根目录' }
  }
  const relativePath = typeof edit?.path === 'string' ? edit.path.trim() : ''
  if (relativePath === '') {
    return { ...failure, code: SETTING_PATH_REQUIRED, reason: '缺少设定对象路径' }
  }
  const hasBody = typeof edit?.body === 'string'
  const frontmatter = edit?.frontmatter !== null && typeof edit?.frontmatter === 'object' ? edit.frontmatter : null
  if (!hasBody && frontmatter === null) {
    return { ...failure, code: SETTING_EDIT_INVALID, reason: '没有要写入的内容（body 与 frontmatter 都为空）' }
  }

  // The same two checks `getSetting` performs, in the same order, so an edit cannot
  // reach a path a read would refuse.
  const relative = relativePath.split('\\').join('/')
  if (!relative.startsWith('story-bible/')) {
    return { ...failure, code: SETTING_OUTSIDE_STORY_BIBLE, reason: `设定对象必须在 story-bible/ 下：${relative}` }
  }
  const resolved = resolveInsideSubRoot(root, relative, 'story-bible', { mustExist: true })
  if (resolved.ok !== true) {
    return {
      ...failure,
      code: resolved.code === 'PATH_OUTSIDE_ROOT' || resolved.code === 'PATH_ESCAPE' || resolved.code === 'PATH_REPARSE'
        ? SETTING_OUTSIDE_STORY_BIBLE
        : resolved.code,
      reason: resolved.reason,
    }
  }
  const inner = resolved.relative.replace(/^story-bible\//, '')
  if (isNonAuthoritativeSettingPath(inner)) {
    return {
      ...failure,
      code: SETTING_NOT_AUTHORITATIVE,
      reason: `该路径属于登记表、来源归档或历史区，不是可编辑的设定对象：${relative}`,
    }
  }

  let current
  try {
    current = readFileSync(resolved.absolute, 'utf8')
  } catch (error) {
    return { ...failure, code: SETTING_NOT_FOUND, reason: `读取失败：${String(error?.message ?? error)}` }
  }

  const split = splitDocument(current)
  // The conflict check, before anything is written. A caller that sends no `version` is
  // asking for the old behaviour and gets it — the Host has no way to tell an old client
  // from a deliberate overwrite, and refusing would break every existing caller.
  const sentVersion = typeof edit?.version === 'string' ? edit.version : ''
  if (sentVersion !== '') {
    const actual = sha256Text(current)
    if (sentVersion !== actual) {
      return {
        ...failure,
        code: SETTING_VERSION_CONFLICT,
        reason: '这个文件在你打开之后被改过：本次编辑基于旧版本，写入会覆盖掉中间那次改动。重新载入后再改。',
        path: resolved.relative,
        version: actual,
      }
    }
  }
  let block = split.block
  if (frontmatter !== null && block !== null) {
    for (const [key, value] of Object.entries(frontmatter)) {
      // A non-string value is rendered with `String`, and `null` removes nothing: a
      // removal is an edit this module does not perform, because deleting a line from
      // an author's file is not the same kind of act as changing one.
      const replaced = replaceFrontmatterValue(block, key, value === null || value === undefined ? '' : String(value))
      if (replaced.ok) block = replaced.block
    }
  }
  const body = hasBody ? edit.body : split.body
  const next = block === null ? body : `${block}\n\n${body}`

  // A no-op write is not performed: rewriting a file with identical content changes
  // its mtime and makes every watcher downstream think the object moved.
  if (next === current) {
    return { ok: true, code: '', reason: '', path: resolved.relative, bytes: current.length, changed: false, version: sha256Text(current) }
  }
  try {
    writeTextAtomic(resolved.absolute, next)
  } catch (error) {
    return { ...failure, code: 'SETTING_WRITE_FAILED', reason: `写入失败：${String(error?.message ?? error)}` }
  }
  return { ok: true, code: '', reason: '', path: resolved.relative, bytes: next.length, changed: true, version: sha256Text(next) }
}

/**
 * Read one setting object for editing: its text, split into the two parts an editor
 * needs, plus the parsed frontmatter so a form can show the keys.
 *
 * @param {string} root - work root.
 * @param {string} relativePath - path below `story-bible/`.
 * @returns {{ok: boolean, code: string, reason: string, object: object|null}} the object.
 */
export function readSettingForEdit(root, relativePath) {
  const read = getSetting(root, relativePath)
  if (read.ok !== true) return { ok: false, code: read.code, reason: read.reason, object: null }
  const split = splitDocument(read.object.text)
  return {
    ok: true,
    code: '',
    reason: '',
    object: {
      path: read.object.path,
      text: read.object.text,
      frontmatter: read.object.frontmatter ?? {},
      body: split.body,
      hasFrontmatter: split.block !== null,
      // The token the caller must send back with an edit. Handing it out here is what
      // makes the conflict check possible at all: a caller cannot send a version it was
      // never given.
      version: sha256Text(read.object.text),
      characters: read.object.characters ?? 0,
    },
  }
}