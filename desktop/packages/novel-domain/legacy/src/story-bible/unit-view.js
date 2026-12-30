/**
 * 单元章节合订视图：把一个单元的章节卡连排成一份**只读派生物**。
 *
 * 为什么是派生物而不是改存储：Story Bible 的契约是"一个对象 = 一个文件 = 一个 frontmatter"。
 * 章节卡的逐章 `status`、`depends_on`（前置章节）、ID 登记、环检测、按文件比对的漂移检测
 * 全都挂在这条契约上。把 15 章塞进一个 md 会同时动到 `validation`、`narrative`、
 * `volume_audit`、`change_plans`、创作侧上下文编译，还得把"整单元失效"换掉"逐章失效"——
 * 代价远大于收益（实测 100 章只省 5–6 秒）。
 *
 * 本模块取的是另一条路：**权威数据不动，另生成一份只读合订视图**，
 * 让人（和 agent）能一眼看完整单元的 15 章节奏，而校验/审计/读集完全不受影响。
 *
 * 三条硬约束：
 *
 * 1. **落在 story-bible 之外**（默认 `<项目根>/unit/`）——放进去会被 `read_set_for` 收进
 *    每个阶段的读集，还会被 `validation` 当对象解析；
 * 2. **逐字节确定**：输出不含时间戳，只含输入摘要，同一输入两次运行完全一致；
 * 3. **不覆盖非本工具产物**：目标文件没有本文件的标记就拒绝写入（除非显式 `force`）。
 *
 * 等价要点与已知差异（`story_bible/unit_view.py` 的 ESM 移植）：
 *
 * - 所有中文文案、标记、`{:02d}` 补零、`·`/`–`/`：`/`、` 等全角半角标点逐字符照抄。
 * - `tempfile.NamedTemporaryFile + os.replace` 用 `lib/fsx.js` 的 `atomicWriteText` 等价
 *   （同目录临时文件 → flush → fsync → rename）；失败时仍抛 {@link UnitViewError}，
 *   消息形状保持 `视图无法写入 <路径>：<底层错误>`，只是底层错误文本来自 Node 而非
 *   CPython 的 `OSError`（例如 `ENOTDIR: not a directory, mkdir '…'` 对应
 *   `[Errno 20] Not a directory: '…'`）。
 * - `_CHAPTER_FILE_RE` 的 `\d` 只匹配 ASCII 数字（Python 还匹配其它 Unicode 十进制数字），
 *   `_known_units` 的"文件名主干是数字"判断同理；`*.md` 匹配大小写敏感。
 *   项目文件名一律是 ASCII 小写，这几处差异只影响病态输入。
 *
 * @module story-bible/unit-view
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative as relativePath, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'

import { errorMessage } from '../lib/errors.js'
import { atomicWriteText } from '../lib/fsx.js'
import { digestJson, sha256FileSync } from '../lib/hashing.js'
import { parseFrontmatter } from './contracts.js'
import { readSourceText } from './textcache.js'

/**
 * 视图根目录名：位于**项目根**下，与 story-bible/ 平级。
 * @type {string}
 */
export const VIEW_DIRNAME = 'unit'

/**
 * 判定"这个文件是本工具生成的"的标记；没有它的同名文件一律不覆盖。
 * @type {string}
 */
export const VIEW_MARKER = '<!-- unit-chapter-view: 只读派生物，手工编辑会被下次生成覆盖 -->'

/** 章节卡文件名形如 `01-03.md`（单元号-章号）。 */
const CHAPTER_FILE_RE = /^(\d{2})-(\d{2})\.md$/

/** 严格 UTF-8 解码器：非法字节序列抛 `TypeError`（等价 `UnicodeDecodeError`）。 */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

/** 宽松 UTF-8 解码器：非法字节序列替换为 U+FFFD（等价 `errors="replace"`）。 */
const LENIENT_UTF8 = new TextDecoder('utf-8', { fatal: false })

/** 视图生成失败（卷/单元不存在、目标越界或不可读）。 */
export class UnitViewError extends Error {
  /**
   * @param {string} message - 中文说明（Python 侧无诊断码前缀，此处同样不加）。
   * @param {Error} [cause] - 触发本次失败的底层错误（对应 `raise ... from exc`）。
   */
  constructor(message, cause) {
    super(message)
    this.name = 'UnitViewError'
    if (cause !== undefined) this.cause = cause
  }
}

/** 一个已收集的章节卡。 */
/**
 * @typedef {object} ChapterEntry
 * @property {number} number - 章号（文件名里的两位数字）。
 * @property {string} id - frontmatter 的 `id`，缺失时为空串。
 * @property {string} status - frontmatter 的 `status`，缺失时为 `unknown`。
 * @property {string} path - 磁盘绝对路径。
 * @property {string} relative - `volumes/<卷>/章节/<文件名>`。
 * @property {string} body - 去 frontmatter 后的正文。
 * @property {string} sha256 - 章节卡原始字节的 sha256（裸十六进制）。
 */

/**
 * 一个单元的合订视图数据。
 * @typedef {object} UnitView
 * @property {number} unit - 单元号。
 * @property {ChapterEntry[]} chapters - 章节卡（按章号升序）。
 * @property {number} chapter_count - 章节数。
 * @property {number[]} span - `[最小章号, 最大章号]`，无章节时为 `[]`。
 * @property {number[]} missing - 1..最大章号之间缺失的章号。
 * @property {number} confirmed - `status == "confirmed"` 的章节数。
 * @property {number} draft - `status == "draft"` 的章节数。
 * @property {string} digest - 本单元章节卡 `[{path, sha256}]` 的规范 JSON 摘要。
 */

/**
 * 把数值格式化成源实现 `{:02d}` 的等价文本。
 * @param {number} value - 整数。
 * @returns {string} 至少两位、左侧补零的十进制文本。
 */
function pad2(value) {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * Python `Path.is_dir()`（跟随符号链接，`OSError` 一律算"不是目录"）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否是目录。
 */
function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Python `Path.is_file()`（跟随符号链接，`OSError` 一律算"不是文件"）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否是普通文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Python `Path.stem`：文件名去掉最后一个后缀。
 *
 * 与 `basename` + `lastIndexOf('.')` 的朴素写法不同：前导点不算后缀分隔
 * （`Path(".md").stem == ".md"`），末尾点也不算（`Path("a.").stem == "a."`）。
 * @param {string} name - 文件名（不是路径）。
 * @returns {string} 主干。
 */
function stemOf(name) {
  const index = name.lastIndexOf('.')
  return index > 0 && index < name.length - 1 ? name.slice(0, index) : name
}

/**
 * `Path.as_posix()`：Windows 分隔符换成 `/`。
 * @param {string} path - 路径。
 * @returns {string} POSIX 形式。
 */
function asPosix(path) {
  return path.split(sep).join('/')
}

/**
 * Python `str.strip("\n")`：只去两端的换行符。
 * @param {string} value - 文本。
 * @returns {string} 去掉两端换行后的文本。
 */
function stripNewlines(value) {
  let start = 0
  let end = value.length
  while (start < end && value[start] === '\n') start += 1
  while (end > start && value[end - 1] === '\n') end -= 1
  return value.slice(start, end)
}

/**
 * 读文件并按 `utf-8-sig` 严格解码（剥 BOM）。
 * @param {string} path - 文件路径。
 * @returns {string} 文本。
 * @throws {TypeError} 字节不是有效 UTF-8 时。
 */
function readUtf8Sig(path) {
  return STRICT_UTF8.decode(readFileSync(path))
}

/**
 * 章节卡目录：`<story-bible>/volumes/<卷>/章节`。
 * @param {string} storyBible - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {string} 目录路径。
 */
function chapterDir(storyBible, volume) {
  return join(storyBible, 'volumes', volume, '章节')
}

/**
 * 收集该单元已存在的章节卡（按章号升序），正文逐字保留。
 *
 * @param {string} storyBible - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {number} unitNumber - 单元号。
 * @returns {ChapterEntry[]} 章节卡列表；章节目录还没建（单元卡已立、章节卡尚未生成）
 *   属于正常中间状态，返回 `[]`（不是错误）。
 * @throws {UnitViewError} 章节卡存在但无法读取时（`章节卡无法读取：<文件名>：<原因>`）。
 */
export function collectChapters(storyBible, volume, unitNumber) {
  const base = chapterDir(storyBible, volume)
  if (!isDir(base)) return []
  const prefix = `${pad2(unitNumber)}-`
  const names = readdirSync(base)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.md'))
    .sort((left, right) => {
      const a = left.toLowerCase()
      const b = right.toLowerCase()
      return a < b ? -1 : a > b ? 1 : 0
    })
  const found = []
  for (const name of names) {
    const path = join(base, name)
    const match = CHAPTER_FILE_RE.exec(name)
    if (match === null || Number(match[1]) !== unitNumber) continue
    const number = Number(match[2])
    let text
    try {
      text = readSourceText(path)
    } catch (error) {
      throw new UnitViewError(`章节卡无法读取：${name}：${errorMessage(error)}`, error)
    }
    const [metadata] = parseFrontmatter(text)
    found.push({
      number,
      id: String(metadata.id || ''),
      status: String(metadata.status || 'unknown'),
      path,
      relative: `volumes/${volume}/章节/${name}`,
      body: stripFrontmatter(text),
      sha256: sha256FileSync(path),
    })
  }
  found.sort((left, right) => left.number - right.number)
  return found
}

/**
 * 去掉 frontmatter，保留正文原样（只裁掉紧邻的空行）。
 * @param {string} text - 文件全文。
 * @returns {string} 正文。
 */
export function stripFrontmatter(text) {
  if (!text.startsWith('---')) return stripNewlines(text)
  const first = text.indexOf('---')
  const second = text.indexOf('---', first + 3)
  if (second < 0) return stripNewlines(text)
  return stripNewlines(text.slice(second + 3))
}

/**
 * 该单元是否有任何痕迹（单元卡或章节卡）。
 * @param {string} storyBible - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {number} unitNumber - 单元号。
 * @returns {boolean} 是否存在。
 */
export function unitExists(storyBible, volume, unitNumber) {
  const card = join(storyBible, 'volumes', volume, '单元', `${pad2(unitNumber)}.md`)
  if (isFile(card)) return true
  const directory = chapterDir(storyBible, volume)
  if (!isDir(directory)) return false
  const prefix = `${pad2(unitNumber)}-`
  return readdirSync(directory).some((name) => name.startsWith(prefix) && name.endsWith('.md'))
}

/**
 * 卷内出现过的单元号（以单元卡与章节卡的文件名为准，确定性排序）。
 * @param {string} storyBible - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {number[]} 升序单元号。
 */
export function knownUnits(storyBible, volume) {
  const numbers = new Set()
  const unitDirPath = join(storyBible, 'volumes', volume, '单元')
  if (isDir(unitDirPath)) {
    for (const name of readdirSync(unitDirPath)) {
      if (!name.endsWith('.md')) continue
      const stem = stemOf(name)
      if (/^\d+$/.test(stem)) numbers.add(Number.parseInt(stem, 10))
    }
  }
  const directory = chapterDir(storyBible, volume)
  if (isDir(directory)) {
    for (const name of readdirSync(directory)) {
      if (!name.endsWith('.md')) continue
      const match = CHAPTER_FILE_RE.exec(name)
      if (match !== null) numbers.add(Number(match[1]))
    }
  }
  return [...numbers].sort((left, right) => left - right)
}

/**
 * story-bible 里已存在的卷 ID（确定性排序）。
 * @param {string} storyBible - story-bible 目录。
 * @returns {string[]} `(小写名, 名)` 排序的卷 ID 列表；`volumes/` 不存在时为空数组。
 */
export function availableVolumes(storyBible) {
  const root = join(String(storyBible), 'volumes')
  if (!isDir(root)) return []
  return readdirSync(root)
    .filter((name) => isDir(join(root, name)))
    .sort((left, right) => {
      const a = left.toLowerCase()
      const b = right.toLowerCase()
      if (a !== b) return a < b ? -1 : 1
      return left < right ? -1 : left > right ? 1 : 0
    })
}

/**
 * 构建一个单元（或整卷所有单元）的合订视图数据。只读，不写文件。
 *
 * `unit_number = null` 表示导出该卷内出现过的全部单元。
 *
 * 卷不存在时**不报错**，返回 `units: []` 与 `volume_missing: true`：
 * 空项目里跑一次不该算失败，但要把"这一卷不存在"和"这一卷里没有单元"说清楚，
 * 并列出实际存在的卷，避免把 `--volume` 写错当成静默成功。
 *
 * @param {string} storyBible - story-bible 目录。
 * @param {{volume?: string, unit_number?: number|null}} [options] - 卷 ID（默认
 *   `volume-01`）与单元号（默认 `null` = 整卷）。
 * @returns {Record<string, any>} 视图数据；形状见源实现 `build_view` 的四个返回分支。
 */
export function buildView(storyBible, options = {}) {
  const volume = options.volume ?? 'volume-01'
  const unitNumber = options.unit_number ?? null
  const base = String(storyBible)
  if (!isDir(join(base, 'volumes', volume))) {
    return {
      version: 1,
      mode: 'unit-chapter-view',
      volume,
      story_bible_dir: basename(base),
      volume_missing: true,
      available_volumes: availableVolumes(base),
      units: [],
      digest: digestJson([]),
    }
  }
  const units = unitNumber !== null ? [unitNumber] : knownUnits(base, volume)
  if (unitNumber !== null && !unitExists(base, volume, unitNumber)) {
    // 显式指定了一个不存在的单元：不要顺手写一个空壳文件出去。
    return {
      version: 1,
      mode: 'unit-chapter-view',
      volume,
      story_bible_dir: basename(base),
      volume_missing: false,
      unit_missing: true,
      known_units: knownUnits(base, volume),
      units: [],
      digest: digestJson([]),
    }
  }
  if (units.length === 0) {
    return {
      version: 1,
      mode: 'unit-chapter-view',
      volume,
      story_bible_dir: basename(base),
      volume_missing: false,
      available_volumes: availableVolumes(base),
      units: [],
      digest: digestJson([]),
    }
  }

  const views = []
  for (const number of units) {
    const chapters = collectChapters(base, volume, number)
    const numbers = chapters.map((item) => item.number)
    const highest = numbers.length > 0 ? Math.max(...numbers) : 0
    const missing = []
    for (let value = 1; value <= highest; value += 1) {
      if (!numbers.includes(value)) missing.push(value)
    }
    views.push({
      unit: number,
      chapters,
      chapter_count: chapters.length,
      span: numbers.length > 0 ? [numbers[0], numbers[numbers.length - 1]] : [],
      missing,
      confirmed: chapters.filter((item) => item.status === 'confirmed').length,
      draft: chapters.filter((item) => item.status === 'draft').length,
      digest: digestJson(
        chapters.map((item) => ({ path: item.relative, sha256: item.sha256 })),
      ),
    })
  }
  return {
    version: 1,
    mode: 'unit-chapter-view',
    volume,
    story_bible_dir: basename(base),
    units: views,
    digest: digestJson(views.map((view) => ({ unit: view.unit, digest: view.digest }))),
  }
}

/**
 * 把"章节"与"缺号占位"合成一条有序序列：`[["chapter", 1], ["gap", 2], ...]`。
 * @param {Record<string, any>} view - 单元视图（或 `{...卷视图, ...单元视图}`）。
 * @returns {Array<[string, number]>} 有序条目。
 */
export function entries(view) {
  const present = new Set(view.chapters.map((item) => item.number))
  const highest = present.size > 0 ? Math.max(...present) : 0
  const result = []
  for (let number = 1; number <= highest; number += 1) {
    result.push([present.has(number) ? 'chapter' : 'gap', number])
  }
  return result
}

/**
 * 把一个单元渲染成 markdown。同一份数据两次渲染逐字节一致（无时间戳）。
 *
 * 文本与源实现的 `"\n".join(lines)` 逐字节相同：行表的末尾元素是空串，因此结果
 * **以单个 `\n` 结尾**（落盘内容也是）。
 *
 * @param {Record<string, any>} view - `{...卷视图, ...单元视图}`；需要 `volume`、`unit`、
 *   `chapters`、`span`、`missing`、`chapter_count`、`confirmed`、`draft`、
 *   `story_bible_dir`、`digest`。
 * @returns {string} markdown 文本。
 */
export function renderView(view) {
  const volume = view.volume
  const unit = view.unit
  const byNumber = new Map(view.chapters.map((item) => [item.number, item]))
  const lines = []
  lines.push(VIEW_MARKER)
  lines.push(`<!-- 权威来源：${view.story_bible_dir}/volumes/${volume}/章节/ · `
    + `本节点的输入摘要：sha256:${view.digest} -->`)
  lines.push('')
  lines.push(`# 单元 ${pad2(unit)} 章节合订视图 · ${volume}`)
  lines.push('')
  const span = view.span.length > 0
    ? `${pad2(view.span[0])}–${pad2(view.span[1])}`
    : '（无）'
  const coverage = view.missing.length === 0
    ? '无缺号'
    : `缺号：${view.missing.map((value) => pad2(value)).join('、')}`
  lines.push(`- 章节数：${view.chapter_count}`
    + `（confirmed ${view.confirmed} ／ draft ${view.draft}）`)
  lines.push(`- 覆盖：${span}，${coverage}`)
  lines.push('- 本文件是只读派生物，不是 Story Bible 对象：不参与校验、审计与上下文读集。')
  lines.push('')
  if (view.chapters.length === 0) {
    lines.push('> 本单元尚无章节卡。')
    lines.push('')
    return lines.join('\n')
  }
  for (const [kind, number] of entries(view)) {
    lines.push('---')
    lines.push('')
    if (kind === 'gap') {
      lines.push(`## ${pad2(unit)}-${pad2(number)} · （缺号）`)
      lines.push('')
      lines.push('> 该章尚未生成章节卡；此处为占位，便于看出本单元节奏的断点。')
      lines.push('')
      continue
    }
    const item = byNumber.get(number)
    lines.push(`## ${pad2(unit)}-${pad2(number)} · ${item.status} · ${item.id || '（无 ID）'}`)
    lines.push('')
    lines.push(`> 源文件：\`${view.story_bible_dir}/${item.relative}\``)
    lines.push('')
    lines.push(item.body)
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * 视图目标路径：`<out_dir>/<卷>/<单元号>.md`（默认 `<项目根>/unit/`）。
 * @param {string} projectRoot - 项目根目录。
 * @param {string} volume - 卷 ID。
 * @param {number} unitNumber - 单元号。
 * @param {{out_dir?: string|null}} [options] - 输出根目录；`null`/省略时用
 *   `<项目根>/unit/`。
 * @returns {string} 目标文件路径（Windows 分隔符）。
 */
export function viewTarget(projectRoot, volume, unitNumber, options = {}) {
  const outDir = options.out_dir
  const base = outDir === undefined || outDir === null
    ? join(String(projectRoot), VIEW_DIRNAME)
    : String(outDir)
  return join(base, volume, `${pad2(unitNumber)}.md`)
}

/**
 * 目标文件是否为本工具此前生成的视图（带标记）。
 *
 * 读取用 `utf-8-sig` + `errors="replace"`（宽松解码），只看前 400 个字符。
 * @param {string} path - 目标文件路径。
 * @returns {boolean} 是本工具的产物时为 true；文件不存在或读不了时为 false。
 */
export function isViewFile(path) {
  if (!isFile(path)) return false
  let head
  try {
    const decoded = LENIENT_UTF8.decode(readFileSync(path))
    head = [...decoded].slice(0, 400).join('')
  } catch {
    return false
  }
  return head.includes(VIEW_MARKER)
}

/**
 * 目标路径是否落在 story-bible 内（`Path.resolve().relative_to()` 的等价判断）。
 * @param {string} target - 目标路径。
 * @param {string} storyBible - story-bible 目录。
 * @returns {boolean} 是否在 story-bible 内；相等（`relative_to` 得到 `.`）也算在内。
 */
export function insideStoryBible(target, storyBible) {
  const rel = relativePath(resolve(storyBible), resolve(target))
  // 跨盘符时 `relative` 返回绝对路径，Python 的 `relative_to` 会抛 ValueError → False。
  if (isAbsolute(rel)) return false
  return rel.split(sep)[0] !== '..'
}

/**
 * 原子写入视图文件；失败时抛 {@link UnitViewError}（不抛裸 traceback）。
 * @param {string} path - 目标文件路径。
 * @param {string} text - 完整文件内容。
 * @returns {void}
 * @throws {UnitViewError} `视图无法写入 <路径>：<原因>`。
 */
function atomicWrite(path, text) {
  try {
    atomicWriteText(path, text)
  } catch (error) {
    throw new UnitViewError(`视图无法写入 ${path}：${errorMessage(error.cause ?? error)}`, error)
  }
}

/**
 * 把视图落盘。默认写到 `<项目根>/unit/<卷>/<单元号>.md`。
 *
 * - 目标在 `story-bible/` 内 → 拒绝（会被读集与校验器收进去，违背本视图的前提）；
 * - 目标已存在且不是本工具生成的视图 → 拒绝覆盖（保护手工文件），除非 `force = true`；
 * - 写成文件的内容与 {@link renderView} 的输出逐字节一致。
 *
 * @param {string} storyBible - story-bible 目录。
 * @param {Record<string, any>} view - {@link buildView} 的返回值。
 * @param {{project_root?: string|null, out_dir?: string|null, force?: boolean,
 *   dry_run?: boolean}} [options] - 项目根（默认 story-bible 的上一级）、输出根目录、
 *   强制覆盖、只报告不落盘。
 * @returns {Record<string, any>} `{mode, out_dir, dry_run, written, skipped, refused, digest}`；
 *   三个路径列表都是**绝对 POSIX 路径**（源实现用 `Path.as_posix()`）。
 * @throws {UnitViewError} 目标落在 story-bible 内，或写盘失败时。
 */
export function writeView(storyBible, view, options = {}) {
  const base = String(storyBible)
  const projectRoot = options.project_root
  const outDir = options.out_dir
  const force = options.force === true
  const dryRun = options.dry_run === true
  const root = projectRoot === undefined || projectRoot === null ? dirname(base) : String(projectRoot)
  const written = []
  const skipped = []
  const refused = []
  for (const unitView of view.units) {
    const target = viewTarget(root, view.volume, unitView.unit, { out_dir: outDir })
    if (insideStoryBible(target, base)) {
      throw new UnitViewError(
        `视图不能写到 story-bible 内：${target}。`
        + '放进去会被每个阶段的读集收进去，也会被结构校验当成对象解析；'
        + '请改用默认的 <项目根>/unit/ 或 --out-dir 指向项目内其他位置',
      )
    }
    const content = renderView({ ...view, ...unitView })
    const relative = asPosix(target)
    if (dryRun) {
      written.push(relative)
      continue
    }
    if (isFile(target) && !isViewFile(target) && !force) {
      refused.push(relative)
      continue
    }
    if (isFile(target) && readUtf8Sig(target) === content) {
      skipped.push(relative)
      continue
    }
    atomicWrite(target, content)
    written.push(relative)
  }
  return {
    mode: 'unit-chapter-view-write',
    out_dir: asPosix(outDir === undefined || outDir === null ? join(root, VIEW_DIRNAME) : String(outDir)),
    dry_run: dryRun,
    written,
    skipped,
    refused,
    digest: view.digest,
  }
}

/**
 * 逐个产出视图里的单元（源实现的 `iter_units`）。
 * @param {Record<string, any>} view - {@link buildView} 的返回值。
 * @returns {Iterable<Record<string, any>>} 单元视图列表。
 */
export function iterUnits(view) {
  return view.units
}

/** 供调用方核对的导出清单（与 Python `__all__` 同集）。 */
export const __ALL__ = Object.freeze([
  'VIEW_DIRNAME', 'VIEW_MARKER', 'UnitViewError', 'buildView', 'renderView',
  'viewTarget', 'writeView', 'isViewFile',
])
