/**
 * Story Bible 对象的分层导出（M9.1）。
 *
 * 源实现：`novel-setting-skill/scripts/export_object_cards.py`。
 *
 * 设计原则（借鉴角色卡「内容与载体解耦」的思路）：
 *
 * - `story-bible/` 下的 Markdown 是**唯一事实源**；
 * - 本模块只做**单向派生**，产出机读全集与人类可读卡两种载体；
 * - 导出目录 `_exports/` 属派生产物，不参与 `validate_story_bible` 校验，
 *   也不进入来源清单——它随时可删可重建；
 * - 同一份事实源导出的结果必须逐字节稳定，便于纳入版本比对。
 *
 * 载体分工：
 *
 * - `objects.json`：机器消费，含全部 frontmatter 与正文；供创作侧与外部工具读取；
 * - `cards/<ID>.md`：人类消费，把 frontmatter 渲染成可读卡面，正文原样保留。
 *
 * 旧的 PNG 二进制容器（SillyTavern 的 `chara`/`ccv3` 元数据块）刻意不复制：
 * 它解决的是「图片即卡片」的分发问题，对本项目没有价值，只保留其解耦思想。
 *
 * 输出字节口径（`PORTING.md` §3.2）：
 *
 * - `objects.json` 走 `jsonText`（`sort_keys=True`、缩进 2、行尾单个 `\n`）；
 * - 卡面文本与 `_write_atomic` 一致（UTF-8、LF、同目录临时文件 + fsync + 替换）；
 * - CLI 的 `--json` 输出**不排序键**（源实现是 `json.dumps(..., indent=2)`），
 *   因此走 `jsonDumps(v, { indent: '  ', trailingNewline: true })`，与
 *   `print(json.dumps(...))` 逐字节一致。
 *
 * @module commands/export-object-cards
 */

import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

import { jsonDumps, jsonText } from '../lib/json.js'
import { atomicWriteText } from '../lib/fsx.js'
import { DERIVED_ROOT_PARTS, isReparsePoint, relativePosix, resolveStoryBible } from '../lib/paths.js'
import { ID_RE, PLACEHOLDER_RE, parseFrontmatter } from '../story-bible/contracts.js'
import { readSourceText } from '../story-bible/textcache.js'
import { commandResult, flag, parseArgvOrError, positional, resolveArgvPath } from './cli-run.js'

/** 导出目录名（相对 story-bible 根）。 */
export const EXPORT_DIRNAME = '_exports'

/** 机读全集的固定文件名。 */
export const OBJECTS_FILENAME = 'objects.json'

/** 人类可读卡面的子目录名。 */
export const CARDS_DIRNAME = 'cards'

// 导出目录必须同时是 paths.DERIVED_ROOT_PARTS 里的那一份：校验器/审计器/叙事层/上下文包
// 都按那个常量跳过派生产物。两处各改各的，就是"导出一次之后结构校验永久失败"的根因。
// 这里在 import 期钉住它——写死一个不在共享排除集里的目录名会立刻炸，而不是等到
// 某天有人跑完导出、发现整个库校验不过。
if (!DERIVED_ROOT_PARTS.has(EXPORT_DIRNAME)) {
  throw new Error(
    `导出目录 ${EXPORT_DIRNAME} 未登记在 paths.DERIVED_ROOT_PARTS 中；`
    + '派生产物会被校验器当成事实源扫描',
  )
}

// 与 validation._detail_files / narrative / p_phases 等保持同一套排除规则，避免导出「非对象」文件。
const SKIPPED_ROOT_PARTS = new Set(['_sources', EXPORT_DIRNAME])
const SKIPPED_META_FILES = new Set(['契约.md', '决策记录.md', 'ID登记表.md', '变更计划协议.md', '篇幅规划.md'])
const INDEX_NAMES = new Set(['索引.md', 'INDEX.md', '卷纲索引.md'])

// 卡面渲染的固定字段顺序：先身份，后来源审计，最后条件。顺序固定才能保证逐字节稳定。
const FRONTMATTER_ORDER = [
  'id', 'type', 'status', 'source', 'last_reviewed',
  'version', 'changelog', 'depends_on',
  'activation', 'replaced_by', 'deprecation_reason',
]

/** 导出失败（越界路径或不可读事实源）。 */
export class ExportError extends Error {
  /**
   * @param {string} message - 中文原因（不含稳定码前缀，与源实现的 `str(exc)` 一致）。
   */
  constructor(message) {
    super(message)
    this.name = 'ExportError'
  }
}

/**
 * Python `str.split(sep, maxsplit)` 的等价切分。
 *
 * JS 的 `String.prototype.split(sep, limit)` 的第二个参数是**结果长度上限**，
 * 语义与 Python 的 `maxsplit` 完全不同；直接用会把 `---` 之后的正文整段丢掉。
 *
 * @param {string} text - 原文。
 * @param {string} separator - 分隔符。
 * @param {number} maxsplit - 最多切分次数。
 * @returns {string[]} 切片（最多 `maxsplit + 1` 段）。
 */
function splitMaxsplit(text, separator, maxsplit) {
  const parts = []
  let rest = text
  for (let index = 0; index < maxsplit; index += 1) {
    const at = rest.indexOf(separator)
    if (at < 0) break
    parts.push(rest.slice(0, at))
    rest = rest.slice(at + separator.length)
  }
  parts.push(rest)
  return parts
}

/**
 * Python `str()` 的等价文本。
 *
 * 只有 `else str(value)` 这一条分支会走到这里；源实现里可能出现的非常量值只有
 * `None`（解析器剥掉不支持写法后留下的空槽）与内联映射（如 `depends_on: [{a: 1}]`），
 * 后者的 `str(dict)` 与 `repr(dict)` 同形，因此按键值对逐项渲染。
 *
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value)
    return `{${entries.map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  return String(value)
}

/**
 * Python `repr()` 的等价文本（映射键与映射内取值）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (typeof value !== 'string') return pyStr(value)
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (character === quote) out += `\\${character}`
    else out += character
  }
  return `${out}${quote}`
}

/**
 * 码点序比较（Python `sorted()` 的口径）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负 / 零 / 正。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const delta = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (delta !== 0) return delta
  }
  return a.length - b.length
}

/**
 * 是否是可导出的事实源。
 *
 * 与 `validation.js` 的 `detailFiles` 保持同一套排除规则，只是这里不排除 `_meta/` 下的
 * 模板目录以外的文件——源实现只跳过 `_meta/templates/**` 与 `_meta/` 顶层的几个固定
 * 元文件，其余按 frontmatter 的 `id` 是否合法来判定。
 *
 * @param {string} path - 绝对路径。
 * @param {string} root - story-bible 根（已 resolve）。
 * @returns {boolean} true 表示进入导出。
 */
function isExportable(path, root) {
  const relative = relativePosix(path, root)
  const parts = relative.split('/')
  if (parts.length > 0 && SKIPPED_ROOT_PARTS.has(parts[0])) return false
  if (INDEX_NAMES.has(basename(path))) return false
  if (parts.includes('_meta')) {
    if (parts.includes('templates')) return false
    if (basename(dirname(path)) === '_meta' && SKIPPED_META_FILES.has(basename(path))) return false
  }
  return true
}

/**
 * 递归列出 `root` 下的 `*.md` 文件（绝对路径），按 Python
 * `sorted(root.rglob("*.md"), key=lambda item: (str(item).casefold(), str(item)))` 排序。
 *
 * @param {string} root - story-bible 根（已 resolve）。
 * @returns {string[]} 绝对路径列表。
 */
function rglobMarkdown(root) {
  /** @type {string[]} */
  const found = []
  /**
   * @param {string} current - 当前绝对目录。
   * @returns {void}
   */
  const walk = (current) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const absolute = join(current, entry.name)
      let isDirectory = entry.isDirectory()
      let isFile = entry.isFile()
      if (entry.isSymbolicLink()) {
        // `rglob` 在 Windows 上把 Junction 当目录、把文件符号链接当文件。
        try {
          const status = statSync(absolute)
          isDirectory = status.isDirectory()
          isFile = status.isFile()
        } catch {
          continue
        }
      }
      if (isDirectory) {
        walk(absolute)
        continue
      }
      if (!isFile || !entry.name.endsWith('.md')) continue
      found.push(absolute)
    }
  }
  walk(root)
  return found
    .map((absolute, index) => ({ absolute, index, key: absolute.toLowerCase() }))
    .sort((left, right) => {
      const delta = compareCodePoints(left.key, right.key)
      if (delta !== 0) return delta
      const byPath = compareCodePoints(left.absolute, right.absolute)
      if (byPath !== 0) return byPath
      return left.index - right.index
    })
    .map((item) => item.absolute)
}

/**
 * 扫描 Story Bible，产出稳定排序的对象列表。
 *
 * 只接受具有合法 `id` 的文件；占位符 ID 与非法 ID 一律跳过，
 * 避免把模板残留导出成正式对象。
 *
 * @param {string} root - story-bible 根目录（相对路径按进程 cwd 解析）。
 * @returns {Array<Record<string, unknown>>} 对象列表。
 * @throws {ExportError} 目录不存在、根是符号链接/Junction、或事实源读不出来时。
 */
export function collectObjects(root) {
  const base = resolve(String(root))
  let status
  try {
    status = statSync(base)
  } catch {
    throw new ExportError(`story-bible 目录不存在：${base}`)
  }
  if (!status.isDirectory()) throw new ExportError(`story-bible 目录不存在：${base}`)
  if (isReparsePoint(base)) {
    throw new ExportError('story-bible 路径不能包含符号链接或 Junction')
  }

  /** @type {Array<Record<string, unknown>>} */
  const objects = []
  for (const path of rglobMarkdown(base)) {
    let pathStatus
    try {
      pathStatus = statSync(path)
    } catch {
      continue
    }
    if (!pathStatus.isFile() || !isExportable(path, base)) continue
    let text
    try {
      text = readSourceText(path)
    } catch (error) {
      throw new ExportError(`无法读取事实源：${relativePosix(path, base)}`)
    }
    const [metadata, issues] = parseFrontmatter(text)
    if (issues.length > 0 && Object.keys(metadata).length === 0) continue
    // `metadata.get(k, fallback) or ""` / `str(metadata.get(k, fallback))`：键存在时按
    // Python `str()` 渲染（`None` → `None`），键缺失时用回退值。
    const strField = (key, fallback) => (key in metadata ? pyStr(metadata[key]) : fallback)
    const itemId = (() => {
      const raw = 'id' in metadata ? pyStr(metadata.id) : ''
      return raw === '' || raw === 'None' ? '' : raw
    })()
    if (itemId === '' || !ID_RE.test(itemId) || PLACEHOLDER_RE.test(itemId)) continue
    let body = text
    if (text.startsWith('---')) {
      const parts = splitMaxsplit(text, '---', 2)
      if (parts.length === 3) body = parts[2].trim()
    }
    /** @type {Record<string, unknown>} */
    const frontmatter = {}
    for (const key of FRONTMATTER_ORDER) {
      if (key in metadata) frontmatter[key] = metadata[key]
    }
    objects.push({
      id: itemId,
      type: strField('type', 'object'),
      status: strField('status', ''),
      source: strField('source', ''),
      last_reviewed: strField('last_reviewed', ''),
      depends_on: 'depends_on' in metadata ? metadata.depends_on : [],
      activation: 'activation' in metadata ? metadata.activation : null,
      frontmatter,
      body,
      fact_source: `story-bible/${relativePosix(path, base)}`,
    })
  }
  return objects
}

/**
 * 把标量渲染成卡面里的单元格文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function renderScalar(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map((item) => renderScalar(item)).join(', ')}]`
  return pyStr(value)
}

/**
 * 把对象渲染成人类可读卡面；正文原样保留，不做改写。
 *
 * @param {Record<string, unknown>} obj - `collectObjects` 产出的对象。
 * @returns {string} 卡面文本（无结尾换行以外的加工）。
 */
function renderCard(obj) {
  /** @type {string[]} */
  const lines = []
  let title = ''
  for (const line of String(obj.body).split('\n')) {
    if (line.startsWith('# ')) {
      title = line.slice(2).trim()
      break
    }
  }
  lines.push(`# ${title || obj.id}`)
  lines.push('')
  lines.push(`> 导出卡面 · 事实源 \`${obj.fact_source}\``)
  lines.push('')
  lines.push('| 字段 | 值 |')
  lines.push('|---|---|')
  for (const [key, value] of Object.entries(obj.frontmatter)) {
    if (key === 'activation' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const subKey of Object.keys(value).sort(compareCodePoints)) {
        lines.push(`| \`activation.${subKey}\` | ${renderScalar(value[subKey])} |`)
      }
      continue
    }
    lines.push(`| \`${key}\` | ${renderScalar(value)} |`)
  }
  lines.push('')
  lines.push('---')
  lines.push('')
  lines.push(String(obj.body))
  if (!String(obj.body).endsWith('\n')) lines.push('')
  return lines.join('\n')
}

/**
 * 导出全部对象；返回确定性报告（不含时间戳，保证可复现）。
 *
 * 副作用：`dryRun` 为 false 时写 `<root>/_exports/objects.json` 与
 * `<root>/_exports/cards/<ID>.md`，并删除不再对应的旧卡面。`dryRun` 为 true 时只读。
 *
 * @param {string} root - story-bible 根目录。
 * @param {{dryRun?: boolean, dry_run?: boolean}} [options] - `dryRun: true` 只预览不写文件。
 * @returns {{status: string, dry_run: boolean, export_dir: string, object_count: number,
 *   written: string[], by_type: Record<string, number>}} 导出报告。
 * @throws {ExportError} 事实源不可读，或对象内容无法序列化为 JSON 时。
 */
export function exportObjects(root, options = {}) {
  const dryRun = Boolean(options.dryRun ?? options.dry_run ?? false)
  const base = resolve(String(root))
  const objects = collectObjects(base)
  const exportRoot = join(base, EXPORT_DIRNAME)

  let objectsText
  try {
    objectsText = jsonText({ version: 1, objects })
  } catch (error) {
    // 事实源里出现了不可 JSON 序列化的值（历史实例：解析器把内部 `_Unsupported`
    // 哨兵留在 changelog 列表元素里，这里直接抛裸 `TypeError: Object of type
    // _Unsupported is not JSON serializable`，退出码 1，看不出是"哪个对象的哪个字段"）。
    // 解析层已收口（`contracts._scrub_unsupported`），这里留一道兜底：
    // 万一将来又冒出新类型，也要给可行动的错误 + 退出码 2，而不是裸 traceback。
    throw new ExportError(
      `对象内容无法序列化为 JSON：${error instanceof Error ? error.message : String(error)}。`
      + '请先运行 validate_story_bible.py 定位该对象 frontmatter 中不受支持的写法',
    )
  }
  /** @type {Record<string, string>} */
  const cardTexts = {}
  for (const obj of objects) cardTexts[`${CARDS_DIRNAME}/${obj.id}.md`] = renderCard(obj)

  if (!dryRun) {
    atomicWriteText(join(exportRoot, OBJECTS_FILENAME), objectsText)
    const expected = new Set(Object.keys(cardTexts))
    const cardsDir = join(exportRoot, CARDS_DIRNAME)
    let cardsDirIsDirectory = false
    try {
      cardsDirIsDirectory = statSync(cardsDir).isDirectory()
    } catch {
      cardsDirIsDirectory = false
    }
    if (cardsDirIsDirectory) {
      for (const stale of readdirSync(cardsDir).filter((name) => name.endsWith('.md')).sort(compareCodePoints)) {
        if (!expected.has(`${CARDS_DIRNAME}/${stale}`)) unlinkSync(join(cardsDir, stale))
      }
    }
    for (const [name, text] of Object.entries(cardTexts)) {
      atomicWriteText(join(exportRoot, ...name.split('/')), text)
    }
  }

  /** @type {Record<string, number>} */
  const byType = {}
  for (const itemType of [...new Set(objects.map((obj) => String(obj.type)))].sort(compareCodePoints)) {
    byType[itemType] = objects.filter((obj) => String(obj.type) === itemType).length
  }
  return {
    status: 'ok',
    dry_run: dryRun,
    export_dir: EXPORT_DIRNAME,
    object_count: objects.length,
    written: [OBJECTS_FILENAME, ...Object.keys(cardTexts).sort(compareCodePoints)],
    by_type: byType,
  }
}

/** 命令名与 usage：两者都是 argparse 为源脚本 `export_object_cards.py` 生成的原文。 */
const PROG = 'export_object_cards.py'
const USAGE = 'usage: export_object_cards.py [-h] [--dry-run] [--json] root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  flag('--dry-run', { help: '只预览不写文件' }),
  flag('--json', { name: 'as_json', help: '输出机器可读报告' }),
]

/**
 * 把 Story Bible 导出为机读全集与人类可读卡。
 *
 * 退出码：0 = 导出成功；2 = `EXPORT_INVALID`（目录不存在、根含符号链接、事实源不可读，
 * 或对象内容无法序列化）或参数错误。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（`cwd`）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果；
 *   `data` 是 `{report}`（失败时为 `{error}`）。
 */
export function runExportObjectCards(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveStoryBible(resolveArgvPath(parsed.values.root, io))
  const dryRun = parsed.values['dry-run'] === true
  const asJson = parsed.values.as_json === true

  let report
  try {
    report = exportObjects(root, { dryRun })
  } catch (error) {
    if (!(error instanceof ExportError)) throw error
    return commandResult({
      exitCode: 2,
      stderr: `EXPORT_INVALID: ${error.message}\n`,
      data: { error: error.message },
    })
  }
  if (asJson) {
    return commandResult({
      exitCode: 0,
      stdout: jsonDumps(report, { indent: '  ', trailingNewline: true }),
      data: { report },
    })
  }
  const prefix = report.dry_run ? '将导出' : '已导出'
  return commandResult({
    exitCode: 0,
    stdout: `${prefix} ${report.object_count} 个对象到 ${report.export_dir}/\n`,
    data: { report },
  })
}