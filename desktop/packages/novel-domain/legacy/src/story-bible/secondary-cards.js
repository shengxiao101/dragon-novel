/**
 * 主卡 / 副卡分层与副卡兼容调整（`secondary_cards.py` 的移植）。
 *
 * 分层
 * ----
 * - **主卡**（`card_tier: primary`，缺省即主卡）：本项目自建的角色、世界观、势力、
 *   情节对象，是唯一权威；
 * - **副卡**（`card_tier: secondary`）：从酒馆（SillyTavern）角色卡/世界卡导入的素材，
 *   属于"借用来的设定"，必须服从主卡。
 *
 * 三条不可违反的规则（本模块提供确定性检查，供校验、审计与兼容计划复用）：
 *
 * 1. **隔离**：主卡不得依赖副卡——主卡的 `depends_on` 里出现副卡 ID 即为违规；
 *    副卡的设定与世界观**不影响**主卡的角色与世界观构建。
 * 2. **冲突以主卡为准**：副卡与主卡冲突时改副卡，不改主卡。
 * 3. **主卡齐备后必须做一次兼容调整**：主卡角色（P2）与世界观（P3）都完成后，
 *    每张副卡都要跑一次兼容调整并留下 `secondary_compat` 记录；审计阶段再核一遍。
 *
 * 确定性：本模块只读文件内容与 frontmatter，不含随机与时钟；计划与摘要可复现。
 *
 * @module story-bible/secondary-cards
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, win32 } from 'node:path'

import { readTextIfExists } from '../lib/fsx.js'
import { digestJson, sha256Text } from '../lib/hashing.js'
import { jsonDumps, jsonText } from '../lib/json.js'
import { DERIVED_ROOT_PARTS } from '../lib/paths.js'
import { parseFrontmatter } from './contracts.js'
import { normalizeVolumeToken, SCOPE_GLOBAL, SCOPES } from './object-paths.js'
import { defaultCharacterCardsDirs, exploreTavernSources } from './character-cards.js'

// --------------------------------------------------------------------------
// 分层与采用状态常量
// --------------------------------------------------------------------------

export const CARD_TIER_KEY = 'card_tier'
export const COMPAT_KEY = 'secondary_compat'
export const PRIMARY = 'primary'
export const SECONDARY = 'secondary'
export const COMPAT_PENDING = 'pending'
export const COMPAT_ADJUSTED = 'adjusted'

/**
 * 副卡采用状态机（与 schema 的 `adoption.status` 同源）：
 * candidate → compatible → adopted，也可转为 excluded。
 * 自动拆分/导入的产物一律从 `candidate` 起步；**普通采用不强制晋升 primary**。
 */
export const ADOPTION_KEY = 'adoption'
export const ADOPTION_CANDIDATE = 'candidate'
export const ADOPTION_COMPATIBLE = 'compatible'
export const ADOPTION_ADOPTED = 'adopted'
export const ADOPTION_EXCLUDED = 'excluded'
export const ADOPTION_STATES = Object.freeze([
  ADOPTION_CANDIDATE, ADOPTION_COMPATIBLE, ADOPTION_ADOPTED, ADOPTION_EXCLUDED,
])

/** 本卷正式使用所需的采用状态。 */
export const ADOPTION_ACCEPTED = Object.freeze([ADOPTION_COMPATIBLE, ADOPTION_ADOPTED])

/** 兼容调整的门槛：主卡角色（P2）与世界观（P3）都完成之后才允许跑。 */
export const REQUIRED_PHASES = Object.freeze(['P2', 'P3'])

/** 兼容调整记录相对于 story-bible 的落点。 */
export const COMPAT_RECORD_PATH = '_meta/副卡兼容记录.json'

/** P0 最开头问作者的那个决定字段名。 */
export const IMPORT_DECISION_FIELD = '酒馆卡导入'
/** 决定取值：导入。 */
export const IMPORT_DECISION = 'imported'
/** 决定取值：不导入。 */
export const DECLINE_DECISION = 'declined'

/** 作者选择不导入副卡时，兼容调整阶段没有对象可做。 */
export const COMPAT_NOT_APPLICABLE = 'not_applicable'

/** 副卡隔离规则清单（逐字符照抄源实现，供计划与报表直接展示）。 */
export const ISOLATION_RULES = Object.freeze([
  '主卡不得依赖副卡：主卡的 depends_on 里不允许出现副卡 ID。',
  '副卡的设定与世界观不得影响主卡的角色与世界观构建。',
  '副卡与主卡冲突时一律改副卡：把副卡里的世界规则/身份/能力改写为与主卡兼容。',
  '副卡不得新增主卡未承认的世界规则；确实需要时先走变更管理把该规则升级为主卡。',
  '主卡角色与世界观都完成后，每张副卡必须跑一次兼容调整并留下记录。',
])

const WORLD_TYPES = new Set(['world-domain', 'terminology'])
const CHARACTER_TYPES = new Set(['character', 'faction'])

/** 副卡兼容计划不满足契约时抛出；`message` 与 Python `SecondaryCardError` 逐字符一致。 */
export class SecondaryCardError extends Error {
  /**
   * @param {string} message - 面向作者的中文原因。
   */
  constructor(message) {
    super(message)
    this.name = 'SecondaryCardError'
  }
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
 * Python `str.strip()` 的等价物。
 * @param {unknown} value - 任意值。
 * @returns {string} 去首尾空白后的文本。
 */
function stripped(value) {
  return typeof value === 'string' ? value.trim() : String(value ?? '').trim()
}

/**
 * 读文件文本（UTF-8，带 BOM 时剥掉）。
 *
 * 等价于 `textcache.read_source_text` 在**不在读取作用域内**的行为（直接读盘、
 * 返回不含 BOM 的文本）。文件不存在或不是有效 UTF-8 时抛错，由调用方按原有方式处理。
 *
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本。
 * @throws {Error} 文件缺失或不可解码时。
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

// --------------------------------------------------------------------------
// 分层判定
// --------------------------------------------------------------------------

/**
 * 返回 `primary` / `secondary`；未声明或非法一律按主卡处理（向后兼容）。
 * @param {Record<string, unknown>|null|undefined} metadata - frontmatter 元数据。
 * @returns {string} `primary` 或 `secondary`。
 */
export function cardTier(metadata) {
  const value = (metadata ?? {})[CARD_TIER_KEY]
  return typeof value === 'string' && value.trim().toLowerCase() === SECONDARY ? SECONDARY : PRIMARY
}

/**
 * 该对象是否为副卡。
 * @param {Record<string, unknown>|null|undefined} metadata - frontmatter 元数据。
 * @returns {boolean} 是副卡时为 true。
 */
export function isSecondary(metadata) {
  return cardTier(metadata) === SECONDARY
}

/**
 * 取第一个 `# ` 标题行作为标题，否则回退。
 * @param {string} text - 卡文件全文。
 * @param {string} fallback - 回退标题。
 * @returns {string} 标题。
 */
function titleOf(text, fallback) {
  for (const line of String(text).split(/\r\n|\r|\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('# ')) return trimmed.slice(2).trim()
  }
  return fallback
}

/**
 * 读 `depends_on` 列表（只保留非空字符串项）。
 * @param {Record<string, unknown>} metadata - frontmatter 元数据。
 * @returns {string[]} 依赖 ID 列表。
 */
function dependsOnOf(metadata) {
  const value = metadata.depends_on
  if (!Array.isArray(value)) return []
  return value.map((item) => stripped(item)).filter((item) => item !== '')
}

/**
 * 读 `secondary_compat.status`；缺失或空时回退 `pending`。
 * @param {Record<string, unknown>} metadata - frontmatter 元数据。
 * @returns {string} 兼容状态。
 */
function compatStatusOf(metadata) {
  const value = metadata[COMPAT_KEY]
  if (isMapping(value)) {
    const status = value.status
    if (typeof status === 'string' && status.trim()) return status.trim()
  }
  return COMPAT_PENDING
}

/**
 * 返回副卡采用状态；**缺省值按分层区分**，不是一刀切。
 *
 * - 主卡（`card_tier` 缺省即主卡）没有"本卷采用"这回事 → 缺省视为 `adopted`；
 * - 副卡缺省视为 `candidate`：导入/自动拆分的产物在取得本卷采用资格之前
 *   不得进入正式上下文（方案 4.3、T16、T35）。
 *
 * 这个区分很关键：把副卡缺省当 adopted，等于让"还没审过的素材"自动合格。
 *
 * @param {Record<string, unknown>|null|undefined} metadata - frontmatter 元数据。
 * @returns {string} 采用状态。
 */
export function adoptionStatus(metadata) {
  const value = (metadata ?? {})[ADOPTION_KEY]
  if (isMapping(value)) {
    const status = value.status
    if (typeof status === 'string' && ADOPTION_STATES.includes(status.trim())) return status.trim()
  }
  return isSecondary(metadata) ? ADOPTION_CANDIDATE : ADOPTION_ADOPTED
}

/**
 * 读对象声明的 `(scope, volume)`；未声明返回 `(null, null)`。
 * @param {Record<string, unknown>|null|undefined} metadata - frontmatter 元数据。
 * @returns {{0: string|null, 1: string|null}} `[scope, volume]` 二元组。
 */
export function declaredScope(metadata) {
  const scope = (metadata ?? {}).scope
  const normalizedScope = typeof scope === 'string' && SCOPES.includes(scope) ? scope : null
  return [normalizedScope, normalizeVolumeToken((metadata ?? {}).volume) ?? null]
}

/**
 * 对象是否**适用于**目标卷（作用域硬资格条件）。
 *
 * - 未声明作用域（旧卡）→ 视为全局，适用于任何卷（旧库不能被判死）；
 * - `scope: global` → 适用于任何卷；
 * - `scope: volume` → 必须声明卷号且与目标卷一致。
 *
 * @param {Record<string, unknown>|null|undefined} metadata - frontmatter 元数据。
 * @param {string|null|undefined} volume - 目标卷号。
 * @returns {{eligible: boolean, code: string|null, message: string}} 判定结果。
 */
export function objectScopeEligible(metadata, volume) {
  const result = { eligible: true, code: null, message: '' }
  if (volume === null || volume === undefined) return result
  const token = normalizeVolumeToken(volume)
  const [scope, declared] = declaredScope(metadata)
  if (scope === null) return result
  if (scope === SCOPE_GLOBAL) return result
  if (declared === null) {
    return {
      eligible: false,
      code: 'VOLUME_METADATA_MISMATCH',
      message: '对象声明为按卷管理却没有卷号；缺卷声明不能按目标卷放行',
    }
  }
  if (declared !== token) {
    return {
      eligible: false,
      code: 'VOLUME_METADATA_MISMATCH',
      message: `对象属于 ${declared}，不能用于 ${token}`,
    }
  }
  return result
}

// --------------------------------------------------------------------------
// 全库扫描（一次扫描，多层复用）
// --------------------------------------------------------------------------

/**
 * 判断相对路径是否落在扫描排除的顶层目录下（`_meta` / `_sources` / 派生根）。
 * @param {string} relativePath - story-bible 相对路径（`/` 分隔）。
 * @returns {boolean} 应排除时为 true。
 */
function isExcludedPath(relativePath) {
  const first = relativePath.split('/')[0] ?? ''
  if (first === '_meta' || first === '_sources') return true
  return DERIVED_ROOT_PARTS.has(first)
}

/**
 * 递归列出目录下所有 `*.md` 文件，按 POSIX 相对路径的码点序排序。
 * @param {string} root - 根目录。
 * @returns {string[]} 绝对路径列表（排序后）。
 */
function listMarkdownFiles(root) {
  const found = []
  const walk = (current) => {
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        found.push(full)
      }
    }
  }
  walk(root)
  return found.sort((left, right) => {
    const a = relative(root, left).split('\\').join('/').toLowerCase()
    const b = relative(root, right).split('\\').join('/').toLowerCase()
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/**
 * 列出 Story Bible 里的全部对象卡（按路径确定性排序），带分层与兼容状态。
 *
 * 无 frontmatter 或 frontmatter 有诊断的卡片会被跳过；`id` 缺失或空白的也跳过。
 * 每张卡附带 `text`（全文），供冲突检测与审计复用。
 *
 * @param {string} root - story-bible 目录。
 * @returns {Array<{id: string, type: string, status: string, tier: string, compat_status: string,
 *   adoption: string, scope: string|null, volume: string|null, title: string, path: string,
 *   depends_on: string[], text: string}>} 卡片清单。
 */
export function listCards(root) {
  const base = resolve(root)
  const cards = []
  if (!existsSync(base) || !statSync(base).isDirectory()) return cards
  for (const path of listMarkdownFiles(base)) {
    const relativePath = relative(base, path).split('\\').join('/')
    if (isExcludedPath(relativePath)) continue
    let text
    try {
      text = readSourceText(path)
    } catch {
      continue
    }
    const [metadata, issues] = parseFrontmatter(text)
    if (issues.length > 0 || !isMapping(metadata)) continue
    const identifier = metadata.id
    if (typeof identifier !== 'string' || !identifier.trim()) continue
    const [scope, volume] = declaredScope(metadata)
    cards.push({
      id: identifier.trim(),
      type: stripped(metadata.type ?? ''),
      status: stripped(metadata.status ?? ''),
      tier: cardTier(metadata),
      compat_status: compatStatusOf(metadata),
      adoption: adoptionStatus(metadata),
      scope,
      volume,
      title: titleOf(text, stemOf(relativePath)),
      path: relativePath,
      depends_on: dependsOnOf(metadata),
      text,
    })
  }
  return cards
}

/**
 * 取 POSIX 相对路径的末段并去扩展名（Python `Path(...).stem`）。
 * @param {string} relativePath - 相对路径。
 * @returns {string} 主干。
 */
function stemOf(relativePath) {
  const base = basename(relativePath)
  const index = base.lastIndexOf('.')
  return index <= 0 ? base : base.slice(0, index)
}

/**
 * 只取主卡。
 * @param {string} root - story-bible 目录。
 * @returns {ReturnType<typeof listCards>} 主卡清单。
 */
export function primaryCards(root) {
  return listCards(root).filter((card) => card.tier === PRIMARY)
}

/**
 * 只取副卡。
 * @param {string} root - story-bible 目录。
 * @returns {ReturnType<typeof listCards>} 副卡清单。
 */
export function secondaryCards(root) {
  return listCards(root).filter((card) => card.tier === SECONDARY)
}

/**
 * 按已扫描出的卡片清单算隔离违规（不再重扫库）。
 *
 * 原先 `isolation_violations` / `primary_cards` / `secondary_cards` 各扫一次全库，
 * 一次兼容计划要读 3 遍、一次审计要读 2 遍；现在入口处扫一次，往下传清单。
 *
 * @param {Iterable<object>} cards - 已扫描的卡片清单。
 * @returns {Array<{path: string, id: string, dependency: string, message: string}>} 违规列表。
 */
export function isolationViolationsOf(cards) {
  const items = [...cards]
  const secondaryIds = new Set(items.filter((card) => card.tier === SECONDARY).map((card) => card.id))
  const violations = []
  for (const card of items) {
    if (card.tier !== PRIMARY) continue
    for (const dependency of card.depends_on) {
      if (!secondaryIds.has(dependency)) continue
      violations.push({
        path: card.path,
        id: card.id,
        dependency,
        message: `主卡 ${card.id} 依赖副卡 ${dependency}；副卡不得进入主卡的依赖链`,
      })
    }
  }
  return violations.sort((left, right) => {
    const a = left.path.toLowerCase()
    const b = right.path.toLowerCase()
    if (a !== b) return a < b ? -1 : 1
    return left.dependency < right.dependency ? -1 : left.dependency > right.dependency ? 1 : 0
  })
}

/**
 * 主卡依赖副卡 = 隔离违规。
 * @param {string} root - story-bible 目录。
 * @returns {Array<{path: string, id: string, dependency: string, message: string}>} 违规列表。
 */
export function isolationViolations(root) {
  return isolationViolationsOf(listCards(root))
}

/**
 * 列出待导入的酒馆卡文件名（只扫顶层，确定性排序）。
 * @param {Iterable<string>} directories - 卡目录列表。
 * @returns {string[]} 去重并排序后的文件名。
 */
export function tavernCardFiles(directories) {
  const found = []
  for (const directory of directories) {
    const base = resolve(directory)
    if (!existsSync(base) || !statSync(base).isDirectory()) continue
    for (const name of readdirSync(base).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0))) {
      const full = join(base, name)
      if (!statSync(full).isFile()) continue
      const suffix = suffixOf(name).toLowerCase()
      if (suffix === '.json' || suffix === '.png') found.push(name)
    }
  }
  return [...new Set(found)].sort((a, b) => {
    const x = a.toLowerCase()
    const y = b.toLowerCase()
    if (x !== y) return x < y ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
  })
}

/**
 * 取小写扩展名（含前导点）。
 * @param {string} name - 文件名。
 * @returns {string} 扩展名，或无扩展名时为空串。
 */
function suffixOf(name) {
  const index = name.lastIndexOf('.')
  return index <= 0 ? '' : name.slice(index)
}

/**
 * 确定性冲突信号（不猜语义，只报可核对的重叠与状态问题）。
 * @param {Record<string, any>} card - `listCards` 产出的卡片。
 * @param {Array<Record<string, any>>} primaries - 比较基线（本卷有效主卡）。
 * @returns {string[]} 冲突说明列表。
 */
function conflictsOf(card, primaries) {
  const findings = []
  if (card.compat_status !== COMPAT_ADJUSTED) {
    findings.push('尚未做过兼容调整（secondary_compat.status != adjusted）')
  }
  if (card.status === 'confirmed') {
    findings.push('副卡仍是 confirmed；兼容调整完成前必须回落为 draft')
  }
  const text = String(card.text ?? '')
  const primaryTitles = new Set(
    primaries.map((item) => String(item.title)).filter((title) => title.length >= 2),
  )
  const overlaps = [...primaryTitles].filter((title) => title && text.includes(title)).sort()
  for (const title of overlaps.slice(0, 10)) {
    findings.push(`正文出现主卡对象标题「${title}」，需对齐主卡口径而不是另立一套`)
  }
  const primaryIds = new Set(primaries.map((item) => String(item.id)))
  // 只取字符串元素：`depends_on: [{a: 1}]` 这种写法（内联映射被解析器保留成对象）
  // 放进集合会抛类型错误，整个副卡检查裸崩。
  // 这类写法由结构校验去报 DEPENDENCY_TYPE_INVALID，这里只需要不炸。
  let declared = card.depends_on ?? []
  if (!Array.isArray(declared)) declared = []
  const unknown = [...new Set(declared.filter((item) => typeof item === 'string' && item !== ''))]
    .filter((item) => !primaryIds.has(item))
    .sort()
  for (const dependency of unknown.slice(0, 10)) {
    findings.push(`依赖 ${dependency} 不在主卡清单里；副卡只能依赖主卡或同层副卡`)
  }
  return findings
}

// --------------------------------------------------------------------------
// 导入状态（重算，不信任自报字段）
// --------------------------------------------------------------------------

/**
 * 读 `_meta/建库进度.json` 里 P0 的酒馆卡导入决定（未表态返回 null）。
 *
 * 进度文件可能缺失、坏掉或结构非法——一律按"未表态"处理，不抛错。
 *
 * @param {string} storyBible - story-bible 目录。
 * @returns {string|null} `imported` / `declined`，或 null。
 */
export function stateDecision(storyBible) {
  const progress = join(resolve(storyBible), '_meta', '建库进度.json')
  let data
  try {
    data = JSON.parse(readSourceText(progress))
  } catch {
    return null
  }
  if (!isMapping(data)) return null
  const phases = data.phases
  if (!isMapping(phases)) return null
  const entry = phases.P0
  if (!isMapping(entry)) return null
  const tavern = entry.tavern_cards
  if (isMapping(tavern)) {
    const value = tavern.decision
    if (typeof value === 'string' && [IMPORT_DECISION, DECLINE_DECISION].includes(value.trim())) {
      return value.trim()
    }
  }
  return null
}

/**
 * 读一个"应当是数组"的状态字段，把**三态分开**。
 *
 * `undefined` / `null` 是"没有这项证据"（合法），数组是证据本身，其余类型是**坏数据**。
 * 旧写法 `...(payload.reasons ?? [])` 把第三类混进了第一类：数字抛
 * `TypeError: … is not iterable`（整条 P0 路径裸崩），字符串被逐字符展开成一串
 * 单字母路径。两者都不留痕迹，所以这里必须把"坏数据"单独标出来。
 *
 * @param {unknown} value - 状态文件里的字段值。
 * @param {string} name - 字段名（用于诊断文案）。
 * @returns {{items: unknown[], malformed: boolean, name: string}} 归一结果。
 */
function asArrayField(value, name) {
  if (value === undefined || value === null) return { items: [], malformed: false, name }
  if (Array.isArray(value)) return { items: value, malformed: false, name }
  return { items: [], malformed: true, name }
}

/**
 * 重算导入批次状态（**读文件系统**，不信任自报字段）。
 *
 * 为什么不能再用 `"imported": bool(secondary)`：任意一张旧副卡都能让 P0 认为
 * "本批次已经处理"，于是新来源的未处置片段永远不会被发现（方案 2.7）。
 *
 * 这里逐个读 `_meta/导入批次/<batch>/导入状态.json`，并且**重新核对**：
 *
 * 1. 状态文件自身声明 complete；
 * 2. 它列出的对象文件确实存在；
 * 3. 引入该批次的来源摘要没有变化（新来源版本会推出新批次，旧 complete 不能代表它）。
 *
 * @param {string} storyBible - story-bible 目录。
 * @returns {{batches: object[], complete_batches: string[], blocked_batches: string[],
 *   complete: boolean, problems: string[]}} 批次状态报表。
 */
export function tavernBatchStatus(storyBible) {
  const base = resolve(storyBible)
  const batchDir = join(base, '_meta', '导入批次')
  const report = { batches: [], complete_batches: [], blocked_batches: [], complete: false, problems: [] }
  if (!existsSync(batchDir) || !statSync(batchDir).isDirectory()) return report
  const entries = readdirSync(batchDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(batchDir, entry.name))
    .sort()
  for (const entry of entries) {
    const batchId = basename(entry)
    const statusPath = join(entry, '导入状态.json')
    if (!existsSync(statusPath) || !statSync(statusPath).isFile()) {
      report.batches.push({
        batch_id: batchId, status: 'missing-status', complete: false, path: toPosix(entry),
      })
      report.problems.push(`${batchId}：没有 导入状态.json，批次状态不可判定`)
      continue
    }
    let payload
    try {
      payload = JSON.parse(readSourceText(statusPath))
    } catch (error) {
      report.batches.push({
        batch_id: batchId, status: 'unreadable', complete: false, path: toPosix(statusPath),
      })
      report.problems.push(`${batchId}：状态文件无法读取（${error.name ?? 'Error'}）`)
      continue
    }
    if (!isMapping(payload)) {
      report.batches.push({
        batch_id: batchId, status: 'invalid', complete: false, path: toPosix(statusPath),
      })
      report.problems.push(`${batchId}：状态文件顶层必须是对象`)
      continue
    }
    const declared = String(payload.status ?? '')
    // 状态文件是**手写或半手写**的 JSON：字段类型不能假定。旧写法直接 `[...(x ?? [])]`，
    // 于是 `"reasons": 5` 抛 `TypeError: 5 is not iterable`（整条 P0 导入状态路径裸崩，
    // 连"批次状态不可判定"都报不出来），`"written": "volumes/1.md"` 则被逐字符展开成
    // 一串单字母路径，把一批产物全判成丢失。两类都改为**显式记账**：类型不对时按空处理、
    // 记一条 `malformed`、并把批次判为未完成（失败关闭）。
    const reasonsField = asArrayField(payload.reasons, 'reasons')
    const missingField = asArrayField(payload.missing, 'missing')
    const mismatchedField = asArrayField(payload.mismatched, 'mismatched')
    const writtenField = asArrayField(payload.written, 'written')
    const objectsField = asArrayField(payload.objects, 'objects')
    const malformed = [
      reasonsField, missingField, mismatchedField, writtenField, objectsField,
    ].filter((field) => field.malformed).map((field) => field.name)
    const reasons = [...reasonsField.items]
    const missing = missingField.items.map((item) => String(item))
    const mismatched = mismatchedField.items.map((item) => String(item))
    const absent = []
    // 路径解析不出来（含绝对路径、上跳、盘符、NTFS 流名）时不能当作"产物还在"：
    // 那种写法指向的位置根本不是本批次写的产物，必须按未完成记账而不是静默跳过。
    const unresolvable = []
    // 状态里的 `written` 是路径：逐个确认它真的还在（T25：删掉一张产物后
    // 批次不能再算完成）。`objects` 只是对象 ID，不能当路径用。
    for (const relative of writtenField.items) {
      const path = resolveBatchRelative(base, String(relative))
      if (path === null) {
        unresolvable.push(String(relative))
        continue
      }
      if (!(existsSync(path) && statSync(path).isFile())) absent.push(String(relative))
    }
    if (malformed.length > 0) {
      report.problems.push(
        `${batchId}：状态文件字段类型非法（${malformed.join('、')} 必须是数组），`
        + '不能按"没有证据"当作通过',
      )
    }
    if (unresolvable.length > 0) {
      report.problems.push(
        `${batchId}：状态里的产物路径无法解析（${unresolvable.slice(0, 3).join('、')}），`
        + '批次状态不可判定',
      )
    }
    const complete = declared === 'complete' && missing.length === 0 && mismatched.length === 0
      && absent.length === 0 && malformed.length === 0 && unresolvable.length === 0
    const record = {
      batch_id: batchId,
      status: declared || 'unknown',
      complete,
      volume: payload.volume,
      source_id: payload.source_id,
      source_digest: payload.source_digest,
      objects: [...objectsField.items],
      path: toPosix(statusPath),
      reasons,
      missing,
      mismatched,
      absent,
      malformed,
      unresolvable,
    }
    report.batches.push(record)
    if (complete) {
      report.complete_batches.push(batchId)
    } else {
      report.blocked_batches.push(batchId)
      const detail = reasons.slice(0, 2).join('；') || '缺少完整证据'
      report.problems.push(`${batchId}：批次未完成（${declared || '未声明'}；${detail}）`)
    }
  }
  report.complete = report.complete_batches.length > 0
  return report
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
 * 把状态里记录的路径解析成实际路径（两种写法都支持，但只有一种解释）。
 *
 * 与 `tavern_extraction.resolve_expected_path` 同一口径：**不把前缀写死成
 * `story-bible`**，目录改名后仍要能定位到产物，否则"删掉产物会被发现"这条检查
 * 会在改名的库上完全失效（它会把所有产物都判成不存在）。
 *
 * 边界：这个函数**自己拼路径**（`join(dirname(base), cleaned)`），所以必须自己拒绝
 * 不可能属于本批次目标的写法——绝对路径 / 盘符 / `..` 上跳 / NTFS 流名 / 尾点尾空格。
 * 少了这道门，`"written": ["../../../别处.md"]` 会让存在性核对去查库外的文件：那个文件
 * 在，于是"产物还在"成立，而本批次真正该在的产物早已被删——一条指向库外的路径就能让
 * T25 的复核整条失效。不可解析时返回 `null`，由调用方按"不可判定"记账（**不是**"没问题"）。
 *
 * @param {string} storyBible - story-bible 目录。
 * @param {string} relativePath - 状态文件里记录的路径。
 * @returns {string|null} 解析出的绝对路径；记录为空或写法不安全时返回 null。
 */
export function resolveBatchRelative(storyBible, relativePath) {
  const base = resolve(storyBible)
  const cleaned = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!cleaned) return null
  if (!isSafeRecordedRelativePath(cleaned)) return null
  const name = basename(base)
  if (cleaned === name || cleaned.startsWith(`${name}/`)) return join(dirname(base), cleaned)
  const candidate = join(dirname(base), cleaned)
  if (existsSync(candidate)) return candidate
  return join(base, cleaned)
}

/**
 * 状态文件里记录的相对路径是否是**可安全拼接**的写法。
 *
 * 与 `lib/paths.js::isSafeRelativePath` 同一组规则，但这里只需要"能不能拼"这一半：
 * 目标必须是非空、无盘符、无上跳、无 Windows 专有写法的相对路径。复用同一个判定而不是
 * 再写一套正则，是因为按模块各自维护的排除表在本仓库已经漂移过一次（见 `DERIVED_ROOT_PARTS`）。
 *
 * @param {string} cleaned - 已去首尾分隔符、`/` 分隔的路径文本。
 * @returns {boolean} 可以安全拼接时为 true。
 */
function isSafeRecordedRelativePath(cleaned) {
  if (cleaned.includes(':')) return false
  if (win32.isAbsolute(cleaned) || cleaned.startsWith('//')) return false
  return cleaned.split('/').every((part) => part !== '' && part !== '.' && part !== '..'
    && !/[ .]$/.test(part))
}

/**
 * P0 用的酒馆卡素材状态：待导入的卡文件、已导入副卡、作者是否已表态。
 *
 * `storyBible` 是 story-bible 目录；`project_root` 缺省取它的父目录
 * （项目约定：story-bible 位于 `<项目根>/story-bible/`）。
 * `directories` 显式指定要扫描的卡目录时优先使用（CLI 的 `--cards-dir`、
 * 测试夹具都走这条路）。
 *
 * `decision` 读自 `_meta/建库进度.json` 的 `phases.P0.tavern_cards.decision`：
 * P0 会**先问作者**是否导入，答过之后就不再重复问。
 *
 * @param {string} storyBible - story-bible 目录。
 * @param {{project_root?: string|null, directories?: Iterable<string>|null}} [options] - 可选参数。
 * @returns {Record<string, unknown>} 状态对象（键名照抄源实现，含 `sources` / `non_sources` /
 *   `source_conflicts` / `batch` 等）。
 */
export function tavernImportState(storyBible, options = {}) {
  const base = resolve(storyBible)
  const root = options.project_root === null || options.project_root === undefined
    ? dirname(base)
    : resolve(options.project_root)
  let dirs
  if (options.directories !== null && options.directories !== undefined) {
    dirs = [...options.directories].map((item) => resolve(item))
  } else {
    try {
      dirs = defaultCharacterCardsDirs(root).map((item) => resolve(item))
    } catch {
      // noqa: BLE001 - 卡目录探测失败不能阻断建库
      dirs = []
    }
  }
  const files = tavernCardFiles(dirs)
  const cards = listCards(base)
  const secondary = cards.filter((card) => card.tier === SECONDARY)
  const worldSecondary = secondary.filter((card) => WORLD_TYPES.has(card.type))
  // 批次状态**重算**：不能拿"库里有任意一张副卡"当"本次导入已完成"（方案 2.7、T25）。
  const batch = tavernBatchStatus(base)
  let discovery = { sources: [], non_sources: [], conflicts: [] }
  try {
    discovery = exploreTavernSources(dirs)
  } catch {
    // noqa: BLE001 - 发现失败不能阻断建库；如实留空
    discovery = { sources: [], non_sources: [], conflicts: [], error: true }
  }

  const decision = stateDecision(base)
  return {
    card_dirs: dirs.map((path) => toPosix(path)),
    card_files: files,
    card_count: files.length,
    secondary_count: secondary.length,
    secondary_world_count: worldSecondary.length,
    pending_compat: secondary.filter((card) => card.compat_status !== COMPAT_ADJUSTED).map((card) => card.id),
    imported: batch.complete,
    import_complete: batch.complete,
    import_batches: batch.batches,
    import_problems: batch.problems,
    batch,
    sources: discovery.sources,
    non_sources: discovery.non_sources,
    source_conflicts: discovery.conflicts,
    decision,
  }
}

/**
 * P0 最开头要问作者的那个问题；已导入完成或已表态时返回 null。
 *
 * 这是**询问**而不是硬阻塞：作者可以选择不导入，选择会被记进 `_meta/建库进度.json`，
 * 之后不再重复问。
 *
 * @param {Record<string, unknown>} state - {@link tavernImportState} 的返回值。
 * @returns {Record<string, unknown>|null} 问题对象，或 null。
 */
export function p0ImportQuestion(state) {
  if (state.import_complete || state.decision) return null
  if (!state.card_count) return null
  const count = Number(state.card_count ?? 0)
  const usable = (state.sources ?? []).length || count
  return {
    field: IMPORT_DECISION_FIELD,
    question:
      `发现在酒馆兼容卡目录里有 ${count} 个候选文件（${usable} 张可识别的角色卡），`
      + '现在把它们导入为本项目的**副卡**吗？'
      + '（一张卡是来源容器：里面的人物、世界规则、地点与情节会被拆成各自的对象）',
    impact: '决定 P0 阶段是否先建立副卡素材层；副卡用于后续兼容调整，不进入主卡依赖链。',
    options: [
      '导入：先运行 import_tavern_cards.py --material 取待拆分材料包，'
      + '由本会话完成语义拆分后再落盘（推荐）',
      '不导入：暂不导入，直接开始 P0 共创',
    ],
    command: 'python novel-setting-skill/scripts/import_tavern_cards.py . --material --json',
    blocked_outputs: [],
  }
}

/**
 * 作者答了"导入"但批次还没通过复核时的阻塞理由（答"不导入"则不再拦）。
 *
 * 阻塞条件是**批次复核结果**，不是"库里有副卡"：一张旧副卡不能让这一步通过
 * （方案 2.7、T25）。恢复提示也只指向同一个入口。
 *
 * @param {Record<string, unknown>} state - {@link tavernImportState} 的返回值。
 * @returns {string|null} 阻塞理由，或 null。
 */
export function importNotDoneBlocker(state) {
  if (state.decision !== IMPORT_DECISION || state.import_complete) return null
  const problems = [...(state.import_problems ?? [])].map((item) => String(item))
  const detail = problems.length > 0 ? problems.slice(0, 3).join('；') + '。' : ''
  return (
    '已选择导入酒馆卡，但还没有复核通过的导入批次。' + detail +
    '流程：① `python novel-setting-skill/scripts/import_tavern_cards.py . --material --json` '
    + '取待拆分材料包 → ② 由本会话的模型完成语义拆分（人物聚合、类型归类、覆盖处置）→ '
    + '③ 用 `--extraction <拆分清单.json>` 生成写集计划，确认后加 `--execute`。'
    + '『导入完成』由执行器写完并复核后写出，不能凭『发现了一张副卡』判定。'
  )
}

// --------------------------------------------------------------------------
// 兼容调整计划
// --------------------------------------------------------------------------

/**
 * 记录本次兼容比较的**作用域**：不写出来，作者就无法判断基线是不是别卷的主卡。
 * @param {string|null} volume - 调用方请求的卷号。
 * @param {string|null} token - 规范化卷号。
 * @param {Array<Record<string, unknown>>} outOfScope - 被排除的主卡。
 * @returns {Record<string, unknown>} 作用域说明。
 */
function compatScope(volume, token, outOfScope) {
  return {
    volume: token,
    requested: volume,
    filtered: token !== null,
    out_of_scope_primary: outOfScope,
    note: token !== null
      ? '本次只在目标卷的主对象与全局对象之间比较'
      : '未指定卷：按全库主卡比较（旧库兼容行为）',
  }
}

/**
 * 生成副卡兼容调整计划（只读）。
 *
 * `completed_phases` 由调用方传入 `_meta/建库进度.json` 里已完成的主卡阶段；
 * 主卡角色（P2）与世界观（P3）都完成之前，计划为 `blocked`——这是刻意的：
 * 主卡还没成型时"兼容调整"没有可对齐的对象。
 *
 * `volume` 给出时按**卷过滤比较基线**：只把"本卷有效主对象 + 全局对象"作为对齐依据，
 * 别卷的主对象不会混进来当基线（方案 5 第 1 条）。缺省保持旧行为（全库比较），
 * 因为旧库没有卷声明，硬性过滤会把它们的全部对象判成"不在范围内"。
 *
 * @param {string} root - story-bible 目录。
 * @param {{completed_phases?: Iterable<string>, volume?: string|null}} [options] - 可选参数。
 * @returns {Record<string, unknown>} 兼容计划（含 `plan_digest` 之外的字段）。
 */
export function buildCompatPlan(root, options = {}) {
  const base = resolve(root)
  const done = new Set([...options.completed_phases ?? []].map((item) => stripped(item)))
  const missing = REQUIRED_PHASES.filter((phase) => !done.has(phase))

  const cards = listCards(base)
  const primaries = cards.filter((card) => card.tier === PRIMARY)
  const secondaries = cards.filter((card) => card.tier === SECONDARY)
  const volume = options.volume ?? null
  const token = volume !== null && volume !== undefined ? normalizeVolumeToken(volume) ?? null : null
  let scopedPrimaries
  let scopedSecondaries
  let outOfScope
  if (token !== null) {
    scopedPrimaries = primaries.filter(
      (card) => objectScopeEligible({ scope: card.scope, volume: card.volume }, token).eligible,
    )
    const kept = new Set(scopedPrimaries)
    outOfScope = primaries
      .filter((card) => !kept.has(card))
      .map((card) => ({ id: card.id, volume: card.volume, path: card.path }))
    scopedSecondaries = secondaries.filter(
      (card) => objectScopeEligible({ scope: card.scope, volume: card.volume }, token).eligible,
    )
  } else {
    scopedPrimaries = primaries
    scopedSecondaries = secondaries
    outOfScope = []
  }
  const primaryRefs = scopedPrimaries
    .filter((card) => WORLD_TYPES.has(card.type) || CHARACTER_TYPES.has(card.type))
    .map((card) => ({ id: card.id, type: card.type, title: card.title }))
  const entries = []
  for (const card of scopedSecondaries) {
    const kind = WORLD_TYPES.has(card.type)
      ? 'world'
      : CHARACTER_TYPES.has(card.type) ? 'character' : 'other'
    const against = primaryRefs
      .filter((item) => WORLD_TYPES.has(item.type) === (kind === 'world'))
      .slice(0, 20)
      .map((item) => item.id)
    const adjustments = [
      '以主卡为唯一权威：把本副卡里与主卡冲突的世界规则 / 身份 / 能力改写为兼容版本。',
      '保留副卡的角色个性、玩法与题材趣味，只替换与主卡矛盾的部分。',
      '不得新增主卡未承认的世界规则；需要时先把它升级为主卡。',
      `完成后在 frontmatter 写入 ${COMPAT_KEY}: {status: adjusted, against: [...], adjusted_at: <日期>}。`,
      `本卷采用要另记：adoption: {status: adopted, volume: ${token ?? '<卷号>'}, `
      + 'against: [...], evidence: <依据>}}——兼容 ≠ 采用，采用后**不强制**晋升主卡。',
    ]
    entries.push({
      id: card.id,
      type: card.type,
      kind,
      title: card.title,
      status: card.status,
      path: card.path,
      compat_status: card.compat_status,
      adoption: card.adoption,
      scope: card.scope,
      volume: card.volume,
      against,
      conflicts: conflictsOf(card, scopedPrimaries),
      required_adjustments: adjustments,
    })
  }

  const violations = isolationViolationsOf(cards)
  const blocking = []
  const declined = stateDecision(base) === DECLINE_DECISION
  if (missing.length > 0) {
    blocking.push('主卡尚未齐备，不能做兼容调整：缺少已完成阶段 ' + missing.join('、'))
  }
  if (scopedSecondaries.length === 0 && declined) {
    // 作者明确选择不导入副卡：本阶段没有对象，不是错误。
    return {
      version: 1,
      mode: 'secondary-card-compat',
      root: toPosix(base),
      status: COMPAT_NOT_APPLICABLE,
      blocking_reasons: [],
      gate: { required_phases: [...REQUIRED_PHASES], completed: [...done].sort(), ready: missing.length === 0 },
      scope: compatScope(volume, token, outOfScope),
      rules: [...ISOLATION_RULES],
      primary: { count: scopedPrimaries.length, references: primaryRefs },
      secondary: [],
      isolation_violations: [],
      record_path: COMPAT_RECORD_PATH,
      safe_to_execute: false,
      approval_required: false,
      notes: '作者已选择不导入酒馆副卡，本阶段无可执行对象。',
    }
  }
  if (scopedSecondaries.length === 0) {
    blocking.push('没有副卡：先在 P0 决定是否运行 import_tavern_cards.py 导入酒馆角色卡/世界卡')
  }
  if (violations.length > 0) {
    blocking.push(`存在 ${violations.length} 处隔离违规（主卡依赖了副卡），必须先解开`)
  }

  return {
    version: 1,
    mode: 'secondary-card-compat',
    root: toPosix(base),
    status: blocking.length > 0 ? 'blocked' : 'review',
    blocking_reasons: blocking,
    gate: { required_phases: [...REQUIRED_PHASES], completed: [...done].sort(), ready: missing.length === 0 },
    scope: compatScope(volume, token, outOfScope),
    rules: [...ISOLATION_RULES],
    primary: { count: scopedPrimaries.length, references: primaryRefs },
    secondary: entries,
    isolation_violations: violations,
    record_path: COMPAT_RECORD_PATH,
    safe_to_execute: false,
    approval_required: true,
    notes: '只读计划；调整由共创会话执行，结论经作者确认后落为 pending 变更计划。',
  }
}

// --------------------------------------------------------------------------
// 本卷采用资格
// --------------------------------------------------------------------------

/**
 * 某对象是否**取得了本卷正式使用资格**；返回 `{ok, code, message, card}`。
 *
 * 这是 T16 / T35 的判定落点：
 *
 * - 主卡：默认合格（`card_tier` 缺省即主卡），但仍受卷作用域约束；
 * - 副卡：必须 `adoption.status` 属于 `compatible`/`adopted` **且**卷号对得上；
 * - `candidate`（未采用）→ `SECONDARY_NOT_ADOPTED`：即使关键词命中、`always_on`
 *   或显式 ID 引用，也**不得**进入正式事实上下文；
 * - `excluded` → `SECONDARY_EXCLUDED`。
 *
 * 兼容校验**不等于**采用：跑过 `sync_secondary_cards.py` 只说明"检查过冲突"，
 * 本卷要用它还必须留下采用记录。
 *
 * @param {string} root - story-bible 目录。
 * @param {string} objectId - 对象 ID。
 * @param {{volume?: string|null}} [options] - 目标卷号。
 * @returns {{ok: boolean, code: string|null, message: string, card: Record<string, unknown>|null}} 判定结果。
 */
export function adoptionEligible(root, objectId, options = {}) {
  const volume = options.volume ?? null
  const result = { ok: false, code: null, message: '', card: null }
  if (typeof objectId !== 'string' || !objectId.trim()) {
    return { ...result, code: 'ADOPTION_INVALID', message: '对象 ID 必须是非空字符串' }
  }
  const wanted = objectId.trim()
  // 同一个 ID 可能对应**多张**卡：按卷重建的副卡本来就是"同一角色每卷一份"，
  // `narrative.js` 的 `NARRATIVE_ID_DUPLICATE` 也只是 warning，不是错误。
  // 旧写法 `listCards(root).find(...)` 取的是**路径序第一张**，于是本卷的那张被别卷的
  // 那张挡住：结论算在别卷的卡上，`VOLUME_METADATA_MISMATCH` 指向的也是别卷的文件——
  // 报出来的 code 与 path 都是错的，作者照着改永远改不对。先在本卷内挑合格的那张，
  // 一张都不合格才退回第一张（那时的卷号不符才是真的）。
  const matches = listCards(root).filter((item) => item.id === wanted)
  if (matches.length === 0) {
    return { ...result, code: 'ADOPTION_INVALID', message: `找不到对象：${wanted}` }
  }
  const card = (volume === null || volume === undefined)
    ? matches[0]
    : matches.find((item) => objectScopeEligible(
      { scope: item.scope, volume: item.volume }, volume,
    ).eligible) ?? matches[0]
  result.card = { id: card.id, path: card.path, tier: card.tier, adoption: card.adoption, volume: card.volume }
  if (card.status === 'deprecated') {
    return { ...result, code: 'ADOPTION_INVALID', message: `对象已弃用：${wanted}` }
  }
  const scopeVerdict = objectScopeEligible({ scope: card.scope, volume: card.volume }, volume)
  if (!scopeVerdict.eligible) {
    return { ...result, code: scopeVerdict.code, message: scopeVerdict.message }
  }
  if (card.tier !== SECONDARY) {
    return { ...result, ok: true, message: '主卡：本项目自建，具备权威资格' }
  }
  const status = card.adoption
  if (status === ADOPTION_EXCLUDED) {
    return { ...result, code: 'SECONDARY_EXCLUDED', message: `副卡 ${wanted} 在本卷被标记为 excluded，不得使用` }
  }
  if (!ADOPTION_ACCEPTED.includes(status)) {
    return {
      ...result,
      code: 'SECONDARY_NOT_ADOPTED',
      message: `副卡 ${wanted} 的采用状态是 ${status}：兼容校验不等于作者采用。`
        + `请先写入 adoption: {status: adopted, volume: ${volume ?? '<卷号>'}, `
        + 'against: [...], evidence: <依据>}}；普通采用**不要求**晋升 primary',
    }
  }
  return { ...result, ok: true, message: '' }
}

/**
 * 解析本卷的 `usage_refs`（卷纲/章节计划实际使用的对象）。
 *
 * 方案 4.3.5 规定：`usage_refs` **不能**交给通用依赖展开直接加载——它必须先验证
 * 本卷采用资格与冲突规则。这里就是那道门：不合格的引用被逐个报出来，而不是被静默
 * 注入上下文。
 *
 * 注意它与 `depends_on` 的分工：`depends_on` 里的 primary→secondary 仍然禁止
 * （副卡不得成为主设定成立的前提），而 `usage_refs` 允许引用**已取得本卷采用资格**
 * 的副卡，且不改变主卡的权威定义。
 *
 * @param {string} root - story-bible 目录。
 * @param {Iterable<string>} refs - 引用 ID 列表。
 * @param {{volume?: string|null}} [options] - 目标卷号。
 * @returns {{volume: string|null, resolved: object[], rejected: object[], ok: boolean}} 解析结果。
 */
export function resolveUsageRefs(root, refs, options = {}) {
  const volume = options.volume ?? null
  const resolved = []
  const rejected = []
  for (const ref of refs) {
    const verdict = adoptionEligible(root, String(ref), { volume })
    const item = { id: String(ref), code: verdict.code, message: verdict.message }
    if (verdict.ok) {
      item.card = verdict.card
      resolved.push(item)
    } else {
      rejected.push(item)
    }
  }
  return {
    volume: volume !== null && volume !== undefined ? normalizeVolumeToken(volume) ?? null : null,
    resolved,
    rejected,
    ok: rejected.length === 0,
  }
}

/**
 * 兼容计划的稳定摘要（剥离 `plan_digest` 后固定键序 JSON 的 sha256）。
 * @param {Record<string, unknown>} plan - 兼容计划。
 * @returns {string} 小写十六进制摘要。
 */
export function compatPlanDigest(plan) {
  const unsigned = {}
  for (const [key, value] of Object.entries(plan)) {
    if (key === 'plan_digest') continue
    unsigned[key] = value
  }
  return digestJson(unsigned)
}

// --------------------------------------------------------------------------
// 兼容结论 → 已渲染的写集内容
//
// 执行器（`plan-execution.js`）的动作集只有 `write-file` / `merge-json` /
// `append-generation-record` / `update-progress` / `finalize-import`，并且写明了它的契约：
// 「需要写正文卡的操作必须携带已渲染好的 content（不能在执行时再生成）」。因此本模块
// **不在计划里发"更新某卡"这种粗粒度操作**——执行器会以 `PLAN_OPERATION_NOT_EXECUTABLE`
// 整条拒绝（作者确认过的计划一条也落不了盘）。渲染发生在**计划生成时**：作者在计划里
// 看到的摘要，就是执行器将要写入的字节。
// --------------------------------------------------------------------------

/**
 * 内联映射里可以**不加引号**直接写出的标量。
 *
 * 取值规则必须与 `contracts.parseScalar` 的取型规则互补：解析器把 `true`/`false` 取成
 * 布尔、把 `-?\d+` 取成整数、把 `''`/`null`/`~` 取成空值，所以这些写法一律走引号，
 * 免得"写进去是字符串、读回来成了别的类型"。ISO 日期不会被取型，允许裸写（卡面可读）。
 */
const BARE_INLINE_SCALAR = /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[A-Za-z\u4e00-\u9fff_][A-Za-z0-9_\u4e00-\u9fff./-]*)$/u

/**
 * 把一条兼容结论里的标量渲染成 frontmatter 行内写法。
 * @param {unknown} value - 标量值。
 * @returns {string} 可写进单行的文本。
 * @throws {SecondaryCardError} 值含换行，或同时含单双引号时——行式 frontmatter 没有转义
 *   机制（`contracts.parseScalar` 只剥一层首尾引号），这样的值写出去就读不回原样。
 */
function renderInlineScalar(value) {
  const text = String(value)
  const folded = text.toLowerCase()
  if (BARE_INLINE_SCALAR.test(text) && folded !== 'true' && folded !== 'false') return text
  if (text.includes('\n') || text.includes('\r')) {
    throw new SecondaryCardError(`兼容结论的值含换行，无法写成单行 frontmatter：${JSON.stringify(text)}`)
  }
  const hasDouble = text.includes('"')
  const hasSingle = text.includes("'")
  if (hasDouble && hasSingle) {
    throw new SecondaryCardError(
      `兼容结论的值同时含单双引号，行式 frontmatter 没有转义机制，写出去会读不回原样：${text}`,
    )
  }
  return hasDouble ? `'${text}'` : `"${text}"`
}

/**
 * 把兼容结论渲染成 `secondary_compat` 的单行内联映射。
 *
 * 键序照抄结论自身的键序（`status` / `against` / `notes` / `adjusted_at`）：摘要因此可复现。
 * @param {Record<string, unknown>} record - 兼容结论。
 * @returns {string} 形如 `{status: adjusted, against: [CHAR-A]}` 的单行文本。
 */
function renderCompatInline(record) {
  const parts = []
  for (const key of Object.keys(record)) {
    const value = record[key]
    if (Array.isArray(value)) {
      parts.push(`${key}: [${value.map((item) => renderInlineScalar(item)).join(', ')}]`)
    } else {
      parts.push(`${key}: ${renderInlineScalar(value)}`)
    }
  }
  return `{${parts.join(', ')}}`
}

/**
 * 把卡文件里 `secondary_compat` 那个键换成新的内联值，返回替换后的**全文**。
 *
 * **只动这一个键的行**：其余每一行（未知键、作者写的行尾注释、引号风格、键序）逐字节
 * 照抄，不重新序列化整个 frontmatter 块。重新序列化能满足今天的要求，却在序列化器与
 * 作者手写格式第一次不一致时失败；照抄行不会不一致——与 `src/host/setting-editor.js`
 * 同一条纪律。
 *
 * @param {string} text - 卡文件全文。
 * @param {string} inlineValue - 新的内联映射文本。
 * @returns {string} 替换后的全文。
 * @throws {SecondaryCardError} 卡没有合法的 frontmatter 块时。
 */
function replaceCompatLine(text, inlineValue) {
  const lines = text.split('\n')
  if (lines.length === 0 || lines[0].replace(/^\uFEFF/, '').trim() !== '---') {
    throw new SecondaryCardError('卡文件缺少 frontmatter 起始标记，无法写入 secondary_compat')
  }
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) {
    throw new SecondaryCardError('卡文件缺少 frontmatter 结束标记，无法写入 secondary_compat')
  }
  for (let index = 1; index < end; index += 1) {
    const match = /^([ \t]*)secondary_compat[ \t]*:/.exec(lines[index])
    // 只认**顶层**键：缩进行属于上一个键的嵌套块，不是它自己。
    if (match === null || match[1] !== '') continue
    // 该键原先若用缩进块写（`secondary_compat:` 后跟子键行），那些子行属于同一个键，
    // 必须随新值一起换掉；只改首行会留下无主的缩进行，整块 frontmatter 就废了。
    let last = index
    while (last + 1 < end && /^[ \t]+\S/.test(lines[last + 1])) last += 1
    return [
      ...lines.slice(0, index),
      `secondary_compat: ${inlineValue}`,
      ...lines.slice(last + 1),
    ].join('\n')
  }
  // 键不存在：在 frontmatter 末尾补一行。既有行一行不动（不重排、不改引号、不补默认值）。
  return [
    ...lines.slice(0, end),
    `secondary_compat: ${inlineValue}`,
    ...lines.slice(end),
  ].join('\n')
}

/**
 * 兼容计划里那张卡的绝对路径。
 * @param {Record<string, unknown>} plan - 兼容计划（`root` 是 story-bible 目录）。
 * @param {string} relativePath - 卡相对 story-bible 的路径。
 * @returns {string} 绝对路径。
 * @throws {SecondaryCardError} 计划没有记录库根时（读不到原文就无法渲染内容）。
 */
function cardSourcePath(plan, relativePath) {
  const root = plan.root
  if (typeof root !== 'string' || root.trim() === '') {
    throw new SecondaryCardError('兼容计划缺少 root，无法读取卡文件并渲染变更内容')
  }
  return join(String(root), ...String(relativePath).split('/'))
}

/**
 * 把作者确认的兼容调整结论转成 pending 变更计划（不执行写入）。
 *
 * `answers` 形如 `{"cards": {<副卡 ID>: {"action": "adjusted"|"kept"|"deprecated",
 * "notes": "…"}}}`，必须覆盖计划里的每一张副卡。
 *
 * 产出的 `change_set` 全部使用执行器**可执行**的操作，且正文在**这里**就已渲染好：
 *
 * - 每张副卡 → `write-file`，`content` 是替换了 `secondary_compat` 那一行之后的完整卡文件；
 * - 兼容记录 → `merge-json`，`content` 是追加规格（按 `plan_digest` 去重），记录文件不存在
 *   时由执行器按空文档起步。
 *
 * 落盘变更计划由**事务引擎层**的 `change-plans.js`（`create_plan`）产出，源实现里也是
 * 函数内延迟导入；此处改用动态 `import()` 保留同样的"调用时才解析"语义。
 *
 * @param {Record<string, unknown>} plan - {@link buildCompatPlan} 的返回值。
 * @param {Record<string, unknown>} answers - 作者结论。
 * @param {string} confirmation - 作者确认的摘要（必须等于当前计划摘要）。
 * @param {{story_bible_dir?: string}} [options] - 写集路径前缀。
 * @returns {Promise<Record<string, unknown>>} 变更计划。
 * @throws {SecondaryCardError} 计划状态、摘要、答案不满足契约，或卡文件读不到/无法渲染时。
 */
export async function buildChangePlan(plan, answers, confirmation, options = {}) {
  const storyBibleDir = options.story_bible_dir ?? 'story-bible'
  if (!isMapping(plan) || plan.status !== 'review') {
    throw new SecondaryCardError('只有 status=review 的兼容计划可以申请确认')
  }
  const current = compatPlanDigest(plan)
  if (plan.plan_digest !== current || confirmation !== current) {
    throw new SecondaryCardError('兼容计划摘要不匹配，必须基于当前计划重新确认')
  }
  if (!isMapping(answers)) throw new SecondaryCardError('作者确认内容必须是对象')

  const entries = [...(plan.secondary ?? [])]
  const decisions = answers.cards
  if (!isMapping(decisions)) throw new SecondaryCardError('答案必须包含 "cards" 对象')
  // 必须用 `Object.hasOwn`：`in` 会走原型链，于是 `constructor` / `toString` / `__proto__`
  // 这类卡 ID 会被判成"已给出结论"，随后取到的是继承来的函数或原型对象，报出来的是
  // 『副卡 constructor 的结论必须是对象』——把"没给结论"报成了"结论写错了"，作者照着
  // 这句话改永远改不对（Python 的 `in` 只查字典自己的键，这里必须对齐）。
  const missing = entries.filter((item) => !Object.hasOwn(decisions, item.id)).map((item) => item.id)
  if (missing.length > 0) throw new SecondaryCardError('还有副卡没有给出结论：' + missing.join('、'))

  const allowed = ['adjusted', 'kept', 'deprecated']
  const changeSet = []
  const writeSet = []
  for (const item of entries) {
    const decision = decisions[item.id]
    if (!isMapping(decision)) throw new SecondaryCardError(`副卡 ${item.id} 的结论必须是对象`)
    const action = String(decision.action ?? '').trim()
    if (!allowed.includes(action)) {
      throw new SecondaryCardError(`副卡 ${item.id} 的 action 必须是 ` + [...allowed].sort().join('、'))
    }
    const record = {
      status: action === 'adjusted' ? COMPAT_ADJUSTED : action,
      against: [...(item.against ?? [])],
    }
    if (typeof decision.notes === 'string' && decision.notes.trim()) record.notes = decision.notes.trim()
    if (typeof decision.adjusted_at === 'string' && decision.adjusted_at.trim()) {
      record.adjusted_at = decision.adjusted_at.trim()
    }
    const path = `${storyBibleDir}/${item.path}`
    // 执行器只接受**已渲染好的 content**，所以卡在这里就渲染出来：作者确认的摘要与执行器
    // 写入的字节是同一份，不存在"执行时再生成一份没审过的正文"的窗口。
    let source
    try {
      source = readSourceText(cardSourcePath(plan, item.path))
    } catch {
      throw new SecondaryCardError(`副卡 ${item.id} 的卡文件读不到，无法渲染变更内容：${item.path}`)
    }
    const content = replaceCompatLine(source, renderCompatInline(record))
    writeSet.push(path)
    changeSet.push({
      operation: 'write-file',
      path,
      content,
      content_digest: sha256Text(content),
      card_id: item.id,
      action,
      secondary_compat: record,
      conflicts: [...(item.conflicts ?? [])],
    })
  }
  const recordPath = `${storyBibleDir}/${plan.record_path ?? COMPAT_RECORD_PATH}`
  // 兼容记录是**增量维护**的 JSON 权威文件，因此走 `merge-json` 的 `append_unique_by`：
  // 同一份计划重复执行不会写进第二条（按 plan_digest 去重），记录文件还不存在时执行器
  // 按空文档起步。合并规格本身随计划一起被作者审阅——它是数据，不是模型正文。
  const recordEntry = {
    plan_digest: current,
    cards: entries.map((item) => ({
      card_id: item.id,
      action: String((decisions[item.id] ?? {}).action ?? ''),
    })),
    rules: [...(plan.rules ?? [])],
  }
  const recordContent = jsonText({
    append_unique_by: {
      '/records': { key: 'plan_digest', items: [recordEntry] },
    },
  })
  writeSet.push(recordPath)
  changeSet.push({
    operation: 'merge-json',
    path: recordPath,
    content: recordContent,
    content_digest: sha256Text(recordContent),
    plan_digest: current,
    cards: [...recordEntry.cards],
    rules: [...recordEntry.rules],
  })
  const { createPlan } = await import('./change-plans.js')

  // 写集路径相对项目根（`story-bible/...`），而 `plan.root` 是 story-bible 目录本身。
  const planRoot = plan.root
  const projectRoot = planRoot ? dirname(String(planRoot)) : null
  return createPlan({
    mode: 'incremental-edit',
    scope: {
      kind: 'secondary-card-compat',
      story_bible_dir: storyBibleDir,
      plan_digest: current,
      card_count: entries.length,
    },
    read_set: [],
    write_set: [...new Set(writeSet)].sort((a, b) => {
      const x = a.toLowerCase()
      const y = b.toLowerCase()
      if (x !== y) return x < y ? -1 : 1
      return a < b ? -1 : a > b ? 1 : 0
    }),
    change_set: changeSet,
    project_root: projectRoot,
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
  })
}

/**
 * 可 JSON 序列化的计划视图（去掉卡片正文，避免计划膨胀）。
 *
 * 与 Python `copy.deepcopy` 对应，这里用 `structuredClone` 深拷贝；摘要字段重新计算。
 *
 * @param {Record<string, unknown>} plan - 兼容计划。
 * @returns {Record<string, unknown>} 公开计划视图。
 */
export function publicPlan(plan) {
  const view = structuredClone({ ...plan })
  view.plan_digest = compatPlanDigest(plan)
  return view
}

/**
 * 公开计划视图的缩进 JSON（落盘用的 2 空格缩进、不排序键、不带尾随换行）。
 *
 * 源实现是 `json.dumps(public_plan(plan), ensure_ascii=False, indent=2)`。
 *
 * @param {Record<string, unknown>} plan - 兼容计划。
 * @returns {string} JSON 文本。
 */
export function dumpPlan(plan) {
  // Python `json.dumps(..., indent=2)` 的 item 分隔符是裸 `,`（默认 `", "` 只在无缩进时生效）。
  return jsonDumps(publicPlan(plan), { sortKeys: false, indent: '  ', separators: [',', ': '] })
}
/** 供调用方核对的导出清单（与 Python `__all__` 同集）。 */
export const __ALL__ = Object.freeze([
  'CARD_TIER_KEY', 'COMPAT_KEY', 'PRIMARY', 'SECONDARY', 'COMPAT_PENDING', 'COMPAT_ADJUSTED',
  'ADOPTION_KEY', 'ADOPTION_CANDIDATE', 'ADOPTION_COMPATIBLE', 'ADOPTION_ADOPTED',
  'ADOPTION_EXCLUDED', 'ADOPTION_STATES', 'ADOPTION_ACCEPTED', 'adoptionStatus',
  'adoptionEligible', 'declaredScope', 'objectScopeEligible', 'resolveUsageRefs',
  'ISOLATION_RULES', 'cardTier', 'isSecondary', 'listCards', 'primaryCards',
  'secondaryCards', 'isolationViolations', 'tavernCardFiles', 'buildCompatPlan',
  'compatPlanDigest', 'buildChangePlan', 'COMPAT_RECORD_PATH', 'REQUIRED_PHASES',
  'tavernImportState', 'stateDecision', 'p0ImportQuestion', 'importNotDoneBlocker',
  'IMPORT_DECISION', 'DECLINE_DECISION', 'IMPORT_DECISION_FIELD', 'COMPAT_NOT_APPLICABLE',
])
