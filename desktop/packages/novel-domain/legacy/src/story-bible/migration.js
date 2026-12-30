/**
 * 为旧设定资料生成确定性的只读迁移计划，并在作者确认后执行归档。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/migration.py`。
 *
 * 这个模块是**两个命令**的算法主体（`commands/plan-migration.js` 与
 * `commands/apply-migration.js`），因此导出 `buildPlan` / `safeBuildPlan` / `applyPlan`：
 *
 * - `buildPlan` 只读：扫出候选来源、算摘要、报冲突，**不写任何文件**；
 * - `safeBuildPlan` 在计划之外给出退出码（`2` = `ROOT_MISSING`，`1` = 其它问题，`0` = 干净）；
 * - `applyPlan` 要显式 `execute` + 匹配的 `confirm` 摘要才写盘，且写盘前后都复核来源摘要。
 *
 * 与源实现的差异（必须知道）：
 *
 * - `Path.rglob("*")` 在 Python 3.13+ 默认不跟随目录符号链接，这里同样只递归真实目录；
 *   链接条目本身仍会被扫到并标 `symlink: true`。
 * - Python 的 `pathlib.Path.glob` 在 Windows 上大小写不敏感，这里按 `toLowerCase()`
 *   比较扩展名与排除目录名，语义相同；同名大小写并列时的次序取"稳定排序 + 原文比较"，
 *   而 Python 保留目录枚举次序（同一目录下不可能出现仅大小写不同的两个文件）。
 * - `loadPlan` 的失败文案把底层异常插值进 `无法读取迁移计划：…`。Python 抛
 *   `JSONDecodeError`/`OSError`，JS 抛 `JsonSyntaxError`/`Error`，**两边的异常自述文本
 *   不同**（前缀中文部分逐字一致）。
 *
 * @module story-bible/migration
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { basename, dirname, join, resolve, win32 as winPath } from 'node:path'

import { digestJson, sha256FileSync as sha256 } from '../lib/hashing.js'
import {
  DERIVED_ROOT_PARTS,
  hasReparseComponent,
  isReparsePoint,
  isSafeRelativePath,
} from '../lib/paths.js'
import { writeManifest } from './sources.js'

/** 扫描来源时整体跳过的目录名（含派生产物目录）。 */
export const EXCLUDED_DIRS = new Set([
  '.git', '.codex', '.agents', 'story-bible',
  'novel-setting-skill', 'novel-maker-skill', 'docs', 'node_modules', 'dist',
  'build', '__pycache__', '.venv', 'venv', '_sources', 'archives',
  'archive', 'backups', 'backup',
  ...DERIVED_ROOT_PARTS,
])

/** 可归档的来源扩展名（小写）。 */
export const SOURCE_SUFFIXES = new Set(['.txt', '.md', '.markdown'])

/** 排除目录名的大小写折叠集合（Windows 上 `glob` 也是大小写不敏感的）。 */
export const EXCLUDED_DIRS_CASEFOLD = new Set(
  [...EXCLUDED_DIRS].map((item) => item.toLowerCase()),
)

/** 来源清单相对 story-bible 的路径（拒绝覆盖时的报错对象）。 */
const MANIFEST_PARTS = ['_meta', '来源清单.json']

/** 归档目录名（挂在 `<story-bible>/` 下）。 */
const SOURCES_DIRNAME = '_sources'

/**
 * 迁移未通过门禁时抛出。
 *
 * 源实现是裸 `Exception` 子类（`class MigrationError(Exception)`），**不带诊断码前缀**，
 * 因此这里也不继承 `NovelError`：`message` 就是那句中文，逐字保留。
 */
export class MigrationError extends Error {
  /**
   * @param {string} message - 中文原因（逐字保留源实现文案）。
   */
  constructor(message) {
    super(message)
    this.name = 'MigrationError'
  }
}

/**
 * `Path.suffix` 的等价实现（Python 只在 `0 < i < len(name) - 1` 时认扩展名）。
 * @param {string} name - 文件名的最后一段。
 * @returns {string} 扩展名（含点），没有则空串。
 */
function pySuffix(name) {
  const index = name.lastIndexOf('.')
  if (index > 0 && index < name.length - 1) return name.slice(index)
  return ''
}

/**
 * 是否是普通文件（`Path.is_file()`：跟随链接）。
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
 * 是否是目录（`Path.is_dir()`：跟随链接）。
 * @param {string} target - 路径。
 * @returns {boolean} 是否为目录。
 */
function isDir(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * `left` 是否落在 `right` 内（或就是它）。
 * @param {string} left - 候选路径。
 * @param {string} right - 边界路径。
 * @returns {boolean} 是否包含。
 */
function isInsidePath(left, right) {
  const relative = winPath.relative(right, left)
  if (relative === '') return true
  if (winPath.isAbsolute(relative)) return false
  return relative.split(winPath.sep)[0] !== '..'
}

/**
 * POSIX 形式的相对路径（`Path.relative_to(...).as_posix()`）。
 * @param {string} target - 目标路径。
 * @param {string} root - 根路径。
 * @returns {string} `/` 分隔的相对路径。
 */
function posixRelative(target, root) {
  return winPath.relative(root, target).split(winPath.sep).join('/')
}

/**
 * `Path.as_posix()` 的等价实现（用于绝对路径的展示）。
 * @param {string} target - 路径。
 * @returns {string} `/` 分隔的路径。
 */
function posixPath(target) {
  return String(target).split(winPath.sep).join('/')
}

/**
 * 先按大小写折叠序比较（`key=...casefold()` 的等价）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareFolded(left, right) {
  const leftFolded = left.toLowerCase()
  const rightFolded = right.toLowerCase()
  if (leftFolded < rightFolded) return -1
  if (leftFolded > rightFolded) return 1
  return 0
}

/**
 * 先按大小写折叠序、再按原文比较（稳定排序下的确定性次序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareFoldedThenPlain(left, right) {
  const folded = compareFolded(left, right)
  if (folded !== 0) return folded
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 逐条产出 `root` 下的所有条目（等价 `Path.rglob("*")`）。
 *
 * 目录递归**不跟随符号链接**；扫描失败的目录静默跳过（Python 的 `_ignore_error` 行为）。
 * @param {string} root - 根目录。
 * @returns {Generator<string>} 每个条目的绝对路径。
 */
function* walkAll(root) {
  /** @type {string[]} */
  const stack = [root]
  while (stack.length > 0) {
    const current = /** @type {string} */ (stack.pop())
    /** @type {import('node:fs').Dirent[]} */
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const absolute = join(current, entry.name)
      yield absolute
      if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(absolute)
    }
  }
}

/**
 * 是否是候选来源（扩展名、普通文件、未被排除、且真实路径仍在根内）。
 * @param {string} absolute - 绝对路径。
 * @param {string} root - 已解析的项目根。
 * @param {string} realRoot - 项目根的真实路径。
 * @returns {boolean} 是否为候选来源。
 */
function isCandidate(absolute, root, realRoot) {
  if (!SOURCE_SUFFIXES.has(pySuffix(basename(absolute)).toLowerCase())) return false
  if (!isFile(absolute)) return false
  const relative = posixRelative(absolute, root)
  if (relative.split('/').some((part) => EXCLUDED_DIRS_CASEFOLD.has(part.toLowerCase()))) {
    return false
  }
  try {
    if (!isInsidePath(realpathSync(absolute), realRoot)) return false
  } catch {
    return false
  }
  return true
}

/**
 * 来源在归档区里的目标相对路径。
 * @param {string} relative - 来源相对项目根的 POSIX 路径。
 * @param {string} storyBible - 目标 Story Bible 目录名。
 * @returns {string} 目标相对路径（`<story-bible>/_sources/<相对路径>`）。
 */
function targetFor(relative, storyBible) {
  return `${storyBible}/${SOURCES_DIRNAME}/${relative}`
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
 * Python `str()` 的等价文本（用于计划字段回显）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python 真值判定（`[]` / `{}` / `""` / `0` 都是假）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为真。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * 异常文本（Python `str(exc)` 的位置）。
 * @param {unknown} error - 抛出值。
 * @returns {string} 文本。
 */
function errorMessageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 非严格解析路径（Python `Path.resolve()` 默认 `strict=False`）。
 * @param {string} target - 路径。
 * @returns {string} 真实路径，不存在时退回绝对路径。
 */
function resolveMaybe(target) {
  try {
    return realpathSync(target)
  } catch {
    return resolve(target)
  }
}

/**
 * 生成只读迁移计划（不写任何文件）。
 *
 * 计划是**确定性**的：候选来源按 `(大小写折叠相对路径, 相对路径)` 排序，冲突分组按
 * 组内首项的大小写折叠序排序；`plan_digest` 覆盖除自身以外的全部字段。
 *
 * `storyBible` 不是安全相对路径、或项目根不存在时**不抛异常**，而是返回一份
 * `safe_to_execute: false` 的计划并带上 `STORY_BIBLE_PATH_INVALID` / `ROOT_MISSING`。
 * @param {string} root - 项目根目录（会被 `resolve`）。
 * @param {string} [storyBible] - 目标 Story Bible 目录名，默认 `story-bible`。
 * @returns {Record<string, any>} 迁移计划。
 */
export function buildPlan(root, storyBible = 'story-bible') {
  const base = resolve(root)
  if (!isSafeRelativePath(storyBible)) {
    const plan = {
      version: 1,
      plan_version: 2,
      root: posixPath(base),
      story_bible: storyBible,
      files: [],
      collisions: [],
      write_required: false,
      safe_to_execute: false,
      issues: [{
        code: 'STORY_BIBLE_PATH_INVALID',
        path: storyBible,
        message: '目标 Story Bible 必须是项目根目录内的相对路径',
      }],
      notes: [],
    }
    plan.plan_digest = digestJson(plan)
    return plan
  }
  if (!existsSync(base) || !isDir(base)) {
    const plan = {
      version: 1,
      plan_version: 2,
      root: posixPath(base),
      story_bible: storyBible,
      files: [],
      collisions: [],
      write_required: false,
      safe_to_execute: false,
      issues: [{
        code: 'ROOT_MISSING',
        path: posixPath(base),
        message: '项目根目录不存在',
      }],
      notes: [],
    }
    plan.plan_digest = digestJson(plan)
    return plan
  }

  const realRoot = realpathSync(base)
  /** @type {string[]} */
  const candidates = []
  for (const absolute of walkAll(base)) {
    if (isCandidate(absolute, base, realRoot)) candidates.push(absolute)
  }
  candidates.sort((left, right) => compareFoldedThenPlain(
    posixRelative(left, base), posixRelative(right, base),
  ))

  /** @type {Array<Record<string, any>>} */
  const files = []
  for (const absolute of candidates) {
    const relative = posixRelative(absolute, base)
    const target = targetFor(relative, storyBible)
    const size = statSync(absolute).size
    const suffix = pySuffix(basename(absolute)).toLowerCase()
    files.push({
      source: relative,
      target,
      size,
      sha256: sha256(absolute),
      empty: size === 0,
      kind: suffix === '.md' || suffix === '.markdown' ? 'markdown' : 'text',
      symlink: lstatSync(absolute).isSymbolicLink(),
      target_exists: existsSync(join(base, target)),
    })
  }

  /** @type {Map<string, string[]>} */
  const collisions = new Map()
  for (const item of files) {
    const key = item.target.toLowerCase()
    const bucket = collisions.get(key)
    if (bucket === undefined) collisions.set(key, [item.source])
    else bucket.push(item.source)
  }
  const collisionGroups = [...collisions.values()]
    .filter((sources) => sources.length > 1)
    .sort((left, right) => compareFolded(left[0], right[0]))

  /** @type {Array<{code: string, path: string, message: string}>} */
  const issues = []
  for (const item of files) {
    if (item.target_exists) {
      issues.push({
        code: 'TARGET_COLLISION', path: item.target, message: '目标已存在，禁止覆盖',
      })
    }
  }
  for (const group of collisionGroups) {
    issues.push({
      code: 'TARGET_COLLISION', path: group.join('、'), message: '多个来源映射到同一目标',
    })
  }
  for (const item of files) {
    if (item.symlink) {
      issues.push({
        code: 'SOURCE_SYMLINK',
        path: item.source,
        message: '符号链接来源必须人工确认后才能归档',
      })
    }
  }

  const plan = {
    version: 1,
    plan_version: 2,
    root: posixPath(base),
    story_bible: storyBible,
    files,
    collisions: collisionGroups,
    write_required: files.length > 0,
    safe_to_execute: issues.length === 0,
    issues,
    notes: [
      '此计划是只读产物；执行归档前必须由用户确认。',
      '目标冲突、符号链接和路径漂移不得静默处理。',
      '空文件只归档证据，不得据此补写设定。',
    ],
  }
  plan.plan_digest = digestJson(plan)
  return plan
}

/**
 * `buildPlan` 加退出码（与源脚本 `plan_migration.py` 的退出码一致）。
 *
 * 顺序：只要出现 `ROOT_MISSING` 就是 `2`（根都不存在时"计划有问题"没有意义）；
 * 否则有计划问题给 `1`，干净给 `0`。
 * @param {string} root - 项目根目录。
 * @param {string} [storyBible] - 目标 Story Bible 目录名。
 * @returns {[Record<string, any>, number]} 计划与退出码。
 */
export function safeBuildPlan(root, storyBible = 'story-bible') {
  const plan = buildPlan(root, storyBible)
  const issues = Array.isArray(plan.issues) ? plan.issues : []
  if (issues.some((item) => item.code === 'ROOT_MISSING')) return [plan, 2]
  return [plan, issues.length > 0 ? 1 : 0]
}

/**
 * 读迁移计划 JSON；读不到、不是对象、或缺少 `files` 数组时抛 {@link MigrationError}。
 *
 * 解码等价 `utf-8-sig`（带 BOM 时剥掉）。
 * @param {string} planPath - 计划文件路径。
 * @returns {Record<string, any>} 计划对象。
 * @throws {MigrationError} 任一失败时（文案前缀逐字保留）。
 */
function loadPlan(planPath) {
  let text
  try {
    text = readFileSync(planPath, 'utf8')
  } catch (error) {
    throw new MigrationError(`无法读取迁移计划：${errorMessageOf(error)}`)
  }
  let payload
  try {
    payload = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch (error) {
    throw new MigrationError(`无法读取迁移计划：${errorMessageOf(error)}`)
  }
  if (!isMapping(payload) || !Array.isArray(payload.files)) {
    throw new MigrationError('迁移计划必须是包含 files 数组的对象')
  }
  return payload
}

/**
 * 复核计划仍是当前状态：确认摘要匹配、`plan_version=2`、无未解决问题、且**重新规划**
 * 得到的摘要与计划一致（源文件漂移检测）。
 * @param {Record<string, any>} plan - 计划。
 * @param {string} confirm - 作者确认的摘要。
 * @returns {[string, string]} `[已解析的项目根, story-bible 目录名]`。
 * @throws {MigrationError} 任一门槛不通过时（文案逐字保留）。
 */
function assertPlanCurrent(plan, confirm) {
  const expected = pyStr(Object.hasOwn(plan, 'plan_digest') ? plan.plan_digest : '')
  if (expected === '' || confirm !== expected) {
    throw new MigrationError('确认摘要与迁移计划不匹配')
  }
  if (plan.plan_version !== 2) {
    throw new MigrationError('只允许执行 plan_version=2 的迁移计划')
  }
  if (!plan.safe_to_execute || pyTruthy(plan.issues)) {
    throw new MigrationError('迁移计划存在未解决问题，拒绝执行')
  }
  const root = resolve(pyStr(plan.root ?? ''))
  const storyBible = pyStr(plan.story_bible ?? 'story-bible')
  if (!isSafeRelativePath(storyBible)) {
    throw new MigrationError('迁移目标必须是项目根目录内的相对路径')
  }
  if (buildPlan(root, storyBible).plan_digest !== expected) {
    throw new MigrationError('源文件或计划内容已漂移，请重新生成迁移计划')
  }
  return [root, storyBible]
}

/**
 * 写入前的逐项核对：目标区不得含链接、来源必须是安全普通文件、目标不得存在、
 * 来源摘要必须仍与计划一致，并且来源清单尚未生成。
 * @param {Record<string, any>} plan - 计划。
 * @param {string} root - 已解析的项目根。
 * @param {string} storyBible - story-bible 目录名。
 * @returns {Array<[string, string]>} `[来源绝对路径, 目标绝对路径]` 列表。
 * @throws {MigrationError} 任一门槛不通过时。
 */
function preflightFiles(plan, root, storyBible) {
  /** @type {Array<[string, string]>} */
  const pairs = []
  const targetRootRaw = join(root, storyBible, SOURCES_DIRNAME)
  if (hasReparseComponent(targetRootRaw, root)) {
    throw new MigrationError('迁移目标路径包含符号链接或 Junction')
  }
  const targetRoot = resolveMaybe(targetRootRaw)
  for (const item of plan.files) {
    const sourceRelative = pyStr(item.source ?? '')
    const targetRelative = pyStr(item.target ?? '')
    if (!isSafeRelativePath(sourceRelative) || !isSafeRelativePath(targetRelative)) {
      throw new MigrationError('迁移计划包含非安全相对路径')
    }
    const sourceRaw = join(root, sourceRelative)
    const targetRaw = join(root, targetRelative)
    if (hasReparseComponent(sourceRaw, root) || hasReparseComponent(targetRaw, root)) {
      throw new MigrationError(`迁移路径包含符号链接或 Junction：${sourceRelative}`)
    }
    const source = resolveMaybe(sourceRaw)
    const target = resolveMaybe(targetRaw)
    if (!isFile(source) || lstatSync(source).isSymbolicLink()) {
      throw new MigrationError(`来源不是安全的普通文件：${sourceRelative}`)
    }
    if (!isInsidePath(target, targetRoot)) {
      throw new MigrationError(`目标路径逃逸：${targetRelative}`)
    }
    if (existsSync(target)) {
      throw new MigrationError(`目标已存在，拒绝覆盖：${targetRelative}`)
    }
    if (statSync(source).size !== item.size || sha256(source) !== item.sha256) {
      throw new MigrationError(`来源文件已变化：${sourceRelative}`)
    }
    pairs.push([source, target])
  }
  const manifest = join(root, storyBible, ...MANIFEST_PARTS)
  if (existsSync(manifest)) {
    throw new MigrationError(`来源清单已存在，拒绝覆盖：${manifest}`)
  }
  return pairs
}

/**
 * 执行已批准的迁移计划。
 *
 * 顺序刻意固定：`显式 execute → 读计划 → 复核摘要与漂移 → 逐项前置核对 →
 * 复制到同目录临时文件 → 校验字节 → 硬链接落到目标 → 写来源清单`。
 * 任何一步失败都会回滚**本次已创建且未被改动**的目标，然后原样抛出原异常。
 *
 * 副作用：写 `<story-bible>/_sources/**` 与 `<story-bible>/_meta/来源清单.json`。
 * @param {string} planPath - 计划文件路径。
 * @param {string} confirm - 作者确认的计划摘要。
 * @param {boolean} [execute] - 必须显式为 `true` 才写盘。
 * @returns {{plan_digest: string, files: string[], manifest: string}} 归档结果（相对项目根）。
 * @throws {MigrationError} 未显式 `execute`、门槛不通过、或复制/校验失败时。
 */
export function applyPlan(planPath, confirm, execute = false) {
  if (!execute) {
    throw new MigrationError('必须显式传入 execute=True 才能写入')
  }
  const plan = loadPlan(resolve(planPath))
  const [root, storyBible] = assertPlanCurrent(plan, confirm)
  const pairs = preflightFiles(plan, root, storyBible)
  /** @type {Array<[string, number, string]>} */
  const created = []
  let manifest
  try {
    for (const [source, target] of pairs) {
      mkdirSync(dirname(target), { recursive: true })
      const temporary = join(
        dirname(target), `.${basename(target)}.${randomBytes(6).toString('hex')}.tmp`,
      )
      closeSync(openSync(temporary, 'w'))
      try {
        copyFileSync(source, temporary)
        if (statSync(temporary).size !== statSync(source).size
          || sha256(temporary) !== sha256(source)) {
          throw new MigrationError(`复制后校验失败：${source}`)
        }
        if (existsSync(target) || isReparsePoint(dirname(target))) {
          throw new MigrationError(
            `目标在复制期间出现，拒绝覆盖：${posixRelative(target, root)}`,
          )
        }
        linkSync(temporary, target)
        unlinkSync(temporary)
        created.push([target, statSync(source).size, sha256(source)])
      } finally {
        if (existsSync(temporary)) {
          try {
            unlinkSync(temporary)
          } catch {
            // 临时文件清理失败不能替换掉真正的失败原因。
          }
        }
      }
    }
    manifest = writeManifest(join(root, storyBible), null, false)
  } catch (error) {
    for (const [path, expectedSize, expectedHash] of [...created].reverse()) {
      // 绝不移除"本次创建之后又被别人改过"的目标。
      try {
        const matchesOriginal = isFile(path)
          && !isReparsePoint(path)
          && statSync(path).size === expectedSize
          && sha256(path) === expectedHash
        if (matchesOriginal) {
          try {
            unlinkSync(path)
          } catch {
            // 并发删除/替换不是我们该撤销的东西。
          }
        }
      } catch {
        continue
      }
    }
    throw error
  }
  return {
    plan_digest: plan.plan_digest,
    files: pairs.map(([, target]) => posixRelative(target, root)),
    manifest: posixRelative(manifest, root),
  }
}

/** 本模块的公开名字。 */
export const __ALL__ = Object.freeze([
  'EXCLUDED_DIRS',
  'SOURCE_SUFFIXES',
  'EXCLUDED_DIRS_CASEFOLD',
  'MigrationError',
  'applyPlan',
  'buildPlan',
  'safeBuildPlan',
])