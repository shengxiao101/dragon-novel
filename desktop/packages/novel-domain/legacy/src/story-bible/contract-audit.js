/**
 * 契约层审计：目录、角色集合、作者配置、副卡采用与立绘证据（方案第 10.3 节）。
 *
 * 为什么它必须是一个**独立层**而不是散在结构层里：结构层只回答"这张卡本身合不合法"，
 * 而这里回答的是**跨对象、跨卷、跨技能的契约**——"本卷 required 角色齐了吗"、
 * "这张副卡取得本卷采用资格了吗"、"这套立绘证据对应当前视觉输入吗"。
 * 这些问题此前没有任何一层负责，于是"结构全绿"被顺理成章地读成"可以交接"。
 *
 * 三条纪律：
 *
 * 1. **覆盖范围必须写出来**：查了什么、跳过了什么、为什么；"没检查"不能显示成"全部通过"；
 * 2. **只读**：不修改任何 status，也不因为发现问题就自动改写对象；
 * 3. **不能证明的东西要说明**：脚本能检查"审阅证据是否完整"，不能证明"正文语义是否符合档位"
 *    或"图片是否忠实于角色"——那些在覆盖声明里明确列为未检查项。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/contract_audit.py`。
 *
 * 跨模块依赖：源实现在 `_check_handoff` 体内惰性 `from .handoff import verify_handoff`；
 * `handoff.js` 由另一分区移植，本模块沿用同一惰性加载（见 {@link dependencies}），
 * 并在 `_check_handoff` 真正需要它时才解析。
 *
 * @module story-bible/contract-audit
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { relativePosix } from '../lib/paths.js'
import {
  AUTHORING_POLICY_PATH,
  loadProjectPolicy,
  policyStatus,
  resolvedRuntimePolicy,
} from './authoring-policy.js'
import { auditIllustrations } from './comfyui.js'
import { checkVolumeRoster, roleConflicts } from './identity.js'
import {
  PREVIOUS_CONTRACT_VERSION,
  normalizeVolumeToken,
  readContractVersion,
} from './object-paths.js'
import { readSourceText } from './textcache.js'

/**
 * 一条契约层诊断（落盘字段名逐字照抄源实现的 `_finding`）。
 * @typedef {object} ContractFinding
 * @property {string} code - 稳定诊断码，例如 `AUTHORING_POLICY_MISSING`。
 * @property {string} level - `error` / `warning` / `pending`（`pending` 在报告里降为 warning）。
 * @property {string} path - 相对项目根的定位符。
 * @property {string} message - 中文原因（逐字照抄源实现）。
 */

/**
 * 覆盖声明。
 * @typedef {object} ContractCoverage
 * @property {string[]} checked - 实际检查过的项目。
 * @property {string[]} skipped - 跳过的项目与原因（"没检查"必须写出来）。
 * @property {string[]} not_checked - 本层明确不检查的内容。
 * @property {number} [contract_version] - 项目声明的契约版本（仅非规范化卷号的提前返回里缺失）。
 * @property {boolean} [strict] - 是否处于严格契约（`contract_version >= PREVIOUS_CONTRACT_VERSION`）。
 * @property {string} [volume] - 规范化后的卷号。
 */

/** 本层明确**不检查**的内容。写进覆盖声明，避免"全绿"被读成"全都查过"。 */
export const NOT_CHECKED = Object.freeze([
  '正文语义是否符合作者设定的档位——标签只保证配置被保存和传入，语义需要独立审阅',
  '立绘图片的视觉内容（性别、人数、服装、构图）——需人或具备图像能力的审阅步骤',
  '模型自报的计数与置信度——脚本只检查证据是否完整，不把自评当硬事实',
])

/** 酒馆多对象拆分批次目录（相对 story-bible 根）。 */
export const IMPORT_BATCH_DIR = '_meta/导入批次'
/** 交接记录目录（相对 story-bible 根）。 */
export const HANDOFF_DIR = '_meta/交接记录'

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在 `_check_handoff` 体内惰性 import（惰性是有意的：只有本卷真的签发过交接记录才需要
 * 交接层）。JS 没有函数级 `import`，因此用 `node:module` 的同步加载器在首次使用时解析并记忆化。
 * 生产环境保持 `null`；测试可以像 Python 测试 monkeypatch 协作者那样填一个替身。
 *
 * @type {{verifyHandoff: ((root: string, volume: string) => {issues?: Array<object>})|null}}
 */
export const dependencies = {
  verifyHandoff: null,
}

/** 惰性同步加载器，供尚未在同一批次落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 解析一个协作者：优先取测试注入，其次取记忆化的真实实现。
 * @param {string} field - {@link dependencies} 的字段名。
 * @param {string} specifier - 兄弟模块的相对路径。
 * @param {string} name - 模块内的导出名。
 * @returns {Function} 协作者。
 * @throws {Error} 模块或导出缺失时（接线故障，不是用户错误）。
 */
function collaborator(field, specifier, name) {
  if (!dependencies[field]) {
    const loaded = requireFromHere(specifier)
    const value = loaded?.[name]
    if (value === undefined) throw new Error(`依赖缺少导出：${specifier} 的 ${name}`)
    dependencies[field] = value
  }
  return dependencies[field]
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
 * 从可能是映射的值里取键；非映射返回 `undefined`（对应 Python `(x or {}).get(k)`）。
 * @param {unknown} value - 候选映射。
 * @param {string} key - 键名。
 * @returns {unknown} 取值或 `undefined`。
 */
function pluck(value, key) {
  return isMapping(value) ? value[key] : undefined
}

/**
 * f-string 里直接插值时的文本（`None` 渲染成 `None`，不是 `undefined`）。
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
 * 构造一条契约层诊断；字段顺序与源实现的 `_finding` 一致。
 * @param {string} code - 稳定诊断码。
 * @param {string} level - 级别。
 * @param {string} path - 定位符。
 * @param {string} message - 中文原因。
 * @returns {ContractFinding} 诊断。
 */
function finding(code, level, path, message) {
  return { code, level, path, message }
}

/**
 * 把身份层诊断转成契约层诊断形状（`code` / `level` / `path` / `message`）。
 * @param {Iterable<Record<string, unknown>>} items - 身份层诊断列表。
 * @returns {ContractFinding[]} 契约层诊断。
 */
function issuesToFindings(items) {
  return [...items].map((item) => finding(
    pyText(item?.code),
    pyText(item?.level === undefined ? 'error' : item.level),
    pyText(item?.path === undefined ? '' : item.path),
    pyText(item?.message === undefined ? '' : item.message),
  ))
}

/**
 * 真实实现的比较器：按 `casefold` 再按原文（`sorted(key=...casefold())` 的确定化写法）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareCasefold(left, right) {
  const leftFolded = left.toLowerCase()
  const rightFolded = right.toLowerCase()
  if (leftFolded !== rightFolded) return leftFolded < rightFolded ? -1 : 1
  if (left === right) return 0
  return left < right ? -1 : 1
}

/**
 * 目录判定（`Path.is_dir()`）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否是目录。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 文件判定（`Path.is_file()`）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否是文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 作者创作配置：缺配置、未决、非法、频率不可计量与覆盖项缺原因。
 *
 * 只读：不写任何 status。配置不存在时**提前返回**——没有权威配置就无从解析本卷有效配置
 * （源实现同样在 `not status["present"]` 分支里直接返回）。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 规范化卷号。
 * @returns {[ContractFinding[], string|null]} 诊断与跳过原因（本层从不跳过，恒为 `null`）。
 */
function checkPolicy(root, volume) {
  const status = policyStatus(root)
  /** @type {ContractFinding[]} */
  const findings = []
  if (!status.present) {
    findings.push(finding(
      'AUTHORING_POLICY_MISSING', 'error', AUTHORING_POLICY_PATH,
      '缺少权威创作配置：作者档位与频率没有结构化来源，'
      + '正式交接不能在没有它的情况下签发',
    ))
    return [findings, null]
  }
  if (status.status !== 'confirmed') {
    findings.push(finding(
      'AUTHORING_POLICY_UNRESOLVED', 'error', AUTHORING_POLICY_PATH,
      '作者创作配置仍是 unresolved：未决不能被读成『已关闭』或『默认档』',
    ))
  }
  for (const message of status.issues) {
    findings.push(finding('AUTHORING_POLICY_INVALID', 'error', AUTHORING_POLICY_PATH, message))
  }
  const resolved = resolvedRuntimePolicy(root, { volume })
  if (!resolved.ok && !['AUTHORING_POLICY_MISSING', 'AUTHORING_POLICY_UNRESOLVED'].includes(resolved.code)) {
    findings.push(finding(
      pyText(resolved.code || 'AUTHORING_POLICY_INVALID'),
      'error',
      AUTHORING_POLICY_PATH,
      pyText(resolved.message || '本卷有效配置无法解析'),
    ))
  }
  const policy = resolved.ok ? resolved.policy : null
  const cadence = pluck(policy, 'cadence')
  if (resolved.ok && pluck(policy, 'enabled')) {
    if (!isMapping(cadence) || typeof pluck(cadence, 'metric') !== 'string'
      || !isMapping(pluck(cadence, 'window'))) {
      findings.push(finding(
        'CADENCE_NOT_EVALUABLE', 'error', AUTHORING_POLICY_PATH,
        '频率配置缺少计量方式或统计窗口：不能宣称『频率达标』，'
        + '也不能在没有计量口径时签发交接',
      ))
    }
  }
  // 覆盖触及全局边界却缺少确认依据的情况。
  const [payload] = loadProjectPolicy(root)
  if (isMapping(payload)) {
    // `payload.get("overrides") or []`：非数组（含 `{}` 与字符串）时源实现迭代不到
    // Mapping 元素，因此等价于空列表——显式收窄，避免 JS 对非可迭代值抛 TypeError。
    const overrides = Array.isArray(payload.overrides) ? payload.overrides : []
    for (const item of overrides) {
      if (isMapping(item) && String(item.reason || '').trim() === '') {
        findings.push(finding(
          'AUTHORING_POLICY_INVALID', 'warning', AUTHORING_POLICY_PATH,
          `覆盖项 ${pyText(item.override_id)} 缺少 reason：局部例外必须能追溯原因`,
        ))
      }
    }
  }
  return [findings, null]
}

/**
 * 本卷 required 角色集合：分卷清单 + 实体唯一性。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 规范化卷号。
 * @returns {[ContractFinding[], string|null]} 诊断与跳过原因（本层从不跳过，恒为 `null`）。
 */
function checkRoles(root, volume) {
  const report = checkVolumeRoster(root, volume)
  const findings = issuesToFindings(report.issues ?? [])
  for (const conflict of roleConflicts(root)) {
    if (conflict.volume === volume || conflict.volume === null || conflict.volume === undefined) {
      const objects = (conflict.objects ?? []).length > 0 ? conflict.objects : [{}]
      const first = objects[0]
      findings.push(finding(
        'ROLE_SNAPSHOT_AMBIGUOUS', 'error',
        pyText((first?.path ?? null) || `characters/${volume}/`),
        `实体 ${conflict.entity_id} 在 ${conflict.volume || volume} 有多个有效状态对象：`
        + '必须明确保留一个，不能按路径排序取首项',
      ))
    }
  }
  return [findings, null]
}

/**
 * 导入批次：有未处置拆分项时不得把导入标成完成。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 规范化卷号。
 * @returns {[ContractFinding[], string|null]} 诊断与跳过原因。
 */
function checkImports(root, volume) {
  const directory = join(root, ...IMPORT_BATCH_DIR.split('/'))
  if (!isDirectory(directory)) {
    return [[], `${IMPORT_BATCH_DIR}/ 不存在：本项目没有酒馆多对象拆分批次，跳过导入覆盖检查`]
  }
  /** @type {ContractFinding[]} */
  const findings = []
  let entries = []
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    entries = [] // 不可读目录不产出候选，与 `glob` 空结果一致。
  }
  const candidates = []
  for (const entry of entries) {
    const path = join(directory, entry.name, '导入状态.json')
    // `Path.glob("*/导入状态.json")` 只匹配存在的路径，且**不**区分文件与目录。
    if (existsSync(path)) candidates.push(path)
  }
  candidates.sort(compareCasefold)
  for (const path of candidates) {
    let payload
    try {
      payload = JSON.parse(readSourceText(path))
    } catch {
      findings.push(finding(
        'IMPORT_EXTRACTION_INCOMPLETE', 'error', relativePosix(path, root),
        '导入状态无法解析：无法确认该批次的覆盖检查是否完成',
      ))
      continue
    }
    if (!isMapping(payload)) continue
    const statedVolume = normalizeVolumeToken(payload.volume)
    if (statedVolume !== undefined && statedVolume !== volume) continue
    if (payload.status === 'incomplete' || payload.coverage_checked !== true) {
      findings.push(finding(
        'IMPORT_EXTRACTION_INCOMPLETE', 'error', relativePosix(path, root),
        '导入批次未完成：材料覆盖检查没通过或有未处置阻塞项，'
        + '不能当成『已导入』',
      ))
    }
  }
  return [findings, null]
}

/**
 * 交接记录必须与**当前文件**一致：ready 不是永久通行证。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 规范化卷号。
 * @returns {[ContractFinding[], string|null]} 诊断与跳过原因。
 */
function checkHandoff(root, volume) {
  const path = join(root, ...HANDOFF_DIR.split('/'), `${volume}.json`)
  if (!isFile(path)) {
    return [[], `${HANDOFF_DIR}/${volume}.json 不存在：本卷还没有签发交接记录，跳过交接时效检查`]
  }
  // 惰性加载刻意放在"确实有交接记录"之后：`handoff.js` 由另一分区移植，源实现的
  // `from .handoff import verify_handoff` 只有在走到这一步才需要它——对本卷没有交接记录的
  // 项目（旧库盘点）不该因为兄弟模块尚未落盘就整体抛错。
  const verifyHandoff = collaborator('verifyHandoff', './handoff.js', 'verifyHandoff')
  const report = verifyHandoff(root, volume)
  return [issuesToFindings(report.issues ?? []), null]
}

/**
 * 只在**严格契约**下才是错误的诊断码。旧库（未声明版本）还没进入分卷身份契约，
 * "缺少权威配置""还没有分卷清单"是**待迁移项**而不是缺陷——把旧库判死与"旧库只读盘点"
 * 直接冲突（方案第 10.3 节的触发条件写的也是"**已启用新协议**但缺少权威配置"）。
 *
 * 注意门槛是 {@link PREVIOUS_CONTRACT_VERSION}（引入严格规则的版本），
 * **不是** `CONTRACT_VERSION`：把 v2 库判成"未启用新协议"会让版本提升当天
 * 所有现存项目一起退化成不校验。
 */
const STRICT_ONLY_CODES = Object.freeze(new Set([
  'AUTHORING_POLICY_MISSING', 'AUTHORING_POLICY_UNRESOLVED', 'AUTHORING_POLICY_INVALID',
  'CADENCE_NOT_EVALUABLE', 'ROLE_REQUIRED_MISSING', 'VOLUME_MANIFEST_MISSING',
]))

/**
 * 跑契约层检查；返回 `{findings, coverage}`（只读）。
 *
 * 卷号无法规范化时**提前返回**：此时覆盖声明里没有 `contract_version` / `strict` / `volume`
 * 三项（与源实现逐字一致）。`coverage.skipped` 记录每一次"没查"的原因，包括旧库降级。
 * @param {string} root - story-bible 根目录。
 * @param {unknown} [volumeId] - 卷号（任意 {@link normalizeVolumeToken} 接受的写法）。
 * @returns {{findings: ContractFinding[], coverage: ContractCoverage}} 审计结果。
 */
export function auditContract(root, volumeId = 'volume-01') {
  const base = String(root)
  const token = normalizeVolumeToken(volumeId)
  /** @type {ContractFinding[]} */
  const findings = []
  /** @type {string[]} */
  const skipped = []
  const checked = [
    '契约版本', '对象目录所有权', '本卷 required 角色集合',
    '作者创作配置', '导入覆盖', '立绘证据', '交接记录时效',
  ]
  const version = readContractVersion(base)
  const strict = version >= PREVIOUS_CONTRACT_VERSION
  if (token === undefined) {
    findings.push(finding(
      'VOLUME_METADATA_MISMATCH', 'error', pyText(volumeId),
      `卷号无法规范化：${pyRepr(volumeId)}（应形如 volume-01）`,
    ))
    return {
      findings,
      coverage: { checked, skipped, not_checked: [...NOT_CHECKED] },
    }
  }
  if (!strict) {
    skipped.push(
      `项目未声明 contract_version（当前 ${version}）：按**旧库只读盘点**处理，`
      + '新协议的目录/配置/角色集合要求列为待迁移项（warning），不判为错误',
    )
  }

  for (const runner of [checkPolicy, checkRoles, checkImports, checkHandoff]) {
    const [produced, skipReason] = runner(base, token)
    findings.push(...produced)
    if (skipReason) skipped.push(skipReason)
  }

  const illustration = auditIllustrations(base, token)
  for (const item of illustration.findings ?? []) {
    const level = pyText(item?.level === undefined ? 'error' : item.level)
    // pending 表示"还没做"，在审计里按警告报：它不是错误，但也不能当成已完成。
    findings.push(finding(
      pyText(item?.code),
      level === 'pending' ? 'warning' : level,
      pyText((item?.locator ?? null) || `characters/${token}/`),
      pyText((item?.message ?? null) || ''),
    ))
  }

  if (!strict) {
    for (const item of findings) {
      if (STRICT_ONLY_CODES.has(item.code) && item.level === 'error') {
        item.level = 'warning'
        item.message += '（旧库：按待迁移项处理，迁移完成后再按错误判定）'
      }
    }
  }

  return {
    findings,
    coverage: {
      checked,
      skipped,
      not_checked: [...NOT_CHECKED],
      contract_version: version,
      strict,
      volume: token,
    },
  }
}

/**
 * 区分三种结果：规划已完成 / 素材未完成 / 正式可写（方案步骤 10 第 4 条）。
 *
 * 把这三者塌成"通过/不通过"，会让"卷纲写完了但立绘还没出"与"还有阻塞错误"
 * 看起来一样——而这两者该做的事完全不同。
 *
 * 只读；`audit_contract` 用**原始** `volumeId`（不是规范化 token）调用，与源实现一致。
 * @param {string} root - story-bible 根目录。
 * @param {unknown} [volumeId] - 卷号。
 * @returns {{volume: string|undefined, stage: string, planning_complete: boolean,
 *   policy_ready: boolean, blocking_errors: ContractFinding[], material_pending: ContractFinding[],
 *   illustration_pending: ContractFinding[]}} 阶段报告（字段名照抄源实现的 snake_case）。
 */
export function planningStage(root, volumeId = 'volume-01') {
  const base = String(root)
  const token = normalizeVolumeToken(volumeId)
  const resolved = token
    ? resolvedRuntimePolicy(base, { volume: token })
    : { ok: false, code: 'VOLUME_INVALID' }
  const result = auditContract(base, volumeId)
  const errors = result.findings.filter((item) => item.level === 'error')
  const pendingCodes = new Set([
    'ILLUSTRATION_MISSING', 'ILLUSTRATION_UNVERIFIED', 'ILLUSTRATION_STALE',
    'ILLUSTRATION_MATERIAL_MISSING', 'ILLUSTRATION_UNCONFIGURED',
  ])
  const pending = result.findings.filter((item) => pendingCodes.has(item.code))
  const materialCodes = new Set([
    'ROLE_REQUIRED_MISSING', 'ILLUSTRATION_MATERIAL_MISSING',
    'IMPORT_EXTRACTION_INCOMPLETE',
  ])
  const materialPending = result.findings.filter((item) => materialCodes.has(item.code))
  const blockingErrors = errors.filter((item) => !pendingCodes.has(item.code))
  const planningDone = Boolean(readContractVersion(base)) && blockingErrors.length === 0
  let stage
  if (blockingErrors.length > 0) {
    stage = 'blocked'
  } else if (materialPending.length > 0 || pending.length > 0) {
    stage = 'material-incomplete'
  } else {
    stage = 'ready-for-writing'
  }
  return {
    // 卷号无法规范化时源实现给出 `None`（不是缺字段），JSON 里必须落在 `null` 上。
    volume: token ?? null,
    stage,
    planning_complete: planningDone,
    policy_ready: Boolean(resolved.ok),
    blocking_errors: blockingErrors,
    material_pending: materialPending,
    illustration_pending: pending,
  }
}

/** 源实现 `__all__` 的等价清单。 */
export const __ALL__ = Object.freeze(['NOT_CHECKED', 'auditContract', 'planningStage'])
