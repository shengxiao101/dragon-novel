/**
 * 酒馆角色卡 → 本项目 Markdown 的**渲染**（`character_cards_render.py` 的移植）。
 *
 * 职责边界
 * --------
 * - **只做**：把 `TavernCharacterCard` 渲染成本项目的人物卡 / 世界领域副卡 Markdown，
 *   以及 ID、文件名与激活提示的派生。
 * - **不做**：读取卡文件、发现目录、生成导入计划、写文件（那些在 `character-cards.js`）。
 *
 * 确定性铁律
 * ----------
 * 同一张卡 + 同一 `last_reviewed` 日期 → 两次渲染逐字节一致。本模块**不读时钟、不引入
 * 随机**；`last_reviewed` 一律由调用方作为显式输入传入。字段遍历一律排序，JSON 输出
 * 固定键序。
 *
 * 关于「原文保留 + 围栏转义」（不要写成"逐字节保留"）
 * ---------------------------------------------------
 * 附录里的原文经过两类**确定性改写**，因此**不是逐字节复制**：
 *
 * 1. `_breakFences` 把 3 连及以上的反引号 / 波浪号**逐字符转义**（每个符号前插入一个
 *    反斜杠）——校验器的围栏剥离是朴素正则、不识别围栏长度，原文自带的三连围栏会与附录
 *    围栏错配，把后半段泄漏成真实 Markdown；
 * 2. 非围栏行里的 `](` 被改写成 `] (`，避免被当成断链。
 *
 * 原始字节的同一性由登记的 `sha256`（卡内「元信息」与导入台账）与**源文件**核对，
 * 不靠这段文本自证。对外表述一律用「原文保留 + 围栏转义」。
 *
 * @module story-bible/character-cards-render
 */

import { basename } from 'node:path'
import { createHash } from 'node:crypto'

import { jsonDumps } from '../lib/json.js'
import { normalizeVolumeToken, SCOPE_VOLUME, volumeObjectId, entityIdOf } from './object-paths.js'

/**
 * 规范 JSON：`json.dumps(value, ensure_ascii=False, sort_keys=True)` 的等价物
 * （默认分隔符 `", "` / `": "`，无尾随换行）。
 *
 * `rawNumbers` 是解析时记下的数字字面量表（`1.0` 不能被写成 `1`）；来源是
 * `lib/json.js` 的 `parseJson` / `readJsonFile` 返回值。
 *
 * @param {unknown} value - 待序列化值。
 * @param {Map<number, string>|null} [rawNumbers] - 数字字面量表。
 * @returns {string} JSON 文本。
 */
export function canonicalJson(value, rawNumbers = null) {
  return jsonDumps(value, { sortKeys: true, indent: null, separators: [', ', ': '], rawNumbers })
}

/** 卡面骨架里必须出现的 `_RAW_TEXT_FIELDS`（顺序即附录顺序，逐字节稳定）。 */
const RAW_TEXT_FIELDS = Object.freeze([
  'description', 'personality', 'scenario', 'first_mes', 'mes_example',
  'creator_notes', 'system_prompt', 'post_history_instructions',
])

/**
 * ID 形状契约（与 `schemas/story-bible.schema.json` 的 `properties.id.pattern` 同源）。
 * 这里内联而不从 `contracts.js` 取：`contracts.py` 属另一分区，尚未落盘；`id` 与占位符
 * 两条正则都必须**逐字符**与 schema 一致，所以在本模块内保留可核对的一份副本。
 */
const ID_PATTERN = '^(SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL)-[A-Z0-9\\u4e00-\\u9fff]+(?:-[A-Z0-9\\u4e00-\\u9fff]+)*$'

/** 占位符模式（schema 的 `x-id-placeholder-pattern`），`re.IGNORECASE` → `i` 标志。 */
const PLACEHOLDER_PATTERN = '(^|[-_])(XX|XXX|OBJECT-ID|OBJECT|示例|例子|测试)([-_]|$)'

const ID_RE = new RegExp(ID_PATTERN, 'u')
const PLACEHOLDER_RE = new RegExp(PLACEHOLDER_PATTERN, 'iu')

/**
 * 判断值是否为可当映射使用的普通对象（Python `Mapping` 的等价物）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 取标量文本：字符串原样；数字按 Python `str()` 渲染；其余（含 `null`、布尔、数组、
 * 对象）一律空串。与 `character-cards-decode.js` 内部同名实现语义一致，此处保留一份
 * 副本以免依赖未导出的私有函数。
 * @param {unknown} value - 待转换值。
 * @returns {string} 文本。
 */
function textOf(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Math.abs(value) < 1e21) return `${value}.0`
    return String(value)
  }
  return ''
}

/**
 * 字符串列表：字符串按是否含非空白决定取用；数组逐项 {@link textOf} 后过滤空串。
 * @param {unknown} value - 待转换值。
 * @returns {string[]} 列表。
 */
function stringList(value) {
  if (typeof value === 'string') return value.trim() ? [value] : []
  if (Array.isArray(value)) return value.map((item) => textOf(item)).filter((item) => item.trim() !== '')
  return []
}

/**
 * `id` 是否符合 schema 形状且不含占位符整段。
 * @param {string} value - 候选 ID。
 * @returns {boolean} 合法时为 true。
 */
function isValidId(value) {
  if (typeof value !== 'string' || value === '') return false
  if (value.match(ID_RE) === null) return false
  return PLACEHOLDER_RE.test(value) === false
}

// --------------------------------------------------------------------------
// 文本净化：打断围栏、隔离 Markdown 链接语法
// --------------------------------------------------------------------------

const FENCE_RUN_RE = /`{3,}|~{3,}/g

/**
 * 打断正文里 3 连及以上的反引号 / 波浪号，隔离校验器的朴素围栏剥离。
 *
 * 校验器用 `re.sub(r"```[\s\S]*?```", "", text)` 剥离代码块，它**不识别围栏长度**：
 * 只要正文里出现任意 ` ``` `，该正则就会把开头围栏的前三个反引号与正文里的
 * 三个反引号配成一对，于是围栏后半段内容被当作真实 Markdown 泄漏出去——其中的
 * `[文本](目标)` 会被判成断链。动态加长围栏无法解决（正则根本不看长度）。
 *
 * 因此这里把每个 `>=3` 连的反引号 / 波浪号逐字符用反斜杠隔开
 * （`` ``` `` → `` \`\`\` ``），使全文不再出现任何 3 连围栏符号：
 *
 * - 正文不再可能提前闭合围栏 → 校验器剥离结果正确；
 * - 变换是确定性的且幂等（再跑一次结果不变），可直接进字节稳定性回归。
 *
 * 该变换只发生在**输出渲染层**，不改变 `TavernCharacterCard` 里的原始数据。
 *
 * @param {string} text - 原始文本。
 * @returns {string} 已打断围栏的文本。
 */
export function breakFences(text) {
  return String(text).replace(FENCE_RUN_RE, (run) => (`\\${run[0]}`).repeat(run.length))
}

/**
 * 压成单行、打断 >2 连围栏符号与 Markdown 链接语法。
 *
 * 导入正文被原样嵌进卡片的非围栏行时，既要防止 `[文本](目标)` 被校验器当成
 * 断链，也要防止 `` ``` `` 打开一个会与后续围栏错配的代码块。
 *
 * @param {string} value - 原始文本。
 * @returns {string} 单行净化文本（已去首尾空白）。
 */
export function inline(value) {
  const text = breakFences(String(value).split(/\s+/).filter((part) => part !== '').join(' '))
  return text.replaceAll('](', '] (').trim()
}

/**
 * 取首个非空行的安全单行形式。
 * @param {string} value - 原始文本。
 * @returns {string} 首个非空行；无非空行时为空串。
 */
function firstLine(value) {
  for (const line of String(value).split(/\r\n|\r|\n/)) {
    if (line.trim()) return inline(line)
  }
  return ''
}

/**
 * 截断到 `limit` 个字符；超长时以 `…` 结尾（Python 切片语义，逐 UTF-16 码元）。
 * @param {string} value - 原始文本。
 * @param {number} limit - 上限。
 * @returns {string} 净化并截断后的文本。
 */
function clamp(value, limit) {
  const text = inline(value)
  if (text.length <= limit) return text
  return text.slice(0, limit - 1).replace(/\s+$/, '') + '…'
}

/**
 * 引用块；逐行做与 {@link inline} 同等的净化（行内不保留裸 `](` 与围栏符号）。
 * @param {string} value - 原始文本。
 * @returns {string[]} 引用行列表。
 */
function blockquote(value) {
  const lines = []
  for (const line of String(value).split(/\r\n|\r|\n/)) {
    const safe = breakFences(line).replaceAll('](', '] (')
    lines.push(safe.trim() ? `> ${safe}` : '>')
  }
  return lines
}

/**
 * 三反引号围栏代码块；正文先经 {@link breakFences} 净化，保证不会提前闭合。
 *
 * 正文被净化后不含任何 3 连反引号，故固定三反引号即可让校验器正确配对；
 * 围栏长度必须落在 3..5（`>=6` 会让正则先在围栏自身内部再配一对而错位），
 * 这里固定用 3。
 *
 * @param {string} value - 原始文本。
 * @param {string} [language] - 围栏语言标记。
 * @returns {string[]} 围栏行列表。
 */
function fence(value, language = 'text') {
  const body = breakFences(String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, ''))
  if (!body.trim()) return ['```', '```']
  return [`\`\`\`${language}`, body, '```']
}

// --------------------------------------------------------------------------
// ID 与文件名派生
// --------------------------------------------------------------------------

/**
 * 由名字派生 slug：非字母数字与中文的字符段压成单个连字符，全大写。
 * @param {string} name - 原始名字。
 * @returns {string} slug token（可能为空串）。
 */
function slugToken(name) {
  let token = String(name ?? '').replace(/[^0-9A-Za-z\u4e00-\u9fff]+/gu, '-')
  token = token.replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').toUpperCase()
  return token
}

/**
 * 由角色名派生稳定的 `CHAR-` ID；冲突时按顺序追加 `-2` / `-3`。
 *
 * 处理酒馆卡名的各种边界：全角标点、空格、纯英文小写、以及与
 * `PLACEHOLDER_RE` 冲突的段落名（`示例` / `XX` 等）。
 *
 * @param {string} name - 角色名。
 * @param {{taken?: Iterable<string>}} [options] - 已占用 ID 集合（批次内去重）。
 * @returns {string} 合法的 `CHAR-` ID。
 */
export function characterIdFromName(name, options = {}) {
  let token = slugToken(name)
  if (!token) token = 'CHARACTER'
  let segments = token.split('-').filter((segment) => segment !== '')
  // 与校验器的占位符规则冲突的整段（如「示例」「XX」「OBJECT」）替换为 IMPORTED，
  // 避免生成无法通过 is_valid_id 的 ID。
  if (segments.some((segment) => segment.match(PLACEHOLDER_RE) !== null)) {
    segments = segments.map((segment) => (segment.match(PLACEHOLDER_RE) !== null ? 'IMPORTED' : segment))
  }
  token = segments.join('-') || 'IMPORTED'
  let candidate = `CHAR-${token}`
  if (!isValidId(candidate)) {
    candidate = `CHAR-${token}-IMPORTED`
    token = [...token.split('-'), 'IMPORTED'].join('-')
  }
  if (!isValidId(candidate)) {
    candidate = 'CHAR-IMPORTED'
    token = 'IMPORTED'
  }
  const used = new Set([...options.taken ?? []].map((item) => String(item)))
  if (!used.has(candidate)) return candidate
  let index = 2
  while (used.has(`CHAR-${token}-${index}`)) index += 1
  return `CHAR-${token}-${index}`
}

/**
 * 由 ID 派生卡文件名：直接用 ID，不另做转写。
 *
 * ID 已由 {@link characterIdFromName} 限定在安全字符集内（字母、数字、连字符
 * 与中文），因此可以安全地当文件名。注意文件名**会包含中文**——这是刻意的：
 * 作者在文件管理器里看到的是可读的 `CHAR-沈砚.md`，而不是转写成拼音或哈希的名字。
 *
 * @param {string} characterId - 角色 ID。
 * @returns {string} 文件名。
 */
export function characterCardFilename(characterId) {
  return `${characterId}.md`
}

/**
 * 从卡名派生稳定世界卡 ID `WB-…`（确定性，只在批次内去重）。
 * @param {string} name - 卡名 / 世界书名。
 * @param {{taken?: Iterable<string>}} [options] - 已占用 ID 集合。
 * @returns {string} `WB-` ID。
 */
export function worldIdFromCard(name, options = {}) {
  const slug = characterIdFromName(name, options)
  const legacy = slug.split('-')
  const suffix = legacy.length >= 2 && (legacy[0] === 'CHAR' || legacy[0] === 'WB')
    ? slug.slice(legacy[0].length + 1)
    : slug.replace('CHAR-', '')
  const base = `WB-${suffix}`
  let candidate = base
  const rawTaken = options.taken
  const existing = new Set(
    typeof rawTaken === 'string' ? [rawTaken] : [...rawTaken ?? []].map((item) => String(item)),
  )
  let index = 2
  while (existing.has(candidate)) {
    candidate = `${base}-${index}`
    index += 1
  }
  return candidate
}

/**
 * @param {string} worldId - 世界卡 ID。
 * @returns {string} 文件名。
 */
export function worldCardFilename(worldId) {
  return `${worldId}.md`
}

/**
 * 把稳定实体 ID 加上卷后缀得到**本卷对象 ID**（`CHAR-A` → `CHAR-A-V01`）。
 *
 * 为什么每卷不复用同一个 id：上下文依赖表与创作侧索引多处按唯一 ID 建表，
 * 重复 ID 会引起覆盖或冲突。稳定实体（`entity_id`）与文件对象（`id`）分离，
 * 迁移成本也更可控。
 *
 * 派生逻辑集中在 `object_paths.volume_object_id`：这里**不再自己拼后缀**，
 * 否则同卷重跑会把 `CHAR-A-V01` 再加一次变成 `CHAR-A-V01-V01`（方案 2.9-1）。
 *
 * @param {string} baseId - 实体 ID。
 * @param {unknown} volume - 卷号（可为 `1` / `"volume-01"`）。
 * @returns {string|null} 本卷对象 ID；卷号非法时为 null。
 */
export function volumeScopedId(baseId, volume) {
  const scoped = volumeObjectId(baseId, volume)
  return scoped === undefined ? null : scoped
}

/**
 * 从对象 ID 取回稳定实体 ID（`CHAR-A-V01` → `CHAR-A`）。
 *
 * 导入器需要用真实实体 ID 做"同卡重跑复用同一实体"的判断，而不是拿已经带卷后缀的
 * 字符串当实体——那正是身份漂移的起点（方案 2.9-1、5.2）。
 *
 * @param {string} baseId - 对象 ID。
 * @returns {string} 实体 ID。
 */
export function volumeEntityId(baseId) {
  return entityIdOf(baseId)
}

// --------------------------------------------------------------------------
// 导入台账行（渲染进卡面，供编排层读取）
// --------------------------------------------------------------------------

const IMPORT_MARKER_RE = new RegExp(
  '<!--\\s*酒馆角色卡导入：源文件=(?<source>[^｜|]+?)\\s*[｜|]\\s*内容摘要=sha256:(?<digest>[0-9a-fA-F]{64})\\s*-->',
)

/**
 * 生成本项目人物卡里的导入台账行（确定性、可机读）。
 * @param {string} sourceFile - 来源文件名。
 * @param {string} digest - 内容摘要（裸十六进制）。
 * @returns {string} HTML 注释形式的台账行。
 */
export function importMarker(sourceFile, digest) {
  return `<!-- 酒馆角色卡导入：源文件=${sourceFile}｜内容摘要=sha256:${digest} -->`
}

/**
 * 读取导入台账；不是导入卡（或缺台账）时返回 null。
 *
 * 台账缺失即视为**作者自己的卡**——安全门据此拒绝覆盖，属于 fail-safe。
 *
 * @param {string} text - 卡文件全文。
 * @returns {{source_file: string, digest: string}|null} 台账；未命中时为 null。
 */
export function readImportProvenance(text) {
  const match = IMPORT_MARKER_RE.exec(text)
  if (match === null) return null
  return {
    source_file: match.groups.source.trim(),
    digest: match.groups.digest.toLowerCase(),
  }
}

// --------------------------------------------------------------------------
// 卡面骨架（人物卡模板必需小节）
// --------------------------------------------------------------------------

/** 模板必需小节的固定骨架行；渲染时逐条原样落盘。 */
const REQUIRED_SECTION_BULLETS = {
  '## 身份与定位': [
    '- 身份与所属势力：',
    '- 叙事功能位：',
  ],
  '## 欲望': [
    '- 核心欲望：',
    '- 底线（无论如何不碰的）：',
    '- 恐惧（最怕发生的事）：',
  ],
  '## 能力': [
    '- 能力、资源与手段：',
    '- 独门优势（只有他能用的东西）：',
  ],
  '## 限制': [
    '- 能力边界与弱点：',
    '- 资源缺口：',
  ],
  '## 外貌': [
    '- 年龄感与体型轮廓：',
    '- 面容（五官、肤色、神态倾向）：',
    '- 发（发色、长短、打理方式）：',
    '- 最显眼的记忆点（伤疤、胎记、习惯动作、标志性饰物等）：',
    '- 身体特征（身型、体态、一处只属于他/她的身体痕迹，供露骨/近距离描写取用）：',
    '- 外貌与身份/经历的呼应（哪里是经历写上去的）：',
  ],
  '## 穿衣': [
    '- 日常着装（默认形象，可重复描写）：',
    '- 场合着装（不同场景的切换与原因）：',
    '- 穿衣爱好 / 反复出现的标志单品：',
    '- 穿衣雷区 / 绝对不碰的：',
    '- 有来头的衣物（谁送的、有纪念意义、藏着秘密的）：',
    '- 状态反差（落魄 / 得意 / 刻意打扮时的穿着变化）：',
  ],
  '## 对话指纹': [
    '- 口吻基调（一句话，可复用）：',
    '- 口头禅 / 高频词：',
    '- 称呼模式（他对别人的称呼 / 别人对他的称呼）：',
    '- 断句与句式习惯（长短、书面/口语、方言或行业黑话）：',
    '- 情绪变形（愤怒 / 紧张 / 说谎 / 动情时怎么变）：',
    '- 措辞与身份/经历的痕迹（出身、职业、阶层在语言上的烙印）：',
  ],
  '## 登场设计': [
    '- 首秀场景（地点 + 情境 + 正在做的事）：',
    '- 第一句台词：',
    '- 读者记住的第一个特征（动作 / 物件 / 伤势 / 反差）：',
    '- 首秀钩子（可选，出场时埋下的悬念或伏笔）：',
  ],
  '## 交叉引用': [
    '- 所属势力 / 阵营：',
    '- 标签：',
    '- 关联人物 ID：',
    '- 关联地点 / 物品 / 剧情线 ID：',
  ],
}

/** 只保留标题、留待作者补写的空小节。 */
const EMPTY_SECTIONS = ['## 愿意支付的代价', '## 拒绝支付的代价']

/**
 * changelog 的 note 必须避开内联映射的分隔符（`,` / `:` / 括号）。
 * @param {import('./character-cards-decode.js').TavernCharacterCard} card - 归一化卡片。
 * @returns {string} 安全的 note 文案。
 */
function changelogNote(card) {
  const stem = card.source_file ? stemOf(card.source_file) : '未命名'
  const safe = stem.replace(/[,:{}[\]"]/g, ' ')
  return `由酒馆角色卡 ${safe.split(/\s+/).filter((part) => part !== '').join(' ') || '未命名'} 导入`
}

/**
 * 取文件名的去扩展名主干（Python `Path(name).stem` 语义）。
 * @param {string} name - 文件名或路径。
 * @returns {string} 主干。
 */
function stemOf(name) {
  const base = String(name).split(/[\\/]/).pop() ?? ''
  const index = base.lastIndexOf('.')
  return index <= 0 ? base : base.slice(0, index)
}

/**
 * 渲染内嵌世界书摘要块。
 * @param {unknown} book - `card.character_book`。
 * @returns {string[]} 行列表。
 */
function characterBookBlock(book) {
  if (!isMapping(book)) return ['- 内嵌世界书：无']
  const lines = []
  const name = inline(textOf(book.name))
  const description = inline(textOf(book.description))
  const entries = book.entries
  const entryList = Array.isArray(entries) ? entries : []
  lines.push(`- 名称：${name || '（未命名）'}`)
  lines.push(`- 描述：${description || '（无）'}`)
  lines.push(`- 条目数：${entryList.length}`)
  let index = 0
  for (const entry of entryList) {
    index += 1
    if (!isMapping(entry)) continue
    const entryName = inline(textOf(entry.name) || textOf(entry.comment) || `条目 ${index}`)
    const keys = stringList(entry.keys).join('、') || '（无）'
    const secondary = stringList(entry.secondary_keys).join('、')
    const constant = entry.constant ? '是' : '否'
    lines.push(`- 条目 ${index}：${entryName}`)
    lines.push(`  - 关键词：${keys}`)
    if (secondary) lines.push(`  - 次关键词：${secondary}`)
    lines.push(`  - 常驻：${constant}`)
    const content = textOf(entry.content).replace(/\n+$/, '')
    if (content.trim()) lines.push(...fence(content).map((line) => `  ${line}`))
  }
  return lines
}

/**
 * 卡里是否带有可作为世界卡的素材（内嵌世界书且有条目或描述）。
 * @param {import('./character-cards-decode.js').TavernCharacterCard} card - 归一化卡片。
 * @returns {boolean} 具备世界卡素材时为 true。
 */
export function cardHasWorldBook(card) {
  const book = card.character_book
  if (!isMapping(book)) return false
  const entries = book.entries
  if (Array.isArray(entries) && entries.some((item) => isMapping(item))) return true
  return Boolean(textOf(book.description).trim() || textOf(book.name).trim())
}

/**
 * 导入卡必须让作者知道"不写 activation 就永远不会自动进入上下文"。
 *
 * 这是导入链路里最容易踩空的一步：卡按 README 补全、标了 confirmed，但创作侧的
 * 注入门要求条目**主键命中**（实体 ID / 关键词 / always_on）才放行；导入卡默认没有
 * `activation`，于是它永远不进上下文——而 `validate_story_bible` 对"没有 activation"
 * 是零提示的（activation 本来就是可选字段）。作者会以为设定已经生效，实际没有。
 *
 * 因此把这条路写进卡面：二选一——补 activation，或每次写章把 ID 显式放进 cast / pov。
 *
 * @param {string} identifier - 本卡 ID。
 * @returns {string[]} 行列表。
 */
function activationGuidance(identifier) {
  return [
    '',
    '## 动态激活（不写就一直不会自动进入上下文）',
    '',
    '<!-- 导入卡不带 activation：即使标了 confirmed，创作侧也不会自动把它带进上下文',
    '     （条目声明了主键却未命中、或根本没有可判定的主键时完全出局，见 novel-maker 的',
    '     runtime/activation.py）。校验器对此不会有任何提示——activation 本身是可选项。 -->',
    '',
    `- 推荐写法（本卡 ID 作为主键）：\`activation: {characters: [${identifier}]}\``,
    `- 再加常用称呼做文本门：\`activation: {characters: [${identifier}], keywords: [称呼一, 称呼二]}\``,
    '- 按需设 `volume_range` / `chapter_range` / `priority`；收窄误命中用 `secondary_keywords` + `selective_logic`。',
    '- 或者：每次写章把本卡 ID 显式放进请求的 `cast` / `pov`（显式 ID 通路，无需 activation）。',
    '- 完整字段表见 references/contracts.md 的「Story Bible 动态激活」。',
  ]
}

// --------------------------------------------------------------------------
// 渲染：世界领域副卡与人物卡
// --------------------------------------------------------------------------

/**
 * 按新契约渲染对象身份 frontmatter；未给卷时返回空列表（旧单目录模式不变）。
 *
 * 卷归属**必须显式声明**：只把文件放进 `characters/volume-01/` 不足以证明它属于第一卷，
 * 而"能被看出"和"已被声明"在跨卷继承、覆盖校验里是两回事。
 *
 * 同时写入 `adoption: {status: candidate}`：自动导入的产物一律从候选起步——
 * 兼容校验只证明已检查与主设定的冲突，**不**自动等于作者确认，也**不**自动晋升主卡。
 *
 * @param {{volume?: unknown, entity_id?: string|null}} options - 卷号与实体 ID。
 * @returns {string[]} frontmatter 身份行，或空列表。
 */
function identityLines(options) {
  const token = normalizeVolumeToken(options.volume)
  if (token === undefined) return []
  const lines = [`scope: ${SCOPE_VOLUME}`, `volume: ${token}`]
  if (options.entity_id) lines.push(`entity_id: ${options.entity_id}`)
  lines.push('adoption: {status: candidate}')
  return lines
}

/**
 * 把酒馆卡内嵌的世界书渲染成本项目的**世界领域卡（副卡）**。
 *
 * 副卡不构成权威设定：世界规则以主卡世界观为准，本卡只作素材，冲突时改本卡。
 *
 * `volume` 给出时按新契约渲染卷归属（默认落在 `world/<卷>/`）；
 * 不给出时保持旧的单目录行为，不写身份字段。
 *
 * @param {import('./character-cards-decode.js').TavernCharacterCard} card - 归一化卡片。
 * @param {object} options - 渲染参数。
 * @param {string} options.world_id - 本卡对象 ID。
 * @param {string} options.last_reviewed - 复核日期（显式输入，不从时钟读取）。
 * @param {string} [options.version] - 卡版本，默认 `0.1.0`。
 * @param {unknown} [options.volume] - 卷号；给出时写身份字段。
 * @param {string|null} [options.entity_id] - 稳定实体 ID。
 * @param {Map<number, string>|null} [options.rawNumbers] - 源文件解析出的数字字面量表，
 *   仅用于附录里的规范 JSON（`1.0` 不能被写成 `1`）。
 * @returns {string} Markdown 全文（以单个 `\n` 结尾）。
 */
export function toWorldDomainCard(card, options) {
  const {
    world_id: worldId,
    last_reviewed: lastReviewed,
    version = '0.1.0',
    volume = null,
    entity_id: entityId = null,
    rawNumbers = null,
  } = options
  const book = isMapping(card.character_book) ? card.character_book : {}
  const name = inline(textOf(book.name)) || `${inline(card.name) || '未命名'}·世界书`
  const note = changelogNote(card)
  const lines = []
  lines.push('---')
  lines.push(`id: ${worldId}`)
  lines.push('type: world-domain')
  lines.push('status: draft')
  lines.push(...identityLines({ volume, entity_id: entityId }))
  lines.push('source:')
  lines.push(`last_reviewed: ${lastReviewed}`)
  lines.push(`version: ${version}`)
  lines.push(`changelog: [{date: ${lastReviewed}, note: ${note}}]`)
  lines.push('depends_on: []')
  lines.push('card_tier: secondary')
  lines.push('secondary_compat: {status: pending}')
  lines.push('---')
  lines.push('')
  lines.push(`# ${name}`)
  lines.push('')
  lines.push('<!--')
  lines.push('本卡由酒馆角色卡内嵌的世界书自动转换，属于**副卡**。')
  lines.push('副卡设定服从主卡世界观：与主卡冲突时改本卡，不得反向影响主卡构建。')
  lines.push('主卡角色与世界观齐备后需跑一次兼容调整（scripts/sync_secondary_cards.py）。')
  lines.push('-->')
  lines.push('')
  lines.push(`> 来源卡：\`${inline(card.source_file) || '（内存）'}\`（酒馆规格 V${card.spec_version}）`)
  lines.push(`> 内容摘要 sha256:${card.digest}`)
  lines.push('')
  lines.push(importMarker(card.source_file || '（内存）', card.digest))
  lines.push('')
  lines.push('## 核心定义')
  lines.push('')
  const description = textOf(book.description).trim()
  if (description) {
    lines.push(...description.split(/\r\n|\r|\n/).map((line) => `> ${line}`))
    lines.push('')
  }
  lines.push('<!-- 待兼容调整：把下列素材改写成与主卡世界观兼容的表述。 -->')
  lines.push('')
  lines.push('## 规则、限制与代价')
  lines.push('')
  lines.push(...characterBookBlock(book))
  lines.push('')
  lines.push('## 对故事的作用')
  lines.push('')
  lines.push('<!-- 说明本领域如何改变角色选择、资源流动或冲突结果；无来源的内容保持 draft。 -->')
  lines.push('')
  lines.push('## 交叉引用')
  lines.push('')
  lines.push(`- 来源角色卡：\`${inline(card.name) || '（未命名）'}\``)
  lines.push(...activationGuidance(worldId))
  lines.push('')
  lines.push('## 待决定 / 待核实')
  lines.push('')
  return `${lines.join('\n')}\n`
}

/**
 * 把归一化角色卡渲染成本项目的人物卡 Markdown（逐字节稳定）。
 *
 * `last_reviewed` 由调用方显式传入（不做时钟读取），以保证确定性。
 * `volume` 给出时按新契约渲染卷归属（默认落在 `characters/<卷>/`）。
 *
 * @param {import('./character-cards-decode.js').TavernCharacterCard} card - 归一化卡片。
 * @param {object} options - 渲染参数。
 * @param {string} options.character_id - 本卡对象 ID。
 * @param {string} options.last_reviewed - 复核日期（显式输入）。
 * @param {string} [options.version] - 卡版本，默认 `0.1.0`。
 * @param {unknown} [options.volume] - 卷号；给出时写身份字段。
 * @param {string|null} [options.entity_id] - 稳定实体 ID。
 * @param {Map<number, string>|null} [options.rawNumbers] - 源文件解析出的数字字面量表，
 *   仅用于附录里的规范 JSON（`1.0` 不能被写成 `1`）。
 * @returns {string} Markdown 全文（以单个 `\n` 结尾）。
 */
export function toProjectCard(card, options) {
  const {
    character_id: characterId,
    last_reviewed: lastReviewed,
    version = '0.1.0',
    volume = null,
    entity_id: entityId = null,
    rawNumbers = null,
  } = options
  const name = inline(card.name) || characterId
  const note = changelogNote(card)
  const lines = []
  lines.push('---')
  lines.push(`id: ${characterId}`)
  lines.push('type: character')
  lines.push('status: draft')
  lines.push(...identityLines({ volume, entity_id: entityId }))
  lines.push('source:')
  lines.push(`last_reviewed: ${lastReviewed}`)
  lines.push(`version: ${version}`)
  lines.push(`changelog: [{date: ${lastReviewed}, note: ${note}}]`)
  lines.push('depends_on: []')
  // 分层与兼容状态：酒馆导入一律是**副卡**，且必须等主卡角色/世界观齐备后做一次兼容调整。
  lines.push('card_tier: secondary')
  lines.push('secondary_compat: {status: pending}')
  lines.push('---')
  lines.push('')
  lines.push(`# ${name}`)
  lines.push('')
  lines.push('<!--')
  lines.push('本卡由酒馆（SillyTavern）角色卡自动转换；导入结果为 draft，不构成已确认设定。')
  lines.push('摘要字段供快速改用，完整原文见文末「酒馆原始字段」，请按本项目标准复核改写后再生效。')
  lines.push('-->')
  lines.push('')
  lines.push(`> 来源文件：\`${inline(card.source_file) || '（内存）'}\``)
  lines.push(`> 酒馆规格：V${card.spec_version}｜内容摘要 sha256:${card.digest}`)
  lines.push('')
  lines.push(importMarker(card.source_file || '（内存）', card.digest))

  // 身份与定位：短摘要 + personality 概要
  lines.push('')
  lines.push('## 身份与定位')
  lines.push('')
  lines.push(REQUIRED_SECTION_BULLETS['## 身份与定位'][0])
  lines.push(REQUIRED_SECTION_BULLETS['## 身份与定位'][1])
  if (card.nickname) lines.push(`- 别称：${clamp(card.nickname, 80)}`)
  const personaLine = firstLine(card.personality) || firstLine(card.description)
  lines.push(`- 一句话人设（读者一眼记住的那句）：${clamp(personaLine, 160)}`)
  if (card.personality.trim()) {
    lines.push('- 性格概括（源自酒馆 personality）：')
    lines.push(...blockquote(card.personality).map((line) => `  ${line}`))
  }
  if (card.tags.length > 0) {
    lines.push('- 酒馆标签：' + card.tags.map((tag) => inline(tag)).join('、'))
  }

  // 欲望 / 能力 / 限制 / 代价：保留模板骨架，留待作者按本项目标准补写
  for (const section of ['## 欲望', '## 能力', '## 限制']) {
    lines.push('')
    lines.push(section)
    lines.push('')
    lines.push(...REQUIRED_SECTION_BULLETS[section])
  }
  for (const section of EMPTY_SECTIONS) {
    lines.push('')
    lines.push(section)
    lines.push('')
  }

  // 外貌 / 穿衣：保留模板骨架
  for (const section of ['## 外貌', '## 穿衣']) {
    lines.push('')
    lines.push(section)
    lines.push('')
    lines.push(...REQUIRED_SECTION_BULLETS[section])
  }

  // 对话指纹：从 mes_example 与 first_mes 抽取可复用样本
  lines.push('')
  lines.push('## 对话指纹')
  lines.push('')
  const samples = dialogueSamples(card)
  const fingerprint = REQUIRED_SECTION_BULLETS['## 对话指纹']
  for (const bullet of fingerprint) {
    lines.push(bullet)
    if (bullet.startsWith('- 口吻基调') && samples.length > 0) {
      lines.push(`  - 参考：${clamp(samples[0], 120)}`)
    }
    // 注意：源实现的 `- 标志性对话样本` 分支永不可达（骨架里没有这一条），此处照抄现状。
    if (bullet.startsWith('- 标志性对话样本')) {
      if (samples.length > 0) {
        for (const sample of samples.slice(0, 2)) lines.push(`  - ${clamp(sample, 160)}`)
      } else {
        lines.push('  - ')
      }
    }
  }

  // 登场设计：scenario → 首秀场景；first_mes 首行 → 第一句台词
  lines.push('')
  lines.push('## 登场设计')
  lines.push('')
  lines.push(`- 首秀场景（地点 + 情境 + 正在做的事）：${clamp(card.scenario, 240)}`)
  lines.push(`- 第一句台词：${clamp(firstLine(card.first_mes), 200)}`)
  lines.push('- 读者记住的第一个特征（动作 / 物件 / 伤势 / 反差）：')
  lines.push('- 首秀钩子（可选，出场时埋下的悬念或伏笔）：')

  // 交叉引用
  lines.push('')
  lines.push('## 交叉引用')
  lines.push('')
  lines.push('- 所属势力 / 阵营：')
  lines.push('- 标签：' + card.tags.map((tag) => inline(tag)).join('、'))
  lines.push('- 关联人物 ID：')
  lines.push('- 关联地点 / 物品 / 剧情线 ID：')

  // 注入门提示：导入卡默认没有 activation，必须让作者知道否则永远不会自动生效。
  lines.push(...activationGuidance(characterId))

  // 酒馆原始字段附录：原文保留 + 围栏转义，供作者筛选改写
  lines.push('')
  lines.push('## 酒馆原始字段')
  lines.push('')
  lines.push('<!-- 以下为酒馆角色卡原文（原文保留 + 围栏转义，非逐字节复制；原始字节以元信息里的 sha256 与源文件核对）；本节不参与设定生效与激活。 -->')
  lines.push('')
  lines.push('### 元信息')
  lines.push('')
  lines.push(`- 来源文件：${card.source_file || '（内存）'}`)
  lines.push(`- 规格版本：V${card.spec_version}`)
  lines.push(`- 内容摘要：sha256:${card.digest}`)
  lines.push(`- creator：${inline(card.creator) || '（无）'}`)
  lines.push(`- character_version：${inline(card.character_version) || '（无）'}`)
  lines.push('- tags：' + (card.tags.map((tag) => inline(tag)).join('、') || '（无）'))
  for (const field of RAW_TEXT_FIELDS) {
    const value = card[field]
    lines.push('')
    lines.push(`### ${field}`)
    lines.push('')
    lines.push(...fence(value))
  }
  lines.push('')
  lines.push('### alternate_greetings')
  lines.push('')
  if (card.alternate_greetings.length > 0) {
    let index = 0
    for (const greeting of card.alternate_greetings) {
      index += 1
      lines.push(`#### 备用开场 ${index}`)
      lines.push('')
      lines.push(...fence(greeting))
      lines.push('')
    }
  } else {
    lines.push('（无）')
  }
  lines.push('')
  lines.push('### character_book（内嵌世界书）')
  lines.push('')
  lines.push(...characterBookBlock(card.character_book))
  lines.push('')
  lines.push('### extensions')
  lines.push('')
  lines.push(...fence(canonicalJson(card.extensions ?? {}, rawNumbers), 'json'))
  if (card.extra_fields && Object.keys(card.extra_fields).length > 0) {
    lines.push('')
    lines.push('### 其他字段')
    lines.push('')
    lines.push(...fence(canonicalJson(card.extra_fields, rawNumbers), 'json'))
  }
  lines.push('')
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

/**
 * 从 mes_example 按 `<START>` 分块，回退到 first_mes 的单行样本。
 * @param {import('./character-cards-decode.js').TavernCharacterCard} card - 归一化卡片。
 * @returns {string[]} 单行对话样本。
 */
function dialogueSamples(card) {
  const samples = []
  const raw = card.mes_example.trim()
  if (raw) {
    // 源实现用 `re.split(r"(?im)^\s*<START>\s*$", raw)`：逐行匹配的 `<START>` 分隔行。
    const blocks = raw.split(/^[ \t]*<START>[ \t]*\r?$/im)
    for (const block of blocks) {
      const text = block.split(/\s+/).filter((part) => part !== '').join(' ')
      if (text) samples.push(text)
    }
  }
  if (samples.length === 0) {
    const first = firstLine(card.first_mes)
    if (first) samples.push(first)
  }
  return samples
}

/**
 * 计算文本的 sha256 摘要（裸十六进制）。渲染层不直接使用，仅供调用方核对台账。
 * @param {string} text - 文本。
 * @returns {string} 小写十六进制摘要。
 */
export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 供测试与调用方核对：本模块内联的合法 ID 正则源码。 */
export const ID_REGEX_SOURCE = ID_PATTERN

/** 供测试与调用方核对：本模块内联的占位符正则源码。 */
export const PLACEHOLDER_REGEX_SOURCE = PLACEHOLDER_PATTERN

/** 文件名派生时的基础名工具（与 `node:path` 同义，导出便于测试对齐）。 */
export { basename }
