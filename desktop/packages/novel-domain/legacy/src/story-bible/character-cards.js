/**
 * 酒馆（SillyTavern）角色卡兼容层：导入编排（发现 → 计划 → 执行）。
 *
 * 模块分工（R4 拆分）
 * ------------------
 * - `character-cards-decode.js` —— 载体读取（JSON / PNG）、规格判定、归一化；
 * - `character-cards-render.js` —— 渲染本项目 Markdown、ID/文件名与卡面骨架；
 * - 本模块 —— 目录发现、导入台账读取、导入计划、写入门与执行。
 *
 * **所有原有公开入口都从本模块继续可用**：解析/归一化与渲染函数在此转发上层模块，
 * `commands/import-tavern-cards.js`、`secondary-cards.js` 等既有调用方无需改动。
 *
 * 设计目标
 * --------
 * 把 `novel-setting` 技能内置目录 `assets/character-cards/` 下的酒馆角色卡
 * （作者直接丢进来的 JSON 或 PNG）按**酒馆的规范**解析，再确定性映射成
 * 本项目 Story Bible 能理解、能校验、能审计的标准人物卡（`type: character`）。
 * 作者只需把卡丢进目录，创作 Story Bible 时设定侧即可自动读取并转换。
 *
 * 字段映射
 * --------
 * 见 `assets/character-cards/README.md` 的映射表。原则：
 *
 * - 能直接对上的短字段（`name` / `scenario` / `first_mes` / `personality` /
 *   `mes_example` / `tags`）写入对应章节的**摘要行**，供作者直接改用；
 * - 无法结构化拆分的长文本与其余原始字段（`description` / `system_prompt` /
 *   `post_history_instructions` / `alternate_greetings` / `character_book` /
 *   `extensions` …）写入 `## 酒馆原始字段` 附录，**原文保留 + 围栏转义**；
 * - 生成的卡是 `status: draft`：导入不等于确认，作者仍需复核改写。
 *
 * 确定性铁律
 * ----------
 * 同一张卡 + 同一 `last_reviewed` 日期 → 两次转换逐字节一致。模块内不读时钟、
 * 不引入随机；`last_reviewed` 由调用方作为**显式输入**传入（CLI 默认取当天）。
 * 字段遍历一律排序，JSON 输出固定键序。
 *
 * 向后兼容
 * --------
 * 本模块只在被显式调用时运行，不改变既有校验、审计与创作链路；未调用时
 * 设定侧行为与升级前逐字节一致。
 *
 * @module story-bible/character-cards
 */

import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { readTextIfExists, atomicWriteText } from '../lib/fsx.js'
import { createHash } from 'node:crypto'
import { parseJson } from '../lib/json.js'
import { isReparsePoint } from '../lib/paths.js'

import {
  TavernCardError,
  TavernCharacterCard,
  cardSpecVersion,
  loadTavernCard,
  normalizeCard,
  tavernCardDigest,
  canonicalJson as decodeCanonicalJson,
} from './character-cards-decode.js'
import {
  cardHasWorldBook,
  characterCardFilename,
  characterIdFromName,
  importMarker,
  readImportProvenance,
  toProjectCard,
  toWorldDomainCard,
  volumeEntityId,
  volumeScopedId,
  worldCardFilename,
  worldIdFromCard,
} from './character-cards-render.js'
import { normalizeVolumeToken, volumeObjectId, objectDirectory, entityIdOf } from './object-paths.js'

/** 允许自动导入的卡文件后缀（小写比较）。 */
export const CARD_SUFFIXES = Object.freeze(['.json', '.png'])

const EXAMPLE_DIRNAME = 'examples'

/** 与 Python `__all__` 对应的导出清单。 */
export const __ALL__ = Object.freeze([
  'CARD_SUFFIXES',
  'TavernCardError',
  'bundledCardsDir',
  'cardSpecVersion',
  'characterCardFilename',
  'characterIdFromName',
  'classifyTavernSource',
  'defaultCharacterCardsDirs',
  'discoverCharacterCards',
  'existingCharacterIds',
  'exploreTavernSources',
  'importMarker',
  'importResultDigest',
  'loadTavernCard',
  'normalizeCard',
  'planCharacterImport',
  'publicPlan',
  'readImportProvenance',
  'scanExistingCards',
  'tavernCardDigest',
  'toProjectCard',
  'volumeEntityId',
  'volumeScopedId',
  'writeCharacterCards',
])

/**
 * 解析本模块文件路径（源实现用 `Path(__file__).resolve()`）。
 * @returns {string} 本文件绝对路径。
 */
function modulePath() {
  return fileURLToPath(import.meta.url)
}

/**
 * 判断值是否为可当映射使用的普通对象（Python `Mapping` 的等价物）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 读文件文本（UTF-8，带 BOM 时剥掉）。
 *
 * 等价于 `textcache.read_source_text` 在**不在读取作用域内**的行为。
 *
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本。
 * @throws {Error} 文件缺失或不可解码时（`code: 'ENOENT'`）。
 */
function readSourceText(path) {
  const text = readTextIfExists(path)
  if (text === undefined) {
    const failure = new Error(`ENOENT: no such file or directory：${path}`)
    failure.code = 'ENOENT'
    throw failure
  }
  return text
}

/**
 * 取小写扩展名（含前导点），与 Python `Path.suffix` 同形。
 * @param {string} name - 文件名。
 * @returns {string} 扩展名，或无扩展名时为空串。
 */
function suffixOf(name) {
  const index = name.lastIndexOf('.')
  return index <= 0 ? '' : name.slice(index)
}

/**
 * 取去扩展名主干（Python `Path.stem`）。
 * @param {string} name - 文件名。
 * @returns {string} 主干。
 */
function stemOf(name) {
  const base = basename(name)
  const index = base.lastIndexOf('.')
  return index <= 0 ? base : base.slice(0, index)
}

/**
 * 把路径文本转成 POSIX 形式（不受宿主分隔符影响）。
 * @param {string} path - 路径。
 * @returns {string} `/` 分隔的路径。
 */
function toPosix(path) {
  return String(path).split('\\').join('/')
}

/**
 * 解析 frontmatter。
 *
 * 源实现来自 `contracts.parse_frontmatter`（返回 `(metadata, issues)`）；`contracts.py`
 * 属另一分区、尚未落盘，因此本模块内联最小实现：**仍按 `contracts.py` 的规则**产出
 * `FM_MISSING` 等诊断码，使"frontmatter 缺失或非法则回退"的既有分支行为不变。
 *
 * @param {string} text - 卡文件全文。
 * @returns {[Record<string, unknown>, Array<{code: string}>]} 元数据与诊断。
 */
function parseFrontmatter(text) {
  if (!String(text).startsWith('---')) return [{}, [{ code: 'FM_MISSING' }]]
  const lines = String(text).split(/\r\n|\r|\n/)
  if (lines.length === 0 || lines[0].trim() !== '---') return [{}, [{ code: 'FM_MALFORMED' }]]
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) return [{}, [{ code: 'FM_MALFORMED' }]]
  const values = {}
  for (let index = 1; index < end; index += 1) {
    const line = lines[index]
    if (!line.trim()) continue
    if (/^[ \t]/.test(line)) return [values, [{ code: 'FM_UNSUPPORTED' }]]
    const colon = line.indexOf(':')
    if (colon < 0) return [values, [{ code: 'FM_MALFORMED' }]]
    const key = line.slice(0, colon).trim()
    if (!key) return [values, [{ code: 'FM_MALFORMED' }]]
    values[key] = parseFrontmatterScalar(line.slice(colon + 1))
  }
  return [values, []]
}

/**
 * 解析 frontmatter 顶层标量值（与 `contracts.parse_scalar` 的顶层语义一致）。
 * @param {string} raw - 冒号之后的原文。
 * @returns {unknown} 解析值。
 */
function parseFrontmatterScalar(raw) {
  const value = String(raw).trim()
  if (value === '[]') return []
  if (value.startsWith('[') && value.endsWith(']')) {
    const body = value.slice(1, -1).trim()
    if (!body) return []
    const parts = splitTopLevel(body)
    if (parts === null) return value
    return parts.map((part) => part.trim().replace(/^["']|["']$/g, ''))
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const body = value.slice(1, -1).trim()
    if (!body) return {}
    const mapping = {}
    for (const part of splitTopLevel(body) ?? []) {
      const colon = part.indexOf(':')
      if (colon < 0) return value
      const key = part.slice(0, colon).trim().replace(/^["']|["']$/g, '')
      if (!key) return value
      mapping[key] = part.slice(colon + 1).trim()
    }
    return mapping
  }
  if (value === '' || value === 'null' || value === '~') return ''
  return value
}

/**
 * 按顶层逗号切分，忽略引号与 `[]`/`{}` 内部逗号。
 * @param {string} body - 容器内部文本。
 * @returns {string[]|null} 切分结果；引号未闭合时返回 null。
 */
function splitTopLevel(body) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  let depth = 0
  for (const character of body) {
    if (escaped) {
      current += character
      escaped = false
    } else if (character === '\\' && quote) {
      current += character
      escaped = true
    } else if (quote) {
      current += character
      if (character === quote) quote = null
    } else if (character === '"' || character === "'") {
      quote = character
      current += character
    } else if (character === '[' || character === '{') {
      depth += 1
      current += character
    } else if (character === ']' || character === '}') {
      depth = Math.max(depth - 1, 0)
      current += character
    } else if (character === ',' && depth === 0) {
      if (!current.trim()) return null
      parts.push(current.trim())
      current = ''
    } else {
      current += character
    }
  }
  if (quote) return null
  if (!current.trim()) return null
  parts.push(current.trim())
  return parts
}

/**
 * 按 `(name.casefold(), name)` 排序目录里的文件名，稳定且确定。
 * @param {string} directory - 目录路径。
 * @returns {string[]|null} 排序后的文件名；目录不可读时返回 null。
 */
function sortedEntryNames(directory) {
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return null
  }
  return names.sort((left, right) => {
    const a = left.toLowerCase()
    const b = right.toLowerCase()
    if (a !== b) return a < b ? -1 : 1
    return left < right ? -1 : left > right ? 1 : 0
  })
}

/**
 * 判断路径是否为普通文件（跟随符号链接，与 Python `Path.is_file()` 同义）。
 * @param {string} path - 路径。
 * @returns {boolean} 是文件时为 true。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

// --------------------------------------------------------------------------
// 数字字面量的保全
// --------------------------------------------------------------------------

/**
 * 卡对象 → 解析时记下的数字字面量表。
 *
 * Python 区分 `int` 与 `float`，`json.dumps({"talkativeness": 0.5})` 产出 `0.5`；
 * JavaScript 只有一种数字类型，若无这张表 `0.5` 会被写成 `0`，附录里的规范 JSON
 * 就与源实现逐字节不一致。表在**读取卡时**记下，渲染/摘要时取回。
 *
 * @type {WeakMap<object, Map<number, string>>}
 */
const cardRawNumbers = new WeakMap()

/**
 * 记录某个卡对象来源文件里的数字字面量表。
 *
 * @param {object} card - `loadTavernCard` 的原始对象，或 `normalizeCard` 的归一化结果。
 * @param {string} path - 来源卡文件路径。
 * @returns {void}
 */
function rememberCardRawNumbers(card, path) {
  if (!card || typeof card !== 'object') return
  try {
    const parsed = parseJson(readSourceText(path))
    if (parsed.rawNumbers) cardRawNumbers.set(card, parsed.rawNumbers)
  } catch {
    // PNG 载体或非 JSON 文本：拿不到字面量表时退回默认渲染（不改变既有行为）。
  }
}

/**
 * 取回卡对象解析时的数字字面量表。
 * @param {object} value - 归一化卡片。
 * @returns {Map<number, string>|null} 字面量表，或无记录时为 null。
 */
function rawNumbersOf(value) {
  return cardRawNumbers.get(value) ?? null
}

// --------------------------------------------------------------------------
// 导入台账扫描：用于幂等重跑与「绝不覆盖作者卡」的安全门
// --------------------------------------------------------------------------

/**
 * 扫描目标目录既有卡片：`{character_id: {source_file, digest, path}}`（只读）。
 *
 * ID 取 frontmatter；frontmatter 缺失或 ID 非法时回退用文件名主干，
 * 以便冲突避让仍然生效。
 *
 * @param {string} outputDir - 目标目录。
 * @returns {Record<string, {path: string, source_file: string|null, digest: string|null}>} 台账。
 */
export function scanExistingCards(outputDir) {
  const directory = resolve(outputDir)
  const found = {}
  try {
    if (!statSync(directory).isDirectory()) return found
  } catch {
    return found
  }
  const names = sortedEntryNames(directory)
  if (names === null) return found
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const path = join(directory, name)
    if (!isFile(path)) continue
    let text = ''
    try {
      text = readSourceText(path)
    } catch {
      text = ''
    }
    const [metadata] = text ? parseFrontmatter(text) : [{}, []]
    const rawId = metadata.id
    const characterId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : stemOf(name)
    const provenance = readImportProvenance(text)
    found[characterId] = {
      path,
      source_file: provenance ? provenance.source_file : null,
      digest: provenance ? provenance.digest : null,
    }
  }
  return found
}

// --------------------------------------------------------------------------
// 目录发现
// --------------------------------------------------------------------------

/**
 * 技能内置的酒馆角色卡目录 `assets/character-cards/`。
 *
 * 源实现是 `Path(__file__).resolve().parents[2] / "skills" / "novel-setting" /
 * "assets" / "character-cards"`：本文件位于 `<技能>/packages/novel-setting/src/story-bible/`，
 * 上溯三级即 `<技能>`。
 *
 * @returns {string} 绝对路径。
 */
export function bundledCardsDir() {
  const here = modulePath()
  const skillRoot = dirname(dirname(dirname(dirname(here))))
  return join(skillRoot, 'skills', 'novel-setting', 'assets', 'character-cards')
}

/**
 * 返回按确定性优先级排列的角色卡目录（可能存在也可能不存在）。
 *
 * 1. 项目级 `<root>/story-bible/character-cards/`（作者为本项目单独放卡）；
 * 2. 技能内置 `assets/character-cards/`（随技能分发）。
 *
 * 同名文件以靠前的目录为准（项目级覆盖内置）。
 *
 * @param {string|null} [projectRoot] - 项目根目录。
 * @returns {string[]} 目录列表。
 */
export function defaultCharacterCardsDirs(projectRoot = null) {
  const directories = []
  if (projectRoot !== null && projectRoot !== undefined) {
    const projectDir = resolve(projectRoot)
    directories.push(join(projectDir, 'story-bible', 'character-cards'))
  }
  directories.push(bundledCardsDir())
  return directories
}

/**
 * 扫描目录顶层卡文件，返回 `[(路径, 来源目录), ...]`，顺序确定、同名去重。
 *
 * 只读顶层 `*.json` / `*.png`；`examples/` 等子目录不参与自动导入。
 *
 * @param {Iterable<string>} directories - 目录列表。
 * @returns {Array<[string, string]>} 卡路径与来源目录。
 */
export function discoverCharacterCards(directories) {
  const seen = new Set()
  const results = []
  for (const rawDir of directories) {
    const directory = resolve(rawDir)
    try {
      if (!statSync(directory).isDirectory()) continue
    } catch {
      continue
    }
    const names = sortedEntryNames(directory)
    if (names === null) continue
    for (const name of names) {
      const path = join(directory, name)
      if (!isFile(path)) continue
      if (!CARD_SUFFIXES.includes(suffixOf(name).toLowerCase())) continue
      const key = name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      results.push([path, directory])
    }
  }
  return results
}

/**
 * 把 `JSON.parse` 的失败渲染成 Python `json.JSONDecodeError` 的文本形状。
 *
 * 形状：`<原因>: line L column C (char N)`。`L` 从 1 起，`C` 从 1 起，`N` 是零基字符偏移，
 * 与 CPython 的 C 加速器一致。原因本身依运行时而定，本函数只保证**位置三元组**与整体
 * 形状稳定，便于作者把诊断对回源文件。
 *
 * @param {Error} error - `JSON.parse` / `lib/json.js` 抛出的错误。
 * @param {string} text - 被解析的原文（用于由偏移换算行列）。
 * @returns {string} 形如 `Unexpected token …: line 1 column 3 (char 2)` 的文本。
 */
function jsonErrorText(error, text) {
  const source = typeof text === 'string' ? text : ''
  const raw = typeof error?.message === 'string' ? error.message : 'JSON 解析失败'
  const position = Number.isInteger(error?.position)
    ? error.position
    : (() => {
      const match = /at position (\d+)/.exec(raw)
      return match === null ? source.length : Number.parseInt(match[1], 10)
    })()
  const before = source.slice(0, position)
  const line = before.split('\n').length
  const lastBreak = before.lastIndexOf('\n')
  const column = position - lastBreak
  return `${raw}: line ${line} column ${column} (char ${position})`
}

/**
 * 逐文件判定"这是什么"。返回 `{kind, ok, message}`，**不抛异常**。
 *
 * 为什么需要它：混合目录里有一份预设 JSON，旧实现会让整批材料准备失败；而"猜文件名"
 * 又会把预设或普通图片当成人物卡。逐文件返回结论，才能做到
 * "两张有效 PNG 继续处理，预设与普通图片分别归类"（方案 6.1-3、T19）。
 *
 * 分类取值：
 *
 * - `character-card`：可识别的角色卡（JSON 或带有效元数据的 PNG）；
 * - `preset`：形如酒馆预设（含 `prompts` 项）的 JSON，**不进入对象导入链**；
 * - `image`：普通图片，不凭文件名猜人物身份；
 * - `corrupt`：扩展名像卡但解不开（损坏、加密或不支持的结构）。
 *
 * @param {string} path - 候选文件路径。
 * @returns {{path: string, name: string, kind: string, ok: boolean, message: string}} 判定结果。
 */
export function classifyTavernSource(path) {
  const target = String(path)
  const name = basename(target)
  const verdict = {
    path: toPosix(target), name, kind: 'corrupt', ok: false, message: '',
  }
  if (!isFile(target)) {
    verdict.message = '文件不存在'
    return verdict
  }
  const suffix = suffixOf(name).toLowerCase()
  if (!CARD_SUFFIXES.includes(suffix)) {
    verdict.kind = 'image'
    verdict.message = '普通图片：不进入 JSON／PNG 元数据导入链，也不凭文件名猜人物身份'
    return verdict
  }
  if (suffix === '.json') {
    let raw
    let text
    try {
      text = readSourceText(target)
      raw = parseJson(text).value
    } catch (error) {
      // 源实现是 f"JSON 无法解析：{exc}"，其中 exc 是 `json.JSONDecodeError`，文本由
      // C 加速器给出、形如 `<原因>: line L column C (char N)`。`JSON.parse` 的措辞不同，
      // 易变且不可移植；因此这里只复刻**形状**（同一前缀 + 位置三元组），不改判定分支：
      // 坏 JSON 一律归 `corrupt`，不进入对象导入链。
      verdict.message = `JSON 无法解析：${jsonErrorText(error, text)}`
      return verdict
    }
    const prompts = isMapping(raw) ? raw.prompts : undefined
    if (Array.isArray(prompts) && prompts.length > 0 && !isMapping(raw.data)) {
      verdict.kind = 'preset'
      verdict.message =
        `酒馆预设候选（${prompts.length} 个 prompts 项）：分类为非角色来源，`
        + '不自动导入为故事对象'
      return verdict
    }
  }
  try {
    loadTavernCard(target)
  } catch (error) {
    if (error instanceof TavernCardError) {
      verdict.message = `无法作为角色卡解析：${error.message}`
      return verdict
    }
    verdict.message = `读取失败：${error.name ?? 'Error'}`
    return verdict
  }
  verdict.kind = 'character-card'
  verdict.ok = true
  verdict.message = '可识别的角色卡来源'
  return verdict
}

/**
 * 逐文件来源发现：返回可导入来源、非角色输入与冲突记录（只读）。
 *
 * `conflicts` 记录"多个显式目录存在同名文件"的情形：这不等于同一个来源，
 * 而是必须由作者决定谁覆盖谁（T18）。发现策略里项目目录优先于技能内置目录，
 * 但这条优先级只对**同一来源**成立，不能拿来合并两个显式来源目录。
 *
 * @param {Iterable<string>} directories - 目录列表。
 * @returns {{directories: string[], sources: object[], non_sources: object[], conflicts: object[], ok: boolean}} 发现结果。
 */
export function exploreTavernSources(directories) {
  const seen = {}
  const sources = []
  const nonSources = []
  const conflicts = []
  for (const rawDir of directories) {
    const directory = resolve(rawDir)
    try {
      if (!statSync(directory).isDirectory()) continue
    } catch {
      continue
    }
    const names = sortedEntryNames(directory)
    if (names === null) continue
    for (const name of names) {
      const path = join(directory, name)
      if (!isFile(path)) continue
      const verdict = classifyTavernSource(path)
      verdict.directory = directory
      const key = name.toLowerCase()
      if (key in seen && seen[key] !== directory) {
        conflicts.push({
          name,
          chosen: seen[key],
          shadowed: directory,
          message: '两个显式来源目录存在同名文件：按发现顺序取先出现的那个；'
            + '若它们是不同来源，请改名或分开导入',
        })
      }
      if (!(key in seen)) seen[key] = directory
      if (verdict.kind === 'character-card') {
        const raw = loadTavernCard(path)
        verdict.digest = tavernCardDigest(raw)
        sources.push(verdict)
      } else {
        nonSources.push(verdict)
      }
    }
  }
  return {
    directories: [...directories].map((item) => resolve(item)),
    sources,
    non_sources: nonSources,
    conflicts,
    ok: sources.length > 0,
  }
}

/**
 * 读取目标目录既有卡片的 `id`（只读、尽力而为，用于审计展示）。
 * @param {string} outputDir - 目标目录。
 * @returns {string[]} ID 列表（保持文件排序）。
 */
export function existingCharacterIds(outputDir) {
  const directory = resolve(outputDir)
  const ids = []
  try {
    if (!statSync(directory).isDirectory()) return ids
  } catch {
    return ids
  }
  const names = sortedEntryNames(directory)
  if (names === null) return ids
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const path = join(directory, name)
    if (!isFile(path)) continue
    let text
    try {
      text = readSourceText(path)
    } catch {
      continue
    }
    const [metadata] = parseFrontmatter(text)
    const value = metadata.id
    if (typeof value === 'string' && value.trim()) ids.push(value.trim())
  }
  return ids
}

// --------------------------------------------------------------------------
// 导入计划与执行
// --------------------------------------------------------------------------

/**
 * 生成确定性的导入计划（只读、可审阅、可复现）。
 *
 * 返回 `cards`（每张卡的角色卡）、`world_cards`（同一张卡内嵌世界书产出的**世界副卡**）、
 * `write_set` 与 `errors`；不写任何文件。ID 由角色名派生，只在**本批次内**去重——
 * 同一张卡重跑得到同一个 ID，便于幂等更新（内容相同即跳过，内容不同需 `force`）。
 *
 * 导入产物一律是**副卡**（`card_tier: secondary`）：它们服从主卡，不得影响主卡构建。
 *
 * **落点有两种模式**：
 *
 * - **按类型与卷路由（推荐，新协议）**：给 `story_bible_root` + `volume`，
 *   角色副卡写 `characters/<卷>/`、世界副卡写 `world/<卷>/`，并渲染
 *   `scope` / `volume` / `entity_id`；对象 ID 带上卷后缀（`CHAR-A-V01`），
 *   与稳定实体 ID 分离。
 * - **旧单目录模式（兼容）**：只给 `output_dir`，两张卡写进同一个目录，
 *   不写身份字段。该模式会在 `compat_warnings` 里明确点名——"同一参数把不同类型
 *   混在一起"正是要废止的语义。
 *
 * `legacy_mode: true` 表示调用方**显式**选择了"整卡转换"这条旧路径
 * （`--legacy-whole-card`）。它只影响警告文案：语义上仍是"一张卡 → 一张人物卡"，
 * 新库应改走多对象拆分流程。
 *
 * @param {Iterable<string>} directories - 卡目录列表。
 * @param {object} options - 计划参数。
 * @param {string} options.last_reviewed - 复核日期（显式输入，不从时钟读取）。
 * @param {string|null} [options.output_dir] - 旧单目录模式落点。
 * @param {unknown} [options.volume] - 卷号（新协议）。
 * @param {string|null} [options.story_bible_root] - story-bible 根（新协议）。
 * @param {boolean} [options.legacy_mode] - 是否显式选择整卡转换。
 * @returns {Record<string, unknown>} 导入计划（含 `plan_digest`）。
 * @throws {TavernCardError} 落点参数缺失或卷号无法规范化时。
 */
export function planCharacterImport(directories, options) {
  const lastReviewed = options.last_reviewed
  const outputDir = options.output_dir ?? null
  const volume = options.volume ?? null
  const storyBibleRoot = options.story_bible_root ?? null
  const legacyMode = options.legacy_mode ?? false
  const singleDir = outputDir !== null && outputDir !== undefined ? resolve(outputDir) : null
  let routed = null
  const compatWarnings = []
  let token = null
  const cards = []
  const worldCards = []
  const errors = []
  let characterDir
  let worldDir
  if (legacyMode) {
    compatWarnings.push(
      '整卡转换模式：它不会拆分来源里的多个人物、世界规则与情节，'
      + '新库请改用 `import_tavern_cards.py --material` → `--extraction` 的多对象流程。',
    )
  }
  if (singleDir !== null) {
    compatWarnings.push(
      '--output-dir 是旧单目录语义：所有产物写进同一个目录、不区分对象类型与卷，'
      + '也不写 scope/volume/entity_id。请改用 --volume <卷号> 走类型与卷路由。',
    )
    characterDir = singleDir
    worldDir = singleDir
  } else if (storyBibleRoot !== null && storyBibleRoot !== undefined && volume !== null && volume !== undefined) {
    token = normalizeVolumeToken(volume) ?? null
    if (token === null) {
      throw new TavernCardError(`卷号无法规范化：${pyRepr(volume)}（应形如 volume-01）`)
    }
    const characterRel = objectDirectory('character', { scope: 'volume', volume: token })
    const worldRel = objectDirectory('world-domain', { scope: 'volume', volume: token })
    if (characterRel === undefined || worldRel === undefined) {
      throw new TavernCardError('无法按类型与卷计算导入落点；请检查对象类型路由表')
    }
    const base = resolve(storyBibleRoot)
    characterDir = join(base, ...characterRel.split('/'))
    worldDir = join(base, ...worldRel.split('/'))
    routed = { character: characterDir, world: worldDir }
  } else {
    throw new TavernCardError(
      '必须给出落点：--output-dir（旧单目录语义，会给出兼容警告）'
      + '或 --volume <卷号>（按类型与卷路由）',
    )
  }

  // 既有卡要**两个目录一起扫**：只扫角色目录会让世界副卡的幂等判断失效，
  // 每次重跑都派生一个新 ID。
  const existing = {}
  for (const directory of new Set([characterDir, worldDir])) {
    Object.assign(existing, scanExistingCards(directory))
  }
  const taken = Object.keys(existing)
  const worldTaken = Object.keys(existing).filter((key) => key.startsWith('WB-'))
  // 来源文件 → 既有导入卡 ID：让同一张卡重跑复用同一 ID（幂等，不产生 -2 副本）。
  // 角色卡与世界卡同源于一个卡文件，因此两张表分开维护。
  const bySource = {}
  const bySourceWorld = {}
  for (const [characterId, info] of Object.entries(existing)) {
    if (!info.source_file) continue
    if (characterId.startsWith('WB-')) bySourceWorld[info.source_file] = characterId
    else bySource[info.source_file] = characterId
  }

  /**
   * 判定单个产物的动作（create / foreign / unchanged / changed）。
   * @param {string} target - 目标路径。
   * @param {boolean} owned - 目标是否归属本导入器。
   * @param {() => string} render - 渲染函数。
   * @returns {string} 动作码。
   */
  const actionFor = (target, owned, render) => {
    if (!existsAsFile(target)) return 'create'
    if (!owned) return 'foreign' // 目标不是本卡导入产物：只报告、不写入
    return readSourceText(target) === render() ? 'unchanged' : 'changed'
  }

  for (const [path, sourceDir] of discoverCharacterCards(directories)) {
    const name = basename(path)
    let card
    try {
      const raw = loadTavernCard(path)
      card = normalizeCard(raw, { source_file: name })
      rememberCardRawNumbers(card, path)
    } catch (error) {
      if (!(error instanceof TavernCardError)) throw error
      errors.push({ code: 'TAVERN_CARD_INVALID', path: name, message: error.message })
      continue
    }
    // 复用条件：目标目录里已有**同来源文件**的导入卡，且该 ID 确实归属它。
    // 注意不能写成 `character_id in taken`——taken 由既有卡 ID 初始化，复用 ID
    // 必然落在 taken 里，那会让每次重跑都误判为冲突而派生 `-2` 副本。
    //
    // 复用时要**取回稳定实体**再重新派生本卷对象 ID（方案 2.9-1）：既有卡里存的
    // 已经是 `CHAR-A-V01`，如果把它当实体再套一次卷后缀，重跑就会产出
    // `CHAR-A-V01-V01`——幂等与身份同时失守。
    let entityId
    let baseId
    const reused = bySource[name]
    if (reused !== undefined && (existing[reused] ?? {}).source_file === name) {
      entityId = volumeEntityId(reused)
      baseId = entityId
    } else {
      // 新卡，或该 ID 已被作者自建卡占用 → 避开占用者另取 ID，
      // 从而绝不覆盖、也不撞 ID。
      // 冲突检测必须按**实体 ID**做：既有卡带着卷后缀，拿它们直接比会漏判冲突。
      const takenEntities = new Set(taken.map((item) => volumeEntityId(item)))
      baseId = characterIdFromName(card.name || stemOf(name), { taken: takenEntities })
      entityId = baseId
    }
    taken.push(baseId)
    let characterId = baseId
    if (token !== null) {
      const scoped = volumeScopedId(entityId, token)
      if (scoped === null) {
        errors.push({
          code: 'TAVERN_CARD_INVALID',
          path: name,
          message: `无法为 ${characterId} 计算本卷对象 ID（卷号 ${token}）`,
        })
        continue
      }
      characterId = scoped
      taken.push(characterId)
    }
    const filename = characterCardFilename(characterId)
    const target = join(characterDir, filename)
    const owned = existsAsFile(target) && (existing[characterId] ?? {}).source_file === name
    cards.push({
      source_file: name,
      source_dir: sourceDir,
      card_path: path,
      character_id: characterId,
      entity_id: entityId,
      volume: token,
      target: toPosix(target),
      target_dir: toPosix(characterDir),
      filename,
      spec_version: card.spec_version,
      digest: card.digest,
      last_reviewed: lastReviewed,
      target_exists: existsAsFile(target),
      owned,
      action: actionFor(target, owned, () => toProjectCard(card, {
        character_id: characterId,
        last_reviewed: lastReviewed,
        volume: token,
        entity_id: entityId,
        rawNumbers: rawNumbersOf(card),
      })),
      raw: card,
    })

    // 内嵌世界书 → 世界领域**副卡**（无世界书的卡不产出，保持既有项目不变）
    if (!cardHasWorldBook(card)) continue
    const book = isMapping(card.character_book) ? card.character_book : {}
    const bookName = inlineText(textValue(book.name)) || card.name || stemOf(name)
    let worldEntity
    let worldBase
    const reusedWorld = bySourceWorld[name]
    if (reusedWorld !== undefined && (existing[reusedWorld] ?? {}).source_file === name) {
      worldEntity = volumeEntityId(reusedWorld)
      worldBase = worldEntity
    } else {
      worldBase = worldIdFromCard(bookName, { taken: new Set(worldTaken.map((item) => volumeEntityId(item))) })
      worldEntity = worldBase
    }
    worldTaken.push(worldBase)
    let worldId = worldBase
    if (token !== null) {
      const scopedWorld = volumeScopedId(worldEntity, token)
      if (scopedWorld === null) {
        errors.push({
          code: 'TAVERN_CARD_INVALID',
          path: name,
          message: `无法为 ${worldId} 计算本卷对象 ID（卷号 ${token}）`,
        })
        continue
      }
      worldId = scopedWorld
      worldTaken.push(worldId)
    }
    const worldFilename = worldCardFilename(worldId)
    const worldTarget = join(worldDir, worldFilename)
    const worldOwned = existsAsFile(worldTarget) && (existing[worldId] ?? {}).source_file === name
    worldCards.push({
      source_file: name,
      source_dir: sourceDir,
      card_path: path,
      world_id: worldId,
      entity_id: worldEntity,
      volume: token,
      target: toPosix(worldTarget),
      target_dir: toPosix(worldDir),
      filename: worldFilename,
      spec_version: card.spec_version,
      digest: card.digest,
      last_reviewed: lastReviewed,
      target_exists: existsAsFile(worldTarget),
      owned: worldOwned,
      action: actionFor(worldTarget, worldOwned, () => toWorldDomainCard(card, {
        world_id: worldId,
        last_reviewed: lastReviewed,
        volume: token,
        entity_id: worldEntity,
        rawNumbers: rawNumbersOf(card),
      })),
      raw: card,
    })
  }

  const writeSet = cards.map((item) => item.target).concat(worldCards.map((item) => item.target))
  const plan = {
    version: 1,
    mode: 'tavern-character-import',
    directories: [...directories].map((item) => resolve(item)),
    output_dir: toPosix(singleDir ?? characterDir),
    routing: routed !== null
      ? {
        mode: 'routed',
        volume: token,
        character_dir: toPosix(characterDir),
        world_dir: toPosix(worldDir),
      }
      : { mode: 'single-directory', volume: null },
    compat_warnings: compatWarnings,
    last_reviewed: lastReviewed,
    cards,
    world_cards: worldCards,
    write_set: writeSet,
    errors,
    safe_to_execute: errors.length === 0,
  }
  plan.plan_digest = importResultDigest(plan)
  return plan
}

/**
 * 判断路径是否存在且为文件。
 * @param {string} path - 路径。
 * @returns {boolean} 是文件时为 true。
 */
function existsAsFile(path) {
  return isFile(path)
}

/**
 * 把值取成文本（与渲染层 `_text` 同语义）。
 * @param {unknown} value - 待转换值。
 * @returns {string} 文本。
 */
function textValue(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Math.abs(value) < 1e21) return `${value}.0`
    return String(value)
  }
  return ''
}

/**
 * 压成单行并净化围栏与链接语法（与渲染层 `_inline` 同语义）。
 * @param {string} value - 原始文本。
 * @returns {string} 单行文本。
 */
function inlineText(value) {
  const collapsed = String(value).split(/\s+/).filter((part) => part !== '').join(' ')
  return collapsed.replace(/`{3,}|~{3,}/g, (run) => (`\\${run[0]}`).repeat(run.length))
    .replaceAll('](', '] (')
    .trim()
}

/**
 * 取 Python `repr()` 的等价文本（仅用于诊断文案里的卷号回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (typeof value === 'string') return `'${value}'`
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * 剥掉 plan 里不可 JSON 序列化的卡片对象。
 * @param {Record<string, unknown>} plan - 导入计划。
 * @returns {Record<string, unknown>} 公开视图（不含 `plan_digest`）。
 */
function publicPlanView(plan) {
  const projection = {}
  for (const [key, value] of Object.entries(plan)) {
    if (key === 'cards' || key === 'world_cards' || key === 'plan_digest') continue
    projection[key] = value
  }
  // 归一化卡片对象不可 JSON 序列化，从公开视图里剥掉（不影响摘要的确定性）。
  projection.cards = (plan.cards ?? []).map((item) => publicCard(item))
  projection.world_cards = (plan.world_cards ?? []).map((item) => publicCard(item))
  return projection
}

/**
 * 去掉条目里的 `raw` 卡片对象。
 * @param {Record<string, unknown>} item - 计划条目。
 * @returns {Record<string, unknown>} 公开条目。
 */
function publicCard(item) {
  const result = {}
  for (const [key, value] of Object.entries(item)) {
    if (key === 'raw') continue
    result[key] = value
  }
  return result
}

/**
 * 导入计划的稳定摘要（固定键序 JSON 的 sha256，剥离不可序列化的卡片对象）。
 * @param {Record<string, unknown>} plan - 导入计划。
 * @returns {string} 小写十六进制摘要。
 */
export function importResultDigest(plan) {
  return createHash('sha256').update(decodeCanonicalJson(publicPlanView(plan)), 'utf8').digest('hex')
}

/**
 * 返回可 JSON 序列化的导入计划视图（不含归一化卡片对象）。
 * @param {Record<string, unknown>} plan - 导入计划。
 * @returns {Record<string, unknown>} 公开视图（含重算的 `plan_digest`）。
 */
export function publicPlan(plan) {
  const view = publicPlanView(plan)
  view.plan_digest = importResultDigest(plan)
  return view
}

/**
 * 按已确认的计划把角色卡写入目标目录（原子写、绝不静默覆盖）。
 *
 * 传入的必须是 {@link planCharacterImport} 的返回值；执行前会重新校验
 * `plan_digest`，摘要漂移时拒绝执行。
 *
 * 覆盖规则（保护项目自身角色卡）：
 *
 * - 目标不存在 → 创建；
 * - 目标是本导入器生成的卡（台账匹配同一来源）且内容一致 → 幂等跳过；
 * - 目标是本导入器生成的卡但内容已变（含作者改写）→ 默认跳过，`force: true` 才更新；
 * - 目标不是本导入器生成的卡（作者自建）→ **任何情况下都不写入**，只登记为 refused。
 *
 * 单张卡的冲突不会中断整批：一律记录在结果里返回，不抛错。
 *
 * @param {Record<string, unknown>} plan - 导入计划。
 * @param {{force?: boolean}} [options] - `force: true` 允许更新已归属本导入器的旧内容。
 * @returns {{written: string[], updated: string[], skipped: string[], refused: string[], plan_digest: unknown}} 执行结果。
 * @throws {TavernCardError} 摘要漂移、计划含错误、输出目录为符号链接，或缺少归一化卡片时。
 */
export function writeCharacterCards(plan, options = {}) {
  const force = options.force ?? false
  const expected = plan.plan_digest
  if (expected && importResultDigest(plan) !== expected) {
    throw new TavernCardError('导入计划摘要漂移，拒绝执行；请重新生成计划')
  }
  if ((plan.errors ?? []).length > 0) {
    throw new TavernCardError('导入计划包含错误，拒绝执行；请先修复后重新规划')
  }
  const root = resolve(String(plan.output_dir ?? ''))
  if (isReparsePoint(root)) {
    throw new TavernCardError(`输出目录不能是符号链接或 Junction：${root}`)
  }
  const written = []
  const updated = []
  const skipped = []
  const refused = []

  /**
   * 写单条产物。
   * @param {Record<string, unknown>} item - 计划条目。
   * @param {() => string} render - 渲染函数。
   * @returns {void}
   */
  const writeOne = (item, render) => {
    // 每个条目自带落点目录：按类型与卷路由时角色/世界副卡不在同一个目录，
    // 只用计划级的 output_dir 会把两类对象重新混回去。
    const itemDir = resolve(String(item.target_dir || root))
    if (isReparsePoint(itemDir)) {
      throw new TavernCardError(`输出目录不能是符号链接或 Junction：${itemDir}`)
    }
    const target = join(itemDir, String(item.filename))
    const content = render()
    if (!existsAsFile(target)) {
      atomicWriteText(target, content)
      written.push(toPosix(target))
      return
    }
    let current = null
    try {
      current = readSourceText(target)
    } catch {
      current = null
    }
    if (item.owned !== true) {
      // 作者自建卡：只报告，绝不覆盖（即使 force）。
      refused.push(toPosix(target))
      return
    }
    if (current === content || !force) {
      skipped.push(toPosix(target))
      return
    }
    atomicWriteText(target, content)
    updated.push(toPosix(target))
  }

  for (const item of plan.cards ?? []) {
    const rawCard = item.raw
    if (!(rawCard instanceof TavernCharacterCard)) {
      throw new TavernCardError('导入计划缺少归一化卡片，无法执行')
    }
    writeOne(item, () => toProjectCard(rawCard, {
      character_id: String(item.character_id),
      last_reviewed: String(item.last_reviewed),
      volume: item.volume,
      entity_id: item.entity_id,
      rawNumbers: rawNumbersOf(rawCard),
    }))
  }
  // 内嵌世界书产出的**世界副卡**与角色副卡同一套覆盖保护规则。
  for (const item of plan.world_cards ?? []) {
    const rawCard = item.raw
    if (!(rawCard instanceof TavernCharacterCard)) {
      throw new TavernCardError('导入计划缺少归一化卡片，无法执行')
    }
    writeOne(item, () => toWorldDomainCard(rawCard, {
      world_id: String(item.world_id),
      last_reviewed: String(item.last_reviewed),
      volume: item.volume,
      entity_id: item.entity_id,
      rawNumbers: rawNumbersOf(rawCard),
    }))
  }
  return {
    written,
    updated,
    skipped,
    refused,
    plan_digest: expected,
  }
}

// 供调用方核对的转发导出（与源实现的转发清单同集）。
export {
  TavernCardError,
  cardSpecVersion,
  loadTavernCard,
  normalizeCard,
  tavernCardDigest,
  cardHasWorldBook,
  characterCardFilename,
  characterIdFromName,
  importMarker,
  readImportProvenance,
  toProjectCard,
  toWorldDomainCard,
  volumeEntityId,
  volumeScopedId,
  worldCardFilename,
  worldIdFromCard,
  entityIdOf,
  normalizeVolumeToken,
  volumeObjectId,
}
