/**
 * 新协议的四类**结构化产物**契约：创作配置、立绘工作项、交接记录、导入拆分结果。
 *
 * 它们与实体卡不同：实体卡是 Markdown + frontmatter，这四类是 JSON。把它们集中在这里，
 * 是为了让"schema 声明"与"Python 校验"从第一天起就是同一份东西——方案反复强调的失败模式
 * 正是"schema 加了字段、Python 没跟上"，于是字段写下去静默无效。
 *
 * 每个校验函数的返回值统一是 `[{code, path, message, level?}]`，与 `identity.js`
 * 的分卷清单校验保持同一种形状。
 *
 * 本轮实现的是**结构级**校验（字段存在、类型、枚举、跨字段一致）。语义级的部分
 * （档位解释、频率计数、图片视觉核验）需要人或模型参与，脚本只能检查"审阅证据是否完整"，
 * 不能用"文件非空"冒充"内容正确"——这一点在下面的常量注释里逐条写明。
 *
 * @module story-bible/artifacts
 */

import { createRequire } from 'node:module'

import { errorMessage } from '../lib/errors.js'
import {
  ADOPTION_STATUSES, CONTRACT_VERSION, SCOPES, isRoutableObjectId, normalizeVolumeToken,
} from './object-paths.js'

/** 创作配置路径。 */
export const AUTHORING_POLICY_PATH = '_meta/创作配置.json'
/** 立绘记录路径。 */
export const ILLUSTRATION_RECORD_PATH = '_meta/立绘记录.json'
/** 立绘提示词路径。 */
export const ILLUSTRATION_PROMPT_PATH = '_meta/立绘提示词.json'
/** 导入批次目录。 */
export const IMPORT_BATCH_DIR = '_meta/导入批次'
/** 交接记录目录。 */
export const HANDOFF_DIR = '_meta/交接记录'

/** 64 位小写十六进制摘要。 */
export const HEX_RE = /^[0-9a-f]{64}$/

/** 配置身份状态。`unresolved` 不得冒充"已关闭"或"默认档"。 */
export const POLICY_STATUSES = Object.freeze(['unresolved', 'confirmed'])

/**
 * 配置维度开关：`enabled=false` 与缺失、`null` 必须能区分开。
 *
 * - `null`      尚未决定（unresolved 状态下的合法值）
 * - `false`     作者明确关闭（confirmed 状态下的合法值，正式传入"关闭"语义）
 * - `true`      启用，要求 level / cadence / catalog 三者完整
 */
export const POLICY_ENABLED_VALUES = Object.freeze([true, false, null])

/** 档位标签：**沿用既有标签**，不在代码里另造含义。 */
export const LEVEL_LABELS = Object.freeze(['L1', 'L2', 'L3', 'L4', 'L5'])

/** 频率标签：保留作者原文与规范化枚举的对应。 */
export const CADENCE_LABELS = Object.freeze(['sparse', 'regular', 'high', 'custom'])

/** 计数对象：按独立事件计数 vs 按"有该节拍的章节"计数。两者不能混用。 */
export const CADENCE_METRICS = Object.freeze(['distinct-beat', 'chapter-with-beat'])

/** 统计窗口。 */
export const CADENCE_WINDOW_KINDS = Object.freeze(['volume', 'unit', 'rolling-chapters'])

/**
 * 立绘工作项状态机（方案 8.2）。
 *
 * ```
 * pending → ready → submitted → generated → verified
 *                     ↓             ↓
 *                   failed      needs-review
 * 输入变化：verified/generated → stale → ready
 * 作者明确免生成：pending/failed/stale → waived
 * ```
 */
export const ILLUSTRATION_STATES = Object.freeze([
  'pending', 'ready', 'submitted', 'generated', 'verified',
  'failed', 'needs-review', 'stale', 'waived',
])

/**
 * 只有这两个状态算"图片证据有效"。`generated` 仅证明有文件，
 * 不证明它对应的是这个角色、这个人数、这身衣服。
 */
export const ILLUSTRATION_ACCEPTED_STATES = Object.freeze(['verified', 'waived'])

/**
 * 导入拆分时，来源片段的处置状态。**每一段材料都必须有处置记录**——
 * "没被处理"必须显式写出来，否则"导入完成"就无法与"漏了一半"区分。
 */
export const EXTRACTION_COVERAGE_STATES = Object.freeze([
  'extracted', 'merged', 'evidence-only', 'ignored', 'unresolved',
])

/**
 * 六种可拆分对象类型（与 `object-paths.TYPE_DIRECTORIES` 同一集合）。
 * 类型不是提示而是**目录与正文结构的选择依据**，因此在这里是闭集而不是自由字符串。
 */
export const CANDIDATE_TYPES = Object.freeze([
  'character', 'world-domain', 'plot-arc', 'faction', 'location', 'item-or-ability',
])

/** 导入批次状态机。`planned` 只表示"写集已生成"，**不等于落盘完成**（方案 2.7、步骤 09）。 */
export const IMPORT_BATCH_STATES = Object.freeze([
  'planned', 'ready_to_apply', 'complete', 'partial', 'incomplete', 'failed',
])

/** 交接记录必须包含的证据段（方案 10.4）。缺任何一段都不能签发 ready。 */
export const HANDOFF_REQUIRED_SECTIONS = Object.freeze([
  'contract_version', 'volume', 'state_basis',
  'required_roles', 'authoring_policy', 'illustration', 'audit',
])

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在 `validate_extraction_result` 函数体内惰性 import `tavern_extraction.material_pointers`；
 * `tavern-extraction.js` 由另一分区移植，这里用 `node:module` 的同步加载器在首次使用时解析并
 * 记忆化。生产环境保持 `null`；测试可以像 Python 测试一样注入替身。
 *
 * @type {{tavernExtraction: object|null}}
 */
export const dependencies = {
  tavernExtraction: null,
}

/** 惰性同步加载器，供尚未在同一批次落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 取 `tavern-extraction.js` 命名空间（记忆化）。
 * @returns {object} 兄弟模块命名空间。
 * @throws {Error} 兄弟模块尚未落盘时（接线故障，必须大声失败）。
 */
function tavernExtractionLayer() {
  if (!dependencies.tavernExtraction) {
    try {
      dependencies.tavernExtraction = requireFromHere('./tavern-extraction.js')
    } catch (error) {
      throw new Error(`tavern-extraction.js 尚未落盘，无法核对材料包来源指针（接线故障）：${errorMessage(error)}`)
    }
  }
  return dependencies.tavernExtraction
}

/**
 * 是否是 JSON 对象（Python `Mapping` 的等价判定：排除 `null` 与数组）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为对象。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python `x in (…)` 的等价判定。
 *
 * **只对布尔与数字做跨类型比较**：Python 里 `"1" == 1` 为假、`1 == True` 为真，
 * 因此枚举校验既要接受 `true/1` 的等价，也要拒绝字符串化的取值。
 * @param {unknown} value - 待查值。
 * @param {Iterable<unknown>} sequence - 候选序列。
 * @returns {boolean} 是否命中。
 */
function pyIn(value, sequence) {
  for (const item of sequence) {
    if (value === item) return true
    if (typeof value === 'boolean' && typeof item === 'number' && Number(value) === item) return true
    if (typeof value === 'number' && typeof item === 'boolean' && value === Number(item)) return true
  }
  return false
}

/**
 * Python `str()` 的等价文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * Python `repr()` 的等价文本（仅用于诊断文案里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'nan'
    if (value === Infinity) return 'inf'
    if (value === -Infinity) return '-inf'
    return String(value)
  }
  if (typeof value !== 'string') return String(value)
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
 * 组装一条结构诊断。
 * @param {string} code - 稳定诊断码。
 * @param {string} path - 定位（路径或 `路径.字段`）。
 * @param {string} message - 中文说明。
 * @param {string} [level] - 级别（默认 `error`）。
 * @returns {{code: string, path: string, message: string, level: string}} 诊断。
 */
function bad(code, path, message, level = 'error') {
  return { code, path, message, level }
}

/**
 * Python `isinstance(value, int) and not isinstance(value, bool)` 的等价判定。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为（非布尔的）整数。
 */
function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

/**
 * 校验一个 64 位小写十六进制摘要字段。
 * @param {unknown} value - 待校验值。
 * @param {string} locator - 定位。
 * @param {string} field - 字段名（用于文案）。
 * @returns {Array<Record<string, string>>} 诊断列表（空表示合法）。
 */
function checkHex(value, locator, field) {
  if (!(typeof value === 'string' && HEX_RE.test(value))) {
    return [bad('DIGEST_INVALID', locator, `${field} 必须是 64 位小写十六进制摘要：${pyRepr(value)}`)]
  }
  return []
}

// --------------------------------------------------------------------------- //
// 创作配置
// --------------------------------------------------------------------------- //

/**
 * 结构校验 `_meta/创作配置.json`。
 *
 * 程序能保证的是"配置被保存、被传入、版本与摘要可追溯"；**不能**保证"正文语义仅凭标签
 * 就一定符合某个档位"——后者需要独立审阅，不在这里假装成立。
 * @param {unknown} payload - 创作配置文档。
 * @returns {Array<Record<string, string>>} 诊断列表（空表示结构合法）。
 */
export function validateAuthoringPolicy(payload) {
  const where = AUTHORING_POLICY_PATH
  /** @type {Array<Record<string, string>>} */
  const problems = []
  if (!isMapping(payload)) {
    return [bad('AUTHORING_POLICY_INVALID', where, '创作配置顶层必须是对象')]
  }
  const version = payload.schema_version
  if (!isInt(version) || version !== 1) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.schema_version`,
      `schema_version 必须为 1（不认识的版本要报错，不能忽略）：${pyRepr(version)}`))
  }
  if (!(typeof payload.policy_id === 'string' && String(payload.policy_id).trim() !== '')) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.policy_id`, '缺少 policy_id'))
  }
  const revision = payload.revision
  if (!isInt(revision) || revision < 1) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.revision`,
      `revision 必须是 ≥1 的整数：${pyRepr(revision)}`))
  }
  const status = payload.status
  if (!pyIn(status, POLICY_STATUSES)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.status`,
      `status 只能是 ${POLICY_STATUSES.join(' / ')}：${pyRepr(status)}`))
    return problems
  }
  const enabled = payload.enabled
  if (!pyIn(enabled, POLICY_ENABLED_VALUES)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.enabled`,
      `enabled 只能是 true / false / null（三者语义不同）：${pyRepr(enabled)}`))
  }
  const level = payload.level
  const cadence = payload.cadence
  if (status === 'unresolved') {
    // 未决状态允许缺失值，但**不允许**它被读成"已关闭"：这里只记录，
    // 由下游按 AUTHORING_POLICY_UNRESOLVED 阻塞正式交接（不在这里判死）。
    if (enabled === false && !payload.confirmation_ref) {
      problems.push(bad(
        'AUTHORING_POLICY_INVALID', `${where}.enabled`,
        'status=unresolved 却写了 enabled=false：没有确认依据就不能把未决解释成'
        + '『作者明确关闭』；请补 confirmation_ref 或保持 null',
      ))
    }
    problems.push(...checkLevel(level, where))
    problems.push(...checkCadence(cadence, where))
    return problems
  }

  // confirmed：必须能指出确认依据，且 enabled 与三个子结构严格对应。
  const ref = payload.confirmation_ref
  if (!(typeof ref === 'string' && ref.trim() !== '')) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.confirmation_ref`,
      'status=confirmed 必须给出 confirmation_ref（指向真实已有记录，不自动补造）'))
  }
  if (enabled === null) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.enabled`,
      'status=confirmed 时 enabled 必须是明确的 true / false'))
  }
  if (enabled === true) {
    problems.push(...checkLevel(level, where, { required: true }))
    problems.push(...checkCadence(cadence, where, { required: true }))
    const catalog = isMapping(payload.catalog)
      ? payload.catalog
      : {
        version: payload.level_catalog_version,
        digest: payload.level_catalog_digest,
        ref: payload.level_catalog_ref,
      }
    if (!(isMapping(catalog) && String(catalog.version || '').trim() !== ''
      && String(catalog.ref || '').trim() !== '')) {
      problems.push(bad(
        'AUTHORING_POLICY_INVALID', where,
        '启用配置必须携带分级说明的版本与引用：解释版本变化要让旧确认失效，'
        + '不能让每个技能各自维护一份会漂移的解释',
      ))
    } else {
      problems.push(...checkHex(catalog.digest, where, 'level_catalog_digest'))
    }
  } else if (enabled === false) {
    for (const [name, value] of [['level', level], ['cadence', cadence]]) {
      if (!(value === null || value === undefined || (isMapping(value) && Object.keys(value).length === 0))) {
        problems.push(bad(
          'AUTHORING_POLICY_INVALID', `${where}.${name}`,
          `enabled=false 时 ${name} 必须是 null（不能一边说关闭一边留着启用值）`,
        ))
      }
    }
  }
  problems.push(...checkOverrides(payload.overrides, where))
  return problems
}

/**
 * 校验档位段（`level.start` / `level.ceiling`）。
 * @param {unknown} level - 档位段。
 * @param {string} where - 定位前缀。
 * @param {{required?: boolean}} [options] - `required` 为真时缺失即报错。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function checkLevel(level, where, options = {}) {
  const required = options.required ?? false
  /** @type {Array<Record<string, string>>} */
  const problems = []
  if (level === null || level === undefined || (isMapping(level) && Object.keys(level).length === 0)) {
    if (required) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.level`,
        '启用配置必须给出 level.start 与 level.ceiling'))
    }
    return problems
  }
  if (!isMapping(level)) {
    return [bad('AUTHORING_POLICY_INVALID', `${where}.level`, 'level 必须是对象或 null')]
  }
  const start = level.start
  const ceiling = level.ceiling
  for (const [field, value] of [['start', start], ['ceiling', ceiling]]) {
    if (value === null || value === undefined) {
      if (!required) continue
    }
    if (!pyIn(value, LEVEL_LABELS)) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.level.${field}`,
        `档位必须使用既有标签 ${LEVEL_LABELS.join(' / ')}：${pyRepr(value)}`))
    }
  }
  if (pyIn(start, LEVEL_LABELS) && pyIn(ceiling, LEVEL_LABELS)) {
    if (LEVEL_LABELS.indexOf(start) > LEVEL_LABELS.indexOf(ceiling)) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.level`,
        `start(${start}) 不能高于 ceiling(${ceiling})`))
    }
  }
  return problems
}

/**
 * 校验频率段（`cadence.label` / `metric` / `window` / `target`）。
 * @param {unknown} cadence - 频率段。
 * @param {string} where - 定位前缀。
 * @param {{required?: boolean}} [options] - `required` 为真时缺失即报错。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function checkCadence(cadence, where, options = {}) {
  const required = options.required ?? false
  /** @type {Array<Record<string, string>>} */
  const problems = []
  if (cadence === null || cadence === undefined || (isMapping(cadence) && Object.keys(cadence).length === 0)) {
    if (required) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence`,
        '启用配置必须给出 cadence.label / metric / window / target'))
    }
    return problems
  }
  if (!isMapping(cadence)) {
    return [bad('AUTHORING_POLICY_INVALID', `${where}.cadence`, 'cadence 必须是对象或 null')]
  }
  const label = cadence.label
  if (label !== null && label !== undefined && !pyIn(label, CADENCE_LABELS)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.label`,
      `label 必须是 ${CADENCE_LABELS.join(' / ')}：${pyRepr(label)}`))
  }
  const metric = cadence.metric
  if ((metric === null || metric === undefined) && !required) {
    return problems
  }
  if (!pyIn(metric, CADENCE_METRICS)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.metric`,
      `metric 必须明确按事件还是按章节计数（${CADENCE_METRICS.join(' / ')}）：${pyRepr(metric)}`))
  }
  const window = cadence.window
  if (!isMapping(window)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.window`,
      'window 必须给出 kind 与 size'))
    return problems
  }
  const kind = window.kind
  const size = window.size
  if (!pyIn(kind, CADENCE_WINDOW_KINDS)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.window.kind`,
      `window.kind 必须是 ${CADENCE_WINDOW_KINDS.join(' / ')}：${pyRepr(kind)}`))
  } else if (kind === 'rolling-chapters') {
    if (!isInt(size) || size < 1) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.window.size`,
        `rolling-chapters 的 size 必须是正整数：${pyRepr(size)}`))
    }
  } else if (!(size === null || size === undefined)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.window.size`,
      `window.kind=${kind} 时 size 必须是 null`))
  }
  const target = cadence.target
  if (!isMapping(target)) {
    problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.target`,
      'target 必须给出可计算的 min（与可空的 max）——不允许只写『高频』'))
  } else {
    const minimum = target.min
    const maximum = target.max
    if (!isInt(minimum) || minimum < 0) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.target.min`,
        `target.min 必须是 ≥0 的整数：${pyRepr(minimum)}`))
    } else if (!(maximum === null || maximum === undefined) && (!isInt(maximum) || maximum < minimum)) {
      problems.push(bad('AUTHORING_POLICY_INVALID', `${where}.cadence.target.max`,
        `target.max 必须 ≥ min：min=${minimum} max=${pyRepr(maximum)}`))
    }
  }
  return problems
}

/**
 * 局部覆盖：每项必须有稳定 ID、作用域、理由与确认依据；同域同字段不得冲突。
 * @param {unknown} overrides - `overrides` 段。
 * @param {string} where - 定位前缀。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function checkOverrides(overrides, where) {
  if (overrides === null || overrides === undefined) return []
  if (!Array.isArray(overrides)) {
    return [bad('AUTHORING_POLICY_INVALID', `${where}.overrides`, 'overrides 必须是数组')]
  }
  /** @type {Array<Record<string, string>>} */
  const problems = []
  /** @type {Set<string>} */
  const seenIds = new Set()
  /** @type {Map<string, string>} */
  const seenScopeField = new Map()
  for (let index = 0; index < overrides.length; index += 1) {
    const item = overrides[index]
    const locator = `${where}.overrides[${index}]`
    if (!isMapping(item)) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, '覆盖项必须是对象'))
      continue
    }
    const overrideId = item.override_id
    if (!(typeof overrideId === 'string' && overrideId.trim() !== '')) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, '覆盖项缺少稳定 override_id'))
    } else if (seenIds.has(overrideId)) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, `override_id 重复：${overrideId}`))
    } else {
      seenIds.add(overrideId)
    }
    const scope = item.scope
    const volume = normalizeVolumeToken(item.volume_id)
    if (!['volume', 'unit', 'chapter'].includes(scope)) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator,
        `scope 必须是 volume / unit / chapter：${pyRepr(scope)}`))
      continue
    }
    if (volume === null || volume === undefined) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator,
        `volume_id 必须是卷号：${pyRepr(item.volume_id)}`))
      continue
    }
    if (scope === 'unit' && !(typeof item.unit_id === 'string' && item.unit_id.trim() !== '')) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, 'scope=unit 必须给出 unit_id'))
    }
    if (scope === 'chapter' && !(typeof item.chapter_id === 'string' && item.chapter_id.trim() !== '')) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, 'scope=chapter 必须给出 chapter_id'))
    }
    const patch = item.patch
    if (!isMapping(patch) || Object.keys(patch).length === 0) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, '覆盖项必须给出非空 patch'))
    } else {
      // 冲突键必须精确到"同一作用域定位 + 同一字段"：只比 volume_id 会把
      // 不同章节的合法例外误判成冲突。
      //
      // 定位里的卷号用**规范化后**的 token，不用原文：`volume_id: 1` 与
      // `volume_id: "volume-01"` 在 `overrideApplies` 里是同一个卷（那里同样先规范化），
      // 用原文当键就等于让两条**都适用**的覆盖各自占一个键——冲突漏报，
      // 而 `resolveEffectivePolicy` 会按 override_id 顺序逐条覆盖，最后一个静默胜出，
      // 正是本节要禁止的"按顺序随便选一个"。`scope` 与 unit/chapter 的取值同样是
      // 判定适用性的同一份文本（`overrideApplies` 直接比较），无需再规范化。
      const location = [
        scope, pyText(volume), pyText(item.unit_id || ''),
        pyText(item.chapter_id || ''),
      ].join('|')
      for (const field of Object.keys(patch)) {
        const key = `${location}\u0000${field}`
        if (seenScopeField.has(key)) {
          problems.push(bad(
            'AUTHORING_POLICY_INVALID', locator,
            `同一作用域对字段 ${field} 有相互冲突的覆盖`
            + `（与 ${seenScopeField.get(key)} 冲突）；不能按文件顺序或最后更新时间随便选一个`,
          ))
        } else {
          seenScopeField.set(key, pyText(overrideId))
        }
      }
    }
    if (!(typeof item.reason === 'string' && item.reason.trim() !== '')) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator, '覆盖项必须给出 reason'))
    }
    if (!(typeof item.confirmation_ref === 'string' && item.confirmation_ref.trim() !== '')) {
      problems.push(bad('AUTHORING_POLICY_INVALID', locator,
        '覆盖项必须给出 confirmation_ref；模型不能通过创建 override '
        + '自动获得修改配置的权限'))
    }
  }
  return problems
}

/**
 * 按"项目基线 → 卷级 → 单元 → 章节"逐层解析出本处有效配置。
 *
 * 三条硬规则（方案 7.3）：
 *
 * 1. **没有 override 表示继承，不表示恢复默认值**；
 * 2. `null` 不能默认为关闭；关闭必须是明确布尔值 + 有效确认；
 * 3. 同作用域同字段冲突直接报错，不按顺序选一个。
 *
 * 返回 `{ok, effective, applied_override_ids, diagnostics}`。这里只做**确定性**解析，
 * 不解释档位内容、不读时钟、不掺随机值——摘要因此可复现。
 * @param {Record<string, unknown>} payload - 创作配置文档。
 * @param {{volume?: unknown, unit_id?: string|null, chapter_id?: string|null}} options - 解析目标作用域。
 * @returns {{ok: boolean, effective: Record<string, unknown>|null, applied_override_ids: string[],
 *   diagnostics: Array<Record<string, string>>}} 解析结果。
 */
export function resolveEffectivePolicy(payload, options = {}) {
  const volume = options.volume
  const unitId = options.unit_id ?? null
  const chapterId = options.chapter_id ?? null
  const diagnostics = validateAuthoringPolicy(payload)
  /** @type {{ok: boolean, effective: Record<string, unknown>|null, applied_override_ids: string[],
   *   diagnostics: Array<Record<string, string>>}} */
  const result = {
    ok: !diagnostics.some((item) => item.level === 'error'),
    effective: null,
    applied_override_ids: [],
    diagnostics,
  }
  if (!isMapping(payload) || !result.ok) return result
  /** @type {Record<string, unknown>} */
  const effective = {
    schema_version: payload.schema_version,
    policy_id: payload.policy_id,
    revision: payload.revision,
    status: payload.status,
    // Python `normalize_volume_token` 失败返回 `None`；JS 版返回 `undefined`，
    // 这里统一成 `null`，避免下游按 `=== null` 判空时漏判。
    volume_id: normalizeVolumeToken(volume) ?? null,
    unit_id: unitId,
    chapter_id: chapterId,
    enabled: payload.enabled,
    level: payload.level,
    cadence: payload.cadence,
    catalog: isMapping(payload.catalog) ? payload.catalog : {
      version: payload.level_catalog_version,
      digest: payload.level_catalog_digest,
      ref: payload.level_catalog_ref,
    },
    confirmation_ref: payload.confirmation_ref,
  }
  if (effective.volume_id === null || effective.volume_id === undefined) {
    result.ok = false
    result.diagnostics.push(bad('VOLUME_INVALID', 'volume', `卷号无法规范化：${pyRepr(volume)}`))
    return result
  }
  /** @type {string[]} */
  const applied = []
  const overrides = Array.isArray(payload.overrides) ? [...payload.overrides] : []
  overrides.sort((left, right) => compareStrings(pyText(left?.override_id), pyText(right?.override_id)))
  for (const item of overrides) {
    if (!overrideApplies(item, effective.volume_id, unitId, chapterId)) continue
    const patch = isMapping(item?.patch) ? item.patch : {}
    for (const field of Object.keys(patch).sort(compareStrings)) {
      const value = patch[field]
      if (['enabled', 'level', 'cadence', 'catalog'].includes(field)) {
        effective[field] = value
      } else {
        // 未知字段直接报错：静默忽略会让"我改了但没生效"变成不可见的失败。
        result.diagnostics.push(bad(
          'AUTHORING_POLICY_INVALID', `overrides[${pyText(item?.override_id)}].patch`,
          `patch 不支持字段 ${pyRepr(field)}；可覆盖的是 enabled / level / cadence / catalog`,
        ))
        result.ok = false
      }
    }
    applied.push(pyText(item?.override_id))
  }
  result.effective = effective
  result.applied_override_ids = applied
  return result
}

/**
 * Python 字符串比较（码点序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareStrings(left, right) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 某条覆盖是否适用于给定作用域。
 * @param {unknown} item - 覆盖项。
 * @param {string} volume - 规范化卷号。
 * @param {string|null} unitId - 单元 ID。
 * @param {string|null} chapterId - 章节 ID。
 * @returns {boolean} 是否适用。
 */
function overrideApplies(item, volume, unitId, chapterId) {
  if (!isMapping(item)) return false
  if (normalizeVolumeToken(item.volume_id) !== volume) return false
  const scope = item.scope
  if (scope === 'volume') return true
  if (scope === 'unit') return Boolean(unitId) && pyText(item.unit_id) === pyText(unitId)
  return Boolean(chapterId) && pyText(item.chapter_id) === pyText(chapterId)
}

// --------------------------------------------------------------------------- //
// 立绘工作项
// --------------------------------------------------------------------------- //

/**
 * 结构校验 `_meta/立绘记录.json`。
 *
 * **这里不做的事**：不判断图片是否忠实于角色。脚本能检查的只是"审阅证据是否完整"——
 * 不能用"文件非空"证明性别、人数、服装和构图正确。
 * @param {unknown} payload - 立绘记录文档。
 * @param {{volume?: unknown}} [options] - 目标卷（给出时核对每条记录的卷号）。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
export function validateIllustrationRecords(payload, options = {}) {
  const volume = options.volume ?? null
  const where = ILLUSTRATION_RECORD_PATH
  /** @type {Array<Record<string, string>>} */
  const problems = []
  if (!isMapping(payload) || !Array.isArray(payload.records)) {
    return [bad('ILLUSTRATION_RECORD_INVALID', where, '立绘记录必须是含 records 数组的对象')]
  }
  // 目标卷要分三态：**没给**（不核对卷号）、**给了且能规范化**（逐条核对）、
  // **给了但规范化失败**。第三态旧写法与第一态合并（`normalizeVolumeToken` 失败返回
  // undefined，`token !== null` 于是为假），于是一个拼错的卷号会让"记录卷号与目标卷一致"
  // 这条检查整条消失：别卷的记录一条不报地通过。`validateHandoff` 对同一个参数是按不一致
  // 报出来的，两处口径必须一致——这里同样报出来，而不是静默降级。
  const requestedVolume = volume === null || volume === undefined ? null : String(volume).trim()
  const token = requestedVolume === null || requestedVolume === ''
    ? null
    : normalizeVolumeToken(requestedVolume) ?? null
  if (requestedVolume !== null && requestedVolume !== '' && token === null) {
    problems.push(bad('VOLUME_INVALID', 'volume',
      `卷号无法规范化：${pyRepr(volume)}；无法逐条核对记录卷号，不能当作"没给卷号"跳过`))
  }
  /** @type {Set<string>} */
  const seen = new Set()
  for (let index = 0; index < payload.records.length; index += 1) {
    const item = payload.records[index]
    const locator = `${where}.records[${index}]`
    if (!isMapping(item)) {
      problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator, '每条记录必须是对象'))
      continue
    }
    const objectId = item.object_id
    if (!(typeof objectId === 'string' && objectId.trim() !== '')) {
      problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator, '记录缺少 object_id'))
      continue
    }
    const key = objectId.trim()
    if (seen.has(key)) {
      problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator, `object_id 重复：${key}`))
    }
    seen.add(key)
    const state = item.state
    if (!ILLUSTRATION_STATES.includes(state)) {
      problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator,
        `state 必须是 ${ILLUSTRATION_STATES.join(' / ')}：${pyRepr(state)}`))
    }
    const itemVolume = normalizeVolumeToken(item.volume)
    if (itemVolume === null || itemVolume === undefined) {
      problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator,
        '记录必须绑定卷号（image 不属于任何卷就无法跨卷复用与失效）：'
        + `${pyRepr(item.volume)}`))
    } else if (token !== null && itemVolume !== token) {
      problems.push(bad('VOLUME_METADATA_MISMATCH', locator,
        `记录卷号 ${itemVolume} 与目标卷 ${token} 不一致`))
    }
    problems.push(...checkHex(item.visual_fingerprint, locator, 'visual_fingerprint'))
    if (['generated', 'verified', 'stale', 'needs-review'].includes(state)) {
      if (!(typeof item.image === 'string' && item.image.trim() !== '')) {
        problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator,
          `state=${state} 必须记录图片相对路径`))
      }
      problems.push(...checkHex(item.image_digest, locator, 'image_digest'))
    }
    if (state === 'verified') {
      // verified 绑定的是**当前输入摘要**：换了外观、模型或工作流，旧核验就失效。
      if (!(typeof item.verified_ref === 'string' && item.verified_ref.trim() !== '')) {
        problems.push(bad('ILLUSTRATION_UNVERIFIED', locator,
          'verified 必须绑定核验依据（verified_ref）'))
      }
    }
    if (state === 'waived') {
      if (!(typeof item.waiver_ref === 'string' && item.waiver_ref.trim() !== '')) {
        problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator,
          'waived 必须给出作者明确批准的 waiver_ref 与作用域；'
          + 'agent 不能因为麻烦自行填写'))
      }
    }
    if (state === 'failed') {
      if (!(typeof item.error_code === 'string' && item.error_code.trim() !== '')) {
        problems.push(bad('ILLUSTRATION_RECORD_INVALID', locator,
          'failed 必须记录 error_code 与可重试性'))
      }
    }
  }
  return problems
}

// --------------------------------------------------------------------------- //
// 交接记录
// --------------------------------------------------------------------------- //

/**
 * 结构校验 `_meta/交接记录/volume-NN.json`。
 *
 * `ready` 不是永久通行证：maker 读取时还要核对当前文件摘要。这里只保证"签发时该有的
 * 证据段都在，且 required 角色的对象摘要、立绘证据与审计结论没有被省略"。
 * @param {unknown} payload - 交接记录文档。
 * @param {{volume?: unknown}} [options] - 目标卷（给出时核对记录卷号）。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
export function validateHandoff(payload, options = {}) {
  const volume = options.volume ?? null
  const where = `${HANDOFF_DIR}/volume-NN.json`
  /** @type {Array<Record<string, string>>} */
  const problems = []
  if (!isMapping(payload)) {
    return [bad('HANDOFF_INVALID', where, '交接记录顶层必须是对象')]
  }
  const token = normalizeVolumeToken(payload.volume)
  if (token === null || token === undefined) {
    problems.push(bad('HANDOFF_INVALID', `${where}.volume`,
      `缺少或非法卷号：${pyRepr(payload.volume)}`))
  }
  if (volume !== null && volume !== undefined && token !== null && token !== undefined) {
    const expected = normalizeVolumeToken(volume)
    if (expected !== token) {
      problems.push(bad('VOLUME_METADATA_MISMATCH', `${where}.volume`,
        `交接记录卷号 ${token} 与目标卷 ${expected} 不一致`))
    }
  }
  const version = payload.contract_version
  if (!isInt(version) || version < 1) {
    problems.push(bad('HANDOFF_INVALID', `${where}.contract_version`,
      `必须写明契约版本：${pyRepr(version)}`))
  } else if (version > CONTRACT_VERSION) {
    problems.push(bad(
      'CONTRACT_VERSION_UNSUPPORTED', `${where}.contract_version`,
      `交接记录的契约版本 ${version} 高于本技能支持的 ${CONTRACT_VERSION}；`
      + '请升级技能，不要忽略不认识的字段',
    ))
  }
  for (const section of HANDOFF_REQUIRED_SECTIONS) {
    if (!(section in payload)) {
      problems.push(bad('HANDOFF_INVALID', `${where}.${section}`,
        `交接记录缺少必需证据段：${section}`))
    }
  }
  const roles = payload.required_roles
  if (Array.isArray(roles)) {
    for (let index = 0; index < roles.length; index += 1) {
      const role = roles[index]
      const locator = `${where}.required_roles[${index}]`
      if (!isMapping(role)) {
        problems.push(bad('HANDOFF_INVALID', locator, '角色条目必须是对象'))
        continue
      }
      if (!(typeof role.entity_id === 'string' && role.entity_id.trim() !== '')) {
        problems.push(bad('HANDOFF_INVALID', locator, '缺少 entity_id'))
      }
      if (!(typeof role.object_id === 'string' && role.object_id.trim() !== '')) {
        problems.push(bad('ROLE_REQUIRED_MISSING', locator,
          'required 角色必须写出本卷有效对象 ID'))
      }
      problems.push(...checkHex(role.object_digest, locator, 'object_digest'))
      if (!(role.adoption === null || role.adoption === undefined) && !ADOPTION_STATUSES.includes(role.adoption)) {
        problems.push(bad('HANDOFF_INVALID', locator,
          `adoption 非法：${pyRepr(role.adoption)}`))
      }
    }
  } else if (!(roles === null || roles === undefined)) {
    problems.push(bad('HANDOFF_INVALID', `${where}.required_roles`, 'required_roles 必须是数组'))
  }
  const policy = payload.authoring_policy
  if (!(policy === null || policy === undefined)) {
    if (!isMapping(policy)) {
      problems.push(bad('HANDOFF_INVALID', `${where}.authoring_policy`, '必须是对象'))
    } else {
      if (!isInt(policy.revision)) {
        problems.push(bad('AUTHORING_POLICY_MISSING', `${where}.authoring_policy`,
          '交接必须记录作者配置的 revision'))
      }
      problems.push(...checkHex(policy.digest, `${where}.authoring_policy`, 'digest'))
    }
  }
  const illustration = payload.illustration
  if (isMapping(illustration)) {
    const required = illustration.required
    const verified = illustration.verified
    const waived = illustration.waived
    if (Array.isArray(required)) {
      const accounted = new Set([...(Array.isArray(verified) ? verified : []), ...(Array.isArray(waived) ? waived : [])])
      const missing = required.filter((item) => !accounted.has(item))
      if (missing.length > 0) {
        problems.push(bad(
          'ILLUSTRATION_MISSING', `${where}.illustration`,
          `required 角色缺少已核验立绘或明确免生成决定：${missing.map((item) => pyText(item)).sort(compareStrings).join('、')}`,
        ))
      }
    }
  }
  const audit = payload.audit
  if (isMapping(audit)) {
    if (pyTruthy(audit.errors)) {
      problems.push(bad('HANDOFF_INVALID', `${where}.audit`,
        '审计仍有未处理的错误，不能签发 ready 交接记录'))
    }
  }
  return problems
}

/**
 * Python 真值判定（`[]` / `{}` / `""` / `0` 都是假）。
 * @param {unknown} value - 值。
 * @returns {boolean} Python 意义上的真假。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'string') return value !== ''
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

// --------------------------------------------------------------------------- //
// 导入拆分结果
// --------------------------------------------------------------------------- //

/**
 * 结构校验酒馆多对象拆分结果（`_meta/导入批次/<batch>/拆分清单.json`）。
 *
 * 只校验结构与来源可追溯性：**不判断拆分质量**。模型给出的 confidence 只能作提示，
 * 不能单独成为自动确认标准。
 *
 * 传入 `materials`（材料包列表）时会额外核对"来源指针真的存在"与"覆盖记录回链到
 * 真实候选／对象"——这两项过去只在 schema 文件里写着，Python 入口却放行，
 * 于是"候选缺 entity_id/type/scope/coverage 也能通过"（方案 2.5、T14、T12）。
 * @param {unknown} payload - 拆分清单文档。
 * @param {{materials?: unknown, volume?: unknown, require_coverage?: boolean}} [options] -
 *   材料包（用于来源指针核对）、目标卷与是否要求覆盖清单。
 * @returns {Array<Record<string, string>>} 诊断列表。
 * @throws {Error} 需要核对材料包但 `tavern-extraction.js` 尚未落盘时（接线故障）。
 */
export function validateExtractionResult(payload, options = {}) {
  const materials = options.materials ?? null
  const volume = options.volume ?? null
  const requireCoverage = options.require_coverage ?? true
  const where = `${IMPORT_BATCH_DIR}/<batch>/拆分清单.json`
  /** @type {Array<Record<string, string>>} */
  const problems = []
  if (!isMapping(payload)) {
    return [bad('IMPORT_EXTRACTION_INVALID', where, '拆分清单顶层必须是对象')]
  }
  if (payload.schema_version !== 1) {
    problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.schema_version`,
      'schema_version 必须为 1'))
  }
  const batchId = payload.batch_id
  if (!(typeof batchId === 'string' && batchId.trim() !== '')) {
    problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.batch_id`, '缺少 batch_id'))
  }
  const source = payload.source
  if (!isMapping(source)) {
    problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.source`,
      '必须记录来源身份与内容摘要（不能用文件名当身份）'))
  } else {
    if (!(typeof source.source_id === 'string' && source.source_id.trim() !== '')) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.source.source_id`,
        '缺少 source_id'))
    }
    problems.push(...checkHex(source.source_digest, `${where}.source`, 'source_digest'))
  }

  // 来源身份集合：单来源格式来自 source，多来源批次来自 sources[]（方案 5.2、T11）。
  /** @type {Set<string>} */
  const knownSources = new Set()
  if (isMapping(source) && typeof source.source_id === 'string') {
    knownSources.add(source.source_id.trim())
  }
  const extraSources = payload.sources
  if (!(extraSources === null || extraSources === undefined)) {
    if (!Array.isArray(extraSources)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.sources`,
        'sources 必须是数组（多来源批次）'))
    } else {
      for (let index = 0; index < extraSources.length; index += 1) {
        const item = extraSources[index]
        const locator = `${where}.sources[${index}]`
        if (!isMapping(item)) {
          problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, '来源必须是对象'))
          continue
        }
        if (!(typeof item.source_id === 'string' && item.source_id.trim() !== '')) {
          problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, '缺少 source_id'))
        } else {
          knownSources.add(item.source_id.trim())
        }
        problems.push(...checkHex(item.source_digest, locator, 'source_digest'))
      }
    }
  }

  const declaredVolume = pyTruthy(payload.volume) ? normalizeVolumeToken(payload.volume) : null
  const requested = pyTruthy(volume) ? normalizeVolumeToken(volume) : null
  if (pyTruthy(declaredVolume) && pyTruthy(requested) && declaredVolume !== requested) {
    problems.push(bad(
      'IMPORT_VOLUME_MISMATCH', `${where}.volume`,
      `拆分清单声明的卷号 ${declaredVolume} 与本次请求的 ${requested} 不一致；`
      + '不得静默改写候选卷',
    ))
  }

  // 材料包里真实存在的来源指针：候选与覆盖记录都必须指向它们（T12、T13）。
  /** @type {Set<string>} */
  const knownPointers = new Set()
  /** @type {Set<string>} */
  const knownSourcePointers = new Set()
  if (!(materials === null || materials === undefined)) {
    const tavernExtraction = tavernExtractionLayer()
    const materialPointers = tavernExtraction.materialPointers ?? tavernExtraction.material_pointers
    if (typeof materialPointers !== 'function') {
      throw new Error('tavern-extraction.js 未导出 materialPointers（接线故障）：无法核对材料包来源指针')
    }
    const packages = Array.isArray(materials) ? materials : [materials]
    for (const pack of packages) {
      if (!isMapping(pack)) continue
      const sourceId = pyText(pack.source_id || '').trim()
      for (const pointer of materialPointers(pack)) {
        knownPointers.add(pointer)
        knownSourcePointers.add(`${sourceId}\u0000${pointer}`)
      }
    }
  }

  const candidates = payload.candidates
  if (!Array.isArray(candidates)) {
    problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.candidates`, 'candidates 必须是数组'))
    return problems
  }
  if (candidates.length === 0) {
    problems.push(bad(
      'IMPORT_EXTRACTION_INCOMPLETE', `${where}.candidates`,
      '拆分结果没有任何候选：来源里确实没有可拆分对象时也应显式说明，'
      + '不能把空数组当成功的自动拆分',
    ))
  }
  /** @type {Set<string>} */
  const seen = new Set()
  /** @type {Map<string, string>} */
  const seenEntities = new Map()
  /** @type {Map<string, string>} */
  const seenObjects = new Map()
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]
    const locator = `${where}.candidates[${index}]`
    if (!isMapping(candidate)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, '候选必须是对象'))
      continue
    }
    const candidateId = candidate.candidate_id
    if (!(typeof candidateId === 'string' && candidateId.trim() !== '')) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, '缺少 candidate_id'))
    } else if (seen.has(candidateId)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, `candidate_id 重复：${candidateId}`))
    } else {
      seen.add(candidateId)
    }

    const entityId = candidate.entity_id
    if (!(typeof entityId === 'string' && entityId.trim() !== '')) {
      problems.push(bad(
        'IMPORT_EXTRACTION_INCOMPLETE', locator,
        '缺少 entity_id：稳定实体身份必须由候选显式给出，不能靠文件名或数组下标推断',
      ))
    } else {
      const entityKey = entityId.trim()
      if (seenEntities.has(entityKey)) {
        problems.push(bad(
          'IMPORT_ENTITY_DUPLICATED', locator,
          `同一实体在本批次重复登记：${entityKey}（已在 ${seenEntities.get(entityKey)}）；`
          + '同一人物的多个片段应聚合成一个候选',
        ))
      } else {
        seenEntities.set(entityKey, locator)
      }
    }

    const objectType = candidate.type
    if (objectType === null || objectType === undefined) {
      problems.push(bad(
        'IMPORT_EXTRACTION_INCOMPLETE', locator,
        '缺少 type：类型决定目录与正文结构，不能由渲染器猜',
      ))
    } else if (!CANDIDATE_TYPES.includes(objectType)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
        `type 非法：${pyRepr(objectType)}；合法取值 ${CANDIDATE_TYPES.join('、')}`))
    }

    const scope = candidate.scope
    if (scope === null || scope === undefined) {
      problems.push(bad(
        'IMPORT_EXTRACTION_INCOMPLETE', locator,
        '缺少 scope：global 必须是明确的作用域判定，缺省不得推断成全局',
      ))
    } else if (!SCOPES.includes(scope)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
        `scope 非法：${pyRepr(scope)}；合法取值 ${SCOPES.join('、')}`))
    } else if (scope === 'global' && objectType === 'character') {
      problems.push(bad(
        'IMPORT_CHARACTER_GLOBAL_FORBIDDEN', locator,
        '角色不得声明 scope: global：characters/ 只是容器，角色正文状态按卷管理（T16）',
      ))
    }

    const candidateVolume = pyTruthy(candidate.volume) ? normalizeVolumeToken(candidate.volume) : null
    if (pyTruthy(candidate.volume) && (candidateVolume === null || candidateVolume === undefined)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
        `卷号无法规范化：${pyRepr(candidate.volume)}（应形如 volume-01）`))
    }
    if (pyTruthy(candidateVolume) && pyTruthy(requested) && scope === 'volume' && candidateVolume !== requested) {
      problems.push(bad(
        'IMPORT_VOLUME_MISMATCH', locator,
        `候选卷号 ${candidateVolume} 与请求卷 ${requested} 不一致（T15）`,
      ))
    }

    const objectId = candidate.object_id
    if (!(objectId === null || objectId === undefined)) {
      if (!(typeof objectId === 'string' && isRoutableObjectId(objectId))) {
        problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
          `object_id 不能当文件名词干：${pyRepr(objectId)}`))
      } else if (seenObjects.has(objectId.trim())) {
        problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
          `object_id 重复：${objectId}`))
      } else {
        seenObjects.set(objectId.trim(), locator)
      }
    }

    const refs = candidate.source_refs
    if (!Array.isArray(refs) || refs.length === 0) {
      problems.push(bad(
        'IMPORT_EXTRACTION_INCOMPLETE', locator,
        '每个候选必须给出 source_refs（来源片段定位）：没有定位就没有『来源覆盖』可言',
      ))
    } else {
      for (let refIndex = 0; refIndex < refs.length; refIndex += 1) {
        const ref = refs[refIndex]
        if (!isMapping(ref)
          || !(typeof ref.source_id === 'string' && String(ref.source_id).trim() !== '')
          || !(typeof ref.pointer === 'string' && String(ref.pointer).trim() !== '')) {
          problems.push(bad('IMPORT_EXTRACTION_INVALID', `${locator}.source_refs[${refIndex}]`,
            '来源定位必须同时给出 source_id 与 pointer'))
          continue
        }
        const refSource = String(ref.source_id).trim()
        const refPointer = String(ref.pointer).trim()
        if (knownSources.size > 0 && !knownSources.has(refSource)) {
          problems.push(bad(
            'IMPORT_SOURCE_UNKNOWN', `${locator}.source_refs[${refIndex}]`,
            `来源引用指向未登记来源：${refSource}`,
          ))
        } else if (knownSourcePointers.size > 0 && !knownSourcePointers.has(`${refSource}\u0000${refPointer}`)) {
          problems.push(bad(
            'IMPORT_SOURCE_POINTER_UNKNOWN', `${locator}.source_refs[${refIndex}]`,
            `来源片段在材料包里不存在：${refSource} ${refPointer}`,
          ))
        }
      }
    }
    const coverageState = candidate.coverage
    if (coverageState === null || coverageState === undefined) {
      problems.push(bad(
        'IMPORT_EXTRACTION_INCOMPLETE', locator,
        '缺少 coverage：每段材料的处置（提取／合并／仅证据／忽略／未决）必须显式写出',
      ))
    } else if (!EXTRACTION_COVERAGE_STATES.includes(coverageState)) {
      problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
        `coverage 非法：${pyRepr(coverageState)}`))
    }
  }

  const coverage = payload.coverage
  if (coverage === null || coverage === undefined) {
    if (requireCoverage) {
      problems.push(bad(
        'IMPORT_EXTRACTION_INCOMPLETE', `${where}.coverage`,
        '缺少覆盖清单：没有它就无法区分『导入完成』与『只处理了一部分』',
      ))
    }
  } else if (!Array.isArray(coverage)) {
    problems.push(bad('IMPORT_EXTRACTION_INVALID', `${where}.coverage`,
      'coverage 必须是来源片段处置记录数组'))
  } else {
    /** @type {Set<string>} */
    const covered = new Set()
    for (let index = 0; index < coverage.length; index += 1) {
      const record = coverage[index]
      const locator = `${where}.coverage[${index}]`
      if (!isMapping(record)) {
        problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, '处置记录必须是对象'))
        continue
      }
      const pointer = record.pointer
      if (!(typeof pointer === 'string' && pointer.trim() !== '')) {
        problems.push(bad('IMPORT_EXTRACTION_INVALID', locator, '缺少 pointer'))
      }
      if (!(typeof record.source_id === 'string' && String(record.source_id).trim() !== '')) {
        problems.push(bad(
          'IMPORT_EXTRACTION_INCOMPLETE', locator,
          '处置记录必须带 source_id：两张来源可能有相同的 JSON Pointer（T11）',
        ))
      }
      const state = record.state
      if (!(typeof state === 'string' && EXTRACTION_COVERAGE_STATES.includes(state))) {
        problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
          `state 非法或缺失：${pyRepr(state)}；未处置必须显式写 unresolved，`
          + '不得留空后按通过处理'))
        continue
      }
      if (typeof pointer === 'string' && pointer.trim() !== '' && pyTruthy(record.source_id)) {
        const key = `${String(record.source_id).trim()}\u0000${pointer.trim()}`
        if (covered.has(key)) {
          problems.push(bad('IMPORT_EXTRACTION_INVALID', locator,
            `同一来源片段重复处置：${pointer.trim()}`))
        }
        covered.add(key)
        if (knownSourcePointers.size > 0 && !knownSourcePointers.has(key)) {
          problems.push(bad('IMPORT_SOURCE_POINTER_UNKNOWN', locator,
            `处置记录指向不存在的来源片段：${String(record.source_id).trim()} ${pointer.trim()}`))
        }
      }
      if ((state === 'extracted' || state === 'merged')
        && !(pyTruthy(record.objects) || pyTruthy(record.candidate_ids))) {
        problems.push(bad(
          'IMPORT_EXTRACTION_INCOMPLETE', locator,
          `state=${state} 必须回链到实际候选或对象：断言『已提取』却没有产物不可接受`,
        ))
      }
      if (state === 'ignored' && !(typeof record.note === 'string' && record.note.trim() !== '')) {
        problems.push(bad(
          'IMPORT_EXTRACTION_INCOMPLETE', locator,
          'state=ignored 必须说明原因（空值／结构标记／不适用），'
          + '不能把未知字段静默记为忽略',
        ))
      }
    }
  }
  return problems
}

/** 本模块导出的全部名字（对照源实现的 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'AUTHORING_POLICY_PATH', 'CADENCE_LABELS', 'CADENCE_METRICS', 'CADENCE_WINDOW_KINDS',
  'CANDIDATE_TYPES', 'EXTRACTION_COVERAGE_STATES', 'HANDOFF_DIR', 'HANDOFF_REQUIRED_SECTIONS',
  'ILLUSTRATION_ACCEPTED_STATES', 'ILLUSTRATION_PROMPT_PATH', 'ILLUSTRATION_RECORD_PATH',
  'ILLUSTRATION_STATES', 'IMPORT_BATCH_DIR', 'IMPORT_BATCH_STATES', 'LEVEL_LABELS',
  'POLICY_ENABLED_VALUES', 'POLICY_STATUSES', 'resolveEffectivePolicy',
  'validateAuthoringPolicy', 'validateExtractionResult', 'validateHandoff',
  'validateIllustrationRecords',
])