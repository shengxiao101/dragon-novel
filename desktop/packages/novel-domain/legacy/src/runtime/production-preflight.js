/**
 * 正式生成前的**跨技能预检**：把"能不能按这一版设定正式写"变成一道门。
 *
 * 方案 9.2 / 10.4 要求 maker 读取交接凭据时**再核对当前文件**——ready 不是永久通行证。
 * 没有这道门会发生什么：设定侧改了一张角色卡或一项作者配置，交接记录仍然写着 ready，
 * 创作侧照旧生成，正文于是与作者当前设定不符，而两边都不报错。
 *
 * 预检只做**只读**判定，四件事：
 *
 * 1. 契约版本可比（不认识的高版本要报错，不忽略不认识的字段）；
 * 2. 作者配置能解析出本章有效值（缺失/未决/摘要不符都显式失败）；
 * 3. 交接记录存在、未被改动、且引用的对象摘要与**当前文件**一致；
 * 4. 请求里的角色引用都在目标卷作用域内（不靠"读不到就算了"）。
 *
 * 它**不判断**正文质量、不评价题材，也不替作者决定档位。
 *
 * 移植说明：
 * - Python `Path.rglob(...)` 用 `node:fs` 的递归遍历 + 通配匹配复刻，
 *   结果按 POSIX 相对路径的**码点序**排序（源实现按 `Path` 排序，Windows 下大小写不敏感；
 *   本移植统一按码点序，保证跨平台一致）。
 * - `payload.get("artifacts") or {}` 后接 `.items()` 在源实现里遇到"非映射"会
 *   `AttributeError`；本移植按既有的 `listOf` 约定把非映射当成空映射处理。
 *
 * @module runtime/production-preflight
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { compareCodePoints, readJsonFile, sha256FileSync } from '../lib/dsh.js'
import { normalizeVolumeToken, resolveForChapter } from './authoring-policy.js'
import { checkContractCompatibility, readDeclaredContractVersion } from './story-bible-contract.js'

/**
 * 交接记录的相对目录（`story-bible/` 之下）。
 * @type {string}
 */
export const HANDOFF_DIR = '_meta/交接记录'

/**
 * 源实现的 `__all__`（逐项照抄）。
 * @type {string[]}
 */
export const __all__ = ['HANDOFF_DIR', 'check_handoff', 'check_scopes', 'preflight']

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义：`[]` / `{}` / `""` / `0` / `None` 为假，其余为真。
 *
 * 必须显式实现——JS 里 `[]` 与 `{}` 是**真值**，直接把 `if verdict.get("suggested")`
 * 翻成 `if (verdict.suggested)` 会把"没有候选"写成 `suggested: []` 混进诊断。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 按 Python 的 `bool(value)` 判定的结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 // NaN：Python 的 bool(nan) 为 True
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `repr(value)` 的等价渲染（诊断里的 `{value!r}`）。
 * @param {unknown} value - 任意值。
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
 * 读取一份 UTF-8（可带 BOM）JSON；任何读取/解码/解析失败都返回 `null`。
 * @param {string} path - 文件路径。
 * @returns {unknown} 解析结果，或 `null`。
 */
function readJsonOrNull(path) {
  try {
    return readJsonFile(path).value
  } catch {
    return null
  }
}

/**
 * 文件**字节**的 sha256（与设定侧交接记录里的 `object_digest` 同一口径）。
 *
 * 注意不能用文本摘要：那是给文本用的（先编码再摘要），这里要与设定侧对文件字节
 * 算出的摘要对齐，否则每个对象都会被判成"已变化"。
 *
 * @param {string} path - 文件路径。
 * @returns {string|null} 64 位小写十六进制摘要；文件不存在或读取失败时为 `null`。
 * @remarks 只读。源实现按 1 MiB 分块读取，摘要与一次性读取完全一致。
 */
function fileDigest(path) {
  try {
    if (!statSync(path).isFile()) return null
    return sha256FileSync(path)
  } catch {
    return null
  }
}

/**
 * 把路径渲染成 POSIX 形式（`Path.relative_to(...).as_posix()`）。
 * @param {string} root - 项目根。
 * @param {string} path - 绝对路径。
 * @returns {string} 以 `/` 分隔的相对路径。
 */
function relativePosixTo(root, path) {
  return relative(root, path).split(sep).join('/')
}

/**
 * 递归列出目录下的**文件**（源实现 `Path.rglob` 的文件部分）。
 * @param {string} directory - 起始目录。
 * @returns {string[]} 绝对路径列表；目录不存在时为 `[]`。
 * @remarks 只读；不跟随目录符号链接（与 `pathlib` 的 `**` 一致）。
 */
function walkFiles(directory) {
  const found = []
  const stack = [directory]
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
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile()) found.push(full)
    }
  }
  return found
}

/**
 * `glob` 模式的等价匹配：只支持字面量与 `*`（`*` 不跨路径分隔符）。
 * @param {string} name - 文件基名。
 * @param {string} pattern - 形如 `CHAR-A-V*.md` 的模式。
 * @returns {boolean} 匹配时为 true。
 */
function nameMatches(name, pattern) {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replaceAll('\\*', '[^/]*')
  return new RegExp(`^${escaped}$`, 'u').test(name)
}

/**
 * 递归查找基名匹配模式的文件（相对给定目录）。
 * @param {string} directory - 起始目录。
 * @param {string} pattern - 文件基名模式。
 * @returns {string[]} 绝对路径列表，按 POSIX 相对路径的码点序排序。
 */
function rglob(directory, pattern) {
  return walkFiles(directory)
    .filter((path) => {
      const parts = path.split(sep)
      return nameMatches(parts[parts.length - 1], pattern)
    })
    .sort((left, right) => compareCodePoints(left, right))
}

/**
 * 核对交接记录与**当前文件**是否一致（只读）。
 *
 * @param {string} projectRoot - 项目根。
 * @param {unknown} volume - 卷号（任意写法，经 `normalizeVolumeToken` 规范化）。
 * @returns {{code: string|null, message: string, stale: string[], status: unknown, present: boolean}}
 *   `code` ∈ `VOLUME_INVALID` / `HANDOFF_MISSING` / `HANDOFF_INVALID` / `HANDOFF_STALE` / `null`。
 * @remarks 只读，不写盘、不读时钟。`stale` 是"记录里的摘要 ≠ 当前文件摘要"的相对路径
 *   （去重且按码点序）；`status` 是交接记录里声明的状态原值。
 */
export function checkHandoff(projectRoot, volume) {
  const root = String(projectRoot)
  const token = normalizeVolumeToken(volume)
  const result = { code: null, message: '', stale: [], status: null, present: false }
  if (token === null) {
    return {
      ...result,
      code: 'VOLUME_INVALID',
      message: `卷号无法规范化：${pyRepr(volume)}（应形如 volume-01）`,
    }
  }
  const path = join(root, 'story-bible', HANDOFF_DIR, `${token}.json`)
  let exists = false
  try {
    exists = statSync(path).isFile()
  } catch {
    exists = false
  }
  if (!exists) {
    return {
      ...result,
      code: 'HANDOFF_MISSING',
      message: `本卷没有签发交接记录（${HANDOFF_DIR}/${token}.json）：`
        + '正式生成前必须先由设定侧签发，读不到就不能假装设定齐备',
    }
  }
  const payload = readJsonOrNull(path)
  if (!isMapping(payload)) {
    return {
      ...result,
      code: 'HANDOFF_INVALID',
      message: '交接记录无法解析：不能按半份凭据继续正式生成',
    }
  }
  result.present = true
  result.status = payload.status === undefined ? null : payload.status
  const stale = []
  const requiredRoles = payload.required_roles
  for (const role of Array.isArray(requiredRoles) ? requiredRoles : []) {
    if (!isMapping(role)) continue
    const rawPath = role.path
    const relativePath = rawPath === null || rawPath === undefined || rawPath === ''
      ? ''
      : String(rawPath)
    const recorded = role.object_digest
    if (relativePath === '' || typeof recorded !== 'string') continue
    if (fileDigest(join(root, 'story-bible', relativePath)) !== recorded) {
      stale.push(relativePath)
    }
  }
  const artifacts = isMapping(payload.artifacts) ? payload.artifacts : {}
  for (const key of Object.keys(artifacts)) {
    const recorded = artifacts[key]
    if (fileDigest(join(root, 'story-bible', String(key))) !== recorded) {
      stale.push(String(key))
    }
  }
  result.stale = [...new Set(stale)].sort(compareCodePoints)
  if (result.status !== 'ready') {
    result.code = 'HANDOFF_STALE'
    result.message = `交接记录状态是 ${pyRepr(result.status)}：不是 ready，不能用于正式生成`
    return result
  }
  if (stale.length > 0) {
    result.code = 'HANDOFF_STALE'
    result.message = '交接记录之后有对象发生变化，交接摘要已失效：'
      + result.stale.join('、')
      + '；请重新审阅并重新签发，不能沿用旧的 ready'
  }
  return result
}

/**
 * 请求里的显式引用是否都在目标卷作用域内（只读）。
 *
 * 作用域过滤本身在编译期也会做，但那是"静默不注入"；这里把它变成**显式失败**：
 * 作者/调度器以为这一章用的是某一卷的对象，而它其实不属于本卷——这类错读
 * 必须在生成之前停下来说明，而不是生成出一章"设定缺了一块"的正文。
 *
 * @param {string} projectRoot - 项目根。
 * @param {unknown} request - 请求（`volume_id` / `cast` / `pov`）。
 * @returns {{code: string|null, message: string, rejected: Record<string, unknown>[], checked: number,
 *   statuses?: Record<string, string>}} 预检结果。
 * @remarks 只读。`code` ∈ `AUTHORING_POLICY_UNRESOLVED` / `VOLUME_METADATA_MISMATCH` /
 *   `VOLUME_OBJECT_MISSING` / `VOLUME_OBJECT_AMBIGUOUS` / `null`；`checked` 是实际核对
 *   过的引用条数；`statuses` 只在有对象解析出状态时出现。
 */
export function checkScopes(projectRoot, request) {
  const root = String(projectRoot)
  const payload = isMapping(request) ? request : {}
  const token = normalizeVolumeToken(payload.volume_id)
  const result = { code: null, message: '', rejected: [], checked: 0 }
  if (token === null) {
    return {
      ...result,
      code: 'AUTHORING_POLICY_UNRESOLVED',
      message: '请求未给出 volume_id：无法判断本章属于哪一卷，'
        + '也就无法解析卷级覆盖与作用域资格',
    }
  }
  const references = []
  for (const key of ['cast', 'pov']) {
    const value = payload[key]
    for (const item of Array.isArray(value) ? value : []) {
      if (isMapping(item) && pyTruthy(item.id)) references.push(String(item.id))
    }
  }
  for (const objectId of references) {
    const verdict = _scopeOf(root, objectId, token)
    result.checked += 1
    if (verdict.code) {
      const entry = { id: objectId, code: verdict.code, message: verdict.message }
      for (const key of ['suggested', 'paths', 'path']) {
        if (pyTruthy(verdict[key])) entry[key] = verdict[key]
      }
      result.rejected.push(entry)
    }
    if (verdict.status) {
      if (!isMapping(result.statuses)) result.statuses = {}
      result.statuses[objectId] = verdict.status
    }
  }
  if (result.rejected.length > 0) {
    const codes = new Set(result.rejected.map((item) => item.code))
    if (codes.has('VOLUME_METADATA_MISMATCH') || codes.has('CHARACTER_GLOBAL_FORBIDDEN')) {
      // 对象存在但**不属于本卷**（含错卷、角色声明 global）：这是最需要说清的一类。
      result.code = 'VOLUME_METADATA_MISMATCH'
      result.message = '请求引用了不属于本卷的对象：' + result.rejected
        .filter((item) => item.code === 'VOLUME_METADATA_MISMATCH'
          || item.code === 'CHARACTER_GLOBAL_FORBIDDEN')
        .map((item) => `${item.id}（${item.message}）`)
        .join('；')
    } else if (codes.has('OBJECT_NOT_FOUND')) {
      result.code = 'VOLUME_OBJECT_MISSING'
      result.message = '请求引用的对象在本卷不存在：' + result.rejected
        .filter((item) => item.code === 'OBJECT_NOT_FOUND')
        .map((item) => `${item.id}（${item.message}）`)
        .join('；')
    } else {
      result.code = 'VOLUME_OBJECT_AMBIGUOUS'
      result.message = '请求引用的对象身份歧义：' + result.rejected
        .filter((item) => item.code === 'OBJECT_AMBIGUOUS')
        .map((item) => `${item.id}`)
        .join('；')
    }
  }
  return result
}

/**
 * 在 story-bible 里解析这个对象并判断卷资格。
 *
 * 返回**显式结果**：`resolved` / `missing` / `ambiguous` / `out-of-volume` /
 * `legacy`，而不是"找不到就返回 None 放行"。旧实现里"找不到对象"与"对象合法"
 * 得到同一个结论，于是**新卷缺卡**根本不会被发现。
 *
 * `objectId` 是本卷对象 ID 时直接核对；给的是**稳定实体 ID 或别卷对象 ID** 时，
 * 解析到本卷对应对象并**明确报错提示**，而不是静默回退使用旧卡。
 *
 * @param {string} projectRoot - 项目根。
 * @param {string} objectId - 请求里的对象 ID。
 * @param {string} token - 已规范化的卷号。
 * @returns {Record<string, unknown>} 判定结果：`{code, object_id?, status?, path?, paths?,
 *   suggested?, message?}`。
 * @remarks 只读。`matches` 顺序按路径码点序，`paths` 也按此顺序。
 */
export function _scopeOf(projectRoot, objectId, token) {
  const bible = join(projectRoot, 'story-bible')
  const matches = []
  for (const path of rglob(bible, `${objectId}.md`)) {
    const parts = path.split(sep)
    if (parts.includes('迁移备份') || parts.includes('_exports')) continue
    let text
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    // 源实现用 `utf-8-sig` + `errors="replace"`：BOM 已由 readJsonFile 一类的解码剥离，
    // 这里手工剥掉行首 BOM（`readFileSync` 不做这件事）。
    const content = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    const metadata = {}
    const lines = content.split(/\r\n|\r|\n/u)
    if (lines.length > 0 && lines[0].trim() === '---') {
      for (const line of lines.slice(1)) {
        if (line.trim() === '---') break
        if (line.includes(':')) {
          const index = line.indexOf(':')
          const key = line.slice(0, index)
          const value = line.slice(index + 1)
          metadata[key.trim()] = value.trim()
        }
      }
    }
    matches.push([path, metadata])
  }
  if (matches.length === 0) {
    const entity = _entityOf(objectId)
    let candidates = []
    if (entity) {
      candidates = [...new Set(rglob(bible, `${entity}-V*.md`)
        .filter((path) => {
          const parts = path.split(sep)
          return !parts.includes('迁移备份') && !parts.includes('_exports')
        })
        .map((path) => {
          const parts = path.split(sep)
          return parts[parts.length - 1].replace(/\.md$/u, '')
        }))].sort(compareCodePoints)
    }
    return {
      code: 'OBJECT_NOT_FOUND',
      object_id: objectId,
      suggested: candidates,
      message: (
        `本卷引用 ${objectId}，但 story-bible 里找不到该对象；`
        + (candidates.length > 0 ? `该实体的本卷对象候选：${candidates.join('、')}。` : '')
        + '正式写作不得回退到上一卷或根目录旧卡，请先在本卷建立对象'
      ),
    }
  }
  if (matches.length > 1) {
    return {
      code: 'OBJECT_AMBIGUOUS',
      object_id: objectId,
      paths: matches.map(([path]) => relativePosixTo(projectRoot, path)),
      message: (`${objectId} 在库里出现多次（`
        + matches.map(([path]) => relativePosixTo(projectRoot, path)).join('、')
        + '）：对象身份歧义，不能按路径首项通过'),
    }
  }
  const [path, metadata] = matches[0]
  const scope = metadata.scope === undefined ? null : metadata.scope
  const declared = normalizeVolumeToken(metadata.volume === undefined ? null : metadata.volume)
  if (scope === 'global') {
    if (metadata.type === 'character') {
      return {
        code: 'CHARACTER_GLOBAL_FORBIDDEN',
        object_id: objectId,
        path: relativePosixTo(projectRoot, path),
        message: '角色不得声明 global：角色正文状态按卷管理',
      }
    }
    return { code: null, status: 'resolved', path: relativePosixTo(projectRoot, path) }
  }
  if (scope === null) {
    return {
      code: null, status: 'legacy',
      path: relativePosixTo(projectRoot, path),
      message: '旧卡未声明作用域：按既有兼容规则接受，迁移时补 scope/volume',
    }
  }
  if (scope === 'volume' && declared === token) {
    return { code: null, status: 'resolved', path: relativePosixTo(projectRoot, path) }
  }
  return {
    code: 'VOLUME_METADATA_MISMATCH',
    object_id: objectId,
    path: relativePosixTo(projectRoot, path),
    message: (`它属于 ${declared || '（未声明卷）'}，而本章是 ${token}；`
      + '正式写作不得回退到上一卷或根目录旧卡'),
  }
}

/**
 * 从对象 ID 取回稳定实体前缀（`CHAR-A-V01` → `CHAR-A`）。
 * @param {unknown} objectId - 对象 ID。
 * @returns {string} 实体前缀（无 `-Vnn` 后缀时原样返回）。
 * @remarks 源实现是 `str(object_id or "")`：`0` / `false` / `[]` / `{}` 都按空串处理。
 */
export function _entityOf(objectId) {
  return (pyTruthy(objectId) ? String(objectId) : '').trim().replace(/-V[0-9]{2,}$/u, '')
}

/**
 * 正式生成前的完整预检。返回 `{ok, checks, blocking, warnings}`（只读）。
 *
 * @param {string} projectRoot - 项目根。
 * @param {Record<string, unknown>} request - 请求（`volume_id` / `chapter_id` /
 *   `policy_digest` / `cast` / `pov`）。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.requireHandoff=true] - 是否核对交接记录时效。
 * @returns {{mode: string, volume_id: string|null, checks: Record<string, unknown>[],
 *   blocking: Record<string, string>[], warnings: Record<string, string>[], ok: boolean}} 预检报告。
 * @remarks 只读；`ok === false` 当且仅当 `blocking` 非空。`checks` 的四项名称与顺序
 *   与源实现一致（交接记录一项在 `requireHandoff` 为假或卷号非法时不出现）。
 */
export function preflight(projectRoot, request, options = {}) {
  const requireHandoff = options.requireHandoff === undefined ? true : Boolean(options.requireHandoff)
  const root = String(projectRoot)
  const payload = isMapping(request) ? request : {}
  const checks = []
  const blocking = []
  const warnings = []

  const declared = readDeclaredContractVersion(join(root, 'story-bible'))
  const verdict = checkContractCompatibility(declared)
  checks.push({ name: '契约版本', status: verdict.status, message: verdict.message })
  if (verdict.status === 'unsupported') {
    blocking.push({ code: 'CONTRACT_VERSION_UNSUPPORTED', message: verdict.message })
  } else if (verdict.status === 'legacy') {
    warnings.push({ code: 'CONTRACT_LEGACY', message: verdict.message })
  }

  const token = normalizeVolumeToken(payload.volume_id)
  const policy = resolveForChapter(root, {
    volume: token,
    chapter_id: payload.chapter_id === undefined ? null : payload.chapter_id,
    expected_digest: payload.policy_digest === undefined ? null : payload.policy_digest,
  })
  checks.push({
    name: '作者配置',
    status: policy.ok ? 'ok' : policy.code,
    message: policy.message === undefined || policy.message === null ? '' : policy.message,
  })
  if (!policy.ok) {
    blocking.push({ code: String(policy.code), message: String(policy.message) })
  }

  const scopes = checkScopes(root, payload)
  checks.push({
    name: '目标卷作用域',
    status: scopes.code ? scopes.code : 'ok',
    message: scopes.message === undefined || scopes.message === null ? '' : scopes.message,
  })
  if (scopes.code) {
    blocking.push({ code: String(scopes.code), message: String(scopes.message) })
  }

  if (requireHandoff && token !== null) {
    const handoff = checkHandoff(root, token)
    checks.push({
      name: '交接记录时效',
      status: handoff.code ? handoff.code : 'ok',
      message: handoff.message === undefined || handoff.message === null ? '' : handoff.message,
    })
    if (handoff.code) {
      blocking.push({ code: String(handoff.code), message: String(handoff.message) })
    }
  }

  return {
    mode: 'production-preflight',
    volume_id: token,
    checks,
    blocking,
    warnings,
    ok: blocking.length === 0,
  }
}
