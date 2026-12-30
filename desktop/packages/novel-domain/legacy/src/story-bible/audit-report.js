/**
 * Unified audit report: merge every audit layer into one readable, comparable,
 * archival result.
 *
 * What the unification buys over "run several scripts and line the outputs up":
 *
 * 1. **A single entry point** - the structural layer (`validation.validate`), the
 *    narrative layer (`narrative.audit`), the volume layer
 *    (`volume_audit.auditVolume`) and the contract layer
 *    (`contract_audit.auditContract`) run in one call and merge into one report;
 * 2. **Severity and release threshold** - `error` / `warning` / `advisory` /
 *    `info`, defaulting to `fail_on: 'error'`, with three exit codes (0 pass,
 *    1 threshold reached, 2 unusable input);
 * 3. **Locatable and actionable** - every finding carries a `locator` (the exact
 *    chapter or entry) and a `hint` (the smallest repair direction) instead of a
 *    bare "something is wrong";
 * 4. **Coverage declaration** - `coverage` states what was scanned, what was
 *    skipped and why: "found nothing" and "checked nothing" must be tellable
 *    apart;
 * 5. **Stable digest and baseline diff** - the report carries a deterministic
 *    `digest`, comparable against a baseline to yield new / fixed / unchanged.
 *
 * **Scope boundary (deliberate)**: the audit judges only structural, narrative,
 * and consistency evidence. It draws no conclusion about subject matter, content
 * trade-offs, or boundary decisions - the author confirms those and records them
 * in the boundary files the skill points at. The audit neither repeats nor
 * produces them, and `EXCLUDED_SCOPES` writes that declaration into the report.
 *
 * Port notes:
 *
 * - The Python module imported each layer *inside* the runner function. That
 *   laziness is load-bearing (a layer module is loaded only when its layer
 *   actually runs, and `contract_audit` is loaded twice from two call sites), so
 *   the port keeps it through `node:module`'s synchronous loader instead of
 *   static imports; see {@link dependencies}.
 * - `@scoped` (from `textcache.py`) becomes {@link scopedRunner}: the whole
 *   `buildReport` call runs inside one read scope, so a layer that re-reads the
 *   same `*.md` file does not hit the disk again. The scope only caches; it never
 *   changes what is read, so a missing scope degrades to plain reads.
 *
 * @module story-bible/audit-report
 */

import { readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve } from 'node:path'

import { LEVEL_ORDER } from '../lib/diagnostics.js'
import { digestJson } from '../lib/hashing.js'
import { DERIVED_ROOT_PARTS } from '../lib/paths.js'

/** Layer names the report can run, in report order. */
export const AUDIT_LAYERS = Object.freeze(['structure', 'narrative', 'volume', 'contract'])

/** Accepted `failOn` thresholds; `none` never blocks. */
export const FAIL_ON_CHOICES = Object.freeze(['error', 'warning', 'advisory', 'info', 'none'])

/**
 * Explicitly excluded scopes, worded neutrally so they repeat nothing from the
 * boundary files.
 */
export const EXCLUDED_SCOPES = Object.freeze([
  '题材与内容取舍由作者确认，审计不作判断',
  '正文与记忆的创作质量由创作侧流程负责，审计不评价',
  '本审计只输出结构性、叙事性与一致性证据，不产出内容合规结论',
])

/**
 * The smallest repair direction for each finding. Exact code matches win; codes
 * that only share a family fall back to {@link HINT_RULES}.
 * @type {Readonly<Record<string, string>>}
 */
export const HINTS = Object.freeze({
  ROOT_MISSING: '确认项目根目录，或先运行 bootstrap_story_bible.py 建库',
  ROOT_REPARSE: '把 story-bible 换成真实目录，不要用符号链接/Junction',
  INDEX_MISSING: '补建 索引.md，并按模板补齐必需章节',
  INDEX_CONTRACT_MISSING: '在 索引.md 中补齐缺失章节',
  LINK_BROKEN: '修正链接目标，或补建被引用的对象',
  ANCHOR_MISSING: '补上被引用的标题锚点，或改链到存在的条目',
  LINK_ESCAPE: '把链接目标改回项目根目录内的相对路径',
  LINK_TARGET_NOT_FILE: '目录链接以 / 结尾；文件链接不要带尾斜杠',
  FILE_ENCODING_INVALID: '以 UTF-8 重新保存该文件',
  FILE_UNREADABLE: '检查文件权限与占用后重试',
  ID_REGISTRY_DUPLICATE: '去掉重复登记，保留一条权威记录',
  ID_REGISTRY_INVALID: '把占位或非法 ID 换成正式对象 ID',
  SOURCE_MANIFEST_MISMATCH: '同步来源清单与对象 frontmatter 的 source 字段',
  SECONDARY_CARD_CONFIRMED_WITHOUT_COMPAT: '先跑 sync_secondary_cards.py 完成副卡兼容调整',
  PRIMARY_DEPENDS_ON_SECONDARY: '解开主卡对副卡的依赖，副卡只作素材',
  ACTIVATION_SCAN_SPAN_INERT: '删掉 activation 里的 scan_span，改在 ContextRequest.scan_span 上声明回看窗口',
  ALLOWED_POV_INVALID: '把 allowed_pov 写成 POV 角色 ID 的非空字符串数组，如 [CHAR-SULI]',
  ALLOWED_POV_ID_INVALID: '把 allowed_pov 里的非法 ID 换成已登记的 CHAR-* 对象 ID',
  PLAN_PATH_REPARSE: '移除路径上的符号链接/Junction，或把目标改到真实目录内',
})

/** Family fallbacks, applied in order; the first token contained in the code wins. */
export const HINT_RULES = Object.freeze([
  ['_CYCLE', '打断依赖环：明确唯一的权威上游对象'],
  ['DEPENDENCY', '修正 depends_on：补建缺失对象或去掉多余依赖'],
  ['FIELD_GAP', '按模板补齐缺失章节；确实不适用的字段在卡里显式标注'],
  ['_MISSING', '补齐缺失项后重跑本审计'],
  ['_INVALID', '修正取值格式后重跑本审计'],
  ['_DUPLICATE', '去掉重复项，保留一条权威记录'],
  ['_DRIFT', '按当前输入重新生成受影响的记录'],
  ['_UNEXPLAINED', '补上说明字段（原因或替代项）'],
  ['_UNREADABLE', '修复可读性后重跑本审计'],
  ['_UNSAFE', '改用项目根内的常规相对路径'],
])

/** Fallback hint for codes with no exact match and no family token. */
const GENERIC_HINT = '按证据定位并修复后重跑本审计'

/** Location of one finding inside a file, as `path#token`. */
const SECTION_RE = /[「『]([^」』]{2,40})[」』]|[“"]([^”"]{2,40})[”"]|【([^】]{2,40})】/

/** Scopes pruned from the coverage walk instead of reported. */
const PRUNED_ROOTS = new Set(['_meta', '_sources', ...DERIVED_ROOT_PARTS])

/**
 * Synchronous loader used for the lazily imported layer modules.
 * @see dependencies
 */
const requireFromHere = createRequire(import.meta.url)

/**
 * Cross-module dependencies, injected by tests only.
 *
 * The Python source imports each layer inside the runner that needs it and
 * imports `planning_stage` / `read_scope` at their call sites. JavaScript has no
 * function-level `import`, so the port resolves them through
 * `node:module`'s synchronous loader on first use and memoizes the result - the
 * same "load the layer only when the layer runs" behaviour. Every field stays
 * `null` in production; a test may set a field to a stand-in, exactly as the
 * Python tests monkey-patched `audit_report`'s collaborator functions.
 *
 * @type {{
 *   validate: ((root: string) => Iterable<object>)|null,
 *   auditNarrative: ((root: string) => Iterable<object>)|null,
 *   auditVolume: ((root: string, volumeId: string, options: {requireChapters: boolean}) => {issues?: Iterable<object>})|null,
 *   auditContract: ((root: string, volumeId: string) => {findings: Iterable<object>, coverage: {skipped?: string[]}})|null, *   planningStage: ((root: string, volumeId: string) => {stage: string, planning_complete?: boolean, planningComplete?: boolean, material_pending?: unknown[], materialPending?: unknown[]})|null,
 *   scopeWrapper: ((body: Function) => Function)|null|false,
 * }}
 */
export const dependencies = {
  validate: null,
  auditNarrative: null,
  auditVolume: null,
  auditContract: null,
  planningStage: null,
  scopeWrapper: null,
}

/**
 * Load one export from a sibling module, memoized per specifier and name.
 * @param {string} specifier - relative specifier, for example `./validation.js`.
 * @param {string} name - exported name.
 * @returns {unknown} the export.
 * @throws {Error} when the module or the export is missing (a wiring failure, not a user error).
 */
function loadDependency(specifier, name) {
  const loaded = requireFromHere(specifier)
  const value = loaded?.[name]
  if (value === undefined) {
    throw new Error(`依赖缺少导出：${specifier} 的 ${name}`)
  }
  return value
}

/**
 * Load one export, tolerating absence.
 * @param {string} specifier - relative specifier.
 * @param {string} name - exported name.
 * @returns {unknown} the export, or `undefined` when module or export is absent.
 */
function loadOptionalDependency(specifier, name) {
  try {
    return loadDependency(specifier, name)
  } catch {
    return undefined
  }
}

/**
 * Resolve one collaborator, preferring a test override, then the memoized real
 * implementation.
 * @param {string} field - field of {@link dependencies} to fill.
 * @param {string} specifier - sibling module to load it from.
 * @param {string} name - exported name inside that module.
 * @returns {Function} the resolved collaborator.
 */
function collaborator(field, specifier, name) {
  if (!dependencies[field]) dependencies[field] = loadDependency(specifier, name)
  return dependencies[field]
}

/**
 * Run `body` inside one `textcache` read scope.
 *
 * The scope is a pure read-through cache: outside it every read hits the disk
 * with identical results. `textcache.js` exports the decorator form `scoped(fn)`
 * (the direct analogue of Python's `@scoped`), which is used here; when
 * `textcache.js` - or its `scoped` export - is not resolvable, `body` is returned
 * unwrapped, which is slower but observably identical.
 * @param {Function} body - the whole read-only operation.
 * @returns {Function} `body` wrapped in one read scope, or `body` itself.
 */
function scopedRunner(body) {
  if (dependencies.scopeWrapper === false) return body
  if (!dependencies.scopeWrapper) {
    const resolved = loadOptionalDependency('./textcache.js', 'scoped')
    dependencies.scopeWrapper = typeof resolved === 'function' ? resolved : false
  }
  return typeof dependencies.scopeWrapper === 'function' ? dependencies.scopeWrapper(body) : body
}

/**
 * Build the parameter error the Python code raised as `ValueError`.
 *
 * The Python message carries no stable code (the CLI adds `AUDIT_INVALID`), so
 * the message is kept character-for-character and the CLI's code is attached as
 * a property for programmatic callers.
 * @param {string} message - verbatim Chinese reason.
 * @returns {Error} a rejected-parameter error carrying `code: 'AUDIT_INVALID'`.
 */
function parameterError(message) {
  const failure = new Error(message)
  failure.code = 'AUDIT_INVALID'
  return failure
}

/**
 * Whether a layer selection counts as "provided" the way Python's truthiness did.
 * An empty array or set is falsy in Python, so it selects every layer.
 * @param {Iterable<string>|null|undefined} value - caller-provided layer selection.
 * @returns {boolean} true when the caller really narrowed the layers.
 */
function hasItems(value) {
  if (value === null || value === undefined) return false
  if (Array.isArray(value) || typeof value === 'string') return value.length > 0
  if (typeof value.size === 'number') return value.size > 0
  return true
}

/**
 * Convert a filesystem path to the POSIX spelling Python's `Path.as_posix()` produced.
 * @param {string} value - path.
 * @returns {string} path with `/` separators.
 */
function toPosix(value) {
  return String(value).replace(/\\/g, '/')
}

/**
 * Whether a path names an existing directory.
 * @param {string} target - path to inspect.
 * @returns {boolean} true for a directory.
 */
function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * Compare two strings the way Python orders them (code point, then length-wise).
 * @param {string} left - first string.
 * @param {string} right - second string.
 * @returns {number} negative, zero, or positive.
 */
function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Compare two equal-length arrays of strings lexicographically, as Python's
 * `sorted()` does for tuples.
 * @param {string[]} left - first tuple.
 * @param {string[]} right - second tuple.
 * @returns {number} negative, zero, or positive.
 */
function compareTuples(left, right) {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const order = compareStrings(String(left[index]), String(right[index]))
    if (order !== 0) return order
  }
  return left.length - right.length
}

/**
 * Give a finding a locatable anchor: the entry name quoted by the message when
 * there is one, otherwise the file path.
 * @param {string} path - file the finding belongs to.
 * @param {string} message - Chinese message.
 * @returns {string} `path#token`, the bare token, the path, or `（未知位置）`.
 */
export function locator(path, message) {
  const match = SECTION_RE.exec(String(message ?? ''))
  if (match) {
    const token = [match[1], match[2], match[3]].find((group) => group) ?? ''
    if (token) return path ? `${path}#${token}` : token
  }
  return path || '（未知位置）'
}

/**
 * Smallest repair direction for one diagnostic code.
 * @param {string} code - stable diagnostic code.
 * @returns {string} Chinese hint; never empty.
 */
export function hint(code) {
  const key = String(code ?? '')
  if (Object.prototype.hasOwnProperty.call(HINTS, key)) return HINTS[key]
  for (const [token, familyHint] of HINT_RULES) {
    if (key.includes(token)) return familyHint
  }
  return GENERIC_HINT
}

/**
 * One line of the report.
 * @typedef {object} Finding
 * @property {string} code - stable diagnostic code.
 * @property {string} level - one of `error`, `warning`, `advisory`, `info`.
 * @property {string} path - file the finding belongs to.
 * @property {string} locator - locatable anchor inside that file.
 * @property {string} message - Chinese explanation.
 * @property {string} hint - smallest repair direction.
 * @property {string} source - audit layer that produced it.
 */

/**
 * Build one finding, degrading an unknown level to `error`.
 * @param {string} code - stable diagnostic code.
 * @param {string} level - severity level.
 * @param {string} path - file the finding belongs to.
 * @param {string} message - Chinese explanation.
 * @param {string} source - audit layer name.
 * @returns {Finding} the finding.
 */
function finding(code, level, path, message, source) {
  const normalized = Object.prototype.hasOwnProperty.call(LEVEL_ORDER, level) ? level : 'error'
  return {
    code,
    level: normalized,
    path,
    locator: locator(path, message),
    message,
    hint: hint(code),
    source,
  }
}

/**
 * Convert one layered `Issue` into a report finding.
 * @param {object} item - issue with `code` / `level` / `path` / `message`.
 * @param {string} source - audit layer name.
 * @returns {Finding} the finding.
 */
function fromIssue(item, source) {
  return finding(
    String(item?.code ?? ''),
    String(item?.level ?? 'error'),
    String(item?.path ?? ''),
    String(item?.message ?? ''),
    source,
  )
}

/**
 * Structural layer: `validation.validate`.
 * @param {string} root - resolved story-bible root.
 * @returns {[Finding[], string|null]} findings and a skip reason, always `null`.
 */
function runStructure(root) {
  const validate = collaborator('validate', './validation.js', 'validate')
  return [[...validate(root)].map((item) => fromIssue(item, 'structure')), null]
}

/**
 * Narrative layer: `narrative.audit`.
 * @param {string} root - resolved story-bible root.
 * @returns {[Finding[], string|null]} findings and a skip reason, always `null`.
 */
function runNarrative(root) {
  const auditNarrative = collaborator('auditNarrative', './narrative.js', 'audit')
  return [[...auditNarrative(root)].map((item) => fromIssue(item, 'narrative')), null]
}

/**
 * Volume layer: `volume_audit.auditVolume` with `require_chapters=True`.
 * @param {string} root - resolved story-bible root.
 * @param {string} volumeId - volume token, for example `volume-01`.
 * @returns {[Finding[], string|null]} findings and the skip reason when the volume has not started.
 */
function runVolume(root, volumeId) {
  const volumeRoot = join(root, 'volumes', volumeId)
  if (!isDirectory(volumeRoot)) {
    return [[], `volumes/${volumeId}/ 不存在：本卷尚未开始，卷层审计跳过`]
  }
  const auditVolume = collaborator('auditVolume', './volume-audit.js', 'auditVolume')
  const result = auditVolume(root, volumeId, { requireChapters: true })
  const findings = [...(result?.issues ?? [])].map((item) =>
    finding(
      String(item?.code ?? ''),
      String(item?.level ?? 'error'),
      `volumes/${volumeId}/`,
      String(item?.message ?? ''),
      'volume',
    ),
  )
  return [findings, null]
}

/**
 * Contract layer: directory, role roster, authoring policy, secondary-card
 * adoption, import coverage, illustration evidence, handoff freshness.
 *
 * Unlike the other layers it checks **cross-object, cross-volume, cross-skill
 * contracts** rather than whether a single object is legal.
 * @param {string} root - resolved story-bible root.
 * @param {string} volumeId - volume token.
 * @returns {[Finding[], string|null]} findings, plus the joined skip reasons when
 *   the layer produced nothing at all.
 */
function runContract(root, volumeId) {
  const auditContract = collaborator('auditContract', './contract-audit.js', 'auditContract')
  const result = auditContract(root, volumeId)
  const findings = [...(result?.findings ?? [])].map((item) =>
    finding(
      String(item?.code ?? ''),
      String(item?.level ?? 'error'),
      String(item?.path ?? ''),
      String(item?.message ?? ''),
      'contract',
    ),
  )
  const skipped = result?.coverage?.skipped ?? []
  return [findings, skipped.length > 0 && findings.length === 0 ? skipped.join('；') : null]
}

/**
 * Which directories were scanned and how many files each held - "found nothing"
 * must stay tellable apart from "checked nothing".
 *
 * Counted with one directory walk: the earlier `rglob("*")` plus `is_dir()` cost
 * a `stat` for every entry in the tree and a `relative_to` for each one.
 * @param {string} root - resolved story-bible root.
 * @returns {{checked: {scope: string, files: number}[], skipped: string[]}} coverage declaration.
 */
export function coverage(root) {
  const counts = new Map()
  walkCoverage(root, root, counts)
  const checked = [...counts.keys()]
    .sort(compareStrings)
    .map((scope) => ({ scope, files: counts.get(scope) }))
  return { checked, skipped: [...EXCLUDED_SCOPES] }
}

/**
 * One directory of the coverage walk, pruning `_meta` / `_sources` / derived
 * artifact roots wholesale (including `_exports`).
 * @param {string} directory - directory to visit.
 * @param {string} root - resolved story-bible root the scope names are relative to.
 * @param {Map<string, number>} counts - accumulator, mutated in place.
 * @returns {void}
 */
function walkCoverage(directory, root, counts) {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return // An unreadable directory contributes nothing, as `os.walk` skipping it did.
  }
  const directories = []
  const filenames = []
  for (const entry of entries) {
    if (entry.isDirectory()) directories.push(entry.name)
    else filenames.push(entry.name)
  }
  const relativePath = relative(root, directory)
  const top = relativePath === '' || relativePath === '.' ? '' : relativePath.split(/[\\/]/)[0]
  if (PRUNED_ROOTS.has(top)) return
  for (const name of filenames) {
    const scope = top || name
    counts.set(scope, (counts.get(scope) ?? 0) + 1)
  }
  for (const name of directories) walkCoverage(join(directory, name), root, counts)
}

/**
 * Count findings per level, plus the total.
 * @param {Iterable<object>} findings - findings to count.
 * @returns {{error: number, warning: number, advisory: number, info: number, total: number}} summary.
 */
export function summarize(findings) {
  const summary = { error: 0, warning: 0, advisory: 0, info: 0 }
  let total = 0
  for (const item of findings) {
    const level = String(item?.level || 'error')
    summary[Object.prototype.hasOwnProperty.call(summary, level) ? level : 'error'] += 1
    total += 1
  }
  summary.total = total
  return summary
}

/**
 * Order findings by severity, then source, path, code, locator and message so two
 * runs over the same input always print the same list.
 * @param {Iterable<Finding>} findings - findings to sort.
 * @returns {Finding[]} a new sorted array.
 */
function sortFindings(findings) {
  return [...findings].sort((left, right) => {
    const byLevel = (LEVEL_ORDER[left.level] ?? 0) - (LEVEL_ORDER[right.level] ?? 0)
    if (byLevel !== 0) return byLevel
    return (
      compareStrings(left.source, right.source) ||
      compareStrings(left.path.toLowerCase(), right.path.toLowerCase()) ||
      compareStrings(left.code, right.code) ||
      compareStrings(left.locator, right.locator) ||
      compareStrings(left.message, right.message)
    )
  })
}

/**
 * Run the selected layers and merge them into one unified audit report.
 *
 * Read-only: nothing is written, and no clock or random source is consulted.
 * @param {string} root - project root or story-bible directory.
 * @param {{volumeId?: string, layers?: Iterable<string>|null, failOn?: string}} [options] - run options.
 * @param {string} [options.volumeId] - volume token, defaults to `volume-01`.
 * @param {Iterable<string>|null} [options.layers] - layers to run; falsy runs every layer.
 * @param {string} [options.failOn] - release threshold, one of {@link FAIL_ON_CHOICES}.
 * @returns {object} the report (see the module docs for its fields); `digest` is stable across runs.
 * @throws {Error} with `code: 'AUDIT_INVALID'` when a layer name or the threshold is unknown;
 *   the message is identical to the Python `ValueError`.
 */
export function buildReport(root, options = {}) {
  const { volumeId = 'volume-01', layers = null, failOn = 'error' } = options
  return scopedRunner(buildReportUnscoped)(root, volumeId, layers, failOn)
}

/**
 * Body of {@link buildReport}, already inside the read scope.
 * @param {string} root - project root or story-bible directory.
 * @param {string} volumeId - volume token.
 * @param {Iterable<string>|null} layers - layer selection.
 * @param {string} failOn - release threshold.
 * @returns {object} the report.
 */
function buildReportUnscoped(root, volumeId, layers, failOn) {
  const base = resolve(root)
  const selected = hasItems(layers) ? [...layers] : [...AUDIT_LAYERS]
  const unknown = selected.filter((name) => !AUDIT_LAYERS.includes(name))
  if (unknown.length > 0) throw parameterError(`未知审计层：${unknown.join('、')}`)
  if (!FAIL_ON_CHOICES.includes(failOn)) {
    throw parameterError(`fail_on 必须是 ${FAIL_ON_CHOICES.join('、')}`)
  }

  const runners = {
    structure: () => runStructure(base),
    narrative: () => runNarrative(base),
    volume: () => runVolume(base, volumeId),
    contract: () => runContract(base, volumeId),
  }

  const findings = []
  const layerState = []
  for (const name of selected) {
    const [produced, skippedReason] = runners[name]()
    findings.push(...produced)
    layerState.push({
      name,
      status: skippedReason ? 'skipped' : 'ran',
      reason: skippedReason ?? null,
      findings: produced.length,
    })
  }

  const sorted = sortFindings(findings)
  const summary = summarize(sorted)
  const thresholdRank = Object.prototype.hasOwnProperty.call(LEVEL_ORDER, failOn)
    ? LEVEL_ORDER[failOn]
    : -1
  const blocking = failOn !== 'none'
    ? sorted.filter((item) => (LEVEL_ORDER[item.level] ?? 0) <= thresholdRank)
    : []

  // Three outcomes stay separate (plan step 10 item 4): "planning is done but
  // material is not" and "there are still blocking errors" call for completely
  // different work, and collapsing them into "failed" sends people to fix the
  // wrong thing.
  // `contract_audit.planningStage` returns the source's snake_case fields; the
  // camelCase spelling is accepted too so a ported caller can never lose the two
  // flags silently.
  const stage = collaborator('planningStage', './contract-audit.js', 'planningStage')(base, volumeId)
  const materialPending = stage.material_pending ?? stage.materialPending ?? []

  const report = {
    version: 1,
    mode: 'unified-audit',
    root: toPosix(base),
    layers: layerState,
    coverage: coverage(base),
    summary,
    findings: sorted,
    excluded_scopes: [...EXCLUDED_SCOPES],
    fail_on: failOn,
    blocking_count: blocking.length,
    passed: blocking.length === 0,
    exit_code: blocking.length === 0 ? 0 : 1,
    planning_stage: stage.stage,
    planning_complete: stage.planning_complete ?? stage.planningComplete,
    material_pending_count: materialPending.length,
  }
  report.digest = reportDigest(report)
  return report
}

/**
 * Report digest: covers only *what was found*, never when or in which order the
 * run happened.
 * @param {object} report - a report from {@link buildReport}.
 * @returns {string} lowercase hex SHA-256 of the canonical finding summary.
 */
export function reportDigest(report) {
  const payload = {
    mode: report?.mode ?? null,
    findings: [...(report?.findings ?? [])]
      .map((item) => [item.code, item.level, item.path, item.locator, item.message])
      .sort(compareTuples),
    excluded_scopes: [...(report?.excluded_scopes ?? [])],
    planning_stage: report?.planning_stage ?? null,
  }
  return digestJson(payload)
}

/**
 * Stable identity of one finding, used to diff two reports.
 * @param {object} item - finding.
 * @returns {string} `code|path|locator|message`.
 */
export function findingKey(item) {
  return [
    String(item?.code ?? ''),
    String(item?.path ?? ''),
    String(item?.locator ?? ''),
    String(item?.message ?? ''),
  ].join('|')
}

/**
 * Compare the current report against a baseline, yielding the new / fixed /
 * unchanged groups (a set difference over {@link findingKey}).
 * @param {object} current - report from {@link buildReport}.
 * @param {object} baseline - earlier report.
 * @returns {{baseline_digest: string|null, current_digest: string|null, unchanged: string[],
 *   new: object[], fixed: object[]}} the diff.
 */
export function compareReports(current, baseline) {
  const now = new Map()
  for (const item of current?.findings ?? []) now.set(findingKey(item), item)
  const before = new Map()
  for (const item of baseline?.findings ?? []) before.set(findingKey(item), item)
  const nowKeys = [...now.keys()]
  const beforeKeys = [...before.keys()]
  const unchanged = nowKeys.filter((key) => before.has(key)).sort(compareStrings)
  const added = nowKeys.filter((key) => !before.has(key)).sort(compareStrings)
  const removed = beforeKeys.filter((key) => !now.has(key)).sort(compareStrings)
  return {
    baseline_digest: baseline?.digest ?? null,
    current_digest: current?.digest ?? null,
    unchanged,
    new: added.map((key) => now.get(key)),
    fixed: removed.map((key) => before.get(key)),
  }
}

/**
 * Human-readable rendering: verdict, coverage, every finding with its locator and
 * repair direction, then the scope-exclusion declaration.
 * @param {object} report - report from {@link buildReport}.
 * @returns {string} report text with `\n` line endings and no trailing newline.
 */
export function renderText(report) {
  const lines = []
  const summary = report?.summary ?? {}
  const verdict = report?.passed ? '通过' : '未通过'
  lines.push(
    `统一审计：${verdict}（放行阈值 fail-on ${report?.fail_on}）`
      + `｜错误 ${summary.error ?? 0}｜警告 ${summary.warning ?? 0}`
      + `｜建议 ${summary.advisory ?? 0}｜合计 ${summary.total ?? 0}`,
  )
  for (const layer of report?.layers ?? []) {
    if (layer.status === 'skipped') {
      lines.push(`- 层 ${layer.name}：跳过（${layer.reason}）`)
    } else {
      lines.push(`- 层 ${layer.name}：已跑，发现 ${layer.findings} 条`)
    }
  }
  const scanned = report?.coverage?.checked ?? []
  if (scanned.length > 0) {
    lines.push(`已扫：${scanned.map((item) => `${item.scope}(${item.files})`).join('、')}`)
  }
  for (const item of report?.findings ?? []) {
    lines.push(`${item.code} [${item.level}] ${item.locator}: ${item.message}`)
    lines.push(`    修复方向：${item.hint}`)
  }
  lines.push('范围排除：')
  for (const item of report?.excluded_scopes ?? []) {
    lines.push(`- ${item}`)
  }
  lines.push(`报告摘要：${report?.digest ?? ''}`)
  return lines.join('\n')
}

/**
 * JSON-serializable view of a report.
 *
 * The report is already plain data; the copy protects the caller from mutating
 * the original, as the Python `copy.deepcopy` did.
 * @param {object} report - report from {@link buildReport}.
 * @returns {object} an independent deep copy.
 */
export function publicReport(report) {
  return structuredClone({ ...report })
}
