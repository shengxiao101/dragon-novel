/**
 * 按目标 ID 生成 Story Bible 的最小依赖上下文清单。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/context.py`。
 *
 * 契约要点：
 *
 * - 清单是**只读建议**：`read_only: true`、`forbidden_paths` 与 `permission_note` 一起说明
 *   "此清单只描述 Story Bible 内部的建议性读写边界，不具备授权能力"；
 * - 派生产物（`_exports/`）与来源归档（`_sources/`）、`_meta/` 不参与扫描：
 *   卡面没有 frontmatter，扫进来会变成 `CONTEXT_FM_MISSING`；
 * - 作者创作配置是**必需输入**：只把文件列进读集不能保证生成时真的用到它，
 *   因此显式加入必需文件并带上摘要，配置一变上下文包立即失配。
 *
 * 失败码：`CONTEXT_MODE_INVALID` / `ROOT_REPARSE` / `ROOT_MISSING` /
 * `CONTEXT_PATH_UNSAFE` / `CONTEXT_FILE_UNREADABLE` / `CONTEXT_<FM_*>` /
 * `CONTEXT_ID_DUPLICATE` / `CONTEXT_TARGET_MISSING` / `CONTEXT_DEPENDENCY_CYCLE` /
 * `CONTEXT_DEPENDENCY_MISSING`。
 *
 * @module story-bible/context
 */

import { readdirSync, statSync } from 'node:fs'
import { dirname, join, relative as pathRelative, resolve as pathResolve, sep } from 'node:path'

import { parseFrontmatter } from './contracts.js'
import { readSourceText } from './textcache.js'
import { AUTHORING_POLICY_PATH, loadProjectPolicy, policyDigest } from './authoring-policy.js'
import { issue, issueAsDict } from '../lib/diagnostics.js'
import { digestJson, sha256FileSync } from '../lib/hashing.js'
import { DERIVED_ROOT_PARTS, hasReparseComponent, isReparsePoint } from '../lib/paths.js'

/**
 * 允许的上下文模式。
 *
 * @type {ReadonlySet<string>}
 */
export const VALID_MODES = Object.freeze(new Set([
  'target',
  'consult',
  'bootstrap',
  'migration',
  'incremental-edit',
  'audit',
  'source-audit',
  'handoff',
  'innovation',
]))

/** 扫描时跳过的顶层目录（来源归档与元数据不是实体卡）。 */
const SKIPPED_TOP_LEVEL = new Set(['_sources', '_meta'])

/** 扫描时跳过的索引文件（它们不是按 ID 寻址的对象）。 */
const SKIPPED_NAMES = new Set(['索引.md', 'INDEX.md', '卷纲索引.md'])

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
 * Python `str.casefold()` 的近似（排序键用）。
 * @param {string} value - 文本。
 * @returns {string} 折叠后的文本。
 */
function casefold(value) {
  return String(value).toLowerCase()
}

/**
 * Python 字符串比较（码点序），用于 `sorted()` 的等价排序。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const ac = a[index].codePointAt(0)
    const bc = b[index].codePointAt(0)
    if (ac !== bc) return ac < bc ? -1 : 1
  }
  if (a.length === b.length) return 0
  return a.length < b.length ? -1 : 1
}

/**
 * 组合排序键 `(casefold, 原文)`，与源实现里 `key=lambda item: (...)` 的两级排序一致。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareFoldedThenRaw(left, right) {
  const byFold = compareCodePoints(casefold(left), casefold(right))
  return byFold !== 0 ? byFold : compareCodePoints(left, right)
}

/**
 * 是否为普通目录。
 * @param {string} path - 路径。
 * @returns {boolean} 是否目录。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 是否为普通文件。
 * @param {string} path - 路径。
 * @returns {boolean} 是否文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * `Path.rglob("*.md")` 的等价：递归收集 `.md` 文件（不跟随符号链接目录）。
 *
 * 匹配大小写不敏感，与 Windows 上 `pathlib` 的 `fnmatch` 语义一致（`*.md` 也匹配 `.MD`）。
 * @param {string} root - 扫描根目录。
 * @returns {string[]} 文件路径列表（未排序）。
 */
function rglobMarkdown(root) {
  /** @type {string[]} */
  const found = []
  const walk = (directory) => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      let directoryEntry = entry.isDirectory()
      if (entry.isSymbolicLink()) {
        // `rglob` 默认不跟随符号链接目录（`recurse_symlinks=False`）。
        directoryEntry = false
      }
      if (directoryEntry) {
        walk(path)
        continue
      }
      if (!entry.isFile()) continue
      if (!entry.name.toLowerCase().endsWith('.md')) continue
      found.push(path)
    }
  }
  walk(root)
  return found
}

/**
 * `path.relative_to(root).as_posix()`。
 * @param {string} root - 基准目录。
 * @param {string} path - 路径。
 * @returns {string} POSIX 形式的相对路径。
 */
function relativePosix(root, path) {
  return pathRelative(root, path).split(sep).join('/')
}

/**
 * 扫描 root 下的对象卡：定位、解析 frontmatter、按 `id` 建索引。
 *
 * 三类输入被明确排除而不是"读不到就算没有"：来源归档与元数据、派生产物、索引文件。
 * 符号链接 / Junction 与读不出来的文件各自报稳定码。
 *
 * @param {string} root - story-bible 根目录（已 resolve）。
 * @returns {{objects: Map<string, {path: string, metadata: Record<string, unknown>}>,
 *   issues: Array<Record<string, string>>}} 对象索引与诊断。
 */
export function collectObjects(root) {
  /** @type {Map<string, {path: string, metadata: Record<string, unknown>}>} */
  const objects = new Map()
  /** @type {Array<Record<string, string>>} */
  const issues = []
  const candidates = rglobMarkdown(root)
    .map((path) => relativePosix(root, path))
    .sort(compareFoldedThenRaw)
  for (const relative of candidates) {
    const path = join(root, ...relative.split('/'))
    const parts = relative.split('/')
    if (parts.length > 0 && SKIPPED_TOP_LEVEL.has(parts[0])) continue
    // 派生产物（_exports/）：卡面没有 frontmatter，扫进来会变成 CONTEXT_FM_MISSING。
    if (parts.length > 0 && DERIVED_ROOT_PARTS.has(parts[0])) continue
    if (SKIPPED_NAMES.has(parts[parts.length - 1])) continue
    if (hasReparseComponent(path, root)) {
      issues.push(issueAsDict(issue(
        'CONTEXT_PATH_UNSAFE', relative, '上下文对象包含符号链接或 Junction',
      )))
      continue
    }
    let metadata
    let parseIssues
    try {
      ;[metadata, parseIssues] = parseFrontmatter(readSourceText(path))
    } catch (error) {
      issues.push(issueAsDict(issue(
        'CONTEXT_FILE_UNREADABLE', relative,
        `无法读取上下文对象：${pythonExceptionText(error)}`,
      )))
      continue
    }
    if (parseIssues.length > 0) {
      for (const item of parseIssues) {
        issues.push(issueAsDict(issue(`CONTEXT_${item.code}`, relative, item.message)))
      }
      continue
    }
    const itemId = pyText(metadata.id === undefined ? '' : metadata.id)
    if (!itemId) continue
    if (objects.has(itemId)) {
      issues.push(issueAsDict(issue(
        'CONTEXT_ID_DUPLICATE', relative, `上下文对象 ID 重复：${itemId}`,
      )))
      continue
    }
    objects.set(itemId, { path, metadata })
  }
  return { objects, issues }
}

/**
 * 从 frontmatter 里取出 `_sources/` 来源引用（`#` 之后是锚点，不参与身份）。
 *
 * 只认 `source` 是字符串且以 `_sources/` 开头的写法；其余一律返回 `null`，
 * 不把"像来源的路径"当来源。
 * @param {Record<string, unknown>} metadata - frontmatter。
 * @returns {string|null} 来源相对路径，或 `null`。
 */
export function sourceReference(metadata) {
  let source = metadata?.source
  if (typeof source !== 'string') return null
  source = source.trim().replace(/\\/g, '/')
  if (source.startsWith('_sources/')) return source.split('#')[0]
  return null
}

/**
 * Python `str(exception)` 的近似：`<类名>: <消息>`（消息为空时只有类名）。
 * @param {unknown} error - 抛出的值。
 * @returns {string} 文本。
 */
function pythonExceptionText(error) {
  if (error === null || error === undefined) return 'None'
  const name = error?.name ?? error?.constructor?.name ?? 'Error'
  const message = typeof error?.message === 'string' ? error.message : String(error)
  return message === '' ? String(name) : `${name}: ${message}`
}

/**
 * 生成按目标 ID 的最小依赖上下文清单。
 *
 * 纯只读：不写任何文件，也不授予任何权限（`permission_note` 明确写了这一点）。
 * 幂等：同一份库内容与同一组参数产出的 `context_digest` 逐字节相同。
 *
 * @param {string} root - story-bible 根目录。
 * @param {string|null} [targetId] - 目标对象 ID；缺省时列出全部对象。
 * @param {string} [mode] - 上下文模式（见 {@link VALID_MODES}）。
 * @returns {Record<string, unknown>} 上下文包。
 */
export function buildContext(root, targetId = null, mode = 'target') {
  const rawRoot = String(root)
  const base = {
    version: 1,
    mode,
    target_id: targetId === undefined ? null : targetId,
    files: [],
    required_files: [],
    optional_files: [],
    issues: [],
    read_only: true,
    forbidden_paths: ['story-bible/_sources/'],
    permission_note: '此清单只描述 Story Bible 内部的建议性读写边界，不具备授权能力；执行器和宿主权限必须再次校验。',
  }
  if (!VALID_MODES.has(mode)) {
    base.issues = [issueAsDict(issue('CONTEXT_MODE_INVALID', mode, `不支持的上下文模式：${mode}`))]
    base.validation = { mode, passed: false, issue_count: 1 }
    return base
  }
  if (isReparsePoint(rawRoot) || hasReparseComponent(rawRoot, resolveParent(rawRoot))) {
    base.issues = [issueAsDict(issue(
      'ROOT_REPARSE', rawRoot, 'story-bible 路径不能包含符号链接或 Junction',
    ))]
    base.validation = { mode, passed: false, issue_count: 1 }
    return base
  }
  const resolvedRoot = pathResolve(rawRoot)
  if (!isDirectory(resolvedRoot)) {
    base.issues = [issueAsDict(issue('ROOT_MISSING', resolvedRoot, 'story-bible 目录不存在'))]
    base.validation = { mode, passed: false, issue_count: 1 }
    return base
  }

  const { objects, issues } = collectObjects(resolvedRoot)
  /** @type {Set<string>} */
  const selected = new Set()
  if (targetId) {
    if (!objects.has(targetId)) {
      issues.push(issueAsDict(issue(
        'CONTEXT_TARGET_MISSING', targetId, `目标 ID 不存在：${targetId}`,
      )))
    } else {
      /** @type {Set<string>} */
      const visiting = new Set()
      /**
       * 深度优先收集依赖闭包；环与缺失依赖各自报码，不阻断其余分支。
       * @param {string} itemId - 当前对象 ID。
       * @param {string[]} [trail] - 当前路径（用于环诊断）。
       * @returns {void}
       */
      const visit = (itemId, trail = []) => {
        if (visiting.has(itemId)) {
          const path = relativePosix(resolvedRoot, objects.get(itemId).path)
          issues.push(issueAsDict(issue(
            'CONTEXT_DEPENDENCY_CYCLE', path, `依赖形成环：${[...trail, itemId].join(' → ')}`,
          )))
          return
        }
        if (selected.has(itemId)) return
        visiting.add(itemId)
        const { path, metadata } = objects.get(itemId)
        let dependencies = metadata.depends_on === undefined ? [] : metadata.depends_on
        if (typeof dependencies === 'string') {
          dependencies = dependencies
            .replace(/^\[+/, '')
            .replace(/\]+$/, '')
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item !== '')
        }
        for (const raw of (Array.isArray(dependencies) ? dependencies : [])) {
          const dependency = String(raw).trim().replace(/^["']+/, '').replace(/["']+$/, '')
          if (!objects.has(dependency)) {
            issues.push(issueAsDict(issue(
              'CONTEXT_DEPENDENCY_MISSING', relativePosix(resolvedRoot, path),
              `依赖 ID 不存在：${dependency}`,
            )))
          } else {
            visit(dependency, [...trail, itemId])
          }
        }
        visiting.delete(itemId)
        selected.add(itemId)
      }
      visit(targetId)
    }
  } else {
    for (const itemId of objects.keys()) selected.add(itemId)
  }

  /** @type {Array<Record<string, unknown>>} */
  const files = []
  const selectedIds = [...selected].sort((left, right) => compareFoldedThenRaw(
    relativePosix(resolvedRoot, objects.get(left).path),
    relativePosix(resolvedRoot, objects.get(right).path),
  ))
  for (const itemId of selectedIds) {
    const { path, metadata } = objects.get(itemId)
    files.push({
      id: itemId,
      path: relativePosix(resolvedRoot, path),
      type: metadata.type === undefined ? '' : metadata.type,
      size: statSync(path).size,
      sha256: sha256FileSync(path),
    })
  }
  /** @type {string[]} */
  const requiredFiles = []
  for (const relative of ['索引.md', '_meta/契约.md']) {
    if (isFile(join(resolvedRoot, ...relative.split('/')))) requiredFiles.push(relative)
  }
  // 作者创作配置是**必需输入**，不是"列在 read_set 里就算了"：
  // 只把文件列进读集不能保证生成时真的用到它，所以这里显式加入必需文件并带上摘要。
  const [policyPayload, policyProblems] = loadProjectPolicy(resolvedRoot)
  /** @type {Record<string, unknown>} */
  const policyBlock = {
    path: AUTHORING_POLICY_PATH,
    present: policyPayload !== null,
    revision: null,
    status: null,
    enabled: null,
    digest: null,
    issues: [...policyProblems],
  }
  if (policyPayload !== null) {
    policyBlock.revision = policyPayload.revision === undefined ? null : policyPayload.revision
    policyBlock.status = policyPayload.status === undefined ? null : policyPayload.status
    policyBlock.enabled = policyPayload.enabled === undefined ? null : policyPayload.enabled
    policyBlock.digest = policyDigest(policyPayload)
    requiredFiles.push(AUTHORING_POLICY_PATH)
  } else {
    policyBlock.issues.push(
      '缺少权威创作配置：_meta/创作配置.json 不存在；'
      + '未决配置不能被读成『关闭』或『默认档』',
    )
  }
  for (const item of files) requiredFiles.push(item.path)

  const optionalSet = new Set()
  for (const itemId of [...selected].sort(compareCodePoints)) {
    const source = sourceReference(objects.get(itemId).metadata)
    if (source) optionalSet.add(source)
  }
  const optionalFiles = [...optionalSet].sort(compareFoldedThenRaw)

  base.files = files
  base.required_files = requiredFiles
  base.optional_files = optionalFiles
  base.authoring_policy = policyBlock
  base.issues = issues
  base.validation = { mode, passed: issues.length === 0, issue_count: issues.length }
  base.context_digest = digestJson({
    version: base.version,
    mode,
    target_id: base.target_id,
    files,
    required_files: requiredFiles,
    optional_files: optionalFiles,
    // 配置进摘要：配置一变，依赖它的上下文包立即失配。
    authoring_policy: policyBlock,
    issues: base.issues,
  })
  return base
}

/**
 * `Path(root).parent`（不解析符号链接）。
 * @param {string} path - 路径。
 * @returns {string} 父目录。
 */
function resolveParent(path) {
  return dirname(String(path))
}

/** 源实现函数名的 snake_case 别名（跨分区调用方按源拼写 import 时不落空）。 */
export {
  buildContext as build_context,
  collectObjects as _objects,
  sourceReference as _source_reference,
}

/** 本模块的公开名字（camelCase 为主，snake_case 为源拼写别名）。 */
export const __ALL__ = Object.freeze([
  'VALID_MODES', 'buildContext', 'collectObjects', 'sourceReference',
  'build_context', '_objects', '_source_reference',
])