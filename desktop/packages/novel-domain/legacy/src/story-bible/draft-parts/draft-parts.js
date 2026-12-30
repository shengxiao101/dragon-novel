/**
 * P6 卷纲草案的只读取数层（R4 拆分自 volume_outline_draft.py）。
 *
 * 本模块**只读**：扫描 Story Bible 文档、复核阶段输入漂移、统计单元/章节进度、
 * 判定字段完整性、产出质量审计。绝不写文件，也不组装草案包（那在 `draft-build`）。
 *
 * 确定性：所有目录遍历都按显式给出的键排序；同一输入两次调用结果一致。
 *
 * 依赖说明：`../p-phases.js`（来源快照与摘要）与 `../identity.js`（本卷角色对象与清单）
 * 是其它移植批次（C 阶段·迁移·卷纲 / D 事务引擎·身份）的目标文件；这两个模块与
 * `../contracts.js` 一样是**同批次之外**的交付物，本模块按名导入它们，缺失时由
 * Node 在加载阶段直接报模块缺失——不静默降级、也不返回编造的结果。
 *
 * @module story-bible/draft-parts/draft-parts
 */

import { readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { parseJson } from '../../lib/json.js'
import { sha256FileSync } from '../../lib/hashing.js'
import { DERIVED_ROOT_PARTS } from '../../lib/paths.js'
import { parseFrontmatter } from '../contracts.js'
import { checkVolumeRoster, volumeCharacterObjects } from '../identity.js'
import { snapshotDigest, sourceSnapshot } from '../p-phases.js'
import { CHAPTER_FIELDS, GATE_FIELDS, REFINEMENT_ROUNDS } from '../p6-state.js'
import { readSourceText } from '../textcache.js'

/** 稳定 ID 形状（`SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL` 前缀 + 大写/数字/中文段）。 */
const ID_RE = /^(?:SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL)-[A-Z0-9\u4e00-\u9fff]+(?:-[A-Z0-9\u4e00-\u9fff]+)*$/

/** 单元卡编号：`EPISODE` / `单元` 结尾的编号。 */
const UNIT_RE = /(?:EPISODE|单元)[-_ ]?(\d+)$/i

/** 章节卡编号：`CHAPTER` / `章节` 结尾的 `单元-章节`。 */
const CHAPTER_RE = /(?:CHAPTER|章节)[-_ ]?(\d+)[-_ ](\d+)$/i

/**
 * 草案未经过当前摘要确认，不能转换为变更计划。
 *
 * 对应 Python 的 `class DraftConfirmationError(ValueError)`。
 */
export class DraftConfirmationError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'DraftConfirmationError'
  }
}

/**
 * 卷 ID 必须是单一目录名（不能是 `.` / `..` / 含分隔符）。
 * @param {string} value - 卷 ID。
 * @returns {string} 规范化后的卷目录名。
 * @throws {Error} `volume_id 必须是单一目录名`（文案逐字照抄源实现）。
 */
export function volumeName(value) {
  const normalized = String(value).trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!normalized || normalized.includes('/') || normalized === '.' || normalized === '..' || normalized.includes('..')) {
    throw new Error('volume_id 必须是单一目录名')
  }
  return normalized
}

/**
 * 读 JSON 文件并强制成对象；任何读取/解析失败都返回 `{}`。
 *
 * 与源实现一致：文件不存在、非法 UTF-8、JSON 语法错误、顶层不是对象——四种情况
 * 一律静默降级成空对象（调用方按"没有记录"处理）。
 * @param {string} path - 文件路径。
 * @returns {Record<string, unknown>} 对象；失败时为空对象。
 */
function readJsonObject(path) {
  try {
    const value = parseJson(readSourceText(path)).value
    return isPlainObject(value) ? value : {}
  } catch {
    return {}
  }
}

/**
 * 扫描 Story Bible 下的 `*.md` 文档（排除 `_meta` / `_sources` / 派生目录）。
 * @param {string} root - story-bible 目录。
 * @returns {Array<{path: string, metadata: Record<string, unknown>, text: string}>} 文档列表。
 */
function documents(root) {
  const found = []
  if (!isDirectory(root)) return found
  for (const path of walkFiles(root).sort(compareByRelativePosixCasefold(root))) {
    if (!path.toLowerCase().endsWith('.md')) continue
    const parts = relativePosixParts(root, path)
    if (parts.length !== 0 && isExcludedTop(parts[0])) continue
    let text
    try {
      text = readSourceText(path)
    } catch {
      continue
    }
    const [metadata, issues] = parseFrontmatter(text)
    if (issues.length === 0 && isPlainObject(metadata)) {
      found.push({ path, metadata, text })
    }
  }
  return found
}

/**
 * 正文里出现过的标签集合（跳过 frontmatter 区）。
 *
 * 行首的 `#-* ` 与空白先去掉，再按第一个 `:` / `：` 取左半。
 * @param {string} text - 文档正文。
 * @returns {Set<string>} 标签集合。
 */
function labels(text) {
  const found = new Set()
  let inFrontmatter = false
  for (const line of splitLines(text)) {
    if (line.trim() === '---') {
      inFrontmatter = !inFrontmatter
      continue
    }
    if (inFrontmatter) continue
    const value = stripLeadCharacters(line.trim()).trim()
    if (!value) continue
    found.add(splitLabel(value)[0].trim())
  }
  return found
}

/**
 * 已填写的标签集合（内容非空且不是占位词）。
 *
 * 占位词：`待作者确认` / `TBD` / `TODO` / `待填写`。
 * @param {string} text - 文档正文。
 * @returns {Set<string>} 已填写标签集合。
 */
function filledLabels(text) {
  const filled = new Set()
  let inFrontmatter = false
  for (const line of splitLines(text)) {
    if (line.trim() === '---') {
      inFrontmatter = !inFrontmatter
      continue
    }
    if (inFrontmatter) continue
    const value = stripLeadCharacters(line.trim()).trim()
    if (!value) continue
    if (!value.includes(':') && !value.includes('：')) continue
    const [label, content] = splitLabel(value)
    if (content.trim() && !PLACEHOLDER_VALUES.has(content.trim())) {
      filled.add(label.trim())
    }
  }
  return filled
}

/** 视为"未填写"的占位值。 */
const PLACEHOLDER_VALUES = new Set(['待作者确认', 'TBD', 'TODO', '待填写'])

/**
 * 收集库内稳定 ID 与输入指纹清单（路径相对 story-bible 目录）。
 * @param {string} root - story-bible 目录。
 * @param {boolean} [includeVolumes] - 是否把 `volumes/` 下的文档算作输入。
 * @returns {{ids: Set<string>, inputs: Array<{path: string, sha256: string}>}} ID 集合与输入清单。
 */
function idsAndInputs(root, includeVolumes = true) {
  const ids = new Set()
  const inputs = []
  for (const { path, metadata } of documents(root)) {
    const parts = relativePosixParts(root, path)
    if (!includeVolumes && parts.length !== 0 && parts[0] === 'volumes') continue
    const itemId = metadata.id
    if (typeof itemId === 'string' && ID_RE.test(itemId)) ids.add(itemId)
    try {
      inputs.push({ path: parts.join('/'), sha256: sha256FileSync(path) })
    } catch {
      continue
    }
  }
  return { ids, inputs }
}

/**
 * 读取某卷某子阶段的生成记录。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {string} subphase - 子阶段（`P6a`…`P6d`）。
 * @returns {Record<string, unknown>} 记录对象；缺失或非法时为空对象。
 */
function record(root, volume, subphase) {
  return readJsonObject(join(root, '_meta', '卷纲生成记录', `${volume}-${subphase}.json`))
}

/**
 * 本卷角色准备状态（**结构化**，只读）。
 *
 * 为什么必须把它与"能不能出草案"分开：旧实现把"本卷角色卡不存在"直接塞进
 * `blocking_reasons`，于是**生成"建卡计划"本身要求先有卡**——而 P6a 的变更项恰恰
 * 就是建卡。这是一个循环，实测表现为"什么都做不了"。
 *
 * 现在这两件事各归各的：
 *
 * - `ready=false` 只说明**本卷卷纲不能进入有效状态**；
 * - 它**不再**阻止输出"缺角色卡的准备计划"（方案 6.1.7）。
 *
 * 判定按**对象级**规则（与 `p_phases.volume_characters_ready` 同一套）：
 * 目录里有文件不算数，必须能解析出 `type: character` 且有稳定 ID 的对象；
 * 同实体在本卷有两个有效对象时算冲突（不按路径顺序选首项）。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {Record<string, unknown>} 准备状态报告（`volume`、`ready`、`object_ids`、
 *   `entity_ids`、`unconfirmed`、`candidates_pending`、`invalid`、`conflicts`、
 *   `missing_required`、`manifest_present`、`reasons`）。
 */
export function characterPreparation(root, volume) {
  const objects = volumeCharacterObjects(root, volume)
  const report = checkVolumeRoster(root, volume)
  // 门槛按**本卷 required 集合**施加：未采用的候选副卡正文不完整是正常状态，
  // 不能因为它在目录里就把整卷判成未就绪（方案 2.9-2、T27）。
  //
  // 清单存在时以清单为准（含"清单里 required 为空、只登记了候选"的情形：
  // 那时没有任何卡是 required）；只有清单缺失时才回退到旧语义。
  const requiredEntities = new Set(
    (report.required ?? []).filter((item) => item?.entity_id).map((item) => String(item.entity_id)),
  )
  const nonRequired = new Set(
    [...(report.candidates ?? []), ...(report.excluded ?? [])]
      .filter((item) => item?.entity_id)
      .map((item) => String(item.entity_id)),
  )
  const manifestPresent = Boolean(report.manifest_present)
  const unconfirmed = []
  const candidatesPending = []
  const invalid = []
  for (const card of objects) {
    const relative = String(card.path ?? '')
    const entityId = String(card.entity_id ?? card.id ?? '')
    let required
    if (manifestPresent) {
      required = requiredEntities.has(entityId) && !nonRequired.has(entityId)
    } else {
      required = true
    }
    if (!card.id) invalid.push(relative)
    if (card.status !== 'confirmed') (required ? unconfirmed : candidatesPending).push(relative)
  }
  const conflicts = [...(report.conflicts ?? [])]
  const reasons = []
  if (objects.length === 0) {
    reasons.push(
      `本卷还没有有效角色对象：characters/${volume}/ 里必须能解析出 type: character 的对象卡`
      + '（目录里放文件不算数）；请先建立本卷角色对象',
    )
  }
  for (const relative of invalid) reasons.push(`分卷角色卡缺少稳定 ID：${relative}`)
  for (const relative of unconfirmed) reasons.push(`分卷角色卡必须先 confirmed：${relative}`)
  for (const conflict of conflicts) {
    reasons.push(
      `实体 ${conflict.entity_id} 在 ${conflict.volume || volume} 有多个有效对象：`
      + (conflict.objects ?? []).map((item) => String(item?.path)).join('、')
      + '；必须明确保留一个',
    )
  }
  // Python 的 `if report.get("missing_required"):` 判的是**空列表为假**；JS 里 `[]` 是真值，
  // 照抄会让"一个都不缺"的正常库凭空多出一条缺失理由，并连带改变 preparation_reasons
  // 与整个 plan_digest。这里显式判长度。
  if ((report.missing_required ?? []).length > 0) {
    reasons.push(
      'required 角色缺少本卷有效对象：'
      + report.missing_required.map((item) => String(item?.entity_id)).join('、'),
    )
  }
  return {
    volume,
    ready: reasons.length === 0,
    object_ids: sortedUnique(objects, 'id'),
    entity_ids: sortedUnique(objects, 'entity_id'),
    unconfirmed: [...unconfirmed].sort(compareCodeUnits),
    candidates_pending: [...candidatesPending].sort(compareCodeUnits),
    invalid: [...invalid].sort(compareCodeUnits),
    conflicts,
    missing_required: (report.missing_required ?? []).map((item) => String(item?.entity_id)),
    manifest_present: manifestPresent,
    reasons,
  }
}

/**
 * 卷纲文档（路径、正文、标签、frontmatter 对象）。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {{path: string, text: string, labels: Set<string>, metadata: Record<string, unknown>}} 卷纲信息。
 */
function outline(root, volume) {
  const path = join(root, 'volumes', volume, '卷纲.md')
  let text = ''
  try {
    text = readSourceText(path)
  } catch {
    text = ''
  }
  let [metadata, issues] = parseFrontmatter(text)
  if (issues.length > 0) metadata = {}
  return { path, text, labels: labels(text), metadata }
}

/**
 * P6 的来源清单（**相对项目根**，与 `write_set` 同源）。
 *
 * 这是 P6 唯一的来源枚举入口：草案生成、确认核对、上游漂移复核、以及旧 packet 的
 * 来源范围重新枚举都必须走它——四处若各写一份，摘要就会因前缀不同而互相不等。
 * @param {string} root - story-bible 目录（其**目录名**作为清单前缀）。
 * @param {string} volume - 卷 ID。
 * @param {string} subphase - 子阶段。
 * @param {string} [granularity] - 粒度（`unit` 或 `chapter`）。
 * @param {number|undefined} [unitNumber] - 本次产出的单元号。
 * @returns {string[]} 相对项目根的来源路径清单。
 */
function p6SourcePaths(root, volume, subphase, granularity = 'unit', unitNumber = undefined) {
  const prefix = `${basename(root)}/`
  return phaseInputs(root, volume, subphase, granularity, unitNumber)
    .map((item) => prefix + String(item.path))
}

/**
 * 从确认记录的 artifact 路径还原单元号（`volumes/…/单元/01.md` → `1`）。
 *
 * 仅作为**没有 `source_selector` 的旧记录**的兜底。新记录把来源选择规则原样写进
 * 记录（见 {@link recordSelector}），不再需要猜——猜测会在"单元号从 1 递增到 2"时
 * 给出与确认时不同的规则，从而恒报漂移。
 * @param {Record<string, unknown>} record - 确认记录。
 * @returns {number|undefined} 单元号，推断不出时 `undefined`。
 */
function recordUnitNumber(record) {
  const stored = record?.artifact_digests
  if (!isPlainObject(stored)) return undefined
  const numbers = []
  for (const relative of Object.keys(stored)) {
    const parts = pathParts(relative)
    parts.forEach((part, index) => {
      if ((part === '单元' || part === 'episodes') && index + 1 < parts.length) {
        const number = unitNumberFromName(parts[index + 1])
        if (number !== undefined) numbers.push(number)
      }
    })
  }
  return numbers.length > 0 ? Math.max(...numbers) : undefined
}

/**
 * 确认记录里保存的**来源选择规则**（新记录才有）。
 *
 * 必须原样保存：P6 的来源范围取决于"本次要产出哪一单元"，这个参数只存在于当时的
 * 草案上下文里，事后无法从产物可靠还原（实测：按产物推断会在单元号推进后得到不同
 * 规则，于是 P6d 复核 P6c 恒报"输入摘要已漂移"）。
 * @param {Record<string, unknown>} record - 确认记录。
 * @returns {Record<string, unknown>|undefined} 选择规则；旧记录没有时为 `undefined`。
 */
function recordSelector(record) {
  const selector = record?.source_selector
  return isPlainObject(selector) && Object.keys(selector).length > 0 ? { ...selector } : undefined
}

/**
 * 复核某条确认记录时的来源清单与选择规则。
 *
 * 优先用记录里保存的规则（口径与确认时**完全一致**）；旧记录没有该字段时，
 * 退化为"从产物推断单元号"的尽力而为版本。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {string} phase - 子阶段。
 * @param {Record<string, unknown>} record - 确认记录。
 * @returns {{inputs: string[], selector: Record<string, unknown>}} 来源清单与选择规则。
 */
function p6RecordInputs(root, volume, phase, record) {
  const stored = recordSelector(record)
  if (stored !== undefined) {
    const subphase = String(stored.subphase || phase)
    const granularity = String(stored.granularity || 'unit')
    const rawUnit = stored.unit_number
    const unit = typeof rawUnit === 'number' && Number.isInteger(rawUnit) ? rawUnit : undefined
    return { inputs: p6SourcePaths(root, volume, subphase, granularity, unit), selector: stored }
  }
  const unit = recordUnitNumber(record)
  return {
    inputs: p6SourcePaths(root, volume, phase, 'unit', unit),
    selector: p6Selector(basename(root), volume, phase),
  }
}

/**
 * P6 来源快照的选择规则（重新枚举来源范围时按它还原同一份清单）。
 * @param {string} storyBibleDir - story-bible 目录名。
 * @param {string} volume - 卷 ID。
 * @param {string} subphase - 子阶段。
 * @param {string} [granularity] - 粒度。
 * @param {number|undefined} [unitNumber] - 单元号。
 * @returns {Record<string, unknown>} 选择规则对象（字段名保持 snake_case）。
 */
function p6Selector(storyBibleDir, volume, subphase, granularity = 'unit', unitNumber = undefined) {
  return {
    kind: 'p6',
    story_bible_dir: storyBibleDir,
    volume,
    subphase,
    granularity,
    unit_number: typeof unitNumber === 'number' && Number.isInteger(unitNumber) ? unitNumber : null,
  }
}

/**
 * 返回用于漂移检测的阶段输入，不把生成记录当作故事证据。
 *
 * `volumes/<volume>/卷纲.md`、`阶段节拍.md`、`单元/*.md`、`章节/*.md` 按子阶段与粒度
 * 分别纳入；库内其余文档（不含 `volumes/`）始终作为输入。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {string} subphase - 子阶段。
 * @param {string} [granularity] - 粒度。
 * @param {number|undefined} [unitNumber] - 单元号。
 * @returns {Array<{path: string, sha256: string}>} 按路径排序的输入清单（路径相对 story-bible 目录）。
 */
function phaseInputs(root, volume, subphase, granularity = 'unit', unitNumber = undefined) {
  const { inputs } = idsAndInputs(root, false)
  const base = join(root, 'volumes', volume)
  const paths = []
  if (subphase === 'P6b' || subphase === 'P6c' || subphase === 'P6d') {
    paths.push(join(base, '卷纲.md'))
  }
  if (subphase === 'P6c' || subphase === 'P6d') {
    paths.push(join(base, '阶段节拍.md'))
  }
  if (subphase === 'P6d' && isDirectory(join(base, '单元'))) {
    paths.push(...listFiles(join(base, '单元')).filter(isMarkdown).sort(compareCodeUnits))
  }
  if (subphase === 'P6d' && isDirectory(join(base, '章节'))) {
    paths.push(...listFiles(join(base, '章节')).filter(isMarkdown).sort(compareCodeUnits))
  }
  if (subphase === 'P6c' && granularity === 'chapter' && unitNumber !== undefined && unitNumber !== null) {
    paths.push(join(base, '单元', `${pad2(unitNumber)}.md`))
    const chapterDir = join(base, '章节')
    if (isDirectory(chapterDir)) {
      const pattern = globToRegExp(`${pad2(unitNumber)}-*.md`, false)
      paths.push(...listFiles(chapterDir).filter((path) => pattern.test(basename(path))).sort(compareCodeUnits))
    }
  }
  // `base / "单元"` 的通配是**时间不稳**的：P6c 确认自己要产出的那一张单元卡，
  // 于是这张卡"确认前不存在、确认后存在"——若把它算进来源，确认记录的 input_digest
  // 会随之后出现的文件永久漂移（实测：P6d 复核 P6c 时报"输入摘要已漂移"）。
  // 真正属于 P6c 审阅依据的是**已确认的前置单元**：只取编号严格小于本次的。
  const unitDir = join(base, '单元')
  if (subphase === 'P6c' && granularity === 'unit' && unitNumber !== undefined && unitNumber !== null && isDirectory(unitDir)) {
    paths.push(...listFiles(unitDir)
      .filter((path) => {
        const number = unitNumberFromName(basename(path))
        return number !== undefined && number < unitNumber
      })
      .sort(compareCodeUnits))
  }
  const known = new Set(inputs.map((item) => item.path))
  for (const path of paths) {
    if (!isFile(path)) continue
    const relative = relativePosix(root, path)
    if (known.has(relative)) continue
    inputs.push({ path: relative, sha256: sha256FileSync(path) })
  }
  return inputs.sort((left, right) => {
    const a = left.path.toLowerCase()
    const b = right.path.toLowerCase()
    if (a !== b) return a < b ? -1 : 1
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
  })
}

/**
 * 从 `01.md` 这类单元文件名取编号；取不到返回 `undefined`。
 * @param {string} name - 文件名（可带目录，只取最后一段）。
 * @returns {number|undefined} 编号。
 */
function unitNumberFromName(name) {
  const stem = fileStem(basename(name))
  return /^\d+$/.test(stem) ? Number.parseInt(stem, 10) : undefined
}

/**
 * 对照本卷各子阶段的生成记录，核对它们写下的作者配置摘要。
 *
 * 为什么单独做一次：`recordDrift` 核的是输入与产物摘要，配置**不在**产物清单里
 * ——配置改了、卷纲没变，产物摘要照样对得上，旧记录看起来完全有效。
 * 只有把"这一卷是按哪一版配置写的"单独比一次，才能把它变成可定位的失配（方案 7.4）。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {string} expectedDigest - 当前有效作者配置的摘要；空串表示不核对。
 * @returns {string[]} 失配原因清单。
 */
function policyRecordDrift(root, volume, expectedDigest) {
  if (!expectedDigest) return []
  const reasons = []
  const recordDir = join(root, '_meta', '卷纲生成记录')
  if (!isDirectory(recordDir)) return reasons
  const pattern = globToRegExp(`${volume}-*.json`, false)
  const candidates = listFiles(recordDir)
    .filter((path) => pattern.test(basename(path)))
    .sort(compareByNameCasefold)
  for (const path of candidates) {
    let payload
    try {
      payload = parseJson(readSourceText(path)).value
    } catch {
      continue
    }
    if (!isPlainObject(payload)) continue
    const recorded = payload.authoring_policy_digest
    if (typeof recorded !== 'string' || !recorded) continue
    if (recorded !== expectedDigest) {
      reasons.push(
        `${relativePosix(root, path)} 记录的作者配置摘要与当前有效配置不一致：`
        + `应重新核对本卷计划（记录 ${[...recorded].slice(0, 12).join('')}…，当前 ${[...expectedDigest].slice(0, 12).join('')}…）`,
      )
    }
  }
  return reasons
}

/**
 * 核对一条确认记录的输入摘要与产物摘要是否仍然成立。
 *
 * **不报错，只报原因**：漂移是正常状态（上游改了就要重新审阅），调用方按清单决定
 * 是否阻塞。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {string} phase - 子阶段。
 * @param {Record<string, unknown>} record - 确认记录。
 * @param {string[]} artifactPaths - 本次认定的产物路径。
 * @returns {string[]} 漂移原因清单；记录本身有效时为空数组。
 */
function recordDrift(root, volume, phase, record, artifactPaths) {
  const reasons = []
  if (record?.status !== 'confirmed') {
    reasons.push(`${phase} 必须先有已确认的生成记录`)
    return reasons
  }
  if (!record?.input_digest) {
    reasons.push(`${phase} 确认记录缺少 input_digest，无法复核输入摘要`)
  }
  if (!isPlainObject(record?.artifact_digests)) {
    reasons.push(`${phase} 确认记录缺少 artifact_digests，无法复核产物`)
  }
  const { inputs: recordInputs, selector: recordSelectorValue } = p6RecordInputs(root, volume, phase, record)
  const expectedSnapshot = sourceSnapshot(dirname(root), recordInputs, { selector: recordSelectorValue })
  const expectedDigest = snapshotDigest(expectedSnapshot, phase)
  if (record?.input_digest && (record.effective_input_digest ?? record.input_digest) !== expectedDigest) {
    reasons.push(`${phase} 输入摘要已漂移，必须重新审阅上游输入`)
  }
  const stored = record?.artifact_digests
  if (isPlainObject(stored)) {
    const expectedPaths = new Set(artifactPaths.map((path) => relativePosix(root, path)))
    for (const relative of Object.keys(stored)) expectedPaths.add(relative)
    for (const relative of [...expectedPaths].sort(compareCodeUnits)) {
      const parts = pathParts(relative)
      if (isAbsoluteLike(relative) || parts.includes('..')) {
        reasons.push(`${phase} 记录包含越界产物路径：${relative}`)
        continue
      }
      const path = join(root, ...parts)
      if (!isFile(path)) {
        reasons.push(`${phase} 产物缺失：${relative}`)
      } else if (!Object.hasOwn(stored, relative)) {
        // 记录从未登记这个产物：文件内容与记录无关，报"漂移"是把原因说反了。
        reasons.push(`${phase} 记录未登记该产物的摘要：${relative}`)
      } else if (stored[relative] !== sha256FileSync(path)) {
        // Later approved arc rounds refine the same outline. Accept only the
        // recorded replacement chain and a successor whose current inputs match.
        const successor = phase === 'P6a' ? readJsonObject(join(root, '_meta', '卷纲生成记录', `${volume}-P6b.json`)) : null
        const replacement = successor?.approved_replacements?.[relative]
        let approved = false
        if (successor?.status === 'confirmed' && replacement?.from === stored[relative] && replacement.to === sha256FileSync(path)) {
          const selected = p6RecordInputs(root, volume, 'P6b', successor)
          approved = snapshotDigest(sourceSnapshot(dirname(root), selected.inputs, { selector: selected.selector }), 'P6b') === successor.effective_input_digest
        }
        if (!approved) reasons.push(`${phase} 产物已漂移：${relative}`)
      }
    }
  }
  return reasons
}

/**
 * 单元卡的编号（依次尝试文件名、`episode_id`、`id`）。
 * @param {string} path - 单元卡路径。
 * @param {Record<string, unknown>} metadata - frontmatter 对象。
 * @returns {number|undefined} 单元号。
 */
function unitNumberOf(path, metadata) {
  for (const value of [fileStem(basename(path)), metadata?.episode_id, metadata?.id]) {
    if (typeof value !== 'string') continue
    const match = UNIT_RE.exec(value)
    if (match) return Number.parseInt(match[1], 10)
    if (/^\d+$/.test(value)) return Number.parseInt(value, 10)
  }
  return undefined
}

/**
 * 扫描某卷的单元卡（`volumes/<volume>/单元/*.md`）。
 *
 * `frontmatter` 无法解析、编号缺失或重复的卡会被记入 `issues` 并**跳过**。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {{units: Map<number, {path: string, metadata: Record<string, unknown>, text: string}>, issues: string[]}} 单元卡与问题清单。
 */
function units(root, volume) {
  const unitDir = join(root, 'volumes', volume, '单元')
  /** @type {Map<number, {path: string, metadata: Record<string, unknown>, text: string}>} */
  const result = new Map()
  const issues = []
  if (!isDirectory(unitDir)) return { units: result, issues }
  const candidates = listFiles(unitDir).filter(isMarkdown).sort(compareByNameCasefold)
  for (const path of candidates) {
    let text
    try {
      text = readSourceText(path)
    } catch {
      issues.push(`无法读取单元卡：${basename(path)}`)
      continue
    }
    const [metadata, parseIssues] = parseFrontmatter(text)
    if (parseIssues.length > 0) {
      issues.push(`单元卡 frontmatter 无法解析：${basename(path)}`)
      continue
    }
    const number = unitNumberOf(path, metadata)
    if (number === undefined) {
      issues.push(`单元卡缺少可解析编号：${basename(path)}`)
      continue
    }
    if (result.has(number)) {
      issues.push(`单元编号重复：${pad2(number)}`)
      continue
    }
    result.set(number, { path, metadata, text })
  }
  return { units: result, issues }
}

/**
 * 章节卡的编号（依次尝试文件名、`chapter_id`、`id`）。
 * @param {string} path - 章节卡路径。
 * @param {Record<string, unknown>} metadata - frontmatter 对象。
 * @returns {[number, number]|undefined} `[单元号, 章节号]`。
 */
function chapterNumberOf(path, metadata) {
  for (const value of [fileStem(basename(path)), metadata?.chapter_id, metadata?.id]) {
    if (typeof value !== 'string') continue
    const match = CHAPTER_RE.exec(value)
    if (match) return [Number.parseInt(match[1], 10), Number.parseInt(match[2], 10)]
  }
  return undefined
}

/**
 * 扫描某卷的章节卡（`volumes/<volume>/章节/*.md`）。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {{chapters: Map<string, {path: string, metadata: Record<string, unknown>, text: string}>, issues: string[]}} 章节卡与问题清单（键为 `"<unit>:<chapter>"`）。
 */
function chapters(root, volume) {
  const chapterDir = join(root, 'volumes', volume, '章节')
  /** @type {Map<string, {path: string, metadata: Record<string, unknown>, text: string}>} */
  const result = new Map()
  const issues = []
  if (!isDirectory(chapterDir)) return { chapters: result, issues }
  const candidates = listFiles(chapterDir).filter(isMarkdown).sort(compareByNameCasefold)
  for (const path of candidates) {
    let text
    try {
      text = readSourceText(path)
    } catch {
      issues.push(`无法读取章节卡：${basename(path)}`)
      continue
    }
    const [metadata, parseIssues] = parseFrontmatter(text)
    if (parseIssues.length > 0) {
      issues.push(`章节卡 frontmatter 无法解析：${basename(path)}`)
      continue
    }
    const number = chapterNumberOf(path, metadata)
    if (number === undefined) {
      issues.push(`章节卡缺少可解析编号：${basename(path)}`)
      continue
    }
    const key = `${number[0]}:${number[1]}`
    if (result.has(key)) {
      issues.push(`章节编号重复：单元 ${pad2(number[0])} / 章节 ${pad2(number[1])}`)
      continue
    }
    result.set(key, { path, metadata, text })
  }
  return { chapters: result, issues }
}

/**
 * 下一个章节号与本卷章节阻断清单。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {number} unitNumber - 单元号。
 * @param {number|undefined|null} requested - 调用方请求的章节号；不匹配则阻断。
 * @returns {{next: number, blocking: string[]}} 下一个章节号与阻断原因。
 */
function chapterProgress(root, volume, unitNumber, requested) {
  const { chapters: all, issues } = chapters(root, volume)
  const blocking = [...issues]
  const existing = [...all.keys()]
    .map((key) => key.split(':').map((part) => Number.parseInt(part, 10)))
    .filter((parts) => parts[0] === unitNumber)
    .sort((left, right) => left[1] - right[1])
  const expected = existing.length > 0 ? existing[existing.length - 1][1] + 1 : 1
  if (existing.length > 0) {
    const present = new Set(existing.map((parts) => parts[1]))
    const missing = []
    for (let number = 1; number < expected; number += 1) {
      if (!present.has(number)) missing.push(number)
    }
    if (missing.length > 0) {
      blocking.push('章节编号不连续，缺少：' + missing.map((n) => `${pad2(unitNumber)}-${pad2(n)}`).join(', '))
    }
    for (const parts of existing) {
      const metadata = all.get(`${parts[0]}:${parts[1]}`)?.metadata
      if (metadata?.status !== 'confirmed') {
        blocking.push(`前置章节必须先标记为 confirmed：单元 ${pad2(unitNumber)}`)
      }
    }
  }
  if (requested !== undefined && requested !== null && requested !== expected) {
    blocking.push(`下一个章节应为 ${pad2(unitNumber)}-${pad2(expected)}，不能跳号或重复生成`)
  }
  return { next: expected, blocking }
}

/**
 * 章节卡缺失字段清单（按 {@link CHAPTER_FIELDS} 的固定顺序）。
 * @param {Record<string, unknown>} metadata - frontmatter 对象。
 * @param {string} text - 章节卡正文。
 * @returns {string[]} 缺失字段名。
 */
function chapterFieldMissing(metadata, text) {
  const missing = []
  for (const field of CHAPTER_FIELDS) {
    let present
    if (field === 'chapter_id') {
      present = typeof metadata?.chapter_id === 'string' && metadata.chapter_id.trim() !== ''
    } else if (field === 'parent_unit_id') {
      present = typeof metadata?.parent_unit_id === 'string' && metadata.parent_unit_id.trim() !== ''
    } else if (field === '前置章节') {
      present = Array.isArray(metadata?.depends_on) || sectionHasContent(text, field)
    } else {
      present = sectionHasContent(text, field)
    }
    if (!present) missing.push(field)
  }
  return missing
}

/**
 * 单元卡缺失的门禁字段清单（按 `GATE_FIELDS.P6c` 的固定顺序）。
 * @param {Record<string, unknown>} metadata - frontmatter 对象。
 * @param {string} text - 单元卡正文。
 * @returns {string[]} 缺失字段名。
 */
function unitFieldMissing(metadata, text) {
  const missing = []
  for (const field of GATE_FIELDS.P6c) {
    let present
    if (field === 'episode_id') {
      present = typeof metadata?.episode_id === 'string' && metadata.episode_id.trim() !== ''
    } else if (field === '前置依赖') {
      present = Array.isArray(metadata?.depends_on) || sectionHasContent(text, field)
    } else {
      present = sectionHasContent(text, field)
    }
    if (!present) missing.push(field)
  }
  return missing
}

/**
 * 正文里是否存在标题为该字段名的、内容非空的段落。
 *
 * 两种落点都算：`## 字段名` 下面的首个非空行（遇到下个标题即停），或 `字段名：内容` 行。
 * @param {string} text - 正文。
 * @param {string} heading - 字段名。
 * @returns {boolean} 是否有内容。
 */
function sectionHasContent(text, heading) {
  const lines = splitLines(text)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim().replace(/^#{1,6}\s*/, '').trim() !== heading) continue
    for (const following of lines.slice(index + 1)) {
      const stripped = following.trim()
      if (stripped.startsWith('#')) break
      if (stripped && !PLACEHOLDER_VALUES.has(stripped)) return true
    }
    return false
  }
  for (const line of lines) {
    const value = stripLeadCharacters(line.trim()).trim()
    if (value.startsWith(`${heading}：`) || value.startsWith(`${heading}:`)) {
      const content = splitLabel(value)[1].trim()
      return Boolean(content && !PLACEHOLDER_VALUES.has(content))
    }
  }
  return false
}

/**
 * 下一个单元号与本卷单元阻断清单。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {number|undefined|null} requested - 调用方请求的单元号；不匹配则阻断。
 * @returns {{next: number, blocking: string[]}} 下一个单元号与阻断原因。
 */
function unitProgress(root, volume, requested) {
  const { units: all, issues } = units(root, volume)
  const blocking = [...issues]
  const numbers = [...all.keys()]
  const expected = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1
  if (numbers.length > 0) {
    const present = new Set(numbers)
    const missingNumbers = []
    for (let number = 1; number <= Math.max(...numbers); number += 1) {
      if (!present.has(number)) missingNumbers.push(number)
    }
    if (missingNumbers.length > 0) {
      blocking.push('单元编号不连续，缺少：' + missingNumbers.map((n) => pad2(n)).join(', '))
    }
    for (const [number, entry] of [...all.entries()].sort((left, right) => left[0] - right[0])) {
      if (entry.metadata?.status !== 'confirmed') {
        blocking.push(`前置单元 ${pad2(number)} 必须先标记为 confirmed`)
      }
    }
  }
  if (requested !== undefined && requested !== null && requested !== expected) {
    blocking.push(`下一个单元应为 ${expected}，不能跳号或重复生成`)
  }
  return { next: expected, blocking }
}

/**
 * P6b 的精修轮次状态：下一轮轮次、焦点与字段。
 *
 * 轮次取自 P6b 生成记录的 `refinement_round`（缺失或非法按 0 计），
 * 上限为 {@link REFINEMENT_ROUNDS} 的长度。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {{round: number, focus: string, fields: readonly string[]}} 精修状态。
 */
function refinementState(root, volume) {
  const stored = record(root, volume, 'P6b')
  let previous = isPlainObject(stored) ? (stored.refinement_round ?? 0) : 0
  const parsed = Number.parseInt(String(previous), 10)
  previous = Number.isFinite(parsed) && String(previous).trim() !== '' ? parsed : 0
  const roundNumber = Math.max(1, Math.min(previous + 1, REFINEMENT_ROUNDS.length))
  const [, focus, fields] = REFINEMENT_ROUNDS[roundNumber - 1]
  return { round: roundNumber, focus, fields }
}

/**
 * 卷纲 + 单元卡的叙事质量审计（**只读**，不做任何判定阻断）。
 * @param {string} outlineText - 卷纲正文。
 * @param {Map<number, {path: string, metadata: Record<string, unknown>, text: string}>} unitMap - 单元卡。
 * @returns {Array<{code: string, level: string, message: string}>} 审计项。
 */
function qualityAudit(outlineText, unitMap) {
  const audit = []
  const outlineLabels = filledLabels(outlineText)
  const texts = [...unitMap.values()].map((entry) => entry.text)
  if (!texts.some((text) => sectionHasContent(text, '行动'))) {
    audit.push({ code: 'CAUSAL_CHAIN_MISSING', level: 'warning', message: '单元没有显式的行动节点，无法验证行动→响应→局势改变→新决策因果链' })
  }
  if (!texts.some((text) => sectionHasContent(text, '对手响应') || sectionHasContent(text, '反制'))) {
    audit.push({ code: 'OPPONENT_AGENCY_MISSING', level: 'warning', message: '未检测到对手主动响应或反制，冲突可能只是主角单方面推进' })
  }
  if (!outlineLabels.has('冲突升级') && !texts.some((text) => sectionHasContent(text, '压力变化') || sectionHasContent(text, '风险变化'))) {
    audit.push({ code: 'PRESSURE_ESCALATION_UNPROVEN', level: 'warning', message: '未检测到跨阶段压力升级证据' })
  }
  if (!texts.some((text) => sectionHasContent(text, '升级') || sectionHasContent(text, '能力变化'))) {
    audit.push({ code: 'REWARD_DELAY_UNPROVEN', level: 'advisory', message: '未检测到能力或资源回报的可观察兑现点' })
  }
  if (!texts.some((text) => sectionHasContent(text, '关系变化'))) {
    audit.push({ code: 'RELATION_CAUSALITY_UNPROVEN', level: 'advisory', message: '未检测到由事件导致的关系变化证据' })
  }
  if (!outlineLabels.has('兑现后的新债务') && !outlineLabels.has('新债务')) {
    audit.push({ code: 'NEW_DEBT_MISSING', level: 'warning', message: '卷末没有可行动的新债务，下一卷入口可能失去牵引力' })
  }
  return audit
}

/**
 * 本卷章节卡的质量审计（**只读**）。
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @returns {Array<{code: string, level: string, message: string}>} 审计项。
 */
function chapterQualityAudit(root, volume) {
  const audit = []
  const { chapters: all, issues } = chapters(root, volume)
  for (const issue of issues) {
    audit.push({ code: 'CHAPTER_CARD_INVALID', level: 'warning', message: issue })
  }
  /** @type {Map<number, number[]>} */
  const byUnit = new Map()
  for (const [key, entry] of all.entries()) {
    const [unitNumber, chapterNumber] = key.split(':').map((part) => Number.parseInt(part, 10))
    if (!byUnit.has(unitNumber)) byUnit.set(unitNumber, [])
    byUnit.get(unitNumber).push(chapterNumber)
    if (entry.metadata?.status !== 'confirmed') {
      audit.push({ code: 'CHAPTER_UNCONFIRMED', level: 'warning', message: `单元 ${pad2(unitNumber)} 章节 ${pad2(chapterNumber)} 尚未 confirmed` })
    }
    const missing = chapterFieldMissing(entry.metadata, entry.text)
    if (missing.length > 0) {
      audit.push({ code: 'CHAPTER_FIELDS_MISSING', level: 'warning', message: `章节 ${pad2(unitNumber)}-${pad2(chapterNumber)} 缺少：${missing.join('、')}` })
    }
  }
  for (const [unitNumber, numbers] of byUnit.entries()) {
    const present = new Set(numbers)
    const missing = []
    for (let number = 1; number <= Math.max(...numbers); number += 1) {
      if (!present.has(number)) missing.push(number)
    }
    if (missing.length > 0) {
      audit.push({ code: 'CHAPTER_NUMBER_GAP', level: 'warning', message: `单元 ${pad2(unitNumber)} 章节断号：${missing.map((number) => pad2(number)).join('、')}` })
    }
  }
  return audit
}

// --------------------------------------------------------------------------
// 通用小工具（Python 语义的等价实现）
// --------------------------------------------------------------------------

/**
 * 递归列出目录下的**文件**（不含目录），符号链接按目标类型判定。
 * @param {string} root - 目录。
 * @returns {string[]} 文件路径列表（不含排序保证）。
 */
function walkFiles(root) {
  const found = []
  const stack = [root]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      let isDir = entry.isDirectory()
      if (entry.isSymbolicLink()) isDir = isDirectory(full)
      if (isDir) {
        stack.push(full)
      } else if (isFile(full)) {
        found.push(full)
      }
    }
  }
  return found
}

/**
 * 列出目录下的**直接子文件**。
 * @param {string} directory - 目录。
 * @returns {string[]} 文件路径列表。
 */
function listFiles(directory) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of entries) {
    const full = join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      if (isFile(full)) found.push(full)
    } else if (entry.isFile()) {
      found.push(full)
    }
  }
  return found
}

/** @param {string} path - 待判定路径。 @returns {boolean} 是否是文件。 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** @param {string} path - 待判定路径。 @returns {boolean} 是否是目录。 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** @param {string} path - 文件路径。 @returns {boolean} 是否 `.md`（不区分大小写）。 */
function isMarkdown(path) {
  return path.toLowerCase().endsWith('.md')
}

/** @param {unknown} value - 待判定值。 @returns {boolean} 是否是普通对象。 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `root` 下某个路径的 POSIX 相对路径。
 * @param {string} root - 根目录。
 * @param {string} path - 目标路径。
 * @returns {string} 相对路径（分隔符统一为 `/`）。
 */
function relativePosix(root, path) {
  const normalizedRoot = String(root).replace(/\\/g, '/').replace(/\/+$/, '')
  const normalizedPath = String(path).replace(/\\/g, '/')
  if (normalizedPath.startsWith(`${normalizedRoot}/`)) return normalizedPath.slice(normalizedRoot.length + 1)
  if (normalizedPath === normalizedRoot) return ''
  return normalizedPath
}

/**
 * `root` 下某个路径的 POSIX 相对路径分段（`PurePath.relative_to(root).parts`）。
 * @param {string} root - 根目录。
 * @param {string} path - 目标路径。
 * @returns {string[]} 分段。
 */
function relativePosixParts(root, path) {
  const relative = relativePosix(root, path)
  return relative === '' ? [] : relative.split('/').filter((part) => part !== '')
}

/**
 * 路径分段（`PurePath(x).parts`）：Windows 绝对路径带盘符段与根段。
 * @param {string} path - 路径。
 * @returns {string[]} 分段。
 */
function pathParts(path) {
  const text = String(path).replace(/\\/g, '/')
  const driveMatch = /^([A-Za-z]:)(\/.*)?$/.exec(text)
  if (driveMatch) {
    const rest = (driveMatch[2] ?? '').split('/').filter((part) => part !== '')
    return [driveMatch[1], '/', ...rest]
  }
  return text.split('/').filter((part) => part !== '')
}

/**
 * 是否是绝对路径或带盘符的路径（`PurePath.is_absolute()` 的近似）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否绝对。
 */
function isAbsoluteLike(path) {
  const text = String(path)
  return /^[A-Za-z]:/.test(text) || /^[/\\]/.test(text)
}

/**
 * 文件名去掉最后一个后缀（`PurePath.stem`）。
 * @param {string} name - 文件名。
 * @returns {string} 主干名。
 */
function fileStem(name) {
  const text = String(name)
  const index = text.lastIndexOf('.')
  return index <= 0 ? text : text.slice(0, index)
}

/**
 * `str.splitlines()` 的常用子集：`\r\n`、`\r`、`\n` 都断行，末尾断行不产出空元素。
 * @param {string} text - 文本。
 * @returns {string[]} 行列表。
 */
function splitLines(text) {
  if (text === '') return []
  const lines = String(text).split(/\r\n|\r|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * `str.lstrip("#-* ")` 的等价：去掉行首任意个 `#` / `-` / `*` / 空格。
 * @param {string} value - 文本。
 * @returns {string} 去掉行首字符后的文本。
 */
function stripLeadCharacters(value) {
  let index = 0
  while (index < value.length && '#-* '.includes(value[index])) index += 1
  return value.slice(index)
}

/**
 * `re.split(r"[:：]", value, maxsplit=1)` 的等价。
 * @param {string} value - 文本。
 * @returns {[string, string]} `[左半, 右半]`；没有分隔符时右半为 `''`。
 */
function splitLabel(value) {
  const index = value.search(/[:：]/)
  if (index < 0) return [value, '']
  return [value.slice(0, index), value.slice(index + 1)]
}

/**
 * 排除的顶层目录：`_meta`、`_sources` 与 {@link DERIVED_ROOT_PARTS}。
 * @param {string} part - 顶层目录名。
 * @returns {boolean} 是否排除。
 */
function isExcludedTop(part) {
  return part === '_meta' || part === '_sources' || DERIVED_ROOT_PARTS.has(part)
}

/**
 * 把 glob 模式（仅用到的子集：`*`、`?`）编译成正则。
 * @param {string} pattern - glob 模式。
 * @param {boolean} pathMode - `true` 时 `*` 不跨路径分隔符。
 * @returns {RegExp} 正则（锚定整串）。
 */
function globToRegExp(pattern, pathMode) {
  let out = '^'
  for (const character of pattern) {
    if (character === '*') {
      out += pathMode ? '[^/]*' : '.*'
    } else if (character === '?') {
      out += pathMode ? '[^/]' : '.'
    } else {
      out += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
  }
  return new RegExp(`${out}$`)
}

/** @param {string} left - 左值。 @param {string} right - 右值。 @returns {number} 码元序比较。 */
function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/** @param {string} left - 左路径。 @param {string} right - 右路径。 @returns {number} 按文件名的 `casefold` 序比较。 */
function compareByNameCasefold(left, right) {
  const a = basename(left).toLowerCase()
  const b = basename(right).toLowerCase()
  return compareCodeUnits(a, b)
}

/**
 * 按 `relative_to(root).as_posix().casefold()` 排序的比较器。
 * @param {string} root - 根目录。
 * @returns {(left: string, right: string) => number} 比较器。
 */
function compareByRelativePosixCasefold(root) {
  return (left, right) => compareCodeUnits(
    relativePosix(root, left).toLowerCase(),
    relativePosix(root, right).toLowerCase(),
  )
}

/**
 * 取对象数组某个字段的非空值并去重排序（`sorted({...})` 的等价）。
 * @param {Array<Record<string, unknown>>} items - 对象数组。
 * @param {string} field - 字段名。
 * @returns {string[]} 排序后的字符串列表。
 */
function sortedUnique(items, field) {
  return [...new Set(items.filter((item) => item?.[field]).map((item) => String(item[field])))].sort(compareCodeUnits)
}

/**
 * Python `:02d` 的等价实现。
 * @param {number} value - 整数。
 * @returns {string} 至少两位的十进制字符串。
 */
function pad2(value) {
  const text = String(Math.trunc(value))
  if (text.startsWith('-')) return `-${text.slice(1).padStart(2, '0')}`
  return text.padStart(2, '0')
}

/**
 * 显式转发 `p6SourcePaths`（聚合入口 `./index.js` 用）。
 *
 * 为什么必须导出：P6 的来源枚举**只有一个入口**（见 {@link p6SourcePaths} 的说明）。
 * `../p-phases.js` 的 `reselectSourcePaths` 要按选择规则重枚举 P6 的来源范围（新增来源
 * 检测就靠它），它经 `./index.js` 按名取这个入口；拿不到时退化为 `null`，路径集合比较
 * 被整个跳过——确认当刻的门禁是空的。
 *
 * 组装层直接导入共享读取函数，避免复制实现导致来源与漂移检查不一致。
 */
export { p6SourcePaths }

/** 供P6草案组装层内部复用的读取函数。 */
export {
  chapterProgress,
  chapterQualityAudit,
  chapters,
  compareCodeUnits,
  filledLabels,
  idsAndInputs,
  isDirectory,
  isFile,
  isMarkdown,
  listFiles,
  outline,
  p6Selector,
  pad2,
  phaseInputs,
  policyRecordDrift,
  qualityAudit,
  record,
  recordDrift,
  refinementState,
  sortedUnique,
  unitFieldMissing,
  unitProgress,
  units,
}
