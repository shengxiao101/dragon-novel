/**
 * 命令入口共享辅助层：把 Python CLI 的 `argparse` + `print()` 语义落成可测的纯函数。
 *
 * 移植约定（见 `PORTING.md` §5 第 9/10/11 条）：
 *
 * - 每个源 `scripts/<name>.py` 的 `main(argv) -> int` 变成 `run<Name>(argv, io)`，
 *   返回 `{ ok, exitCode, stdout, stderr, data }`；
 * - `print(...)` 的内容按原有换行拼进 `stdout`（`file=sys.stderr` 的进 `stderr`）；
 * - `raise SystemExit(2)` / `sys.exit(2)` 变成 `exitCode: 2`；
 * - `argparse` 的互斥/必填校验保留成显式校验，错误文案逐字照抄
 *   （`error: argument --layer: invalid choice: 'x' (choose from 'a', 'b')`）。
 *
 * 本模块**只有**参数解析与输出组装，没有领域逻辑；领域行为一律从
 * `../story-bible/*.js` 导入。
 *
 * 关于源实现的 `configure_utf8_stdio()`：Python 在 Windows 上会按控制台代码页
 * （通常是 GBK）编码 stdout，所以入口先把它改成 UTF-8。Node 的 stdout/stderr 本身
 * 就是 UTF-8，因此这里没有等价动作——`runXxx` 返回的 `stdout` 字符串始终是 UTF-8，
 * 语义等价，只是不需要显式重配置（见本模块 `utf8StdioNoop` 的说明）。
 *
 * 关于源实现的 `sys.path.insert(0, SCRIPT_DIR)`：ESM 用相对导入表达同一意图，
 * 因此不搬。
 *
 * @module commands/cli-run
 */

import { existsSync, readFileSync } from 'node:fs'

import { ARGV_PATH_UNSAFE, resolveArgvPathValue } from '../lib/paths.js'
import { NovelError } from '../lib/errors.js'
import { readJsonFile, jsonText, parseJson } from '../lib/json.js'

/**
 * `argparse` 的 prog 名取 `sys.argv[0]` 的文件名，所以移植后仍是 `<原脚本名>.py`：
 * 错误文案里的 `usage:` 与 `error:` 前缀因此逐字一致。
 * @type {string}
 */
export const DEFAULT_PROG = 'novel-setting.py'

/** 找不到依赖模块时抛出的稳定诊断码。 */
export const COMMAND_DEPENDENCY_MISSING = 'COMMAND_DEPENDENCY_MISSING'

/**
 * 命令入口的注入点。
 *
 * 每个字段都是可选的：缺省时用进程内的 Node 实现。测试可以传入记录型实现，
 * 从而在不落盘、不写真实 stdout 的前提下断言命令的返回契约。
 *
 * @typedef {object} CommandIo
 * @property {string} [cwd] - 解析相对路径时的基准目录，缺省为 `process.cwd()`。
 * @property {(text: string) => void} [writeStdout] - `sys.stdout.write` 的等价物。
 * @property {(text: string) => void} [writeStderr] - `sys.stderr.write` 的等价物。
 * @property {(path: string) => string} [readText] - 按 `utf-8-sig` 语义读文本，失败抛 `OSError` 形状的错误。
 * @property {(path: string) => boolean} [exists] - 路径存在性检查。
 * @property {(path: string, base?: string) => {value: unknown, rawNumbers: Map<number, string>}} [readJsonFile] - 带数字字面量信息的 JSON 读取。
 */

/**
 * `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * 保留这个导出只是给移植对照留一个明确的落点，调用它是无副作用的空操作。
 *
 * @returns {void}
 */
export function utf8StdioNoop() {}

/**
 * 把 `sys.exit(2)` 形状的参数错误渲染成 argparse 写进 stderr 的那两段。
 *
 * Python 的 `parser.error(msg)` 输出 `usage: <prog> ...\n<prog>: error: <msg>\n`
 * 并返回 2。`usage` 的换行与缩进由 argparse 的 HelpFormatter 决定，因此这里要求调用方
 * 传入逐字捕获的 usage 文本（见 `tests/fixtures/golden/commands/usage-lines.json`），
 * 而 `<prog>: error: <msg>` 行由本函数按同一规则拼接。
 *
 * @param {{usage: string, prog: string, message: string}} parts - 三段文本。
 * @returns {string} 完整 stderr 文本（含结尾换行）。
 */
export function renderArgvError({ usage, prog, message }) {
  const head = usage.startsWith('usage:') ? usage : `usage: ${usage}`
  return `${head}\n${prog}: error: ${message}\n`
}

/**
 * 一个命令行参数的声明；对应 `parser.add_argument(...)` 的一个调用。
 *
 * @typedef {object} CommandOption
 * @property {string} name - 规范名，对应 Python `dest`（如 `volume-id`、`as-json`）。
 * @property {string[]} [flags] - 接受的写法，例如 `['--volume-id']`。
 * @property {'positional'|'value'|'append'|'flag'} [kind] - 参数种类，缺省 `value`。
 * @property {boolean} [required] - 缺少时按 `<name> is required` 报错。
 * @property {unknown} [default] - 缺省值。
 * @property {string[]} [choices] - 允许取值，逐字照抄 Python 的 choice 列表。
 * @property {'int'|'float'|'string'} [type] - 值类型转换；`int` 照抄 Python `int()` 的失败文案。
 * @property {string} [metavar] - 出现在 `expected one argument` 之外的帮助文本占位符。
 */

/**
 * 声明一个位置参数。
 * @param {string} name - 规范名。
 * @param {object} [options] - 其它字段。
 * @returns {CommandOption} 声明。
 */
export function positional(name, options = {}) {
  return { name, kind: 'positional', ...options }
}

/**
 * 声明一个 `--flag value` 形式的选项参数。
 * @param {string} flag - 参数写法，例如 `--volume-id`。
 * @param {object} [options] - 覆盖项（`name` 缺省由 `flag` 去掉前导 `-` 得到）。
 * @returns {CommandOption} 声明。
 */
export function option(flag, options = {}) {
  const name = options.name ?? flag.replace(/^-+/, '')
  return { name, flags: [flag], kind: 'value', ...options }
}

/**
 * 声明一个 `action="store_true"` 开关。
 * @param {string} flag - 参数写法，例如 `--json`。
 * @param {object} [options] - 覆盖项（`name` 缺省由 `flag` 去掉前导 `-` 得到）。
 * @returns {CommandOption} 声明。
 */
export function flag(flag, options = {}) {
  const name = options.name ?? flag.replace(/^-+/, '')
  return { name, flags: [flag], kind: 'flag', ...options }
}

/**
 * 声明一个 `action="append"` 参数。
 * @param {string} flag - 参数写法，例如 `--layers`。
 * @param {object} [options] - 覆盖项。
 * @returns {CommandOption} 声明。
 */
export function appendOption(flag, options = {}) {
  const name = options.name ?? flag.replace(/^-+/, '')
  return { name, flags: [flag], kind: 'append', ...options }
}

/**
 * 判断一个抛出的值该不该被命令入口"接住并报告"，而不是继续往上抛。
 *
 * 移植自 Python 的写法 `except (ExecutionError, ValueError, OSError, UnicodeError,
 * json.JSONDecodeError)`：领域模块抛出的稳定码错误、OS 错误与 JSON 解析错误都属于
 * "输入不可用 → exitCode 2"；只有 `TypeError` / `RangeError` / `SyntaxError`
 * 这类编程错误才继续上抛，避免把 bug 伪装成用户可修复的错误。
 *
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} true 表示可以按输入错误报告。
 */
export function isReportableFailure(error) {
  if (error === null || error === undefined) return false
  if (error instanceof TypeError || error instanceof RangeError || error instanceof SyntaxError) {
    return false
  }
  if (error instanceof Error) return true
  return typeof error === 'object' || typeof error === 'string' || typeof error === 'number'
}
/**
 * `argparse` 的 `_negative_number_matcher`：`^-\d+$|^-\d*\.\d+$`。
 *
 * 它不是可有可无的细节：`argparse` 只在"所有 option string 都不像负数"时才把负数
 * 当普通取值，所以 `--unit-number -1` 合法，而 `--date --json` 必须报
 * `expected one argument`。与 `./export-illustration-tags.js` 里那份自带的解析器
 * （`NEGATIVE_NUMBER_RE`）保持同一判据。
 * @type {RegExp}
 */
const NEGATIVE_NUMBER_RE = /^-\d+$|^-\d*\.\d+$/

/**
 * 判定一个 token 是否是"另一个选项"，从而不能被当作前一个选项的取值。
 *
 * 移植前这里只看 `tokens.length === 0`，于是 `--date --json` 把 `--json` 当日期、
 * `--out --require-enabled` 把开关当文件名、`--confirm --execute` 把开关当计划摘要。
 * `argparse` 在这三种情形都报 `argument <flag>: expected one argument` 并退出 2。
 *
 * @param {unknown} token - 待判定 token。
 * @returns {boolean} true 表示它长得像选项（不是取值）。
 */
function looksLikeOptionToken(token) {
  if (typeof token !== 'string') return false
  if (!token.startsWith('-') || token === '-') return false
  return !NEGATIVE_NUMBER_RE.test(token)
}

/** 未知标志的两种判据：`-x` 与 `--xyz` 的文案不同，见 argparse 的 `_get_option_tuples`。 */
function unknownFlagMessage(token) {
  const stripped = token.replace(/=.*$/s, '')
  return stripped.startsWith('--')
    ? `unrecognized arguments: ${stripped}`
    : `unrecognized arguments: ${token}`
}

/** 按 Python `int()` 的失败语义转换整数。 */
function coerceInt(name, raw) {
  const text = String(raw).trim()
  if (!/^[+-]?\d+$/.test(text)) {
    throw new ArgvError(`argument --${name}: invalid int value: '${raw}'`)
  }
  return Number.parseInt(text, 10)
}

/** 按 Python `float()` 的失败语义转换浮点数。 */
function coerceFloat(name, raw) {
  const text = String(raw).trim()
  if (text === '' || !Number.isFinite(Number(text))) {
    throw new ArgvError(`argument --${name}: invalid float value: '${raw}'`)
  }
  return Number(text)
}

/** 参数校验失败；`message` 是写进 `error:` 之后的部分。 */
class ArgvError extends Error {
  /** @param {string} message - argparse 判据文本。 */
  constructor(message) {
    super(message)
    this.name = 'ArgvError'
    this.argvMessage = message
  }
}

/**
 * 把一个已解析的值按声明落进结果对象；`append` 追加，其余覆盖。
 * @param {Record<string, unknown>} result - 结果对象。
 * @param {CommandOption} spec - 参数声明。
 * @param {unknown} raw - 原始值。
 * @returns {void}
 * @throws {ArgvError} 取值不在 `choices` 内时。
 */
function storeValue(result, spec, raw) {
  let value = raw
  if (spec.kind !== 'flag' && spec.type === 'int') value = coerceInt(spec.name, raw)
  else if (spec.kind !== 'flag' && spec.type === 'float') value = coerceFloat(spec.name, raw)
  if (spec.choices && !spec.choices.includes(value)) {
    const list = spec.choices.map((item) => `'${item}'`).join(', ')
    // argparse 对位置参数与选项参数的措辞不同：前者不带 `argument <name>:` 前缀。
    const subject = spec.kind === 'positional' ? '' : `argument --${spec.name}: `
    throw new ArgvError(`${subject}invalid choice: '${value}' (choose from ${list})`)
  }
  if (spec.kind === 'append') {
    result[spec.name] = [...(result[spec.name] ?? []), value]
  } else {
    result[spec.name] = value
  }
}

/**
 * 解析 argv，复刻 `argparse` 的行为：位置参数按声明顺序、可选参数交错的
 * `--flag=value` 与 `--flag value` 两种写法、`--` 之后的全部当位置参数。
 *
 * @param {string[]} argv - 去掉程序名之后的参数列表。
 * @param {CommandOption[]} specs - 参数声明，顺序即位置参数顺序。
 * @returns {Record<string, unknown>} 规范名到值的映射。
 * @throws {ArgvError} 参数不合法；调用方应把它渲染成 `renderArgvError` 并返回 2。
 */
export function parseCommandArgs(argv, specs) {
  const positionalSpecs = specs.filter((spec) => spec.kind === 'positional')
  const optionSpecs = specs.filter((spec) => spec.kind !== 'positional')
  const byFlag = new Map()
  for (const spec of optionSpecs) {
    for (const name of spec.flags ?? []) byFlag.set(name, spec)
  }
  const result = {}
  for (const spec of specs) {
    if (spec.kind === 'append') result[spec.name] = [...(spec.default ?? [])]
    else if (spec.default !== undefined) result[spec.name] = spec.default
  }
  const tokens = [...argv]
  let positionals = []
  let onlyPositional = false
  while (tokens.length > 0) {
    const token = tokens.shift()
    if (!onlyPositional && token === '--') {
      onlyPositional = true
      continue
    }
    if (!onlyPositional && token.startsWith('-') && token !== '-') {
      const eq = token.indexOf('=')
      const flagName = eq >= 0 ? token.slice(0, eq) : token
      const spec = byFlag.get(flagName)
      if (!spec) throw new ArgvError(unknownFlagMessage(token))
      if (spec.kind === 'flag') {
        if (eq >= 0) {
          throw new ArgvError(`argument ${flagName}: ignored explicit argument '${token.slice(eq + 1)}'`)
        }
        result[spec.name] = true
        continue
      }
      let value
      if (eq >= 0) {
        value = token.slice(eq + 1)
      } else {
        // 下一个 token 是另一个选项时，argparse 不会把它当取值：它报
        // `expected one argument` 并退出 2。吞掉它会让"漏写取值"变成一次静默的
        // 错误行为（开关被当成路径/日期/摘要），而不是一次可读的用法错误。
        const next = tokens[0]
        if (next === undefined || looksLikeOptionToken(next)) {
          throw new ArgvError(`argument ${flagName}: expected one argument`)
        }
        value = tokens.shift()
      }
      storeValue(result, spec, value)
      continue
    }
    positionals = [...positionals, token]
  }
  if (positionals.length > positionalSpecs.length) {
    const extra = positionals.slice(positionalSpecs.length).join(' ')
    throw new ArgvError(`unrecognized arguments: ${extra}`)
  }
  // argparse 把**所有**缺失的必填项一次性报出来，顺序就是 `add_argument` 的调用顺序
  // （`parse_known_args` 遍历 `self._actions` 收集 `required_actions`）。
  // 只报第一个会让「同时缺位置参数与必填选项」的文案与源实现不一致。
  const missing = []
  let positionalIndex = 0
  for (const spec of specs) {
    if (spec.kind === 'positional') {
      if (positionalIndex < positionals.length) storeValue(result, spec, positionals[positionalIndex])
      // 声明了 `default` 的位置参数就是 argparse 的 `nargs='?'`：缺省时**用缺省值**，
      // 不是报错。移植前这里一律 `missing.push(...)`，于是 usage 写着 `[root]`
      // （缺省 `.`）的 render-tavern-preset 在无位置参数时退出 2，usage 写着
      // `story_bible [manifest]` 的 verify-sources 在只给一个参数时也退出 2——
      // 两个命令的常见调用方式都直接不可用。
      else if (spec.default === undefined) missing.push(spec.name)
      positionalIndex += 1
      continue
    }
    if (spec.required && result[spec.name] === undefined) {
      missing.push((spec.flags ?? [`--${spec.name}`])[0])
    }
  }
  if (missing.length > 0) {
    throw new ArgvError(`the following arguments are required: ${missing.join(', ')}`)
  }
  return result
}

/**
 * 组装一次命令运行的结果。
 *
 * @param {object} fields - 结果字段。
 * @param {number} [fields.exitCode] - 进程退出码，缺省 0。
 * @param {string} [fields.stdout] - 标准输出文本（含原有换行）。
 * @param {string} [fields.stderr] - 标准错误文本。
 * @param {unknown} [fields.data] - 机器可读载荷，供 DSH 工具直接消费。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function commandResult({ exitCode = 0, stdout = '', stderr = '', data = null } = {}) {
  return { ok: exitCode === 0, exitCode, stdout, stderr, data }
}

/**
 * 解析参数；失败时返回等价于 `parser.error(...)` 的 2 号退出结果。
 *
 * @param {string[]|null|undefined} argv - 参数列表；`null`/`undefined` 等同 `[]`。
 * @param {CommandOption[]} specs - 参数声明。
 * @param {string} prog - 命令名，用于错误文案。
 * @param {string} usage - 该命令的完整 usage 段。
 * @returns {{ok: true, values: Record<string, unknown>}|{ok: false, result: object}} 解析结果。
 */
export function parseArgvOrError(argv, specs, prog, usage) {
  try {
    return { ok: true, values: parseCommandArgs(argv ?? [], specs) }
  } catch (error) {
    if (error instanceof ArgvError) {
      return {
        ok: false,
        result: commandResult({
          exitCode: 2,
          stderr: renderArgvError({ usage, prog, message: error.argvMessage }),
        }),
      }
    }
    throw error
  }
}

/**
 * 惰性依赖表：领域模块路径 → 已开始（或已完成）的 `import()`。
 *
 * 每条表项的加载器都是**字面量相对路径**，Node 能静态解析它们在包内的位置；
 * 只是不强制在导入命令模块时就完成解析。
 *
 * @type {Map<string, Promise<object>>}
 */
const dependencyCache = new Map()

/**
 * 各命令依赖的领域模块。键是模块路径，值是惰性的 `import()` 工厂。
 *
 * 新增依赖时只在这里加一行，不要在命令文件里写顶层静态导入——理由见
 * {@link commandDependency}。
 *
 * @type {Record<string, () => Promise<object>>}
 */
const DEPENDENCIES = {
  '../story-bible/audit-report.js': () => import('../story-bible/audit-report.js'),
  '../story-bible/authoring-policy.js': () => import('../story-bible/authoring-policy.js'),
  '../story-bible/bootstrap.js': () => import('../story-bible/bootstrap.js'),
  '../story-bible/change-plans.js': () => import('../story-bible/change-plans.js'),
  '../story-bible/context.js': () => import('../story-bible/context.js'),
  '../story-bible/handoff.js': () => import('../story-bible/handoff.js'),
  '../story-bible/innovation.js': () => import('../story-bible/innovation.js'),
  '../story-bible/migration.js': () => import('../story-bible/migration.js'),
  '../story-bible/narrative.js': () => import('../story-bible/narrative.js'),
  '../story-bible/p-phases.js': () => import('../story-bible/p-phases.js'),
  '../story-bible/plan-execution.js': () => import('../story-bible/plan-execution.js'),
  '../story-bible/secondary-cards.js': () => import('../story-bible/secondary-cards.js'),
  '../story-bible/sources.js': () => import('../story-bible/sources.js'),
  // `../story-bible/tavern-preset/__main__.js` used to be listed here, but that
  // module was never ported into this package: the entry existed, the file did
  // not, and `render-preset` therefore failed with COMMAND_DEPENDENCY_MISSING on
  // every call. The command now calls `tavern-preset/index.js` directly, which is
  // the same library it always needed.
  '../story-bible/tavern-prompt.js': () => import('../story-bible/tavern-prompt.js'),
  '../story-bible/unit-view.js': () => import('../story-bible/unit-view.js'),
  '../story-bible/validation.js': () => import('../story-bible/validation.js'),
  '../story-bible/volume-audit.js': () => import('../story-bible/volume-audit.js'),
}

/** 依赖表中登记过的模块路径。 */
export const KNOWN_DEPENDENCIES = Object.freeze(Object.keys(DEPENDENCIES))

/**
 * 惰性导入一个领域模块；对尚未移植的模块给出明确诊断而不是 `ERR_MODULE_NOT_FOUND`。
 *
 * 为什么用动态 `import()` 而不是顶层静态导入：命令入口是薄壳，领域模块由其他分区
 * 并行移植。静态导入会让一个还没写完的领域模块把入口整个拖垮——连 `runXxx` 都取不到，
 * 调用方只能看到 `ERR_MODULE_NOT_FOUND`；惰性导入把缺口降级成一次**可读的输入错误**
 * （退出码 2、带稳定码 `COMMAND_DEPENDENCY_MISSING`），并且模块一旦就位就自动生效。
 * 这与 `PORTING.md` §3.4「可识别的稳定码」完全一致，不改变任何已就位模块的行为。
 *
 * @param {string} modulePath - 相对 `src/commands/` 的领域模块路径。
 * @returns {Promise<object>} 领域模块命名空间。
 * @throws {NovelError} 依赖缺口；`code` 为 `COMMAND_DEPENDENCY_MISSING`。
 */
export async function commandDependency(modulePath) {
  const loader = DEPENDENCIES[modulePath]
  if (loader === undefined) {
    throw new NovelError(
      COMMAND_DEPENDENCY_MISSING,
      `依赖表里没有登记该模块：${modulePath}`,
      { module: modulePath },
    )
  }
  let pending = dependencyCache.get(modulePath)
  if (pending === undefined) {
    pending = loader()
    dependencyCache.set(modulePath, pending)
  }
  try {
    return await pending
  } catch (error) {
    dependencyCache.delete(modulePath)
    if (error instanceof NovelError) throw error
    const cause = error instanceof Error ? error.message : String(error)
    throw new NovelError(
      COMMAND_DEPENDENCY_MISSING,
      `依赖的领域模块尚未就绪：${modulePath}（${cause}）`,
      { module: modulePath, cause },
    )
  }
}

/**
 * 把"领域模块尚未就绪"翻译成配置了 `--json` 时的可读失败结果。
 *
 * 命令壳对领域错误各有自己的前缀（`AUDIT_INVALID` / `PLAN_INVALID` / …），因此本函数
 * 只负责把同一个缺口渲染成两种输出形态，前缀由调用方传入，避免各处文案漂移。
 *
 * @param {unknown} error - `commandDependency` 抛出的值。
 * @param {{prefix: string, asJson?: boolean}} options - 错误前缀与输出模式。
 * @returns {{exitCode: number, stdout: string, stderr: string, data: object}} 可直接交给 `commandResult` 的片段。
 */
export function dependencyFailure(error, { prefix, asJson = false }) {
  const detail = error instanceof Error ? error.message : String(error)
  const message = `${prefix}: ${detail}`
  if (asJson) {
    return {
      exitCode: 2,
      stdout: jsonText({ ok: false, error: message, issues: [] }),
      stderr: '',
      data: { ok: false, error: message },
    }
  }
  return { exitCode: 2, stdout: '', stderr: `${message}\n`, data: { ok: false, error: message } }
}

/**
 * 取一个可注入方法的缺省实现。
 * @param {CommandIo} io - 注入点。
 * @param {string} name - 方法名。
 * @returns {Function|undefined} 注入的实现，或 `undefined`。
 */
function injected(io, name) {
  return io && typeof io[name] === 'function' ? io[name] : undefined
}

/**
 * 解析一个命令行里给出的路径：相对路径按 `cwd` 解析，与 Python 的 `Path()` 行为一致。
 *
 * ## 为什么不再自己调 `resolve`（审计 H04）
 *
 * 移植前这里是 `resolve(io.cwd, value)`，而 `host/operation-channel.js` 与它自己的
 * digest helper 各自也调了一次 `resolve`。三处独立实现意味着"什么是危险的 Windows
 * 路径拼写"有三份判断，而它们在 `C:foo` 这种**驱动器相对**路径上恰好都漏了：
 * `path.isAbsolute('C:foo')` 是 `false`，`path.win32.resolve(root, 'C:foo')` 却是
 * `C:\foo` —— 检查说合法、解析到另一个盘符。
 *
 * 现在解析统一走 `lib/paths.js` 的 {@link resolveArgvPathValue}：那里是包内唯一一处
 * 定义"命令行路径取值"语义的地方。CLI 与浏览器通道的差别只有三个显式开关：
 *
 * - `allowAbsolute: true` —— 终端用户本来就可以写 `--plan D:\work\plan.json`；
 * - `allowParent: true` —— `--plan ../plan.json` 是合法的本地调用，而且命令内部
 *   也用 `resolveArgvPath('..', { cwd: storyBibleRoot })` 从 story-bible 回到项目根；
 * - `checkAds: true` —— 无论哪一侧都不该把内容悄悄写进 `name:stream` 这样的隐藏流。
 *
 * 浏览器通道关掉前两个，因此它只接受作品根内的相对路径。
 *
 * @param {string} value - 原始参数值。
 * @param {CommandIo} io - 注入点（用于 `cwd`）。
 * @returns {string} 绝对路径。
 * @throws {NovelError} `code: 'ARGV_PATH_UNSAFE'`，取值是 Win32 特殊拼写时。
 */
export function resolveArgvPath(value, io = {}) {
  const base = io.cwd ?? process.cwd()
  const verdict = resolveArgvPathValue(base, String(value), {
    allowAbsolute: true,
    allowParent: true,
    checkAds: true,
    label: '命令行路径取值',
  })
  if (verdict.ok !== true) {
    throw new NovelError(ARGV_PATH_UNSAFE, `${verdict.reason}：${String(value)}`, { value: String(value) })
  }
  return verdict.absolute
}

/**
 * 按 `utf-8-sig` 语义读文本文件（剥 BOM），失败时抛出与 Python `OSError` 形状一致的消息。
 *
 * @param {string} path - 绝对路径。
 * @param {CommandIo} [io] - 注入点。
 * @returns {string} 文件文本。
 * @throws {Error} `OSError: 无法读取文件：<path>`。
 */
export function readTextArgv(path, io = {}) {
  const reader = injected(io, 'readText')
  if (reader) return reader(path)
  try {
    return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    const failure = new Error(`OSError: 无法读取文件：${path}`)
    failure.code = 'OSError'
    failure.cause = error
    throw failure
  }
}

/**
 * 读取 JSON 文件并**保留数字字面量**：`1.0` 不能被写成 `1`，大整数不能被降精度
 * （见 `PORTING.md` §9 第 1 条）。命令入口只读不写时，`rawNumbers` 仍然要往上传，
 * 因为调用方可能把同一份值再写回去。
 *
 * @param {string} path - 绝对路径。
 * @param {CommandIo} [io] - 注入点。
 * @returns {{value: unknown, rawNumbers: Map<number, string>}} 解析结果。
 * @throws {Error} 读取失败带 `code: 'OSError'`，解析失败带 `code: 'JSONDecodeError'`。
 */
export function readJsonArgv(path, io = {}) {
  const reader = injected(io, 'readJsonFile')
  if (reader) return reader(path)
  try {
    return readJsonFile(path)
  } catch (error) {
    if (error && error.code === 'JSON_READ_FAILED') {
      const failure = new Error(`OSError: 无法读取文件：${path}`)
      failure.code = 'OSError'
      failure.cause = error
      throw failure
    }
    const failure = new Error(`JSONDecodeError: JSON 无法解析：${path}`)
    failure.code = 'JSONDecodeError'
    failure.cause = error
    throw failure
  }
}

/**
 * 路径存在性检查的缺省实现。
 * @param {string} path - 绝对路径。
 * @returns {boolean} 是否存在。
 */
export function pathExistsDefault(path) {
  return existsSync(path)
}

/**
 * `json.dumps(value, ensure_ascii=False, indent=2)` + `print` 的等价输出。
 *
 * 键按 UTF-8 码点序、缩进 2 空格、行尾单个 `\n`；不转义 DEL，只转义 C0 控制字符
 * （见 `PORTING.md` §9 第 2 条）。
 *
 * @param {unknown} value - 要输出的值。
 * @param {{rawNumbers?: Map<number, string>|null}} [options] - 数字字面量表。
 * @returns {string} 含结尾换行的 JSON 文本。
 */
export function emitJson(value, options = {}) {
  return jsonText(value, options)
}

/**
 * `json.dumps(value, ensure_ascii=False, indent=2) + "\n"` 的等价输出。
 *
 * 与 {@link emitJson} 是同一个实现，导出两个名字只是为了让调用点读起来更贴近
 * 源实现里 `print(json.dumps(...))` 与 `write_text(json.dumps(...) + "\n")` 的区别。
 *
 * @param {unknown} value - 要输出的值。
 * @returns {string} 含结尾换行的 JSON 文本。
 */
export function jsonFileText(value) {
  return jsonText(value)
}

/**
 * 原样解析 JSON 文本（剥 BOM），返回 `{value, rawNumbers}`。
 * @param {string} text - JSON 文本。
 * @returns {{value: unknown, rawNumbers: Map<number, string>}} 解析结果。
 */
export function parseJsonText(text) {
  return parseJson(text)
}

/**
 * 把多个 stdout 片段拼起来（保持调用点的顺序与换行）。
 * @param {...string} chunks - 片段。
 * @returns {string} 拼接结果。
 */
export function concatStdout(...chunks) {
  return chunks.join('')
}
