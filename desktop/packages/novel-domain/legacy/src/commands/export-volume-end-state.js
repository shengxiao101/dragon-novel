/**
 * 导出**卷末状态包**给设定侧（默认只读，`--execute` 才写）。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/scripts/export_volume_end_state.py`。
 *
 * 创作侧拥有已提交正文与其运行时状态；设定侧拥有计划与设定。两侧通过可审阅的状态包对接，
 * 谁也不直接改对方的文件。本命令只写 `memory/exports/`，**从不**写 `story-bible/`。
 *
 * ```bash
 * python scripts/export_volume_end_state.py <项目根> --volume volume-01 --json
 * python scripts/export_volume_end_state.py <项目根> --volume volume-01 \
 *     --date 2026-09-13 --execute
 * ```
 *
 * 要点（与源实现的模块 docstring 逐条一致）：
 *
 * - 状态只从**已提交**的 `memory/state/current.md` 与 `main/` 正文导出；分支不是 `main`
 *   时一律标成 `uncommitted`（备选分支不是"已发生事实"）；
 * - `--date` 由调用方显式给出（内核不读时钟，保证同一份输入导出逐字节一致）；
 * - `memory_through` 与 `main_through` **分别记录**：正文可能已经写到第 11 章，而 memory
 *   只同步到第 10 章——把后者当前者会让设定侧继承还没进入记忆的结局。
 *
 * 移植约定（`PORTING.md` §5 第 9/10/11 条）
 * ---------------------------------------
 * - 不移植进程级 `argparse`：导出 {@link runExportVolumeEndState}，返回
 *   `{ok, exitCode, stdout, stderr, data}`；
 * - 每个 `print(...)` 的内容按原换行拼进 `stdout`（`file=sys.stderr` 的进 `stderr`），
 *   `return 1` / `return 2` 变成 `exitCode: 1` / `exitCode: 2`；
 * - `argparse` 的必填校验保留成显式校验 {@link parseArgv}，错误文案逐字照抄
 *   （`usage:` 段见 {@link USAGE}，第二行见 {@link PROG}）；
 * - 领域逻辑全部来自 `../runtime/volume-state.js`，本模块只有参数解析与输出组装。
 *
 * `configure_utf8_stdio()` 在 Node 侧是空操作（Node 的 stdout 已是 UTF-8），
 * 仍按源实现的调用点调用 {@link configureUtf8Stdio}，语义等价且无副作用。
 *
 * 路径口径（本移植的显式约定）
 * ---------------------------
 * 源实现用 `Path(argv.root)` 相对**进程 CWD** 解析，并用 `Path.as_posix()` 打印目标路径。
 * 本移植把相对路径按 `io.cwd`（缺省 `process.cwd()`）解析后再交给内核，打印时**还原成
 * 源实现会打印的形态**：argv 给的是相对路径就打印相对 POSIX 路径，给的是绝对路径就打印
 * 绝对 POSIX 路径。因此 `io.cwd` 等于源实现运行时的 CWD 时，stdout 逐字节一致。
 *
 * @module commands/export-volume-end-state
 */

import { isAbsolute, relative, resolve } from 'node:path'

import { configureUtf8Stdio } from '../runtime/cli-io.js'
import {
  buildVolumeEndState,
  exportPath,
  validateVolumeEndState,
  writeVolumeEndState,
} from '../runtime/volume-state.js'
import { dumps } from '../lib/dsh.js'

/**
 * `argparse` 的 prog 名取 `sys.argv[0]` 的文件名，移植后仍是源脚本名，
 * 因此 `error:` 行的前缀逐字一致。
 * @type {string}
 */
export const PROG = 'export_volume_end_state.py'

/**
 * `usage:` 段，由源实现（Python 3.14，默认 80 列）逐字捕获。
 * @type {string}
 */
export const USAGE = [
  'usage: export_volume_end_state.py [-h] --volume VOLUME [--branch BRANCH]',
  '                                  [--date EXPORTED_AT] [--execute] [--json]',
  '                                  root',
].join('\n')

/**
 * `--help` 的完整输出（usage + 折叠后的 description + `positional arguments:` +
 * `options:` 两段），由源实现（Python 3.14，默认 80 列）逐字捕获后内联。
 *
 * 为什么内联而不是现场拼：argparse 的 help 正文是 `_fill_text` 把 docstring 折叠成
 * 80 列的排版产物（含反引号与折行），手工转写必然漂移。测试断言
 * `HELP_TEXT === golden.volume_end_state.help.stdout`，注入错误会被直接抓出。
 *
 * @type {string}
 */
export const HELP_TEXT = "usage: export_volume_end_state.py [-h] --volume VOLUME [--branch BRANCH]\n                                  [--date EXPORTED_AT] [--execute] [--json]\n                                  root\n\n导出**卷末状态包**给设定侧（默认只读，``--execute`` 才写）。\n创作侧拥有已提交正文与其运行时状态；设定侧拥有计划与设定。两侧通过可审阅的状态包对接， 谁也不直接改对方的文件。本命令只写\n``memory/exports/``，**从不**写 ``story-bible/``。 ```bash python\nscripts/export_volume_end_state.py <项目根> --volume volume-01 --json python\nscripts/export_volume_end_state.py <项目根> --volume volume-01 --date 2026-09-13\n--execute ``` 要点： - 状态只从**已提交**的 ``memory/state/current.md`` 与 ``main/`` 正文导出；\n分支不是 ``main`` 时一律标成 ``uncommitted``（备选分支不是\"已发生事实\"）。 - ``--date``\n由调用方显式给出（内核不读时钟，保证同一份输入导出逐字节一致）。 - ``memory_through`` 与 ``main_through``\n**分别记录**：正文可能已经写到第 11 章， 而 memory 只同步到第 10 章——把后者当前者会让设定侧继承还没进入记忆的结局。\n\npositional arguments:\n  root                项目根目录（含 main/ 与 memory/）\n\noptions:\n  -h, --help          show this help message and exit\n  --volume VOLUME     要导出的卷号（如 volume-01）\n  --branch BRANCH     来源分支；非 main 时标记为未提交\n  --date EXPORTED_AT  导出日期（ISO，显式传入以保证可复现）\n  --execute           真正写入 memory/exports/\n  --json\n"

/**
 * 参数声明，顺序照抄源实现的 `add_argument` 顺序（顺序决定"缺少哪些参数"的枚举顺序）。
 *
 * `names` 的第 0 项是 `argparse` 的 `option_strings[0]`，报错文案里用它；
 * `kind: 'flag'` 对应 `action="store_true"`。
 *
 * @type {ReadonlyArray<{names: string[], dest: string, kind: 'flag'|'value',
 *   required?: boolean, default?: unknown, metavar?: string, exits?: boolean, help: string}>}
 */
export const ARGUMENTS = Object.freeze([
  {
    names: ['-h', '--help'],
    dest: 'help',
    kind: 'flag',
    default: false,
    exits: true,
    help: "show this help message and exit",
  },
  {
    names: ['--volume'],
    dest: 'volume',
    kind: 'value',
    required: true,
    metavar: 'VOLUME',
    help: '要导出的卷号（如 volume-01）',
  },
  {
    names: ['--branch'],
    dest: 'branch',
    kind: 'value',
    default: 'main',
    metavar: 'BRANCH',
    help: '来源分支；非 main 时标记为未提交',
  },
  {
    names: ['--date'],
    dest: 'exportedAt',
    kind: 'value',
    default: null,
    metavar: 'EXPORTED_AT',
    help: '导出日期（ISO，显式传入以保证可复现）',
  },
  {
    names: ['--execute'],
    dest: 'execute',
    kind: 'flag',
    default: false,
    help: '真正写入 memory/exports/',
  },
  {
    names: ['--json'],
    dest: 'asJson',
    kind: 'flag',
    default: false,
    help: '',
  },
])

/**
 * 位置参数声明（源实现 `parser.add_argument("root", type=Path, ...)`）。
 * @type {ReadonlyArray<{dest: string, name: string, help: string}>}
 */
export const POSITIONALS = Object.freeze([
  { dest: 'root', name: 'root', help: '项目根目录（含 main/ 与 memory/）' },
])

/** argparse `_negative_number_matcher` 的等价物（`^-\d+$|^-\d*\.\d+$`）。 */
const NEGATIVE_NUMBER_RE = /^-\d+$|^-\d*\.\d+$/

/**
 * 参数校验失败；`message` 是写进 `<prog>: error: ` 之后的部分（逐字照抄 argparse）。
 */
class ArgvError extends Error {
  /**
   * @param {string} message - argparse 的判据文本。
   */
  constructor(message) {
    super(message)
    this.name = 'ArgvError'
    /** 与 `message` 相同；供渲染 `error:` 行时直接取用。 */
    this.argvMessage = message
  }
}

/**
 * `argparse` 的 `_get_action_name`：可选参数返回全部 option_strings 用 `/` 连接，
 * 位置参数返回 metavar（缺省用 dest）。
 *
 * @param {{names: string[], dest: string, metavar?: string}} action - 参数声明。
 * @returns {string} 报错文案里使用的名字。
 */
function actionName(action) {
  if (action.names.length > 0) return action.names.join('/')
  return action.metavar ?? action.dest
}

/**
 * `argparse` 的 `_parse_optional` 判据：`-1` 这类负数不算选项，单个 `-` 也不是选项。
 *
 * @param {string} token - 命令行 token。
 * @returns {boolean} 看上去像选项时返回 true。
 */
function looksLikeOption(token) {
  if (token.length <= 1 || !token.startsWith('-')) return false
  return !NEGATIVE_NUMBER_RE.test(token)
}

/**
 * 按 argparse 的规则匹配选项写法：先精确匹配，再允许 `--long` 的**唯一前缀**缩写。
 *
 * 实测（Python 3.14）：`--vol volume-01` 被接受为 `--volume`；`--bogus=1` 报
 * `unrecognized arguments: --bogus=1`（不剥掉 `=...`）。
 *
 * @param {string} name - 用户写出的选项名（已经去掉 `=值`）。
 * @returns {{names: string[], dest: string, kind: string, [key: string]: unknown}|null}
 *   匹配到的声明；没有任何匹配时 `null`。
 * @throws {ArgvError} 前缀命中多个选项（`ambiguous option: ...`）。
 */
function matchOption(name) {
  for (const action of ARGUMENTS) {
    if (action.names.includes(name)) return action
  }
  if (!name.startsWith('--')) return null
  const matches = []
  for (const action of ARGUMENTS) {
    for (const candidate of action.names) {
      if (candidate.startsWith(name)) matches.push({ action, candidate })
    }
  }
  if (matches.length === 0) return null
  if (matches.length > 1) {
    throw new ArgvError(
      `ambiguous option: ${name} could match ${matches.map((item) => item.candidate).join(', ')}`,
    )
  }
  return matches[0].action
}

/**
 * 解析并校验 argv，复刻源实现 `parser.parse_args(argv)` 的行为与文案。
 *
 * @param {string[]|null|undefined} argv - 不含程序名的参数列表；`null` 等同 `[]`。
 * @returns {{help: boolean, root: string|null, volume: string|null, branch: string,
 *   exportedAt: string|null, execute: boolean, asJson: boolean}} 解析结果。
 * @throws {ArgvError} 必填缺失、取值缺失、未知参数；调用方渲染成 `error:` 行并返回 2。
 */
export function parseArgv(argv) {
  /** @type {Record<string, unknown>} */
  const values = {}
  for (const action of ARGUMENTS) values[action.dest] = action.default
  for (const positional of POSITIONALS) values[positional.dest] = null
  /** @type {string[]} */
  const positionals = []
  /** @type {string[]} */
  const unrecognized = []
  const tokens = [...(argv ?? [])]
  while (tokens.length > 0) {
    const token = tokens.shift()
    if (token === '--') {
      positionals.push(...tokens.splice(0, tokens.length))
      break
    }
    if (!looksLikeOption(token)) {
      positionals.push(token)
      continue
    }
    const equals = token.indexOf('=')
    const name = equals >= 0 ? token.slice(0, equals) : token
    const explicit = equals >= 0 ? token.slice(equals + 1) : null
    const action = matchOption(name)
    if (action === null) {
      unrecognized.push(token)
      continue
    }
    if (action.kind === 'flag') {
      if (explicit !== null) {
        throw new ArgvError(
          `argument ${actionName(action)}: ignored explicit argument '${explicit}'`,
        )
      }
      values[action.dest] = true
      // argparse 的 `-h` 动作在处理到这个 token 时**立刻**打印 help 并退出，
      // 因此它优先于末尾的必填校验与 extras 报告（实测 `--help` 单独给出时退出码是 0）。
      if (action.exits === true) return /** @type {any} */ (values)
      continue
    }
    let value
    if (explicit !== null) {
      value = explicit
    } else {
      const next = tokens[0]
      if (next === undefined || looksLikeOption(next)) {
        throw new ArgvError(`argument ${actionName(action)}: expected one argument`)
      }
      value = tokens.shift()
    }
    values[action.dest] = value
  }
  if (positionals.length > POSITIONALS.length) {
    unrecognized.push(...positionals.splice(POSITIONALS.length))
  }
  for (let index = 0; index < positionals.length; index += 1) {
    values[POSITIONALS[index].dest] = positionals[index]
  }
  if (unrecognized.length > 0) {
    throw new ArgvError(`unrecognized arguments: ${unrecognized.join(' ')}`)
  }
  // argparse 在 self._actions 的顺序上收集必填项：位置参数先于后面声明的可选项，
  // 因此 `root, --volume`（实测 Python 3.14 的文案）。
  const missing = []
  for (const positional of POSITIONALS) {
    if (values[positional.dest] === null || values[positional.dest] === undefined) {
      missing.push(positional.name)
    }
  }
  for (const action of ARGUMENTS) {
    if (action.required && (values[action.dest] === null || values[action.dest] === undefined)) {
      // 源实现里 `root` 声明在 `--volume` 之前，因此这个追加顺序与 argparse 一致。
      missing.push(action.names[0])
    }
  }
  if (missing.length > 0) {
    throw new ArgvError(`the following arguments are required: ${missing.join(', ')}`)
  }
  return /** @type {any} */ (values)
}

/**
 * 把 `argparse` 写进 stderr 的两段渲染出来：`usage: ...` 一行组 + `<prog>: error: <msg>`。
 *
 * @param {string} message - {@link ArgvError} 的文案。
 * @returns {string} 完整 stderr 文本（含结尾换行）。
 */
export function renderArgvError(message) {
  return `${USAGE}\n${PROG}: error: ${message}\n`
}

/**
 * 绝对路径 → POSIX 形式（源实现的 `Path.as_posix()`）。
 * @param {string} target - 路径。
 * @returns {string} 用 `/` 分隔的路径。
 */
function toPosix(target) {
  return String(target).replaceAll('\\', '/')
}

/**
 * 把内核返回的路径渲染成**源实现会打印的形态**。
 *
 * @param {string} target - 绝对路径。
 * @param {{rootValue: string, cwd: string}} context - argv 里给出的 root 原文与基准目录。
 * @returns {string} 相对 POSIX（root 给的是相对路径）或绝对 POSIX（root 给的是绝对路径）。
 */
function displayPath(target, context) {
  if (isAbsolute(context.rootValue)) return toPosix(target)
  return toPosix(relative(context.cwd, target))
}

/**
 * 运行 `export_volume_end_state.py`。
 *
 * 行为与源实现的 `main(argv)` 逐条对应：先做参数校验（失败即 `exitCode: 2` + argparse 文案），
 * 再构造状态包（`ValueError`/`OSError` → `VOLUME_STATE_FAILED` + `exitCode: 2`），
 * 再做结构校验（有问题 → 每条 `"{code} {path}: {message}"` 进 `stderr` + `exitCode: 1`），
 * 最后按 `--execute` 走只读计划或落盘分支。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {object} [io] - 注入点。
 * @param {string} [io.cwd] - 相对路径的基准目录；缺省 `process.cwd()`。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 *   只读分支的 `data` 是 `{...payload, target, writes_files: false}`；落盘分支的 `data` 是
 *   `{written, state_status}`；参数错误时 `data` 为 `null`。
 * @remarks 副作用：`--execute` 时创建 `memory/exports/` 并原子替换目标文件；其余路径只读。
 */
export async function runExportVolumeEndState(argv = null, io = {}) {
  return emitOutput(io, await exportVolumeEndStateResult(argv, io))
}

/**
 * 把输出按宿主约定转发到注入的写端口（`PORTING.md` §5 第 10 条的注入点）。
 *
 * 返回值里的 `stdout`/`stderr` 仍是**唯一权威**（`src/operations.js` 用的就是它们）；
 * 转发只是照顾"只监听 `io` 的宿主"，与同包的 `commands/generate-chapter.js` 保持同一约定。
 *
 * @param {object} io - 命令注入点。
 * @param {{stdout: string, stderr: string}} result - 命令结果。
 * @returns {object} 原样返回 `result`。
 */
function emitOutput(io, result) {
  if (typeof io?.writeStdout === 'function' && result.stdout) io.writeStdout(result.stdout)
  if (typeof io?.writeStderr === 'function' && result.stderr) io.writeStderr(result.stderr)
  return result
}

/**
 * {@link runExportVolumeEndState} 的实现体（参数解析、领域调用、输出组装）。
 * 与导出入口的唯一差别是不向 `io.writeStdout` / `io.writeStderr` 转发。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {object} [io] - 注入点（`cwd`）。
 * @returns {Promise<object>} 同 {@link runExportVolumeEndState}。
 */
async function exportVolumeEndStateResult(argv = null, io = {}) {
  configureUtf8Stdio()
  const cwd = String(io?.cwd ?? process.cwd())

  let args
  try {
    args = parseArgv(argv)
  } catch (error) {
    if (!(error instanceof ArgvError)) throw error
    return { ok: false, exitCode: 2, stdout: '', stderr: renderArgvError(error.argvMessage), data: null }
  }

  if (args.help) {
    // 源实现由 argparse 打印 usage + description + 两段参数表（逐字内联在 HELP_TEXT）。
    return {
      ok: true,
      exitCode: 0,
      stdout: HELP_TEXT,
      stderr: '',
      data: {
        help: {
          usage: USAGE,
          positional: POSITIONALS.map((item) => ({ name: item.name, help: item.help })),
          options: ARGUMENTS.map((item) => ({
            flags: item.names,
            metavar: item.metavar ?? null,
            required: item.required === true,
            help: item.help,
          })),
        },
      },
    }
  }

  const rootValue = String(args.root)
  const projectRoot = resolve(cwd, rootValue)
  const context = { rootValue, cwd }
  /** @type {Record<string, unknown>} */
  let payload
  try {
    payload = buildVolumeEndState(projectRoot, {
      volume: args.volume,
      branch: args.branch,
      exportedAt: args.exportedAt,
    })
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `VOLUME_STATE_FAILED: ${errorMessage(error)}\n`,
      data: null,
    }
  }

  const problems = validateVolumeEndState(payload)
  if (problems.length > 0) {
    const stderr = problems
      .map((item) => `${item.code} ${item.path}: ${item.message}\n`)
      .join('')
    return { ok: false, exitCode: 1, stdout: '', stderr, data: { problems } }
  }

  const target = exportPath(projectRoot, String(payload.volume))
  if (!args.execute) {
    const targetDisplay = displayPath(target, context)
    const view = { ...payload, target: targetDisplay, writes_files: false }
    if (args.asJson) {
      // 源实现 `print(json.dumps(view, ensure_ascii=False, indent=2))`：不排序键、不换行收尾。
      return { ok: true, exitCode: 0, stdout: `${dumps(view, { indent: '  ' })}\n`, stderr: '', data: view }
    }
    const lines = [
      `卷末状态包（只读计划）：${payload.volume} / 分支 ${payload.branch} / ${payload.state_status}`,
      `- memory 截至章节：${pyStr(payload.memory_through)}`,
      `- 正文最大章号：${pyStr(payload.main_through)}（共 ${pyStr(payload.chapter_count)} 章）`,
      `- memory 文件：${Object.keys(payload.memory_digests ?? {}).length} 个`,
      `- 目标：${targetDisplay}`,
    ]
    if (payload.state_status !== 'committed') {
      lines.push('警告：这不是已提交状态，设定侧不得把它当作 committed-ending。')
    }
    lines.push('这是只读计划：没有创建或修改任何文件。')
    return { ok: true, exitCode: 0, stdout: `${lines.join('\n')}\n`, stderr: '', data: view }
  }

  /** @type {string} */
  let written
  try {
    written = writeVolumeEndState(projectRoot, payload)
  } catch (error) {
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `VOLUME_STATE_FAILED: ${errorMessage(error)}\n`,
      data: null,
    }
  }
  const writtenDisplay = displayPath(written, context)
  if (args.asJson) {
    const view = { written: writtenDisplay, state_status: payload.state_status }
    return { ok: true, exitCode: 0, stdout: `${dumps(view, { indent: '  ' })}\n`, stderr: '', data: view }
  }
  return {
    ok: true,
    exitCode: 0,
    stdout: `已写出卷末状态包：${writtenDisplay}\n`,
    stderr: '',
    data: { written: writtenDisplay, state_status: payload.state_status },
  }
}

/**
 * 异常文案（源实现 f-string 里的 `{exc}`）。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Python `str()` 的等价渲染（`None` / `True` / `False` 与源实现逐字一致）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}
