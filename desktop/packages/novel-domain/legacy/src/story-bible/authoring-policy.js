/**
 * 作者创作配置的**单一权威来源**：读写、解析、摘要与继承。
 *
 * 为什么要有这个模块：档位、频率这类作者约束此前只有"文字存档"。P0 门槛里没有它们，
 * 阶段草案不专门读取、来源快照里没有摘要、跨卷也没有继承规则——于是同一份输入在新会话里
 * 可能得到不同的解释，而**没有任何地方会报错**。
 *
 * 三条职责边界（方案 7.2）：
 *
 * - **程序能保证**：字段存在、类型正确、枚举有效、`start ≤ ceiling`、原始表述与规范化值
 *   同时可追溯、同一输入在重启/跨卷/换会话后得到同一份有效配置、配置变动（revision/digest）
 *   可追溯到受影响的计划与草稿。
 * - **程序不能保证**：正文语义仅凭标签就一定符合某个档位；模型给出的计数或审阅结论一定正确。
 *   那些需要独立审阅，不在这里假装成立。
 * - **模型没有权限**修改已确认配置：只有作者显式变更才生成新版本。
 *
 * JSON 是权威数据（`_meta/创作配置.json`）；`project/作品定位.md` 里的可读说明由它生成，
 * 或标记为只读摘要——**不允许两者都被当作可独立编辑的权威**。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/authoring_policy.py`。
 *
 * ## 跨模块依赖
 *
 * 源实现从 `.artifacts` 取 `AUTHORING_POLICY_PATH`、`LEVEL_LABELS`、`CADENCE_LABELS`、
 * `CADENCE_METRICS`、`CADENCE_WINDOW_KINDS`、`resolve_effective_policy`、
 * `validate_authoring_policy`。`artifacts.js` 属另一分区，本模块用 `node:module` 的同步
 * 加载器**惰性**解析同一个包（详见 {@link dependencies}），因此 `artifacts.js` 到位前后
 * 本模块都能被导入；位置与取值一旦就位，无需改动本文件即可生效。
 *
 * @module story-bible/authoring-policy
 */

import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { sha256Text } from '../lib/hashing.js'
import { canonicalJson, parseJson } from '../lib/json.js'
import { normalizeVolumeToken } from './object-paths.js'
import { readSourceText } from './textcache.js'

/**
 * 作者在 P0 回答这些字段。键名是**中文可读名**（与其它门槛字段一致），
 * 由 {@link mergeSpecFromAnswers} 映射到结构化配置。
 */
export const ANSWER_FIELDS = Object.freeze([
  '启用作者配置',
  '创作档位下限',
  '创作档位上限',
  '频率标签',
  '频率计量',
  '频率窗口',
  '频率窗口大小',
  '频率目标下限',
  '频率目标上限',
  '分级说明版本',
  '分级说明摘要',
  '分级说明引用',
])

/**
 * 权威配置文件的 story-bible 相对路径。
 *
 * 与 `artifacts.AUTHORING_POLICY_PATH` 同值：`context` / `contract_audit` / `handoff` /
 * `migration_plan` 都从**本模块**取这个名字，所以它必须是本模块的一个值导出。
 */
export const AUTHORING_POLICY_PATH = '_meta/创作配置.json'

/** 中文可读值 → 规范化枚举。作者写中文，配置存枚举；两者都要能追溯。 */
export const ENABLED_VALUES = Object.freeze({
  启用: true,
  开启: true,
  开: true,
  true: true,
  不启用: false,
  关闭: false,
  关: false,
  false: false,
})

/** 频率标签的中文写法 → 规范化枚举。 */
export const CADENCE_LABEL_VALUES = Object.freeze({
  稀疏: 'sparse',
  常规: 'regular',
  高频: 'high',
  自定义: 'custom',
})

/** 频率计量的中文写法 → 规范化枚举。 */
export const CADENCE_METRIC_VALUES = Object.freeze({
  独立事件: 'distinct-beat',
  按事件: 'distinct-beat',
  按章节: 'chapter-with-beat',
  含事件章节: 'chapter-with-beat',
})

/** 频率窗口的中文写法 → 规范化枚举。 */
export const CADENCE_WINDOW_VALUES = Object.freeze({
  卷: 'volume',
  单元: 'unit',
  滚动章节: 'rolling-chapters',
})

/** 「启用作者配置」之外的字段：只有在启用时才必填。 */
export const DETAIL_FIELDS = Object.freeze(
  ANSWER_FIELDS.filter((field) => field !== '启用作者配置'),
)

/**
 * 整数解析模式（Python `int(str)` 的常用子集）。
 *
 * 不能直接用 `Number.parseInt`：`parseInt("1.5")` 会静默截断成 `1`，而 Python 的
 * `int("1.5")` 抛 `ValueError`——静默截断会把"作者写了『1.5』"变成"作者写了 1"。
 * 允许前导符号与数字之间的下划线分隔（`1_0` 在 Python 里是 `10`）。
 */
const PY_INT_RE = /^[+-]?[0-9](?:_?[0-9])*$/

/**
 * `Path.is_file()` 的等价判断：任何出错都算"不是文件"，不抛。
 *
 * 读文件本身由 `textcache.readSourceText` 负责（UTF-8 严格解码、剥 BOM），
 * 这里只做存在性预判，对应源实现的 `if not path.is_file(): return None, []`。
 * @param {string} path - 文件路径。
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
 * 是否是对象（Python `isinstance(x, Mapping)`）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否是普通对象。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 取属性，缺失时给 `null`（Python `Mapping.get` 的语义：缺键是 `None`，不是 `undefined`）。
 *
 * 必须用 `null` 而不是 `undefined`：这些对象会被写成 JSON，`undefined` 会让键整条消失。
 * @param {unknown} source - 对象。
 * @param {string} key - 键。
 * @returns {unknown} 值或 `null`。
 */
function getValue(source, key) {
  if (!isMapping(source)) return null
  const value = source[key]
  return value === undefined ? null : value
}

/**
 * 取一个 snake_case 字段，容忍 camelCase 拼写（用于跨分区返回值）。
 * @param {unknown} source - 对象。
 * @param {string} snake - snake_case 键。
 * @param {string} camel - camelCase 键。
 * @returns {unknown} 值或 `null`。
 */
function pickField(source, snake, camel) {
  if (!isMapping(source)) return null
  if (source[snake] !== undefined) return source[snake]
  if (source[camel] !== undefined) return source[camel]
  return null
}

/**
 * 取选项；同时接受 camelCase 与源实现的 snake_case 拼写。
 * @param {object|undefined|null} options - 选项对象。
 * @param {string} camel - camelCase 键。
 * @param {string} snake - snake_case 键。
 * @param {unknown} fallback - 都没有时的取值。
 * @returns {unknown} 选项值。
 */
function option(options, camel, snake, fallback) {
  if (options === null || options === undefined) return fallback
  if (options[camel] !== undefined) return options[camel]
  if (options[snake] !== undefined) return options[snake]
  return fallback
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
 * 取 Python `type(exc).__name__` 的等价异常名（只影响"配置无法解析"那条中文诊断）。
 * @param {unknown} error - 抛出的值。
 * @returns {string} Python 异常名。
 */
function pythonExceptionName(error) {
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  if (error instanceof TypeError) return 'UnicodeDecodeError'
  if (error?.code === 'ENOENT') return 'FileNotFoundError'
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'PermissionError'
  if (error?.code === 'EISDIR') return 'IsADirectoryError'
  if (error?.name && error.name !== 'Error') return error.name
  return 'OSError'
}

/**
 * 配置输入无法解析。**报错而不是猜**——猜出来的档位会被当成作者决定。
 *
 * 源实现是 `class AuthoringPolicyError(ValueError)`，消息里**没有稳定码**（`phase_draft`
 * 直接把这条消息打印给作者看），因此这里保持纯中文消息，不套 `"<CODE>: <原因>"` 形状。
 */
export class AuthoringPolicyError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'AuthoringPolicyError'
  }
}

/** 惰性同步加载器，供 `artifacts.js`（另一分区）使用。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在模块顶层 `from .artifacts import (...)`；`artifacts.py` 属另一分区，在它落盘
 * 之前静态 import 会让本模块整体无法加载。这里用 `node:module` 的同步加载器在
 * **首次使用时**解析并记忆化：真实实现一旦就位即自动生效，测试也可以像 Python 测试
 * monkeypatch 协作者那样注入替身。
 *
 * 注入对象需要提供：`LEVEL_LABELS`、`CADENCE_LABELS`、`CADENCE_METRICS`、
 * `CADENCE_WINDOW_KINDS`、`validateAuthoringPolicy`、`resolveEffectivePolicy`。
 *
 * @type {{artifacts: object|null}}
 */
export const dependencies = {
  artifacts: null,
}

/**
 * 取 `artifacts` 层（记忆化）。
 * @returns {object} 模块命名空间。
 */
function artifactsLayer() {
  if (!dependencies.artifacts) dependencies.artifacts = requireFromHere('./artifacts.js')
  return dependencies.artifacts
}

/**
 * `validateAuthoringPolicy(payload)` 的等价导出名，供跨分区拼写差异兜底。
 * @param {string} camel - camelCase 名。
 * @returns {string} snake_case 名。
 */
function toSnakeCase(camel) {
  return camel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

/**
 * 取 `artifacts` 层的一个导出。
 *
 * camelCase 与 snake_case 两种拼写都认：`PORTING.md §5.1` 要求函数名 camelCase，
 * 但另一分区若按源拼写导出（`resolve_effective_policy`），这里也不该静默失败。
 * @param {string} name - 期望的导出名（camelCase 或 SCREAMING_SNAKE）。
 * @returns {unknown} 导出值。
 * @throws {Error} 模块或导出缺失时（接线故障，不是用户错误）。
 */
function artifact(name) {
  const layer = artifactsLayer()
  if (layer?.[name] !== undefined) return layer[name]
  const snake = toSnakeCase(name)
  if (layer?.[snake] !== undefined) return layer[snake]
  throw new Error(`依赖缺少导出：./artifacts.js 的 ${name}`)
}

/**
 * 读 `artifacts` 层的枚举表。
 * @param {string} name - 常量名（SCREAMING_SNAKE，两侧同名）。
 * @returns {string[]} 取值元组。
 */
function artifactList(name) {
  const value = artifact(name)
  return Array.isArray(value) ? value : [...value]
}

/**
 * 已读入配置 → 它的数字 token。键是 {@link loadProjectPolicy} 返回的那个对象。
 * @type {WeakMap<object, Map<number, string>>}
 */
const policyNumberTokens = new WeakMap()

/**
 * 配置摘要：**排除 `policy_digest` 自身**，用规范化 JSON + 稳定键序。
 *
 * 摘要必须可复现：不能把时钟、随机值或输出对象自己的摘要算进去，否则两个技能
 * 各自序列化一次就会得到不同的摘要，"交接摘要失配"会变成常态化噪声。
 * @param {Record<string, unknown>} payload - 配置对象。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function policyDigest(payload) {
  const body = {}
  if (isMapping(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'policy_digest') continue
      body[key] = value
    }
  }
  const tokens = isMapping(payload) ? policyNumberTokens.get(payload) : undefined
  return sha256Text(canonicalJson(body, tokens ? { rawNumbers: tokens } : undefined))
}

/**
 * 未确认配置的骨架（bootstrap 写的就是它）。
 * @returns {Record<string, unknown>} 配置骨架。
 */
export function emptyPolicy() {
  return {
    schema_version: 1,
    policy_id: 'POLICY-MAIN',
    revision: 1,
    status: 'unresolved',
    enabled: null,
    level_catalog_version: null,
    level_catalog_digest: null,
    level_catalog_ref: null,
    level: { start: null, ceiling: null },
    cadence: {
      label: null,
      metric: null,
      window: { kind: null, size: null },
      target: { min: null, max: null },
    },
    confirmation_ref: null,
    overrides: [],
  }
}

/**
 * 读 `_meta/创作配置.json`；返回 `[配置, 诊断]`。
 *
 * 文件缺失**不是错误**：旧项目还没有这份权威文件，此时配置状态是"未建立"，
 * 由调用方如实报告为 `AUTHORING_POLICY_MISSING`（而不是当成"已关闭"）。
 *
 * 读入走 Python 兼容解析器，数字 token 记在模块内 `WeakMap` 里，因此
 * {@link policyDigest} 能逐字节复现 Python 的规范 JSON（`1.0` 不会退化成 `1`）。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {[Record<string, unknown>|null, string[]]} 配置与诊断消息。
 */
export function loadProjectPolicy(storyBibleRoot) {
  const path = join(String(storyBibleRoot), AUTHORING_POLICY_PATH)
  if (!isFile(path)) return [null, []]
  let parsed
  try {
    parsed = parseJson(readSourceText(path))
  } catch (error) {
    return [null, [`${AUTHORING_POLICY_PATH} 无法解析：${pythonExceptionName(error)}；`
      + '配置坏了不能按默认档继续，请先修复']]
  }
  const payload = parsed.value
  if (!isMapping(payload)) return [null, [`${AUTHORING_POLICY_PATH} 顶层必须是对象`]]
  policyNumberTokens.set(payload, parsed.rawNumbers)
  return [payload, []]
}

/**
 * 作者还没决定/还没解析成功的字段（P0 只问这些，不重复问已确认配置）。
 * @param {unknown} payload - 配置对象，或 `null`。
 * @returns {string[]} 未决字段（中文可读名）。
 */
export function missingAnswerFields(payload) {
  if (!isMapping(payload)) return ['启用作者配置', ...DETAIL_FIELDS]
  const missing = []
  if (getValue(payload, 'status') !== 'confirmed' || getValue(payload, 'enabled') === null) {
    missing.push('启用作者配置')
  }
  if (getValue(payload, 'enabled') === true) {
    const level = isMapping(payload.level) ? payload.level : {}
    const cadence = isMapping(payload.cadence) ? payload.cadence : {}
    const window = isMapping(cadence.window) ? cadence.window : {}
    const target = isMapping(cadence.target) ? cadence.target : {}
    const catalog = isMapping(payload.catalog) ? payload.catalog : {}
    if (!level.start) missing.push('创作档位下限')
    if (!level.ceiling) missing.push('创作档位上限')
    if (!cadence.label) missing.push('频率标签')
    if (!cadence.metric) missing.push('频率计量')
    if (!window.kind) missing.push('频率窗口')
    if (window.kind === 'rolling-chapters' && !window.size) missing.push('频率窗口大小')
    const minimum = target.min
    if (minimum === null || minimum === undefined || minimum === '') missing.push('频率目标下限')
    if (!(payload.level_catalog_version || catalog.version)) missing.push('分级说明版本')
    if (!(payload.level_catalog_ref || catalog.ref)) missing.push('分级说明引用')
  }
  return missing
}

/**
 * 给草案/计划用的配置状态摘要（只读、确定性）。
 *
 * 它是**引用**不是内容：下游记录 revision 与 digest，配置一变就能找出受影响的
 * 计划和草稿；把整份配置复制进每个草案反而会让"哪份是最新的"重新变得含糊。
 *
 * 语义校验委托给 `artifacts.validateAuthoringPolicy`（见 {@link dependencies}）：
 * 没有它时本函数会抛"依赖缺少导出"，因为**静默跳过校验**会让一份坏配置看起来是好的。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {Record<string, unknown>} 状态摘要。
 */
export function policyStatus(storyBibleRoot) {
  const [payload, problems] = loadProjectPolicy(storyBibleRoot)
  /** @type {Record<string, unknown>} */
  const status = {
    path: AUTHORING_POLICY_PATH,
    present: payload !== null,
    status: null,
    revision: null,
    enabled: null,
    digest: null,
    unresolved_fields: [],
    issues: [...problems],
    values: null,
  }
  if (payload === null) {
    status.issues.push(
      '缺少权威创作配置：_meta/创作配置.json 不存在。'
      + '旧项目按未建立处理，但正式交接前必须建立它',
    )
    return status
  }
  status.unresolved_fields = missingAnswerFields(payload)
  const checks = artifact('validateAuthoringPolicy')(payload)
  for (const item of checks ?? []) {
    if (item.level === 'error') status.issues.push(item.message)
  }
  status.status = getValue(payload, 'status')
  status.revision = getValue(payload, 'revision')
  status.enabled = getValue(payload, 'enabled')
  status.digest = policyDigest(payload)
  status.values = {
    level: getValue(payload, 'level'),
    cadence: getValue(payload, 'cadence'),
    catalog: isMapping(getValue(payload, 'catalog')) ? payload.catalog : {
      version: getValue(payload, 'level_catalog_version'),
      digest: getValue(payload, 'level_catalog_digest'),
      ref: getValue(payload, 'level_catalog_ref'),
    },
    confirmation_ref: getValue(payload, 'confirmation_ref'),
  }
  return status
}

/**
 * 把值转成整数；`None` / 空串给 `null`，布尔与非法文本**报错**。
 * @param {unknown} value - 原始值。
 * @param {string} field - 字段名（用于诊断）。
 * @returns {number|null} 整数或 `null`。
 * @throws {AuthoringPolicyError} 值是布尔或不是合法整数文本时。
 */
function coerceInt(value, field) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'boolean') {
    throw new AuthoringPolicyError(`${field} 不能是布尔值：${pyRepr(value)}`)
  }
  if (typeof value === 'number' && Number.isInteger(value)) return value
  const text = String(value).trim()
  if (text === '') return null
  if (!PY_INT_RE.test(text)) {
    throw new AuthoringPolicyError(`${field} 必须是整数：${pyRepr(value)}`)
  }
  return Number.parseInt(text.replace(/_/g, ''), 10)
}

/**
 * 把值转成枚举；未登记的中文写法查表，两者都不中就**报错**（不猜默认值）。
 * @param {unknown} value - 原始值。
 * @param {string} field - 字段名（用于诊断）。
 * @param {Record<string, string>} table - 中文写法 → 枚举。
 * @param {string[]} allowed - 合法枚举取值。
 * @returns {string|null} 枚举值或 `null`。
 * @throws {AuthoringPolicyError} 取值无法解析时。
 */
function coerceEnum(value, field, table, allowed) {
  if (value === null || value === undefined || value === '') return null
  const text = String(value).trim()
  if (allowed.includes(text)) return text
  const mapped = Object.hasOwn(table, text) ? table[text] : undefined
  if (mapped === undefined) {
    throw new AuthoringPolicyError(
      `${field} 无法解析为已知取值：${pyRepr(value)}；`
      + `可用值：${allowed.join('、')}（或对应中文写法）`,
    )
  }
  return mapped
}

/**
 * 把作者答案转成 `merge-json` 规格（供计划里的配置写入项使用）。
 *
 * 严格解析：解析不了就报错，**不用猜测补齐**。`enabled` 的三种取值
 * （true / false / null）语义不同，不能互相顶替。
 * @param {unknown} payload - 现有配置（或 `null`，等价于 {@link emptyPolicy}）。
 * @param {Record<string, unknown>} answers - 作者答案（中文可读名 → 值）。
 * @param {{confirmationRef?: string, confirmation_ref?: string}} options - 确认依据的引用路径。
 * @returns {{set: Record<string, unknown>}} `merge-json` 规格（键是 JSON 指针）。
 * @throws {AuthoringPolicyError} 答案缺失或无法解析时。
 */
export function mergeSpecFromAnswers(payload, answers, options) {
  const confirmationRef = option(options, 'confirmationRef', 'confirmation_ref', null)
  const base = isMapping(payload) ? { ...payload } : emptyPolicy()
  const rawEnabled = getValue(answers, '启用作者配置')
  if (rawEnabled === null || (typeof rawEnabled === 'string' && rawEnabled.trim() === '')) {
    throw new AuthoringPolicyError('必须回答「启用作者配置」：填『启用』或『不启用』')
  }
  const text = String(rawEnabled).trim()
  let enabled = Object.hasOwn(ENABLED_VALUES, text) ? ENABLED_VALUES[text] : undefined
  if (enabled === undefined && typeof rawEnabled === 'boolean') enabled = rawEnabled
  if (enabled === undefined) {
    throw new AuthoringPolicyError(
      `「启用作者配置」无法解析：${pyRepr(rawEnabled)}；请填『启用』或『不启用』`,
    )
  }
  const rawRevision = getValue(base, 'revision')
  const revision = (typeof rawRevision === 'number' && Number.isInteger(rawRevision))
    ? rawRevision + 1
    : 1
  /** @type {Record<string, unknown>} */
  const spec = {
    '/schema_version': 1,
    '/policy_id': getValue(base, 'policy_id') || 'POLICY-MAIN',
    '/revision': revision,
    '/status': 'confirmed',
    '/enabled': enabled,
    '/confirmation_ref': confirmationRef,
    '/overrides': [...(getValue(base, 'overrides') || [])],
  }
  if (enabled === false) {
    Object.assign(spec, {
      '/level': null,
      '/cadence': null,
      '/catalog': null,
      '/level_catalog_version': null,
      '/level_catalog_digest': null,
      '/level_catalog_ref': null,
    })
    return { set: spec }
  }

  const levelLabels = artifactList('LEVEL_LABELS')
  const cadenceLabels = artifactList('CADENCE_LABELS')
  const cadenceMetrics = artifactList('CADENCE_METRICS')
  const cadenceWindowKinds = artifactList('CADENCE_WINDOW_KINDS')
  const levelTable = {}
  for (const label of levelLabels) levelTable[label] = label

  const start = coerceEnum(getValue(answers, '创作档位下限'), '创作档位下限', levelTable, levelLabels)
  const ceiling = coerceEnum(getValue(answers, '创作档位上限'), '创作档位上限', levelTable, levelLabels)
  if (start === null || ceiling === null) {
    throw new AuthoringPolicyError(
      '启用配置必须给出「创作档位下限」与「创作档位上限」（使用既有标签 '
      + levelLabels.join(' / ') + '）',
    )
  }
  const label = coerceEnum(getValue(answers, '频率标签'), '频率标签',
    CADENCE_LABEL_VALUES, cadenceLabels)
  const metric = coerceEnum(getValue(answers, '频率计量'), '频率计量',
    CADENCE_METRIC_VALUES, cadenceMetrics)
  const windowKind = coerceEnum(getValue(answers, '频率窗口'), '频率窗口',
    CADENCE_WINDOW_VALUES, cadenceWindowKinds)
  if (label === null || metric === null || windowKind === null) {
    throw new AuthoringPolicyError('启用配置必须给出频率标签、计量方式与统计窗口')
  }
  const windowSize = coerceInt(getValue(answers, '频率窗口大小'), '频率窗口大小')
  if (windowKind === 'rolling-chapters' && (windowSize === null || windowSize < 1)) {
    throw new AuthoringPolicyError('统计窗口为『滚动章节』时必须给出正整数窗口大小')
  }
  const minimum = coerceInt(getValue(answers, '频率目标下限'), '频率目标下限')
  if (minimum === null || minimum < 0) {
    throw new AuthoringPolicyError('「频率目标下限」必须是 ≥0 的整数：'
      + '不允许只写『高频』后由下游自行猜数值')
  }
  const maximum = coerceInt(getValue(answers, '频率目标上限'), '频率目标上限')
  if (maximum !== null && maximum < minimum) {
    throw new AuthoringPolicyError(`「频率目标上限」必须 ≥ 下限：min=${minimum} max=${maximum}`)
  }
  const catalogVersion = getValue(answers, '分级说明版本')
  const catalogRef = getValue(answers, '分级说明引用')
  if (!(typeof catalogVersion === 'string' && catalogVersion.trim() !== '')) {
    throw new AuthoringPolicyError('启用配置必须给出「分级说明版本」')
  }
  if (!(typeof catalogRef === 'string' && catalogRef.trim() !== '')) {
    throw new AuthoringPolicyError('启用配置必须给出「分级说明引用」（指向真实已有记录）')
  }
  const catalogDigest = String(getValue(answers, '分级说明摘要') || '').trim() || '0'.repeat(64)
  Object.assign(spec, {
    '/level': { start, ceiling },
    '/cadence': {
      label,
      metric,
      window: {
        kind: windowKind,
        size: windowKind === 'rolling-chapters' ? windowSize : null,
      },
      target: { min: minimum, max: maximum },
    },
    '/catalog': {
      version: String(catalogVersion).trim(),
      digest: catalogDigest,
      ref: String(catalogRef).trim(),
    },
    '/level_catalog_version': String(catalogVersion).trim(),
    '/level_catalog_digest': catalogDigest,
    '/level_catalog_ref': String(catalogRef).trim(),
  })
  return { set: spec }
}

/**
 * 按「项目基线 → 卷级 → 单元 → 章节」解析本处有效配置，并带上摘要。
 *
 * 解析委托给 `artifacts.resolveEffectivePolicy`（见 {@link dependencies}）。为了容忍
 * 跨分区的选项拼写差异，调用时**同时**传 camelCase 与 snake_case 键（`unitId`/`unit_id`
 * 等）；返回值按 snake_case 字段读取，并容忍 `appliedOverrideIds` 拼写。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {{volume: unknown, unitId?: string|null, unit_id?: string|null,
 *   chapterId?: string|null, chapter_id?: string|null}} options - 作用域。
 * @returns {Record<string, unknown>} `{ok, effective, applied_override_ids, diagnostics,
 *   policy_revision, policy_digest}`；配置缺失时 `code` 为 `AUTHORING_POLICY_MISSING`。
 */
export function effectivePolicy(storyBibleRoot, options) {
  const volume = option(options, 'volume', 'volume', null)
  const unitId = option(options, 'unitId', 'unit_id', null)
  const chapterId = option(options, 'chapterId', 'chapter_id', null)
  const [payload, problems] = loadProjectPolicy(storyBibleRoot)
  if (payload === null) {
    return {
      ok: false,
      code: 'AUTHORING_POLICY_MISSING',
      message: problems.join('；') || '缺少权威创作配置 _meta/创作配置.json',
      effective: null,
      applied_override_ids: [],
      policy_revision: null,
      policy_digest: null,
      diagnostics: [],
    }
  }
  const resolveEffectivePolicy = artifact('resolveEffectivePolicy')
  const resolved = resolveEffectivePolicy(payload, {
    volume,
    unitId,
    unit_id: unitId,
    chapterId,
    chapter_id: chapterId,
  })
  resolved.policy_revision = getValue(payload, 'revision')
  resolved.policy_digest = policyDigest(payload)
  if (!resolved.ok) {
    const first = (resolved.diagnostics ?? []).find((item) => item.level === 'error') ?? null
    resolved.code = 'AUTHORING_POLICY_INVALID'
    resolved.message = first !== null ? first.message : '配置未通过语义校验'
  }
  return resolved
}

/**
 * 产出**已解析的运行时配置对象**（方案 7.7 的严格 Schema 形状）。
 *
 * - 未决/无效 → `ok=false` + 诊断码，**不返回半份配置**（正式交接必须拒绝）；
 * - 已确认 → `status: confirmed`，`enabled=false` 时 level/cadence/catalog 全为 null，
 *   `enabled=true` 时三者完整。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @param {{volume: unknown, chapterId?: string|null, chapter_id?: string|null,
 *   unitId?: string|null, unit_id?: string|null}} options - 作用域。
 * @returns {Record<string, unknown>} `{ok, code, message, policy, diagnostics}`。
 */
export function resolvedRuntimePolicy(storyBibleRoot, options) {
  const volume = option(options, 'volume', 'volume', null)
  const chapterId = option(options, 'chapterId', 'chapter_id', null)
  const unitId = option(options, 'unitId', 'unit_id', null)
  const resolved = effectivePolicy(storyBibleRoot, { volume, unitId, chapterId })
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code || 'AUTHORING_POLICY_INVALID',
      message: getValue(resolved, 'message') ?? '',
      policy: null,
      diagnostics: resolved.diagnostics ?? [],
    }
  }
  const effective = resolved.effective
  if (getValue(effective, 'status') !== 'confirmed') {
    return {
      ok: false,
      code: 'AUTHORING_POLICY_UNRESOLVED',
      message: '作者创作配置尚未确认（status=unresolved）：'
        + '未决不能被读成『已关闭』或『默认档』；请先在 P0 确认配置',
      policy: null,
      diagnostics: resolved.diagnostics ?? [],
    }
  }
  const token = normalizeVolumeToken(volume)
  if (token === undefined) {
    return {
      ok: false,
      code: 'VOLUME_INVALID',
      message: `卷号无法规范化：${pyRepr(volume)}`,
      policy: null,
      diagnostics: resolved.diagnostics ?? [],
    }
  }
  const enabled = getValue(effective, 'enabled')
  const policy = {
    schema_version: 1,
    policy_id: getValue(effective, 'policy_id'),
    revision: getValue(effective, 'revision'),
    status: 'confirmed',
    enabled: Boolean(enabled),
    volume_id: token,
    chapter_id: chapterId,
    level: enabled ? getValue(effective, 'level') : null,
    cadence: enabled ? getValue(effective, 'cadence') : null,
    catalog: enabled ? getValue(effective, 'catalog') : null,
    applied_override_ids: [...(pickField(resolved, 'applied_override_ids', 'appliedOverrideIds') ?? [])],
    confirmation_ref: getValue(effective, 'confirmation_ref'),
  }
  const body = {}
  for (const [key, value] of Object.entries(policy)) {
    if (key === 'policy_digest') continue
    body[key] = value
  }
  policy.policy_digest = policyDigest(body)
  return {
    ok: true,
    code: null,
    message: '',
    policy,
    diagnostics: resolved.diagnostics ?? [],
  }
}
