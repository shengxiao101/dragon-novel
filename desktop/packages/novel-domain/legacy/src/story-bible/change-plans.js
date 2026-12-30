/**
 * 创建、校验和批准 Story Bible 的统一变更计划。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/change_plans.py`。
 *
 * 契约要点：
 *
 * - 计划是**纯数据**：`plan_digest` 覆盖除 `approval` / `plan_digest` 之外的全部
 *   {@link PLAN_FIELDS} 字段，内容改一个字节就必须重新生成摘要；
 * - 路径门禁统一走 `../lib/paths.js` 的 `resolveAndValidateProjectPath`（结构 / 重解析点 / 落点
 *   只有一份实现），本模块只保留"计划门独有"的业务规则（`story-bible/` 前缀与禁止写入目录）；
 * - 返回结构化诊断的函数**继续返回数组**（`{code, level, path, message}`），不改抛异常；
 *   门禁失败抛 {@link PlanError}：`message` 是 `CODE: 说明` 的拼接，`issues` 保留结构。
 *
 * 调用形态：源实现全部用关键字参数调用 `create_plan`，因此 {@link createPlan} 收**一个选项对象**
 * （键名照抄源实现的 keyword 名：`mode` / `scope` / `read_set` / `write_set` / `change_set` /
 * `validation` / `project_root` / `source_preconditions` / `source_snapshot`），同时也接受
 * camelCase 拼写（跨分区调用方的拼写差异不能让默认值静默失效）。
 *
 * 跨模块依赖：`p_phases.verify_fingerprints` / `snapshot_entries` / `verify_snapshot` 在源实现里
 * 是函数内惰性 import（注释写着"p_phases 不依赖本模块"）；`p-phases.js` 由另一分区移植，
 * 本模块沿用同一惰性加载（见 {@link dependencies}）。
 *
 * @module story-bible/change-plans
 */

import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, parse as parsePath } from 'node:path'

import { issue } from '../lib/diagnostics.js'
import { PATH_ESCAPE, PATH_OUTSIDE_ROOT, PATH_REPARSE } from '../lib/errors.js'
import { digestJson } from '../lib/hashing.js'
import {
  isSafeRelativePath,
  planPathIssueCode,
  resolveAndValidateProjectPath,
} from '../lib/paths.js'

/** 支持的变更计划模式。 */
export const PLAN_MODES = Object.freeze(new Set(['incremental-edit', 'handoff', 'innovation']))

/**
 * 计划的固定字段，**顺序即诊断顺序**：`validatePlan` 按它依次报 `PLAN_FIELD_MISSING`。
 */
export const PLAN_FIELDS = Object.freeze([
  'version',
  'mode',
  'scope',
  'read_set',
  'write_set',
  'change_set',
  'approval_required',
  'approval',
  'validation',
  // 写集前置条件（path → 计划生成时的 sha256，None 表示"应当不存在"）。
  // 可选：只有调用方显式给了项目根时才写入，旧计划与旧摘要逐字节不变。
  'preconditions',
  // 来源前置条件（path → 已审阅草案读过的那份内容）。
  // **与 preconditions 语义不同**：preconditions 保护"将要写入的目标"，
  // source_preconditions 保护"作者依据的那份来源正文"。两者不能混用。
  'source_preconditions',
  // 来源快照（版本 + 选择规则 + 路径集合 + 逐文件指纹）。带选择规则才能**重新枚举**
  // 来源范围，从而发现"审阅之后才新增/消失"的来源——只核旧清单永远发现不了新增。
  'source_snapshot',
  'plan_digest',
])

/**
 * 可选字段：缺失不算错，但**存在时进入 plan_digest**（作者确认的就是它）。
 * 旧计划没有这些字段，因此旧计划与旧摘要逐字节不变。
 */
export const OPTIONAL_PLAN_FIELDS = Object.freeze(new Set([
  'preconditions', 'source_preconditions', 'source_snapshot',
]))

/** 路径集合字段。 */
export const PATH_FIELDS = Object.freeze(['read_set', 'write_set'])
/** 禁止写入的目录前缀（相对 story-bible 目录）。 */
export const FORBIDDEN_WRITE_PREFIXES = Object.freeze(['_sources/'])
/**
 * 64 位小写十六进制摘要。
 *
 * 源实现用 `re.fullmatch`，它要求**整个字符串**匹配；JS 的 `$` 还会匹配结尾换行之前的位置，
 * 因此判定统一走 {@link isHexDigest}（长度 + 字符集两道），避免 `"<64 hex>\n"` 被误判为合法摘要。
 */
export const HEX_DIGEST_RE = /^[0-9a-f]{64}$/

// 项目约定：story-bible 位于 <项目根>/story-bible/。计划可以在 scope 里声明实际目录名
// （迁移场景允许改名），未声明时用这个默认值。
/** 未声明 `scope.story_bible_dir` 时使用的目录名。 */
export const DEFAULT_STORY_BIBLE_DIR = 'story-bible'

/** 来源快照允许的存在性状态（与 `p_phases.path_fingerprint` 一致）。 */
export const SOURCE_STATES = Object.freeze(['file', 'missing', 'unreadable', 'no-root'])

/** 分块读摘要时的块大小（与源实现一致）。 */
const CHUNK_BYTES = 1024 * 1024

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在函数体内惰性 import `p_phases`；`p-phases.js` 由另一分区移植，这里用
 * `node:module` 的同步加载器在首次使用时解析并记忆化。生产环境保持 `null`；
 * 测试可以像 Python 测试一样注入替身。
 *
 * @type {{pPhases: object|null}}
 */
export const dependencies = {
  pPhases: null,
}

/** 惰性同步加载器，供尚未在同一批次落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 变更计划未通过安全门禁。
 *
 * `issues` 保留结构化诊断：调用方常需要按**代码**分支（例如把 `PLAN_PATH_REPARSE`
 * 与 `PLAN_DIGEST_MISMATCH` 区分开重试策略），只看一句拼接消息做不到。
 * 消息里同样带代码前缀，便于人工排查。
 */
export class PlanError extends Error {
  /**
   * @param {string} message - `CODE: 说明` 拼接后的消息。
   * @param {Array<Record<string, string>>} [issues] - 结构化诊断（默认空数组）。
   */
  constructor(message, issues = []) {
    super(message)
    this.name = 'PlanError'
    this.issues = [...issues]
  }
}

/**
 * 把门禁诊断拼成 {@link PlanError}（消息带 `CODE: 说明` 前缀，结构保留在 `issues`）。
 * @param {Array<Record<string, string>>} issues - 门禁诊断。
 * @returns {PlanError} 待抛出的错误。
 */
function planError(issues) {
  return new PlanError(issues.map((item) => `${item.code}: ${item.message}`).join('; '), issues)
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
 * Python 的真值判定（`[]` / `{}` / `""` / `0` 都是假）。
 *
 * 必须显式实现：JS 里空数组与空对象都是**真**，而源实现在
 * `if isinstance(snapshot, Mapping) and snapshot_entries(snapshot):` 这类地方
 * 依赖 Python 的真值语义——用 JS 的真值判断会把"没有指纹"读成"有快照"。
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
 * Python 字符串比较（码点序），用于 `sorted()` / `min()` 的等价排序。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareCodePoints(left, right) {
  const leftPoints = [...left]
  const rightPoints = [...right]
  const shared = Math.min(leftPoints.length, rightPoints.length)
  for (let index = 0; index < shared; index += 1) {
    const a = leftPoints[index].codePointAt(0)
    const b = rightPoints[index].codePointAt(0)
    if (a !== b) return a < b ? -1 : 1
  }
  if (leftPoints.length === rightPoints.length) return 0
  return leftPoints.length < rightPoints.length ? -1 : 1
}

/**
 * `sorted(key=lambda item: (item.casefold(), item))` 的等价比较器。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareCasefoldThenRaw(left, right) {
  const leftFolded = left.toLowerCase()
  const rightFolded = right.toLowerCase()
  if (leftFolded !== rightFolded) return leftFolded < rightFolded ? -1 : 1
  return compareCodePoints(left, right)
}

/**
 * Python `Path.is_absolute()` 在 **Windows** 上的等价判定。
 *
 * 不能直接用 `node:path.isAbsolute`：Windows 的 `pathlib` 里"有根无盘符"的路径
 * （`/abs/x.md`、`\\abs\\x.md`）**不是**绝对路径，而 `path.isAbsolute` 会说 true。
 * 两条规则的差别会改变 `PLAN_PATH_ESCAPE` 与 `PLAN_WRITE_PATH_OUTSIDE_STORY_BIBLE` 的取舍，
 * 所以这里按 `pathlib` 的口径实现：必须同时有 root 与盘符/UNC，且 root 不是纯分隔符。
 * @param {string} path - 已把反斜杠换成 `/` 的路径。
 * @returns {boolean} 是否绝对路径。
 */
function pythonIsAbsolute(path) {
  const { root } = parsePath(path)
  return root !== '' && /[\\/]$/.test(root) && !/^[\\/]+$/.test(root)
}

/**
 * 组合项目根与相对路径（`Path(root) / relative`）。
 * @param {string} root - 项目根。
 * @param {string} relative - 相对路径（允许用 `/` 分隔）。
 * @returns {string} 绝对路径。
 */
function projectJoin(root, relative) {
  return join(root, ...String(relative).split('/'))
}

/**
 * Python `fullmatch(r"[0-9a-f]{64}")` 的等价判定。
 * @param {unknown} value - 候选值。
 * @returns {boolean} 是否为 64 位小写十六进制摘要。
 */
function isHexDigest(value) {
  return typeof value === 'string' && value.length === 64 && HEX_DIGEST_RE.test(value)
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
 * 取 `p_phases` 层（记忆化）。
 * @returns {object} 模块命名空间。
 */
function pPhasesLayer() {
  if (!dependencies.pPhases) dependencies.pPhases = requireFromHere('./p-phases.js')
  return dependencies.pPhases
}

/**
 * 取 `p_phases` 的一个导出。
 *
 * camelCase 与源实现拼写两种都认：`PORTING.md §5.1` 要求函数名 camelCase，
 * 但另一分区若按源拼写导出（`verify_fingerprints`），这里也不该静默失败。
 * @param {string} camel - camelCase 名。
 * @param {string} snake - snake_case 名。
 * @returns {Function} 协作者。
 * @throws {Error} 模块或导出缺失时（接线故障，不是用户错误）。
 */
function pPhasesExport(camel, snake) {
  const layer = pPhasesLayer()
  const value = layer?.[camel] !== undefined ? layer[camel] : layer?.[snake]
  if (value === undefined) throw new Error(`依赖缺少导出：./p-phases.js 的 ${camel}`)
  return value
}

/**
 * 计划里声明的 story-bible 目录名（相对项目根，已做安全校验前的规范化）。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {string} 目录名；未声明或不是非空字符串时用 {@link DEFAULT_STORY_BIBLE_DIR}。
 */
export function storyBibleDirOf(plan) {
  const scope = isMapping(plan) ? plan.scope : undefined
  if (isMapping(scope)) {
    const value = scope.story_bible_dir
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
    }
  }
  return DEFAULT_STORY_BIBLE_DIR
}

/**
 * 摘要载荷：`PLAN_FIELDS` 里除 `approval` 与 `plan_digest` 之外**存在**的字段。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {Record<string, unknown>} 摘要载荷。
 */
function digestPayload(plan) {
  const payload = {}
  for (const key of PLAN_FIELDS) {
    if (key in plan && key !== 'approval' && key !== 'plan_digest') payload[key] = plan[key]
  }
  return payload
}

/**
 * 计划摘要：规范化 JSON（键序稳定、无多余空白）的 sha256。
 *
 * 幂等、无副作用；`approval` 与 `plan_digest` 自身不进摘要，所以"批准"不会改变摘要。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function planDigest(plan) {
  return digestJson(digestPayload(plan))
}

/**
 * 文件内容的 sha256；文件不存在返回 `None`（表示"应当不存在"）。
 *
 * 只读；不可读（含目录、权限错误）一律返回 `null`，与源实现捕获 `OSError` 的行为一致。
 * @param {string} path - 文件路径。
 * @returns {string|null} 64 位小写十六进制摘要或 `null`。
 */
export function fileSha256(path) {
  try {
    if (!statSync(path).isFile()) return null
    const digest = createHash('sha256')
    // 源实现是 `path.open("rb")`；Node 的 `b` 是空操作，而本机沙箱化过的 `fs.openSync`
    // 只接受 `r`（传 `"rb"` 会抛 `The argument 'flags' is invalid`），因此显式用 `r`。
    const handle = openSync(path, 'r')
    try {
      const buffer = Buffer.allocUnsafe(CHUNK_BYTES)
      for (;;) {
        const read = readSync(handle, buffer, 0, CHUNK_BYTES, null)
        if (read === 0) break
        digest.update(buffer.subarray(0, read))
      }
    } finally {
      closeSync(handle)
    }
    return digest.digest('hex')
  } catch {
    return null
  }
}

/**
 * 给写集里每个目标记录"计划生成时的内容摘要"。
 *
 * `null` 表示计划生成时该文件不存在（即预期是"新建"）。
 *
 * 为什么需要它：计划与执行之间隔着作者确认，可能隔几分钟也可能隔几天。
 * 这期间若另一个进程（另一个终端、编辑器插件、agent）改了同一个文件，
 * 直接按计划覆盖就是**静默丢更新**。有了这份前置条件，执行方可以先核对再写，
 * 把"悄悄覆盖"变成"明确报错并要求重新生成计划"。
 *
 * 只读；键按 `(casefold, 原文)` 升序（落盘摘要由此稳定）。
 * @param {string} projectRoot - 项目根目录。
 * @param {Iterable<unknown>} writeSet - 写集。
 * @returns {Record<string, string|null>} 相对路径 → 摘要（缺失为 `null`）。
 */
export function buildPreconditions(projectRoot, writeSet) {
  const root = String(projectRoot)
  // 只给字符串路径算摘要：非字符串元素会在 validate_plan 里报 PLAN_PATH_INVALID，
  // 但那是**之后**才跑的。这里若直接 set()/casefold()，一个畸形计划（例如
  // write_set 里混进解析出来的内联映射 dict）会先抛
  // `TypeError: unhashable type: 'dict'` 或 AttributeError，把"报错"变成"崩溃"。
  const paths = [...(writeSet ?? [])].filter((item) => typeof item === 'string' && item !== '')
  const unique = [...new Set(paths)].sort(compareCasefoldThenRaw)
  const preconditions = {}
  for (const relative of unique) preconditions[relative] = fileSha256(projectJoin(root, relative))
  return preconditions
}

/**
 * 核对计划的前置条件；返回失配清单（空表示可以安全执行）。
 *
 * 每项形如 `{path, expected, actual, reason}`：
 *
 * - `expected` 为 `null` 而 `actual` 有值 → **目标在计划之后被创建**；
 * - 两者都有值但不相等 → **目标在计划之后被修改**；
 * - `expected` 有值而 `actual` 为 `null` → **目标在计划之后被删除**。
 *
 * 计划里没有 `preconditions` 时返回空清单（保持旧计划的兼容语义）。只读。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} projectRoot - 项目根目录。
 * @returns {Array<{path: string, expected: string, actual: string, reason: string}>} 失配清单。
 */
export function verifyPreconditions(plan, projectRoot) {
  const preconditions = isMapping(plan) ? plan.preconditions : undefined
  if (!isMapping(preconditions)) return []
  const root = String(projectRoot)
  /** @type {Array<{path: string, expected: string, actual: string, reason: string}>} */
  const mismatches = []
  for (const relative of Object.keys(preconditions).sort(compareCodePoints)) {
    const expected = preconditions[relative] ?? null
    // 执行前的最后一道：路径若是经 junction 越界，内容摘要对得上也没有意义——
    // 它核对的是"项目外那个文件"的摘要。判定走**同一套**统一校验器，
    // 不再在这里各写一遍。
    const verdict = resolveAndValidateProjectPath(root, relative, 'execute')
    if (!verdict.ok && [PATH_REPARSE, PATH_OUTSIDE_ROOT, PATH_ESCAPE].includes(verdict.code)) {
      mismatches.push({
        path: pyText(relative),
        expected: pyText(expected),
        actual: 'reparse',
        reason: '路径经由符号链接/Junction 落到项目根之外，不能按计划写入',
      })
      continue
    }
    const actual = fileSha256(projectJoin(root, relative))
    if (expected === actual) continue
    let reason
    if (expected === null) {
      reason = '目标在计划生成之后被创建'
    } else if (actual === null) {
      reason = '目标在计划生成之后被删除'
    } else {
      reason = '目标在计划生成之后被修改'
    }
    mismatches.push({
      path: pyText(relative),
      expected: pyText(expected),
      actual: pyText(actual),
      reason,
    })
  }
  return mismatches
}

/**
 * 创建变更计划：填固定字段、算摘要，并立刻按同一套门禁校验。
 *
 * 给了 `project_root` 就顺带记录写集前置条件：执行前可核对，避免静默覆盖他人的改动。
 * 不给则完全不写该字段，旧计划与旧断言逐字节不变。
 *
 * 副作用：只读文件系统（算写集摘要）。门禁不通过时**抛 {@link PlanError}**，不返回半份计划。
 * @param {{mode: unknown, scope: unknown, read_set?: unknown[], write_set?: unknown[],
 *   change_set?: unknown[], validation?: unknown[], project_root?: unknown,
 *   source_preconditions?: unknown[]|null, source_snapshot?: object|null,
 *   readSet?: unknown[], writeSet?: unknown[], changeSet?: unknown[],
 *   projectRoot?: unknown, sourcePreconditions?: unknown[], sourceSnapshot?: object}} options - 计划参数。
 * @returns {Record<string, unknown>} 校验通过的变更计划（含 `plan_digest`）。
 * @throws {PlanError} 门禁诊断非空时（消息为 `CODE: 说明` 的拼接）。
 */
export function createPlan(options) {
  const mode = option(options, 'mode', 'mode', undefined)
  const scope = option(options, 'scope', 'scope', undefined)
  const readSet = option(options, 'readSet', 'read_set', [])
  const writeSet = option(options, 'writeSet', 'write_set', [])
  const changeSet = option(options, 'changeSet', 'change_set', [])
  const validation = option(options, 'validation', 'validation', [])
  const projectRoot = option(options, 'projectRoot', 'project_root', null)
  const sourcePreconditions = option(options, 'sourcePreconditions', 'source_preconditions', null)
  const sourceSnapshot = option(options, 'sourceSnapshot', 'source_snapshot', null)

  /** @type {Record<string, unknown>} */
  const plan = {
    version: 1,
    mode,
    scope: structuredClone(scope),
    read_set: [...readSet],
    write_set: [...writeSet],
    change_set: structuredClone(changeSet),
    approval_required: true,
    approval: { status: 'pending' },
    validation: structuredClone(validation),
  }
  if (projectRoot !== null && projectRoot !== undefined) {
    plan.preconditions = buildPreconditions(projectRoot, writeSet)
  }
  // 来源前置条件来自**已审阅草案**（不是"确认之后重新截一张图"）：只有调用方
  // 从草案携带过来时才写入，因此旧调用方的计划与旧摘要逐字节不变。
  if (sourcePreconditions !== null && sourcePreconditions !== undefined) {
    plan.source_preconditions = structuredClone([...sourcePreconditions])
  }
  if (sourceSnapshot !== null && sourceSnapshot !== undefined) {
    plan.source_snapshot = structuredClone({ ...sourceSnapshot })
  }
  plan.plan_digest = planDigest(plan)
  const issues = validatePlan(plan, { project_root: projectRoot })
  if (issues.length > 0) throw planError(issues)
  return plan
}

/**
 * 单个路径的结构 + 前缀 + 重解析点校验。
 *
 * 结构、重解析点与"是否落在项目根内"三件事统一走
 * `paths.resolveAndValidateProjectPath`——**不再在这里自己实现一遍**。
 * 这样"计划生成 / 计划校验 / 执行前核对 / 实际写入"四条入口的判定必然一致：
 * 此前 `_reparse_escape` 只是 `has_reparse_component` 的一层薄封装，好处仅仅是
 * "至少也查了"，坏处是规则分散、容易漏改。
 *
 * 路径前缀（`story-bible/` 与禁止写入目录）是**计划门独有**的业务规则，留在这一层。
 * @param {unknown} path - 候选路径。
 * @param {string} field - 字段名（诊断用）。
 * @param {boolean} write - 是否写集条目。
 * @param {string} storyBibleDir - 计划声明的 story-bible 目录名。
 * @param {string|undefined|null} [projectRoot] - 项目根；不给就只做结构校验。
 * @returns {Array<Record<string, string>>} 诊断列表（空表示通过）。
 */
function validatePath(path, field, write, storyBibleDir, projectRoot = null) {
  if (typeof path !== 'string' || path.trim() === '') {
    return [issue('PLAN_PATH_INVALID', field, '路径必须是非空字符串')]
  }
  const normalised = path.trim().replace(/\\/g, '/')
  // 上跳判定必须按**路径分量**来，不能只用 `"/../" in path` 这类子串匹配：
  // 子串匹配漏掉结尾的 `story-bible/foo/..`（没有后随斜杠），而它同样是一次上跳。
  if (pythonIsAbsolute(normalised) || normalised.split('/').includes('..')) {
    return [issue('PLAN_PATH_ESCAPE', field, `路径必须是项目根目录内的相对路径：${path}`)]
  }
  if (write && normalised.toLowerCase()
    .startsWith((storyBibleDir + '/' + FORBIDDEN_WRITE_PREFIXES[0]).toLowerCase())) {
    return [issue('PLAN_WRITE_PATH_FORBIDDEN', field, `禁止写入路径：${path}`)]
  }
  // 只有调用方给了项目根才做落点检查：没有根就无法判断"落在哪儿"，
  // 硬查会把所有旧调用方（不传根）的合法计划误判。
  if (projectRoot !== null && projectRoot !== undefined) {
    const verdict = resolveAndValidateProjectPath(projectRoot, normalised, 'validate')
    if (!verdict.ok) {
      const code = planPathIssueCode(verdict.code)
      if (code === 'PLAN_WRITE_PATH_OUTSIDE_STORY_BIBLE') {
        // 落点越界在计划门里优先报"不在 story-bible 内"，措辞保持既有约定。
        return [issue(code, field, `只能写入 ${storyBibleDir}/：${path}`)]
      }
      return [issue(code, field, verdict.reason)]
    }
  }
  if (write && !normalised.toLowerCase().startsWith(storyBibleDir.toLowerCase() + '/')) {
    return [issue('PLAN_WRITE_PATH_OUTSIDE_STORY_BIBLE', field, `只能写入 ${storyBibleDir}/：${path}`)]
  }
  return []
}

/**
 * 校验一个路径集合字段（数组形状、逐项路径、重复项）。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} field - 字段名（`read_set` / `write_set`）。
 * @param {string} storyBibleDir - 计划声明的 story-bible 目录名。
 * @param {string|undefined|null} [projectRoot] - 项目根。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function validatePathSet(plan, field, storyBibleDir, projectRoot = null) {
  const value = plan[field]
  if (!Array.isArray(value)) return [issue('PLAN_FIELD_INVALID', field, `${field} 必须是数组`)]
  /** @type {Array<Record<string, string>>} */
  const issues = []
  const seen = new Set()
  for (const item of value) {
    issues.push(...validatePath(item, field, field === 'write_set', storyBibleDir, projectRoot))
    if (typeof item === 'string') {
      const normalised = item.trim().replace(/\\/g, '/')
      if (seen.has(normalised)) {
        issues.push(issue('PLAN_PATH_DUPLICATE', field, `${field} 不能包含重复路径：${item}`))
      }
      seen.add(normalised)
    }
  }
  return issues
}

/**
 * 核对**来源前置条件**；返回失配清单（空表示作者依据的来源没有漂移）。
 *
 * 与 {@link verifyPreconditions} 的分工：
 *
 * - `preconditions` = 写集目标在计划生成时的内容（防"静默覆盖别人的改动"）；
 * - `source_preconditions` = 本次审阅读到的来源正文（防"依据已变还继续确认/执行"）。
 *
 * 计划里没有该字段时返回空清单（旧计划兼容）。只读。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} projectRoot - 项目根目录。
 * @returns {Array<Record<string, string>>} 失配清单（形状由 `p_phases.verify_fingerprints` 决定）。
 * @throws {Error} `p-phases.js` 或它的导出缺失时（接线故障）。
 */
export function verifySourcePreconditions(plan, projectRoot) {
  const fingerprints = plan?.source_preconditions
  if (!Array.isArray(fingerprints)) return []
  // 只有确实要核对指纹时才解析 `p-phases.js`：兄弟模块尚未落盘时，"计划里没有来源
  // 前置条件"这条路径不该抛模块缺失（源实现里 p_phases 一定存在，因此这条捷径不可观测）。
  const verifyFingerprints = pPhasesExport('verifyFingerprints', 'verify_fingerprints')
  return verifyFingerprints(fingerprints, String(projectRoot))
}

/**
 * 核对计划里的**来源快照**；返回失配清单。
 *
 * 与 {@link verifySourcePreconditions} 的区别：快照带选择规则，会**重新枚举**来源
 * 范围，所以能发现"审阅之后才新增/消失的来源"——只核旧清单的版本永远发现不了。
 * 计划里没有 `source_snapshot` 时退化为核对 `source_preconditions`。只读。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} projectRoot - 项目根目录。
 * @returns {Array<Record<string, string>>} 失配清单。
 * @throws {Error} `p-phases.js` 或它的导出缺失时（接线故障）。
 */
export function verifySourceSnapshot(plan, projectRoot) {
  const snapshot = plan?.source_snapshot
  if (isMapping(snapshot)) {
    // 同 {@link verifySourcePreconditions}：只在真的要处理快照时才解析兄弟模块。
    const snapshotEntries = pPhasesExport('snapshotEntries', 'snapshot_entries')
    if (pyTruthy(snapshotEntries(snapshot))) {
      const verifySnapshot = pPhasesExport('verifySnapshot', 'verify_snapshot')
      return verifySnapshot(snapshot, String(projectRoot))
    }
  }
  return verifySourcePreconditions(plan, projectRoot)
}

/**
 * **应用前检查**：结构、写集前置条件、来源前置条件与来源快照一次全查。
 *
 * 为什么需要一个统一入口：函数各自存在不等于"所有落盘路径都拦住了"。实测
 * `verifySourcePreconditions` 能发现已记录文件的变化，`validatePlan` 报 0 个问题、
 * `approvePlan` 照样返回 approved——沿用旧工作流的驱动者会漏查。
 *
 * 本函数是**只读**的：不访问网络、不写文件；它组合既有检查，不把
 * {@link validatePlan} 偷改成隐式访问文件系统的函数（那会改变既有调用方语义）。
 *
 * `projectRoot` 缺失时只做结构与批准摘要检查，并在 `root_required` 里如实标出——
 * 没有项目根就无从核对文件，不能假装已核对。
 * @param {unknown} plan - 变更计划。
 * @param {string|undefined|null} [projectRoot] - 项目根目录。
 * @returns {{ok: boolean, root_required: boolean, structural_issues: Array<Record<string, string>>,
 *   write_preconditions: Array<Record<string, string>>,
 *   source_preconditions: Array<Record<string, string>>,
 *   source_snapshot: Array<Record<string, string>>, approval: string|null}} 检查报告。
 */
export function preflightPlan(plan, projectRoot = null) {
  /** @type {Record<string, unknown>} */
  const report = {
    ok: true,
    root_required: projectRoot === null || projectRoot === undefined,
    structural_issues: [],
    write_preconditions: [],
    source_preconditions: [],
    source_snapshot: [],
    approval: null,
  }
  const invalidPlan = [{
    code: 'PLAN_INVALID', level: 'error', path: 'plan', message: '变更计划必须是 JSON 对象',
  }]
  if (projectRoot === null || projectRoot === undefined) {
    report.structural_issues = isMapping(plan)
      ? validatePlan(plan).map((item) => issueAsDict(item))
      : invalidPlan
    report.ok = false
    return report
  }

  const root = String(projectRoot)
  if (!isMapping(plan)) {
    report.structural_issues = invalidPlan
    report.ok = false
    return report
  }

  report.structural_issues = validatePlan(plan, { project_root: root })
    .map((item) => issueAsDict(item))
  report.write_preconditions = verifyPreconditions(plan, root)
  report.source_preconditions = verifySourcePreconditions(plan, root)
  report.source_snapshot = verifySourceSnapshot(plan, root)
  const approval = plan.approval
  report.approval = isMapping(approval) ? (approval.status ?? null) : null
  report.ok = !(
    report.structural_issues.length > 0
    || report.write_preconditions.length > 0
    || report.source_preconditions.length > 0
    || report.source_snapshot.length > 0
  )
  return report
}

/**
 * `source_preconditions` 存在时必须是 `{path, sha256, state}` 列表。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function validateSourcePreconditions(plan) {
  const fingerprints = plan.source_preconditions
  if (fingerprints === undefined || fingerprints === null) return []
  if (!Array.isArray(fingerprints)) {
    return [issue('PLAN_SOURCE_PRECONDITION_INVALID', 'source_preconditions',
      'source_preconditions 必须是数组')]
  }
  /** @type {Array<Record<string, string>>} */
  const issues = []
  fingerprints.forEach((item, index) => {
    if (!isMapping(item) || typeof item.path !== 'string' || item.path === '') {
      issues.push(issue('PLAN_SOURCE_PRECONDITION_INVALID', 'source_preconditions',
        `第 ${index + 1} 项必须是含 path 的对象`))
      return
    }
    if (typeof item.state !== 'string' || item.state === '') {
      issues.push(issue('PLAN_SOURCE_PRECONDITION_INVALID', 'source_preconditions',
        `第 ${index + 1} 项缺少 state`))
    }
    const digest = item.sha256
    if (typeof digest !== 'string') {
      issues.push(issue('PLAN_SOURCE_PRECONDITION_INVALID', 'source_preconditions',
        `第 ${index + 1} 项的 sha256 必须是字符串`))
    }
  })
  return issues
}

/**
 * `source_snapshot` 存在时必须是 `{version, selector, fingerprints[]}`。
 *
 * 校验与 Python 校验器其它部分保持同一套规则：状态白名单、64 位小写摘要、路径必须是
 * 项目根内的安全相对路径。Schema 与这里必须一致，否则"严格按 Schema 消费"的外部工具
 * 会拒绝运行时认为有效的计划。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function validateSourceSnapshot(plan) {
  const snapshot = plan.source_snapshot
  if (snapshot === undefined || snapshot === null) return []
  if (!isMapping(snapshot)) {
    return [issue('PLAN_SOURCE_SNAPSHOT_INVALID', 'source_snapshot', 'source_snapshot 必须是对象')]
  }
  /** @type {Array<Record<string, string>>} */
  const issues = []
  const version = snapshot.version
  if (!Number.isInteger(version) || typeof version === 'boolean' || version < 1) {
    issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', 'source_snapshot.version',
      `version 必须是正整数，实际 ${pyRepr(version)}`))
  }
  if (!isMapping(snapshot.selector)) {
    issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', 'source_snapshot.selector',
      'selector 必须是对象（记录来源清单是怎么枚举出来的）'))
  }
  const fingerprints = snapshot.fingerprints
  if (!Array.isArray(fingerprints)) {
    issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', 'source_snapshot.fingerprints',
      'fingerprints 必须是数组'))
    return issues
  }
  const seen = new Set()
  fingerprints.forEach((item, index) => {
    const where = `source_snapshot.fingerprints[${index}]`
    if (!isMapping(item)) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where, '每一项必须是对象'))
      return
    }
    const relative = item.path
    if (typeof relative !== 'string' || relative.trim() === '') {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where, '缺少非空 path'))
      return
    }
    const normalised = relative.trim().replace(/\\/g, '/')
    if (pythonIsAbsolute(normalised) || normalised.split('/').includes('..')) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where,
        `来源路径必须是项目根内的相对路径：${relative}`))
      return
    }
    if (seen.has(normalised)) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where, `来源路径重复：${relative}`))
    }
    seen.add(normalised)
    const state = item.state
    if (!SOURCE_STATES.includes(state)) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where,
        `state 必须是 ${SOURCE_STATES.join('、')} 之一，实际 ${pyRepr(state)}`))
    }
    const digest = item.sha256
    if (typeof digest !== 'string') {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where, 'sha256 必须是字符串'))
    } else if (digest !== '' && !isHexDigest(digest)) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where,
        `sha256 必须是 64 位小写十六进制摘要：${digest}`))
    } else if (state === 'file' && digest === '') {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', where, 'state 为 file 时必须有内容摘要'))
    }
  })
  const paths = snapshot.paths
  if (paths !== undefined && paths !== null) {
    if (!Array.isArray(paths) || paths.some((item) => typeof item !== 'string')) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', 'source_snapshot.paths',
        'paths 存在时必须是字符串数组'))
    } else if (!sameSortedStrings(paths, [...seen])) {
      issues.push(issue('PLAN_SOURCE_SNAPSHOT_INVALID', 'source_snapshot.paths',
        'paths 必须与 fingerprints 的路径集合一致'))
    }
  }
  return issues
}

/**
 * `sorted(a) == sorted(b)` 的等价判定（码点序多重集比较）。
 * @param {string[]} left - 左列表。
 * @param {string[]} right - 右列表。
 * @returns {boolean} 排序后是否相等。
 */
function sameSortedStrings(left, right) {
  const sortedLeft = [...left].sort(compareCodePoints)
  const sortedRight = [...right].sort(compareCodePoints)
  if (sortedLeft.length !== sortedRight.length) return false
  return sortedLeft.every((value, index) => value === sortedRight[index])
}

/**
 * 校验变更计划。
 *
 * `projectRoot` 可选：给了才做符号链接/Junction 越界检查（没有根就无从判断落点，
 * 不传时行为与旧版逐字节一致，旧调用方与旧计划不受影响）。
 *
 * **只读**（不访问文件系统）；返回诊断数组，从不抛异常。
 * @param {unknown} plan - 变更计划。
 * @param {{project_root?: unknown, projectRoot?: unknown}} [options] - 校验选项。
 * @returns {Array<Record<string, string>>} 诊断列表（空表示通过）。
 */
export function validatePlan(plan, options = {}) {
  if (!isMapping(plan)) {
    return [issue('PLAN_INVALID', 'plan', '变更计划必须是 JSON 对象')]
  }
  const projectRoot = option(options, 'projectRoot', 'project_root', null)
  /** @type {Array<Record<string, string>>} */
  const issues = []
  const missing = PLAN_FIELDS.filter(
    (field) => !(field in plan) && !OPTIONAL_PLAN_FIELDS.has(field),
  )
  for (const field of missing) {
    issues.push(issue('PLAN_FIELD_MISSING', field, `变更计划缺少字段：${field}`))
  }
  // Python 的 `!= 1` 对 `True` 与 `1.0` 都为假（`True == 1`），因此显式收 `true`。
  if (!(plan.version === 1 || plan.version === true)) {
    issues.push(issue('PLAN_VERSION_INVALID', 'version', '变更计划 version 必须为 1'))
  }
  if (!PLAN_MODES.has(plan.mode)) {
    issues.push(issue('PLAN_MODE_INVALID', 'mode', `不支持的变更计划模式：${pyRepr(plan.mode)}`))
  }
  if (!isMapping(plan.scope)) {
    issues.push(issue('PLAN_FIELD_INVALID', 'scope', 'scope 必须是对象'))
  }
  let storyBibleDir = storyBibleDirOf(plan)
  if (!isSafeRelativePath(storyBibleDir)) {
    issues.push(issue('PLAN_STORY_BIBLE_DIR_INVALID', 'scope.story_bible_dir',
      `story-bible 目录名必须是不含上跳的相对路径：${pyRepr(storyBibleDir)}`))
    storyBibleDir = DEFAULT_STORY_BIBLE_DIR
  }
  for (const field of PATH_FIELDS) {
    issues.push(...validatePathSet(plan, field, storyBibleDir, projectRoot))
  }
  if (!Array.isArray(plan.change_set)) {
    issues.push(issue('PLAN_FIELD_INVALID', 'change_set', 'change_set 必须是数组'))
  }
  if (plan.approval_required !== true) {
    issues.push(issue('PLAN_APPROVAL_REQUIRED', 'approval_required', '变更计划必须要求显式批准'))
  }
  const approval = plan.approval
  if (!isMapping(approval)
    || !['pending', 'approved', 'rejected'].includes(approval.status)) {
    issues.push(issue('PLAN_APPROVAL_INVALID', 'approval',
      'approval.status 必须是 pending、approved 或 rejected'))
  }
  if (!Array.isArray(plan.validation)) {
    issues.push(issue('PLAN_FIELD_INVALID', 'validation', 'validation 必须是数组'))
  }
  issues.push(...validateSourcePreconditions(plan))
  issues.push(...validateSourceSnapshot(plan))
  const currentDigest = planDigest(plan)
  const suppliedDigest = plan.plan_digest
  if (!isHexDigest(suppliedDigest)) {
    issues.push(issue('PLAN_DIGEST_INVALID', 'plan_digest',
      'plan_digest 必须是 64 位小写十六进制摘要'))
  } else if (suppliedDigest !== currentDigest) {
    issues.push(issue('PLAN_DIGEST_MISMATCH', 'plan_digest', '计划内容已变化，必须重新生成摘要'))
  }
  if (isMapping(approval) && approval.status === 'approved') {
    if (approval.approved_digest !== suppliedDigest) {
      issues.push(issue('PLAN_APPROVAL_DIGEST_MISMATCH', 'approval', '批准摘要与计划摘要不一致'))
    }
  }
  return issues
}

/**
 * 批准计划。`project_root` 可选，传了就一并做重解析点越界检查。
 *
 * 计划与批准之间同样隔着作者确认，这段时间里目录结构也可能被改动
 * （例如有人把 `story-bible/` 里某个目录换成了 junction），所以批准时值得再查一遍。
 *
 * 幂等：不改动入参副本以外的任何东西，返回值是新对象。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} confirmation - 作者确认的摘要（必须等于当前 `plan_digest`）。
 * @param {{project_root?: unknown, projectRoot?: unknown}} [options] - 校验选项。
 * @returns {Record<string, unknown>} 批准后的计划副本（`approval.status = "approved"`）。
 * @throws {PlanError} 计划未过门禁，或确认摘要不匹配时。
 */
export function approvePlan(plan, confirmation, options = {}) {
  const projectRoot = option(options, 'projectRoot', 'project_root', null)
  const issues = validatePlan(plan, { project_root: projectRoot })
  if (issues.length > 0) throw planError(issues)
  const currentDigest = planDigest(plan)
  if (confirmation !== currentDigest) {
    throw new PlanError('确认摘要与当前变更计划不匹配')
  }
  const approved = structuredClone(plan)
  approved.approval = {
    ...(isMapping(approved.approval) ? approved.approval : {}),
    status: 'approved',
    approved_digest: currentDigest,
  }
  return approved
}

/**
 * `{code, level, path, message}` 形状的纯对象（Python `Issue.__dict__` 的等价）；
 * `preflightPlan` 的结构诊断必须是可 JSON 序列化的对象，不能是 Issue 类实例。
 * @param {Record<string, string>} item - 诊断。
 * @returns {Record<string, string>} 纯对象。
 */
function issueAsDict(item) {
  return { code: item.code, level: item.level, path: item.path, message: item.message }
}

// 源实现的函数名是 snake_case；命令层与 handoff 层按源拼写 import 时也不能落空。
export {
  storyBibleDirOf as story_bible_dir_of,
  planDigest as plan_digest,
  fileSha256 as file_sha256,
  buildPreconditions as build_preconditions,
  verifyPreconditions as verify_preconditions,
  createPlan as create_plan,
  verifySourcePreconditions as verify_source_preconditions,
  verifySourceSnapshot as verify_source_snapshot,
  preflightPlan as preflight_plan,
  validatePlan as validate_plan,
  approvePlan as approve_plan,
}

/** 本模块的公开名字（camelCase 为主，snake_case 为源拼写别名）。 */
export const __ALL__ = Object.freeze([
  'PLAN_MODES', 'PLAN_FIELDS', 'OPTIONAL_PLAN_FIELDS', 'PATH_FIELDS',
  'FORBIDDEN_WRITE_PREFIXES', 'HEX_DIGEST_RE', 'DEFAULT_STORY_BIBLE_DIR', 'SOURCE_STATES',
  'PlanError', 'storyBibleDirOf', 'planDigest', 'fileSha256', 'buildPreconditions',
  'verifyPreconditions', 'createPlan', 'verifySourcePreconditions', 'verifySourceSnapshot',
  'preflightPlan', 'validatePlan', 'approvePlan',
  'story_bible_dir_of', 'plan_digest', 'file_sha256', 'build_preconditions',
  'verify_preconditions', 'create_plan', 'verify_source_preconditions',
  'verify_source_snapshot', 'preflight_plan', 'validate_plan', 'approve_plan',
])
