/**
 * Assembling a prose export on the Host.
 *
 * ## Why this module exists
 *
 * The browser used to assemble exports itself: `buildExport` called
 * `loadChapterText` once per chapter and joined the results in memory. Two things
 * are wrong with that, and the design document names both:
 *
 * - 「加载大部小说时先读目录和当前章，**不一次性把全书放进浏览器**」 (§4.4). A
 *   120-chapter work meant 120 round trips and the whole novel resident in a tab.
 * - 「首版导出 Markdown 和 UTF-8 TXT，支持**全书、单卷、章节范围**，展示目录与字数
 *   预览」 (§4.4). The browser version hard-coded Markdown and could only do "the
 *   whole work" or "one chapter".
 *
 * ## What crosses the boundary
 *
 * The assembled **text**, its length, and a table of contents. Not the chapter files:
 * an export is one document, and the browser has no use for the pieces.
 *
 * ## The chapter number is the identity, not the file name
 *
 * Chapters are selected and ordered by the number the document **declares in its
 * heading** (`listCommittedChapters` reads it), because the design document is
 * explicit that a file name is not an identity across volumes (audit B16). A chapter
 * with no declared number sorts last rather than being dropped: dropping it would
 * silently lose prose from an export, which is the one thing an export must not do.
 *
 * @module host/prose-export
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { listCommittedChapters } from './project-service.js'

/** The formats §4.4 requires. */
export const EXPORT_FORMATS = Object.freeze(['markdown', 'text'])

/** The scopes §4.4 requires. */
export const EXPORT_SCOPES = Object.freeze(['work', 'volume', 'range'])

/** Where committed prose lives, relative to the work root. */
export const PROSE_RELATIVE = 'main'

/**
 * Count the visible, non-whitespace characters of a document.
 *
 * The design document requires the count to be defined rather than assumed:
 * 「中文『字数』应明确口径：默认按可见非空白字符统计」. Markdown markers are counted
 * as characters here, which is the stated default — the advanced counts (punctuation,
 * CJK-only, model tokens) are a separate figure and are deliberately not mixed in.
 *
 * @param {string} text - the document text.
 * @returns {number} the count.
 */
export function countVisibleCharacters(text) {
  return String(text ?? '').replace(/\s/g, '').length
}

/**
 * Select the chapters an export covers.
 *
 * @param {object[]} chapters - the committed-chapter projection.
 * @param {object} request - `{ scope, volume, from, to }`.
 * @returns {{ok: boolean, reason: string, selected: object[]}} the selection.
 */
export function selectChapters(chapters, request) {
  chapters=[...chapters].sort((a,b)=>(Number(a.volume?.split('-')[1])||1)-(Number(b.volume?.split('-')[1])||1)||(a.number??Infinity)-(b.number??Infinity))
  const scope = EXPORT_SCOPES.includes(request?.scope) ? request.scope : 'work'
  if (scope === 'volume') {
    const volume = typeof request?.volume === 'string' ? request.volume : ''
    if (volume === '') return { ok: false, reason: '按卷导出需要 volume', selected: [] }
    const selected = chapters.filter((chapter) => chapter.volume === volume)
    if (selected.length === 0) return { ok: false, reason: `卷 ${volume} 下没有已提交的正文`, selected: [] }
    return { ok: true, reason: '', selected }
  }
  if (scope === 'range') {
    const from = Number.isInteger(request?.from) ? request.from : null
    const to = Number.isInteger(request?.to) ? request.to : null
    if (from === null && to === null) return { ok: false, reason: '按范围导出需要 from 或 to', selected: [] }
    // A chapter with no declared number cannot be inside a numeric range, and
    // including it would make the range mean something other than it says.
    const selected = chapters.filter((chapter) => {
      if(request.volume&&chapter.volume!==request.volume)return false
      if (chapter.number === null) return false
      if (from !== null && chapter.number < from) return false
      if (to !== null && chapter.number > to) return false
      return true
    })
    if (selected.length === 0) return { ok: false, reason: `第 ${from ?? '?'}–${to ?? '?'} 章没有已提交的正文`, selected: [] }
    return { ok: true, reason: '', selected }
  }
  if (chapters.length === 0) return { ok: false, reason: '这部作品还没有已提交的正文', selected: [] }
  return { ok: true, reason: '', selected: chapters }
}

/**
 * Strip a document's YAML frontmatter block.
 *
 * The frontmatter is **metadata about the chapter** (`volume`, `chapter_id`, …), not
 * prose. An export is a projection of the prose layer, and leaving the metadata in
 * would put `--- volume: volume-01 ---` in the middle of a novel — the design
 * document keeps the three fact layers apart, and this is the same rule applied to
 * what crosses the boundary.
 *
 * @param {string} text - the document text.
 * @returns {string} the body.
 */
export function stripFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  if (!source.startsWith('---')) return source
  const end = source.indexOf('\n---', 3)
  if (end < 0) return source
  const after = source.indexOf('\n', end + 1)
  return after < 0 ? '' : source.slice(after + 1).replace(/^\n+/, '')
}

/**
 * Assemble one export.
 *
 * @param {string} root - work root.
 * @param {object} [request] - `{ scope, volume, from, to, format }`.
 * @returns {{ok: boolean, reason: string, text: string, format: string, chapters: object[], characters: number, toc: object[]}} the export.
 */
export function exportProse(root, request = {}) {
  const failure = { ok: false, reason: '', text: '', format: '', chapters: [], characters: 0, toc: [] }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const format = EXPORT_FORMATS.includes(request?.format) ? request.format : 'markdown'

  let catalogue
  try {
    catalogue = listCommittedChapters(root)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const selection = selectChapters(catalogue, request)
  if (!selection.ok) return { ...failure, reason: selection.reason }

  const directory = join(root, ...PROSE_RELATIVE.split('/'))
  const parts = []
  const toc = []
  let characters = 0
  for (const chapter of selection.selected) {
    const path = join(directory, chapter.fileName)
    if (!existsSync(path)) {
      // A catalogue entry whose file is gone is reported rather than skipped: a
      // partial export that looks complete is worse than a failed one.
      return { ...failure, reason: `第 ${chapter.number ?? '?'} 章的正文文件不存在：${chapter.fileName}` }
    }
    let body
    try {
      body = readFileSync(path, 'utf8')
    } catch (error) {
      return { ...failure, reason: `第 ${chapter.number ?? '?'} 章读取失败：${String(error?.message ?? error)}` }
    }
    const prose = stripFrontmatter(body)
    parts.push(prose.trimEnd())
    const count = countVisibleCharacters(prose)
    characters += count
    toc.push({
      number: chapter.number,
      title: chapter.title,
      fileName: chapter.fileName,
      characters: count,
    })
  }

  // Markdown keeps the document's own headings and separates chapters with a blank
  // line; plain text drops the heading markers, which is the difference the two
  // formats are for.
  const text = format === 'text'
    ? parts.map((part) => part.replace(/^#{1,6}\s+/gm, '')).join('\n\n')
    : parts.join('\n\n')

  return {
    ok: true,
    reason: '',
    text: `${text}\n`,
    format,
    chapters: selection.selected,
    characters,
    toc,
  }
}
