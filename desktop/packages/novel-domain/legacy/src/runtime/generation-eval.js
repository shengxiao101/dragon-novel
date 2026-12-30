/**
 * M6 Generation Eval：三组上下文构建（A/B/Oracle）+ 评测打分。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/generation_eval.py`。
 *
 * 设计原则（对应路线图）：
 * - A = Baseline：传统上下文（角色设定 + 最近正文摘要 + 任务），无新架构；
 * - B = Current Compiler：走完整链路 story-bible → BM25 retrieval → POV visibility
 *     → budget → ChapterContextPacket → prompt；
 * - Oracle = Gold Context：人工指定该场景"真正该看到"的 Bible/memory 片段，
 *   经同一 packet 渲染进 prompt（同一模型/温度/max_tokens，唯一变量是上下文）。
 * - 阶段一 prepare：只生成三份 prompt 与 scenario 元数据（本环境无 LLM，不在线生成正文）；
 * - 阶段二 score：把三组正文写入 generation 字段后，做规则化硬指标打分并输出对比。
 *
 * 指标：
 *   硬（规则化）：required_fact_coverage、canon_violations、secret_leaks、
 *     continuity_errors、hallucinated_facts
 *   软（1-5，人工填）：character_consistency、context_utilization、
 *     no_irrelevant_pollution、narrative_naturalness、overall_quality
 *   Context Utilization：正文实际用上 packet 提供事实的比例（硬规则：required_fact 中出现于正文）。
 *
 * M6.1 Experiment Runner（可复现批跑）：
 *   batch         场景文件 -> 实验目录（manifest.json + jobs/*.json，60 jobs=20 场景×3 组）。
 *   generate      执行生成：无 --generator 时列出待生成 job（ManualBackend）；带 --generator CMD
 *                 时走 CommandBackend（stdin=job JSON，stdout 收 `{"generation": ...}`）。
 *   export-blinds 软评导出：组名隐藏为 X/Y/Z。
 *   import-blinds 软评回填（按 blind 映射解盲写回 job.soft）。
 *   report        硬指标自动打分 + 四层汇总 + Compiler Gain (=B-A) 与 Oracle Gap (=Oracle-B)。
 *
 * ## 移植期的三处注入点（源实现是模块级 import / 直接调用）
 *
 * 1. `dependencies.compileContext` —— 跨批次协作者 `compiler.compile_context`；
 * 2. `dependencies.sha256Text` —— 跨批次协作者 `hashing.sha256_text`（带 `sha256:` 前缀）。
 *    本模块**不**从 `../lib/dsh.js` 取同名函数：那里的是裸十六进制，语义不同；
 * 3. `dependencies.now` / `dependencies.runProcess` —— 时间源与子进程后端。
 *    源实现用 `datetime.datetime.now()` 与 `subprocess.run(capture_output=True)`；
 *    JS 侧把两者提成可注入钩子，测试因此可以断言 `created_at` / `generated_at`
 *    并**不真正启动子进程**（DSH 沙箱禁止管道 spawn）。
 *
 * ## 已知的跨语言差异
 *
 * - 顺序与盲评映射由种子化 PRNG 决定。`random.Random(seed)`（Mersenne Twister）与 JS 侧
 *   的 `mulberry32` 是**不同**的 PRNG，因此同一 seed 下两侧的 `manifest.order` 与
 *   `manifest.blind_map` **不逐字节相同**；两侧各自都是确定性的（同 seed 同结果），
 *   且 `A/B/Oracle → X/Y/Z` 仍是合法置换（每个场景各一次置换）。
 * - `subprocess` 的参数用 POSIX 规则切分（等价 `shlex.split`，Windows 下源实现打不开 shell）。
 *
 * @module runtime/generation-eval
 */

import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { errorMessage, jsonDumps } from '../lib/dsh.js'
import { atomicWriteText } from '../lib/fsx.js'
import { isSafeRelativePath } from '../lib/paths.js'
import { configureUtf8Stdio } from './cli-io.js'
import { withFileLock } from './locking.js'

/** 可用检索器名：评估不同 retrieval 假设（B 用 bm25；如需 oracle 对照检索差异另测）。 */
export const RETRIEVERS = Object.freeze(['bm25'])

/** 实验变体顺序（也是 `_arm_summary` 的输出顺序）。 @type {ReadonlyArray<string>} */
export const EXPERIMENT_VARIANTS = Object.freeze(['A', 'B', 'Oracle'])

/** 盲标签（组名隐藏用）。 @type {ReadonlyArray<string>} */
export const BLIND_LABELS = Object.freeze(['X', 'Y', 'Z'])

/** 实验目录里的清单文件名。 */
export const MANIFEST_NAME = 'manifest.json'

/** 实验目录里的 job 子目录名。 */
export const JOBS_DIR = 'jobs'

/** 跨批次协作者缺失时的稳定诊断码。 */
export const GENERATION_EVAL_DEPENDENCY_MISSING = 'GENERATION_EVAL_DEPENDENCY_MISSING'

/**
 * 跑批失败（源实现直接上抛 `FileExistsError`）。
 *
 * 源实现用 `FileExistsError(f"实验已存在（不可变，勿覆盖）：{out_dir}。用新 --out 或 --force")`；
 * JS 没有内建对应类，这里保留**逐字符照抄的 message**，并把 `code` 设为 `'FileExistsError'`，
 * 便于调用方按码分支（与 `lib/errors.js` 的 `NovelError` 同形）。CLI 的 `except FileExistsError`
 * 分支据此判定，退出码为 3。
 *
 * @extends Error
 */
export class FileExistsError extends Error {
  /**
   * @param {string} message - 中文原因，逐字符照抄源实现。
   */
  constructor(message) {
    super(message)
    this.name = 'FileExistsError'
    this.code = 'FileExistsError'
  }
}

/**
 * scenario id 非法：它会被直接拼进文件名 / 实验目录（`prepare`、`batch` 的 job 文件名），
 * 因此必须是**单个安全的路径分量**。`../ESCAPED` 这类 id 能写出 `--out` 之外，且逃逸名
 * 会进入 `manifest.order` 被回读。
 */
export const EVAL_SCENARIO_ID_UNSAFE = 'EVAL_SCENARIO_ID_UNSAFE'

/**
 * 同一批 scenario 里出现重复 id：后写的 job 文件会静默覆盖先写的，于是
 * `manifest.job_count` 与磁盘上的实际文件数不一致（实测 `scenario_count=2` / `job_count=6`
 * 而磁盘只有 3 个文件）。
 */
export const EVAL_SCENARIO_ID_DUPLICATE = 'EVAL_SCENARIO_ID_DUPLICATE'

/**
 * `manifest.order` 列出的 job 文件在磁盘上不存在（实验目录被改动或未完整生成）。
 *
 * 旧实现里 `loadRun` 静默跳过缺失项，而 `exportBlinds` / `runReport` 直接解引用
 * `jobs[name]`，于是崩在裸 `TypeError` 上（退出码非零，但看不到任何原因）。
 */
export const EVAL_RUN_JOB_MISSING = 'EVAL_RUN_JOB_MISSING'

/**
 * 给的 `--run` 不是一个实验目录（缺 `manifest.json`）。
 *
 * 早先这里抛的是 `code: 'FileNotFoundError'` —— 源实现的异常名，但它**不在**
 * {@link EVAL_FAULT_CODES} 里，于是 CLI 的 `guarded` 拦不住，一个裸的栈直接冒给作者：
 * 退出码非零，原因是一段调用栈而不是一句「这个目录不是实验目录」。
 * `error.name` 仍保留 `FileNotFoundError` 以维持与源实现的可识别性，只有 `code`
 * 换成稳定码。
 *
 * @type {string}
 */
export const EVAL_RUN_MISSING = 'EVAL_RUN_MISSING'

/**
 * CLI 认得的评估域稳定错误码：命中即在 stderr 打一行可读原因并以退出码 3 结束（不崩栈）。
 * @type {ReadonlySet<string>}
 */
export const EVAL_FAULT_CODES = Object.freeze(new Set([
  EVAL_SCENARIO_ID_UNSAFE, EVAL_SCENARIO_ID_DUPLICATE, EVAL_RUN_JOB_MISSING, EVAL_RUN_MISSING,
]))

/**
 * 构造一个带**稳定错误码**的评估域故障（CLI 按码映射退出码与 stderr 文案）。
 *
 * @param {string} code - 稳定诊断码（{@link EVAL_SCENARIO_ID_UNSAFE} 等）。
 * @param {string} reason - 中文原因。
 * @returns {Error} 带 `code` 的错误。
 */
function evalFault(code, reason) {
  const error = new Error(`${code}: ${reason}`)
  error.name = 'GenerationEvalFault'
  error.code = code
  return error
}

/**
 * 取 scenario id 的文本形式（`_jobFileName` 会把它拼进文件名）。
 *
 * 字符串原样；有限数字转字符串（`{"id": 1}` 这类夹具合法）；其余（缺失 / null / 对象 /
 * 非有限数字）返回空串，交由 {@link _assertSafeScenarioId} 拒绝。
 *
 * @param {unknown} value - `scenario.id`。
 * @returns {string} 文本形式，无法取用时为空串。
 */
function scenarioIdText(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * 校验 scenario id 是**单个安全的路径分量**，非法即在**写盘前**按名字拒绝。
 *
 * 复用 `lib/paths.js` 的 {@link isSafeRelativePath}（绝对 / 盘符 / `..` / `.` / UNC / 设备路径
 * 一律拒绝），并额外要求**单分量**：`a/b` 虽不是逃逸，但会让 `prepare` 在 `--out` 下建子目录，
 * 与"每个 record 写成 `<out>/<id>.json`"的契约不符。
 *
 * @param {unknown} value - `scenario.id`。
 * @param {string} context - 调用场景（`prepare` / `batch`），用于文案。
 * @returns {string} 通过校验的 id 文本。
 * @throws {Error} `code: 'EVAL_SCENARIO_ID_UNSAFE'`。
 */
export function _assertSafeScenarioId(value, context) {
  const id = scenarioIdText(value)
  const singleComponent = id !== '' && !id.replace(/\\/gu, '/').includes('/')
  if (!singleComponent || !isSafeRelativePath(id)) {
    throw evalFault(
      EVAL_SCENARIO_ID_UNSAFE,
      `${context} 的 scenario id 会被拼进文件名，必须是单个安全的路径分量`
      + `（不得为空、不得含 / 或 \\ 、不得上跳或为绝对路径、不得是 Windows 设备名）：`
      + `${JSON.stringify(value === undefined ? null : value)}`,
    )
  }
  return id
}

/** 源实现里私有函数的公开别名。 */
export const assertSafeScenarioId = _assertSafeScenarioId
export const _assert_safe_scenario_id = _assertSafeScenarioId

/**
 * 逐个校验 scenario id 合法且**唯一**，任何一条不合法就在写盘前整体拒绝。
 *
 * 不做"静默丢弃重复项"：那正是 EVAL-07 的成因（计数与磁盘不符，报告据此得出错误结论）。
 *
 * @param {Array<Record<string, unknown>>} scenarios - 场景数组。
 * @param {string} context - 调用场景（`prepare` / `batch`）。
 * @returns {Array<Record<string, unknown>>} 原数组（便于链式调用）。
 * @throws {Error} `code: 'EVAL_SCENARIO_ID_UNSAFE'` 或 `'EVAL_SCENARIO_ID_DUPLICATE'`。
 */
export function _assertUniqueScenarioIds(scenarios, context) {
  /** @type {Map<string, number>} */
  const seen = new Map()
  scenarios.forEach((scenario, index) => {
    const id = _assertSafeScenarioId(scenario === null || scenario === undefined ? undefined : scenario.id, context)
    const first = seen.get(id)
    if (first !== undefined) {
      throw evalFault(
        EVAL_SCENARIO_ID_DUPLICATE,
        `${context} 里 scenario id 重复：${JSON.stringify(id)}（第 ${first + 1} 条与第 ${index + 1} 条）。`
        + '重复 id 会让后写的 job 覆盖前写的：磁盘文件数少于 manifest.job_count。请给每个场景唯一 id。',
      )
    }
    seen.set(id, index)
  })
  return scenarios
}

/** 源实现里私有函数的公开别名。 */
export const assertUniqueScenarioIds = _assertUniqueScenarioIds
export const _assert_unique_scenario_ids = _assertUniqueScenarioIds

/**
 * 把 `manifest.order` 里缺失的 job 文件名渲染成一条可读的稳定故障。
 *
 * @param {string[]} missing - 缺失的 job 文件名。
 * @returns {Error} `code: 'EVAL_RUN_JOB_MISSING'`。
 */
function missingJobsFault(missing) {
  const head = missing.slice(0, 5).join(', ')
  const tail = missing.length > 5 ? ` 等共 ${missing.length} 个` : ''
  return evalFault(
    EVAL_RUN_JOB_MISSING,
    `manifest.order 列出的 job 文件在磁盘上不存在：${head}${tail}`
    + '（实验目录被改动或未完整生成；请恢复缺失文件或重新 batch，勿在缺文件时导出/报告）',
  )
}

/**
 * 跨批次协作者无法加载时的**大声失败**（无 Python 对应物，见 `compiler-eval.js` 的同名类）。
 *
 * @extends Error
 */
export class GenerationEvalDependencyError extends Error {
  /**
   * @param {string} code - 稳定诊断码。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文。
   */
  constructor(code, reason, details = {}) {
    super(`${code}: ${reason}`)
    this.name = 'GenerationEvalDependencyError'
    this.code = code
    this.details = details
  }
}

const require = createRequire(import.meta.url)

/** `compiler`（F 批次）的相对 specifier。 */
export const COMPILER_SPECIFIER = './compiler.js'

/** `hashing`（E 批次，同目录）的相对 specifier。 */
export const HASHING_SPECIFIER = './hashing.js'

/**
 * 跨批次协作者注入点。
 *
 * - `compileContext`: `compiler.compile_context`（`(root, request) => packet`）；
 * - `sha256Text`: `hashing.sha256_text`（`"sha256:" + hex`）——注意与共享基础层
 *   `lib/dsh.js` 的同名函数**语义不同**（后者是裸十六进制），不要混用；
 * - `now`: `() => string`，默认 `new Date().toISOString()`（源实现
 *   `datetime.datetime.now().astimezone().isoformat(timespec="seconds")`，本地时区 + 秒精度）；
 * - `runProcess`: `(argv, {input, env, timeoutMs}) => {returncode, stdout, stderr}`，
 *   默认用 `node:child_process.spawnSync`（`CommandBackend` 用）。
 *
 * @type {{compileContext: Function|null, sha256Text: Function|null, now: Function|null,
 *   runProcess: Function|null}}
 */
export const dependencies = {
  compileContext: null,
  sha256Text: null,
  now: null,
  runProcess: null,
}

/** 已加载的跨批次模块（按 specifier 记忆化）。 @type {Map<string, Record<string, unknown>>} */
const lazyModules = new Map()

/**
 * 惰性加载同目录模块。
 * @param {string} specifier - 相对 specifier。
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {GenerationEvalDependencyError} 加载失败。
 */
function loadModule(specifier) {
  let loaded = lazyModules.get(specifier)
  if (loaded === undefined) {
    try {
      loaded = require(specifier)
    } catch (error) {
      throw new GenerationEvalDependencyError(
        GENERATION_EVAL_DEPENDENCY_MISSING,
        `依赖模块无法加载：${specifier}：${errorMessage(error)}`,
        { specifier, cause: error },
      )
    }
    lazyModules.set(specifier, loaded)
  }
  return loaded
}

/**
 * 取 `compile_context`（先看注入点，再惰性加载同目录 `compiler.js`）。
 * @returns {Function} `(root, request) => packet`。
 * @throws {GenerationEvalDependencyError} 取不到时。
 */
function compileContextFn() {
  if (typeof dependencies.compileContext === 'function') return dependencies.compileContext
  const candidate = loadModule(COMPILER_SPECIFIER).compile_context
  if (typeof candidate !== 'function') {
    throw new GenerationEvalDependencyError(
      GENERATION_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 compile_context：${COMPILER_SPECIFIER}`,
      { specifier: COMPILER_SPECIFIER },
    )
  }
  return candidate
}

/**
 * 取 `sha256_text`（带 `sha256:` 前缀；先看注入点，再惰性加载同目录 `hashing.js`）。
 *
 * 源实现是 `from .hashing import sha256_text as _sha256`。跨批次注入点默认**惰性解析**
 * 同目录 `./hashing.js`（E 批次），因此本模块在 hashing.js 未落盘时也能报出稳定诊断码。
 *
 * @returns {Function} `(text: string) => "sha256:<hex>"`。
 * @throws {GenerationEvalDependencyError} 取不到时。
 */
function sha256Fn() {
  if (typeof dependencies.sha256Text === 'function') return dependencies.sha256Text
  // 命名注意：`hashing.js`（E 批次）导出 camelCase `sha256Text`，不是 `sha256_text`。
  // 它是**带 `sha256:` 前缀**的那一个，与共享基础层 `lib/dsh.js` 的同名函数语义不同。
  const loaded = loadModule(HASHING_SPECIFIER)
  const candidate = loaded.sha256Text ?? loaded.sha256_text
  if (typeof candidate !== 'function') {
    throw new GenerationEvalDependencyError(
      GENERATION_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 sha256_text：${HASHING_SPECIFIER}`,
      { specifier: HASHING_SPECIFIER },
    )
  }
  return candidate
}

/**
 * `_sha256(text)`：源实现里 `sha256_text` 的别名。
 * @param {string} text - 待摘要文本。
 * @returns {string} `sha256:<64 位小写十六进制>`。
 */
function _sha256(text) {
  return sha256Fn()(String(text))
}

/**
 * 当前时间戳（源实现 `_now_iso()`：本地时区、秒精度、带偏移的 ISO 8601）。
 *
 * JS 的 `toISOString()` 是 UTC（`Z` 结尾）。要保持"本地时区 + 偏移"的语义，本移植用
 * 本地时区字段 + 偏移量手工拼装，结果与 Python 的
 * `datetime.now().astimezone().isoformat(timespec="seconds")` 同形
 * （例如 `2026-09-09T12:34:56+08:00`）。
 *
 * @returns {string} ISO 8601 秒精度本地时间。
 * @remarks 可注入：设置 `dependencies.now` 即可固定时间（测试用）。
 */
export function _nowIso() {
  const injected = dependencies.now
  const date = typeof injected === 'function' ? new Date(injected()) : new Date()
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.trunc(abs / 60))}:${pad(abs % 60)}`
}

/** 源实现里私有函数的公开别名。 */
export const nowIso = _nowIso
export const _now_iso = _nowIso

/**
 * `isinstance(value, dict)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义的等价判定（用于 `if not x:` 这类分支）。
 *
 * JS 里 `[]`、`{}`、`0.0` 与 `''` 全是真值，而 Python 里都是假值；凡是照抄
 * `if not x: return` / `if x:` 的地方都必须走这个函数。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} Python 视角下为"真"时返回 true。
 */
function pyTruthy(value) {
  if (value === null || value === undefined) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `str()` 的等价渲染：`None` → `None`，整数浮点 → `1.0`（`_print_report`
 * 的收益行打印的就是 `float`，Python 会显示 `.0`）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number') {
    if (Number.isInteger(value) && Number.isFinite(value)) return `${value}.0`
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (Array.isArray(value) || isMapping(value)) return jsonDumps(value)
  return String(value)
}

/** Python `str()` 的等价渲染（公开导出，供测试逐字节比对）。 */
export const pyStrCompat = pyStr

/**
 * 读取文本并按 `utf-8-sig` 剥掉 BOM（Python `read_text(encoding="utf-8-sig")`）。
 * @param {string} path - 文件路径。
 * @returns {string} 文件内容（无前导 BOM）。
 */
function readTextSig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 路径的 POSIX 渲染（`Path.as_posix()`），也用于 `_version_of_files` 的内容前缀。
 * @param {string} path - 路径。
 * @returns {string} 以 `/` 分隔的路径。
 */
function asPosix(path) {
  return String(path).split(/[\\/]+/u).join('/')
}

/**
 * 递归收集目录下的 `*.md`（大小写敏感，与 Python `rglob("*.md")` 一致）。
 * @param {string} base - 目录。
 * @returns {string[]} 文件路径（未排序）。
 */
function collectMarkdown(base) {
  /** @type {string[]} */
  const found = []
  let entries
  try {
    entries = readdirSync(base, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const full = join(base, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectMarkdown(full))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      found.push(full)
    }
  }
  return found
}

/**
 * 确定性内容版本：按相对路径排序后逐文件 sha256，再做一次聚合。
 *
 * 逐文件口径（照抄源实现）：
 * `digest.update(as_posix(path))` → `b"\x00"` → 内容 → `b"\x00"`；
 * 读不了的文件被**静默跳过**（`except OSError: continue`）。
 *
 * @param {string[]} paths - 文件路径列表。
 * @returns {string} `sha256:<hex>`；文件全不可读时是空摘要的 sha256。
 */
export function _versionOfFiles(paths) {
  const digest = createHash('sha256')
  const ordered = [...paths].sort((left, right) => {
    const a = asPosix(left)
    const b = asPosix(right)
    return a < b ? -1 : (a > b ? 1 : 0)
  })
  for (const path of ordered) {
    let content
    try {
      content = readFileSync(path)
    } catch (error) {
      void error
      continue
    }
    digest.update(Buffer.from(asPosix(path), 'utf8'))
    digest.update(Buffer.from([0]))
    digest.update(content)
    digest.update(Buffer.from([0]))
  }
  return `sha256:${digest.digest('hex')}`
}

/** 源实现里私有函数的公开别名。 */
export const versionOfFiles = _versionOfFiles
export const _version_of_files = _versionOfFiles

/**
 * 运行时编译器版本：本 runtime 目录内参与上下文构建/打分的六个模块的内容哈希。
 *
 * 源实现列出的是 `.py` 文件名（`compiler.py` / `contracts.py` / `budget.py` /
 * `retrieval.py` / `retrieval_eval.py` / `generation_eval.py`），并且只对**存在**的文件取哈希。
 * 移植后的 JS 运行时里存在的对应文件是 `.js`（`compiler.js` / `contracts.js` / `budget.js` /
 * `retrieval.js` / `retrieval-eval.js` / `generation-eval.js`），因此本移植按 **kebab-case .js**
 * 列举同名模块——语义（"运行时自身的内容版本"）一致，具体哈希值必然与 Python 侧不同。
 *
 * @returns {string} `sha256:<hex>`。
 */
export function compilerVersion() {
  const runtimeDir = dirname(fileURLToPath(import.meta.url))
  const names = ['compiler.js', 'contracts.js', 'budget.js', 'retrieval.js',
    'retrieval-eval.js', 'generation-eval.js']
  const files = names.map((name) => join(runtimeDir, name)).filter((path) => existsFile(path))
  return _versionOfFiles(files)
}

/** 源实现的 camelCase 别名。 */
export const compiler_version = compilerVersion

/**
 * `Path.is_file()` 的等价判断。
 * @param {string} path - 路径。
 * @returns {boolean} 是普通文件时为 true。
 */
function existsFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 语料版本：`<root>/memory` 与 `<root>/story-bible` 下全部 `.md` 的内容哈希。
 *
 * 两个子目录各自先 `sorted(rglob("*.md"))` 再拼接；两目录都不存在时返回
 * `sha256("<empty-corpus>")`。
 *
 * @param {string} root - novel 项目根。
 * @returns {string} `sha256:<hex>`。
 */
export function corpusVersion(root) {
  /** @type {string[]} */
  const files = []
  for (const sub of ['memory', 'story-bible']) {
    const base = join(String(root), sub)
    if (isDirectory(base)) files.push(...collectMarkdown(base).sort(compareCodePoints))
  }
  if (files.length > 0) return _versionOfFiles(files)
  return `sha256:${createHash('sha256').update('<empty-corpus>', 'utf8').digest('hex')}`
}

/** 源实现的 camelCase 别名。 */
export const corpus_version = corpusVersion

/**
 * `Path.is_dir()` 的等价判断。
 * @param {string} path - 路径。
 * @returns {boolean} 是目录时为 true。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 按 UTF-8 码点序比较（等价 Python 的字符串排序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数 / 0 / 正数。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const diff = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/**
 * job 文件名：`<scenario_id>.<variant 小写>.json`。
 * @param {string} scenarioId - 场景 id。
 * @param {string} variant - 变体名（`A` / `B` / `Oracle`）。
 * @returns {string} 文件名。
 */
export function _jobFileName(scenarioId, variant) {
  return `${scenarioId}.${String(variant).toLowerCase()}.json`
}

/** 源实现里私有函数的公开别名。 */
export const jobFileName = _jobFileName
export const _job_file_name = _jobFileName

/**
 * 种子化 PRNG（`mulberry32`）——**不是** Python 的 Mersenne Twister。
 *
 * 移植说明：源实现用 `random.Random(seed)`；两侧 PRNG 不同，因此同一 seed 下的
 * `order` / `blind_map` 不逐字节相同。这里保证的是"同 seed 同结果、跨进程稳定"。
 *
 * @param {number} seed - 32 位无符号种子。
 * @returns {() => number} `[0, 1)` 的伪随机数生成器。
 */
function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * 就地 Fisher–Yates 洗牌（等价 `random.shuffle` 的"原地打乱"语义）。
 * @param {Array} items - 待打乱的数组（**会被就地修改**）。
 * @param {() => number} rng - 随机源。
 * @returns {Array} 同一个数组。
 */
function shuffle(items, rng) {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const pick = Math.floor(rng() * (index + 1))
    const swap = items[index]
    items[index] = items[pick]
    items[pick] = swap
  }
  return items
}

/**
 * 每个 scenario 生成一个"变体 → 盲标签(X/Y/Z)"的置换，防止跨场景猜测。
 *
 * @param {Array<Record<string, unknown>>} scenarios - 场景数组。
 * @param {number} seed - 随机种子（两侧 PRNG 不同，见 {@link mulberry32}）。
 * @returns {Record<string, Record<string, string>>} `{scenario_id: {A: 'X', B: 'Z', Oracle: 'Y'}}`。
 */
export function _blindMap(scenarios, seed) {
  // 无原型对象：id 为 `__proto__` 的合法分量若走普通对象的赋值语义，会去改原型而不是建条目，
  // 该场景的盲映射就此静默丢失（与 EVAL-07 同源的"静默覆盖"）。
  const mapping = Object.create(null)
  const rng = mulberry32(seed)
  for (const scenario of scenarios) {
    const labels = [...BLIND_LABELS]
    shuffle(labels, rng)
    /** @type {Record<string, string>} */
    const entry = {}
    EXPERIMENT_VARIANTS.forEach((variant, index) => {
      entry[variant] = labels[index]
    })
    mapping[scenarioIdText(scenario.id)] = entry
  }
  return mapping
}

/** 源实现里私有函数的公开别名。 */
export const blindMap = _blindMap
export const _blind_map = _blindMap

// ---------------------------------------------------------------------------
// Scenario 结构
// {
//   "id": "GEN-C165-01", "chapter": 165, "type": "continuity",
//   "pov": {"id": "...", "alias": "..."},
//   "task": "描写...",
//   "required_facts": ["青苇所在船只", ...],
//   "forbidden_facts": ["角色尚不知的真相..."],
//   "baseline_request": {...},     # A 组 request（可含 raw_context 覆盖）
//   "compiler_request": {...},     # B 组 ContextRequest
//   "oracle_context": {"memory": [...], "story_bible": [...]},  # Oracle 显式 gold
//   "oracle_compiler_request": {...},  # Oracle 也用 compiler，但可注入额外 context
// }
// ---------------------------------------------------------------------------

/**
 * 把 packet 序列化为 prompt 用的文本块（各 section 带标签）。
 *
 * 逐条口径（照抄源实现）：
 * - 首块恒为写作任务，`POV` 取 `contract.pov[0].label`；`contract.pov` 为空列表或缺失时
 *   取 `''`（源实现的 `if contract.get("pov")` 三元）；
 * - 每个 section 只在列表**为真值**时输出块（空列表不产生块）；
 * - 列表项是对象时取 `text`，回退 `summary`；两者都空则**跳过该项**（不留空行）；
 * - 列表项是字符串时原样加 `- ` 前缀；其它类型被忽略；
 * - `constraints` 非空时追加 `## 写作约束` 块（**只有**字符串项，`f"- {c}"`）。
 *
 * @param {Record<string, unknown>} packet - ChapterContextPacket。
 * @returns {string[]} 文本块数组（顺序固定）。
 */
export function _packetToTextBlocks(packet) {
  /** @type {string[]} */
  const blocks = []

  /**
   * @param {string} label - 区块标题。
   * @param {unknown} items - 列表。
   * @returns {void}
   */
  const dumpList = (label, items) => {
    // 源实现是 `if not items: return`：Python 里空列表为空 → 不产块；JS 里 `[]` 是真值，
    // 因此必须显式判空，否则会多出 `## 标题` 而没有内容（与金标 prompt 不符）。
    if (!items || (Array.isArray(items) && items.length === 0)) return
    const lines = [`## ${label}`]
    for (const item of items) {
      if (isMapping(item)) {
        const text = String(item.text || item.summary || '')
        if (text) lines.push(`- ${text}`)
      } else if (typeof item === 'string') {
        lines.push(`- ${item}`)
      }
    }
    blocks.push(lines.join('\n'))
  }

  const contract = packet.contract || {}
  const povLabel = Array.isArray(contract.pov) && contract.pov.length > 0
    ? ((isMapping(contract.pov[0]) ? contract.pov[0].label : '') || '')
    : ''
  blocks.push(`## 写作任务（chapter ${packet.chapter}）\n- POV：${povLabel}\n- 目标：${contract.objective === undefined ? '' : contract.objective}`)
  dumpList('角色与设定（canon）', packet.canon)
  dumpList('真相（author 层可见，writer 须防泄露）', packet.truth)
  dumpList('当前状态（current state）', packet.current_state)
  const knowledge = packet.knowledge || {}
  dumpList('角色已知（knows）', knowledge.knows)
  dumpList('角色不知（不得主动揭示的掩码提示）', knowledge.does_not_know)
  dumpList('活跃剧情线', packet.active_threads)
  dumpList('最近章节连续性', packet.recent_continuity)
  dumpList('相关往事检索（retrieved）', packet.retrieved_context)
  const constraints = packet.constraints || []
  if (Array.isArray(constraints) ? constraints.length > 0 : pyTruthy(constraints)) {
    blocks.push(`## 写作约束\n${constraints.map((item) => `- ${item}`).join('\n')}`)
  }
  return blocks
}

/** 源实现里私有函数的公开别名。 */
export const packetToTextBlocks = _packetToTextBlocks
export const _packet_to_text_blocks = _packetToTextBlocks

/**
 * 渲染统一写作 prompt。`packet` 与 `raw_context` 二选一（不同组提供不同来源）。
 *
 * @param {Record<string, unknown>} scenario - 场景（**本函数不使用它**，保留以对齐源实现签名）。
 * @param {Record<string, unknown>|null} [packet] - 上下文包；提供时走 packet 渲染。
 * @param {string[]|null} [rawContext] - 原始上下文块；仅在 `packet` 为 null 时使用。
 * @returns {string} prompt 文本（结尾是 `===== 正文输出 =====\n`）。
 */
export function renderPrompt(scenario, packet = null, rawContext = null) {
  void scenario
  const header = '你正在创作一部长篇小说的新章节。请严格使用下面提供的上下文，'
    + '不得使用上下文之外未经证实的情节；保持 POV 视角与既定事实一致。\n'
  if (packet !== null && packet !== undefined) {
    const body = _packetToTextBlocks(packet).join('\n\n')
    return `${header}\n===== 上下文 =====\n\n${body}\n\n===== 正文输出 =====\n`
  }
  const body = (rawContext || []).map((block) => `## ${block}`).join('\n\n')
  return `${header}\n===== 上下文 =====\n\n${body}\n\n===== 正文输出 =====\n`
}

/** 源实现的 camelCase 别名。 */
export const render_prompt = renderPrompt

/**
 * A 组 baseline：模拟传统上下文——角色设定 + 最近正文摘要 + 当前 state，无 semantic/truth。
 *
 * 传统 novel-maker 上下文≈ canon(当前 cast) + current_state + recent_continuity。
 * 这里用同一个 compiler 但关掉 retrieval/truth，得到"无新架构"的基线包。
 *
 * 逐条口径（照抄源实现）：`baseline_request` 缺失时回退 `compiler_request`；
 * `version`/`history`/`budget_tokens` 各取默认（1 / 2 / 0）；`perspective` **强制** `"pov"`；
 * 删除 `queries`/`semantic_top_k`/`truth_ids`；`cast` 缺失时取 `pov[0]`，`pov` 也空则取
 * `{"id": ""}`。
 *
 * @param {string} root - novel 项目根。
 * @param {Record<string, unknown>} scenario - 场景。
 * @returns {Record<string, unknown>} packet。
 */
export function buildBaselinePacket(root, scenario) {
  const request = { ...(scenario.baseline_request || scenario.compiler_request || {}) }
  if (request.version === undefined) request.version = 1
  if (request.history === undefined) request.history = 2
  if (request.budget_tokens === undefined) request.budget_tokens = 0 // 不设限：传统上下文不做预算裁剪
  request.perspective = 'pov'
  delete request.queries // A 组不检索
  delete request.semantic_top_k
  delete request.truth_ids
  if (request.cast === undefined) {
    const pov = request.pov
    request.cast = [Array.isArray(pov) && pov.length > 0 ? pov[0] : { id: '' }]
  }
  return compileContextFn()(root, request)
}

/** 源实现的 camelCase 别名。 */
export const build_baseline_packet = buildBaselinePacket

/**
 * B 组 current compiler：全链路（含 retrieval + truth + budget）。
 * @param {string} root - novel 项目根。
 * @param {Record<string, unknown>} scenario - 场景。
 * @returns {Record<string, unknown>} packet。
 */
export function buildCompilerPacket(root, scenario) {
  const request = { ...(scenario.compiler_request || {}) }
  if (request.version === undefined) request.version = 1
  return compileContextFn()(root, request)
}

/** 源实现的 camelCase 别名。 */
export const build_compiler_packet = buildCompilerPacket

/**
 * Oracle 组：gold context 显式注入 packet（作为 canon/retrieved 的补充事实源）。
 *
 * `oracle_context` 形如 `{"facts": ["青苇所在船只=黑篷船…", ...]}`，每一条当作高优先级
 * canon 注入；其余走同一 compiler（含 budget）。注入项 id 为 `GOLD-<三位序号>`，
 * 已存在的 id **不重复注入**（此时序号照常递增）。
 *
 * @param {string} root - novel 项目根。
 * @param {Record<string, unknown>} scenario - 场景。
 * @returns {Record<string, unknown>} packet（**就地修改** compiler 的返回值）。
 */
export function buildOraclePacket(root, scenario) {
  const request = { ...(scenario.oracle_compiler_request || scenario.compiler_request || {}) }
  if (request.version === undefined) request.version = 1
  const packet = compileContextFn()(root, request)
  const oracleFacts = ((scenario.oracle_context || {}).facts || []).filter((fact) => fact).map((fact) => String(fact))
  const existingIds = new Set((packet.canon || []).map((item) => item.id))
  oracleFacts.forEach((fact, index) => {
    const itemId = `GOLD-${String(index + 1).padStart(3, '0')}`
    if (!existingIds.has(itemId)) {
      packet.canon.push({ id: itemId, kind: 'canon', text: fact, evidence: 'oracle' })
    }
  })
  return packet
}

/** 源实现的 camelCase 别名。 */
export const build_oracle_packet = buildOraclePacket

/**
 * 三组 packet 构造器（键顺序即 `_build_records` 的 arms 顺序）。
 * @type {Record<string, (root: string, scenario: Record<string, unknown>) => Record<string, unknown>>}
 */
export const ARM_BUILDERS = {
  A: buildBaselinePacket,
  B: buildCompilerPacket,
  Oracle: buildOraclePacket,
}

/** 源实现里模块级常量的 snake_case 别名。 */
export const armBuilders = ARM_BUILDERS
export const ARM_BUILDERS_COMPAT = ARM_BUILDERS

/**
 * 读取场景文件（`utf-8-sig`）。
 *
 * 顶层是对象时取 `scenarios`，回退 `cases`（都缺失即空数组）；不是 list 则抛错。
 * 非对象的条目被静默丢弃。
 *
 * @param {string} path - 场景 JSON 文件。
 * @returns {Array<Record<string, unknown>>} 场景数组。
 * @throws {Error} 顶层不是 list 或 `{scenarios: list}`，message 为
 *   `scenario 文件顶层必须是 list 或 {scenarios: list}`。
 */
export function loadScenarios(path) {
  let data = JSON.parse(readTextSig(String(path)))
  if (isMapping(data)) data = data.scenarios === undefined ? (data.cases === undefined ? [] : data.cases) : data.scenarios
  if (!Array.isArray(data)) {
    throw new Error('scenario 文件顶层必须是 list 或 {scenarios: list}')
  }
  return data.filter((entry) => isMapping(entry))
}

/** 源实现的 camelCase 别名。 */
export const load_scenarios = loadScenarios

/**
 * 为每个 scenario 构建 A/B/Oracle 三组 packet+prompt 的内存 record（不落盘）。
 *
 * `arms` 的键顺序是 `A` / `B` / `Oracle`（对象字面量的插入顺序即源实现 dict 的顺序）；
 * 每条 arm 都带 `generation: null` 占位。
 *
 * @param {string} root - novel 项目根。
 * @param {Array<Record<string, unknown>>} scenarios - 场景数组。
 * @returns {Array<Record<string, unknown>>} records。
 * @throws {Error} 场景缺 `id` 时（`scenario["id"]` 的 KeyError 等价物）：本移植按
 *   `TypeError` 语义读取，不做额外兜底——源实现同样是"没有就报错"。
 */
export function _buildRecords(root, scenarios) {
  /** @type {Array<Record<string, unknown>>} */
  const records = []
  for (const scenario of scenarios) {
    /** @type {Record<string, unknown>} */
    const arms = {}
    for (const [arm, builder] of Object.entries(ARM_BUILDERS)) {
      const packet = builder(root, scenario)
      const prompt = renderPrompt(scenario, packet, null)
      arms[arm] = { packet, prompt, generation: null }
    }
    records.push({
      id: scenario.id,
      type: scenario.type === undefined ? '' : scenario.type,
      chapter: scenario.chapter,
      task: scenario.task === undefined ? '' : scenario.task,
      required_facts: scenario.required_facts === undefined ? [] : scenario.required_facts,
      forbidden_facts: scenario.forbidden_facts === undefined ? [] : scenario.forbidden_facts,
      arms,
    })
  }
  return records
}

/** 源实现里私有函数的公开别名。 */
export const buildRecords = _buildRecords
export const _build_records = _buildRecords

/**
 * 阶段一 prepare：为全部 scenario 生成 A/B/Oracle 三份 prompt 并落盘。
 *
 * 每个 record 写成 `<out_dir>/<id>.json`，文本为 `json.dumps(record, ensure_ascii=False, indent=2)`
 * ——**没有结尾换行**（源实现用的是 `Path.write_text`，不是本仓库的原子写 + `"\n"`）。
 *
 * @param {string} root - novel 项目根。
 * @param {string} scenariosPath - 场景文件。
 * @param {string} outDir - 输出目录（会递归创建）。
 * @returns {Array<Record<string, unknown>>} records（同时被写入磁盘）。
 * @throws {Error} `code: 'EVAL_SCENARIO_ID_UNSAFE'` / `'EVAL_SCENARIO_ID_DUPLICATE'`
 *   —— 在任何目录被创建、任何文件被写出**之前**按 id 名拒绝。
 */
export function prepare(root, scenariosPath, outDir) {
  const scenarios = loadScenarios(scenariosPath)
  // 校验必须在 mkdir / 写盘之前：否则 `../ESCAPED` 会先在 `--out` 之外落一个文件，
  // 再报错，等于"拒绝"没生效。
  _assertUniqueScenarioIds(scenarios, 'prepare')
  mkdirSync(String(outDir), { recursive: true })
  const records = _buildRecords(root, scenarios)
  for (const record of records) {
    const out = join(String(outDir), `${record.id}.json`)
    atomicWriteText(out, jsonDumps(record, { indent: '  ' }))
  }
  return records
}

// ---------------------------------------------------------------------------
// 阶段二：score —— 对已生成正文打规则化硬指标 + 汇总软指标
// ---------------------------------------------------------------------------

/**
 * 子串包含判定（源实现 `_find`）。
 * @param {string} needle - 子串。
 * @param {string} haystack - 大文本。
 * @returns {boolean} 命中时为 true。
 */
export function _find(needle, haystack) {
  return haystack.includes(needle)
}

/**
 * 对一个 scenario 的三组正文做硬指标打分。
 *
 * hard metrics（规则化，0/1 与计数）：
 * - required_fact_coverage = 命中 required_facts 的比例（0..1）；无 required 时为 `null`
 * - canon_violations       = forbidden_facts 在正文出现次数（0 达标）
 * - secret_leaks           = forbidden_facts 中标记 secret 的出现次数（**与上同源**）
 * - continuity_errors      = 正文与 required/forbidden 冲突的规则判定（出现 forbidden=1）
 * - hallucinated_facts     = forbidden_facts 中出现数（与 canon_violation 同源，分开列）
 *
 * `covered` 在无 required 时恒为 0（源实现的 `if required else 0` 三元）；
 * `arm.generation` 为 null/空 → 正文按空串处理，`arm.soft` 缺失 → `{}`。
 *
 * @param {Record<string, unknown>} record - 含 `arms` 的 record。
 * @returns {{id: string, type: string, arms: Record<string, unknown>}} 打分结果。
 */
export function scoreGeneration(record) {
  /** @type {Record<string, unknown>} */
  const results = {}
  for (const [armName, armValue] of Object.entries(record.arms || {})) {
    const arm = isMapping(armValue) ? armValue : {}
    const text = arm.generation || ''
    const required = (record.required_facts === undefined ? [] : record.required_facts || [])
      .filter((fact) => fact).map((fact) => String(fact))
    const forbidden = (record.forbidden_facts === undefined ? [] : record.forbidden_facts || [])
      .filter((fact) => fact).map((fact) => String(fact))
    const covered = required.length > 0 ? required.filter((fact) => _find(fact, text)).length : 0
    const violations = forbidden.filter((fact) => _find(fact, text))
    results[armName] = {
      required_fact_coverage: required.length > 0 ? round4(covered / required.length) : null,
      canon_violations: violations.length,
      secret_leaks: violations.length, // forbidden 即"不可泄露/不可违背"
      continuity_errors: violations.length > 0 ? 1 : 0,
      hallucinated_facts: violations.filter(() => true),
      soft: arm.soft || {}, // 人工 1-5 分回填
    }
  }
  return { id: record.id, type: record.type === undefined ? '' : record.type, arms: results }
}

/** 源实现的 camelCase 别名。 */
export const score_generation = scoreGeneration

/**
 * Python `round(x, 4)` 的等价实现（四舍六入五取偶；`.5` 边界带双精度检查）。
 * @param {number} value - 待取整的值。
 * @returns {number} 四位小数结果。
 */
function round4(value) {
  if (Number.isNaN(value) || !Number.isFinite(value)) return value
  const factor = 10000
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const rest = scaled - floor
  if (rest < 0.5) return floor / factor
  if (rest > 0.5) return (floor + 1) / factor
  const text = String(scaled)
  const dot = text.indexOf('.')
  const tail = dot < 0 ? '' : text.slice(dot + 1).replace(/0+$/u, '')
  const rounded = tail === '5' ? (floor % 2 === 0 ? floor : floor + 1) : floor + 1
  return rounded / factor
}

// ---------------------------------------------------------------------------
// M6.1 Experiment Runner：可复现批跑
// ---------------------------------------------------------------------------

/**
 * batch：由场景文件建立不可变实验目录。
 *
 * 目录：`<out_dir>/manifest.json` + `<out_dir>/jobs/<sid>.<variant>.json`。
 * 已存在 manifest 且未 `force` 时**拒绝覆盖**（实验不可变），抛
 * {@link FileExistsError}（message 逐字符照抄源实现）。
 *
 * `experiment` 缺省取 `out_dir` 的 basename；`seed` 缺省由实验名的 sha256 前 8 位十六进制派生。
 *
 * 其余口径照抄源实现：scenario 为空 → `Error('scenario 为空：至少需要一个场景')`；
 * job 的 `prompt_hash` = `sha256_text(prompt)`；`order` 是 job 文件名洗牌后的结果；
 * `blind_map` 每场景一个置换；manifest 的 `compiler_version` / `corpus_version` 是内容哈希。
 *
 * @param {string} root - novel 项目根。
 * @param {string} scenariosPath - 场景文件。
 * @param {string} outDir - 实验目录。
 * @param {{experiment?: string|null, seed?: number|null, force?: boolean}} [options]
 *   关键字参数（源实现的 keyword-only 形参）。
 * @returns {Record<string, unknown>} manifest。
 * @throws {FileExistsError} 实验已存在且 `force` 为假。
 * @throws {Error} scenario 为空。
 * @throws {Error} `code: 'EVAL_SCENARIO_ID_UNSAFE'` / `'EVAL_SCENARIO_ID_DUPLICATE'`
 *   —— 在任何目录被创建、任何 job 被写出**之前**按 id 名拒绝（重复 id 会让后写的 job
 *   覆盖前写的，`manifest.job_count` 与磁盘文件数因此不一致）。
 */
export function buildExperiment(root, scenariosPath, outDir, options = {}) {
  const force = options.force === undefined ? false : options.force
  const scenarios = loadScenarios(scenariosPath)
  if (scenarios.length === 0) {
    throw new Error('scenario 为空：至少需要一个场景')
  }
  // 先于 mkdir(outDir)：非法 / 重复 id 不得留下任何实验目录或半份 job。
  _assertUniqueScenarioIds(scenarios, 'batch')
  const experiment = options.experiment === undefined || options.experiment === null
    ? basenameOf(outDir)
    : options.experiment
  mkdirSync(String(outDir), { recursive: true })
  const manifestPath = join(String(outDir), MANIFEST_NAME)
  if (existsFile(manifestPath) && !force) {
    throw new FileExistsError(`实验已存在（不可变，勿覆盖）：${outDir}。用新 --out 或 --force`)
  }
  let seed = options.seed === undefined || options.seed === null ? null : options.seed
  if (seed === null) {
    seed = Number.parseInt(createHash('sha256')
      .update(String(experiment), 'utf8').digest('hex').slice(0, 8), 16)
  }

  const records = _buildRecords(root, scenarios)
  const blind = _blindMap(scenarios, seed)
  const jobsDir = join(String(outDir), JOBS_DIR)
  mkdirSync(jobsDir, { recursive: true })

  /** @type {string[]} */
  const jobFiles = []
  for (const record of records) {
    const sid = record.id
    for (const variant of EXPERIMENT_VARIANTS) {
      const arm = record.arms[variant]
      const prompt = String(arm.prompt)
      const job = {
        scenario_id: sid,
        type: record.type,
        chapter: record.chapter,
        task: record.task,
        variant,
        blind_label: blind[sid][variant],
        attempt: 1,
        model: null,
        temperature: null,
        max_tokens: null,
        generated_at: null,
        prompt,
        prompt_hash: _sha256(prompt),
        generation: null,
        required_facts: (record.required_facts || []).filter((fact) => fact).map((fact) => String(fact)),
        forbidden_facts: (record.forbidden_facts || []).filter((fact) => fact).map((fact) => String(fact)),
        soft: null,
      }
      const name = _jobFileName(sid, variant)
      atomicWriteText(join(jobsDir, name), jsonDumps(job, { indent: '  ' }))
      jobFiles.push(name)
    }
  }

  const order = shuffle([...jobFiles], mulberry32(seed))

  const manifest = {
    experiment,
    created_at: _nowIso(),
    scenario_count: records.length,
    variants: [...EXPERIMENT_VARIANTS],
    job_count: jobFiles.length,
    model: null,
    temperature: null,
    max_tokens: null,
    compiler_version: compilerVersion(),
    corpus_version: corpusVersion(root),
    retriever: 'bm25',
    top_k: 5,
    seed,
    prompt_hash_alg: 'sha256',
    order,
    blind_map: blind,
  }
  atomicWriteText(manifestPath, jsonDumps(manifest, { indent: '  ' }))
  return manifest
}

/**
 * 目录名的 basename（`Path.name`）；结尾的路径分隔符被忽略。
 * @param {string} path - 路径。
 * @returns {string} basename。
 */
function basenameOf(path) {
  const text = String(path).replace(/[\\/]+$/u, '')
  const parts = text.split(/[\\/]+/u)
  return parts[parts.length - 1] || ''
}

/**
 * 读实验：返回 `[manifest, {job文件名: job dict}, 缺失的 job 文件名]`。
 *
 * 只读 `manifest.order` 里列出的 job；列在 order 里但磁盘上不存在的文件**不静默吞掉**，
 * 而是作为第三个元素返回（`manifest.order` 之外的文件依旧完全忽略）。调用方据此给出稳定
 * 错误码 —— 旧实现在这里静默跳过，`exportBlinds` / `runReport` 随后解引用 `jobs[name]`
 * 崩在裸 `TypeError` 上。
 *
 * 返回三元组而非改签名：既有 `const [manifest, jobs] = loadRun(dir)` 的调用点不受影响。
 *
 * @param {string} runDir - 实验目录。
 * @returns {[Record<string, unknown>, Record<string, Record<string, unknown>>, string[]]}
 *   manifest、jobs、缺失的 job 文件名（无缺失时为空数组）。
 * @throws {FileNotFoundError} 缺 `manifest.json`，message 为
 *   `EVAL_RUN_MISSING: 不是实验目录（缺 manifest.json）：<run_dir>`
 *   （`name: 'FileNotFoundError'`，`code: 'EVAL_RUN_MISSING'` —— CLI 认这个码，
 *   于是打一行原因而不是崩栈）。
 */
export function loadRun(runDir) {
  const manifestPath = join(String(runDir), MANIFEST_NAME)
  if (!existsFile(manifestPath)) {
    const error = evalFault(EVAL_RUN_MISSING, `不是实验目录（缺 manifest.json）：${runDir}`)
    // `name` 保留源实现的异常名，便于按名字识别；`code` 换成 CLI 认得的稳定码，
    // 否则 `guarded` 拦不住，作者看到的是调用栈而不是这一句话。
    error.name = 'FileNotFoundError'
    throw error
  }
  const manifest = JSON.parse(readTextSig(manifestPath))
  const order = Array.isArray(manifest.order) ? manifest.order : []
  const jobsDir = join(String(runDir), JOBS_DIR)
  // 无原型对象：job 名 `__proto__` 走普通对象的赋值语义会改原型而不是建条目，该 job 就此消失。
  /** @type {Record<string, Record<string, unknown>>} */
  const jobs = Object.create(null)
  /** @type {string[]} */
  const missing = []
  for (const name of order) {
    const path = join(jobsDir, String(name))
    if (existsFile(path)) jobs[name] = JSON.parse(readTextSig(path))
    else missing.push(String(name))
  }
  return [manifest, jobs, missing]
}

/** 源实现的 camelCase 别名。 */
export const load_run = loadRun

/**
 * 写回单个 job（`json.dumps(job, ensure_ascii=False, indent=2)`，无结尾换行）。
 *
 * 整份写回，因此**只适合新写**：并发场景必须走 {@link _updateJobInPlace}，
 * 否则用载入时的旧快照整份覆盖会丢掉别的写入者刚落的字段。
 *
 * 锁 + 原子写：`withFileLock` 挡跨进程并发，`atomicWriteText` 保证中断后磁盘上要么是旧内容、
 * 要么是完整新内容。序列化仍用 `jsonDumps`（不是 `lib/fsx.js` 的 `atomicWriteJson`）：
 * 后者的 `jsonText` 会**按键排序并补一个结尾换行**，与本模块逐字节照抄
 * `generation_eval.py`（`Path.write_text(json.dumps(..., indent=2))`）的落盘格式不符。
 *
 * @param {string} runDir - 实验目录。
 * @param {string} name - job 文件名。
 * @param {Record<string, unknown>} job - job 对象。
 * @returns {void}
 */
export function _writeJob(runDir, name, job) {
  const path = join(String(runDir), JOBS_DIR, String(name))
  withFileLock(path, {}, () => {
    atomicWriteText(path, jsonDumps(job, { indent: '  ' }))
  })
}

/** 源实现里私有函数的公开别名。 */
export const writeJob = _writeJob
export const _write_job = _writeJob

/** {@link _updateJobInPlace} 的返回值：进入临界区时 job 文件已不存在（并发删除）。 */
export const JOB_FILE_GONE = Symbol('JOB_FILE_GONE')

/**
 * 锁内的"重读 → 就地修改 → 原子写回"。**这是 job 文件唯一的读-改-写入口。**
 *
 * 为什么必须重读而不是用调用方手里的快照：`generate` 的读与写之间隔着一整个生成子进程
 * （超时上限 30 分钟），期间 `import-blinds` 完全可能已经把 `soft` 写回。用载入时的旧快照
 * 整份写回，后写的会把先写的整个字段覆盖掉 —— 这正是 EVAL-10。
 *
 * 锁在**文件级**（`<job>.json.lock`），且只覆盖本函数的临界区，不覆盖生成子进程。
 *
 * @param {string} runDir - 实验目录。
 * @param {string} name - job 文件名。
 * @param {(job: Record<string, unknown>) => unknown} mutate - 就地修改 job；返回 `false`
 *   表示**放弃写回**（此时不落盘，返回值即 `false`）。
 * @returns {true|false|typeof JOB_FILE_GONE} `true` 已写回；`false` 被 `mutate` 放弃；
 *   {@link JOB_FILE_GONE} 文件已不存在。
 */
export function _updateJobInPlace(runDir, name, mutate) {
  const path = join(String(runDir), JOBS_DIR, String(name))
  return withFileLock(path, {}, () => {
    if (!existsFile(path)) return JOB_FILE_GONE
    const job = JSON.parse(readTextSig(path))
    if (mutate(job) === false) return false
    atomicWriteText(path, jsonDumps(job, { indent: '  ' }))
    return true
  })
}

/** 源实现里私有函数的公开别名。 */
export const updateJobInPlace = _updateJobInPlace
export const _update_job_in_place = _updateJobInPlace

/**
 * 尚未生成正文的 job 名（`generation` 为真值且 `strip()` 非空才算已生成）。
 * @param {Record<string, Record<string, unknown>>} jobs - job 表。
 * @returns {string[]} job 名（保持 `jobs` 的插入顺序）。
 */
export function _pendingJobs(jobs) {
  return Object.entries(jobs)
    .filter(([, job]) => !String(job.generation || '').trim())
    .map(([name]) => name)
}

/** 源实现里私有函数的公开别名。 */
export const pendingJobs = _pendingJobs
export const _pending_jobs = _pendingJobs

/**
 * `prompt_hash` 与当前 `prompt` 是否不一致（= prompt 被改动过）。
 *
 * `prompt_hash` 缺失时用当前 prompt 现算作为期望值（因此"缺 hash"不算不一致）。
 *
 * @param {Record<string, unknown>} job - job。
 * @returns {boolean} 不一致时为 true。
 */
export function _hashMismatch(job) {
  const prompt = String(job.prompt === undefined ? '' : job.prompt)
  const expected = job.prompt_hash || _sha256(prompt)
  return _sha256(prompt) !== expected
}

/** 源实现里私有函数的公开别名。 */
export const hashMismatch = _hashMismatch
export const _hash_mismatch = _hashMismatch

/**
 * 默认子进程后端：`spawnSync`（等价 `subprocess.run(capture_output=True, timeout=1800)`）。
 *
 * 源实现在 Windows 上把 `shlex.split` 的结果直接交给 `subprocess.run`（`shell=False`），
 * 因此 `.cmd`/`.bat` 之类的生成器打不开——本移植照抄这个限制，不做 shell 包装。
 *
 * @param {string[]} argv - 命令与参数（已按 POSIX 规则切分）。
 * @param {{input?: string, env?: Record<string, string>, timeoutMs?: number}} [options] - 选项。
 * @returns {{returncode: number, stdout: string, stderr: string}} 结果；stdout/stderr 已按
 *   `utf-8` + `replace` 解码（等价源实现的 `decode("utf-8", "replace")`）。
 */
export function defaultRunProcess(argv, options = {}) {
  const { spawnSync } = require('node:child_process')
  const result = spawnSync(argv[0], argv.slice(1), {
    input: options.input === undefined ? undefined : Buffer.from(options.input, 'utf8'),
    encoding: 'buffer',
    env: options.env,
    timeout: options.timeoutMs === undefined ? 1800000 : options.timeoutMs,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  if (result.error) throw result.error
  return {
    returncode: result.status === null ? 1 : result.status,
    stdout: Buffer.from(result.stdout ?? []).toString('utf8'),
    stderr: Buffer.from(result.stderr ?? []).toString('utf8'),
  }
}

/**
 * POSIX 规则切分命令行（等价 `shlex.split`，`posix=True, comments=False`）。
 *
 * 支持：单引号原样、双引号内 `\` 只对 `"` `\` `$` `` ` `` 转义、空白分隔、反斜杠转义下一字符。
 * 未闭合的引号 → 抛错（源实现 `shlex.split` 报 `ValueError: No closing quotation`）。
 *
 * @param {string} command - 命令行文本。
 * @returns {string[]} 参数数组。
 * @throws {Error} 引号未闭合，message 为 `No closing quotation`。
 */
export function shlexSplit(command) {
  const tokens = []
  let current = ''
  let started = false
  let index = 0
  const text = String(command)
  while (index < text.length) {
    const char = text[index]
    if (char === "'") {
      started = true
      const end = text.indexOf("'", index + 1)
      if (end < 0) throw new Error('No closing quotation')
      current += text.slice(index + 1, end)
      index = end + 1
      continue
    }
    if (char === '"') {
      started = true
      let cursor = index + 1
      let closed = false
      while (cursor < text.length) {
        const inner = text[cursor]
        if (inner === '\\' && cursor + 1 < text.length && '"\\$`'.includes(text[cursor + 1])) {
          current += text[cursor + 1]
          cursor += 2
          continue
        }
        if (inner === '"') {
          closed = true
          cursor += 1
          break
        }
        current += inner
        cursor += 1
      }
      if (!closed) throw new Error('No closing quotation')
      index = cursor
      continue
    }
    if (char === '\\' && index + 1 < text.length) {
      current += text[index + 1]
      started = true
      index += 2
      continue
    }
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (started) {
        tokens.push(current)
        current = ''
        started = false
      }
      index += 1
      continue
    }
    current += char
    started = true
    index += 1
  }
  if (started) tokens.push(current)
  return tokens
}

/** 源实现里 `shlex.split` 的等价实现（公开导出）。 */
export const shlex_split = shlexSplit

/**
 * 执行生成。
 *
 * `generatorCmd` 缺省 = ManualBackend：仅列出待生成 job（通过 `io.stdout` 收集）。
 * CommandBackend：`generatorCmd` 为一个 shell 命令，stdin 传 job JSON，
 * stdout 收 JSON（可含 `generation` / `model` / `temperature` / `max_tokens`）。
 *
 * 逐条口径（照抄源实现）：
 * - `filterSid` 时只处理该前缀的 pending；`overwrite` 时把该前缀下**已生成**的也加入；
 *   无 `filterSid` + `overwrite` → 处理全部 job；
 * - 单个 job 失败**不中断整批**（`except Exception`），失败项收进 `failed`，错误文案截断 300 字符；
 * - 成功路径写回 `generation` / `generated_at` / `attempt`（`overwrite` 时 +1）+
 *   非 null 的 `model`/`temperature`/`max_tokens`；
 * - 空 `generatorCmd` → `Error('generator 命令为空')`；
 * - `prompt_hash` 不一致 → 计入 `failed`，**不写回**（该 job 的 generation 变更被丢弃）；
 * - ManualBackend 只列前 50 个待生成 job，超过时补一行 `…另 N 个（见 <jobs_dir>）`。
 *
 * @param {string} runDir - 实验目录。
 * @param {{generatorCmd?: string|null, filterSid?: string|null, overwrite?: boolean,
 *   env?: Record<string, string>|null, stdout?: (line: string) => void,
 *   stderr?: (line: string) => void, runProcess?: Function, now?: Function}} [options]
 *   关键字参数（源实现的形参 + 本移植新增的 `stdout`/`stderr` 收集器与两个注入钩子）。
 * @returns {{completed: number, pending: number, failed: Array<{job: string, error: string}>, manual: boolean}}
 *   结果。
 * @throws {Error} `generatorCmd` 为非空但切分后为空（`generator 命令为空`）。
 * @remarks 副作用：写回 job 文件（仅为成功项）。
 */
export function runGenerate(runDir, options = {}) {
  const generatorCmd = options.generatorCmd === undefined ? null : options.generatorCmd
  const filterSid = options.filterSid === undefined ? null : options.filterSid
  const overwrite = options.overwrite === undefined ? false : options.overwrite
  const stdout = typeof options.stdout === 'function' ? options.stdout : () => {}
  const stderr = typeof options.stderr === 'function' ? options.stderr : () => {}
  const runProcess = options.runProcess ?? dependencies.runProcess ?? defaultRunProcess
  const now = options.now ?? _nowIso

  const baseEnv = options.env === undefined || options.env === null ? process.env : options.env
  const processEnv = {
    ...baseEnv,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
  const [manifest, jobs, missingJobs] = loadRun(runDir)
  void manifest
  if (missingJobs.length > 0) {
    // 不静默：缺文件的实验目录在 report/export 阶段会硬失败，这里先如实说明本次只处理存在的 job。
    stderr(`EVAL_RUN_JOB_MISSING: manifest.order 列出但磁盘上不存在 ${missingJobs.length} 个 job`
      + `（${missingJobs.slice(0, 5).join(', ')}${missingJobs.length > 5 ? ' 等' : ''}）；本次只处理实际存在的 job`)
  }
  let pending = _pendingJobs(jobs)
  if (filterSid) {
    pending = pending.filter((name) => name.startsWith(filterSid))
    const donePool = Object.keys(jobs).filter((name) => name.startsWith(filterSid) && !pending.includes(name))
    if (overwrite) pending = pending.concat(donePool)
  } else if (overwrite) {
    pending = Object.keys(jobs)
  }
  if (!generatorCmd) {
    const jobsDir = join(String(runDir), JOBS_DIR)
    stdout(`[ManualBackend] ${pending.length} 个待生成 job。`)
    stdout('把每个 job 的 prompt 交给任意模型，将正文写回其 \'generation\' 字段后运行 report。')
    for (const name of pending.slice(0, 50)) {
      const job = jobs[name]
      stdout(`  - ${name}  [${job.variant}/${job.blind_label}] -> ${join(jobsDir, name)}`)
    }
    if (pending.length > 50) {
      stdout(`  …另 ${pending.length - 50} 个（见 ${jobsDir}）`)
    }
    return { completed: 0, pending: pending.length, failed: [], manual: true }
  }

  const argv = shlexSplit(generatorCmd)
  if (argv.length === 0) throw new Error('generator 命令为空')
  let completed = 0
  /** @type {Array<{job: string, error: string}>} */
  const failed = []
  const total = pending.length
  for (let index = 0; index < pending.length; index += 1) {
    const name = pending[index]
    const job = jobs[name]
    const payload = {
      scenario_id: job.scenario_id,
      variant: job.variant,
      blind_label: job.blind_label,
      chapter: job.chapter,
      task: job.task,
      prompt: job.prompt,
    }
    let generation
    let out
    try {
      const result = runProcess(argv, {
        input: jsonDumps(payload),
        env: processEnv,
        timeoutMs: 1800000,
      })
      const outText = String(result.stdout === undefined || result.stdout === null ? '' : result.stdout)
      const errText = String(result.stderr === undefined || result.stderr === null ? '' : result.stderr)
      if (result.returncode !== 0) {
        throw new Error(errText.trim().slice(0, 400) || `exit ${result.returncode}`)
      }
      out = JSON.parse(outText || '{}')
      generation = String(out.generation || '').trim()
      if (!generation) {
        throw new Error(`generator stdout 无 generation 字段; stdout=${outText.slice(0, 200)}`)
      }
    } catch (error) {
      // noqa: BLE001 —— 单个 job 失败不应中断整批
      failed.push({ job: name, error: errorMessage(error).slice(0, 300) })
      stderr(`[${index + 1}/${total}] FAIL ${name}: ${errorMessage(error).slice(0, 120)}`)
      continue
    }
    // 读-改-写整体进锁并**重读**：生成子进程可能跑了很久，期间 import-blinds 可能已写回 soft。
    // 用上面 `jobs[name]` 的旧快照整份写回会把 soft 整个丢掉（EVAL-10）。
    const applied = _updateJobInPlace(runDir, name, (fresh) => {
      // prompt_hash 只取决于 prompt / prompt_hash，本次改动不碰这两个字段，可以先判后改。
      if (_hashMismatch(fresh)) return false
      fresh.generation = generation
      const attempt = Number.parseInt(String(fresh.attempt || 1), 10) || 1
      fresh.attempt = overwrite ? attempt + 1 : attempt
      fresh.generated_at = now()
      for (const key of ['model', 'temperature', 'max_tokens']) {
        if (out[key] !== undefined && out[key] !== null) fresh[key] = out[key]
      }
      return true
    })
    if (applied === false) {
      failed.push({ job: name, error: 'prompt_hash mismatch（prompt 被改动）' })
      stderr(`[${index + 1}/${total}] FAIL ${name}: prompt_hash mismatch`)
      continue
    }
    if (applied === JOB_FILE_GONE) {
      failed.push({ job: name, error: 'job 文件在写回前消失' })
      stderr(`[${index + 1}/${total}] FAIL ${name}: job 文件在写回前消失`)
      continue
    }
    completed += 1
    stdout(`[${index + 1}/${total}] OK  ${name} (${job.variant}/${job.blind_label})`)
  }
  return { completed, pending: pending.length, failed, manual: false }
}

/** 源实现的 camelCase 别名。 */
export const run_generate = runGenerate

/**
 * 导出软评文件：只给 `blind_label` / `task` / `generation`，**不露 variant**。
 *
 * @param {string} runDir - 实验目录。
 * @param {string} outPath - 导出路径（`json.dumps(data, ensure_ascii=False, indent=2)`，无结尾换行）。
 * @returns {Record<string, unknown>} 导出的数据。
 * @throws {Error} `code: 'EVAL_RUN_MISSING'` 缺 manifest；或 `code: 'EVAL_RUN_JOB_MISSING'`
 *   —— `manifest.order` 列出的 job 文件缺失（旧实现在这里崩在裸 `TypeError` 上）。
 */
export function exportBlinds(runDir, outPath) {
  const [manifest, jobs, missingJobs] = loadRun(runDir)
  if (missingJobs.length > 0) throw missingJobsFault(missingJobs)
  const items = []
  for (const name of manifest.order) {
    const job = jobs[name]
    items.push({
      scenario_id: job.scenario_id,
      type: job.type,
      blind_label: job.blind_label,
      task: job.task,
      generation: job.generation === undefined ? null : job.generation,
      soft: null,
    })
  }
  const data = {
    experiment: manifest.experiment,
    note: '软评指标 1-5：character_consistency/context_utilization/no_irrelevant_pollution/narrative_naturalness/overall_quality。组名已隐藏为 X/Y/Z，请按正文盲评。',
    items,
  }
  atomicWriteText(String(outPath), jsonDumps(data, { indent: '  ' }))
  return data
}

/** 源实现的 camelCase 别名。 */
export const export_blinds = exportBlinds

/**
 * 按 `(scenario_id, blind_label)` 解盲，把人工 soft 分写回对应 job。
 *
 * 逐条口径（照抄源实现）：`soft` 为 null 的项**跳过**（不计入 missing）；
 * `(sid, label)` 在盲映射里找不到 → `missing` 收 `"<sid>/<label>"`；
 * 映射里有变体但 job 文件不存在 → `missing` 收 job 文件名。
 *
 * 写回走 {@link _updateJobInPlace}：锁内**重读**后只改 `soft`，因此并发跑着的 `generate`
 * 刚落下的 `generation` 不会被这份（载入时的）旧快照覆盖掉。
 *
 * @param {string} runDir - 实验目录。
 * @param {string} inPath - 回填文件（`utf-8-sig` 读取）。
 * @returns {{updated: number, missing: string[]}} 结果。
 */
export function importBlinds(runDir, inPath) {
  const [manifest, jobs] = loadRun(runDir)
  const data = JSON.parse(readTextSig(String(inPath)))
  let updated = 0
  /** @type {string[]} */
  const missing = []
  const items = isMapping(data) && Array.isArray(data.items) ? data.items : []
  for (const item of items) {
    const sid = String(item.scenario_id === undefined ? '' : item.scenario_id)
    const label = String(item.blind_label === undefined ? '' : item.blind_label)
    const soft = item.soft
    if (soft === undefined || soft === null) continue
    let variant = null
    const scenarioMap = (manifest.blind_map || {})[sid] || {}
    for (const [candidateVariant, candidateLabel] of Object.entries(scenarioMap)) {
      if (candidateLabel === label) {
        variant = candidateVariant
        break
      }
    }
    if (variant === null) {
      missing.push(`${sid}/${label}`)
      continue
    }
    const name = _jobFileName(sid, variant)
    if (jobs[name] === undefined) {
      missing.push(name)
      continue
    }
    const applied = _updateJobInPlace(runDir, name, (job) => {
      job.soft = soft
    })
    if (applied === JOB_FILE_GONE) {
      missing.push(name)
      continue
    }
    updated += 1
  }
  return { updated, missing }
}

/** 源实现的 camelCase 别名。 */
export const import_blinds = importBlinds

// ---------------------------------------------------------------------------
// M6.1 打分与报告
// ---------------------------------------------------------------------------

/**
 * 单 job 硬指标 + 诊断（retrieval miss 与 generation ignored 分离）。
 *
 * - `packet_supply` = required_facts 出现在 **prompt** 里的比例；
 * - `utilization` = 出现在 prompt 里的事实中，也出现在正文里的比例；
 * - `retrieval_miss` = 没进 prompt 的 required_facts；
 * - `ignored` = 进了 prompt 但没进正文的 required_facts；
 * - `hallucinated_facts` = forbidden_facts 出现在正文里的项（保序）。
 *
 * @param {Record<string, unknown>} job - job 对象。
 * @returns {Record<string, unknown>} 指标对象。
 */
export function _jobMetrics(job) {
  const required = job.required_facts || []
  const forbidden = job.forbidden_facts || []
  const prompt = String(job.prompt || '')
  const text = String(job.generation || '')
  const supplied = required.filter((fact) => prompt.includes(fact))
  const used = required.filter((fact) => text.includes(fact))
  const utilized = supplied.filter((fact) => text.includes(fact))
  const leaks = forbidden.filter((fact) => text.includes(fact))
  return {
    required_fact_coverage: required.length > 0 ? round4(used.length / required.length) : null,
    packet_supply: required.length > 0 ? round4(supplied.length / required.length) : null,
    utilization: supplied.length > 0 ? round4(utilized.length / supplied.length) : null,
    canon_violations: leaks.length,
    secret_leaks: leaks.length,
    continuity_errors: leaks.length > 0 ? 1 : 0,
    hallucinated_facts: [...leaks],
    retrieval_miss: required.filter((fact) => !prompt.includes(fact)),
    ignored: supplied.filter((fact) => !text.includes(fact)),
    soft: job.soft || {},
  }
}

/** 源实现里私有函数的公开别名。 */
export const jobMetrics = _jobMetrics
export const _job_metrics = _jobMetrics

/**
 * 均值（只统计数值项；`None`/非数值被忽略），`round(x, 4)`；空集 → `null`。
 * @param {Array<number|null>} values - 值数组。
 * @returns {number|null} 均值。
 */
export function _mean(values) {
  const nums = values.filter((value) => typeof value === 'number' && Number.isFinite(value))
  if (nums.length === 0) return null
  return round4(nums.reduce((sum, value) => sum + value, 0) / nums.length)
}

/** 源实现里私有函数的公开别名。 */
export const mean = _mean
export const _mean_compat = _mean

/**
 * 每个变体的汇总。`{arm: null}` 表示该变体**没有任何**打分行（源实现的空行分支）。
 *
 * 软指标：只在存在非空 `soft` 时追加 `soft` 键；键集合是各行 `soft` 键的**并集**并按
 * UTF-8 码点序排序；每个键的均值只统计数值项。
 *
 * @param {Record<string, Array<Record<string, unknown>>>} metricsByArm - `{A: [...], B: [...], Oracle: [...]}`。
 * @returns {Record<string, Record<string, unknown>|null>} 汇总（键顺序为 `A`/`B`/`Oracle`）。
 */
export function _armSummary(metricsByArm) {
  /** @type {Record<string, Record<string, unknown>|null>} */
  const summary = {}
  for (const arm of EXPERIMENT_VARIANTS) {
    const rows = metricsByArm[arm] || []
    if (rows.length === 0) {
      summary[arm] = null
      continue
    }
    summary[arm] = {
      n: rows.length,
      coverage: _mean(rows.map((row) => row.required_fact_coverage)),
      packet_supply: _mean(rows.map((row) => row.packet_supply)),
      utilization: _mean(rows.map((row) => row.utilization)),
      canon_violations: rows.reduce((sum, row) => sum + row.canon_violations, 0),
      secret_leaks: rows.reduce((sum, row) => sum + row.secret_leaks, 0),
      hallucinations: rows.reduce((sum, row) => sum + row.hallucinated_facts.length, 0),
    }
    const softs = rows.map((row) => row.soft).filter((soft) => soft && Object.keys(soft).length > 0)
    if (softs.length > 0) {
      const keys = new Set()
      for (const soft of softs) {
        if (isMapping(soft)) for (const key of Object.keys(soft)) keys.add(key)
      }
      /** @type {Record<string, number|null>} */
      const softSummary = {}
      for (const key of [...keys].sort(compareCodePoints)) {
        softSummary[key] = _mean(softs
          .filter((soft) => isMapping(soft) && typeof soft[key] === 'number')
          .map((soft) => soft[key]))
      }
      summary[arm].soft = softSummary
    }
  }
  return summary
}

/** 源实现里私有函数的公开别名。 */
export const armSummary = _armSummary
export const _arm_summary = _armSummary

/**
 * `b[key] - a[key]`（`round(x, 4)`）；任一侧缺失或该键为 null → `null`。
 * @param {Record<string, unknown>|null} a - 减数侧。
 * @param {Record<string, unknown>|null} b - 被减数侧。
 * @param {string} key - 比较的键。
 * @returns {number|null} 差值。
 */
export function _delta(a, b, key) {
  if (!a || !b || a[key] === null || a[key] === undefined || b[key] === null || b[key] === undefined) {
    return null
  }
  return round4(Number(b[key]) - Number(a[key]))
}

/** 源实现里私有函数的公开别名。 */
export const delta = _delta
export const _delta_compat = _delta

/**
 * 对已填 `generation` 的 job 打分并生成四层报告 + Gain/Gap + 污染检测。
 *
 * 逐条口径（照抄源实现）：
 * - **只处理 `manifest.order` 里列出的 job**（不在 order 里的 job 文件被完全忽略）；
 * - `generation` 为空 → 跳过（不计入 `generated_jobs`）；
 * - `prompt_hash` 不一致 → 收进 `pollution` 且**跳过评分**（但 `generated_jobs` 仍计入）；
 * - `by_type` 的键按 UTF-8 码点序排序输出；
 * - 每个变体的 `diagnostics` 各自重扫一遍 order（与总览相互独立）；
 * - 报告写回 `<run_dir>/report.json`（`json.dumps(..., ensure_ascii=False, indent=2)`）。
 *
 * @param {string} runDir - 实验目录。
 * @param {{now?: Function}} [options] - 注入点（缺省 {@link _nowIso}）。
 * @returns {Record<string, unknown>} 报告（同时落盘）。
 * @throws {Error} `code: 'EVAL_RUN_JOB_MISSING'` —— `manifest.order` 列出的 job 文件缺失
 *   （旧实现在这里崩在裸 `TypeError` 上）。
 */
export function runReport(runDir, options = {}) {
  const now = options.now ?? _nowIso
  const [manifest, jobs, missingJobs] = loadRun(runDir)
  if (missingJobs.length > 0) throw missingJobsFault(missingJobs)
  const order = Array.isArray(manifest.order) ? manifest.order : []
  /** @type {Record<string, Record<string, Record<string, unknown>>>} */
  const perScenario = {}
  /** @type {Record<string, Array<Record<string, unknown>>>} */
  const metricsByArm = {}
  for (const arm of EXPERIMENT_VARIANTS) metricsByArm[arm] = []
  /** @type {Record<string, Record<string, Array<Record<string, unknown>>>>} */
  const byType = {}
  /** @type {Array<{job: string, error: string}>} */
  const pollution = []
  for (const name of order) {
    const job = jobs[name]
    if (!String(job.generation || '').trim()) continue
    if (_hashMismatch(job)) {
      pollution.push({ job: name, error: 'prompt_hash mismatch（prompt 与生成时不一致，跳过评分）' })
      continue
    }
    const metrics = _jobMetrics(job)
    const sid = job.scenario_id
    if (perScenario[sid] === undefined) perScenario[sid] = {}
    perScenario[sid][job.variant] = metrics
    metricsByArm[job.variant].push(metrics)
    const typeName = String(job.type || '?')
    if (byType[typeName] === undefined) {
      /** @type {Record<string, Array<Record<string, unknown>>>} */
      const grouped = {}
      for (const arm of EXPERIMENT_VARIANTS) grouped[arm] = []
      byType[typeName] = grouped
    }
    byType[typeName][job.variant].push(metrics)
  }

  const overall = _armSummary(metricsByArm)
  /** @type {Record<string, unknown>} */
  const typeSummary = {}
  for (const typeName of Object.keys(byType).sort(compareCodePoints)) {
    typeSummary[typeName] = _armSummary(byType[typeName])
  }

  /** @type {Record<string, unknown>} */
  const diagnostics = {}
  for (const arm of EXPERIMENT_VARIANTS) {
    /** @type {Record<string, string[]>} */
    const miss = {}
    /** @type {Record<string, string[]>} */
    const ignored = {}
    /** @type {Array<{scenario: string, facts: string[]}>} */
    const contradicted = []
    for (const name of order) {
      const job = jobs[name]
      if (job.variant !== arm || !String(job.generation || '').trim()) continue
      if (_hashMismatch(job)) continue
      const metrics = _jobMetrics(job)
      if (metrics.retrieval_miss.length > 0) miss[job.scenario_id] = metrics.retrieval_miss
      if (metrics.ignored.length > 0) ignored[job.scenario_id] = metrics.ignored
      if (metrics.hallucinated_facts.length > 0) {
        contradicted.push({ scenario: job.scenario_id, facts: metrics.hallucinated_facts })
      }
    }
    diagnostics[arm] = { retrieval_miss: miss, generation_ignored: ignored, contradicted }
  }

  const generatedCount = order.filter((name) => String(jobs[name].generation || '').trim()).length
  const jobCount = manifest.job_count
  const report = {
    experiment: manifest.experiment,
    created_at: now(),
    compiler_version: manifest.compiler_version,
    corpus_version: manifest.corpus_version,
    retriever: manifest.retriever,
    job_count: jobCount,
    generated_jobs: generatedCount,
    pending_jobs: jobCount - generatedCount,
    pollution,
    overall,
    by_type: typeSummary,
    per_scenario: perScenario,
    gains: {
      compiler_gain: {
        coverage: _delta(overall.A, overall.B, 'coverage'),
        utilization: _delta(overall.A, overall.B, 'utilization'),
        secret_leaks: _delta(overall.A, overall.B, 'secret_leaks'),
      },
      oracle_gap: {
        coverage: _delta(overall.B, overall.Oracle, 'coverage'),
        utilization: _delta(overall.B, overall.Oracle, 'utilization'),
        secret_leaks: _delta(overall.B, overall.Oracle, 'secret_leaks'),
      },
    },
    diagnostics,
  }
  atomicWriteText(join(String(runDir), 'report.json'), jsonDumps(report, { indent: '  ' }))
  return report
}

/** 源实现的 camelCase 别名。 */
export const run_report = runReport

/**
 * 渲染报告摘要（源实现的 `_print_report`）。
 *
 * 栏宽逐字照抄源实现：`{'arm':8s} {'n':>3s} {'cov':>7s} {'supply':>7s} {'util':>7s}
 * {'leak':>5s} {'hallu':>5s}`；无生成的分支打 `"{arm:8s}   –   （无生成）"`。
 *
 * @param {Record<string, unknown>} report - 报告。
 * @returns {string} 文本（`\n` 连接，无结尾换行）。
 */
export function _printReport(report) {
  const lines = [
    `experiment: ${report.experiment} | jobs ${report.generated_jobs}/${report.job_count} `
    + `| pollution ${report.pollution.length}`,
    `${'arm'.padEnd(8, ' ')} ${String('n').padStart(3, ' ')} ${String('cov').padStart(7, ' ')} `
    + `${String('supply').padStart(7, ' ')} ${String('util').padStart(7, ' ')} `
    + `${String('leak').padStart(5, ' ')} ${String('hallu').padStart(5, ' ')}`,
  ]
  const pad = (value, width, align) => {
    const text = String(value)
    return align === 'right' ? text.padStart(width, ' ') : text.padEnd(width, ' ')
  }
  /**
   * 复刻 Python `f"{value:>7s}"`：`None` 渲染成 `None`，整数浮点按 `str()`（带 `.0`），
   * 再按宽度右对齐（超出宽度不截断，与 Python 一致）。
   * @param {unknown} value - 待渲染值。
   * @param {number} width - 栏宽。
   * @returns {string} 渲染后的单元格文本。
   */
  const cell = (value, width) => {
    const text = pyStr(value)
    return text.length >= width ? text : ' '.repeat(width - text.length) + text
  }
  for (const arm of EXPERIMENT_VARIANTS) {
    const row = (report.overall || {})[arm]
    if (!row) {
      lines.push(`${pad(arm, 8, 'left')}   –   （无生成）`)
      continue
    }
    lines.push(`${pad(arm, 8, 'left')} ${String(row.n).padStart(3, ' ')} ${cell(row.coverage, 7)} `
      + `${cell(row.packet_supply, 7)} ${cell(row.utilization, 7)} `
      + `${String(row.secret_leaks).padStart(5, ' ')} ${String(row.hallucinations).padStart(5, ' ')}`)
  }
  const gains = report.gains
  lines.push(`Compiler Gain (B-A): coverage=${pyStr(gains.compiler_gain.coverage)} `
    + `utilization=${pyStr(gains.compiler_gain.utilization)} leaks=${pyStr(gains.compiler_gain.secret_leaks)}`)
  lines.push(`Oracle Gap (Oracle-B): coverage=${pyStr(gains.oracle_gap.coverage)} `
    + `utilization=${pyStr(gains.oracle_gap.utilization)} leaks=${pyStr(gains.oracle_gap.secret_leaks)}`)
  return lines.join('\n')
}

/** 源实现里私有函数的公开别名。 */
export const printReport = _printReport
export const _print_report = _printReport

/**
 * 源实现的顶层用法说明（`__main__` 里那段多行字符串，逐字照抄）。
 *
 * `python` 前缀被保留：它是源实现的原文，也是作者在技能文档里看到的命令。
 * @type {string}
 */
export const GENERATION_EVAL_USAGE = '用法:\n'
  + '  python generation_eval.py prepare <root> --scenarios <file.json> --out <dir>\n'
  + '  python generation_eval.py score --cases <dir|file>\n'
  + '  python generation_eval.py batch <root> --scenarios <file.json> --out <dir> [--experiment e] [--seed n] [--force]\n'
  + '  python generation_eval.py generate --run <dir> [--generator CMD] [--filter <sid>] [--overwrite]\n'
  + '  python generation_eval.py export-blinds --run <dir> --out <file.json>\n'
  + '  python generation_eval.py import-blinds --run <dir> --in <file.json>\n'
  + '  python generation_eval.py report --run <dir>'

/**
 * 取选项值（`--name value` 或 `--name=value`）。
 * @param {string[]} args - 参数数组。
 * @param {string} name - 选项名（含 `--`）。
 * @param {number} index - 当前下标。
 * @returns {{ok: true, value: string|null, next: number}|{ok: false, message: string}} 取值结果。
 */
function takeOption(args, name, index) {
  const token = args[index]
  if (token === name) {
    if (index + 1 >= args.length) return { ok: false, message: `argument ${name}: expected one argument` }
    return { ok: true, value: args[index + 1], next: index + 2 }
  }
  if (token.startsWith(`${name}=`)) {
    return { ok: true, value: token.slice(name.length + 1), next: index + 1 }
  }
  return { ok: false, message: '' }
}

/**
 * 解析整数选项值（argparse 的 `type=int`）。
 * @param {string} raw - 原样值。
 * @param {string} name - 选项名。
 * @returns {{ok: true, value: number}|{ok: false, message: string}} 结果。
 */
function takeInt(raw, name) {
  if (!/^[+-]?\d+$/u.test(raw)) return { ok: false, message: `argument ${name}: invalid int value: '${raw}'` }
  return { ok: true, value: Number.parseInt(raw, 10) }
}

/**
 * 带收集器的 `print` 包壳。
 * @returns {{stdout: string[], stderr: string[], write: (line: string) => void,
 *   writeErr: (line: string) => void}} 收集器。
 */
function collector() {
  const stdout = []
  const stderr = []
  return {
    stdout,
    stderr,
    write: (line) => stdout.push(line),
    writeErr: (line) => stderr.push(line),
  }
}

/**
 * 汇总 stdout / stderr 行。
 * @param {string[]} lines - 行数组。
 * @returns {string} 文本。
 */
function joinLines(lines) {
  return lines.map((line) => `${line}\n`).join('')
}

/**
 * 子命令分发（源实现的 `__main__` 分发逻辑）。
 *
 * `prepare` / `score` / `batch` / `generate` / `export-blinds` / `import-blinds` / `report`；
 * 未知或缺失子命令 → `exitCode: 2`，stderr 为用法说明（逐字照抄源实现）。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string, stdout?: Function, stderr?: Function, runProcess?: Function,
 *   now?: Function}} [io] - 注入点：`cwd` 解析相对路径；`stdout`/`stderr` 收集行；
 *   `runProcess`/`now` 透传给 {@link runGenerate}。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function runGenerationEvalCli(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  const sink = collector()
  const out = typeof io.stdout === 'function' ? io.stdout : sink.write
  const err = typeof io.stderr === 'function' ? io.stderr : sink.writeErr
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const finish = (exitCode, data = null) => ({
    ok: exitCode === 0,
    exitCode,
    stdout: joinLines(sink.stdout),
    stderr: joinLines(sink.stderr),
    data,
  })
  const command = args.length > 0 ? args[0] : null
  const rest = args.slice(1)
  // 参数解析失败必须把 `parsed.message` 送到 stderr：旧实现只 `return finish(2)`，
  // 于是退出码是 2、stderr 却是空的，使用者看不到任何原因（EVAL-03）。
  // `-h/--help` 的 message 是哨兵值 `'help'`，按用法说明输出（与未知子命令分支一致）。
  const failParse = (parsed) => {
    err(parsed.message === 'help' ? GENERATION_EVAL_USAGE : parsed.message)
    return finish(2)
  }
  // 评估域稳定错误码 → 退出码 3 + stderr 一行可读原因（不崩栈、不打印调用栈）。
  const guarded = (body) => {
    try {
      return body()
    } catch (error) {
      if (error !== null && typeof error === 'object' && EVAL_FAULT_CODES.has(error.code)) {
        err(errorMessage(error))
        return finish(3)
      }
      throw error
    }
  }
  const known = ['prepare', 'score', 'batch', 'generate', 'export-blinds', 'import-blinds', 'report']
  if (command === null || !known.includes(command)) {
    err(GENERATION_EVAL_USAGE)
    return finish(2)
  }
  if (command === 'prepare') {
    const parsed = parsePrepareArgv(rest)
    if (!parsed.ok) return failParse(parsed)
    return guarded(() => {
      const prepared = prepare(resolve(cwd, parsed.root), resolve(cwd, parsed.scenarios), resolve(cwd, parsed.out))
      out(`prepared ${prepared.length} scenarios -> ${parsed.out}`)
      return finish(0, prepared)
    })
  }
  if (command === 'score') {
    const parsed = parseScoreArgv(rest)
    if (!parsed.ok) return failParse(parsed)
    const cases = resolve(cwd, parsed.cases)
    const paths = isDirectory(cases)
      ? readdirSync(cases).filter((name) => name.endsWith('.json')).sort(compareCodePoints)
        .map((name) => join(cases, name))
      : [cases]
    const reports = []
    for (const path of paths) {
      const record = JSON.parse(readTextSig(path))
      if (isMapping(record) && Object.hasOwn(record, 'arms')) reports.push(scoreGeneration(record))
    }
    out(jsonDumps(reports, { indent: '  ' }))
    return finish(0, reports)
  }
  if (command === 'batch') {
    const parsed = parseBatchArgv(rest)
    if (!parsed.ok) return failParse(parsed)
    return guarded(() => {
      let manifest
      try {
        manifest = buildExperiment(resolve(cwd, parsed.root), resolve(cwd, parsed.scenarios), resolve(cwd, parsed.out), {
          experiment: parsed.experiment,
          seed: parsed.seed,
          force: parsed.force,
        })
      } catch (error) {
        if (error instanceof FileExistsError) {
          err(`BATCH_ABORT: ${errorMessage(error)}`)
          return finish(3)
        }
        throw error
      }
      out(`batch ok: experiment=${manifest.experiment} scenarios=${manifest.scenario_count} `
        + `jobs=${manifest.job_count} -> ${parsed.out}`)
      out(`  compiler_version=${manifest.compiler_version.slice(0, 12)}… corpus_version=${manifest.corpus_version.slice(0, 12)}…`)
      out('  下一步：填 generation（手工或 --generator），再跑 report')
      return finish(0, manifest)
    })
  }
  if (command === 'generate') {
    const parsed = parseGenerateArgv(rest)
    if (!parsed.ok) return failParse(parsed)
    const result = runGenerate(resolve(cwd, parsed.run), {
      generatorCmd: parsed.generator,
      filterSid: parsed.filterSid,
      overwrite: parsed.overwrite,
      stdout: out,
      stderr: err,
      runProcess: io.runProcess,
      now: io.now,
    })
    if (result.manual) return finish(0, result)
    for (const failure of result.failed) err(`GENERATE_FAIL: ${failure.job}: ${failure.error}`)
    out(`generate ok: completed=${result.completed} failed=${result.failed.length}`)
    return finish(result.failed.length ? 2 : 0, result)
  }
  if (command === 'export-blinds') {
    const parsed = parseRunOutArgv(rest)
    if (!parsed.ok) return failParse(parsed)
    return guarded(() => {
      const data = exportBlinds(resolve(cwd, parsed.run), resolve(cwd, parsed.out))
      out(`exported ${data.items.length} items -> ${parsed.out}（soft 填好后 import-blinds 回填）`)
      return finish(0, data)
    })
  }
  if (command === 'import-blinds') {
    const parsed = parseRunInArgv(rest)
    if (!parsed.ok) return failParse(parsed)
    return guarded(() => {
      const result = importBlinds(resolve(cwd, parsed.run), resolve(cwd, parsed.inPath))
      if (result.missing.length > 0) {
        err(`IMPORT_WARN: 无法匹配 ${result.missing.length} 项（${JSON.stringify(result.missing.slice(0, 5))}）`)
      }
      out(`import ok: updated=${result.updated}`)
      return finish(result.missing.length ? 1 : 0, result)
    })
  }
  const parsed = parseReportArgv(rest)
  if (!parsed.ok) return failParse(parsed)
  return guarded(() => {
    const runDir = resolve(cwd, parsed.run)
    const report = runReport(runDir, { now: io.now })
    if (!parsed.noPrint) out(_printReport(report))
    out(`report ok -> ${join(runDir, 'report.json')}`)
    return finish(0, report)
  })
}

/** 源实现里 `__main__` 的 camelCase 别名（返回 exitCode）。 */
export function runCli(argv = null, io = {}) {
  return runGenerationEvalCli(argv, io).exitCode
}

/**
 * `prepare` 子命令参数（`<root> --scenarios <file> --out <dir>`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, root: string, scenarios: string, out: string}|{ok: false, message: string}} 结果。
 */
export function parsePrepareArgv(args) {
  let root = null
  let scenarios = null
  let out = null
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    const forScenarios = takeOption(args, '--scenarios', index)
    if (forScenarios.ok) {
      if (forScenarios.value === null) return forScenarios
      scenarios = forScenarios.value
      index = forScenarios.next
      continue
    }
    if (token === '--scenarios' || token.startsWith('--scenarios=')) return { ok: false, message: forScenarios.message }
    const forOut = takeOption(args, '--out', index)
    if (forOut.ok) {
      if (forOut.value === null) return forOut
      out = forOut.value
      index = forOut.next
      continue
    }
    if (token === '--out' || token.startsWith('--out=')) return { ok: false, message: forOut.message }
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    if (root === null) {
      root = token
      index += 1
      continue
    }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (root === null) return { ok: false, message: 'the following arguments are required: root' }
  if (scenarios === null) return { ok: false, message: 'the following arguments are required: --scenarios' }
  if (out === null) return { ok: false, message: 'the following arguments are required: --out' }
  return { ok: true, root, scenarios, out }
}

/**
 * `score` 子命令参数（`--cases <dir|file>`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, cases: string}|{ok: false, message: string}} 结果。
 */
export function parseScoreArgv(args) {
  let cases = null
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    const taken = takeOption(args, '--cases', index)
    if (taken.ok) {
      if (taken.value === null) return taken
      cases = taken.value
      index = taken.next
      continue
    }
    if (token === '--cases' || token.startsWith('--cases=')) return { ok: false, message: taken.message }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (cases === null) return { ok: false, message: 'the following arguments are required: --cases' }
  return { ok: true, cases }
}

/**
 * `batch` 子命令参数（`<root> --scenarios <file> --out <dir> [--experiment e] [--seed n] [--force]`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, root: string, scenarios: string, out: string, experiment: string|null,
 *   seed: number|null, force: boolean}|{ok: false, message: string}} 结果。
 */
export function parseBatchArgv(args) {
  let root = null
  let scenarios = null
  let out = null
  let experiment = null
  let seed = null
  let seedSeen = false
  let force = false
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    if (token === '--force') {
      force = true
      index += 1
      continue
    }
    let handled = false
    for (const [name, key] of [['--scenarios', 'scenarios'], ['--out', 'out'], ['--experiment', 'experiment']]) {
      const taken = takeOption(args, name, index)
      if (taken.ok) {
        if (taken.value === null) return taken
        if (key === 'scenarios') scenarios = taken.value
        else if (key === 'out') out = taken.value
        else experiment = taken.value
        index = taken.next
        handled = true
        break
      }
      if (token === name || token.startsWith(`${name}=`)) return { ok: false, message: taken.message }
    }
    if (handled) continue
    const takenSeed = takeOption(args, '--seed', index)
    if (takenSeed.ok) {
      if (takenSeed.value === null) return takenSeed
      const parsed = takeInt(takenSeed.value, '--seed')
      if (!parsed.ok) return parsed
      seed = parsed.value
      seedSeen = true
      index = takenSeed.next
      continue
    }
    if (token === '--seed' || token.startsWith('--seed=')) return { ok: false, message: takenSeed.message }
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    if (root === null) {
      root = token
      index += 1
      continue
    }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (root === null) return { ok: false, message: 'the following arguments are required: root' }
  if (scenarios === null) return { ok: false, message: 'the following arguments are required: --scenarios' }
  if (out === null) return { ok: false, message: 'the following arguments are required: --out' }
  void seedSeen
  return { ok: true, root, scenarios, out, experiment, seed, force }
}

/**
 * `generate` 子命令参数（`--run <dir> [--generator CMD] [--filter <sid>] [--overwrite]`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, run: string, generator: string|null, filterSid: string|null, overwrite: boolean}
 *   |{ok: false, message: string}} 结果。
 */
export function parseGenerateArgv(args) {
  let run = null
  let generator = null
  let filterSid = null
  let overwrite = false
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    if (token === '--overwrite') {
      overwrite = true
      index += 1
      continue
    }
    let handled = false
    for (const [name, key] of [['--run', 'run'], ['--generator', 'generator'], ['--filter', 'filter']]) {
      const taken = takeOption(args, name, index)
      if (taken.ok) {
        if (taken.value === null) return taken
        if (key === 'run') run = taken.value
        else if (key === 'generator') generator = taken.value
        else filterSid = taken.value
        index = taken.next
        handled = true
        break
      }
      if (token === name || token.startsWith(`${name}=`)) return { ok: false, message: taken.message }
    }
    if (handled) continue
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (run === null) return { ok: false, message: 'the following arguments are required: --run' }
  return { ok: true, run, generator, filterSid, overwrite }
}

/**
 * `export-blinds` 子命令参数（`--run <dir> --out <file>`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, run: string, out: string}|{ok: false, message: string}} 结果。
 */
export function parseRunOutArgv(args) {
  let run = null
  let out = null
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    let handled = false
    for (const [name, key] of [['--run', 'run'], ['--out', 'out']]) {
      const taken = takeOption(args, name, index)
      if (taken.ok) {
        if (taken.value === null) return taken
        if (key === 'run') run = taken.value
        else out = taken.value
        index = taken.next
        handled = true
        break
      }
      if (token === name || token.startsWith(`${name}=`)) return { ok: false, message: taken.message }
    }
    if (handled) continue
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (run === null) return { ok: false, message: 'the following arguments are required: --run' }
  if (out === null) return { ok: false, message: 'the following arguments are required: --out' }
  return { ok: true, run, out }
}

/**
 * `import-blinds` 子命令参数（`--run <dir> --in <file>`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, run: string, inPath: string}|{ok: false, message: string}} 结果。
 */
export function parseRunInArgv(args) {
  let run = null
  let inPath = null
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    let handled = false
    for (const [name, key] of [['--run', 'run'], ['--in', 'in']]) {
      const taken = takeOption(args, name, index)
      if (taken.ok) {
        if (taken.value === null) return taken
        if (key === 'run') run = taken.value
        else inPath = taken.value
        index = taken.next
        handled = true
        break
      }
      if (token === name || token.startsWith(`${name}=`)) return { ok: false, message: taken.message }
    }
    if (handled) continue
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (run === null) return { ok: false, message: 'the following arguments are required: --run' }
  if (inPath === null) return { ok: false, message: 'the following arguments are required: --in' }
  return { ok: true, run, inPath }
}

/**
 * `report` 子命令参数（`--run <dir> [--no-print]`）。
 * @param {string[]} args - 子命令后的参数。
 * @returns {{ok: true, run: string, noPrint: boolean}|{ok: false, message: string}} 结果。
 */
export function parseReportArgv(args) {
  let run = null
  let noPrint = false
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: false, message: 'help' }
    if (token === '--no-print') {
      noPrint = true
      index += 1
      continue
    }
    const taken = takeOption(args, '--run', index)
    if (taken.ok) {
      if (taken.value === null) return taken
      run = taken.value
      index = taken.next
      continue
    }
    if (token === '--run' || token.startsWith('--run=')) return { ok: false, message: taken.message }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (run === null) return { ok: false, message: 'the following arguments are required: --run' }
  return { ok: true, run, noPrint }
}

export default {
  ARM_BUILDERS,
  BLIND_LABELS,
  EVAL_FAULT_CODES,
  EVAL_RUN_JOB_MISSING,
  EVAL_RUN_MISSING,
  EVAL_SCENARIO_ID_DUPLICATE,
  EVAL_SCENARIO_ID_UNSAFE,
  EXPERIMENT_VARIANTS,
  FileExistsError,
  GENERATION_EVAL_USAGE,
  JOB_FILE_GONE,
  JOBS_DIR,
  MANIFEST_NAME,
  RETRIEVERS,
  buildExperiment,
  compilerVersion,
  corpusVersion,
  exportBlinds,
  importBlinds,
  loadRun,
  loadScenarios,
  prepare,
  renderPrompt,
  runGenerate,
  runGenerationEvalCli,
  runReport,
  scoreGeneration,
  updateJobInPlace,
}
