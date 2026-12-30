/**
 * Compiler golden-case 验证器（M5：从单元测试进入"小说语义回归测试"）。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/compiler_eval.py`。
 *
 * 用法：
 *     python runtime/compiler_eval.py <novel-root> --cases .eval/golden-cases.json [--json]
 *
 * golden-cases.json 结构（list）：
 *
 *     {
 *       "id": "gc-166-entering-qingpu",
 *       "description": "主角以随从身份随甘执事进青浦口总栈",
 *       "request": {                        # 传给 compile_context 的 ContextRequest
 *         "chapter": 166,
 *         "pov": [{"id": "CHAR-PROTAGONIST", "alias": "主角"}],
 *         "objective": "……",
 *         "history": 2,
 *         "budget_tokens": 4000
 *       },
 *       "perspective": "pov",               # 缺省读 request.perspective，再缺省 "pov"
 *       "must_include": ["青浦口总栈", "账心"],      # 文本子串，必须出现在包的任一 text 字段
 *       "must_not_include": ["验收账由谁改"],        # 文本子串，不得出现在"事实区"
 *       "secret_hint_forbidden": [],        # 可选：这些本体连 does_not_know 保密指针里也不许出现
 *       "budget_max": 4000,                  # 可选：包 used 不得超过（= budget 生效验证）
 *       "require_nonempty": ["current_state", "knowledge.knows"]  # 可选：这些区非空
 *     }
 *
 * 验证口径：
 * - 对每个 case 调 compile_context（Determinism：同 case 跑两次，包文本须逐字节一致）；
 * - 收集 packet 全部 text/constraints/evidence 拼成 blob；
 * - 通过条件：所有 must_include 命中、所有 must_not_include 缺席、used<=budget_max、
 *   require_nonempty 各区非空。
 * - 退出码：0=全过；1=有失败。
 *
 * 跨批次协作者：`compiler.compile_context`。本模块按 `runtime/commit.js` 的既有约定，
 * 用 `createRequire` 惰性解析同目录 `./compiler.js`，并导出 `dependencies` 注入点
 * （键 `compileContext`），使测试可以注入替身而不依赖其它批次的落盘时序。
 *
 * @module runtime/compiler-eval
 */

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { errorMessage, jsonDumps } from '../lib/dsh.js'
import { configureUtf8Stdio } from './cli-io.js'

/** `compile_context`（`compiler.js`，F 批次）的相对 specifier。 */
export const COMPILER_SPECIFIER = './compiler.js'

/** 跨批次协作者缺失时的稳定诊断码。 */
export const COMPILER_EVAL_DEPENDENCY_MISSING = 'COMPILER_EVAL_DEPENDENCY_MISSING'

/**
 * 跨批次协作者无法加载时的**大声失败**。
 *
 * 源实现里 `compiler` 是模块级 import，Python 只有"导入成功"一种结果，因此本类
 * **没有** Python 对应物：它只服务于"另一批次的目标文件尚未落盘"这一移植期状态。
 *
 * @extends Error
 */
export class CompilerEvalDependencyError extends Error {
  /**
   * @param {string} code - 稳定诊断码，本模块只发 {@link COMPILER_EVAL_DEPENDENCY_MISSING}。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文（`specifier` / `cause`）。
   */
  constructor(code, reason, details = {}) {
    super(`${code}: ${reason}`)
    this.name = 'CompilerEvalDependencyError'
    this.code = code
    this.details = details
  }
}

const require = createRequire(import.meta.url)

/**
 * 跨批次协作者注入点。
 *
 * 键 `compileContext` 是 `compiler.js` 的 `compile_context`（`(root, request) => packet`）。
 * 生产运行时保持 `null`（由惰性加载解析）；测试可临时替换为替身，替换后请复原。
 *
 * @type {{compileContext: Function|null}}
 */
export const dependencies = {
  compileContext: null,
}

/** 已加载的跨批次模块（按 specifier 记忆化）。 @type {Map<string, Record<string, unknown>>} */
const lazyModules = new Map()

/**
 * 取 `compiler` 模块命名空间（先看注入点，再惰性加载同目录模块）。
 * @returns {Record<string, unknown>} 模块命名空间。
 * @throws {CompilerEvalDependencyError} 模块缺失或加载失败。
 */
function compilerModule() {
  let loaded = lazyModules.get(COMPILER_SPECIFIER)
  if (loaded === undefined) {
    try {
      loaded = require(COMPILER_SPECIFIER)
    } catch (error) {
      throw new CompilerEvalDependencyError(
        COMPILER_EVAL_DEPENDENCY_MISSING,
        `依赖模块无法加载：${COMPILER_SPECIFIER}：${errorMessage(error)}`,
        { specifier: COMPILER_SPECIFIER, cause: error },
      )
    }
    lazyModules.set(COMPILER_SPECIFIER, loaded)
  }
  return loaded
}

/**
 * 取 `compile_context`（先看注入点，再取惰性模块）。
 * @returns {Function} `(root, request) => packet`。
 * @throws {CompilerEvalDependencyError} 两条路径都取不到时。
 */
function compileContextAndDie() {
  const injected = dependencies.compileContext
  if (typeof injected === 'function') return injected
  const candidate = compilerModule().compile_context
  if (typeof candidate !== 'function') {
    throw new CompilerEvalDependencyError(
      COMPILER_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 compile_context：${COMPILER_SPECIFIER}`,
      { specifier: COMPILER_SPECIFIER },
    )
  }
  return candidate
}

/**
 * `isinstance(value, dict)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义的等价判定（用于 `if not value:` 这类断言）。
 *
 * JS 里 `[]` 与 `{}` 都是真值，而 Python 里它们是假的；`require_nonempty` 的
 * 每个 section 都靠 `if not value` 判空，因此必须显式排除空数组 / 空对象 / 空串 /
 * `0` / `null` / `undefined` / `false`。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} Python 视角下为"真"时返回 true。
 */
function pyTruthy(value) {
  if (value === null || value === undefined) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'boolean') return value
  return true
}

/**
 * Python 真值语义判空的公开别名。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 非空时为 true。
 */
export const isNonEmpty = pyTruthy

/**
 * 读取文本并按 `utf-8-sig` 剥掉 BOM。
 * @param {string} path - 文件路径。
 * @returns {string} 文件内容（无前导 BOM）。
 */
function readTextSig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 读取 golden-cases 文件。
 *
 * 顶层是对象时取 `cases` 键（缺失即空数组）；不是 list 则抛错，文案逐字照抄源实现。
 * 非对象的条目被**静默丢弃**（源实现的列表推导过滤）。
 *
 * @param {string} path - golden-cases JSON 文件路径（相对路径按进程 cwd 解析）。
 * @returns {Array<Record<string, unknown>>} 用例数组（只保留对象条目）。
 * @throws {Error} 顶层不是 list 或 `{cases: list}`，message 为
 *   `golden-cases 文件顶层必须是 list 或 {cases: list}`。
 */
export function loadCases(path) {
  let data = JSON.parse(readTextSig(String(path)))
  if (isMapping(data)) data = data.cases === undefined ? [] : data.cases
  if (!Array.isArray(data)) {
    throw new Error('golden-cases 文件顶层必须是 list 或 {cases: list}')
  }
  return data.filter((entry) => isMapping(entry))
}

/**
 * 收集包内"事实区"文本：knows/canon/truth/current_state/active_threads/recent/retrieved。
 *
 * 注意：`does_not_know` 与 `constraints` 是"保密提示区"——它必须能提到对象名
 * （如『验收账的真相（存在未向本视角公开的真相）』）才能约束模型，
 * 因此不计入本 blob；`must_not_include` 只对事实区断言，避免把保密指针误判为泄漏。
 *
 * 逐项取 `text` / `summary` / `evidence` / `constraint` / `label` 五个键里的字符串，
 * 按**固定顺序**追加（items 的遍历顺序 → 键的固定顺序）。
 *
 * @param {Record<string, unknown>} packet - ChapterContextPacket。
 * @returns {string} 以 `\n` 连接的事实区文本。
 */
export function _collectBlob(packet) {
  /** @type {string[]} */
  const parts = []

  /**
   * @param {unknown} items - 待收集的列表。
   * @returns {void}
   */
  const addList = (items) => {
    if (!Array.isArray(items)) return
    for (const item of items) {
      if (isMapping(item)) {
        for (const key of ['text', 'summary', 'evidence', 'constraint', 'label']) {
          const value = item[key]
          if (typeof value === 'string') parts.push(value)
        }
      } else if (typeof item === 'string') {
        parts.push(item)
      }
    }
  }

  const contract = packet.contract
  if (isMapping(contract)) {
    parts.push(String(contract.objective === undefined ? '' : contract.objective))
    const pov = Array.isArray(contract.pov) ? contract.pov : []
    for (const entry of pov) {
      if (isMapping(entry)) parts.push(String(entry.label || entry.id || ''))
    }
  }
  for (const key of ['canon', 'truth', 'current_state', 'active_threads',
    'recent_continuity', 'retrieved_context']) {
    addList(packet[key])
  }
  const knowledge = packet.knowledge
  if (isMapping(knowledge)) addList(knowledge.knows)
  return parts.join('\n')
}

/** 源实现里私有函数的公开别名。 */
export const collectBlob = _collectBlob
export const _collect_blob = _collectBlob

/**
 * 保密提示区文本（`does_not_know` + `constraints`）：审计"指针本身是否携带真相本体"。
 *
 * 只取 `does_not_know` 每项的 `text`，以及 `constraints` 里的**字符串**项
 * （非字符串项被丢弃，与源实现的 `isinstance(item, str)` 一致）。
 *
 * @param {Record<string, unknown>} packet - ChapterContextPacket。
 * @returns {string} 以 `\n` 连接的保密提示文本。
 */
export function _secretHintBlob(packet) {
  /** @type {string[]} */
  const parts = []
  const knowledge = packet.knowledge
  if (isMapping(knowledge)) {
    const entries = Array.isArray(knowledge.does_not_know) ? knowledge.does_not_know : []
    for (const item of entries) {
      if (isMapping(item)) parts.push(String(item.text === undefined ? '' : item.text))
    }
  }
  const constraints = Array.isArray(packet.constraints) ? packet.constraints : []
  for (const item of constraints) {
    if (typeof item === 'string') parts.push(item)
  }
  return parts.join('\n')
}

/** 源实现里私有函数的公开别名。 */
export const secretHintBlob = _secretHintBlob
export const _secret_hint_blob = _secretHintBlob

/**
 * 评估单个 golden case。
 *
 * 与源实现逐条一致的行为：
 * - `request` 不是对象 → `{id, status: 'error', failures: ['case 缺 request']}`（**没有**
 *   `description` 键——源实现这个分支就是这样）；
 * - `perspective` 取 `case.perspective`，回退 `request.perspective`，再回退 `'pov'`，
 *   并**就地写入 request**（`setdefault`，因此不会覆盖已有的 `perspective`）；
 * - 同 request 编译两次做 determinism 比对（比的是 blob，不是整包）；
 * - `must_include` 只保留真值项（空字符串被丢弃），逐条断言命中；
 * - `must_not_include` 只在事实区 blob 上断言；
 * - `secret_hint_forbidden` 在保密提示区 blob 上断言；
 * - `budget_max` 只在**整数**时生效，`used` 取不到时为 `-1`；
 * - `require_nonempty` 支持点号路径，中途遇到非对象即视为空。
 *
 * @param {string} root - novel 项目根。
 * @param {Record<string, unknown>} case_ - 一个 golden case。
 * @param {{compileContext?: Function}} [options] - 注入点（缺省用跨批次 `compile_context`）。
 * @returns {{id: string, status: string, failures: string[]}} 或多个分支的等价形状。
 */
export function evaluateCase(root, case_, options = {}) {
  const compile = options.compileContext ?? compileContextAndDie()
  const request = case_.request
  if (!isMapping(request)) {
    return {
      id: case_.id === undefined ? '?' : case_.id,
      status: 'error',
      failures: ['case 缺 request'],
    }
  }
  const perspective = case_.perspective || (request.perspective === undefined ? 'pov' : request.perspective)
  if (request.perspective === undefined) request.perspective = perspective

  const packet1 = compile(root, request)
  const packet2 = compile(root, request) // Determinism 复跑
  const blob1 = _collectBlob(packet1)
  const blob2 = _collectBlob(packet2)
  /** @type {string[]} */
  const failures = []

  if (blob1 !== blob2) {
    failures.push('determinism: 同 request 两次编译输出不一致')
  }
  const mustInclude = (Array.isArray(case_.must_include) ? case_.must_include : [])
    .filter((item) => item).map((item) => String(item))
  for (const text of mustInclude) {
    if (!blob1.includes(text)) failures.push(`must_include 缺失: ${text}`)
  }
  const mustNotInclude = (Array.isArray(case_.must_not_include) ? case_.must_not_include : [])
    .filter((item) => item).map((item) => String(item))
  for (const text of mustNotInclude) {
    if (blob1.includes(text)) failures.push(`POV 泄漏(事实区): ${text}`)
  }
  // 保密指针本身不得携带真相本体（防止脱敏形同虚设）。
  const hintBlob = _secretHintBlob(packet1)
  const secretHintForbidden = (Array.isArray(case_.secret_hint_forbidden) ? case_.secret_hint_forbidden : [])
    .filter((item) => item).map((item) => String(item))
  for (const text of secretHintForbidden) {
    if (hintBlob.includes(text)) failures.push(`保密指针携带本体: ${text}`)
  }
  const budgetMax = case_.budget_max
  if (typeof budgetMax === 'number' && Number.isInteger(budgetMax)) {
    const budget = isMapping(packet1.budget) ? packet1.budget : {}
    const used = Math.trunc(Number(budget.used === undefined ? -1 : budget.used))
    if (used > budgetMax) failures.push(`budget 超限: used=${used} > max=${budgetMax}`)
  }
  for (const section of (Array.isArray(case_.require_nonempty) ? case_.require_nonempty : [])) {
    let value = packet1
    for (const part of String(section).split('.')) {
      value = isMapping(value) ? (value[part] === undefined ? {} : value[part]) : undefined
    }
    if (!pyTruthy(value)) failures.push(`require_nonempty 为空: ${section}`)
  }

  return {
    id: case_.id === undefined ? '?' : case_.id,
    description: case_.description === undefined ? '' : case_.description,
    status: failures.length === 0 ? 'pass' : 'fail',
    failures,
    budget: isMapping(packet1.budget) ? packet1.budget : {},
  }
}

/** 源实现里私有函数的公开别名。 */
export const evaluate_case = evaluateCase

/**
 * 跑完整套 golden cases。
 *
 * `passed` / `failed` 只统计 `status` 为 `'pass'` / `'fail'` 的结果；
 * `status === 'error'`（缺 request）**既不计入通过也不计入失败**——这是源实现的
 * 统计口径，保持不变，以免与源实现的报告逐字段对照时对不上。
 *
 * **但报告另外给出 `errors` 计数，退出码也把它算进去。** 源实现这里有个真实缺陷：
 * 一条缺 `request` 的 case 会被打印成 `[FAIL]`，而退出码仍是 0、`ok` 仍是 `true` ——
 * 「有一行是红的但整次运行算成功」。不读 stdout 的调用方（CI、上层自动化）只会看
 * 退出码，于是拿到一个假的绿。`errors` 是新增字段，不影响既有消费者的字段对照。
 *
 * @param {string} root - novel 项目根。
 * @param {string} casesPath - golden-cases JSON 文件路径。
 * @param {{compileContext?: Function}} [options] - 注入点。
 * @returns {{novel_root: string, cases_path: string, total: number, passed: number,
 *   failed: number, errors: number, results: object[]}} 报告。
 * @throws {Error} 见 {@link loadCases}。
 */
export function runEval(root, casesPath, options = {}) {
  const cases = loadCases(casesPath)
  const results = cases.map((case_) => evaluateCase(root, case_, options))
  return {
    novel_root: String(root),
    cases_path: String(casesPath),
    total: results.length,
    passed: results.filter((item) => item.status === 'pass').length,
    failed: results.filter((item) => item.status === 'fail').length,
    // 缺 request 的 case 不计入 passed/failed（源实现口径），但必须单独报出来：
    // 它是「这次运行没跑成」，不是「跑过且通过」。
    errors: results.filter((item) => item.status === 'error').length,
    results,
  }
}

/** 源实现里私有函数的公开别名。 */
export const run_eval = runEval

/**
 * 源实现的 argparse 参数表（`--help` 文本逐字照抄）。
 * @type {string}
 */
export const COMPILER_EVAL_CLI_USAGE = 'compiler_eval.py [-h] [--cases CASES] [--json] root'

/** 源实现的 argparse 帮助正文（逐行）。 @type {string} */
export const COMPILER_EVAL_CLI_HELP = 'Compiler golden-case 验证\n'
  + '\n'
  + 'positional arguments:\n'
  + '  root          novel 项目根\n'
  + '\n'
  + 'options:\n'
  + '  -h, --help    show this help message and exit\n'
  + '  --cases CASES 黄金用例 JSON 文件\n'
  + '  --json\n'

/**
 * 解析 `compiler_eval.py` 的 CLI 参数（源实现 argparse 的显式移植）。
 *
 * @param {string[]} argv - 命令行参数（**不含**程序名）。
 * @returns {{ok: true, help: boolean, root: string|null, cases: string|null, asJson: boolean}
 *   |{ok: false, message: string}} 解析结果。
 */
export function parseCompilerEvalArgv(argv) {
  const args = [...(argv ?? [])].map(String)
  let root = null
  let cases = null
  let asJson = false
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') return { ok: true, help: true, root: null, cases: null, asJson: false }
    if (token === '--json') {
      asJson = true
      index += 1
      continue
    }
    if (token === '--cases') {
      if (index + 1 >= args.length) return { ok: false, message: 'argument --cases: expected one argument' }
      cases = args[index + 1]
      index += 2
      continue
    }
    if (token.startsWith('--cases=')) {
      cases = token.slice('--cases='.length)
      index += 1
      continue
    }
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    if (root === null) {
      root = token
      index += 1
      continue
    }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (root === null) return { ok: false, message: 'the following arguments are required: root' }
  if (cases === null) return { ok: false, message: 'the following arguments are required: --cases' }
  return { ok: true, help: false, root, cases, asJson }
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
 * CLI（源实现的 `_run_cli` / `__main__`）。
 *
 * 源实现：`python runtime/compiler_eval.py <root> --cases <file> [--json]`。
 * 本移植按 `PORTING.md` §5.9/§5.10 改为导出函数并返回 `{ok, exitCode, stdout, stderr, data}`。
 *
 * 与源实现一致的行为：
 * - `--json` → stdout 为 `json.dumps(report, ensure_ascii=False, indent=2)` + 换行；
 * - 否则 → 先打 `cases <n> | pass <n> | fail <n>`，再逐条打 `[PASS|FAIL] <id> <description>`
 *   与缩进 4 空的 `- <failure>`；退出码 `1` 当且仅当 `report.failed` 非零；
 * - **已知缺陷（照抄）**：文本分支里缺 `request` 的 error 项没有 `description` 键，
 *   Python 会抛 `KeyError: 'description'`。JS 侧同一位置读不到键只会得到 `undefined`，
 *   于是打印成 `... gc-x undefined`。差异只影响这种误配置输入的文本报表，不影响 `--json`；
 *   这里选择"不改语义、不补字段"，并把差异写进测试与报告。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string}} [io] - 注入点：`cwd` 用于解析相对路径（缺省 `process.cwd()`）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 * @throws {Error} `loadCases` 的顶层形状错误、`compileContext` 上抛的异常原样上抛。
 */
export function runCompilerEvalCli(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  const parsed = parseCompilerEvalArgv(args)
  if (!parsed.ok) {
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `usage: ${COMPILER_EVAL_CLI_USAGE}\ncompiler_eval.py: error: ${parsed.message}\n`,
      data: null,
    }
  }
  if (parsed.help) {
    return {
      ok: true,
      exitCode: 0,
      stdout: `usage: ${COMPILER_EVAL_CLI_USAGE}\n\n${COMPILER_EVAL_CLI_HELP}`,
      stderr: '',
      data: null,
    }
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const report = runEval(resolve(cwd, parsed.root), resolve(cwd, parsed.cases))
  // 一次运行「成功」= 没有失败**且**没有跑不成的 case。源实现只看 `failed`，
  // 于是缺 request 的 case 会被打印成 [FAIL] 而退出码仍是 0。
  const broken = report.failed > 0 || report.errors > 0
  if (parsed.asJson) {
    return {
      ok: !broken,
      exitCode: broken ? 1 : 0,
      stdout: `${jsonDumps(report, { indent: '  ' })}\n`,
      stderr: '',
      data: report,
    }
  }
  const stdoutLines = [`cases ${report.total} | pass ${report.passed} | fail ${report.failed}`
    + (report.errors === 0 ? '' : ` | error ${report.errors}`)]
  for (const item of report.results) {
    const mark = item.status === 'pass' ? 'PASS' : (item.status === 'error' ? 'ERROR' : 'FAIL')
    stdoutLines.push(`[${mark}] ${item.id} ${item.description}`)
    for (const failure of item.failures) stdoutLines.push(`    - ${failure}`)
  }
  return {
    ok: !broken,
    exitCode: broken ? 1 : 0,
    stdout: printLines(stdoutLines),
    stderr: '',
    data: report,
  }
}

/** 源实现的 camelCase 别名。 */
export const run_eval_cli = runCompilerEvalCli

/** 源实现里 `_run_cli` 的别名（返回 exitCode）。 */
export function runCli(argv = null, io = {}) {
  return runCompilerEvalCli(argv, io).exitCode
}

export default {
  COMPILER_EVAL_CLI_HELP,
  COMPILER_EVAL_CLI_USAGE,
  CompilerEvalDependencyError,
  dependencies,
  evaluateCase,
  loadCases,
  runCompilerEvalCli,
  runEval,
}
