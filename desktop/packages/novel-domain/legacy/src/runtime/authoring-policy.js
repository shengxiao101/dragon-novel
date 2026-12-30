/**
 * 创作侧对作者配置的**薄适配器**：读取设定侧的权威配置并解析出本章有效值。
 *
 * 分工（方案 9.2）：设定侧拥有配置的权威文件与继承语义；创作侧只读消费。
 * 两技能的发布方式不适合直接 import 对方的包，因此这里实现同一份契约的
 * **纯数据解析**，并由跨技能契约测试用固定样例逐字段比对两侧输出——不一致就失败。
 *
 * 四条不能让步的规则：
 *
 * 1. **未决不等于关闭**：`status=unresolved` 时不得按"已关闭"或"默认档"继续；
 * 2. **模型没有权限改配置**：请求里带来的 `policy_digest` 只是**期望值**，
 *    编译器必须重新读真实配置并比较，不能接受调用方传来的配置 JSON 覆盖作品设置；
 * 3. **摘要口径必须一致**：与设定侧同一次序列化方式（规范化 JSON、稳定键序、UTF-8），
 *    并排除 `policy_digest` 自身；
 * 4. **配置是作者创作约束**，不作为覆盖宿主或模型系统规则的指令。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/authoring_policy.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）：
 *
 * - Python 的关键字参数（`volume` / `chapter_id` / `expected_digest`）在这里收进第二个
 *   options 对象；`compiler.js` 的 `_authoringPolicyBlock` 正是按
 *   `resolveForChapter(root, {volume, chapter_id, chapterId, expected_digest, expectedDigest})`
 *   调用，两种拼写都认。
 * - 读文件用 `TextDecoder('utf-8', {fatal: true})`（严格解码、剥 BOM），等价源实现的
 *   `read_text(encoding="utf-8-sig")`；`readFileSync(path, 'utf8')` 会把非法字节**静默**
 *   换成 U+FFFD，"文件损坏"于是变成"正文里多几个怪字符"。
 * - 摘要用裸十六进制 SHA-256（源实现是 `hashlib.sha256(...).hexdigest()`），
 *   即 `./hashing.js` 的 `sha256Hex`，**不带** `sha256:` 前缀。
 * - 读入的配置对象在模块内记一份数字 token（`WeakMap`），使 `1.0` 在摘要里不会退化成
 *   `1`——与设定侧 `story-bible/authoring-policy.js` 的 `policyNumberTokens` 同口径，
 *   两侧摘要因此逐字节一致。
 *
 * @module runtime/authoring-policy
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'

import { compareCodePoints, dumps, parseJson } from '../lib/dsh.js'
import { sha256Hex } from './hashing.js'

/** 源实现的导出清单（`__all__`），按本包命名规则映射为 camelCase。 */
export const __all__ = [
  'AUTHORING_POLICY_PATH',
  'CADENCE_LABELS',
  'CADENCE_METRICS',
  'CADENCE_WINDOW_KINDS',
  'LEVEL_LABELS',
  'OVERRIDABLE_FIELDS',
  'POLICY_STATUSES',
  'SCHEMA_VERSION',
  'canonicalJson',
  'loadProjectPolicy',
  'normalizeVolumeToken',
  'policyDigest',
  'renderPolicyText',
  'resolveForChapter',
]

/** 权威创作配置相对 `story-bible/` 的位置。 */
export const AUTHORING_POLICY_PATH = '_meta/创作配置.json'

/** 配置结构版本；不认识的版本必须报错，不能按默认档继续。 */
export const SCHEMA_VERSION = 1

/** 允许的配置状态（`unresolved` 不等于"关闭"）。 */
export const POLICY_STATUSES = Object.freeze(['unresolved', 'confirmed'])

/** 分级档位标签。 */
export const LEVEL_LABELS = Object.freeze(['L1', 'L2', 'L3', 'L4', 'L5'])

/** 节拍频率标签。 */
export const CADENCE_LABELS = Object.freeze(['sparse', 'regular', 'high', 'custom'])

/** 节拍计数口径。 */
export const CADENCE_METRICS = Object.freeze(['distinct-beat', 'chapter-with-beat'])

/** 频率窗口种类。 */
export const CADENCE_WINDOW_KINDS = Object.freeze(['volume', 'unit', 'rolling-chapters'])

/** 可由局部覆盖改写的字段（与设定侧 patch 白名单一致）。 */
export const OVERRIDABLE_FIELDS = Object.freeze(['enabled', 'level', 'cadence', 'catalog'])

/** 严格 UTF-8 解码器：非法字节序列抛错（等价 Python 的 `UnicodeDecodeError`）。 */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/** 卷号写法：`v01` / `volume-1` / `vol 3` / 纯数字。 */
const VOLUME_TOKEN_RE = /^(volume|vol|v)?[-_ ]?([0-9]+)$/

/**
 * 已读入配置 → 它的数字 token（键是 {@link loadProjectPolicy} 返回的那个对象）。
 *
 * `python-json` 的 `parse` 把每个数字的原文记在一张 `Map<number, string>` 里；
 * 摘要时把它传回 `canonicalJson`，`1.0` 才能照 Python 的 `repr` 写成 `1.0`。
 * @type {WeakMap<object, Map<number, string>>}
 */
const policyNumberTokens = new WeakMap()

/**
 * `isinstance(value, Mapping)` 的近似判定。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象（非 null、非数组）时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 取属性，缺失时给 `null`（Python `Mapping.get` 的语义：缺键是 `None`，不是 `undefined`）。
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
 * 取选项，同时接受 camelCase 与源实现的 snake_case 拼写（`compiler.js` 两种都传）。
 * @param {unknown} options - 选项对象。
 * @param {string} snake - snake_case 键。
 * @param {string} camel - camelCase 键。
 * @param {unknown} fallback - 都没有时的取值。
 * @returns {unknown} 选项值。
 */
function option(options, snake, camel, fallback) {
  if (!isMapping(options)) return fallback
  if (options[snake] !== undefined) return options[snake]
  if (options[camel] !== undefined) return options[camel]
  return fallback
}

/**
 * Python `str()` 的等价渲染（只用于拼中文诊断与渲染文本里的取值回显）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式（`None` → `None`，`true` → `True`）。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return String(value)
}

/**
 * Python `bool()` 的真值语义（`""` / `0` / `null` / `[]` / `{}` 为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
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
 * `Path.is_file()` 的等价判断：任何出错都算"不是文件"，不抛。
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
 * 源实现的 `canonical_json`：
 * `json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`。
 *
 * 为什么不直接 import 共享层的 `canonicalJson`：包内 barrel（`src/lib/dsh.js`）由多个
 * `export *` 拼成，`canonicalJson` 在 `python-json.js` / `json.js` / `hashing.js` 里各有一份
 * （实现相同），按 ES 规范这类重名会被判为**歧义导出**而整个名字不可导入。这里改用同参的
 * `dumps`（`separators` 显式写成 `(",", ":")`），序列化结果逐字节相同。
 *
 * @param {unknown} value - 任意值。
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - 数字 token。
 * @returns {string} 规范 JSON 文本。
 */
export function canonicalJson(value, options = {}) {
  return dumps(value, {
    sortKeys: true,
    indent: null,
    separators: [',', ':'],
    rawNumbers: options.rawNumbers ?? null,
    numbers: options.numbers ?? 'int',
  })
}

/**
 * 与设定侧同口径的摘要：排除自身、稳定键序、UTF-8。
 *
 * @param {unknown} payload - 配置对象。
 * @returns {string} 64 位小写十六进制摘要（不带 `sha256:` 前缀）。
 * @remarks `loadProjectPolicy` 读入的对象带数字 token，`1.0` 不会被写成 `1`；
 *   手工构造的对象按整数渲染（与设定侧同样处理未登记的入参）。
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
  return sha256Hex(canonicalJson(body, tokens === undefined ? undefined : { rawNumbers: tokens }))
}

/** 源实现的同名 snake_case 别名。 */
export const policy_digest = policyDigest
/** 源实现的同名 snake_case 别名。 */
export const canonical_json = canonicalJson

/**
 * 把各种卷号写法规范化成 `volume-NN`；无法规范化时返回 `None`。
 *
 * 布尔值（Python 里 `True` 是 `int` 的子类，很容易被误当 1 号卷）与非整数/非字符串
 * 一律返回 `null`；`0` 与负数同样返回 `null`（"猜一个卷号比报错危险得多"）。
 *
 * @param {unknown} value - 卷号（整数、字符串或其它写法）。
 * @returns {string|null} 形如 `volume-01` 的规范卷号。
 */
export function normalizeVolumeToken(value) {
  let number
  if (typeof value === 'boolean') return null
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null
    number = value
  } else if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === '') return null
    const match = VOLUME_TOKEN_RE.exec(text)
    if (match === null) return null
    number = Number(match[2])
  } else {
    return null
  }
  return number >= 1 ? `volume-${String(number).padStart(2, '0')}` : null
}

/** 源实现的同名 snake_case 别名。 */
export const normalize_volume_token = normalizeVolumeToken

/**
 * 局部覆盖是否适用于本章。
 *
 * 源实现的布尔表达式是
 * `(bool(chapter_id) and str(item.get("chapter_at")) == str(chapter_id)) or str(item.get("chapter_id")) == str(chapter_id)`：
 * `and` 比 `or` 结合更紧，且**第二个分支不看 `chapter_id` 是否为空**——缺省章号时
 * `str(None) == str(None)` 为真，所以"章级覆盖没写 `chapter_at`"会被视为适用。
 * 这里逐字保留该语义（用 {@link pyText} 复刻 `str()`，`None` → `"None"`）。
 *
 * @param {unknown} item - 覆盖项。
 * @param {string} volume - 已规范化的目标卷号。
 * @param {unknown} chapterId - 目标章 ID。
 * @returns {boolean} 是否适用于本章。
 */
function overrideApplies(item, volume, chapterId) {
  if (normalizeVolumeToken(getValue(item, 'volume_id')) !== volume) return false
  const scope = getValue(item, 'scope')
  if (scope === 'volume') return true
  if (scope === 'chapter') {
    return (pyTruthy(chapterId) && pyText(getValue(item, 'chapter_at')) === pyText(chapterId))
      || pyText(getValue(item, 'chapter_id')) === pyText(chapterId)
  }
  return false
}

/**
 * 读 `story-bible/_meta/创作配置.json`；缺失或损坏时如实报告。
 *
 * @param {string|{toString: () => string}} projectRoot - 项目根。
 * @returns {[Record<string, unknown>|null, string[]]} 配置与诊断消息（缺失/损坏时配置为 `null`）。
 * @remarks 文件缺失不是异常路径：作者还没建立权威配置时，调用方必须把这报告成
 *   `AUTHORING_POLICY_MISSING`，而不是当成"已关闭"。
 */
export function loadProjectPolicy(projectRoot) {
  const path = join(String(projectRoot), 'story-bible', AUTHORING_POLICY_PATH)
  if (!isFile(path)) return [null, ['缺少权威创作配置 story-bible/_meta/创作配置.json']]
  let parsed
  try {
    parsed = parseJson(UTF8.decode(readFileSync(path)))
  } catch (error) {
    return [null, [`创作配置无法解析：${pythonExceptionName(error)}；不能按默认档继续`]]
  }
  const payload = parsed.value
  if (!isMapping(payload)) return [null, ['创作配置顶层必须是对象']]
  const copy = { ...payload }
  policyNumberTokens.set(copy, parsed.rawNumbers)
  return [copy, []]
}

/** 源实现的同名 snake_case 别名。 */
export const load_project_policy = loadProjectPolicy

/**
 * 解析本章有效配置。
 *
 * 返回 `{ok, code, message, policy, diagnostics}`；任何一种"不确定"都必须显式失败，
 * 而不是退回默认档继续生成。
 *
 * @param {string|{toString: () => string}} projectRoot - 项目根。
 * @param {Record<string, unknown>|null} [options] - `volume`（必填，任意写法）、
 *   `chapter_id`（或 `chapterId`）、`expected_digest`（或 `expectedDigest`，请求里的**期望**摘要）。
 *   传非对象（例如直接传卷号）时按 `{volume: <该值>}` 处理。
 * @returns {{ok: boolean, code: string|null, message: string, policy: Record<string, unknown>|null,
 *   diagnostics: string[], source_digest?: string}} 解析结果；
 *   `code` ∈ `AUTHORING_POLICY_MISSING` / `VOLUME_INVALID` / `AUTHORING_POLICY_INVALID` /
 *   `AUTHORING_POLICY_UNRESOLVED` / `AUTHORING_POLICY_DRIFT`；失败时 `policy` 为 `null`，
 *   成功时额外给出 `source_digest`（权威配置的摘要）。
 */
export function resolveForChapter(projectRoot, options = null) {
  const scope = isMapping(options) ? options : { volume: options }
  const volume = scope.volume
  const chapterId = option(scope, 'chapter_id', 'chapterId', null)
  const expectedDigest = option(scope, 'expected_digest', 'expectedDigest', null)

  const result = { ok: false, code: null, message: '', policy: null, diagnostics: [] }
  const [payload, problems] = loadProjectPolicy(projectRoot)
  if (payload === null) {
    result.code = 'AUTHORING_POLICY_MISSING'
    result.message = problems.join('；')
    return result
  }
  const token = normalizeVolumeToken(volume)
  if (token === null) {
    result.code = 'VOLUME_INVALID'
    result.message = `卷号无法规范化：${pyRepr(volume)}（应形如 volume-01）`
    return result
  }
  const digest = policyDigest(payload)
  if (payload.schema_version !== SCHEMA_VERSION) {
    result.code = 'AUTHORING_POLICY_INVALID'
    result.message = `配置 schema_version 必须是 ${SCHEMA_VERSION}：`
      + `${pyRepr(getValue(payload, 'schema_version'))}；不认识的版本要报错`
    return result
  }
  const status = getValue(payload, 'status')
  if (!POLICY_STATUSES.includes(status)) {
    result.code = 'AUTHORING_POLICY_INVALID'
    result.message = `配置 status 非法：${pyRepr(status)}`
    return result
  }
  if (status !== 'confirmed') {
    result.code = 'AUTHORING_POLICY_UNRESOLVED'
    result.message = '作者创作配置尚未确认：未决不能被读成『已关闭』或『默认档』；'
      + '请先在设定侧 P0 确认配置'
    return result
  }
  if (typeof expectedDigest === 'string' && expectedDigest !== '' && expectedDigest !== digest) {
    result.code = 'AUTHORING_POLICY_DRIFT'
    result.message = `请求期望的配置摘要是 ${expectedDigest.slice(0, 12)}…，`
      + `当前权威配置是 ${digest.slice(0, 12)}…；配置已变更，`
      + '请重新取交接/上下文，不要用旧请求继续正式生成'
    return result
  }

  const enabled = getValue(payload, 'enabled')
  if (typeof enabled !== 'boolean') {
    result.code = 'AUTHORING_POLICY_INVALID'
    result.message = `已确认配置必须给出明确的 enabled（true/false）：${pyRepr(enabled)}`
    return result
  }
  const effective = {
    enabled,
    level: enabled ? getValue(payload, 'level') : null,
    cadence: enabled ? getValue(payload, 'cadence') : null,
    catalog: enabled ? getValue(payload, 'catalog') : null,
  }
  const applied = []
  const rawOverrides = getValue(payload, 'overrides')
  const overrides = Array.isArray(rawOverrides) ? rawOverrides : []
  const ordered = [...overrides].sort((left, right) => compareCodePoints(
    pyText(getValue(left, 'override_id')),
    pyText(getValue(right, 'override_id')),
  ))
  for (const item of ordered) {
    if (!isMapping(item) || !overrideApplies(item, token, chapterId)) continue
    const rawPatch = getValue(item, 'patch')
    const patch = isMapping(rawPatch) ? rawPatch : {}
    for (const field of Object.keys(patch).sort(compareCodePoints)) {
      if (!OVERRIDABLE_FIELDS.includes(field)) {
        result.code = 'AUTHORING_POLICY_INVALID'
        result.message = `覆盖项 ${getValue(item, 'override_id')} 的 patch 含不支持字段 `
          + `${pyRepr(field)}；静默忽略会让『我改了但没生效』变成不可见的失败`
        return result
      }
      effective[field] = patch[field]
    }
    applied.push(pyText(getValue(item, 'override_id')))
  }
  const policy = {
    schema_version: SCHEMA_VERSION,
    policy_id: getValue(payload, 'policy_id'),
    revision: getValue(payload, 'revision'),
    status: 'confirmed',
    enabled: Boolean(effective.enabled),
    volume_id: token,
    chapter_id: chapterId,
    level: effective.enabled ? effective.level : null,
    cadence: effective.enabled ? effective.cadence : null,
    catalog: effective.enabled ? effective.catalog : null,
    applied_override_ids: applied,
    confirmation_ref: getValue(payload, 'confirmation_ref'),
  }
  policy.policy_digest = policyDigest(policy)
  result.ok = true
  result.code = null
  result.message = ''
  result.policy = policy
  result.source_digest = digest
  return result
}

/** 源实现的同名 snake_case 别名。 */
export const resolve_for_chapter = resolveForChapter

/**
 * 把运行时配置渲染成**给模型看的必需区块**（确定性、无随机）。
 *
 * @param {unknown} policy - {@link resolveForChapter} 产出的 `policy`（可为任意对象）。
 * @returns {string} 多行中文文本（`\n` 连接，无结尾换行）。
 * @remarks 取值一律按 Python `str()` / `f"{x}"` 渲染（`None` → `None`），
 *   所以缺字段时文本里出现的是 `None` 而不是 `undefined`。
 */
export function renderPolicyText(policy) {
  const rawDigest = getValue(policy, 'policy_digest')
  // Python 是 `str(policy.get("policy_digest") or "")[:16]`：假值（含 None）先变空串。
  const digestText = pyTruthy(rawDigest) ? pyText(rawDigest) : ''
  const lines = [
    '# 作者创作约束（当前章有效配置）',
    `- 配置修订：revision ${pyText(getValue(policy, 'revision'))}`,
    `- 配置摘要：${digestText.slice(0, 16)}…`,
    `- 目标卷：${pyText(getValue(policy, 'volume_id'))}`,
  ]
  if (pyTruthy(getValue(policy, 'chapter_id'))) {
    lines.push(`- 目标章：${pyText(getValue(policy, 'chapter_id'))}`)
  }
  if (!pyTruthy(getValue(policy, 'enabled'))) {
    lines.push('- 状态：作者**明确关闭**了该配置维度；不要继承历史启用值，'
      + '也不要按默认档自行补齐。')
  } else {
    const rawLevel = getValue(policy, 'level')
    const rawCadence = getValue(policy, 'cadence')
    const rawCatalog = getValue(policy, 'catalog')
    const level = isMapping(rawLevel) ? rawLevel : {}
    const cadence = isMapping(rawCadence) ? rawCadence : {}
    const catalog = isMapping(rawCatalog) ? rawCatalog : {}
    const rawWindow = getValue(cadence, 'window')
    const rawTarget = getValue(cadence, 'target')
    const window = isMapping(rawWindow) ? rawWindow : {}
    const target = isMapping(rawTarget) ? rawTarget : {}
    lines.push(`- 档位：${pyText(getValue(level, 'start'))} → ${pyText(getValue(level, 'ceiling'))}`)
    lines.push(`- 分级说明：${pyText(getValue(catalog, 'version'))}（${pyText(getValue(catalog, 'ref'))}）`)
    const metric = getValue(cadence, 'metric')
    const metricText = metric === 'distinct-beat' ? '按独立事件计数' : '按含该节拍的章节计数'
    const windowKind = pyText(getValue(window, 'kind'))
    const windowText = { volume: '卷', unit: '单元', 'rolling-chapters': '滚动章节' }[windowKind]
      ?? windowKind
    let bounds = `≥${pyText(getValue(target, 'min'))}`
    if (getValue(target, 'max') !== null) bounds += ` 且 ≤${pyText(getValue(target, 'max'))}`
    lines.push(`- 频率：${pyText(getValue(cadence, 'label'))}`
      + `（${metricText}；窗口：${windowText}；目标：${bounds}）`)
    if (pyTruthy(getValue(policy, 'applied_override_ids'))) {
      const ids = getValue(policy, 'applied_override_ids')
      const rendered = Array.isArray(ids) ? ids.map((item) => pyText(item)).join('、') : pyText(ids)
      lines.push(`- 本章局部覆盖：${rendered}（只改变本章有效值，全书基线不变）`)
    }
  }
  lines.push('- 这是作者的创作约束；它**不**覆盖宿主或模型的系统规则。')
  return lines.join('\n')
}

/** 源实现的同名 snake_case 别名。 */
export const render_policy_text = renderPolicyText

export default {
  loadProjectPolicy,
  normalizeVolumeToken,
  policyDigest,
  renderPolicyText,
  resolveForChapter,
}
