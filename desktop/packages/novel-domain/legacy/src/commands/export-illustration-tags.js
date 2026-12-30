/**
 * 把分卷角色卡的「外貌 / 穿衣」转成英文 tag，产出立绘 CLI 可直接吃的 tags.json。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/scripts/export_illustration_tags.py`。
 *
 * 这是设定侧立绘流程的**上游**：设定侧 `generate_character_illustrations.py` 接受
 * `--tags tags.json`（`{角色ID: "english, danbooru, tags"}`），本命令负责用模型把它造出来。
 *
 * 默认**只读**（打印 tag 与目标路径，不落盘）；加 `--execute` 才写。
 *
 * 模型来自环境变量（与 `generate_chapter.py` 同一套约定）::
 *
 *     NOVEL_OPENAI_BASE_URL   NOVEL_OPENAI_API_KEY   NOVEL_OPENAI_MODEL
 *     NOVEL_OPENAI_TIMEOUT（可选，默认 600）   NOVEL_OPENAI_MAX_RETRIES（可选，默认 2）
 *
 * 移植约定（`PORTING.md` §5 第 9/10/11 条）
 * ---------------------------------------
 * - 不移植进程级 `argparse`：导出 {@link runExportIllustrationTags}，返回
 *   `{ok, exitCode, stdout, stderr, data}`；
 * - `print(...)` 收进 `stdout`（`file=sys.stderr` 的进 `stderr`），`return 2` 变成
 *   `exitCode: 2`；`argparse` 的必填校验见 {@link parseArgv}，文案逐字照抄；
 * - 领域逻辑来自 `../runtime/illustration-tags.js`、`../runtime/model-config.js`、
 *   `../runtime/openai-compatible-adapter.js`，本模块只有参数解析、装配与输出组装；
 * - `configure_utf8_stdio()` 在 Node 侧是空操作（源实现的注释：报告里有中文，不固定 stdio
 *   会在 Windows 下编成 GBK；Node 的 stdout 恒为 UTF-8，因此没有等价动作）。
 *
 * 路径口径（本移植的显式约定）
 * ---------------------------
 * - 落盘/读取用**绝对路径**：相对 argv 按 `io.cwd`（缺省 `process.cwd()`）解析；
 * - 报告里回显的路径按**源实现会打印的形态**渲染：`_default_out(...)` 用 `str(Path)`
 *   形态（平台分隔符、相对 argv 保持相对），`--out` 用 `str(Path)` 形态；
 * - 例外：`--config` 交给内核的绝对路径会出现在 `credentials.path` 与
 *   `MODEL_MISSING_CONFIG` 文案的「已查 <path>」里。给相对路径且 `io.cwd` 不等于
 *   `process.cwd()` 时，那里显示绝对路径（源实现显示相对路径）。
 *
 * @module commands/export-illustration-tags
 */

import { join, resolve } from 'node:path'
import { statSync } from 'node:fs'

import { atomicWriteText, dumps, NovelError } from '../lib/dsh.js'
import { isSafeRelativePath } from '../lib/paths.js'
import { configureUtf8Stdio } from '../runtime/cli-io.js'
import { tagFilePath, tagsForCards } from '../runtime/illustration-tags.js'
import { ModelConfigError, resolveCredentials } from '../runtime/model-config.js'
import { OpenAICompatibleAdapter } from '../runtime/openai-compatible-adapter.js'

/**
 * `argparse` 的 prog 名（`sys.argv[0]` 的文件名）；`error:` 行的前缀逐字一致。
 * @type {string}
 */
export const PROG = 'export_illustration_tags.py'

/**
 * `usage:` 段，由源实现（Python 3.14，默认 80 列）逐字捕获。
 * @type {string}
 */
export const USAGE = [
  'usage: export_illustration_tags.py [-h] --volume VOLUME [--out OUT]',
  '                                   [--date GENERATED_AT] [--no-reuse]',
  '                                   [--model MODEL] [--config CONFIG]',
  '                                   [--execute] [--json]',
  '                                   root',
].join('\n')

/**
 * `--help` 的完整输出（usage + 折叠后的 description + 两段参数表），由源实现
 * （Python 3.14，默认 80 列）逐字捕获后内联；理由见
 * `commands/export-volume-end-state.js` 的同名常量。
 *
 * @type {string}
 */
export const HELP_TEXT = "usage: export_illustration_tags.py [-h] --volume VOLUME [--out OUT]\n                                   [--date GENERATED_AT] [--no-reuse]\n                                   [--model MODEL] [--config CONFIG]\n                                   [--execute] [--json]\n                                   root\n\n把分卷角色卡的「外貌 / 穿衣」转成英文 tag，产出立绘 CLI 可直接吃的 tags.json。 这是设定侧立绘流程的**上游**：设定侧\n``generate_character_illustrations.py`` 接受 ``--tags tags.json``（``{角色ID:\n\"english, danbooru, tags\"}``），本脚本负责用模型把它造出来。 默认**只读**（打印 tag 与目标路径，不落盘）；加\n``--execute`` 才写。 模型来自环境变量（与 ``generate_chapter.py`` 同一套约定）::\nNOVEL_OPENAI_BASE_URL NOVEL_OPENAI_API_KEY NOVEL_OPENAI_MODEL\nNOVEL_OPENAI_TIMEOUT（可选，默认 600） NOVEL_OPENAI_MAX_RETRIES（可选，默认 2） 用法（项目根目录下）::\npython novel-maker-skill/skills/novel-\nmaker/scripts/export_illustration_tags.py . \\ --volume volume-01 --json ...\n--out tags.json --execute 拿到 ``tags.json`` 后接立绘:: python novel-setting-\nskill/scripts/generate_character_illustrations.py . \\ --volume volume-01\n--tags tags.json --date 2026-11-01 --execute\n\npositional arguments:\n  root                 小说项目根目录\n\noptions:\n  -h, --help           show this help message and exit\n  --volume VOLUME      卷目录 token，须与 P6 卷计划一致（如 volume-01）\n  --out OUT            提示词文件输出路径；缺省 <项目>/story-bible/characters/<卷>/character-\n                       illustrations/立绘提示词.json\n  --date GENERATED_AT  记录用的日期（ISO）；写文件时必填，内核不读时钟\n  --no-reuse           不复用已记录的 tag，全部重新问模型\n  --model MODEL        覆盖配置文件/环境变量里的模型名\n  --config CONFIG      覆盖模型配置路径（默认用技能自带的 assets/config/模型API.md）\n  --execute            写出提示词文件（缺省只读）\n  --json               输出机器可读报告\n"

/**
 * 三项必填的环境变量（源实现 `_REQUIRED_ENV`）。
 *
 * 注意：真正读取它们的是 `../runtime/model-config.js`（配置文件 + 环境变量，环境变量优先）；
 * 这个常量在源实现里只是"需要哪些环境变量"的自述，移植后同样不再被读取。
 * @type {ReadonlyArray<string>}
 */
export const REQUIRED_ENV = Object.freeze([
  'NOVEL_OPENAI_BASE_URL',
  'NOVEL_OPENAI_API_KEY',
  'NOVEL_OPENAI_MODEL',
])

/**
 * 参数声明，顺序照抄源实现的 `add_argument` 顺序。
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
    help: 'show this help message and exit',
  },
  {
    names: ['--volume'],
    dest: 'volume',
    kind: 'value',
    required: true,
    metavar: 'VOLUME',
    help: '卷目录 token，须与 P6 卷计划一致（如 volume-01）',
  },
  {
    names: ['--out'],
    dest: 'out',
    kind: 'value',
    default: null,
    metavar: 'OUT',
    help: '提示词文件输出路径；缺省 <项目>/story-bible/characters/<卷>/character-illustrations/立绘提示词.json',
  },
  {
    names: ['--date'],
    dest: 'generatedAt',
    kind: 'value',
    default: '',
    metavar: 'GENERATED_AT',
    help: '记录用的日期（ISO）；写文件时必填，内核不读时钟',
  },
  {
    names: ['--no-reuse'],
    dest: 'noReuse',
    kind: 'flag',
    default: false,
    help: '不复用已记录的 tag，全部重新问模型',
  },
  {
    names: ['--model'],
    dest: 'model',
    kind: 'value',
    default: null,
    metavar: 'MODEL',
    help: '覆盖配置文件/环境变量里的模型名',
  },
  {
    names: ['--config'],
    dest: 'config',
    kind: 'value',
    default: null,
    metavar: 'CONFIG',
    help: '覆盖模型配置路径（默认用技能自带的 assets/config/模型API.md）',
  },
  {
    names: ['--execute'],
    dest: 'execute',
    kind: 'flag',
    default: false,
    help: '写出提示词文件（缺省只读）',
  },
  {
    names: ['--json'],
    dest: 'asJson',
    kind: 'flag',
    default: false,
    help: '输出机器可读报告',
  },
])

/**
 * 位置参数声明（源实现 `parser.add_argument("root", type=Path, ...)`）。
 * @type {ReadonlyArray<{dest: string, name: string, help: string}>}
 */
export const POSITIONALS = Object.freeze([
  { dest: 'root', name: 'root', help: '小说项目根目录' },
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
    /** 与 `message` 相同；渲染 `error:` 行时直接取用。 */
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
 * `argparse` 的 `_parse_optional` 判据。
 * @param {string} token - 命令行 token。
 * @returns {boolean} 看上去像选项时返回 true。
 */
function looksLikeOption(token) {
  if (token.length <= 1 || !token.startsWith('-')) return false
  return !NEGATIVE_NUMBER_RE.test(token)
}

/**
 * 按 argparse 的规则匹配选项写法（含 `--long` 的唯一前缀缩写）。
 *
 * @param {string} name - 用户写出的选项名（已去掉 `=值`）。
 * @returns {{names: string[], dest: string, kind: string, [key: string]: unknown}|null}
 *   匹配到的声明；无匹配时 `null`。
 * @throws {ArgvError} 前缀命中多个选项。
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
 * @returns {{help: boolean, root: string|null, volume: string|null, out: string|null,
 *   generatedAt: string, noReuse: boolean, model: string|null, config: string|null,
 *   execute: boolean, asJson: boolean}} 解析结果。
 * @throws {ArgvError} 必填缺失、取值缺失、未知参数。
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
      // 因此它优先于末尾的必填校验与 extras 报告。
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
  const missing = []
  for (const positional of POSITIONALS) {
    if (values[positional.dest] === null || values[positional.dest] === undefined) {
      missing.push(positional.name)
    }
  }
  for (const action of ARGUMENTS) {
    if (action.required && (values[action.dest] === null || values[action.dest] === undefined)) {
      missing.push(action.names[0])
    }
  }
  if (missing.length > 0) {
    throw new ArgvError(`the following arguments are required: ${missing.join(', ')}`)
  }
  return /** @type {any} */ (values)
}

/**
 * 渲染 `argparse` 写进 stderr 的两段。
 *
 * @param {string} message - {@link ArgvError} 的文案。
 * @returns {string} 完整 stderr 文本（含结尾换行）。
 */
export function renderArgvError(message) {
  return `${USAGE}\n${PROG}: error: ${message}\n`
}

/**
 * Python `Path.name` 的等价物（`.` / `..` / 根目录的名字是空串）。
 * @param {string} target - 路径原文。
 * @returns {string} 最后一段。
 */
function pythonPathName(target) {
  const text = String(target).replace(/[\\/]+$/, '')
  if (text === '' || text === '.' || text === '..') return ''
  const parts = text.split(/[\\/]+/).filter((part) => part.length > 0)
  const last = parts.length > 0 ? parts[parts.length - 1] : ''
  return last === '.' || last === '..' ? '' : last
}

/**
 * 目录判定（源实现 `Path.is_dir()`）。
 * @param {string} target - 路径。
 * @returns {boolean} 是目录时返回 true。
 */
function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * 缺省输出路径（源实现 `_default_out`）：项目根不是 `story-bible` 时下探一级。
 *
 * @param {string} rootValue - argv 里的根原文（用于回显）。
 * @param {string} rootAbsolute - 解析后的绝对根（用于探测与落盘）。
 * @param {string} volume - 卷号。
 * @returns {{display: string, absolute: string}} 回显形态与真实路径。
 */
export function defaultOut(rootValue, rootAbsolute, volume) {
  if (pythonPathName(rootValue) !== 'story-bible' && isDirectory(join(rootAbsolute, 'story-bible'))) {
    return {
      display: tagFilePath(join(rootValue, 'story-bible'), volume),
      absolute: tagFilePath(join(rootAbsolute, 'story-bible'), volume),
    }
  }
  return { display: tagFilePath(rootValue, volume), absolute: tagFilePath(rootAbsolute, volume) }
}

/**
 * 按既有约定装配适配器：**配置文件 + 环境变量**（环境变量优先）。
 *
 * 对应源实现 `adapter_from_env(model=None, config_path=None)`：取值的单一来源是
 * `runtime/model_config`——它读技能自带的 `assets/config/模型API.md`，环境变量
 * `NOVEL_OPENAI_*` 覆盖之。两处都没有则明确报出 `TAGS_MISSING_CONFIG`，不回退到任何默认端点。
 *
 * @param {string|null} [model=null] - 覆盖模型名。
 * @param {string|null} [configPath=null] - 覆盖配置文件路径（绝对路径）。
 * @param {{env?: Record<string, string>|null}} [options] - `env` 是环境变量表；
 *   缺省读 `process.env`，**空对象表示不使用任何环境变量**。
 * @returns {{credentials: import('../runtime/model-config.js').ModelCredentials,
 *   adapter: OpenAICompatibleAdapter}} 凭据与适配器（源实现返回 2 元组，JS 用字段对象）。
 * @throws {NovelError} `TAGS_MISSING_CONFIG`（源实现的 `ValueError`）；
 *   `message` 形如 `TAGS_MISSING_CONFIG: MODEL_MISSING_CONFIG: ...`。
 * @throws {Error} 配置文件存在但读不了/非法 UTF-8：源实现同样不让它落进 `except ValueError`。
 */
export function adapterFromEnv(model = null, configPath = null, options = {}) {
  let credentials
  try {
    credentials = resolveCredentials(configPath, { model, env: options.env })
  } catch (error) {
    if (error instanceof ModelConfigError) {
      throw new NovelError('TAGS_MISSING_CONFIG', error.message, { cause: error })
    }
    throw error
  }
  const adapter = new OpenAICompatibleAdapter({
    base_url: String(credentials.value('api.base_url')),
    api_key: String(credentials.value('api.api_key')),
    model: String(credentials.value('api.model')),
    // 源实现 `float(credentials.get("api.timeout_seconds", 600.0))` 与 `int(...max_retries...)`。
    timeout: Number(credentials.get('api.timeout_seconds', 600.0)),
    max_retries: Math.trunc(Number(credentials.get('api.max_retries', 2))),
  })
  return { credentials, adapter }
}

/**
 * 源实现模块级 `run(root, volume, *, adapter, model, out, execute, generated_at="", reuse=True)`。
 *
 * 只读：新条目通过 `report.tag_file` 交给调用方；只有 `execute=true` 且没有错误、有条目、
 * 有 `--out` 时才落盘。
 *
 * @param {string} root - 项目根（绝对路径；自动下探一级 `story-bible/`）。
 * @param {string} volume - 卷号。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {{generate: Function}} options.adapter - 生成适配器（真实模型或测试替身）。
 * @param {string} options.model - 模型名（进记录并参与复用判定）。
 * @param {string} options.outAbsolute - 真实输出路径（绝对）。
 * @param {string|null} options.outDisplay - 报告里回显的 `out`（源实现 `str(out)`）。
 * @param {boolean} options.execute - 是否落盘。
 * @param {string} [options.generatedAt=''] - 记录用日期，内核不读时钟。
 * @param {boolean} [options.reuse=true] - 是否复用已记录且未失效的 tag。
 * @param {{cancelled: boolean}|null} [options.cancellation=null] - 协作式取消令牌。
 * @returns {Promise<Record<string, unknown>>} 批次报告（含 `volume`/`out`/`written`/`reason`）。
 * @remarks 副作用：`execute` 且条件齐备时原子写出 `outAbsolute`。
 *   `--execute 需要 --out 指定输出路径` 这条分支在源实现里因 `args.out or _default_out(...)`
 *   恒不为 None 而不可达；此处照抄现状（`@todo 源实现未实现，保持同等行为`）。
 */
export async function runTagExport(root, volume, options) {
  const {
    adapter,
    model,
    outAbsolute,
    outDisplay,
    execute,
    generatedAt = '',
    reuse = true,
    cancellation = null,
  } = options
  const report = await tagsForCards(root, volume, {
    adapter,
    model,
    generatedAt,
    tagFile: outAbsolute,
    reuse,
    cancellation,
  })
  report.volume = volume
  report.out = outDisplay ? String(outDisplay) : null
  report.written = false
  if (report.errors.length > 0) {
    // 有错就不写文件：半个提示词文件会让立绘静默退回中文描述，看起来像成功。
    report.reason = '存在转换失败的角色，未写出提示词文件'
    return report
  }
  if (report.tag_file.entries.length === 0) {
    report.reason = '没有可转换的角色卡'
    return report
  }
  if (!execute) {
    report.reason = '只读模式：加 --execute 写出提示词文件'
      + `（复用 ${report.reused.length} 张，需重新生成 ${report.regenerated.length} 张）`
    return report
  }
  if (outAbsolute === null) {
    report.reason = '--execute 需要 --out 指定输出路径'
    return report
  }
  // 源实现 `_write_atomic`：同目录临时文件 → flush → fsync → os.replace，
  // 文本口径 = `json.dumps(tag_file, ensure_ascii=False, indent=2) + "\n"`（**不排序键**）。
  atomicWriteText(
    outAbsolute,
    dumps(report.tag_file, { indent: '  ', trailingNewline: true }),
  )
  report.written = true
  report.reason = `已写出 ${report.tag_file.entries.length} 个角色的提示词`
    + `（复用 ${report.reused.length}，新生成 ${report.regenerated.length}）`
  return report
}

/**
 * 运行 `export_illustration_tags.py`。
 *
 * 与源实现 `main(argv)` 逐条对应：参数校验 → `--execute` 必须给 `--date` →
 * 装配适配器（失败即 `TAGS_MISSING_CONFIG`，`exitCode: 2`）→ 批次转换 → 报告输出 →
 * `report["errors"]` 非空时 `exitCode: 2`。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {object} [io] - 注入点。
 * @param {string} [io.cwd] - 相对路径的基准目录；缺省 `process.cwd()`。
 * @param {Record<string, string>|null} [io.env] - 环境变量表；缺省 `process.env`。
 * @param {(request: {model: string|null, configPath: string|null, cwd: string}) =>
 *   {credentials: object, adapter: {generate: Function}}} [io.adapterFactory]
 *   替换 {@link adapterFromEnv} 的注入点（离线测试用；给定时不读配置文件与环境变量）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}}
 *   结果；`data` 是完整报告（含脱敏后的 `credentials`）。
 * @remarks 副作用：`--execute` 时写出提示词文件；其余路径只读。
 *   真模型调用不在本函数的覆盖范围（需要 `NOVEL_OPENAI_*`），但整条装配链路可在
 *   `io.adapterFactory` 注入下离线验证。
 */
export async function runExportIllustrationTags(argv = null, io = {}) {
  return emitOutput(io, await exportIllustrationTagsResult(argv, io))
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
 * {@link runExportIllustrationTags} 的实现体（参数解析、装配、输出组装）。
 * 与导出入口的唯一差别是不向 `io.writeStdout` / `io.writeStderr` 转发。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {object} [io] - 注入点。
 * @returns {Promise<object>} 同 {@link runExportIllustrationTags}。
 */
async function exportIllustrationTagsResult(argv = null, io = {}) {
  // 报告里有中文；源实现据此固定 stdio，Node 侧是空操作。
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

  if (args.execute && !args.generatedAt) {
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: 'TAGS_DATE_REQUIRED: --execute 必须给 --date（内核不读时钟，保证可复现）\n',
      data: null,
    }
  }

  // `--volume` 是卷目录 token，缺省落点把它拼成
  // `<root>/story-bible/characters/<卷>/character-illustrations/立绘提示词.json`。
  // 不校验时 `--volume ../../victim` 会被 `path.join` 归一化到 story-bible 之外，
  // `--execute` 随后把提示词文件写到那里——一条 schema 合法的命令写出库外文件。
  // 判据复用 `lib/paths.js` 的 `isSafeRelativePath`（本包唯一一套路径分量规则），
  // 失败形态与上面的 `TAGS_DATE_REQUIRED` 一致：exitCode 2 + 稳定前缀，不抛。
  if (String(args.volume).includes('/') || String(args.volume).includes('\\')
    || !isSafeRelativePath(String(args.volume))) {
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: 'TAGS_VOLUME_INVALID: --volume 必须是单一安全的目录名'
        + '（不得为空、不得含分隔符 / 盘符 / 上跳 / . 分量 / NTFS 数据流冒号 / Windows 设备名）：'
        + `${JSON.stringify(String(args.volume))}\n`,
      data: null,
    }
  }

  const rootValue = String(args.root)
  const rootAbsolute = resolve(cwd, rootValue)
  const configPath = args.config === null ? null : resolve(cwd, String(args.config))
  const fallbackOut = defaultOut(rootValue, rootAbsolute, String(args.volume))
  const outDisplay = args.out === null ? fallbackOut.display : join(String(args.out))
  const outAbsolute = args.out === null ? fallbackOut.absolute : resolve(cwd, String(args.out))

  /** @type {{credentials: object, adapter: {generate: Function}}} */
  let resolved
  try {
    resolved = typeof io?.adapterFactory === 'function'
      ? io.adapterFactory({ model: args.model ?? null, configPath, cwd })
      : adapterFromEnv(args.model ?? null, configPath, { env: io?.env })
  } catch (error) {
    // 源实现 `except ValueError`：`adapter_from_env` 只把 ModelConfigError 包成
    // `TAGS_MISSING_CONFIG: ...`，其他异常照旧上抛。
    if (!(error instanceof NovelError)) throw error
    return { ok: false, exitCode: 2, stdout: '', stderr: `${error.message}\n`, data: null }
  }
  const { credentials, adapter } = resolved

  const report = await runTagExport(rootAbsolute, String(args.volume), {
    adapter,
    model: String(credentials.value('api.model')),
    outAbsolute,
    outDisplay,
    execute: args.execute,
    generatedAt: args.generatedAt,
    reuse: !args.noReuse,
  })
  // 记下这次用的是哪份凭据（密钥已脱敏），便于事后核对"为什么打到了这个端点"。
  report.credentials = credentials.toJSON()

  const lines = []
  if (args.asJson) {
    // 源实现 `json.dumps(report, ensure_ascii=False, indent=2)`（不排序键）。
    lines.push(dumps(report, { indent: '  ' }))
  } else {
    for (const [characterId, tags] of sortEntries(report.tags)) {
      lines.push(`- ${characterId}：${tags}`)
    }
    for (const item of report.skipped) {
      lines.push(`跳过 ${item.character_id}：${item.reason}`)
    }
    for (const item of report.errors) {
      lines.push(`! ${item.character_id}：${item.reason}`)
    }
    const source = report.credentials
    lines.push(
      `凭据来源：${source.source}（${source.path ? source.path : '无配置文件'}）；`
      + `端点 ${source['api.base_url']}；模型 ${source['api.model']}`,
    )
    lines.push(String(report.reason))
  }
  const exitCode = report.errors.length > 0 ? 2 : 0
  return {
    ok: exitCode === 0,
    exitCode,
    stdout: `${lines.join('\n')}\n`,
    stderr: '',
    data: report,
  }
}

/**
 * Python `sorted(dict.items())` 的等价排序（按键的码点序）。
 * @param {Record<string, unknown>} mapping - 待排序的映射。
 * @returns {Array<[string, unknown]>} 排序后的键值对。
 */
function sortEntries(mapping) {
  return Object.entries(mapping ?? {}).sort((left, right) => {
    if (left[0] < right[0]) return -1
    if (left[0] > right[0]) return 1
    return 0
  })
}
