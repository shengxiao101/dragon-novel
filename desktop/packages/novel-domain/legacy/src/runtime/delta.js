/**
 * ChapterDelta 构建、固化和校验（M3 第一阶段）。
 *
 * Delta 是一章正文通过质量门后、从最终正文提取的、带证据的拟议变更集合。
 * 本模块负责：
 * - 把结构化拟议变更组装成符合 chapter-delta.schema.json 的 Delta；
 * - 校验：契约字段、源文件可定位、章节与文件名一致、目标分区属于白名单、
 *   每条变更必须有证据；
 * - Delta 落盘为 JSON（只读审阅用），加载回内存。
 *
 * 注意：Delta 只是"提案"。写入任何 memory/ 文件都必须经过 commit 授权门
 * （见 runtime/commit.js），本模块绝不写 memory。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/delta.py`。
 *
 * 跨批次契约（**不要改名**）：`runtime/commit.js` 通过 `createRequire` 惰性解析本模块，
 * 需要 `PARTITION_FILES` / `resolve_source` / `DeltaError` / `load_delta` / `validate_delta`
 * 五个导出名。本文件同时提供 snake_case 名与 camelCase 别名，两者都指向同一实现。
 *
 * @module runtime/delta
 */

import { readFileSync, statSync } from 'node:fs'
import { basename, isAbsolute, relative, resolve } from 'node:path'

import { errorMessage, jsonDumps } from '../lib/dsh.js'
import { resolveAndValidateProjectPath } from '../lib/paths.js'
import { ContextContractError, validateChapterDelta } from './contracts.js'
import { writeTextAtomic } from './serialization.js'

/**
 * 允许自动写回的分区文件（相对 memory/）。其余分区（如 roles/ 的多文件角色卡）
 * 不在自动写回白名单内，需受控维护。
 *
 * 逐字照抄源实现的 `PARTITION_FILES`；键的顺序也是契约的一部分（CLI 报表与
 * `commit.js` 的 `_resolve_target` 都按这个顺序枚举）。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const PARTITION_FILES = Object.freeze({
  'roles/dynamic': 'roles/dynamic.md',
  'state/current': 'state/current.md',
  'state/progression': 'state/progression.md',
  'timeline/events': 'timeline/events.md',
  'threads/open': 'threads/open.md',
  'arcs/progress': 'arcs/progress.md',
  'relations/relationships': 'relations/relationships.md',
  'knowledge/character-knowledge': 'knowledge/character-knowledge.md',
  'world/rules': 'world/rules.md',
  'world/factions': 'world/factions.md',
  'world/locations': 'world/locations.md',
  'assets/items-and-abilities': 'assets/items-and-abilities.md',
})

/**
 * 源文件名的章号形状：`^(?P<number>[1-9]\d*)_.+\.md$`，`re.IGNORECASE`。
 *
 * 大小写不敏感 ⇒ JS 的 `i` 标志；`\d` 在 Python 只匹配 ASCII 数字，但本仓库
 * 既有的 `delta-stand-in` 与源实现都按 ASCII 章号使用，故保持字面量等价。
 *
 * @type {RegExp}
 */
export const SOURCE_RE = /^(?<number>[1-9]\d*)_.+\.md$/i

/**
 * Delta 构建或校验失败。
 *
 * 源实现 `class DeltaError(ValueError)` 只有中文文案、没有稳定码；本移植保留类名与
 * **逐字符照抄的 message**，并把 `code` 设为 `'DeltaError'`（可寻址，供上层分支）。
 *
 * @extends Error
 */
export class DeltaError extends Error {
  /**
   * @param {string} message - 中文失败原因，逐字符照抄源实现。
   */
  constructor(message) {
    super(message)
    this.name = 'DeltaError'
    this.code = 'DeltaError'
  }
}

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 读取文本并按 `utf-8-sig` 剥掉 BOM（Python `Path.read_text(encoding="utf-8-sig")`）。
 * @param {string} path - 文件路径。
 * @returns {string} 文件内容（无前导 BOM）。
 */
function readTextSig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * `Path.is_file()` 的等价判断：存在且是普通文件（不是目录）。
 * @param {string} path - 路径。
 * @returns {boolean} 是普通文件时为 true。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * `chapter_number_of_source()`：从源文件名的 `N_章节名.md` 里取章号。
 *
 * 注意只取 **basename**：`main/12_x.md` 与 `12_x.md` 都得到 12。
 *
 * @param {string} source - `delta.source`（可为任意路径形状）。
 * @returns {number|null} 章号；文件名不符合形状时为 `null`（不抛错）。
 */
export function chapter_number_of_source(source) {
  const match = SOURCE_RE.exec(basename(String(source === undefined || source === null ? '' : source)))
  return match ? Number.parseInt(match.groups.number, 10) : null
}

/** 源实现的 camelCase 别名。 */
export const chapterNumberOfSource = chapter_number_of_source

/**
 * `resolve_source()`：把 `delta.source` 解析为项目内可读文件（只允许 main/ 下的章文件）。
 *
 * 校验顺序与错误文案逐字符照抄源实现：
 * 1. 解析结果不在 `root` 内 → `源文件越界：<source>`；
 * 2. 相对路径不以 `main/` 开头 → `Delta 源必须是 main/ 下的章文件：<source>`；
 * 3. 不是普通文件 → `源文件不存在：<source>`；
 * 4. 文件名不是 `N_章节名.md` → `源文件名必须为 N_章节名.md：<source>`。
 *
 * 第 4 条用的是**相对路径**（`main/166_x.md`）而不是原始 `source`——与源实现一致，
 * 因此 `main/0_x.md` 会走第 4 条而不是第 1 条。
 *
 * @param {string} root - 项目根目录（会被 `resolve` 规范化）。
 * @param {string} source - `delta.source`。
 * @returns {string} 规范化后的绝对路径。
 * @throws {DeltaError} 上述四条之一。
 */
export function resolve_source(root, source, options = {}) {
  const resolvedRoot = resolve(String(root))
  const candidate = resolve(resolvedRoot, String(source))
  const rel = relative(resolvedRoot, candidate)
  if (rel !== '' && (rel.startsWith('..') || isAbsolute(rel))) {
    throw new DeltaError(`源文件越界：${source}`)
  }
  const relativePath = rel.split(/[\\/]+/u).join('/')
  if (!relativePath.startsWith('main/')) {
    throw new DeltaError(`Delta 源必须是 main/ 下的章文件：${source}`)
  }
  if (options.allowMissing === true) {
    const checked = resolveAndValidateProjectPath(resolvedRoot, relativePath, 'read')
    if (!checked.ok) throw new DeltaError(checked.reason)
  }
  if (options.allowMissing !== true && !isFile(candidate)) {
    throw new DeltaError(`源文件不存在：${source}`)
  }
  if (chapter_number_of_source(relativePath) === null) {
    throw new DeltaError(`源文件名必须为 N_章节名.md：${source}`)
  }
  return candidate
}

/** 源实现的 camelCase 别名。 */
export const resolveSource = resolve_source

/**
 * `build_delta()`：组装 Delta 对象（不校验 root，便于纯数据构造与测试）。
 *
 * 键顺序照抄源实现：`version` / `chapter` / `source` / `proposed_changes` / `validation`，
 * `authorization` 仅在显式提供时追加到最后——落盘 JSON 的字节顺序据此确定。
 *
 * @param {number} chapter - 章号。
 * @param {string} source - `main/N_章节名.md`。
 * @param {Array<Record<string, unknown>>} proposedChanges - 拟议变更数组（不深拷贝，引用共享）。
 * @param {{validation?: Record<string, unknown>|null, authorization?: Record<string, unknown>|null}} [options]
 *   关键字参数（源实现的 keyword-only 形参）：`validation` 缺省/为 null 时用
 *   `{status: "pending", issues: []}`；`authorization` 为 null/undefined 时不写该键。
 * @returns {Record<string, unknown>} Delta（纯数据，无副作用）。
 */
export function build_delta(chapter, source, proposedChanges, options = {}) {
  const validation = options.validation === undefined || options.validation === null
    ? { status: 'pending', issues: [] }
    : options.validation
  const delta = {
    version: 1,
    chapter,
    source,
    proposed_changes: proposedChanges,
    validation,
  }
  if (options.authorization !== undefined && options.authorization !== null) {
    delta.authorization = options.authorization
  }
  return delta
}

/** 源实现的 camelCase 别名。 */
export const buildDelta = build_delta

/**
 * `validate_delta()`：契约字段 + 源可定位 + 分区白名单 + 证据非空。
 *
 * 返回补齐后的 delta（`validation.status` = `passed`/`failed`），**不写任何文件**。
 * 返回的是**浅拷贝**：`proposed_changes` 与 `authorization` 与原对象共享引用，
 * 只有 `validation` 是新对象（源实现 `dict(delta)` 的等价行为）。
 *
 * issue 的产出顺序是契约：先 `DELTA_SOURCE_INVALID`（源定位失败时不再做章号比对），
 * 再按 `proposed_changes` 的下标顺序，每条变更内先目标分区、后证据。
 *
 * @param {string} root - 项目根。
 * @param {Record<string, unknown>} delta - Delta。
 * @returns {{[key: string]: unknown}} 补齐 `validation` 的 Delta。
 * @throws {DeltaError} `Delta 必须是对象`；或契约校验失败（message 为
 *   `ContextContractError` 的原文，**不含**额外前缀）。
 */
export function validate_delta(root, delta, options = {}) {
  if (!isMapping(delta)) throw new DeltaError('Delta 必须是对象')
  /** @type {Array<{code: string, message: string}>} */
  const issues = []
  try {
    validateChapterDelta(delta)
  } catch (error) {
    if (error instanceof ContextContractError) throw new DeltaError(errorMessage(error))
    throw error
  }

  const resolvedRoot = resolve(String(root))
  const source = String(delta.source === undefined ? '' : delta.source)
  let sourcePath = null
  try {
    sourcePath = resolve_source(resolvedRoot, source, { allowMissing: typeof options.sourceText === 'string' })
  } catch (error) {
    if (!(error instanceof DeltaError)) throw error
    issues.push({ code: 'DELTA_SOURCE_INVALID', message: errorMessage(error) })
    sourcePath = null
  }
  if (sourcePath !== null) {
    const number = chapter_number_of_source(source)
    if (number !== null && Math.trunc(Number(delta.chapter === undefined ? 0 : delta.chapter)) !== number) {
      issues.push({
        code: 'DELTA_CHAPTER_MISMATCH',
        message: `chapter=${delta.chapter} 与源文件章号 ${number} 不一致`,
      })
    }
  }

  const changes = Array.isArray(delta.proposed_changes) ? delta.proposed_changes : []
  changes.forEach((change, index) => {
    if (!isMapping(change)) {
      issues.push({ code: 'DELTA_CHANGE_INVALID', message: `第 ${index + 1} 条变更不是对象` })
      return
    }
    const target = String(change.target === undefined ? '' : change.target)
    if (!Object.hasOwn(PARTITION_FILES, target)) {
      issues.push({
        code: 'DELTA_TARGET_UNKNOWN',
        message: `未知写回分区：${target}（白名单见 runtime/delta.py）`,
      })
    }
    const evidence = String(change.evidence === undefined ? '' : change.evidence)
    if (evidence.trim() === '') {
      issues.push({ code: 'DELTA_EVIDENCE_MISSING', message: `第 ${index + 1} 条变更缺少 evidence` })
    } else if (sourcePath !== null) {
      // 轻量归属校验：证据若是引文，应能在正文中找到；若是 main/N_xxx.md 引用则视为定位。
      const marker = `C${String(delta.chapter === undefined ? '' : delta.chapter).padStart(3, '0')}`
      if (evidence.trim().startsWith('main/') || evidence.includes(marker)) return
      const content = typeof options.sourceText === 'string' ? options.sourceText : readTextSig(sourcePath)
      if (!content.includes(evidence.trim())) {
        issues.push({
          code: 'DELTA_EVIDENCE_NOT_IN_SOURCE',
          message: `第 ${index + 1} 条变更的证据未在源正文中找到：${evidence.slice(0, 40)}`,
        })
      }
    }
  })

  const result = { ...delta }
  result.validation = { status: issues.length > 0 ? 'failed' : 'passed', issues }
  return result
}

/** 源实现的 camelCase 别名。 */
export const validateDelta = validate_delta

/**
 * `attach_pending_activation()`：把上下文包中的 M8.5 pending 激活集挂到 Delta 上
 * （返回**同一对象**，便于链式调用）。
 *
 * 设计要点
 * --------
 * - **两阶段推进的「记录」阶段**：编译期算出「本章实际激活了哪些时效条目」，
 *   写入 `delta["pending_activation"]["activated_entries"]`；真正的状态合并
 *   只在 `runtime/commit.js` 的 `MemoryCommitter.apply` 写回全部成功后才发生。
 * - 无激活集（旧项目 / 未启用时效字段 / 无状态文件）时**不写入该键**，
 *   保证 Delta 与升级前逐字节一致。
 * - 只搬运 `id` 与三个时效字段（`sticky_chapters`/`cooldown_chapters`/`delay_until_chapter`）
 *   ——commit 侧据此重算水位；activation 的其他字段（keywords 之类）与本阶段无关，
 *   不搬运以免契约膨胀。
 *
 * 幂等：同 `context_packet` 重复调用结果一致（第二次因为 `activated_entries` 已存在，
 * 只是重算同一份值）；`context_packet` 为 null/undefined 或结构不符时静默返回原 delta
 * （不抛错，保证旧链路零影响）。
 *
 * `isinstance(value, int)` 在 Python 里排除 `bool`，`isinstance(value, bool)` 先判 ——
 * JS 侧显式照抄这个次序：`true`/`false` **不会**被写成时效字段。
 *
 * @param {Record<string, unknown>} delta - Delta（**会被就地修改**）。
 * @param {Record<string, unknown>|null|undefined} context_packet - 上下文包。
 * @returns {Record<string, unknown>} 同一个 delta 对象。
 */
export function attach_pending_activation(delta, context_packet) {
  if (!isMapping(delta) || !isMapping(context_packet)) return delta
  const raw = context_packet.activated_entries
  if (!Array.isArray(raw)) return delta
  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  const seen = new Set()
  for (const item of raw) {
    if (!isMapping(item)) continue
    const entryId = String(item.id === undefined ? '' : item.id).trim()
    if (entryId === '' || seen.has(entryId)) continue
    seen.add(entryId)
    /** @type {Record<string, unknown>} */
    const record = { id: entryId }
    for (const field of ['sticky_chapters', 'cooldown_chapters', 'delay_until_chapter']) {
      const value = item[field]
      if (typeof value === 'boolean') continue
      if (typeof value === 'number' && Number.isInteger(value)) record[field] = value
    }
    entries.push(record)
  }
  if (entries.length === 0) return delta
  entries.sort((left, right) => (left.id < right.id ? -1 : (left.id > right.id ? 1 : 0)))
  const pending = delta.pending_activation
  const merged = isMapping(pending) ? { ...pending } : {}
  merged.activated_entries = entries
  delta.pending_activation = merged
  return delta
}

/** 源实现的 camelCase 别名。 */
export const attachPendingActivation = attach_pending_activation

/**
 * `save_delta()`：把 Delta 落盘为 JSON（供审阅/审计）；**不写 memory**。
 *
 * 原子写：Delta 会被下游引擎读取，半写文件会被当成合法输入解析。文本形状为
 * `json.dumps(delta, ensure_ascii=False, indent=2) + "\n"`（键**不排序**，按插入顺序）。
 *
 * @param {Record<string, unknown>} delta - Delta。
 * @param {string} path - 目标路径（父目录会被自动创建）。
 * @returns {string} 目标路径。
 * @throws {Error} `code: 'WRITE_FAILED'` 当发布失败；原有文件保持不变。
 */
export function save_delta(delta, path) {
  writeTextAtomic(String(path), `${jsonDumps(delta, { indent: '  ' })}\n`)
  return String(path)
}

/** 源实现的 camelCase 别名。 */
export const saveDelta = save_delta

/**
 * `load_delta()`：读 Delta JSON（`utf-8-sig`，剥 BOM）。
 *
 * 读取差异：Python 的严格 UTF-8 解码遇到非法字节会抛 `UnicodeDecodeError`（被归入
 * `无法读取 Delta：` 分支）；Node 的 `readFileSync(..., 'utf8')` 把非法字节替换成
 * U+FFFD，于是"整串仍是合法 JSON"的输入会被接受。输入是 JSON 文本，影响可忽略。
 *
 * @param {string} path - 文件路径（相对路径按进程 cwd 解析，与源实现一致）。
 * @returns {Record<string, unknown>} Delta。
 * @throws {DeltaError} 读不了（含文件不存在）→ `无法读取 Delta：<底层异常>`；
 *   顶层不是对象 → `Delta 文件顶层必须是对象`。
 */
export function load_delta(path) {
  let value
  try {
    value = JSON.parse(readTextSig(String(path)))
  } catch (error) {
    throw new DeltaError(`无法读取 Delta：${errorMessage(error)}`)
  }
  if (!isMapping(value)) throw new DeltaError('Delta 文件顶层必须是对象')
  return value
}

/** 源实现的 camelCase 别名。 */
export const loadDelta = load_delta

/**
 * 源实现的 argparse 参数表（`--help` 文本逐字照抄）。
 * @type {string}
 */
export const DELTA_CLI_USAGE = 'delta.py [-h] root --source SOURCE [--changes CHANGES] [--out OUT]\n'
  + '                [--context-packet CONTEXT_PACKET]'

/** 源实现的 argparse 帮助正文（逐行，不含 `usage:` 前缀行）。 @type {string} */
export const DELTA_CLI_HELP = '构建并校验 ChapterDelta（只读）\n'
  + '\n'
  + 'positional arguments:\n'
  + '  root                  novel 项目根目录\n'
  + '\n'
  + 'options:\n'
  + '  -h, --help            show this help message and exit\n'
  + '  --source SOURCE       main/N_章节名.md\n'
  + '  --changes CHANGES     变更 JSON 文件路径\n'
  + '  --out OUT             Delta 落盘路径（不写 memory）\n'
  + '  --context-packet CONTEXT_PACKET\n'
  + '                        可选：本章上下文包（含 activated_entries），用于挂载 M8.5 pending 激活集\n'

/**
 * 解析 Delta CLI 参数（源实现 argparse 的显式移植）。
 *
 * 保留 argparse 的校验语义与错误文案形状：
 * - `-h`/`--help` → `{ok: true, help: true}`；
 * - 未知参数 → `unrecognized arguments: <原样 token>`；
 * - `--source` 缺失 → `the following arguments are required: --source`；
 * - 位置参数 `root` 缺失 → `the following arguments are required: root`；
 * - `--source`/`--changes`/`--out`/`--context-packet` 缺值 → `argument <名>: expected one argument`。
 *
 * @param {string[]} argv - 命令行参数（**不含**程序名）。
 * @returns {{ok: true, help: boolean, root: string|null, source: string|null, changes: string|null,
 *   out: string|null, contextPacket: string|null}
 *   |{ok: false, message: string}} 解析结果。
 */
export function parseDeltaArgv(argv) {
  const args = [...(argv ?? [])].map(String)
  const valueOptions = new Map([
    ['--source', 'source'],
    ['--changes', 'changes'],
    ['--out', 'out'],
    ['--context-packet', 'contextPacket'],
  ])
  /** @type {Record<string, string|null>} */
  const options = { source: null, changes: null, out: null, contextPacket: null }
  const positional = []
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') {
      return {
        ok: true,
        help: true,
        root: null,
        source: null,
        changes: null,
        out: null,
        contextPacket: null,
      }
    }
    const equals = token.startsWith('--') && token.includes('=')
    const name = equals ? token.slice(0, token.indexOf('=')) : token
    if (valueOptions.has(name)) {
      const key = valueOptions.get(name)
      if (equals) {
        options[key] = token.slice(token.indexOf('=') + 1)
        index += 1
        continue
      }
      if (index + 1 >= args.length) return { ok: false, message: `argument ${name}: expected one argument` }
      options[key] = args[index + 1]
      index += 2
      continue
    }
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    positional.push(token)
    index += 1
  }
  if (positional.length === 0) return { ok: false, message: 'the following arguments are required: root' }
  if (options.source === null) return { ok: false, message: 'the following arguments are required: --source' }
  return {
    ok: true,
    help: false,
    root: positional[0],
    source: options.source,
    changes: options.changes,
    out: options.out,
    contextPacket: options.contextPacket,
  }
}

/**
 * 汇总 stdout 行：每行补一个 `\n`（等价于逐行 `print()`）。
 * @param {string[]} lines - 行数组。
 * @returns {string} 文本。
 */
function printLines(lines) {
  return lines.map((line) => `${line}\n`).join('')
}

/**
 * CLI（源实现的 `run_cli` / `__main__`）。
 *
 * 源实现：`python runtime/delta.py <root> --source main/N_x.md [--changes c.json] [--out d.json]
 * [--context-packet p.json]`。本移植按 `PORTING.md` §5.9/§5.10 改为导出函数并返回
 * `{ok, exitCode, stdout, stderr, data}`，**不解析进程参数**。
 *
 * 行为契约（逐条照抄源实现）：
 * - 校验失败（`status != "passed"`）→ 每个 issue 以 `"<code>: <message>"` 打到 **stderr**，
 *   `exitCode: 1`；
 * - 通过且给了 `--out` → 原子落盘，stdout 打 `Delta 已写入 <out 原样参数>`，`exitCode: 0`；
 * - 通过且没给 `--out` → 把 `json.dumps(delta, ensure_ascii=False, indent=2)` 打到 stdout，
 *   `exitCode: 0`；
 * - `DeltaError` / `ContextContractError` / I/O 错 / JSON 解析错 → stderr 打
 *   `DELTA_INVALID: <原因>`，`exitCode: 2`；**其它异常照旧上抛**（源实现会打印 traceback）；
 * - `--changes` 指向的对象里取 `proposed_changes`；仍不是数组 → `DELTA_INVALID: --changes 必须是变更数组或含 proposed_changes 的对象`；
 * - `--source` 文件名取不到章号 → `DELTA_INVALID: 源文件名必须为 main/N_章节名.md`。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string, stdout?: unknown, stderr?: unknown}} [io] - 注入点；本移植只用到 `cwd`
 *   （源实现的 `configure_utf8_stdio()` 在 JS 侧是 no-op，输出以字符串回收）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 * @throws {Error} 非上述类别的异常原样上抛。
 */
export function runDeltaCli(argv = null, io = {}) {
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  const parsed = parseDeltaArgv(args)
  const stdoutLines = []
  const stderrLines = []
  if (!parsed.ok) {
    stderrLines.push(`usage: ${DELTA_CLI_USAGE}`)
    stderrLines.push(`delta.py: error: ${parsed.message}`)
    return { ok: false, exitCode: 2, stdout: '', stderr: printLines(stderrLines), data: null }
  }
  if (parsed.help) {
    stdoutLines.push(`usage: ${DELTA_CLI_USAGE}`)
    stdoutLines.push('')
    return {
      ok: true,
      exitCode: 0,
      stdout: `${printLines(stdoutLines)}${DELTA_CLI_HELP}`,
      stderr: '',
      data: null,
    }
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  try {
    let rawChanges = []
    if (parsed.changes !== null) {
      const loaded = JSON.parse(readTextSig(resolve(cwd, parsed.changes)))
      rawChanges = isMapping(loaded) ? loaded.proposed_changes : loaded
      if (rawChanges === undefined || rawChanges === null) rawChanges = []
    }
    if (!Array.isArray(rawChanges)) {
      throw new DeltaError('--changes 必须是变更数组或含 proposed_changes 的对象')
    }
    const chapter = chapter_number_of_source(parsed.source)
    if (chapter === null) throw new DeltaError('源文件名必须为 main/N_章节名.md')
    let delta = build_delta(chapter, parsed.source, rawChanges)
    if (parsed.contextPacket !== null) {
      const packet = JSON.parse(readTextSig(resolve(cwd, parsed.contextPacket)))
      attach_pending_activation(delta, isMapping(packet) ? packet : null)
    }
    delta = validate_delta(resolve(cwd, parsed.root), delta)
    if (delta.validation.status !== 'passed') {
      for (const issue of delta.validation.issues) {
        stderrLines.push(`${issue.code}: ${issue.message}`)
      }
      return { ok: false, exitCode: 1, stdout: '', stderr: printLines(stderrLines), data: delta }
    }
    if (parsed.out !== null) {
      const outPath = resolve(cwd, parsed.out)
      save_delta(delta, outPath)
      stdoutLines.push(`Delta 已写入 ${parsed.out}`)
      return { ok: true, exitCode: 0, stdout: printLines(stdoutLines), stderr: '', data: delta }
    }
    stdoutLines.push(jsonDumps(delta, { indent: '  ' }))
    return { ok: true, exitCode: 0, stdout: printLines(stdoutLines), stderr: '', data: delta }
  } catch (error) {
    if (error instanceof DeltaError || error instanceof ContextContractError
      || error?.code === 'EACCES' || error?.code === 'ENOENT' || error?.code === 'EISDIR'
      || error?.code === 'WRITE_FAILED' || error instanceof SyntaxError) {
      stderrLines.push(`DELTA_INVALID: ${errorMessage(error)}`)
      return { ok: false, exitCode: 2, stdout: '', stderr: printLines(stderrLines), data: null }
    }
    throw error
  }
}

/** 源实现的 camelCase 别名（源实现名为 `run_cli`）。 */
export const run_cli = runDeltaCli

/** 源实现的 camelCase 别名。 */
export const runDeltaCLI = runDeltaCli

export default {
  PARTITION_FILES,
  DeltaError,
  SOURCE_RE,
  attachPendingActivation,
  attach_pending_activation,
  buildDelta,
  build_delta,
  chapterNumberOfSource,
  chapter_number_of_source,
  loadDelta,
  load_delta,
  resolveSource,
  resolve_source,
  saveDelta,
  save_delta,
  validateDelta,
  validate_delta,
}
