/**
 * 创作侧对 Story Bible 契约的**读取模型**：版本兼容、身份字段与作用域。
 *
 * 为什么要有这个模块：设定侧可以加字段、加版本，而创作侧「按未知键忽略」照样能跑——
 * 于是新字段（`entity_id` / `scope` / `volume` / `adoption`）写下去了，
 * 创作侧却继续按旧模型挑选对象，读到上一卷、未来卷或未采用的副卡而**不报警**。
 *
 * 三条约定在这里机器化：
 *
 * 1. **版本必须可比**：不认识的高版本要报错并提示升级，不能忽略不认识的字段；
 * 2. **身份字段必须被认识**：哪些字段属于「对象身份」，字段名在两侧必须一致；
 * 3. **作用域是硬资格条件**：`scope` + `volume` 决定「本卷是否适用」，
 *    `activation.volume_range` 只是**附加条件**，不能当成唯一的分卷机制。
 *
 * @module runtime/story-bible-contract
 */

import { join } from 'node:path'

import { readJsonFile } from '../lib/dsh.js'

/**
 * 本技能实现（并理解）的契约版本。
 *
 * 版本沿革：
 *
 * - `1`：分卷身份契约之前（只读盘点）。
 * - `2`：分卷身份契约。唯一路径路由、角色按卷、清单为 required 权威、采用状态机。
 * - `3`：**证据契约**。导入批次的完成状态只能由执行后复核产生；候选/覆盖/角色准备
 *   必须带可重算的证据。创作侧消费到的对象因此可以要求「有证据的资格」。
 *
 * v2 项目仍然**完全可用**（见 {@link PREVIOUS_CONTRACT_VERSION}）：v3 收紧的是
 * 「什么时候算完成」，不是新增目录规则，所以旧版项目不需要重新走目录迁移。
 */
export const SUPPORTED_CONTRACT_VERSION = 3

/**
 * 仍按**上一版严格规则**正常读取的版本。它不等于 legacy：分卷身份契约照常生效，
 * 只是没有 v3 的证据收紧。把这一档判成 unsupported 会让升级当天所有现存项目停摆。
 */
export const PREVIOUS_CONTRACT_VERSION = 2

/** 仍然可以**只读盘点**的最低契约版本：更低或缺失视为旧库。 */
export const MIN_SUPPORTED_CONTRACT_VERSION = 1

export const CONTRACT_VERSION_FIELD = 'contract_version'
export const PROGRESS_PATH = '_meta/建库进度.json'

export const VOLUME_DIR_PATTERN = '^volume-[0-9]{2,}$'
export const VOLUME_DIR_RE = new RegExp(VOLUME_DIR_PATTERN, 'u')

export const SCOPE_GLOBAL = 'global'
export const SCOPE_VOLUME = 'volume'
export const SCOPES = [SCOPE_GLOBAL, SCOPE_VOLUME]

/**
 * 对象身份字段。设定侧 schema 的 `x-identity-fields` 必须与本清单一致，
 * 一致性由跨技能契约测试钉住（两边各写一份就会漂移）。
 */
export const CARD_IDENTITY_FIELDS = [
  'id', 'entity_id', 'scope', 'volume', 'state_basis',
  'derived_from', 'usage_refs', 'adoption',
]

/**
 * 只表示来源沿革、**不**参与依赖展开的字段。与本字段混用会让本卷卡依赖上一卷卡，
 * 再经依赖展开把历代状态全部带进上下文。
 */
export const PROVENANCE_FIELDS = ['derived_from']

/** 只看本卷、且解析前必须验证采用资格的引用字段。 */
export const SCOPED_REFERENCE_FIELDS = ['usage_refs']

/**
 * 有目录所有权的类型：它们的落点由 `object_path(type, scope, volume, id)` 决定。
 * @type {{[key: string]: string}}
 */
export const TYPE_DIRECTORIES = {
  character: 'characters',
  'world-domain': 'world',
  'plot-arc': 'plot',
  faction: 'factions',
  location: 'locations',
  'item-or-ability': 'items',
}

/** 副卡采用状态机（设定侧同源）。 */
export const ADOPTION_STATUSES = ['candidate', 'compatible', 'adopted', 'excluded']

/**
 * Story Bible 契约版本与本技能不兼容。
 *
 * 源实现是 `class ContractVersionError(RuntimeError)`，并把 `declared` 挂在异常上；
 * JS 侧保持同名字段（缺失时为 `null`）。
 */
export class ContractVersionError extends Error {
  /**
   * @param {string} message - 中文说明。
   * @param {number|null} [declared] - 项目声明的契约版本，未知时为 `null`。
   */
  constructor(message, declared = null) {
    super(message)
    this.name = 'ContractVersionError'
    this.declared = declared ?? null
  }
}

/**
 * 判断值是否为 JSON 对象（源实现里的 `isinstance(x, Mapping)` / `dict`）。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是对象（且非数组、非 null）时为 true。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 卷号规范化；与设定侧 `object_paths.normalize_volume_token` 同语义。
 *
 * 宽度**不设两位上限**：09→10、99→100 都必须成立。
 *
 * @param {unknown} value - 待规范化的卷号（整数、字符串或其它）。
 * @returns {string|null} 形如 `volume-01` 的规范卷号；无法规范化时为 `null`。
 * @remarks 布尔、非整数/字符串、`< 1`、空串一律返回 `null`。
 */
export function normalizeVolumeToken(value) {
  if (typeof value === 'boolean') {
    return null
  }
  let number
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      return null
    }
    number = value
  } else if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === '') {
      return null
    }
    const match = /^(?:volume|vol|v)?[-_ ]?([0-9]+)$/u.exec(text)
    if (match === null) {
      return null
    }
    number = Number.parseInt(match[1], 10)
  } else {
    return null
  }
  if (number < 1) {
    return null
  }
  return `volume-${String(number).padStart(2, '0')}`
}

/**
 * 读项目声明的契约版本；未声明返回 `null`（旧库，按只读盘点处理）。
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {number|null} 契约版本，或 `null`。
 * @remarks 只读。文件缺失、无法解析、顶层不是对象、字段不是整数、或 `< 1` 都返回 `null`。
 */
export function readDeclaredContractVersion(storyBibleRoot) {
  let payload
  try {
    payload = readJsonFile(join(storyBibleRoot, PROGRESS_PATH)).value
  } catch {
    return null
  }
  if (!isMapping(payload)) {
    return null
  }
  const version = payload[CONTRACT_VERSION_FIELD]
  if (typeof version === 'boolean' || typeof version !== 'number' || !Number.isInteger(version)) {
    return null
  }
  return version >= 1 ? version : null
}

/**
 * 判断项目声明的契约版本是否可用；返回结构化结论。
 *
 * 四种结果必须分开，不能都塌成「能跑」：
 *
 * - `supported`    等于本技能实现的版本，全部规则生效；
 * - `previous`     已声明的**较低但被理解**的版本（当前即 v2）：分卷身份契约照常执行，
 *                  只是没有 v3 的证据收紧。`ok` 仍为 true——版本升级不该让现有项目停摆；
 * - `legacy`       未声明（或低于最低可读版本）：只读盘点，严格规则不适用；
 * - `unsupported`  版本高于本技能：**停止**并把升级说清楚，
 *                  绝不允许「忽略不认识的字段继续跑」。
 *
 * @param {number|null} declared - 项目声明的契约版本，未声明传 `null`。
 * @returns {{ok: boolean, status: string, declared: number|null, supported: number, message: string}}
 *   兼容结论；`status` 取 `legacy` / `unsupported` / `supported` / `previous`。
 * @throws {TypeError} `declared` 不是数字而既非 `null` 也非 `undefined` 时，与源实现的
 *   `TypeError: '>' not supported between instances of 'str' and 'int'` 同因；
 *   这里显式抛出（JS 的关系运算符会静默做强转，必须自己拒绝）。
 * @remarks 布尔值：Python 里 `True > 3` 成立（bool 是 int），因此 `true` 落到 `previous`
 *   分支，`message` 里渲染成 `True`（照抄 Python 的 `f"{declared}"`）。
 */
export function checkContractCompatibility(declared) {
  if (declared === null || declared === undefined) {
    return {
      ok: false,
      status: 'legacy',
      declared: null,
      supported: SUPPORTED_CONTRACT_VERSION,
      message: '该项目未声明 Story Bible 契约版本；按旧库只读盘点处理，'
        + '严格的分卷身份与目录所有权规则不适用。迁移完成后再按新契约读取。',
    }
  }
  if (typeof declared !== 'number' && typeof declared !== 'boolean') {
    throw new TypeError(
      `'>' not supported between instances of '${typeof declared}' and 'int'`,
    )
  }
  if (declared > SUPPORTED_CONTRACT_VERSION) {
    return {
      ok: false,
      status: 'unsupported',
      declared,
      supported: SUPPORTED_CONTRACT_VERSION,
      message: `项目声明的 Story Bible 契约版本是 ${formatVersion(declared)}，本技能只支持到 `
        + `${SUPPORTED_CONTRACT_VERSION}。请先升级创作侧技能，`
        + '不要在本技能上继续正式生成——它会忽略自己不认识的字段。',
    }
  }
  if (declared < MIN_SUPPORTED_CONTRACT_VERSION) {
    return {
      ok: false,
      status: 'unsupported',
      declared,
      supported: SUPPORTED_CONTRACT_VERSION,
      message: `契约版本 ${formatVersion(declared)} 低于本技能支持的最低版本 `
        + `${MIN_SUPPORTED_CONTRACT_VERSION}；请迁移项目。`,
    }
  }
  if (declared >= SUPPORTED_CONTRACT_VERSION) {
    return {
      ok: true,
      status: 'supported',
      declared,
      supported: SUPPORTED_CONTRACT_VERSION,
      message: '',
    }
  }
  return {
    ok: true,
    status: 'previous',
    declared,
    supported: SUPPORTED_CONTRACT_VERSION,
    message: `项目声明的契约版本是 ${formatVersion(declared)}（上一版）：分卷身份契约照常生效，`
      + '但不要求 v3 的完成状态证据。需要证据门时按设定侧迁移流程升级版本。',
  }
}

/**
 * 读取项目并给出兼容结论；不兼容时抛 {@link ContractVersionError}。
 *
 * 只读：不修改任何文件。调用方（编译器/生产入口）应在**正式生成之前**调用它，
 * 把「读错卷、读错副卡」从静默变成显式失败。
 *
 * @param {string} storyBibleRoot - story-bible 根目录。
 * @returns {{ok: boolean, status: string, declared: number|null, supported: number, message: string}}
 *   兼容结论（`legacy` / `previous` / `supported`）。
 * @throws {ContractVersionError} `status` 为 `unsupported` 时，携带 `declared`。
 */
export function requireCompatibleContract(storyBibleRoot) {
  const verdict = checkContractCompatibility(readDeclaredContractVersion(storyBibleRoot))
  if (verdict.status === 'unsupported') {
    throw new ContractVersionError(verdict.message, verdict.declared)
  }
  return verdict
}

/**
 * 从 frontmatter 提取规范化的对象身份（只读，不改动输入）。
 * @param {{[key: string]: unknown}} metadata - frontmatter 解析结果。
 * @returns {{id: string|null, entity_id: string|null, type: string|null, scope: string|null,
 *   volume: string|null, card_tier: string|null, adoption: string|null, state_basis: string|null,
 *   derived_from: unknown[], usage_refs: unknown[]}} 规范化身份；无法识别的字段为 `null`。
 * @remarks `derived_from` / `usage_refs` 只在输入是列表时复制，否则为空列表。
 */
export function entryIdentity(metadata) {
  const scope = metadata?.scope
  const normalizedScope = typeof scope === 'string' && SCOPES.includes(scope) ? scope : null
  const adoption = metadata?.adoption
  const adoptionStatus = isMapping(adoption) && ADOPTION_STATUSES.includes(adoption.status)
    ? adoption.status
    : null
  const derivedFrom = metadata?.derived_from
  const usageRefs = metadata?.usage_refs
  return {
    id: typeof metadata?.id === 'string' ? metadata.id : null,
    entity_id: typeof metadata?.entity_id === 'string' ? metadata.entity_id : null,
    type: typeof metadata?.type === 'string' ? metadata.type : null,
    scope: normalizedScope,
    volume: normalizeVolumeToken(metadata?.volume),
    card_tier: typeof metadata?.card_tier === 'string' ? metadata.card_tier : null,
    adoption: adoptionStatus,
    state_basis: typeof metadata?.state_basis === 'string' ? metadata.state_basis : null,
    derived_from: Array.isArray(derivedFrom) ? [...derivedFrom] : [],
    usage_refs: Array.isArray(usageRefs) ? [...usageRefs] : [],
  }
}

/**
 * 本卷作用域**硬资格**检查：对象是否适用于目标卷。
 *
 * 这是「作用域必须是硬资格条件、优先于显式 ID / always_on / 预算豁免」的实现落点。
 * 返回 `{eligible, code, message}`；调用方必须把 `code` 原样报出来，
 * 不能把不合格静默丢掉（「拒选原因」要能被作者看到）。
 *
 * 规则：
 * - 类型未登记（账本、章节卡等）→ 不参与本检查，`eligible=true` 且 `code=null`；
 * - 对象 `scope=global` → 适用于任何卷（但**仍需**本卷清单采用，见分卷清单）；
 * - 对象 `scope=volume` → 必须声明 `volume` 且与目标卷一致；
 * - 未声明 `scope` 的角色类对象 → 按 volume 处理，缺卷号即不合格。
 *
 * @param {{[key: string]: unknown}} identity - {@link entryIdentity} 的产物。
 * @param {unknown} targetVolume - 目标卷号（整数或字符串）。
 * @returns {{eligible: boolean, code: string|null, message: string}} 资格结论。
 * @remarks 纯函数，无副作用。
 */
export function scopeEligible(identity, targetVolume) {
  const identityType = identity.type
  if (!Object.prototype.hasOwnProperty.call(TYPE_DIRECTORIES, identityType)) {
    return { eligible: true, code: null, message: '' }
  }
  const token = normalizeVolumeToken(targetVolume)
  if (token === null) {
    return {
      eligible: false,
      code: 'SCOPE_INVALID',
      message: `目标卷号无法规范化：${pyRepr(targetVolume)}`,
    }
  }
  const scope = identity.scope
  if (scope === SCOPE_GLOBAL) {
    return { eligible: true, code: null, message: '' }
  }
  const declared = identity.volume
  if (declared === null || declared === undefined) {
    return {
      eligible: false,
      code: 'SCOPE_INVALID',
      message: `对象 ${identity.id} 是按卷管理的类型，但没有声明 volume；`
        + '缺少卷声明不能按目标卷放行',
    }
  }
  if (declared !== token) {
    return {
      eligible: false,
      code: 'VOLUME_METADATA_MISMATCH',
      message: `对象 ${identity.id} 属于 ${declared}，不能用于 ${token}`
        + '——正式写作不得回退到根目录旧卡或上一卷卡',
    }
  }
  return { eligible: true, code: null, message: '' }
}

/**
 * 复刻 Python `f"{value}"` 的文本形状：布尔渲染成 `True`/`False`，其余同 `String()`。
 * @param {number|boolean} value - 待渲染的版本值。
 * @returns {string} 文本。
 */
function formatVersion(value) {
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * 复刻 Python `repr()` 的字符串字面量形状（源实现用 `{target_volume!r}`）。
 * @param {unknown} value - 待渲染的值。
 * @returns {string} 形如 `'volume-'` 或 `None` 的文本。
 * @remarks 非字符串按 Python 的字面量拼写渲染（`None` / `True` / 数字原样）。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') {
    const escaped = value.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\t', '\\t')
    if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
    return `'${escaped.replaceAll("'", "\\'")}'`
  }
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}
