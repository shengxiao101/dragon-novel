/**
 * 长篇小说项目的只读结构校验（源实现 `skills/novel-maker/scripts/validate_novel_project.py`）。
 *
 * 本模块是纯只读的：不写任何文件，也不改任何状态。命令入口
 * {@link runValidateNovelProject} 只负责参数校验与输出组装（`PORTING.md` §5.9–§5.11），
 * 领域逻辑全在 {@link checkProject} 里。
 *
 * 退出码：`0` = 无错误；`1` = 有错误；`2` = 参数不合法。
 *
 * `_configure_utf8_stdio()` 在 Node 侧是空操作：Node 的 stdout/stderr 本身就是 UTF-8
 * （见 `runtime/cli-io.js` 的说明），因此这里只是保留同名调用点。
 *
 * @module commands/validate-novel-project
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { jsonDumps, relativePosix } from '../lib/dsh.js'
import { configureUtf8Stdio } from '../runtime/cli-io.js'

/**
 * 命令名。源实现用 `sys.argv[0]` 的基名，因此错误文案里的前缀与
 * `python validate_novel_project.py` 的实测输出逐字一致。
 * @type {string}
 */
export const PROG = 'validate_novel_project.py'

/**
 * 顶层解析器的 usage 段（argparse 的 HelpFormatter 换行结果，Python 3.14 实测逐字捕获）。
 * @type {string}
 */
export const USAGE = [
  'usage: validate_novel_project.py [-h] [--completed-through COMPLETED_THROUGH]',
  '                                 [--json]',
  '                                 [project_root]',
].join('\n')
const HELP_TEXT = `${USAGE}\n\n校验小说项目的正文、记忆及完成章节边界，只读检查。\n\n参数：\n  project_root         项目根目录，默认当前目录\n  --completed-through  已完成章节的整数边界\n  --json               输出 JSON 报告\n  -h, --help           显示帮助并退出\n`

/** 章文件名模式：`<正整数>_<任意>.md`，大小写不敏感。 */
export const CHAPTER_RE = /^([1-9]\d*)_.+\.md$/i

/** Details 区块文件名模式：`<起>-<止>_details.md`，大小写不敏感。 */
export const DETAIL_RE = /^([1-9]\d*)-([1-9]\d*)_details\.md$/i

/**
 * 章节编号标题模式。四个分支的**顺序**与源实现一致，因为 `match.groupdict()` 的取值
 * 依赖"哪个分支先命中"：中文数字（`第一章`）在前，阿拉伯数字在后。
 *
 * **词边界差异（必须显式补偿）**：源实现写的是 `\b`，而 Python 的 `re` 默认按 Unicode
 * 判定 `\w`——`章` / `回` / `节` 都是"词字符"，所以 `第1章 测试` 里的 `\b` 成立。
 * JavaScript 的 `\b` 只认 ASCII 词字符，CJK 两侧永远没有词边界，照抄 `\b` 会让
 * **所有中文编号标题都匹配失败**（实测：`# 第1章 测试` → `null`）。
 * 因此把 `\b` 换成等价的否定前瞻 `(?![\p{L}\p{N}_])`：断言"后一个字符不是词字符"，
 * 在 Python 与 JS 里的语义相同，`第一章测试`（后接 CJK）依旧被正确排除。
 */
export const CHAPTER_HEADING_RE = new RegExp(
  '^#{1,6}\\s*(?:(?:第\\s*)?([1-9]\\d*)\\s*(?:章|回|节)(?![\\p{L}\\p{N}_])'
  + '|Chapter\\s+([1-9]\\d*)(?![\\p{L}\\p{N}_])'
  + '|第\\s*([零〇一二两三四五六七八九十百千]+)\\s*(?:章|回|节)(?![\\p{L}\\p{N}_])'
  + '|([1-9]\\d*)[.、:)：:])',
  'iu',
)

/** 中文数字字符表（与源实现逐字一致）。 */
export const CN_DIGITS = Object.freeze({
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
})

/** 中文数量单位表（与源实现逐字一致）。 */
export const CN_UNITS = Object.freeze({ 十: 10, 百: 100, 千: 1000 })

/** 正文默认交付阈值（字符数）。 */
export const DEFAULT_MIN_CHARS = 2500

/** 标准记忆分区目录（源实现的 `REQUIRED_MEMORY_DIRS`）。 */
export const REQUIRED_MEMORY_DIRS = Object.freeze([
  'details', 'roles', 'state', 'timeline', 'threads',
  'arcs', 'relations', 'knowledge', 'world', 'assets',
])

/** 标准记忆文件（源实现的 `REQUIRED_MEMORY_FILES`）。 */
export const REQUIRED_MEMORY_FILES = Object.freeze([
  'manifest.md',
  'state/current.md',
  'state/progression.md',
  'timeline/events.md',
  'threads/open.md',
  'arcs/progress.md',
  'relations/relationships.md',
  'knowledge/character-knowledge.md',
  'world/rules.md',
  'world/factions.md',
  'world/locations.md',
  'assets/items-and-abilities.md',
])

/** 遗留的顶层记忆目录：出现即视为需要迁移（只警告）。 */
const LEGACY_TOP_LEVEL_DIRS = Object.freeze([
  'details', 'roles', 'state', 'timeline', 'threads',
  'arcs', 'relations', 'knowledge', 'world', 'assets',
])

/**
 * 项目校验报告（对应源实现的 `@dataclass Report`）。
 *
 * `status` 是派生属性（源实现的 `@property`）：有错误即 `'fail'`，否则 `'pass'`。
 */
export class Report {
  /**
   * @param {string} project - 已解析的项目根目录绝对路径。
   * @param {string[]} [errors] - 阻塞性错误，按发现顺序。
   * @param {string[]} [warnings] - 可恢复警告，按发现顺序。
   * @param {string[]} [info] - 提示信息，按发现顺序。
   */
  constructor(project, errors = [], warnings = [], info = []) {
    this.project = project
    this.errors = errors
    this.warnings = warnings
    this.info = info
  }

  /**
   * @returns {'fail'|'pass'} 有错误即 `'fail'`。
   */
  get status() {
    return this.errors.length > 0 ? 'fail' : 'pass'
  }

  /**
   * 转成可落盘/可打印的对象。源实现用 `dataclasses.asdict` 再 `pop`+`**` 重排，
   * 让 `status` 排在第一位；这里直接按同一键序构造。
   *
   * @returns {{status: 'fail'|'pass', project: string, errors: string[],
   *   warnings: string[], info: string[]}} 可 JSON 化的对象。
   */
  toJSON() {
    return {
      status: this.status,
      project: this.project,
      errors: this.errors,
      warnings: this.warnings,
      info: this.info,
    }
  }
}

/**
 * 中文数字转整数（如 `一千零二十三` → 1023）。
 *
 * 非数字文本由调用方保证已匹配；遇到无法识别的字符时**直接止损**返回当前累计值
 * （源实现的 `return total + section`）。
 *
 * @param {string} value - 只含 `CN_DIGITS` / `CN_UNITS` 字符的文本。
 * @returns {number} 解析结果。
 */
export function cnToInt(value) {
  let total = 0
  let section = 0
  for (const char of value) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, char)) {
      section = CN_DIGITS[char]
      continue
    }
    if (Object.prototype.hasOwnProperty.call(CN_UNITS, char)) {
      const unit = CN_UNITS[char]
      total += (section || 1) * unit
      section = 0
      continue
    }
    return total + section
  }
  return total + section
}

/**
 * 校验一个项目（源实现的 `check_project`）。
 *
 * @param {string} root - 项目根目录；相对路径按进程 cwd 解析。
 * @param {{completedThrough?: number|null}} [options] - `completedThrough` 对应源实现的
 *   keyword-only 参数 `completed_through`；不是正整数语义时不报错，而是按源实现
 *   「负数即错误」的判据处理。
 * @returns {Report} 报告；`checkProject` 不抛异常（除 IO 层面的意外失败）。
 */
export function checkProject(root, options = {}) {
  const completedThrough = options.completedThrough === undefined ? null : options.completedThrough
  const projectRoot = resolve(root)
  const errors = []
  const warnings = []
  const info = []
  const mainDir = join(projectRoot, 'main')
  const memoryDir = join(projectRoot, 'memory')

  if (completedThrough !== null && completedThrough < 0) {
    errors.push('completed-through 必须大于等于 0')
  }

  const numbers = checkChapters(mainDir, errors, warnings, info)
  checkMemory(memoryDir, numbers, completedThrough, errors, warnings, info)
  checkStoryBible(projectRoot, errors, info)

  for (const name of LEGACY_TOP_LEVEL_DIRS) {
    if (exists(join(projectRoot, name))) {
      warnings.push(`检测到遗留的顶层记忆目录：${name}/`)
    }
  }

  return new Report(projectRoot, errors, warnings, info)
}

/**
 * `main/` 的章节校验。
 *
 * @param {string} mainDir - `<root>/main`。
 * @param {string[]} errors - 错误收集器（原地追加）。
 * @param {string[]} warnings - 警告收集器（原地追加）。
 * @param {string[]} info - 提示收集器（原地追加）。
 * @returns {number[]} 去重升序后的章号列表。
 */
function checkChapters(mainDir, errors, warnings, info) {
  if (!isDirectory(mainDir)) {
    errors.push('缺少 main/ 目录')
    return []
  }

  const numbers = []
  for (const name of sortedEntryNames(mainDir)) {
    const path = join(mainDir, name)
    if (!isFile(path)) continue
    if (!name.toLowerCase().endsWith('.md')) continue
    const match = CHAPTER_RE.exec(name)
    if (match === null) {
      errors.push(`章文件名不合法：main/${name}`)
      continue
    }
    const number = Number.parseInt(match[1], 10)
    numbers.push(number)
    const content = readText(path)
    if (content.trim() === '') {
      errors.push(`章文件为空：main/${name}`)
      continue
    }
    const headingNumber = firstHeadingNumber(content)
    if (headingNumber === null) {
      errors.push(`缺少章节编号标题：main/${name}`)
    } else if (headingNumber !== number) {
      errors.push(`章节标题与章号 ${number} 不一致：main/${name}`)
    }
    if (effectiveBody(content).length < DEFAULT_MIN_CHARS) {
      warnings.push(`第 ${number} 章正文低于默认交付阈值 ${DEFAULT_MIN_CHARS} 字`)
    }
  }

  const counts = new Map()
  for (const number of numbers) counts.set(number, (counts.get(number) ?? 0) + 1)
  const duplicates = [...counts.keys()].filter((number) => counts.get(number) > 1).sort((a, b) => a - b)
  if (duplicates.length > 0) {
    errors.push(`章号重复：[${duplicates.join(', ')}]`)
  }
  const uniqueNumbers = [...counts.keys()].sort((a, b) => a - b)
  if (uniqueNumbers.length > 0) {
    const present = new Set(uniqueNumbers)
    const missing = []
    for (let number = 1; number <= uniqueNumbers[uniqueNumbers.length - 1]; number += 1) {
      if (!present.has(number)) missing.push(number)
    }
    if (missing.length > 0) {
      errors.push(`章号缺失：[${missing.join(', ')}]`)
    }
  } else {
    info.push('main/ 下没有任何章文件')
  }
  return uniqueNumbers
}

/**
 * 从正文开头解析章节号（源实现的 `_first_heading_number`）。
 *
 * 跳过 YAML frontmatter，容忍书名/题记等非编号标题行；遇到第一个可解析的编号标题即
 * 返回其章号。正文已经出现普通文本仍没有编号标题时视为缺标题（返回 `null`）。
 *
 * @param {string} content - 文件全文。
 * @returns {number|null} 章号，或 `null`。
 */
export function firstHeadingNumber(content) {
  const lines = content.split(/\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/u)
  let start = 0
  if (lines.length > 0 && lines[0].trim() === '---') {
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index].trim() === '---') {
        start = index + 1
        break
      }
    }
  }
  for (let index = start; index < lines.length; index += 1) {
    const stripped = lines[index].trim()
    if (stripped === '') continue
    if (!stripped.startsWith('#')) {
      return null // 正文已开始仍无编号标题
    }
    const match = CHAPTER_HEADING_RE.exec(stripped)
    if (match === null) {
      continue // 书名/卷名等非编号标题行，继续向后找
    }
    const groups = match.slice(1)
    const cnzh = groups[2]
    if (cnzh !== undefined) {
      return cnToInt(cnzh)
    }
    // 源实现用 `next(group for group in (cn, en, plain) if group is not None)`。
    const value = groups[0] ?? groups[1] ?? groups[3]
    return Number.parseInt(value, 10)
  }
  return null
}

/**
 * `memory/` 与 `main/` 的连续性校验。
 *
 * @param {string} memoryDir - `<root>/memory`。
 * @param {number[]} numbers - 已确认的唯一章号（升序）。
 * @param {number|null} completedThrough - 作者声明的已完成边界。
 * @param {string[]} errors - 错误收集器。
 * @param {string[]} warnings - 警告收集器。
 * @param {string[]} info - 提示收集器。
 * @returns {void}
 */
function checkMemory(memoryDir, numbers, completedThrough, errors, warnings, info) {
  if (!isDirectory(memoryDir)) {
    warnings.push('缺少 memory/ 目录；连续性需先从 main/ 正文恢复')
    return
  }

  const manifest = join(memoryDir, 'manifest.md')
  let cutoff = null
  if (isFile(manifest)) {
    const text = readText(manifest)
    cutoff = manifestCutoff(text)
    const actualEnd = numbers.length > 0 ? numbers[numbers.length - 1] : 0
    if (cutoff === null && numbers.length > 0) {
      warnings.push('memory manifest 没有可解析的正文截止点')
      info.push(`依赖 memory 之前，先从 main/ 第 1—${actualEnd} 章恢复当前状态`)
    } else if (cutoff !== null) {
      if (cutoff > actualEnd) {
        errors.push(`memory manifest 的正文截止点是 ${cutoff}，但 main/ 只到第 ${actualEnd} 章`)
      } else if (cutoff < actualEnd) {
        const lag = actualEnd - cutoff
        warnings.push(`memory manifest 落后 main/ ${lag} 章`)
        info.push(`依赖 memory 之前，先从 main/ 第 ${cutoff + 1}—${actualEnd} 章恢复状态`)
      }
    }
  }

  for (const directory of REQUIRED_MEMORY_DIRS) {
    if (!isDirectory(join(memoryDir, directory))) {
      warnings.push(`缺少标准记忆分区 memory/${directory}/`)
    }
  }
  for (const relative of REQUIRED_MEMORY_FILES) {
    if (!isFile(join(memoryDir, ...relative.split('/')))) {
      warnings.push(`缺少标准记忆文件 memory/${relative}`)
    }
  }

  const detailsDir = join(memoryDir, 'details')
  /** Details 区块区间集合，元素编码为 `"<起>-<止>"`（源实现是 `set[tuple[int, int]]`）。 */
  const detailRanges = new Set()
  const completedLimit = completedThrough !== null
    ? completedThrough
    : (numbers.length > 0 ? numbers[numbers.length - 1] : 0)
  if (isDirectory(detailsDir)) {
    for (const name of sortedEntryNames(detailsDir)) {
      const path = join(detailsDir, name)
      if (!isFile(path)) continue
      const lowered = name.toLowerCase()
      if (lowered === 'readme.md' || lowered === '说明.md') continue
      const match = DETAIL_RE.exec(name)
      if (match === null) {
        errors.push(`Details 文件名不合法：memory/details/${name}`)
        continue
      }
      const start = Number.parseInt(match[1], 10)
      const end = Number.parseInt(match[2], 10)
      detailRanges.add(`${start}-${end}`)
      if (end - start !== 29 || (start - 1) % 30 !== 0) {
        errors.push(`Details 区间不是 30 章整块：${name}`)
      }
      if (start > completedLimit) {
        // 块整体在已完成章节之后：真正的超前（防呆目标），报错。
        errors.push(`Details 落在已完成章节范围之外：${name}`)
      } else if (end > completedLimit) {
        // 块起点在已完成范围内、终点超出：进行中的 30 章块允许部分填充
        //（作者边写边补 details，块内标注实际正文截止）。
        warnings.push(`Details 块超出已完成章节（main/ 只到第 ${completedLimit} 章）：${name}`)
        if (!rangeAllPresent(numbers, start, completedLimit)) {
          errors.push(`Details 对应的章节块尚未写完：${name}`)
        }
      } else if (!rangeAllPresent(numbers, start, end)) {
        errors.push(`Details 对应的章节块尚未写完：${name}`)
      }
    }
  }

  if (completedThrough !== null) {
    const present = new Set(numbers)
    const missingCompleted = []
    for (let number = 1; number <= completedThrough; number += 1) {
      if (!present.has(number)) missingCompleted.push(number)
    }
    if (missingCompleted.length > 0) {
      errors.push(`completed-through 指定的章节缺失：[${missingCompleted.join(', ')}]`)
    }
  }
  // Details 块只对 memory 已经确认同步到的范围做硬性要求：
  // - 显式 --completed-through，或
  // - manifest 存在可解析截止点，且截止点已越过该块末尾。
  // 其余场景（main/ 已有章节但 memory 尚未恢复）缺失 Details 属于可恢复警告，
  // 不阻塞：初始化脚本本身不生成 Details，恢复流程会补建。
  const syncEnd = completedThrough !== null ? completedThrough : (cutoff !== null ? cutoff : 0)
  for (let start = 1; start <= syncEnd; start += 30) {
    const end = start + 29
    if (end <= syncEnd && rangeAllPresent(numbers, start, end)) {
      if (!detailRanges.has(`${start}-${end}`)) {
        errors.push(`已完成区块缺少 Details：${start}-${end}_details.md`)
      }
    }
  }
}

/**
 * 从 memory manifest 里读正文截止点（源实现的 `_manifest_cutoff`）。
 *
 * 取含「当前正文终点」那一行里所有 `main/<数字>` 的**最大值**；没有可解析值时
 * 返回 `null`。
 *
 * @param {string} content - manifest 全文。
 * @returns {number|null} 截止章号，或 `null`。
 */
export function manifestCutoff(content) {
  const line = content.split(/\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/u)
    .find((item) => item.includes('当前正文终点')) ?? ''
  let best = null
  for (const match of line.matchAll(/main\/(\d+)/g)) {
    const value = Number.parseInt(match[1], 10)
    if (best === null || value > best) best = value
  }
  return best
}

/**
 * `story-bible/` 入口与可用工具检查。
 *
 * @param {string} root - 项目根。
 * @param {string[]} errors - 错误收集器。
 * @param {string[]} info - 提示收集器。
 * @returns {void}
 */
function checkStoryBible(root, errors, info) {
  const storyBible = join(root, 'story-bible')
  if (!exists(storyBible)) {
    info.push('没有 story-bible/；允许从零开始规划')
    return
  }
  if (!isDirectory(storyBible)) {
    errors.push('story-bible 存在但不是目录')
    return
  }
  for (const relative of ['索引.md', '_meta/契约.md']) {
    if (!isFile(join(storyBible, ...relative.split('/')))) {
      errors.push(`缺少 story-bible/${relative}`)
    }
  }
  const candidates = [
    join(storyBible, 'scripts', 'validate_story_bible.py'),
    join(storyBible, 'scripts', 'verify_sources.py'),
    join(root, 'novel-setting-skill', 'scripts', 'validate_story_bible.py'),
    join(root, 'novel-setting-skill', 'scripts', 'verify_sources.py'),
  ]
  const available = candidates.filter((path) => isFile(path)).map((path) => relativePosix(path, root))
  if (available.length > 0) {
    info.push(`可用的 story-bible 校验工具：${available.join(', ')}`)
  } else {
    info.push('没有找到 story-bible 校验工具；本次只检查入口文件')
  }
}

/**
 * 有效正文长度所用的正文提取（源实现的 `_effective_body`）。
 *
 * 跳过 YAML frontmatter、围栏代码块整块与所有标题行，剩余行**直接拼接**
 * （不进换行符），最后 `strip()`。
 *
 * @param {string} content - 文件全文。
 * @returns {string} 有效正文。
 */
export function effectiveBody(content) {
  const lines = content.split(/\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/u)
  let start = 0
  if (lines.length > 0 && lines[0].trim() === '---') {
    for (let index = 1; index < lines.length; index += 1) {
      if (lines[index].trim() === '---') {
        start = index + 1
        break
      }
    }
  }

  const body = []
  let fence = null
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index]
    const stripped = line.trim()
    const marker = stripped.slice(0, 3)
    if (marker === '```' || marker === '~~~') {
      fence = fence === marker ? null : marker
      continue
    }
    if (fence !== null || stripped.startsWith('#')) continue
    body.push(line)
  }
  return body.join('').trim()
}

/**
 * `[start, end]` 闭区间内的每个章号都在 `numbers` 里。
 *
 * 源实现写的是 `all(number in numbers for number in range(start, end + 1))`，
 * 因此 `start > end` 时恒为 `true`（空 range）。
 *
 * @param {number[]} numbers - 升序章号列表。
 * @param {number} start - 起始章号（含）。
 * @param {number} end - 结束章号（含）。
 * @returns {boolean} 全部存在时为 true。
 */
function rangeAllPresent(numbers, start, end) {
  if (start > end) return true
  const present = new Set(numbers)
  for (let number = start; number <= end; number += 1) {
    if (!present.has(number)) return false
  }
  return true
}

/** 目录名列表，按名字码点序（源实现的 `sorted(dir.iterdir(), key=lambda item: item.name)`）。 */
function sortedEntryNames(directory) {
  try {
    return readdirSync(directory).sort((left, right) => (left < right ? -1 : (left > right ? 1 : 0)))
  } catch {
    return []
  }
}

/** `Path.exists()`（文件与目录都算存在）。 */
function exists(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

/** `Path.is_dir()`。 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** `Path.is_file()`。 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 按 `utf-8-sig` 语义读文本（剥 BOM）。
 *
 * @param {string} path - 绝对路径。
 * @returns {string} 文本；读不到时返回 `''`（源实现会抛 `OSError`，但走到这一步说明
 *   `is_file()` 刚刚为真，正常文件系统下不会失败）。
 */
function readText(path) {
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return ''
  }
}

/** 参数校验失败（等价于 `parser.error(...)`）。 */
class ArgvError extends Error {
  /**
   * @param {string} message - argparse 判据文本。
   */
  constructor(message) {
    super(message)
    this.name = 'ArgvError'
    this.argvMessage = message
  }
}

/** 组装结果对象。 */
function commandResult(exitCode, stdout = '', stderr = '', data = null) {
  return { ok: exitCode === 0, exitCode, stdout, stderr, data }
}

/** `parser.error(msg)` 的等价渲染。 */
function argvError(message) {
  return commandResult(2, '', `${USAGE}\n${PROG}: error: ${message}\n`, { ok: false, error: message })
}

/**
 * 按 Python `int()` 的失败语义转换整数（源实现是 `type=int`）。
 *
 * @param {string} name - 选项名，用于错误文案。
 * @param {string} raw - 原始文本。
 * @returns {number} 解析结果。
 * @throws {ArgvError} 不是整数字面量；文案为
 *   `argument --completed-through: invalid int value: '<原样>'`。
 */
function coerceInt(name, raw) {
  const text = String(raw).trim()
  if (!/^[+-]?\d+$/.test(text)) {
    throw new ArgvError(`argument ${name}: invalid int value: '${raw}'`)
  }
  return Number.parseInt(text, 10)
}

/**
 * 解析 argv（复刻 `argparse` 的顶层解析器）。
 *
 * @param {string[]} argv - 不含程序名的参数列表。
 * @returns {{values: {completed_through: number|null, json_output: boolean, project_root: string|null}}}
 *   解析结果。
 * @throws {ArgvError} 参数不合法。
 */
function parseArgs(argv) {
  const values = { completed_through: null, json_output: false, project_root: null }
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      values.help = true
      continue
    }
    if (token === '--json') {
      values.json_output = true
      continue
    }
    if (token === '--completed-through' || token.startsWith('--completed-through=')) {
      const eq = token.indexOf('=')
      let raw
      if (eq >= 0) {
        raw = token.slice(eq + 1)
      } else if (index + 1 >= argv.length) {
        throw new ArgvError('argument --completed-through: expected one argument')
      } else {
        index += 1
        raw = argv[index]
      }
      values.completed_through = coerceInt('--completed-through', raw)
      continue
    }
    if (token.startsWith('-') && token !== '-') {
      // argparse 先按已知选项切分，未知选项留在 unrecognized 里（Python 3.14 实测）。
      throw new ArgvError(`unrecognized arguments: ${token}`)
    }
    positionals.push(token)
  }
  if (positionals.length > 1) {
    throw new ArgvError(`unrecognized arguments: ${positionals.slice(1).join(' ')}`)
  }
  if (positionals.length === 1) values.project_root = positionals[0]
  return { values }
}

/**
 * 命令入口（源实现的 `main()`）。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string, writeStdout?: (text: string) => void,
 *   writeStderr?: (text: string) => void}} [io] - 注入点。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>}
 *   结果；`data` 是 `Report#toJSON()` 的形状（参数错误时为 `{ok: false, error}`）。
 * @remarks 只读：不会创建、修改或删除任何文件。
 */
export async function runValidateNovelProject(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  let parsed
  try {
    parsed = parseArgs(args)
  } catch (error) {
    if (error instanceof ArgvError) return argvError(error.argvMessage)
    throw error
  }
  if (parsed.values.help === true) {
    const result = commandResult(0, HELP_TEXT, '', null)
    if (typeof io.writeStdout === 'function') io.writeStdout(result.stdout)
    return result
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const root = resolve(cwd, parsed.values.project_root === null ? '.' : String(parsed.values.project_root))
  const report = checkProject(root, { completedThrough: parsed.values.completed_through })

  let stdout
  if (parsed.values.json_output === true) {
    // 源实现是 `print(json.dumps(report.to_dict(), ensure_ascii=False, indent=2))`。
    stdout = `${jsonDumps(report.toJSON(), { indent: '  ' })}\n`
  } else {
    const lines = [`项目：${report.project}`]
    for (const message of report.info) lines.push(`提示：${message}`)
    for (const message of report.warnings) lines.push(`警告：${message}`)
    for (const message of report.errors) lines.push(`错误：${message}`)
    if (report.errors.length > 0) {
      lines.push(`失败：${report.errors.length} 个错误`)
    } else {
      lines.push('通过：项目结构有效')
    }
    stdout = `${lines.join('\n')}\n`
  }
  const result = commandResult(report.errors.length > 0 ? 1 : 0, stdout, '', report.toJSON())
  if (typeof io.writeStdout === 'function' && result.stdout) io.writeStdout(result.stdout)
  if (typeof io.writeStderr === 'function' && result.stderr) io.writeStderr(result.stderr)
  return result
}
