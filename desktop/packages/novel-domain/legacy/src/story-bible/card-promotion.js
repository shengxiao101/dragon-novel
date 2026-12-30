/**
 * 副卡升格：把酒馆导入的副卡（`card_tier: secondary`）提升为主卡。
 *
 * 为什么要一个判断器，而不是让作者逐张拍脑袋
 * ------------------------------------------
 * 升格改变的是**权威关系**：升格之后这张卡就是本项目的一等设定，别的对象要向它对齐，
 * 它自己不再"服从主卡、冲突时被改"。两个方向都有人付代价：
 *
 * - **该升没升**：作者已按主卡口径逐条改写、卷纲与章节卡也在引用它，它却仍被当成素材，
 *   每轮兼容调整都要重新过一遍，而且永远进不了主卡依赖链；
 * - **不该升却升**：一张纯素材进入主卡依赖链与卷审计视野，制造无谓工作量，还可能把
 *   未消化的酒馆设定抬成"权威"——这正是主卡/副卡分层想避免的事。
 *
 * 所以判定由**可复核的证据**驱动，而不是手感。本模块只用库里已有的事实判断，不读时钟、
 * 不用随机、不调用模型：
 *
 * 1. `secondary_compat.status == adjusted`——作者已按主卡口径逐条改写，改写成本已经付过；
 * 2. `secondary_compat.status == kept`——作者复核后确认"无需调整，原样采纳"，采纳即权威；
 * 3. 卡的稳定 ID 或标题出现在**任何已 confirmed 的计划层对象正文**里（卷纲 / 单元卡 /
 *    章节卡 / 剧情卡 / 人物卡）——它要进正文，而正文引用的是设定层 ID；
 * 4. 卡自身的核心章节（欲望 / 能力 / 限制 / 外貌 / 穿衣 …）已按项目标准填写过半——
 *    作者已经在当角色经营，而不是留着当素材。
 *
 * 任一命中即建议 `promote`；一条都不命中则建议 `keep`。建议只是建议：CLI 显式
 * `--card` 指定的卡一律执行，并把"与建议不符"如实报告出来，由作者承担。
 *
 * 写门
 * ----
 * 与其余兼容层一致：默认只出**只读计划**（含 `plan_digest`），`--execute` 才写盘。
 * 写入是原子的；执行前重校验摘要（漂移即拒绝）；目标目录是符号链接 / Junction 时直接拒绝;
 * 一次只改 frontmatter 里与该动作相关的行，正文**逐字节不动**。
 *
 * @module story-bible/card-promotion
 */

import { sep } from 'node:path'

import { parseFrontmatter } from './contracts.js'
import { digestJson } from '../lib/hashing.js'
import { atomicWriteText } from '../lib/fsx.js'
import { isReparsePoint } from '../lib/paths.js'
import {
  COMPAT_ADJUSTED,
  PRIMARY,
  SECONDARY,
  cardTier,
  declaredScope,
  listCards,
  objectScopeEligible,
} from './secondary-cards.js'
import { normalizeVolumeToken } from './object-paths.js'
import { readSourceText } from './textcache.js'
import { CHARACTER_CARD_FIELDS, filledField } from './volume-audit.js'

/** 建议升格。 */
export const PROMOTE = 'promote'
/** 建议保持副卡。 */
export const KEEP = 'keep'

/** 升格记录的 changelog note。约束：不能含 `, : { } [ ]`（内联映射的分隔符）。 */
export const PROMOTION_NOTE = '由副卡升格为主卡'

/**
 * 与卷审计同一套字段（唯一定义处是 `volume_audit.CHARACTER_CARD_FIELDS`）：能过卷审计的
 * 分卷卡，内容上必然是项目自建卡而不是素材原文，所以"填了多少"是作者是否在当角色经营的
 * 直接证据。
 */
export const CORE_SECTIONS = CHARACTER_CARD_FIELDS
/** 核心章节的填写下限。 */
export const CORE_FILLED_MIN = 4

/**
 * 「酒馆原始字段」附录是酒馆原文（原文保留），里面出现"能力/限制/外貌"等词**不算**
 * 作者填写——不截掉它，刚导入的空骨架会被误判成"已填 4/8"。
 */
export const RAW_APPENDIX_HEADING = '## 酒馆原始字段'

/**
 * 判定"是否已被引用"时扫描的对象范围（相对 story-bible）。含人物卡：主卡正文里
 * 引用某张副卡的 ID/名字，同样说明作者想让它进设定层。
 */
export const REFERENCE_ROOTS = Object.freeze([
  'volumes/', 'plot/', 'project/', 'world/', 'factions/', 'characters/',
])

/**
 * 升格计划或目标卡不满足前置条件。
 *
 * 消息保持 `"<CODE>: <中文原因>"` 形状（部分分支没有码前缀，与源实现逐字一致）。
 */
export class PromotionError extends Error {
  /**
   * @param {string} message - 完整错误文案（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'PromotionError'
  }
}

/**
 * 卡面里**作者写的部分**：截掉「酒馆原始字段」附录。
 *
 * 附录是酒馆原文，里面出现的"能力 / 限制 / 外貌"等词不是作者的填写。不截掉它，
 * 刚导入的空骨架卡会被误判成"核心章节已填"，从而给出错误的升格建议。
 * @param {string} text - 卡全文。
 * @returns {string} 作者写的那一段。
 */
function authoredBody(text) {
  const index = text.indexOf(RAW_APPENDIX_HEADING)
  return index < 0 ? text : text.slice(0, index)
}

/**
 * 卡面里已填写的核心章节标签（按 `CORE_SECTIONS` 顺序）。
 * @param {string} text - 卡全文。
 * @returns {string[]} 已填写的标签。
 */
function filledSections(text) {
  const body = authoredBody(text)
  return CORE_SECTIONS.filter((label) => filledField(body, label))
}

/**
 * 用于"被引用"判定的检索词：稳定 ID 优先，标题长度 ≥2 时一并使用。
 * @param {Record<string, any>} card - 卡片对象。
 * @returns {string[]} 检索词。
 */
function referenceTokens(card) {
  const tokens = [String(card.id)]
  const title = String(card.title ?? '').trim()
  if (title.length >= 2 && !tokens.includes(title)) tokens.push(title)
  return tokens
}

/**
 * 这张卡被哪些已确认对象引用了（按路径排序）。
 * @param {Array<Record<string, any>>} cards - 全部卡片。
 * @param {Record<string, any>} card - 待判定卡片。
 * @returns {string[]} 命中路径。
 */
function referencedIn(cards, card) {
  const tokens = referenceTokens(card)
  const hits = new Set()
  for (const other of cards) {
    if (other.id === card.id || String(other.status) !== 'confirmed') continue
    const path = String(other.path ?? '')
    if (!REFERENCE_ROOTS.some((prefix) => path.startsWith(prefix))) continue
    const text = String(other.text ?? '')
    if (tokens.some((token) => text.includes(token))) hits.add(path)
  }
  return [...hits].sort()
}

/**
 * 单张副卡的升格评估（纯函数，只读入参）。
 * @param {Array<Record<string, any>>} cards - 全部卡片。
 * @param {Record<string, any>} card - 待评估卡片。
 * @returns {{suggestion: string, reasons: string[], compat_status: string,
 *   filled_sections: string[], referenced_in: string[]}} 评估结果。
 */
function assessOne(cards, card) {
  const reasons = []
  const compat = String(card.compat_status ?? '')
  if (compat === COMPAT_ADJUSTED) {
    reasons.push('compat_adjusted：作者已按主卡口径改写，改写成本已付')
  } else if (compat === 'kept') {
    reasons.push('compat_kept：作者复核后确认原样采纳，采纳即权威')
  }
  const references = referencedIn(cards, card)
  if (references.length > 0) {
    reasons.push(`referenced：已被已确认对象引用（${references.slice(0, 3).join('、')}）`)
  }
  // 核心章节只对**人物卡**成立：世界领域卡没有"欲望/外貌"这些维度，拿它判"作者填了没有"
  // 只会把世界书原文里的词当成填写（假阳性）。
  const filled = card.type === 'character' ? filledSections(String(card.text ?? '')) : []
  if (filled.length >= CORE_FILLED_MIN) {
    reasons.push(`core_sections：核心章节已填 ${filled.length}/${CORE_SECTIONS.length}（${filled.join('、')}）`)
  }
  return {
    suggestion: reasons.length > 0 ? PROMOTE : KEEP,
    reasons,
    compat_status: compat,
    filled_sections: filled,
    referenced_in: references,
  }
}

/**
 * 只读评估每一张副卡：升格建议 + 证据。确定性排序（按 path）。
 * @param {string} root - story-bible 目录。
 * @returns {Array<Record<string, any>>} 评估清单；每项含 `id`/`type`/`title`/`status`/`path`
 *   与 {@link assessOne} 的字段。
 */
export function assessSecondaryCards(root) {
  const cards = listCards(root)
  const result = []
  for (const card of cards) {
    if (card.tier !== SECONDARY) continue
    const assessment = assessOne(cards, card)
    result.push({
      id: card.id,
      type: card.type,
      title: card.title,
      status: card.status,
      path: card.path,
      ...assessment,
    })
  }
  return result.sort((left, right) => compareCasefold(String(left.path), String(right.path)))
}

/**
 * 排序比较器：`str.casefold()` 的 JS 近似（小写比较，再按原串定序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数/零/正数。
 */
function compareCasefold(left, right) {
  const a = String(left).toLowerCase()
  const b = String(right).toLowerCase()
  if (a !== b) return a < b ? -1 : 1
  if (left === right) return 0
  return left < right ? -1 : 1
}

// --------------------------------------------------------------------------
// 文本变换：只动 frontmatter 里与该动作相关的行
// --------------------------------------------------------------------------

/** 单行内联 `changelog` 键。 */
const CHANGELOG_RE = /^(?<indent>\s*)changelog\s*:\s*(?<value>.*)$/
/** `secondary_compat` 行（升格后要删掉）。 */
const SECONDARY_COMPAT_RE = /^\s*secondary_compat\s*:/
/** `card_tier` 行（升格后要改写）。 */
const CARD_TIER_RE = /^\s*card_tier\s*:/

/**
 * 在单行内联 `changelog` 末尾追加一条升格记录；没有该键就在末尾补一行。
 *
 * 就地修改传入的 `lines` 并返回它（源实现同样返回同一个列表）。
 * @param {string[]} lines - frontmatter 体行（不含首尾 `---`）。
 * @param {{promotedAt: string, note: string}} options - 升格时间与说明。
 * @returns {string[]} 修改后的行列表。
 * @throws {PromotionError} `changelog` 不是单行内联数组时（码 `PROMOTION_CHANGELOG_UNSUPPORTED`）。
 */
function appendChangelog(lines, options) {
  const entry = `{date: ${options.promotedAt}, note: ${options.note}}`
  for (let index = 0; index < lines.length; index += 1) {
    const match = CHANGELOG_RE.exec(lines[index])
    if (match === null) continue
    const value = match.groups.value.trim()
    if (!(value.startsWith('[') && value.endsWith(']'))) {
      throw new PromotionError(
        'PROMOTION_CHANGELOG_UNSUPPORTED: changelog 必须是单行内联数组'
        + '（如 changelog: [{date: 2026-01-01, note: 初稿}]），本工具不改写多行写法',
      )
    }
    if (value === '[]') {
      lines[index] = `${match.groups.indent}changelog: [${entry}]`
    } else {
      lines[index] = `${match.groups.indent}changelog: ${value.slice(0, -1).replace(/\s+$/, '')}, ${entry}]`
    }
    return lines
  }
  lines.push(`changelog: [${entry}]`)
  return lines
}

/**
 * 升格记录的一句话说明。
 *
 * 带上卷号是刻意的：升格**不改变作用域**——晋升后仍是本卷对象，不会自动变成全局主卡
 * （方案 4.3.6）。记录里不写清这一点，事后没人能判断它到底是不是全书的权威设定。
 * @param {unknown} [volume] - 卷号；`null`/`undefined` 表示没有卷。
 * @returns {string} 说明文案。
 */
export function promotionNote(volume = undefined) {
  const token = (volume === null || volume === undefined) ? undefined : normalizeVolumeToken(volume)
  return token
    ? `${PROMOTION_NOTE}（卷 ${token}，作用域保持不变）`
    : `${PROMOTION_NOTE}（作用域保持不变）`
}

/**
 * 把一张副卡文本改成主卡文本（确定性、最小改动）。
 *
 * 只做三件事，其余字节原样保留：
 *
 * 1. `card_tier: secondary` → `card_tier: primary`；
 * 2. 删除 `secondary_compat` 行（它已不再是副卡，兼容状态不再适用）；
 * 3. 在 `changelog` 追加一条升格记录（升格是权威关系变更，必须留痕；
 *    溯源仍由卡内的来源行与导入台账承担）。
 *
 * 两条**刻意的禁令**：
 *
 * - **不改作用域**：`scope` / `volume` 原样保留，不会因为升格就变成全局主卡；
 * - **不删来源**：来源行、导入台账与 `source_refs` 都不动。
 *
 * 声明为按卷管理却没有卷号的卡会被拒绝（`PROMOTION_SCOPE_INCOMPLETE`）——
 * 升格之后的"本卷唯一有效对象"必须仍然可判定。
 * @param {string} text - 卡全文。
 * @param {{promotedAt: string, volume?: unknown}} options - 升格时间与可选卷号。
 * @returns {string} 升格后的卡全文（LF 换行）。
 * @throws {PromotionError} 缺 frontmatter / 解析失败 / 非副卡 / 缺卷号 / `changelog` 写法不支持时。
 */
export function promotedCardText(text, options) {
  const { promotedAt, volume } = options
  if (!text.startsWith('---')) {
    throw new PromotionError('CARD_FRONTMATTER_MISSING: 卡缺少 frontmatter')
  }
  const [metadata, issues] = parseFrontmatter(text)
  if (issues.length > 0) {
    throw new PromotionError('CARD_FRONTMATTER_MALFORMED: frontmatter 无法解析')
  }
  if (cardTier(metadata) !== SECONDARY) {
    throw new PromotionError('CARD_NOT_SECONDARY: 目标卡不是副卡，无需升格')
  }
  const [scope, declaredVolume] = declaredScope(metadata)
  if (scope === 'volume' && (declaredVolume === null || declaredVolume === undefined)) {
    throw new PromotionError(
      'PROMOTION_SCOPE_INCOMPLETE: 卡声明为按卷管理却没有 volume；'
      + '升格后本卷唯一有效对象将无法判定，请先补 volume',
    )
  }

  const lines = text.split('\n')
  let end = null
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') {
      end = index
      break
    }
  }
  if (end === null) {
    throw new PromotionError('CARD_FRONTMATTER_MALFORMED: frontmatter 缺少结束标记')
  }
  // 先剔掉 secondary_compat，再定位 card_tier：否则字段顺序变化会让下标错位。
  let head = lines.slice(1, end).filter((line) => !SECONDARY_COMPAT_RE.test(line))
  const tierIndex = head.findIndex((line) => CARD_TIER_RE.test(line))
  if (tierIndex === -1) {
    throw new PromotionError('CARD_TIER_MISSING: 卡没有 card_tier 字段，不是副卡')
  }
  head[tierIndex] = 'card_tier: primary'
  head = appendChangelog(head, {
    promotedAt,
    note: promotionNote((volume === null || volume === undefined) ? declaredVolume : volume),
  })
  return [lines[0], ...head, ...lines.slice(end)].join('\n')
}

// --------------------------------------------------------------------------
// 计划与执行
// --------------------------------------------------------------------------

/**
 * 去掉 `plan_digest` 后的公开计划（摘要不参与自身计算）。
 * @param {Record<string, any>} plan - 计划对象。
 * @returns {Record<string, any>} 不含 `plan_digest` 的浅拷贝。
 */
function publicPlan(plan) {
  /** @type {Record<string, any>} */
  const out = {}
  for (const [key, value] of Object.entries(plan)) {
    if (key !== 'plan_digest') out[key] = value
  }
  return out
}

/**
 * 升格计划的摘要（规范 JSON 的 SHA-256，不含 `plan_digest` 自身）。
 * @param {Record<string, any>} plan - 计划对象。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function promotionPlanDigest(plan) {
  return digestJson(publicPlan(plan))
}

/**
 * 生成确定性的升格计划（只读，不写盘）。
 *
 * `force=false` 时，**与建议不符**（建议 keep）的卡不进 write_set，只登记为
 * `skipped`，避免"批量顺手升格"把素材抬成权威；`force=true` 则一律执行。
 *
 * `volume` 给出时只处理**该卷作用域内**的副卡：别卷的对象不会因为一次
 * "顺手升格"被抬成本卷的权威。
 * @param {string} root - story-bible 目录。
 * @param {Iterable<string>} cardIds - 待处理卡 ID。
 * @param {{promotedAt: string, force?: boolean, volume?: string|null}} options - 升格时间、
 *   是否强制、目标卷。
 * @returns {Record<string, any>} 计划对象（含 `plan_digest`）。**不写盘**。
 */
export function buildPromotionPlan(root, cardIds, options) {
  const bible = String(root)
  const promotedAt = options.promotedAt
  const force = options.force === true
  const volume = options.volume === undefined ? null : options.volume
  const cards = new Map(listCards(bible).map((card) => [card.id, card]))
  const assessments = new Map(assessSecondaryCards(bible).map((item) => [item.id, item]))
  const items = []
  const errors = []
  const outOfScope = []

  for (const cardId of cardIds) {
    const card = cards.get(cardId)
    if (card === undefined) {
      errors.push({ code: 'PROMOTION_CARD_NOT_FOUND', id: cardId, message: '库里没有这张卡' })
      continue
    }
    if (card.tier !== SECONDARY) {
      errors.push({
        code: 'PROMOTION_NOT_SECONDARY',
        id: cardId,
        message: `这张卡已是 ${PRIMARY}，无需升格`,
      })
      continue
    }
    if (volume !== null) {
      const verdict = objectScopeEligible({ scope: card.scope, volume: card.volume }, volume)
      if (!verdict.eligible) {
        outOfScope.push({
          id: cardId,
          path: card.path,
          code: verdict.code,
          message: verdict.message,
        })
        continue
      }
    }
    const assessment = assessments.get(cardId) ?? { suggestion: KEEP, reasons: [] }
    const path = joinNative(bible, card.path)
    let current
    try {
      current = readSourceText(path)
    } catch (error) {
      errors.push({ code: 'PROMOTION_CARD_UNREADABLE', id: cardId, message: errorMessageOf(error) })
      continue
    }
    let updated
    try {
      updated = promotedCardText(current, { promotedAt, volume })
    } catch (error) {
      if (!(error instanceof PromotionError)) throw error
      errors.push({ code: 'PROMOTION_CARD_UNWRITABLE', id: cardId, message: error.message })
      continue
    }
    if (assessment.suggestion !== PROMOTE && !force) {
      items.push({
        id: cardId,
        path: card.path,
        action: 'skipped',
        suggestion: KEEP,
        reasons: assessment.reasons,
        notes: '建议保持副卡；确要升格请加 --force，由作者承担',
      })
      continue
    }
    items.push({
      id: cardId,
      path: card.path,
      action: current === updated ? 'unchanged' : 'changed',
      suggestion: assessment.suggestion,
      reasons: assessment.reasons,
      overrides_suggestion: assessment.suggestion !== PROMOTE,
    })
  }

  const writeSet = items.filter((item) => item.action === 'changed').map((item) => item.path)
  /** @type {Record<string, any>} */
  const plan = {
    version: 1,
    mode: 'secondary-card-promotion',
    root: asPosix(bible),
    promoted_at: promotedAt,
    volume: volume === null ? null : (normalizeVolumeToken(volume) ?? null),
    cards: items.slice().sort((left, right) => compareCasefold(String(left.path), String(right.path))),
    out_of_scope: outOfScope.slice().sort((left, right) => compareCasefold(String(left.path), String(right.path))),
    write_set: writeSet.slice().sort(compareCasefold),
    errors,
    safe_to_execute: writeSet.length > 0 && errors.length === 0,
  }
  plan.plan_digest = promotionPlanDigest(plan)
  return plan
}

/**
 * 把目录与相对路径拼成原生分隔符的路径（等价 `Path(a) / b`）。
 * @param {string} base - 基目录。
 * @param {string} relative - 相对路径（POSIX 形式）。
 * @returns {string} 原生路径。
 */
function joinNative(base, relative) {
  let trimmed = nativePath(String(base))
  while (trimmed.length > 1 && (trimmed.endsWith('\\') || trimmed.endsWith('/'))) {
    trimmed = trimmed.slice(0, -1)
  }
  const tail = String(relative).replace(/^[\\/]+/, '').split('/').join(sep)
  return `${trimmed}${sep}${tail}`
}

/**
 * 把路径渲染成 `Path.as_posix()` 的形态（分隔符统一成 `/`）。
 * @param {string} value - 路径。
 * @returns {string} POSIX 形式。
 */
function asPosix(value) {
  return String(value).split('\\').join('/')
}

/**
 * 把 POSIX 形式的路径还原成当前平台的原生形态（`str(Path(...))` 的等价物）。
 * @param {string} value - POSIX 形式路径。
 * @returns {string} 原生形式路径。
 */
function nativePath(value) {
  return String(value).split('/').join(sep)
}

/**
 * 渲染一个异常的消息（`str(exc)` 的 JS 对应物）。
 * @param {unknown} error - 异常。
 * @returns {string} 消息文本。
 */
function errorMessageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 按已确认的计划执行升格（原子写；执行前重校验摘要，漂移即拒绝）。
 * @param {Record<string, any>} plan - 已确认的升格计划。
 * @returns {{written: string[], plan_digest: string}} 写入的相对路径（排序）与原计划摘要。
 * @throws {PromotionError} 摘要漂移、计划含错误、story-bible 是链接、或卡文本不可升格时。
 */
export function executePromotionPlan(plan) {
  const expected = plan.plan_digest
  if (expected && promotionPlanDigest(plan) !== expected) {
    throw new PromotionError('升格计划摘要漂移，拒绝执行；请重新生成计划')
  }
  if (plan.errors && (Array.isArray(plan.errors) ? plan.errors.length > 0 : Boolean(plan.errors))) {
    throw new PromotionError('升格计划包含错误，拒绝执行；请先修复后重新规划')
  }

  const bible = nativePath(String(plan.root ?? ''))
  if (isReparsePoint(bible)) {
    throw new PromotionError(`story-bible 不能是符号链接或 Junction：${bible}`)
  }
  const promotedAt = String(plan.promoted_at ?? '')
  const volume = plan.volume
  const written = []
  for (const item of plan.cards ?? []) {
    if (item.action !== 'changed') continue
    const path = joinNative(bible, item.path)
    const current = readSourceText(path)
    const updated = promotedCardText(current, { promotedAt, volume })
    atomicWriteText(path, updated)
    written.push(String(item.path))
  }
  return { written: written.sort(compareCasefold), plan_digest: expected }
}

/** 本模块的公开名字（对应源 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'CORE_SECTIONS',
  'KEEP',
  'PROMOTE',
  'PROMOTION_NOTE',
  'promotionNote',
  'PromotionError',
  'assessSecondaryCards',
  'buildPromotionPlan',
  'executePromotionPlan',
  'promotedCardText',
  'promotionPlanDigest',
])