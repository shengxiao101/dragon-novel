/**
 * Searching committed prose, on the Host.
 *
 * ## Why this module exists
 *
 * The reading screen could show a chapter and had no way to find anything in it. The
 * design document is explicit about where the work belongs: 「**Host 侧**新增
 * `searchProse`（章节内 / 全书），返回命中位置与上下文片段。**不要全量拉正文到浏览器**」.
 *
 * That last clause is the same rule the export path broke (P0-5): a search that reads
 * every chapter into the browser to run `indexOf` there turns a lookup into a transfer,
 * and a 120-chapter work pays for it on every keystroke.
 *
 * ## What crosses the boundary
 *
 * The **hits**, each with a snippet and enough position information to show it in
 * context — never the documents. A snippet is bounded by
 * {@link SNIPPET_RADIUS} characters either side of the match, so the response size
 * depends on how many hits there are rather than on how long the work is.
 *
 * ## Positions are line-based, not byte-based
 *
 * A byte offset is meaningless in an editor that reflows, and a line number survives
 * a change to the prose before it. Each hit carries the **1-based line** and the
 * **column** within that line, which is what a "go to this match" control needs.
 *
 * ## The search is literal
 *
 * No regular expressions, and no `RegExp` constructed from the query: an author
 * searching for `(` or `.*` is searching for those characters. Case-insensitivity is
 * offered because prose search is a reading aid; everything else is exact.
 *
 * @module host/prose-search
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { listCommittedChapters } from './project-service.js'

/** Where committed prose lives, relative to the work root. */
export const PROSE_RELATIVE = 'main'

/** Characters of context kept either side of a match. */
export const SNIPPET_RADIUS = 40

/** The scopes the design document asks for: within one chapter, or across the work. */
export const SEARCH_SCOPES = Object.freeze(['chapter', 'work'])

/** How many hits a single search returns before it stops. */
export const DEFAULT_LIMIT = 100

/** The largest limit a caller may ask for. */
export const MAX_LIMIT = 500

/**
 * Strip a document's YAML frontmatter block, keeping the **line count** intact.
 *
 * The frontmatter is metadata, not prose, so a search must not match inside it — but
 * replacing it with nothing would shift every line number below it, and a hit would
 * then point at the wrong line. The block is replaced by blank lines so positions stay
 * true.
 *
 * @param {string} text - the document.
 * @returns {string} the body, with the frontmatter blanked out.
 */
export function blankFrontmatter(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  if (!source.startsWith('---')) return source
  const lines = source.split('\n')
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trimEnd() === '---') { end = index; break }
  }
  if (end < 0) return source
  return [...Array(end + 1).fill(''), ...lines.slice(end + 1)].join('\n')
}

/**
 * One snippet around a match.
 *
 * @param {string} line - the line the match is on.
 * @param {number} column - the 0-based column of the match.
 * @param {number} length - the match length.
 * @returns {{before: string, match: string, after: string, truncatedStart: boolean, truncatedEnd: boolean}} the snippet.
 */
export function snippetOf(line, column, length) {
  const start = Math.max(0, column - SNIPPET_RADIUS)
  const end = Math.min(line.length, column + length + SNIPPET_RADIUS)
  return {
    before: line.slice(start, column),
    match: line.slice(column, column + length),
    after: line.slice(column + length, end),
    // Whether the snippet was cut, so the interface can show an ellipsis rather than
    // implying the line starts or ends there.
    truncatedStart: start > 0,
    truncatedEnd: end < line.length,
  }
}

/**
 * Every hit in one document.
 *
 * @param {string} text - the document.
 * @param {string} query - the literal to find.
 * @param {boolean} caseSensitive - whether the search is case-sensitive.
 * @param {number} limit - stop after this many hits.
 * @returns {object[]} the hits, each with its line and snippet.
 */
export function findInDocument(text, query, caseSensitive, limit) {
  if (query === '') return []
  const lines = blankFrontmatter(text).split('\n')
  const needle = caseSensitive ? query : query.toLowerCase()
  const hits = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const haystack = caseSensitive ? line : line.toLowerCase()
    let from = 0
    for (;;) {
      const column = haystack.indexOf(needle, from)
      if (column < 0) break
      hits.push({ line: index + 1, column: column + 1, snippet: snippetOf(line, column, query.length) })
      if (hits.length >= limit) return hits
      // Overlapping matches are not reported twice: advancing by the match length is
      // what stops `aa` in `aaa` from being found at both column 1 and 2, which reads
      // as a duplicate rather than as two hits.
      from = column + query.length
    }
  }
  return hits
}

/**
 * Search committed prose.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ query, scope, fileName, caseSensitive, limit }`.
 * @returns {{ok: boolean, reason: string, hits: object[], chapters: number, total: number, truncated: boolean}} the result.
 */
export function searchProse(root, options = {}) {
  const failure = { ok: false, reason: '', hits: [], chapters: 0, total: 0, truncated: false }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const query = typeof options.query === 'string' ? options.query : ''
  if (query === '') return { ...failure, reason: '请输入要搜索的内容' }
  const scope = SEARCH_SCOPES.includes(options.scope) ? options.scope : 'work'
  const limit = Number.isInteger(options.limit) && options.limit > 0
    ? Math.min(options.limit, MAX_LIMIT)
    : DEFAULT_LIMIT

  let catalogue
  try {
    catalogue = listCommittedChapters(root)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  if (scope === 'chapter') {
    const fileName = typeof options.fileName === 'string' ? options.fileName : ''
    if (fileName === '') return { ...failure, reason: '按章搜索需要 fileName' }
    const found = catalogue.find((chapter) => chapter.fileName === fileName)
    if (found === undefined) return { ...failure, reason: `未找到章节文件：${fileName}` }
    catalogue = [found]
  }
  if (catalogue.length === 0) return { ...failure, reason: '这部作品还没有已提交的正文' }

  const directory = join(root, ...PROSE_RELATIVE.split('/'))
  const hits = []
  let truncated = false
  let scanned = 0
  for (const chapter of catalogue) {
    const path = join(directory, chapter.fileName)
    if (!existsSync(path)) continue
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    scanned += 1
    const remaining = limit - hits.length
    const found = findInDocument(text, query, options.caseSensitive === true, remaining)
    for (const hit of found) {
      hits.push({
        fileName: chapter.fileName,
        chapterNumber: chapter.number,
        chapterTitle: chapter.title,
        ...hit,
      })
    }
    if (hits.length >= limit) {
      // Reported rather than silently dropped: a search that stops at 100 and says
      // nothing reads as "there are exactly 100".
      truncated = true
      break
    }
  }
  return { ok: true, reason: '', hits, chapters: scanned, total: hits.length, truncated }
}