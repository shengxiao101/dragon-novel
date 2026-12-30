/**
 * The outline screen's 「关联事项」 sidebar: the plot documents a chapter belongs to.
 *
 * ## The verification the plan demanded, and what it found
 *
 * The plan's step P1-3 says: 「数据来源：`getOutline` / `readVolumeIndex` 的投影里是否已有
 * 伏笔/谜团/承诺/账本？**需先核实**；没有则要在 `buildOutline` 里补投影」.
 *
 * Checked, and the answer has two halves:
 *
 * 1. **The four concepts are not structured data.** They live *inside* the documents under
 *    `story-bible/plot/` — the bootstrap template declares `读者承诺账本.md`,
 *    `冲突博弈卡模板.md`, `总纲.md` and the directory itself, and the phase that owns them
 *    is described as 「维护谜团、伏笔、读者承诺、升级、资源与冲突账本」 with the exit gate
 *    「账本引用可解析」. So there is no 伏笔 table to read.
 * 2. **Nothing projected them at all.** `buildOutline` returns
 *    `volumes / chapterCards / committedChapters / ambiguousChapters / unattributedChapters`,
 *    and a unit carries `kind / id / episodeId / number / title / planState / sourcePath /
 *    chapters`. The plot directory was invisible to the outline screen.
 *
 * ## What this module does about it
 *
 * It projects the **documents**, each with its own headings, rather than inventing a
 * taxonomy the files do not have. A sidebar that claimed to list 「伏笔」 would be guessing:
 * a document can carry several of the four kinds, and which one a section belongs to is
 * the author's own labelling. Showing the documents and their sections tells the author
 * where to look without asserting a classification that is not in the files.
 *
 * ## Read, never written
 *
 * The plot documents are the author's own text and this module only reads them. The one
 * thing it refuses is a path outside `story-bible/plot/` — the same boundary
 * `getSetting` draws, and the reason it is drawn here too is that a sidebar is a read
 * surface an author will point at whatever they like.
 *
 * @module host/plot-items
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { resolveInsideSubRoot } from '../lib/paths.js'

/** Where the plot documents live, relative to the work root. */
export const PLOT_RELATIVE = 'story-bible/plot'

/**
 * The kinds the design document names, and the words that suggest each.
 *
 * Used for a **hint** on a document, never for a verdict: a document whose text mentions
 * 伏笔 is not thereby a 伏笔 ledger, and the sidebar says "may relate to" rather than
 * "is". The hint exists so the four kinds the document names are reachable by search,
 * not so a document can be filed under one.
 *
 * @type {Readonly<Record<string, string[]>>}
 */
export const KIND_HINTS = Object.freeze({
  foreshadow: Object.freeze(['伏笔', '铺垫', 'foreshadow']),
  mystery: Object.freeze(['谜团', '悬念', 'mystery']),
  promise: Object.freeze(['承诺', '卖点', '钩子', 'promise']),
  ledger: Object.freeze(['账本', '台账', 'ledger', '清单']),
})

/**
 * The level-one and level-two headings of a document, in order.
 *
 * Only the first two levels: a plot document's third level is prose detail, and a
 * sidebar that listed every heading would be longer than the document.
 *
 * @param {string} text - the document text.
 * @returns {{level: number, title: string}[]} the headings.
 */
export function headingsOf(text) {
  const out = []
  for (const line of String(text ?? '').split('\n')) {
    const match = /^(#{1,2})\s+(.+?)\s*$/.exec(line)
    if (match === null) continue
    out.push({ level: match[1].length, title: match[2] })
  }
  return out
}

/**
 * Which of the four kinds a document's text mentions.
 *
 * A **hint**, and plural: a document may mention several, and returning all of them is
 * the honest answer. An empty array means "none mentioned", not "none applies".
 *
 * @param {string} text - the document text.
 * @returns {string[]} the kinds mentioned.
 */
export function kindHintsOf(text) {
  const lowered = String(text ?? '').toLowerCase()
  const found = []
  for (const [kind, words] of Object.entries(KIND_HINTS)) {
    if (words.some((word) => lowered.includes(word.toLowerCase()))) found.push(kind)
  }
  return found
}

/**
 * Read the plot documents for one work.
 *
 * ## 为什么这里不是 `join(root, …)` + `readFileSync`（审计 HOST-04）
 *
 * 旧实现是 `existsSync(join(root, 'story-bible', 'plot'))`，然后 `readdirSync` 与
 * `readFileSync`。当 `story-bible/` 本身正常、而 `plot/` 是指向项目外的 **junction**（或其中
 * 某个 `.md` 是指向项目外的 symlink）时，`join` 拼出来的字符串**看起来**在项目内，
 * 而实际读取落在项目之外 —— 侧栏于是把外部文件的标题渲染出来。字符串前缀比较看不出这件事，
 * 因为前缀是对的。
 *
 * 现在路径由 `src/lib/paths.js` 的 {@link resolveInsideSubRoot} 判定，也就是**包里已有的**
 * 那一个解析器（`resolveProjectPathWithin` / `getSetting` 走的同一条）。不另造一套规则的理由与
 * 那处注释相同：两套规则一定会漂移，而漂移的那一套是没人测的那一套。它做三件事：
 *
 * 1. **先复核根**（`projectBoundaryCheck`）：`story-bible/` 变成链接时立刻拒绝，而不是走到
 *    目录枚举才发现；
 * 2. 在 `story-bible/plot/` **这个子根内**逐分量查 reparse point —— 目录本身是链接、或路径
 *    中任何一层是链接都会被拒；
 * 3. 每个 `.md` **文件**再解析一次。第 2 步只看目录链，一个文件级的 symlink 不会被它看到，
 *    而"其中的 .md 是指向项目外的 symlink"正是方案点名的第二类负例。
 *
 * ## 拒绝策略：一律拒绝（不是"realpath 仍在许可子根内则允许"）
 *
 * 方案给出两条可选策略。这里选**一律拒绝**，理由是覆盖范围而不是严格程度：
 * `.md` 文件是**内容**，不是资源引用；一个作者从项目外链一份文档进来，产品没有办法在界面上
 * 表达"这份文档不在作品里"（它会以一条普通条目出现在侧栏，可被当作作品内容引用）。
 * 而"允许 realpath 落在子根内"这条更宽松的策略需要额外证明每个链接的目标仍在子根内 ——
 * 那是 `hasReparseComponent` **已经**为一律拒绝付出的检查，宽松策略在此基础上还要多一次
 * realpath 比较，换来的只是"支持内部链接"这个本次没有需求的功能。
 *
 * ## 它不消除 TOCTOU
 *
 * 检查与 `readFileSync` 之间仍然有一个窗口：链接可以在两步之间被换上。这里**不声称**消除了
 * 它 —— 一次 `lstat` 不可能消除竞争。真正把窗口关掉需要"用一个已解析、已确认的句柄去读"
 * （Node 的 `fs` 没有"相对目录句柄打开"的稳定接口，见 `paths.js` 里 H06 的长注释）。
 * 这里做的是让**静态**链接不再是一条静默的读取路径：这是本模块能独立提供的全部。
 *
 * @param {string} root - work root.
 * @returns {{ok: boolean, reason: string, items: object[]}} the documents.
 */
export function readPlotItems(root) {
  if (typeof root !== 'string' || root === '') return { ok: false, reason: '缺少作品根目录', items: [] }
  // 目录本身也过同一个解析器：`resolveInsideSubRoot` 的 `mustExist: false` 语义允许"还没建"，
  // 那种情况由下面的 `existsSync` 报成"没有 plot/"，而不是报成一次失败。
  const directory = resolveInsideSubRoot(root, PLOT_RELATIVE, 'story-bible')
  if (directory.ok !== true) {
    // 稳定码在 `reason` 里（`PATH_REPARSE` / `PATH_OUTSIDE_ROOT` / …），与设定读取路径同源。
    return { ok: false, reason: `${directory.code}: ${directory.reason}`, items: [] }
  }
  if (!existsSync(directory.absolute)) {
    // Absent is reported as absent rather than as empty: a work whose plot directory was
    // never created is a different fact from one whose plot documents are all empty, and
    // the sidebar says which.
    return { ok: true, reason: '', items: [] }
  }
  let names
  try {
    names = readdirSync(directory.absolute).filter((name) => name.toLowerCase().endsWith('.md')).sort()
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), items: [] }
  }
  const items = []
  for (const name of names) {
    // **每一个文件单独解析一次。** 上面的目录解析只覆盖到目录链，而这一条覆盖文件本身
    // （方案点名的第二类负例：单个 `.md` 是指向项目外的 symlink）。
    const file = resolveInsideSubRoot(root, `${PLOT_RELATIVE}/${name}`, 'story-bible')
    if (file.ok !== true) {
      // 被拒的文件**不读取**，也不静默丢掉：它带着稳定码出现在结果里，理由可见。
      // 丢掉它会让"侧栏少了一份文档"看起来像"项目里没有这份文档"。
      items.push({
        fileName: name,
        path: `${PLOT_RELATIVE}/${name}`,
        unreadable: true,
        headings: [],
        kinds: [],
        characters: 0,
        code: file.code,
        reason: file.reason,
      })
      continue
    }
    let text
    try {
      text = readFileSync(file.absolute, 'utf8')
    } catch {
      // One unreadable document must not hide the others, and it is reported rather than
      // dropped so the loss is visible.
      items.push({ fileName: name, path: `${PLOT_RELATIVE}/${name}`, unreadable: true, headings: [], kinds: [], characters: 0 })
      continue
    }
    items.push({
      fileName: name,
      path: `${PLOT_RELATIVE}/${name}`,
      unreadable: false,
      // The document's own structure, not a classification invented here.
      headings: headingsOf(text),
      kinds: kindHintsOf(text),
      characters: text.replace(/\s/g, '').length,
    })
  }
  return { ok: true, reason: '', items }
}

/**
 * The plot items relevant to one chapter, for the outline screen's sidebar.
 *
 * ## Why this is not a keyword search over the prose
 *
 * A chapter's relevance to a plot document is the author's judgement, and a keyword match
 * would present a guess as a finding. So the filter is the one thing the files **do**
 * state: a heading that names the chapter, or a document the caller asked for by name.
 * Everything else is returned as context rather than as a match.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ chapterNumber, chapterTitle }`.
 * @returns {{ok: boolean, reason: string, related: object[], other: object[]}} the split.
 */
export function readRelatedPlotItems(root, options = {}) {
  const read = readPlotItems(root)
  if (read.ok !== true) return { ok: false, reason: read.reason, related: [], other: [] }
  const number = Number.isInteger(options.chapterNumber) ? options.chapterNumber : null
  const title = typeof options.chapterTitle === 'string' ? options.chapterTitle.trim() : ''
  const needles = []
  if (number !== null) needles.push(`第 ${number} 章`, `第${number}章`)
  if (title !== '') needles.push(title)
  const related = []
  const other = []
  for (const item of read.items) {
    const matched = needles.length > 0 && item.headings.some((heading) => needles.some((needle) => heading.title.includes(needle)))
    if (matched) related.push(item)
    else other.push(item)
  }
  return { ok: true, reason: '', related, other }
}