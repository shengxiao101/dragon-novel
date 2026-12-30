/**
 * P6 卷纲草案的组装层（R4 拆分自 `volume_outline_draft.py`）。
 *
 * 职责：门禁判定 → 提案字段 → 审阅问题 → 预设提示词包 → 草案摘要。
 * 取数一律走只读取数层；**不写文件**，草案包不是写入授权。
 *
 * 关键不变量：
 *
 * - `buildDraft` 不创建、修改或删除任何文件；
 * - `plan_digest` 经 `packetDigest` 计算，且 `preset_prompt` 与 `plan_digest`
 *   本身不计入摘要（注入正文与时间族宏不该让确认门槛随日子失效）；
 * - 预设启用时给 `rng_seed` 注入由本步输入摘要派生的**稳定种子**，
 *   保证同一步骤重复运行得到同一份正文与同一个 `plan_digest`。
 *
 * 只读取数与来源枚举直接复用 `./draft-parts.js` 的共享函数。
 * `characterPreparation` 保留组装侧按长度判断 missing_required 的兼容行为；
 * 其他读盘、摘要和漂移检查只有一份实现。
 *
 * ### 组装层里**唯一**刻意偏离 `_draft_build.py` 的一处
 *
 * `plan_digest` 的算法：源实现（`_draft_build.py:430`）在写入 `preset_prompt` **之后**
 * 用 `digest_json(packet)` 算 `plan_digest`，而 `_packet_digest`（同文件 `:482`）明确
 * 把 `preset_prompt` 剔除；`_draft_plan.py:165` 的确认门禁又要求
 * `packet["plan_digest"] == _packet_digest(packet)`。三者不自洽的结果是：**只要库里
 * 部署了任何酒馆预设**（`preset_prompt` 出现在草案包里），确认命令一律以
 * 「草案摘要不匹配」失败——P6 草案永远无法确认（实测：`buildChangePlan` 直接抛
 * `DraftConfirmationError`）。本文件改为用 `packetDigest` 计算 `plan_digest`：
 * 与模块头声明的口径、与 `_packet_digest`、与同仓 `phase-draft.js:474`（P0–P5 的
 * 同一件事）以及 `draft-plan.js:333` 的门禁全部对齐。
 *
 * @module story-bible/draft-parts/draft-build
 */

import { basename, dirname, join, resolve as resolvePath, sep } from 'node:path'

import { errorMessage } from '../../lib/errors.js'
import { digestJson } from '../../lib/hashing.js'

import { effectivePolicy, policyStatus } from '../authoring-policy.js'

import { checkVolumeRoster, volumeCharacterObjects } from '../identity.js'
import { INTERACTION_POLICY, snapshotDigest, sourceSnapshot } from '../p-phases.js'
import {
  CHAPTER_FIELDS,
  DRIVER_AXES,
  GATE_FIELDS,
  REFINEMENT_ROUNDS,
  SEQUENCE,
  TYPE_PROFILES,
  previousVolume,
  volumeNumber,
} from '../p6-state.js'
import { buildPresetPrompt } from '../tavern-prompt.js'

import { auditVolume } from '../volume-audit.js'
import {
  DraftConfirmationError,
  volumeName,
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
  p6SourcePaths,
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
} from './draft-parts.js'

// -------------------------------------------------------------------------- #
// 只读取数层
//
// 共享读取函数从 `./draft-parts.js` 导入；本节只保留组装侧的兼容处理。
// 它只读文件系统、不写任何文件、不读时钟、不掺随机值。
// -------------------------------------------------------------------------- #

/** 视为"未填写"的占位值。 */
const PLACEHOLDER_VALUES = new Set(['待作者确认', 'TBD', 'TODO', '待填写'])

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
function characterPreparation(root, volume) {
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
  // 源实现是 `if report.get("missing_required"):`：Python 里空列表是**假值**，
  // 而 JS 里 `[]` 是真值。用真值判断会凭空多出一条"required 角色缺少本卷有效对象："，
  // 让 P6a 的 preparation_reasons 与 plan_digest 与源实现不符。
  if (Array.isArray(report.missing_required)
    ? report.missing_required.length > 0
    : Boolean(report.missing_required)) {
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

// --------------------------------------------------------------------------
// 通用小工具（Python 语义的等价实现）
// --------------------------------------------------------------------------

// -------------------------------------------------------------------------- #
// 组装层
// -------------------------------------------------------------------------- #

/**
 * Python `ValueError` 的等价物：`buildDraft` 的参数校验失败。
 *
 * 源实现抛的是**裸 `ValueError`**（没有稳定诊断码前缀），命令层把它渲染成
 * `VOLUME_DRAFT_INVALID: <str(exc)>`。因此这里用独立类而不是 `NovelError`：
 * `NovelError` 的消息带 `<CODE>: ` 前缀，会把源实现的逐字文案改形。
 */
export class DraftBuildValueError extends Error {
  /**
   * @param {string} message - 与源实现 `ValueError` 逐字一致的文案。
   */
  constructor(message) {
    super(message)
    this.name = 'ValueError'
  }
}

/**
 * Python `Path.as_posix()` 的等价物：把平台分隔符统一成 `/`。
 * @param {string} value - 路径。
 * @returns {string} POSIX 形式的路径。
 */
function posixPath(value) {
  return sep === '/' ? String(value) : String(value).split(sep).join('/')
}

/**
 * Python `str()` 在 JSON 取值上的等价物（`None` 渲染为 `None`，布尔渲染为 `True`/`False`）。
 * @param {unknown} value - 待渲染值。
 * @returns {string} Python 侧 `str(value)` 的文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/**
 * `dict.get(key, default)` 的等价物：**键存在但值为 `None` 时返回 `None`**，
 * 只有键缺失才回退到默认值。
 * @param {Record<string, any>} mapping - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 键缺失时的默认值。
 * @returns {unknown} 取值或默认值。
 */
function getOr(mapping, key, fallback) {
  if (mapping === null || typeof mapping !== 'object') return fallback
  return Object.hasOwn(mapping, key) ? mapping[key] : fallback
}

/**
 * 排序比较器：先按小写（`str.casefold()` 的 JS 近似），再按原串。
 *
 * 对应源实现的 `key=lambda item: (item.casefold(), item)`。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数/零/正数。
 */
function compareCasefold(left, right) {
  const a = String(left).toLowerCase()
  const b = String(right).toLowerCase()
  if (a !== b) return a < b ? -1 : 1
  const x = String(left)
  const y = String(right)
  if (x === y) return 0
  return x < y ? -1 : 1
}

/**
 * Python `range(start, stop)` 的等价物（升序、不含 `stop`）。
 * @param {number} start - 起点（含）。
 * @param {number} stop - 终点（不含）。
 * @returns {number[]} 整数序列。
 */
function range(start, stop) {
  const out = []
  for (let value = start; value < stop; value += 1) out.push(value)
  return out
}

/**
 * Python `int(x)` 在整数上的等价物（截断小数；非数字文本报 `ValueError`）。
 *
 * 只用于草案包里的章号回显与比对；报错文案照抄 CPython 的
 * `invalid literal for int() with base 10: '...'`。
 * @param {unknown} value - 待转换值。
 * @returns {number} 整数。
 * @throws {DraftBuildValueError} 值无法解析成整数时。
 */
function toInt(value) {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  const text = String(value ?? '')
  const stripped = text.trim()
  if (!/^[+-]?\d+$/.test(stripped)) {
    throw new DraftBuildValueError(`invalid literal for int() with base 10: '${text}'`)
  }
  return Number.parseInt(stripped, 10)
}

/**
 * Python 的列表相等（逐元素、同长度）；用于比对声明的章号与答案里的章号。
 * @param {number[]} left - 左列表。
 * @param {number[]} right - 右列表。
 * @returns {boolean} 是否完全一致。
 */
function sameNumbers(left, right) {
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

/**
 * Python `type(exc).__name__` 在 JS 侧的等价映射（只影响可见文案，不改分支结构）。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} Python 侧的异常类名。
 */
function pythonErrorName(error) {
  const code = error instanceof Error ? /** @type {{code?: unknown}} */ (error).code : undefined
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return 'UnicodeDecodeError'
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return 'OSError'
  if (error instanceof Error && error.name) return error.name
  return 'Exception'
}

/**
 * 由本步输入摘要派生稳定随机种子；取不到就退回 0（仍然确定）。
 *
 * 对应源实现的 `int(text[:8], 16)`：Python 的 `int(..., 16)` 允许前后空白、正负号与
 * 数字间下划线，非法字面量抛 `ValueError` 被捕获后退回 0。
 * @param {unknown} inputDigest - 输入摘要。
 * @returns {number} 稳定种子。
 */
function stableSeed(inputDigest) {
  const text = inputDigest === null || inputDigest === undefined ? '' : String(inputDigest)
  if (text.length < 8) return 0
  const head = text.slice(0, 8).trim()
  if (!/^[+-]?[0-9a-fA-F](?:_?[0-9a-fA-F])*$/.test(head)) return 0
  const value = Number.parseInt(head.replace(/_/g, '').replace(/^\+/, ''), 16)
  return Number.isNaN(value) ? 0 : value
}

/**
 * 构造草案包里的酒馆提示词包；未启用预设时返回 `None`（不加字段，保持字节兼容）。
 *
 * 宏作用域刻意**注入稳定种子**：`rng_seed` 由本步输入摘要派生、`chat_id` 取卷 ID，
 * 于是 `{{random}}` / `{{pick}}` 在同一子阶段可复现（不同子阶段仍有不同取值），
 * 草案包的 `plan_digest` 不会因为一次随机抽取而漂移——否则作者拿到摘要后
 * 再运行一次确认命令就会对不上，确认门槛直接被卡死。
 *
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷 ID。
 * @param {string} subphase - 子阶段。
 * @param {string|null} preset - 酒馆预设名；未启用时为 `null`。
 * @param {string[]} readSet - 本次已读取的资料清单。
 * @param {string[]} sourceIds - 已登记来源 ID。
 * @param {string} inputDigest - 本步输入摘要。
 * @returns {Record<string, unknown>|null} 提示词包、失败说明对象，或 `null`。
 */
function presetPromptPack(root, volume, subphase, preset, readSet, sourceIds, inputDigest) {
  const slots = {
    worldInfoBefore: [
      '## 本次已读取资料\n' + readSet.map((path) => `- ${path}`).join('\n'),
      '## 已登记来源 ID\n' + (sourceIds.map((item) => `- ${item}`).join('\n') || '- （无）'),
    ],
  }
  const task = [`## 当前子阶段任务\n${volume} · ${subphase}：按本草案包与作者确认推进，不臆造未确认设定。`]
  const seed = stableSeed(inputDigest)
  let pack
  try {
    pack = buildPresetPrompt(root, {
      preset,
      slots,
      task,
      chat_id: volume,
      rng_seed: seed,
    })
  } catch (error) {
    // 预设是可选增强：坏了不能阻断卷纲共创，但要显式报出来。
    // 源实现捕 `(ValueError, OSError, UnicodeError)`；`TypeError` / `RangeError`
    // 在 Python 侧不属于这三类，保持上抛（与 `phase-draft.js` 同口径）。
    if (error instanceof TypeError || error instanceof RangeError) throw error
    return { enabled: false, error: `${pythonErrorName(error)}: ${errorMessage(error)}` }
  }
  return pack.enabled ? pack : null
}

/**
 * 返回待审阅草案包；不会创建、修改或删除文件。
 *
 * 副作用：只读文件系统（库内文档、生成记录、卷纲/单元/章节卡、创作配置、预设文件）。
 *
 * `preset` 指定酒馆预设名时，草案包会额外带上 `preset_prompt` 提示词包
 * （正文按酒馆 `prompt_order` 分区，破限在最前）。未启用预设时不加该字段，
 * 草案包与升级前逐字节一致。
 *
 * `chapter_batch` 只在 P6c 章节粒度下生效：一次产出连续 N 章的章节卡草案，
 * 作者一轮确认整批，而不是每章问一次。
 *
 * @param {string} root - story-bible 目录（内部按 `Path(root).resolve()` 归一）。
 * @param {string} [volumeId] - 卷 ID，缺省 `volume-01`。
 * @param {string} [subphase] - 子阶段，缺省 `P6a`。
 * @param {number|null} [unitNumber] - 单元号；缺省 `null`（由进度推导）。
 * @param {string} [granularity] - 粒度（`unit` 或 `chapter`），缺省 `unit`。
 * @param {number|null} [chapterNumber] - 章节号；缺省 `null`（由进度推导）。
 * @param {{preset?: string|null, chapter_batch?: number}} [options] - 其余源实现关键字参数
 *   （`preset`、`chapter_batch`）。`chapter_batch` 缺省 `1`。
 * @returns {Record<string, any>} 草案包（含 `plan_digest`）。
 * @throws {DraftBuildValueError} `subphase` / `granularity` / `chapter_batch` /
 *   `chapter_number` / `unit_number` 不合法，或章节粒度缺少必需参数时（文案逐字照抄源实现）。
 */
export function buildDraft(
  root,
  volumeId = 'volume-01',
  subphase = 'P6a',
  unitNumber = null,
  granularity = 'unit',
  chapterNumber = null,
  options = {},
) {
  const preset = options === null || options === undefined ? null : (options.preset ?? null)
  const chapterBatch = options === null || options === undefined || options.chapter_batch === undefined
    ? 1
    : options.chapter_batch

  const base = resolvePath(String(root))
  const volume = volumeName(volumeId)
  if (!SEQUENCE.includes(subphase)) {
    throw new DraftBuildValueError('subphase 必须是 P6a、P6b、P6c 或 P6d')
  }
  if (granularity !== 'unit' && granularity !== 'chapter') {
    throw new DraftBuildValueError('granularity 必须是 unit 或 chapter')
  }
  if (granularity === 'chapter' && subphase !== 'P6c') {
    throw new DraftBuildValueError('章节粒度只支持 P6c')
  }
  if (typeof chapterBatch !== 'number' || !Number.isInteger(chapterBatch) || chapterBatch < 1) {
    throw new DraftBuildValueError('chapter_batch 必须是正整数')
  }
  if (chapterNumber !== null && chapterNumber !== undefined && chapterNumber < 1) {
    throw new DraftBuildValueError('chapter_number 必须是正整数')
  }
  if (unitNumber !== null && unitNumber !== undefined && unitNumber < 1) {
    throw new DraftBuildValueError('unit_number 必须是正整数')
  }
  const { ids } = idsAndInputs(base)
  // 源实现同样先取一次 `_phase_inputs`，其结果在后续流程里**没有被使用**；
  // 这里保留调用以维持同等行为（纯读、无副作用）。
  phaseInputs(base, volume, subphase, granularity, unitNumber)
  // read_set 与 write_set 必须同源（都相对项目根），否则执行方会按错的根去找读集。
  const storyBibleDir = basename(base)
  // 来源清单只有一个枚举入口（`p6SourcePaths`）：草案、确认核对、上游漂移复核、
  // 旧 packet 重新枚举都走它，否则四处的前缀/排序稍有不一致，摘要就会互相不等。
  const readSet = p6SourcePaths(base, volume, subphase, granularity, unitNumber)
  // 来源快照：与 P0–P5 **同一结构**（版本 + 选择规则 + 路径集合 + 逐文件指纹）。
  const inputSnapshot = sourceSnapshot(
    dirname(base),
    readSet,
    { selector: p6Selector(storyBibleDir, volume, subphase, granularity, unitNumber) },
  )
  // 摘要从**同一份快照**计算：分别读两遍文件会得到两个时间点的结果。
  const inputDigest = snapshotDigest(inputSnapshot, subphase)
  const outlineInfo = outline(base, volume)
  const volumePath = outlineInfo.path
  const outlineText = outlineInfo.text
  const filledOutlineLabels = filledLabels(outlineText)
  const volumeRoot = `volumes/${volume}`
  const sourceIds = [...ids].sort(compareCasefold)
  let chapterNumbersBatch = []
  const blockingReasons = []
  let invalidates = []
  let rolePreparation = null
  let preparationReasons = []
  if (subphase === 'P6a') {
    if (!sourceIds.some((item) => item.startsWith('ARC-'))) {
      blockingReasons.push('缺少已登记 ARC-* 主线或冲突来源 ID')
    }
    if (!sourceIds.some((item) => item.startsWith('SB-'))) {
      blockingReasons.push('缺少已登记 SB-* 承诺或谜团来源 ID')
    }
  } else if (subphase === 'P6b') {
    const drift = recordDrift(base, volume, 'P6a', record(base, volume, 'P6a'), [volumePath])
    if (drift.length > 0) {
      blockingReasons.push(...drift)
      invalidates = ['P6b', 'P6c', 'P6d']
    }
  }
  if (subphase === 'P6a') {
    const prior = previousVolume(volume)
    if (prior) {
      const priorFolder = join(base, 'characters', prior)
      if (!isDirectory(priorFolder) || listFiles(priorFolder).filter(isMarkdown).length === 0) {
        blockingReasons.push(`进入 ${volume} 前必须存在上一卷角色状态：characters/${prior}/`)
      }
    }
    // 本卷角色是否就绪，与"能不能输出草案"是**两件事**：旧实现把"缺角色卡"塞进
    // blocking_reasons，于是生成建卡计划本身要求先有卡——一个走不通的循环。
    // 现在它只决定 `status` 是 `prepare` 还是 `review`（方案 6.1.7）。
    rolePreparation = characterPreparation(base, volume)
    preparationReasons = [...rolePreparation.reasons]
  } else if (subphase === 'P6c') {
    if (!isFile(volumePath)) blockingReasons.push('缺少卷纲.md，不能拆分单元')
    const arcRecord = record(base, volume, 'P6b')
    const arcFields = arcRecord?.refinement_round === 4 ? REFINEMENT_ROUNDS.flatMap(round => [...round[2]]) : GATE_FIELDS.P6b
    const missing = arcFields.filter((field) => !filledOutlineLabels.has(field))
    if (missing.length > 0) blockingReasons.push(`P6b 卷弧线仍缺少：${missing.join('、')}`)
    blockingReasons.push(...recordDrift(base, volume, 'P6b', record(base, volume, 'P6b'), [volumePath]))
    if (granularity === 'chapter') {
      if (unitNumber === null || unitNumber === undefined) {
        throw new DraftBuildValueError('章节粒度必须指定 unit_number')
      }
      const { units: unitMap, issues: unitIssues } = units(base, volume)
      blockingReasons.push(...unitIssues)
      const parent = unitMap.get(unitNumber)
      if (parent === undefined) {
        blockingReasons.push(`父单元不存在：${pad2(unitNumber)}`)
      } else {
        if (parent.metadata?.status !== 'confirmed') {
          blockingReasons.push(`父单元 ${pad2(unitNumber)} 必须先标记为 confirmed`)
        }
        if (unitFieldMissing(parent.metadata, parent.text).length > 0) {
          blockingReasons.push(`父单元 ${pad2(unitNumber)} 内容不完整`)
        }
      }
      const progress = chapterProgress(base, volume, unitNumber, chapterNumber)
      chapterNumber = progress.next
      chapterNumbersBatch = range(chapterNumber, chapterNumber + chapterBatch)
      blockingReasons.push(...progress.blocking)
    } else {
      const progress = unitProgress(base, volume, unitNumber)
      blockingReasons.push(...progress.blocking)
      unitNumber = progress.next
    }
  } else if (subphase === 'P6d') {
    const beatPath = join(base, volumeRoot, '阶段节拍.md')
    for (const [phase, artifacts] of [
      ['P6a', [volumePath]],
      ['P6b', [volumePath]],
      ['P6c', [beatPath]],
    ]) {
      blockingReasons.push(...recordDrift(base, volume, phase, record(base, volume, phase), artifacts))
    }
    const volumeResult = auditVolume(base, volume, { require_chapters: true })
    blockingReasons.push(
      ...volumeResult.issues.filter((item) => item.level === 'error').map((item) => item.message),
    )
    const chapterAudit = chapterQualityAudit(base, volume)
    blockingReasons.push(
      ...chapterAudit.filter((item) => item.level === 'warning').map((item) => item.message),
    )
  }

  // 作者创作配置：P6 继承项目基线并解析**本卷**覆盖，显示本卷有效值。
  // 配置没有本卷 override 时表示继承，不表示回到默认档（方案 7.3）。
  const policyBlock = policyStatus(base)
  /** @type {Record<string, any>} */
  const policySummary = {
    path: `${storyBibleDir}/_meta/创作配置.json`,
    present: policyBlock.present,
    status: policyBlock.status,
    revision: policyBlock.revision,
    enabled: policyBlock.enabled,
    digest: policyBlock.digest,
    unresolved_fields: [...policyBlock.unresolved_fields],
    issues: [...policyBlock.issues],
    volume,
  }
  if (policyBlock.present) {
    const resolved = effectivePolicy(base, { volume })
    policySummary.effective = resolved.ok ? getOr(resolved, 'effective', null) : null
    policySummary.applied_override_ids = [...(getOr(resolved, 'applied_override_ids', null) ?? [])]
    policySummary.effective_digest = getOr(resolved, 'policy_digest', null)
    if (!resolved.ok) {
      policySummary.issues.push(getOr(resolved, 'message', '本卷有效配置无法解析'))
      // 配置坏了不能按默认档继续：这是**阻塞**项，不是提醒。
      blockingReasons.push(
        '作者创作配置无法解析本卷有效值：' + pyStr(getOr(resolved, 'message', '')),
      )
    } else {
      // P6d 聚合核对：本卷各章/单元记录里写的配置摘要必须与当前有效配置一致，
      // 不一致说明"配置改了但计划没重新核对"，不能签发有效交接记录（方案 7.4）。
      const drift = policyRecordDrift(base, volume, pyStr(policySummary.effective_digest || ''))
      if (drift.length > 0) {
        blockingReasons.push(...drift)
        invalidates.push('P6d')
      }
    }
  } else {
    policySummary.notes = ('缺少权威创作配置：本卷按『配置尚未建立』处理，'
      + '不得当成已关闭或默认档')
  }

  // 三种结果必须分开：`blocked` 连草案都出不了；`prepare` 能出**角色准备计划**，
  // 但本卷卷纲不得进入有效状态；`review` 才是可以确认卷纲的状态（方案 6.1.7 / T18）。
  const status = blockingReasons.length > 0 ? 'blocked' : (preparationReasons.length > 0 ? 'prepare' : 'review')
  /** @type {Record<string, any>|any[]} */
  let proposedFields = []
  /** @type {Array<Record<string, any>>} */
  let reviewQuestions = []
  /** P6d 聚合分支算出的质量审计（供 packet 组装复用；其它分支为 `null`）。 */
  let qualityAuditForPacket = null
  if ((status === 'review' || status === 'prepare') && subphase === 'P6a') {
    const arcIds = sourceIds.filter((item) => item.startsWith('ARC-'))
    const promiseIds = sourceIds.filter((item) => item.startsWith('SB-'))
    const prior = previousVolume(volume)
    // 第一卷没有"上一卷"：它的来源就是**同一个**第一卷目录（P2 建立的对象），
    // P6a 在同一批对象上完善卷起点信息，不再复制一套 ``-V1`` 卡（方案 6.1）。
    // 此前这里回落成 ``characters/``，正是"根目录初始卡 + 卷目录派生卡"两套体系
    // 长期共存的入口之一。
    const characterSource = prior ? `characters/${prior}/` : `characters/${volume}/`
    proposedFields = {
      角色状态卡: {
        source_directory: characterSource,
        target_directory: `characters/${volume}/`,
        rule: '以当前最新角色状态为基线，逐角色重写或新建；不得覆盖其他卷角色卡。'
          + '需要继续使用的角色副卡同样生成本卷实例。',
      },
      卷级承诺: { value: '待作者确认', candidate_source_ids: promiseIds },
      卷起点状态: '待作者描述可观察的角色、关系和资源状态',
      阶段目标: { value: '待作者确认', candidate_source_ids: arcIds },
      主线覆盖: arcIds,
      '承接的读者承诺 / 谜团': promiseIds,
      主驱动轴: DRIVER_AXES.slice(0, 4),
      主类型配置: {
        name: '稳健成长流',
        recommended_axes: [...TYPE_PROFILES['稳健成长流']],
        推荐理由: '当前证据最适合先建立可见目标、资源门槛和不可逆代价；作者可改选其他配置。',
      },
      辅助类型配置: { 候选: Object.keys(TYPE_PROFILES), 限制: '最多选择一个' },
      追读契约: {
        核心欲望: '待作者确认',
        主要压力源: '待作者确认',
        预期情绪回报: '待作者确认',
        独特卖点: '待作者确认',
      },
    }
    if (status === 'prepare') {
      proposedFields['本卷角色准备'] = {
        volume,
        ready: false,
        blocking: preparationReasons,
        action: '先按本草案建立/完善本卷角色对象，再重新生成 P6a 草案确认卷纲。'
          + '准备草案**只写角色对象，不写卷纲**。',
      }
      reviewQuestions = [{
        question: `${volume} 尚缺本卷角色对象。是否先确认这份**角色准备计划**，`
          + '建立本卷角色后重新生成 P6a 草案？',
        impact: '角色对象就绪前，本卷卷纲不得进入有效状态（不会写 volumes/ 下的任何文件）。',
        blocked_outputs: [`characters/${volume}/`],
      }]
    } else {
      reviewQuestions = [{
        question: '本卷承接哪条主线阶段目标？',
        impact: '决定卷级承诺、卷弧线和后续单元拆分。',
        blocked_outputs: [`${volumeRoot}/卷纲.md`],
      }]
    }
  } else if (status === 'review' && subphase === 'P6b') {
    const refinement = refinementState(base, volume)
    proposedFields = {}
    for (const field of refinement.fields) proposedFields[field] = '待作者确认'
    proposedFields['轮次验收'] = '本轮只确认上述因果字段，不提前填下一轮。'
    reviewQuestions = [{
      question: `第 ${refinement.round} 轮${refinement.focus}中，哪个决定会让局势不可逆地改变？`,
      impact: '本轮确认后才解锁下一轮弧线精炼，避免整卷一次性生成。',
      blocked_outputs: [`${volumeRoot}/卷纲.md`],
    }]
  } else if (status === 'review' && subphase === 'P6c' && granularity === 'chapter') {
    if (unitNumber === null || unitNumber === undefined || chapterNumber === null || chapterNumber === undefined) {
      throw new DraftBuildValueError('章节粒度必须同时具备 unit_number 与 chapter_number')
    }
    const batchNumbers = range(chapterNumber, chapterNumber + Math.max(1, chapterBatch))
    const chapterSkeletons = []
    for (const number of batchNumbers) {
      const previous = number > 1 ? `ARC-CHAPTER-${pad2(unitNumber)}-${pad2(number - 1)}` : null
      chapterSkeletons.push({
        chapter_id: `ARC-CHAPTER-${pad2(unitNumber)}-${pad2(number)}`,
        parent_unit_id: `ARC-EPISODE-${pad2(unitNumber)}`,
        章节位置: number,
        前置章节: previous ? [previous] : [],
        开篇扰动: '待作者确认',
        即时目标: '待作者确认',
        对手动作: '待作者确认',
        压力升级: '待作者确认',
        主角选择: '待作者确认',
        信息回报: '待作者确认',
        关系回报: '待作者确认',
        结果与代价: '待作者确认',
        持久状态变化: '待作者确认',
        章末钩子: '待作者确认',
        因果承接: '待作者确认',
      })
    }
    const span = `${pad2(unitNumber)}-${pad2(batchNumbers[0])}` + (
      batchNumbers.length > 1
        ? ` ~ ${pad2(unitNumber)}-${pad2(batchNumbers[batchNumbers.length - 1])}`
        : ''
    )
    proposedFields = { 本批章节: chapterSkeletons }
    reviewQuestions = [{
      field: '本批章节',
      tier: 'key',
      question: (
        `单元 ${pad2(unitNumber)} 的第 ${span} 章（共 ${batchNumbers.length} 章）：`
        + '本批每章的扰动、主角选择、回报与章末钩子是什么？'
        + '可以整批按草案确认，也可以只指出要改写的那几章。'
      ),
      impact: '决定本批各章的即时目标、对手主动性、回报与章末钩子，并解锁后续章节。',
      blocked_outputs: batchNumbers.map((number) => `${volumeRoot}/章节/${pad2(unitNumber)}-${pad2(number)}.md`),
    }]
  } else if (status === 'review' && subphase === 'P6c') {
    if (unitNumber === null || unitNumber === undefined) {
      throw new DraftBuildValueError('P6c 单元粒度必须能解析出 unit_number')
    }
    const previous = unitNumber > 1 ? `ARC-EPISODE-${pad2(unitNumber - 1)}` : null
    proposedFields = {
      episode_id: `ARC-EPISODE-${pad2(unitNumber)}`,
      单元位置: unitNumber,
      前置依赖: previous ? [previous] : [],
      开场钩子: '待作者确认',
      局部目标与阻力: '待作者确认',
      转折与新信息: '待作者确认',
      结果与代价: '待作者确认',
      持久状态变化: '待作者确认',
      事件回报: '待作者确认',
      主线接口与下一钩子: '待作者确认',
      行动: '待作者确认',
      对手响应: '待作者确认',
      局势改变: '待作者确认',
      新决策: '待作者确认',
      可观察轴变化: ['目标进度'],
    }
    reviewQuestions = [{
      question: `第 ${unitNumber} 个单元承接哪个因果节点，并造成什么持久状态变化？`,
      impact: '决定单元卡的目标、转折、回报和下一单元入口。',
      blocked_outputs: [`${volumeRoot}/单元/${pad2(unitNumber)}.md`],
    }]
  } else if (status === 'review' && subphase === 'P6d') {
    const { units: unitMap } = units(base, volume)
    qualityAuditForPacket = [
      ...qualityAudit(outlineText, unitMap),
      ...chapterQualityAudit(base, volume),
    ]
    const volumeAuditResult = auditVolume(base, volume, { require_chapters: true })
    proposedFields = {
      volume_audit: volumeAuditResult,
      confirmed_unit_count: unitMap.size,
      confirmed_chapter_count: chapters(base, volume).chapters.size,
      next_volume: `volume-${pad2((volumeNumber(volume) ?? 0) + 1)}`,
      next_action: '本卷审计通过后，先建立下一卷角色状态卡，再开始下一卷 P6a',
    }
    reviewQuestions = [{
      question: '本卷卷纲、角色状态卡和全部章节卡是否已通过一致性审计？',
      impact: '只有审计通过，才能解锁下一卷的角色状态更新和卷纲工作。',
      blocked_outputs: ['下一卷 P6a'],
    }]
  }

  // 源实现里这个局部量被定义但未被使用（packet 用的是同一段字面量），照抄保留。
  const notes = '草案包只供作者审阅；确认后另行生成变更计划，不能直接当作正式卷纲。'

  /** @type {Record<string, any>} */
  const packet = {
    version: 1,
    mode: 'volume-outline-draft',
    // story-bible 目录本身；写集路径相对项目根，所以项目根是它的父目录。
    root: posixPath(base),
    volume_id: volumeId,
    volume_path: volumeRoot,
    subphase,
    status,
    source_ids: sourceIds,
    read_set: readSet,
    story_bible_dir: storyBibleDir,
    input_digest: inputDigest,
    input_digest_version: inputSnapshot.version,
    input_fingerprints: inputSnapshot.fingerprints,
    // 来源快照：确认旧 packet 时按同一选择规则重新枚举来源范围。
    input_snapshot: inputSnapshot,
    proposed_fields: proposedFields,
    blocking_reasons: blockingReasons,
    // 角色未就绪**不算** blocking_reasons：它只决定"本卷卷纲能否进入有效状态"。
    // 分开记录，PR 报告与 maker 交接才能区分"计划做不了"与"素材还没齐"。
    preparation_reasons: preparationReasons,
    invalidates,
    review_questions: reviewQuestions,
    generation_scope: {
      units_this_batch: subphase === 'P6c' && granularity === 'unit' ? 1 : 0,
      chapters_this_batch: subphase === 'P6c' && granularity === 'chapter' ? chapterNumbersBatch.length : 0,
      writes_files: false,
    },
    interaction_policy: { ...INTERACTION_POLICY, avoid_low_value_details: true },
    record_path: (
      subphase === 'P6c'
      && granularity === 'chapter'
      && unitNumber !== null
      && unitNumber !== undefined
      && chapterNumbersBatch.length > 0
    )
      ? `_meta/卷纲生成记录/${volume}-P6c-chapter-${pad2(unitNumber)}-${pad2(chapterNumbersBatch[0])}`
        + (chapterNumbersBatch.length > 1
          ? `-${pad2(chapterNumbersBatch[chapterNumbersBatch.length - 1])}`
          : '')
        + '.json'
      : `_meta/卷纲生成记录/${volume}-${subphase}.json`,
    record_fields: [
      'volume_id', 'subphase', 'status', 'source_ids', 'read_set', 'artifact_paths',
      'artifact_digests', 'input_digest', 'plan_digest', 'confirmed_at', 'open_decisions',
      'invalidates',
    ],
    notes: '草案包只供作者审阅；确认后另行生成变更计划，不能直接当作正式卷纲。',
    authoring_policy: policySummary,
  }
  if (rolePreparation !== null) packet.role_preparation = rolePreparation
  if (subphase === 'P6c') {
    if (granularity === 'chapter') {
      packet.granularity = 'chapter'
      packet.unit_number = unitNumber
      packet.chapter_number = chapterNumber
      packet.chapter_numbers = [...chapterNumbersBatch]
      packet.parent_unit_id = unitNumber !== null && unitNumber !== undefined
        ? `ARC-EPISODE-${pad2(unitNumber)}`
        : null
    } else {
      packet.next_unit_number = unitNumber
    }
  }
  if (subphase === 'P6b') {
    const refinement = refinementState(base, volume)
    packet.refinement_round = refinement.round
    packet.refinement_focus = refinement.focus
    packet.refinement_rounds_total = REFINEMENT_ROUNDS.length
  }
  // 酒馆预设：把破限与创作准则按酒馆位置交给共创会话。
  // 资料清单投到 worldInfoBefore（酒馆的 <相关资料> 位），当前子阶段任务投到
  // chatHistory（酒馆的 <互动历史> 位），因此预设自带的容器标签正好包住它们。
  const presetPrompt = presetPromptPack(
    base,
    volume,
    subphase,
    preset,
    readSet,
    sourceIds,
    packet.input_digest ? String(packet.input_digest) : '',
  )
  if (presetPrompt !== null) packet.preset_prompt = presetPrompt
  if (subphase === 'P6d' && status === 'review') {
    packet.volume_audit = proposedFields.volume_audit

    packet.confirmed_unit_count = proposedFields.confirmed_unit_count
    packet.confirmed_chapter_count = proposedFields.confirmed_chapter_count
    packet.next_volume = proposedFields.next_volume
    packet.quality_audit = qualityAuditForPacket
    packet.quality_audit_passed = qualityAuditForPacket.length === 0
      && proposedFields.volume_audit.passed
  } else if (subphase === 'P6d') {
    const { units: unitMap } = units(base, volume)
    packet.quality_audit = [
      ...qualityAudit(outlineText, unitMap),
      ...chapterQualityAudit(base, volume),
    ]
    packet.volume_audit = auditVolume(base, volume, { require_chapters: true })
    packet.quality_audit_passed = false
  }
  // `plan_digest` 必须与确认门禁（`draft-plan.js` 的 `packetDigest(packet)` 比对）
  // 用**同一个**函数算：`packetDigest` 剔除 `preset_prompt`（注入正文，含时间族宏），
  // 直接摘要整个 packet 会让"预设已部署"的库永久卡在「草案摘要不匹配」。
  packet.plan_digest = packetDigest(packet)
  return packet
}

/**
 * 草案摘要：`plan_digest` 与 `preset_prompt` 剔除后取规范 JSON 摘要。
 *
 * 为什么剔除 `preset_prompt`：它是注入用的提示词正文，不属于作者确认的草案内容，
 * 且时间族宏天然随日期变化——把它算进摘要会让确认门槛随日子失效。
 *
 * @param {Record<string, any>} packet - 草案包。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function packetDigest(packet) {
  const unsigned = structuredClone(packet)
  delete unsigned.plan_digest
  delete unsigned.preset_prompt
  return digestJson(unsigned)
}

/**
 * 解析批量章节答案，返回 `[章号列表, 每章字段列表]`；非批量路径返回 `null`。
 *
 * 支持两种写法：
 *
 * - 批量：`{"本批章节": [{"章节位置": 5, "开篇扰动": ...}, ...]}`；
 * - 单章：`answers` 直接就是某一章的字段（章号取草案包的 `chapter_number`）。
 *
 * 校验章号与草案声明一致、每章字段齐全；不一致直接抛错，不静默改写。
 *
 * @param {Record<string, any>} packet - 草案包。
 * @param {Record<string, any>} answers - 作者答案。
 * @returns {[number[], Array<Record<string, any>>]|null} 章号列表与每章字段；非批量时为 `null`。
 * @throws {DraftConfirmationError} 「本批章节」不是非空数组、某项不是对象、缺少字段，
 *   或章号与草案声明不一致时（文案逐字照抄源实现）。
 */
export function chapterBatchAnswers(packet, answers) {
  const declared = (packet?.chapter_numbers ?? []).map((item) => toInt(item))
  const raw = getOr(answers ?? {}, '本批章节', null)
  if (raw === null || raw === undefined) return null
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DraftConfirmationError('「本批章节」必须是非空数组，每项是一章的字段对象')
  }
  const entries = []
  raw.forEach((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DraftConfirmationError(`「本批章节」第 ${index + 1} 项必须是对象`)
    }
    const entry = { ...item }
    const missing = CHAPTER_FIELDS.filter((field) => field !== '前置章节' && (
      entry[field] === null
      || entry[field] === undefined
      || (typeof entry[field] === 'string' && String(entry[field]).trim() === '')
    ))
    if (missing.length > 0) {
      throw new DraftConfirmationError(
        `「本批章节」第 ${index + 1} 章缺少字段：` + missing.join('、'),
      )
    }
    entries.push(entry)
  })
  const numbers = entries.map((entry) => toInt(entry['章节位置'] || 0))
  if (declared.length > 0 && !sameNumbers(numbers, declared)) {
    // 必须**完全一致**，不能只满足前缀：草案的 record_path 是按整批章号命名的，
    // 允许少答几章会让写出的生成记录名与草案广告的路径不一致——
    // 后续按 record_path 找回记录做漂移复核时会指向一个从未写过的文件。
    throw new DraftConfirmationError(
      `「本批章节」必须与草案声明的章号完全一致：期望 [${declared.join(', ')}]，`
      + `实际 [${numbers.join(', ')}]。要缩小批次，请用更小的 --chapter-batch 重新生成草案`,
    )
  }
  return [numbers, entries]
}

/**
 * 本模块的公开入口清单（camelCase 与源拼写两种口径都列出）。
 *
 * `./index.js` 按名惰性转发 `buildDraft` / `chapterBatchAnswers` / `packetDigest`，
 * 两种拼写都可被它解析到。
 */
export const __ALL__ = Object.freeze([
  'buildDraft',
  'chapterBatchAnswers',
  'packetDigest',
  'DraftBuildValueError',
])
