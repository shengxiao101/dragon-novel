/**
 * 交接记录的签发与时效校验（方案第 10.4 节）。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/handoff.py`。
 *
 * 交接记录是**正式写作的凭据**：maker 据此确认"目标卷、required 角色对象、作者配置、
 * 立绘证据、审计结论"都在。因此它必须：
 *
 * - **有全部必需证据段**：缺任何一段都不签发 `ready`（结构校验见 `artifacts.js` 的
 *   {@link validateHandoff}）；
 * - **记下每个必需对象的摘要**：maker 读取时核对"当前文件是否还等于签发时那份"；
 * - **随时可失效**：任何有关对象改变，依赖它的交接摘要就失配 → `HANDOFF_STALE`，
 *   `ready` 不是永久通行证；
 * - **由执行器写入**：本模块只产出 payload 与 pending 计划，实际落盘走
 *   `commands/apply-story-bible-plan.js`（方案 10.1：写入必须经受限执行器）。
 *
 * 所有权不变：设定侧不写正文 memory，创作侧不写 Story Bible；两侧通过这份只读凭据对接。
 *
 * `verifyHandoff` 的返回字段名（`present` / `ready` / `issues` / `stale` / `status`）与
 * 诊断文案是 `commands/sign-handoff.js` 的对外契约，**逐字保留**。
 *
 * 与源实现的差异（必须知道）：
 *
 * - `build_handoff` 里 `raise ValueError("卷号无法规范化：…")` 没有诊断码前缀，因此这里
 *   抛裸 `Error`（与 `identity.js` 的同类处理一致），不套 `NovelError`。
 * - `handoff_plan` 的 `content` 由 `jsonText` 生成，无法携带 `parseJson` 记录的数字 token：
 *   若作者把配置里的 `revision` 写成 `1.0`，Python 会原样输出 `1.0`，这里会写成 `1`
 *   （只影响交接文件字节与 `content_digest`，不影响任何判定）。
 *
 * @module story-bible/handoff
 */

import { statSync } from 'node:fs'
import { basename, join } from 'node:path'

import { issue, issueAsDict } from '../lib/diagnostics.js'
import { digestJson, sha256FileSync as sha256, sha256Text } from '../lib/hashing.js'
import { parseJson } from '../lib/json.js'
import { resolveAndValidateProjectPath } from '../lib/paths.js'
import { HANDOFF_REQUIRED_SECTIONS, validateHandoff } from './artifacts.js'
import { AUTHORING_POLICY_PATH, policyStatus, resolvedRuntimePolicy } from './authoring-policy.js'
import { createPlan } from './change-plans.js'
import { auditIllustrations, loadRecordState, recordEntries, RECORD_RELATIVE } from './comfyui.js'
import { auditContract } from './contract-audit.js'
import { VOLUME_MANIFEST_DIR, checkVolumeRoster, loadVolumeManifest } from './identity.js'
import { jsonText } from './io.js'
import { CONTRACT_VERSION, normalizeVolumeToken } from './object-paths.js'
import { readSourceText } from './textcache.js'
import { loadVolumeEndState, resolveStateBasis } from './volume-state.js'

/** 交接记录目录（story-bible 相对路径）。与 `artifacts.js` 的同名常量同值。 */
export const HANDOFF_DIR = '_meta/交接记录'

/** 立绘记录里的图片相对目录前缀（按本卷对象计覆盖）。 */
const ILLUSTRATION_PREFIX = 'character-illustrations'

/**
 * 是否是普通文件（`Path.is_file()`）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否为普通文件。
 */
function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * 取选项；同时接受 camelCase 与源实现的 snake_case 拼写（与包内其它模块一致）。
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
 * 是否是 JSON 对象（Python `Mapping` 的等价判定）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为对象。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python `str()` 的等价文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python `repr()` 的等价文本（诊断里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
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
 * 对应的 Python 异常类名（诊断只回显类名）。
 * @param {unknown} error - 抛出值。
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
 * 按 UTF-16 码元比较（项目里 `sorted(...)` 的既有口径）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * `sorted(set(values))`。
 * @param {Iterable<string>} values - 取值。
 * @returns {string[]} 去重并升序排列的数组。
 */
function sortedUnique(values) {
  return [...new Set(values)].sort(compareStrings)
}

/**
 * 交接记录路径；卷号无法规范化时返回 `undefined`。
 * @param {string} root - story-bible 根目录。
 * @param {unknown} volume - 卷号。
 * @returns {string|undefined} 交接记录绝对路径，或 `undefined`。
 */
export function handoffPath(root, volume) {
  const token = normalizeVolumeToken(volume)
  if (token === undefined) return undefined
  return join(String(root), HANDOFF_DIR, `${token}.json`)
}

/**
 * 记一条"路径 + 摘要"的输入证据（文件不存在时摘要为 `null`，**不伪造**）。
 * @param {string} root - story-bible 根目录。
 * @param {string} relative - story-bible 相对路径。
 * @returns {{path: string, sha256: string|null}} 证据条目。
 */
function fileEntry(root, relative) {
  const verdict = resolveAndValidateProjectPath(root, relative, 'read')
  if (!verdict.ok) return { path: relative, sha256: null }
  const path = verdict.absolute
  if (!isFile(path)) return { path: relative, sha256: null }
  return { path: relative, sha256: sha256(path) }
}

/**
 * 采集证据并组装交接记录（**只读、确定性**；`createdAt` 由调用方显式传入）。
 *
 * 确定性要求：本函数不读时钟。`created_at` 缺省为 `null`，由调用方（或作者）显式给值，
 * 否则同一库两次签发会得到不同摘要——那会让"交接是否失效"变成噪声。
 * @param {string} root - story-bible 根目录。
 * @param {unknown} volume - 卷号（`volume-01` 等写法）。
 * @param {{branch?: string|null, commitId?: string|null, statePackage?: string|null,
 *   allowPlanned?: boolean, createdAt?: string|null}} [options] - 分支、提交、上一卷状态包、
 *   是否允许预规划依据、签发时间。
 * @returns {Record<string, any>} 交接记录 payload（`status` 初始为 `blocked`）。
 * @throws {Error} 卷号无法规范化时（源实现是无诊断码前缀的 `ValueError`，故不套 `NovelError`）。
 */
export function buildHandoff(root, volume, options = {}) {
  const branch = option(options, 'branch', 'branch', null)
  const commitId = option(options, 'commitId', 'commit_id', null)
  const statePackage = option(options, 'statePackage', 'state_package', null)
  const allowPlanned = option(options, 'allowPlanned', 'allow_planned', false) === true
  const createdAt = option(options, 'createdAt', 'created_at', null)
  const base = String(root)
  const token = normalizeVolumeToken(volume)
  if (token === undefined) {
    throw new Error(`卷号无法规范化：${pyRepr(volume)}（应形如 volume-01）`)
  }

  const roster = checkVolumeRoster(base, token)
  const [manifest] = loadVolumeManifest(base, token)
  const policy = policyStatus(base)
  const resolved = resolvedRuntimePolicy(base, { volume: token })

  const payload = {
    schema_version: 1,
    contract_version: CONTRACT_VERSION,
    volume: token,
    status: 'blocked',
    branch,
    commit_id: commitId,
    created_at: createdAt,
    state_basis: (manifest || {}).state_basis || 'initial',
    inputs: {
      manifest: fileEntry(base, `${VOLUME_MANIFEST_DIR}/${token}.json`),
      policy: fileEntry(base, AUTHORING_POLICY_PATH),
    },
    required_roles: [],
    authoring_policy: {
      status: policy.status,
      revision: policy.revision,
      digest: policy.digest,
      enabled: policy.enabled,
      applied_override_ids: [...((resolved.policy || {}).applied_override_ids || [])],
    },
    artifacts: {},
    illustration: { required: [], verified: [], waived: [] },
    audit: { covered: [], errors: [], warnings: [], excluded: [] },
  }

  // 上一卷结束依据：只有**已提交**的状态包能支持 committed-ending。
  if (token !== 'volume-01' && statePackage !== null && statePackage !== undefined) {
    const [packageValue, loadIssues] = loadVolumeEndState(String(statePackage))
    const previous = normalizeVolumeToken(Number(token.split('-')[1]) - 1)
    const basis = resolveStateBasis(packageValue, {
      volume: token,
      allowPlanned,
      previousVolume: previous,
    })
    payload.state_basis = basis.state_basis || payload.state_basis
    payload.state_source = {
      package: pyText(statePackage).split('\\').join('/'),
      committed_through: basis.committed_through ?? null,
      warnings: [...(basis.warnings || [])],
      issues: loadIssues.map((item) => item.message),
    }
  }

  // 交接的 required 集合来自**清单的 required 条目**，并以文件系统实际解析出的对象补全
  // 路径与摘要；目录里扫描到的候选副卡不再是交接要求（方案 2.9-3、T27）。
  /** @type {Array<Record<string, any>>} */
  const requiredEntries = []
  /** @type {Map<string, Record<string, any>>} */
  const byEntity = new Map()
  for (const card of roster.roles ?? []) {
    if (card.entity_id) byEntity.set(String(card.entity_id), card)
  }
  for (const role of roster.required ?? []) {
    const entityId = String(role.entity_id || '')
    const card = byEntity.get(entityId) || {}
    requiredEntries.push({
      entity_id: entityId || role.object_id,
      object_id: card.id || role.object_id,
      path: card.path || role.path,
      card_tier: card.card_tier || role.card_tier || 'primary',
      adoption: card.adoption || role.adoption || 'adopted',
    })
  }
  if (requiredEntries.length === 0) {
    // 没有清单（旧库）：退回"本卷有效对象"这一既有语义，但如实标注来源。
    for (const card of roster.roles ?? []) {
      requiredEntries.push({
        entity_id: card.entity_id ?? null,
        object_id: card.id ?? null,
        path: card.path ?? null,
        card_tier: card.card_tier || 'primary',
        adoption: card.adoption || 'adopted',
        roster_basis: 'scanned', // 不是清单 required，交接范围按本卷有效对象
      })
    }
  }

  for (const role of requiredEntries) {
    const path = String(role.path || '')
    const objectId = role.object_id ?? null
    const entityId = role.entity_id ?? null
    const entry = {
      entity_id: entityId || objectId,
      object_id: objectId,
      path,
      object_digest: fileEntry(base, path).sha256,
      card_tier: role.card_tier || 'primary',
      adoption: role.adoption || 'adopted',
    }
    if (!entityId) {
      // 旧库的对象还没有稳定实体 ID：如实标出这条回退，而不是让交接记录结构非法。
      // 迁移（步骤 14）会补上 entity_id 与登记表映射。
      entry.legacy_identity = true
    }
    if (role.roster_basis) entry.roster_basis = role.roster_basis
    payload.required_roles.push(entry)
  }

  /** @type {Record<string, string>} */
  const artifacts = {}
  for (const relative of [`volumes/${token}/卷纲.md`, RECORD_RELATIVE, '_meta/ComfyUI.md']) {
    const entry = fileEntry(base, relative)
    if (entry.sha256) artifacts[relative] = entry.sha256
  }
  payload.artifacts = artifacts

  const illustration = auditIllustrations(base, token)
  const status = illustration.status
  // verified / waived 只能来自**记录里的证据**：脚本不替作者判定"图对了"，
  // 也不把"已生成"读成"已核验"（方案 8.1：生成 ≠ 核验）。
  const record = loadRecordState(base).record
  const prefix = `characters/${token}/${ILLUSTRATION_PREFIX}/`
  /** @type {string[]} */
  const verified = []
  /** @type {string[]} */
  const waived = []
  // 用 `recordEntries`，不直接读 `record.entries`：`entries` 是升级前的旧形状，
  // `records` 才是 schema 与 Host 认定的权威形状。这个读者是**只读**的，所以
  // 映射出来的副本完全够用（`comfyui.js` 的 `recordEntries` 会连 `verified_ref` /
  // `waiver_ref` 一起映射，正是下面要用的两个字段）。
  const entries = recordEntries(record) ?? []
  for (const entry of entries) {
    if (!isMapping(entry)) continue
    const path = String(entry.path || '')
    if (!path.startsWith(prefix) || !resolveAndValidateProjectPath(base, path, 'read').ok) continue
    const characterId = String(entry.character_id || '')
    const state = String(entry.state || 'generated')
    if (state === 'verified' && entry.verified_ref) verified.push(characterId)
    else if (state === 'waived' && entry.waiver_ref) waived.push(characterId)
    if (state === 'verified' && entry.verified_ref) {
      const evidence = fileEntry(base, path)
      if (evidence.sha256) artifacts[path] = evidence.sha256
    }
  }
  const requiredIds = sortedUnique(
    requiredEntries.filter((item) => item.object_id).map((item) => String(item.object_id)),
  )
  // 立绘覆盖集合按**本卷对象 ID** 计，且只计清单 required 的对象：
  // 图片绑定的是本卷那个对象，而未被采用的候选副卡不进入交接要求（方案 8.3、2.9-3）。
  payload.illustration = {
    required: requiredIds,
    verified: sortedUnique(verified),
    waived: sortedUnique(waived),
    pending: [...(status.missing_characters || [])],
    materials_missing: [...(status.materials_missing || [])],
    config_digest: status.config_digest ?? null,
  }

  const sections = auditContract(base, token)
  payload.audit = {
    covered: [...sections.coverage.checked],
    skipped: [...sections.coverage.skipped],
    not_checked: [...sections.coverage.not_checked],
    errors: sections.findings.filter((item) => item.level === 'error').map((item) => item.code),
    warnings: sections.findings.filter((item) => item.level === 'warning').map((item) => item.code),
    excluded: [],
  }
  return payload
}

/**
 * 签发：证据齐备且审计无阻塞错误时才给 `status: ready`。
 *
 * **不写文件**——落盘由受限执行器负责（见 {@link handoffPlan}）。
 * @param {string} root - story-bible 根目录。
 * @param {unknown} volume - 卷号。
 * @param {Record<string, any>} [options] - 透传给 {@link buildHandoff} 的选项。
 * @returns {{ok: boolean, payload: Record<string, any>, issues: Array<Record<string, any>>,
 *   ready: boolean}} 签发结果；`ok === true` 时 payload 里带 `handoff_digest`。
 */
export function signHandoff(root, volume, options = {}) {
  const payload = buildHandoff(root, volume, options)
  const problems = validateHandoff(payload, { volume })
  const audit = payload.audit || {}
  for (const code of audit.errors || []) {
    problems.push({
      code,
      path: payload.volume,
      message: '契约层审计仍有阻塞错误，不能签发 ready 交接记录',
      level: 'error',
    })
  }
  payload.status = problems.length === 0 ? 'ready' : 'blocked'
  payload.issues = problems.map((item) => ({ ...item }))
  if (problems.length === 0) payload.handoff_digest = handoffDigest(payload)
  return {
    ok: problems.length === 0,
    payload,
    issues: [...problems],
    ready: problems.length === 0,
  }
}

/**
 * 交接凭据自身的摘要：排除 `handoff_digest` 与 `issues`（诊断不是证据）。
 * @param {Record<string, any>} payload - 交接记录 payload。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function handoffDigest(payload) {
  const body = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'handoff_digest' || key === 'issues') continue
    body[key] = value
  }
  return digestJson(body)
}

/**
 * 核对**当前文件**与交接记录签发时的证据；失配即 `HANDOFF_STALE`。
 *
 * 这是 T55 的落点：交接之后修改任何一个必需证据（角色卡、配置、卷纲）都会让
 * 旧的 `ready` 失效——maker 正式生成前必须重新验证，而不能把 `ready` 当永久通行证。
 *
 * 返回字段名与文案是 `commands/sign-handoff.js` 的对外契约，**逐字保留**：
 * `{volume, present, ready, issues, stale, status}`。
 * @param {string} root - story-bible 根目录。
 * @param {unknown} volume - 卷号。
 * @returns {{volume: string|null, present: boolean, ready: boolean,
 *   issues: Array<Record<string, any>>, stale: string[], status?: unknown}} 核验报告。
 */
export function verifyHandoff(root, volume) {
  const base = String(root)
  const token = normalizeVolumeToken(volume)
  /** @type {Array<Record<string, any>>} */
  const issues = []
  /** @type {Record<string, any>} */
  const report = {
    volume: token ?? null, present: false, ready: false, issues: [], stale: [],
  }
  const path = token === undefined ? undefined : handoffPath(base, token)
  if (path === undefined) {
    issues.push(issue('VOLUME_INVALID', String(volume), `卷号无法规范化：${pyRepr(volume)}`))
    report.issues = issues.map(issueAsDict)
    return report
  }
  const credentialPath = resolveAndValidateProjectPath(base, `${HANDOFF_DIR}/${token}.json`, 'read')
  if (!credentialPath.ok) {
    issues.push(issue('HANDOFF_PATH_UNSAFE', `${HANDOFF_DIR}/${token}.json`, credentialPath.reason))
    report.issues = issues.map(issueAsDict)
    return report
  }
  if (!isFile(path)) {
    issues.push(issue('HANDOFF_MISSING', `${HANDOFF_DIR}/${basename(path)}`,
      '本卷没有签发过交接记录：正式写作交接前必须签发'))
    report.issues = issues.map(issueAsDict)
    return report
  }
  report.present = true
  let payload
  try {
    payload = parseJson(readSourceText(path)).value
  } catch (error) {
    issues.push(issue('HANDOFF_INVALID', `${HANDOFF_DIR}/${basename(path)}`,
      `交接记录无法解析：${pythonExceptionName(error)}`))
    report.issues = issues.map(issueAsDict)
    return report
  }
  if (!isMapping(payload)) {
    issues.push(issue('HANDOFF_INVALID', `${HANDOFF_DIR}/${basename(path)}`,
      '交接记录顶层必须是对象'))
    report.issues = issues.map(issueAsDict)
    return report
  }

  for (const problem of validateHandoff(payload, { volume: token })) {
    if ((problem.level ?? 'error') === 'error') {
      issues.push(issue(problem.code, problem.path, problem.message))
    }
  }
  if (!Array.isArray(payload.required_roles)) {
    report.status = payload.status ?? null
    report.issues = issues.map(issueAsDict)
    return report
  }

  const recorded = payload.handoff_digest
  if (typeof recorded === 'string' && recorded) {
    const body = {}
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'handoff_digest') continue
      body[key] = value
    }
    if (handoffDigest(body) !== recorded) {
      issues.push(issue('HANDOFF_INVALID', `${HANDOFF_DIR}/${basename(path)}`,
        '交接记录自身被改动过：摘要与内容不一致'))
    }
  }

  // 逐项核对当前文件摘要。
  /** @type {string[]} */
  const stale = []
  const currentEvidenceDigest = (relative) => {
    const verdict = resolveAndValidateProjectPath(base, relative, 'read')
    if (!verdict.ok) {
      issues.push(issue('HANDOFF_PATH_UNSAFE', String(relative), '交接证据路径必须位于 Story Bible 内，不能含上跳、绝对路径或链接。'))
      return undefined
    }
    return isFile(verdict.absolute) ? sha256(verdict.absolute) : null
  }
  for (const entry of Object.values(payload.inputs ?? {})) {
    if (!isMapping(entry) || typeof entry.path !== 'string') continue
    const currentDigest = currentEvidenceDigest(entry.path)
    if (currentDigest !== undefined && currentDigest !== entry.sha256) stale.push(entry.path)
  }
  for (const role of payload.required_roles ?? []) {
    if (!isMapping(role)) continue
    const relative = String(role.path || '')
    const recordedDigest = role.object_digest
    if (!relative || typeof recordedDigest !== 'string') continue
    const currentDigest = currentEvidenceDigest(relative)
    if (currentDigest !== undefined && currentDigest !== recordedDigest) stale.push(relative)
  }
  for (const [relative, recordedDigest] of Object.entries(payload.artifacts || {})) {
    const currentDigest = currentEvidenceDigest(relative)
    if (currentDigest !== undefined && currentDigest !== recordedDigest) stale.push(String(relative))
  }
  const policy = payload.authoring_policy || {}
  try {
    const currentConfig = auditIllustrations(base, token).config_digest ?? null
    if ((payload.illustration?.config_digest ?? null) !== currentConfig) stale.push('_meta/ComfyUI.md')
  } catch { stale.push('_meta/ComfyUI.md') }
  const policyNow = policyStatus(base)
  if (isMapping(policy) && policy.digest && policy.digest !== policyNow.digest) {
    stale.push(AUTHORING_POLICY_PATH)
  }
  if (stale.length > 0) {
    for (const relative of sortedUnique(stale)) {
      issues.push(issue(
        'HANDOFF_STALE', relative,
        '该对象在交接记录签发之后发生了变化：交接摘要已失效，'
        + '必须重新审阅并重新签发，不能沿用旧的 ready',
      ))
    }
  }
  report.stale = sortedUnique(stale)
  report.status = payload.status ?? null
  report.ready = Boolean(report.present) && issues.length === 0 && payload.status === 'ready'
  report.issues = issues.map(issueAsDict)
  return report
}

/**
 * 把签发出的交接记录转成 pending 变更计划（**写入仍由执行器负责**）。
 *
 * `issues` 不进凭据本体：诊断不是证据，写进去会让"凭据是否被改动"取决于诊断列表。
 * @param {Record<string, any>} payload - 交接记录 payload。
 * @param {{storyBibleDir?: string, projectRoot?: string|null}} [options] - story-bible 目录名与项目根。
 * @returns {Record<string, any>} 变更计划（`mode: "handoff"`）。
 * @throws {import('./change-plans.js').PlanError} 计划门禁不通过时。
 */
export function handoffPlan(payload, options = {}) {
  const storyBibleDir = String(option(options, 'storyBibleDir', 'story_bible_dir', 'story-bible'))
  const projectRoot = option(options, 'projectRoot', 'project_root', null)
  const relative = `${storyBibleDir}/${HANDOFF_DIR}/${payload.volume}.json`
  const body = {}
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'issues') continue
    body[key] = value
  }
  const content = jsonText(body)
  const digest = sha256Text(content)
  return createPlan({
    mode: 'handoff',
    scope: {
      kind: 'volume-handoff',
      volume: payload.volume,
      story_bible_dir: storyBibleDir,
    },
    readSet: [],
    writeSet: [relative],
    changeSet: [{
      operation: 'write-file',
      path: relative,
      content,
      content_digest: digest,
      volume: payload.volume,
    }],
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit.py . --json',
    ],
    projectRoot,
  })
}

/** 本模块的公开名字（对应源 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'HANDOFF_DIR',
  'HANDOFF_REQUIRED_SECTIONS',
  'buildHandoff',
  'handoffDigest',
  'handoffPath',
  'handoffPlan',
  'signHandoff',
  'verifyHandoff',
])
