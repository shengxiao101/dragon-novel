/**
 * 生产级章节生成的命令入口（源实现 `skills/novel-maker/scripts/generate_chapter.py`）。
 *
 * 本模块负责参数校验与输出组装（`PORTING.md` §5.9–§5.11）：`argparse` 的子命令
 * 分发、`print()`、`sys.exit(2)` 都被落成 {@link runGenerateChapter} 的返回值。
 * 领域行为一律从 `../runtime/*.js` 导入，不在这里重新实现。
 * 新工作流扩展：当前作品预检采用服务端卷级门槛，生成与预览共用宿主预设绑定；
 * --preview只编译冻结产物，--artifact-id发送该产物。注册工具注入当前连接、取消和活动租约。
 *
 * 子命令与源实现逐一对应：
 * `design` / `compile` / `preflight` / `render` / `generate` / `continue` / `revise` / `inspect`。
 *
 * 退出码契约（与源实现一致）：
 * - `0` = 成功；`design` 校验通过；`generate` 的草稿状态是 `reviewed`；
 * - `1` = 任务失败：设计校验不通过、预检未通过、草稿状态不是 `reviewed`；
 * - `2` = 输入不可用：参数不合法、`--skip-preflight` 未配 `--preview`、预检阻塞、
 *   配置缺凭据（`GEN_MISSING_ENV`）、以及被 `GENERATE_CHAPTER_ERROR` 接住的
 *   `ProductionBlocked` / `ValueError` / `OSError` / `JSONDecodeError` 等价异常。
 *
 * `configure_utf8_stdio()` 在 Node 侧是空操作（Node 的 stdio 恒为 UTF-8），
 * 这里保留调用点以对应源实现（见 `runtime/cli-io.js`）。源实现的
 * `sys.path.insert(0, SKILL_ROOT)` 由 ESM 的相对导入取代，因此不搬。
 *
 * @module commands/generate-chapter
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { NovelError, jsonDumps, parseJson } from '../lib/dsh.js'
import { configureUtf8Stdio } from '../runtime/cli-io.js'
import { AdapterError, OpenAICompatibleAdapter } from '../runtime/openai-compatible-adapter.js'
import { SAMPLING_PAYLOAD_KEYS } from '../runtime/model-adapter.js'
import { reviewChapterDesign } from '../runtime/chapter-design.js'
import { compileContext } from '../runtime/compiler.js'
import { GenerationStore } from '../runtime/generation-store.js'
import { ModelConfigError, resolveCredentials } from '../runtime/model-config.js'
import { ProductionBlocked, continueDraft, generateDraft, reviseDraft } from '../runtime/production.js'
import { preflight } from '../runtime/production-preflight.js'
import { renderPromptBundle } from '../runtime/prompt-renderer.js'
import { writeTextAtomic } from '../runtime/serialization.js'
import { CancellationToken } from '../runtime/model-adapter.js'
import { observeUnifiedDraft } from '../runtime/unified-draft-compiler.js'

/**
 * 命令名。源实现是 `sys.argv[0]` 的基名，所以错误文案与
 * `python generate_chapter.py …` 的实测输出逐字一致。
 * @type {string}
 */
export const PROG = 'generate_chapter.py'

/** 顶层 usage 段（argparse 的 HelpFormatter 换行结果，Python 3.14 实测逐字捕获）。 */
export const ROOT_USAGE = [
  'usage: generate_chapter.py [-h]',
  '                           {design,compile,preflight,render,generate,continue,revise,inspect} ...',
].join('\n')

/** 子命令声明顺序；`invalid choice` 文案里的 `choose from` 列表就是这个顺序。 */
export const SUBCOMMANDS = Object.freeze([
  'design', 'compile', 'preflight', 'render', 'generate', 'continue', 'revise', 'inspect',
])

/**
 * 每个子命令的 usage 段（逐字捕获自 Python 3.14 的 argparse 输出）。
 * @type {Readonly<Record<string, string>>}
 */
export const SUB_USAGE = Object.freeze({
  design: 'usage: generate_chapter.py design [-h] [--design DESIGN] [--chapter CHAPTER] [--pov POV] [--out OUT]',
  compile: [
    'usage: generate_chapter.py compile [-h] [--config CONFIG] --request REQUEST',
    '                                   [--out OUT]',
    '                                   root',
  ].join('\n'),
  preflight: [
    'usage: generate_chapter.py preflight [-h] [--config CONFIG] --request REQUEST',
    '                                     [--out OUT] [--skip-handoff] [--json]',
    '                                     root',
  ].join('\n'),
  render: [
    'usage: generate_chapter.py render [-h] --packet PACKET --design DESIGN',
    '                                  --model MODEL --request-id REQUEST_ID',
    '                                  [--budget BUDGET] [--out OUT]',
    '                                  [--report-out REPORT_OUT]',
  ].join('\n'),
  generate: [
    'usage: generate_chapter.py generate [-h] [--config CONFIG] --request REQUEST',
    '                                    --design DESIGN --record-id RECORD_ID',
    '                                    --draft-id DRAFT_ID [--budget BUDGET]',
    '                                    [--skip-preflight] [--preview] [--json]',
    '                                    [--artifact-id ARTIFACT_ID]',
    '                                    root',
  ].join('\n'),
  continue: [
    'usage: generate_chapter.py continue [-h] [--config CONFIG]',
    '                                    --source-draft-id SOURCE_DRAFT_ID',
    '                                    [--instruction INSTRUCTION]',
    '                                    --record-id RECORD_ID --draft-id DRAFT_ID',
    '                                    [--json]',
    '                                    root',
  ].join('\n'),
  revise: [
    'usage: generate_chapter.py revise [-h] [--config CONFIG]',
    '                                  --source-draft-id SOURCE_DRAFT_ID',
    '                                  --review REVIEW [--locked-fact LOCKED_FACT]',
    '                                  [--reason REASON] --record-id RECORD_ID',
    '                                  --draft-id DRAFT_ID [--json]',
    '                                  root',
  ].join('\n'),
  inspect: [
    'usage: generate_chapter.py inspect [-h] [--config CONFIG]',
    '                                   --record-id RECORD_ID',
    '                                   root',
  ].join('\n'),
})

/**
 * 子命令的参数声明。
 *
 * - `kind: 'positional'` 的值落进同名键；`type` 为 `'int'` 时按 Python `int()` 解析。
 * - `name` 是 JS 侧的 camelCase 键（`--report-out` → `reportOut`），中文帮助文本见源实现。
 * - `required` 为 true 时缺项报 `the following arguments are required: --<flag>`。
 *
 * @type {Readonly<Record<string, {kind: string, name?: string, flags?: string[], required?: boolean,
 *   type?: string, default?: unknown, append?: boolean, help?: string}[]>>}
 */
const SUB_ARGS = Object.freeze({
  design: [
    { kind: 'value', name: 'design', flags: ['--design'], type: 'path' },
    { kind: 'value', name: 'chapter', flags: ['--chapter'], type: 'int' },
    { kind: 'value', name: 'pov', flags: ['--pov'] },
    { kind: 'value', name: 'out', flags: ['--out'], type: 'path' },
  ],
  compile: [
    { kind: 'positional', name: 'root', type: 'path' },
    { kind: 'value', name: 'config', flags: ['--config'], type: 'path' },
    { kind: 'value', name: 'request', flags: ['--request'], type: 'path', required: true },
    { kind: 'value', name: 'out', flags: ['--out'], type: 'path' },
  ],
  preflight: [
    { kind: 'positional', name: 'root', type: 'path' },
    { kind: 'value', name: 'config', flags: ['--config'], type: 'path' },
    { kind: 'value', name: 'request', flags: ['--request'], type: 'path', required: true },
    { kind: 'value', name: 'out', flags: ['--out'], type: 'path' },
    { kind: 'flag', name: 'skipHandoff', flags: ['--skip-handoff'] },
    { kind: 'flag', name: 'asJson', flags: ['--json'] },
  ],
  render: [
    { kind: 'value', name: 'packet', flags: ['--packet'], type: 'path', required: true },
    { kind: 'value', name: 'design', flags: ['--design'], type: 'path', required: true },
    { kind: 'value', name: 'model', flags: ['--model'], required: true },
    { kind: 'value', name: 'requestId', flags: ['--request-id'], required: true },
    { kind: 'value', name: 'budget', flags: ['--budget'], type: 'int', default: 0 },
    { kind: 'value', name: 'out', flags: ['--out'], type: 'path' },
    { kind: 'value', name: 'reportOut', flags: ['--report-out'], type: 'path' },
  ],
  generate: [
    { kind: 'positional', name: 'root', type: 'path' },
    { kind: 'value', name: 'config', flags: ['--config'], type: 'path' },
    { kind: 'value', name: 'request', flags: ['--request'], type: 'path', required: true },
    { kind: 'value', name: 'design', flags: ['--design'], type: 'path', required: true },
    { kind: 'value', name: 'recordId', flags: ['--record-id'], required: true },
    { kind: 'value', name: 'draftId', flags: ['--draft-id'], required: true },
    { kind: 'value', name: 'budget', flags: ['--budget'], type: 'int' },
    { kind: 'flag', name: 'skipPreflight', flags: ['--skip-preflight'] },
    { kind: 'flag', name: 'preview', flags: ['--preview'] },
    { kind: 'value', name: 'artifactId', flags: ['--artifact-id'] },
    { kind: 'flag', name: 'asJson', flags: ['--json'] },
  ],
  continue: [
    { kind: 'positional', name: 'root', type: 'path' },
    { kind: 'value', name: 'config', flags: ['--config'], type: 'path' },
    { kind: 'value', name: 'sourceDraftId', flags: ['--source-draft-id'], required: true },
    {
      kind: 'value',
      name: 'instruction',
      flags: ['--instruction'],
      default: '从上文自然续写，并保持事实与视角一致。',
    },
    { kind: 'value', name: 'recordId', flags: ['--record-id'], required: true },
    { kind: 'value', name: 'draftId', flags: ['--draft-id'], required: true },
    { kind: 'flag', name: 'asJson', flags: ['--json'] },
  ],
  revise: [
    { kind: 'positional', name: 'root', type: 'path' },
    { kind: 'value', name: 'config', flags: ['--config'], type: 'path' },
    { kind: 'value', name: 'sourceDraftId', flags: ['--source-draft-id'], required: true },
    { kind: 'value', name: 'review', flags: ['--review'], type: 'path', required: true },
    { kind: 'value', name: 'lockedFact', flags: ['--locked-fact'], append: true },
    { kind: 'value', name: 'reason', flags: ['--reason'], default: '' },
    { kind: 'value', name: 'recordId', flags: ['--record-id'], required: true },
    { kind: 'value', name: 'draftId', flags: ['--draft-id'], required: true },
    { kind: 'flag', name: 'asJson', flags: ['--json'] },
  ],
  inspect: [
    { kind: 'positional', name: 'root', type: 'path' },
    { kind: 'value', name: 'config', flags: ['--config'], type: 'path' },
    { kind: 'value', name: 'recordId', flags: ['--record-id'], required: true },
  ],
})

const COMMAND_HELP = Object.freeze({
  design: '创建或校验章节设计骨架', compile: '编译章节上下文', preflight: '检查正式生成的前置条件',
  render: '渲染模型提示词及审计报告', generate: '生成章节草稿', continue: '沿用来源格式续写草稿',
  revise: '按审阅意见修订草稿并保留锁定事实', inspect: '读取生成记录',
})
const ARG_HELP = Object.freeze({ root: '项目根目录', config: 'Host 模型连接配置', request: '上下文请求 JSON',
  out: '输出文件路径', design: '章节设计 JSON', chapter: '章节号', pov: '视角角色 ID', packet: '上下文包 JSON',
  model: '模型名', requestId: '请求 ID', budget: '提示词 token 预算', reportOut: '审计报告输出路径',
  recordId: '生成记录 ID', draftId: '草稿 ID', skipHandoff: '预检时不要求交接凭据',
  skipPreflight: '仅配合 --preview 跳过预检', preview: '只预览，不调用模型', asJson: '输出 JSON 结果',
  sourceDraftId: '来源草稿 ID', instruction: '续写指令', review: '审阅报告 JSON', lockedFact: '必须保留的事实，可重复指定', reason: '修订目的',
})
function helpText(command = null) {
  if (!command) return `${ROOT_USAGE}\n\n章节设计、上下文编译与正文生产。\n\n子命令：\n${SUBCOMMANDS.map(name => `  ${name}  ${COMMAND_HELP[name]}`).join('\n')}\n\n  -h, --help  显示帮助并退出\n使用 <子命令> --help 查看参数。\n`
  const parameters = SUB_ARGS[command].map(spec => `  ${spec.flags?.join(', ') ?? spec.name}${spec.kind === 'value' ? ` ${spec.name.replace(/[A-Z]/g, character => `_${character}`).toUpperCase()}` : ''}  ${ARG_HELP[spec.name]}${spec.required ? '（必填）' : ''}`)
  return `${SUB_USAGE[command]}\n\n${COMMAND_HELP[command]}。\n\n参数：\n${parameters.join('\n')}\n  -h, --help  显示帮助并退出\n`
}

/** 参数校验失败（等价于 `parser.error(...)`）。 */
class ArgvError extends Error {
  /**
   * @param {string} message - argparse 判据文本（写进 `error:` 之后）。
   */
  constructor(message) {
    super(message)
    this.name = 'ArgvError'
    this.argvMessage = message
  }
}

/**
 * 读取 JSON 对象文件；顶层不是对象时按源实现抛中文 `ValueError`。
 *
 * 值类型差异（已在别处说明、此处同样成立）：Python 的 `json.loads` 会把
 * `1.0` 读成 float，JS 的解析器保留原始字面量，改写同一份值时不会漂移。
 *
 * @param {string} path - 文件路径（`Path` 语义，调用方已解析）。
 * @returns {Record<string, unknown>} 解析结果。
 * @throws {Error} 读不到文件（`code: 'OSError'`）、非法 JSON（`code: 'JSONDecodeError'`）、
 *   或顶层不是对象（`message: 'JSON 顶层必须是对象：<path>'`）。
 */
export function readJsonObject(path) {
  let text
  try {
    text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    const failure = new Error(`[Errno 2] No such file or directory: '${path}'`)
    failure.code = 'OSError'
    failure.cause = error
    throw failure
  }
  let value
  try {
    value = parseJson(text).value
  } catch (error) {
    const failure = new Error(`JSONDecodeError: JSON 无法解析：${path}`)
    failure.code = 'JSONDecodeError'
    failure.cause = error
    throw failure
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`JSON 顶层必须是对象：${path}`)
  }
  return value
}

/**
 * `json.dumps(value, ensure_ascii=False, indent=2)` + `print` / 原子落盘。
 *
 * @param {unknown} value - 要输出的值。
 * @param {string|null} [output] - 目标文件；`null` 时把文本作为一行放进 stdout。
 * @returns {{stdout: string}} 要追加到 stdout 的文本（落盘时为空串）。
 * @throws {Error} `code: 'WRITE_FAILED'` 当落盘失败（父目录会被自动创建）。
 */
export function writeOrPrint(value, output = null) {
  const text = jsonDumps(value, { indent: '  ' })
  if (output === null || output === undefined) {
    return { stdout: `${text}\n` }
  }
  writeTextAtomic(String(output), `${text}\n`)
  return { stdout: '' }
}

/**
 * 装配模型适配器（源实现的 `_adapter_from_env`）。
 *
 * 单一取值来源是 `runtime/model-config`（文件 + 环境变量合并，环境变量优先）。
 * 两处都没有时把 `ModelConfigError` 翻译成 `GEN_MISSING_ENV: <原因>` 的 `ValueError`
 * 形状错误——前缀沿用源实现，避免打断既有调用方的判断。
 *
 * @param {string|null} [config] - `--config` 的取值（已解析的路径）。
 * @param {{env?: Record<string, string>|null, cwd?: string}} [io] - 注入点，透传给
 *   `resolveCredentials`（`env` 为 `null` 时读 `process.env`）。
 * @returns {OpenAICompatibleAdapter} 适配器；额外带 `credentials_source` /
 *   `credentials_path` 两个字段，便于事后回答"这次为什么打到了这个端点"（密钥不涉入）。
 * @throws {Error} `code: 'ValueError'`，`message` 为 `GEN_MISSING_ENV: <原因>`。
 */
export function adapterFromEnv(config = null, io = {}) {
  let credentials
  try {
    credentials = resolveCredentials(config === null || config === undefined ? null : String(config), {
      env: io.env === undefined ? undefined : io.env,
    })
  } catch (error) {
    if (error instanceof ModelConfigError) {
      const failure = new Error(`GEN_MISSING_ENV: ${error.message}`)
      failure.code = 'ValueError'
      failure.cause = error
      throw failure
    }
    throw error
  }
  const biasSupport = String(credentials.get('api.logit_bias_supported', 'false')).trim().toLowerCase()
  if (biasSupport !== 'true' && biasSupport !== 'false') {
    throw new ModelConfigError('NOVEL_OPENAI_LOGIT_BIAS_SUPPORTED 只能是 true 或 false')
  }
  const adapter = new OpenAICompatibleAdapter({
    protocol: String(credentials.get('api.protocol', 'chat-completion')),
    textTemplate: JSON.parse(String(credentials.get('api.text_template', '{}'))),
    baseUrl: String(credentials.value('api.base_url')),
    apiKey: String(credentials.value('api.api_key')),
    model: String(credentials.value('api.model')),
    timeout: Number(credentials.get('api.timeout_seconds', 600.0)),
    maxRetries: Math.trunc(Number(credentials.get('api.max_retries', 2))),
    ...(biasSupport === 'true' ? { capabilities: { supported: [...SAMPLING_PAYLOAD_KEYS] } } : {}),
  })
  // 记下凭据来源，便于事后回答"这次为什么打到了这个端点"（密钥不涉入）。
  adapter.credentials_source = credentials.source
  adapter.credentials_path = credentials.path ? String(credentials.path) : null
  return adapter
}

/**
 * 按 Python `int()` 的失败语义转换整数。
 * @param {string} flag - 选项写法，用于错误文案。
 * @param {string} raw - 原始文本。
 * @returns {number} 解析结果。
 * @throws {ArgvError} 文案为 `argument --budget: invalid int value: '<原样>'`。
 */
function coerceInt(flag, raw) {
  const text = String(raw).trim()
  if (!/^[+-]?\d+$/.test(text)) {
    throw new ArgvError(`argument ${flag}: invalid int value: '${raw}'`)
  }
  return Number.parseInt(text, 10)
}

/**
 * 解析一个子命令的 argv（复刻 `argparse` 的子解析器）。
 *
 * 位置参数按声明顺序填充；`--flag value` 与 `--flag=value` 都接受；未知选项报
 * `unrecognized arguments: <token>`（argparse 先按已知选项切分，剩下的才落到位置参数，
 * Python 3.14 实测）。缺项时按声明顺序列出必填项：
 * `the following arguments are required: root, --request`。
 *
 * @param {string} command - 子命令名（必须是 {@link SUBCOMMANDS} 之一）。
 * @param {string[]} argv - 子命令之后的参数列表。
 * @returns {Record<string, unknown>} 规范名到值的映射；未给出的可选参数按声明落默认值
 *   （`append` 默认 `[]`，`flag` 默认 `false`，其余默认 `null`，`default` 优先）。
 * @throws {ArgvError} 参数不合法。
 */
export function parseSubcommandArgs(command, argv) {
  const specs = SUB_ARGS[command]
  const positionals = specs.filter((spec) => spec.kind === 'positional')
  const options = new Map()
  for (const spec of specs) {
    for (const flag of spec.flags ?? []) options.set(flag, spec)
  }
  const values = {}
  for (const spec of specs) {
    if (spec.append) values[spec.name] = []
    else if (spec.kind === 'flag') values[spec.name] = false
    else if (spec.default !== undefined) values[spec.name] = spec.default
    else values[spec.name] = null
  }
  const seenPositionals = []
  const seenOptions = new Set()
  let index = 0
  while (index < argv.length) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      values.help = true
      index += 1
      continue
    }
    if (token.startsWith('-') && token !== '-') {
      const eq = token.indexOf('=')
      const flagName = eq >= 0 ? token.slice(0, eq) : token
      const spec = options.get(flagName)
      if (spec === undefined) throw new ArgvError(`unrecognized arguments: ${flagName}`)
      seenOptions.add(spec.name)
      if (spec.kind === 'flag') {
        if (eq >= 0) {
          throw new ArgvError(`argument ${flagName}: ignored explicit argument '${token.slice(eq + 1)}'`)
        }
        values[spec.name] = true
        index += 1
        continue
      }
      let raw
      if (eq >= 0) {
        raw = token.slice(eq + 1)
      } else if (index + 1 >= argv.length) {
        throw new ArgvError(`argument ${flagName}: expected one argument`)
      } else {
        raw = argv[index + 1]
        index += 1
      }
      const converted = spec.type === 'int' ? coerceInt(flagName, raw) : String(raw)
      if (spec.append) values[spec.name] = [...values[spec.name], converted]
      else values[spec.name] = converted
      index += 1
      continue
    }
    seenPositionals.push(token)
    index += 1
  }
  if (seenPositionals.length > positionals.length) {
    throw new ArgvError(`unrecognized arguments: ${seenPositionals.slice(positionals.length).join(' ')}`)
  }
  for (let position = 0; position < positionals.length; position += 1) {
    if (position < seenPositionals.length) {
      values[positionals[position].name] = String(seenPositionals[position])
    }
  }
  // argparse 的报错顺序：先按声明顺序补齐缺失的**位置参数**，再列缺失的必填选项，
  // 两者合并成一条 `the following arguments are required: …`（Python 3.14 实测）。
  const missing = []
  for (let position = seenPositionals.length; position < positionals.length; position += 1) {
    missing.push(positionals[position].name)
  }
  for (const spec of specs) {
    if (spec.required === true && spec.kind !== 'positional' && !seenOptions.has(spec.name)) {
      missing.push((spec.flags ?? [])[0] ?? `--${spec.name}`)
    }
  }
  if (missing.length > 0) {
    throw new ArgvError(`the following arguments are required: ${missing.join(', ')}`)
  }
  return values
}

/** 组装结果对象。 */
function commandResult(exitCode, stdout = '', stderr = '', data = null) {
  return { ok: exitCode === 0, exitCode, stdout, stderr, data }
}

/**
 * 顶层解析：`generate_chapter.py` 后面必须跟一个子命令。
 *
 * @param {string[]} argv - 不含程序名的参数列表。
 * @returns {{command: string, rest: string[]}} 子命令与其后的参数。
 * @throws {ArgvError} 缺少子命令（`the following arguments are required: command`）或
 *   子命令不在 {@link SUBCOMMANDS} 内（`argument command: invalid choice: '<x>' (choose from …)`）。
 */
export function parseRoot(argv) {
  const head = argv.filter((token) => token !== '-h' && token !== '--help')
  if (head.length === 0) {
    throw new ArgvError('the following arguments are required: command')
  }
  const command = head[0]
  if (!SUBCOMMANDS.includes(command)) {
    const choices = SUBCOMMANDS.map((item) => `'${item}'`).join(', ')
    throw new ArgvError(`argument command: invalid choice: '${command}' (choose from ${choices})`)
  }
  return { command, rest: head.slice(1) }
}

/**
 * 该异常是否落在源实现 `except (ProductionBlocked, ValueError, OSError,
 * json.JSONDecodeError)` 的覆盖范围内。
 *
 * JS 侧没有 Python 的异常层级，因此按**稳定码**判定：本模块与 `lib` 抛出的路径错误
 * （`code` 为 `OSError` / `ValueError` / `JSONDecodeError` / `WRITE_FAILED`）以及
 * 领域模块的 `NovelError`（带 `code`）都算"输入不可用"；`SyntaxError` / `RangeError`
 * 视为编程错误继续上抛（源实现会打印 traceback）。`TypeError` 故意**不**排除：
 * 适配器与模型模块用它表达"载荷形状不对"，源实现对应的是 `ValueError`。
 */
function reportableError(error) {
  if (error === null || error === undefined) return false
  if (error instanceof ProductionBlocked) return true
  if (error instanceof NovelError) return true
  if (error instanceof AdapterError) return true
  if (error instanceof RangeError || error instanceof SyntaxError) return false
  if (error instanceof Error) return true
  return typeof error === 'object'
}

/**
 * 命令入口（源实现的 `run()` + `__main__` 的异常兜底）。
 *
 * 源实现的 `__main__` 用
 * `except (ProductionBlocked, ValueError, OSError, json.JSONDecodeError)` 接住运行期失败，
 * 打印 `GENERATE_CHAPTER_ERROR: <原因>` 到 **stderr** 并退出 2；这里把同一分支收敛成
 * 返回 `exitCode: 2`（不再向上抛），范围判定用 `runtime/compiler.js` 的
 * {@link reportableError}（它排除了 `TypeError`/`RangeError`/`SyntaxError` 这类编程错误）。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string, env?: Record<string, string>|null,
 *   writeStdout?: (text: string) => void, writeStderr?: (text: string) => void,
 *   resolveAdapter?: Function, acquireActivity?: Function, signal?: AbortSignal}} [io] - 宿主注入点。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>}
 *   结果；`data` 是各子命令的结构化载荷（表格见各分支）。
 */
export async function runGenerateChapter(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  const subcommand = SUBCOMMANDS.includes(args[0]) ? args[0] : null
  if (['-h', '--help'].includes(args[0]) || (subcommand && args.slice(1).some(token => token === '-h' || token === '--help'))) {
    const result = commandResult(0, helpText(subcommand), '', null)
    if (typeof io.writeStdout === 'function') io.writeStdout(result.stdout)
    return result
  }
  let parsed
  try {
    parsed = parseRoot(args)
  } catch (error) {
    if (error instanceof ArgvError) return argvError(ROOT_USAGE, null, error.argvMessage)
    throw error
  }
  let values
  try {
    values = parseSubcommandArgs(parsed.command, parsed.rest)
  } catch (error) {
    if (error instanceof ArgvError) return argvError(SUB_USAGE[parsed.command], parsed.command, error.argvMessage)
    throw error
  }
  const context = {
    cwd: io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd),
    io,
    values,
  }
  let result
  try {
    result = await dispatchWithActivity(parsed.command, context)
  } catch (error) {
    if (!reportableError(error)) throw error
    const reason = error instanceof Error ? error.message : String(error)
    result = {...commandResult(2, '', `GENERATE_CHAPTER_ERROR: ${reason}\n`, { ok: false, error: reason,
      ...(typeof error?.code === 'string' ? {code:error.code,blockingItems:error.blockingItems??error.details?.blockingItems??[]} : {}) }),
      ...(typeof error?.code === 'string' ? {code:error.code} : {})}
  }
  if (typeof io.writeStdout === 'function' && result.stdout) io.writeStdout(result.stdout)
  if (typeof io.writeStderr === 'function' && result.stderr) io.writeStderr(result.stderr)
  return result
}

/** Keep registered tool calls visible to project cleanup for their whole lifetime. */
async function dispatchWithActivity(command, context) {
  if (!['generate','continue','revise'].includes(command)) return dispatch(command,context)
  const {io,cwd,values}=context, root=resolve(cwd,values.root)
  const cancellation=io.cancellation??new CancellationToken(),abort=()=>cancellation.cancel()
  let release
  try {
    if(io.signal?.aborted||cancellation.cancelled)throw new ProductionBlocked('GENERATION_CANCELLED',{reason:'章节工具已取消，请重新启动任务'})
    if(io.acquireActivity)try{release=io.acquireActivity(root)}catch(error){throw new ProductionBlocked('PROJECT_BUSY',{reason:String(error.message??error)})}
    io.signal?.addEventListener('abort',abort,{once:true})
    return await dispatch(command,{...context,io:{...io,cancellation}})
  } finally {io.signal?.removeEventListener('abort',abort);release?.()}
}

async function commandAdapter(root,values,io) {
  const config=values.config?resolve(io.cwd??process.cwd(),values.config):null
  const adapter=typeof io.resolveAdapter==='function'
    ? await io.resolveAdapter({root,config,taskType:'prose'})
    : adapterFromEnv(config,io)
  if(io.cancellation?.cancelled)throw new ProductionBlocked('GENERATION_CANCELLED',{reason:'章节工具已取消，请重新启动任务'})
  return adapter
}

function chapterPreflight(root,request,options={}) {
  const path=resolve(root,'.novel-workshop/workflow-v2/project.json')
  if(existsSync(path)&&readJsonObject(path).workflowSchemaVersion===3){
    try {
      const scope=observeUnifiedDraft(root,{request,chapterDesign:{chapter:request.chapter}})
      return {ok:true,checks:[{name:'volume-workflow',status:'passed',message:'本卷正式创作准备已保存并确认'}],blocking:[],
        volume:scope.input.volume,workflowSnapshot:scope.descriptor}
    }catch(error){return {ok:false,checks:[{name:'volume-workflow',status:'blocked',message:String(error.message??error)}],
      blocking:[{code:error.code??'PROSE_LOCKED',message:String(error.message??error),items:error.blockingItems??[]}]}}
  }
  return preflight(root,request,options)
}

/**
 * 子命令分发（源实现 `run()` 里的 `if args.command == …` 链）。
 *
 * @param {string} command - 子命令名。
 * @param {{cwd: string, io: object, values: Record<string, unknown>}} context - 解析结果。
 * @returns {Promise<object>} 命令结果。
 */
async function dispatch(command, context) {
  switch (command) {
    case 'design':
      return designCommand(context)
    case 'compile':
      return compileCommand(context)
    case 'preflight':
      return preflightCommand(context)
    case 'render':
      return renderCommand(context)
    case 'generate':
      return generateCommand(context)
    case 'continue':
      return continueCommand(context)
    case 'revise':
      return reviseCommand(context)
    case 'inspect':
      return inspectCommand(context)
    default:
      // 源实现的结尾 `return 2`：命令名不在链上（本移植在 parseRoot 已拦住）。
      return commandResult(2, '', '', null)
  }
}

/** `design`：校验已有 ChapterDesign，或按 `--chapter --pov --out` 生成可编辑骨架。 */
function designCommand({ cwd, values }) {
  if (values.design !== null) {
    const report = reviewChapterDesign(readJsonObject(resolve(cwd, values.design)))
    const written = writeOrPrint(report)
    return commandResult(report.ok ? 0 : 1, written.stdout, '', report)
  }
  if (!values.chapter || values.chapter < 1 || !values.pov || values.out === null) {
    // 源实现是 `raise ValueError("DESIGN_CREATE_REQUIRES: --chapter --pov --out")`；
    // 这里保留同样可读的 message，并给 `code` 一个可寻址的稳定值。
    const failure = new Error('DESIGN_CREATE_REQUIRES: --chapter --pov --out')
    failure.code = 'ValueError'
    throw failure
  }
  const skeleton = {
    version: 1,
    chapter: values.chapter,
    pov: values.pov,
    reader_expectation: '',
    immediate_goal: '',
    opposition: '',
    choice: '',
    cost: '',
    required_state_change: {
      entity: '', field: '', before: '', after: '', verification: '',
    },
    forbidden_revelations: [],
    scene_beats: [],
    ending_effect: '',
    status: 'draft',
  }
  const written = writeOrPrint(skeleton, resolve(cwd, values.out))
  return commandResult(0, written.stdout, '', skeleton)
}

/** `compile`：构建 ContextPacket。 */
function compileCommand({ cwd, values }) {
  const packet = compileContext(resolve(cwd, values.root), readJsonObject(resolve(cwd, values.request)))
  const written = writeOrPrint(packet, values.out === null ? null : resolve(cwd, values.out))
  return commandResult(0, written.stdout, '', packet)
}

/** `preflight`：只读的跨技能预检（契约版本 / 作者配置 / 作用域 / 交接时效）。 */
function preflightCommand({ cwd, values }) {
  // 只读：正式生成前先看"能不能按这一版设定写"，不要等写完才发现读错了卷。
  const report = chapterPreflight(
    resolve(cwd, values.root),
    readJsonObject(resolve(cwd, values.request)),
    { requireHandoff: values.skipHandoff !== true },
  )
  let stdout = ''
  if (values.asJson === true) {
    stdout = writeOrPrint(report).stdout
  } else {
    const lines = [`正式生成前预检：${report.ok ? '通过' : '未通过'}`]
    for (const check of report.checks) {
      lines.push(`- ${check.name}：${check.status}${check.message ? `（${check.message}）` : ''}`)
    }
    for (const item of report.blocking) {
      lines.push(`! ${item.code}：${item.message}`)
    }
    stdout = `${lines.join('\n')}\n`
  }
  return commandResult(report.ok ? 0 : 1, stdout, '', report)
}

/** `render`：构建严格 PromptEnvelope（可另存审计报告）。 */
function renderCommand({ cwd, values }) {
  const bundle = renderPromptBundle(
    readJsonObject(resolve(cwd, values.packet)),
    readJsonObject(resolve(cwd, values.design)),
    {
      model: values.model,
      // 源实现传的是 keyword-only 的 `request_id` / `budget_tokens`；JS 侧按本仓库
      // 约定用 camelCase（见 `runtime/prompt-renderer.js` 的选项契约）。
      requestId: values.requestId,
      budgetTokens: values.budget,
    },
  )
  let stdout = writeOrPrint(bundle.envelope, values.out === null ? null : resolve(cwd, values.out)).stdout
  if (values.reportOut !== null) {
    stdout += writeOrPrint(bundle.report, resolve(cwd, values.reportOut)).stdout
  }
  return commandResult(0, stdout, '', bundle)
}

/** `generate`：生成并审查草稿，不写正式正文或 memory。 */
async function generateCommand({ cwd, values, io }) {
  const root = resolve(cwd, values.root)
  const request = readJsonObject(resolve(cwd, values.request))
  if(values.preview&&values.artifactId)throw new ProductionBlocked('PREVIEW_SEND_CONFLICT',{reason:'预览与发送冻结产物不能同时指定'})
  if (values.skipPreflight === true && values.preview !== true) {
    // "跳过预检"与"正式生成"不能同时成立：没有预检的输出只是**诊断/预览**，
    // 不能获得生产资格（方案 8.4、T55）。要正式生成就必须过预检。
    return commandResult(2, '', 'PREFLIGHT_SKIP_REQUIRES_PREVIEW: --skip-preflight 只能与 --preview 一起使用；'
      + '正式生成必须通过跨技能预检（或先 `preflight` 子命令解决阻塞项）\n', { ok: false })
  }
  if (values.skipPreflight !== true) {
    // 正式生成前先核对：配置能否解析、引用是否属于本卷、交接是否仍有效。
    // 读错了卷的正文看起来与正常输出毫无区别——这类错必须在生成前拦住。
    const report = chapterPreflight(root, request)
    if (!report.ok) {
      const detail = report.blocking.map((item) => `${item.code}：${item.message}`).join('；')
      return commandResult(2, '', `PREFLIGHT_BLOCKED: ${detail}\n`, { ok: false, report })
    }
  }
  const host=await import('../host/generation-service.js')
  const input={root,request,chapterDesign:readJsonObject(resolve(cwd,values.design)),recordId:values.recordId,draftId:values.draftId,budgetTokens:values.budget}
  const prepared=host.prepareGenerationInput(input)
  if(!prepared.ok)throw new ProductionBlocked(prepared.code,{reason:prepared.reason,errors:prepared.errors})
  const adapter = await commandAdapter(root,values,io)
  if(values.preview){
    const preview=host.previewChapterGeneration(input,{resolveAdapter:()=>adapter})
    if(!preview.ok)throw new ProductionBlocked(preview.code,{reason:preview.reason,errors:preview.errors})
    const result={...preview,preview_only:true,production_eligible:false}
    return commandResult(0,values.asJson?writeOrPrint(result).stdout:
      `预览产物：${preview.artifactId}\n估算输入 token：${preview.summary?.diagnostics?.estimatedTokens??'不可用'}\n未发送；发送时使用 --artifact-id ${preview.artifactId}\n`,'',result)
  }
  let compiled
  if(values.artifactId){
    const frozen=host.resolveChapterArtifact({...input,artifactId:values.artifactId},{resolveAdapter:()=>adapter})
    if(!frozen.ok)throw new ProductionBlocked(frozen.code,{reason:frozen.reason})
    compiled=frozen.compiled
  }
  const result = await generateDraft(root, {
    request,
    chapterDesign: prepared.chapterDesign,
    presetBinding:prepared.binding,
    ...(compiled?{compiled}:{}),
    adapter,
    model: adapter.model,
    recordId: values.recordId,
    draftId: values.draftId,
    budgetTokens: values.budget,
    cancellation:io.cancellation,
    ...((io.resolveAdapter||io.signal)&&typeof adapter.stream==='function'?{stream:true}:{}),
  })
  let stdout = ''
  let data = result
  if (values.asJson === true) {
    const payload = { ...result }
    stdout = writeOrPrint(payload).stdout
    data = payload
  } else {
    const lines = [
      `草稿：${result.draft_path}`,
      `生成记录：${result.generation_record_path}`,
      `审查状态：${result.state}`,
    ]
    stdout = `${lines.join('\n')}\n`
  }
  return commandResult(result.state === 'reviewed' ? 0 : 1, stdout, '', data)
}

/** `continue`：以原任务范围和当前正式资料继续生成草稿。 */
async function continueCommand({ cwd, values, io }) {
  const root=resolve(cwd,values.root),adapter = await commandAdapter(root,values,io)
  const result = await continueDraft(root, {
    sourceDraftId: values.sourceDraftId,
    instruction: values.instruction,
    adapter,
    model: adapter.model,
    recordId: values.recordId,
    draftId: values.draftId,
    cancellation:io.cancellation,
  })
  const stdout = values.asJson === true
    ? writeOrPrint(result).stdout
    : `续写草稿：${result.draft_path}\n`
  return commandResult(0, stdout, '', result)
}

/** `revise`：按审阅报告定向修订草稿。 */
async function reviseCommand({ cwd, values, io }) {
  const root=resolve(cwd,values.root),adapter = await commandAdapter(root,values,io)
  const result = await reviseDraft(root, {
    sourceDraftId: values.sourceDraftId,
    reviewReport: readJsonObject(resolve(cwd, values.review)),
    lockedFacts: values.lockedFact,
    reason: values.reason,
    adapter,
    model: adapter.model,
    recordId: values.recordId,
    draftId: values.draftId,
    cancellation:io.cancellation,
  })
  const stdout = values.asJson === true
    ? writeOrPrint(result).stdout
    : `修订草稿：${result.draft_path}\n`
  return commandResult(0, stdout, '', result)
}

/** `inspect`：查看一次生成记录。 */
function inspectCommand({ cwd, values }) {
  let record
  try {
    record = new GenerationStore(resolve(cwd, values.root)).load(values.recordId)
  } catch (error) {
    // 记录文件损坏（JSON 截断／手改）时 `GenerationStore.load` 抛的是**裸 `SyntaxError`**
    // （`runtime/generation-store.js` 直接 `JSON.parse`），而 `reportableError` 明确把
    // `SyntaxError` 判为编程错误继续上抛——于是 `inspect` 成为唯一一条让原始栈逃出
    // `runGenerateChapter` 的路径，调用方拿不到结果信封。
    //
    // 源实现这里捕的是 `json.JSONDecodeError`（`ValueError` 子类），落成
    // `GENERATE_CHAPTER_ERROR: <原因>` + 退出码 2。按同一事实处理。
    const reason = error instanceof Error ? error.message : String(error)
    return commandResult(2, '', `GENERATE_CHAPTER_ERROR: ${reason}\n`, { ok: false, error: reason })
  }
  const written = writeOrPrint(record)
  return commandResult(0, written.stdout, '', record)
}

/** `parser.error(msg)` 的等价渲染：usage 段 + `<prog>[ <command>]: error: <msg>`。 */
function argvError(usage, command, message) {
  const label = command === null ? PROG : `${PROG} ${command}`
  return commandResult(2, '', `${usage}\n${label}: error: ${message}\n`, { ok: false, error: message })
}

/**
 * 源实现 `ProductionBlocked` 在 Node 侧的同名重新导出，便于调用方按住同一个类名分支。
 * @type {typeof ProductionBlocked}
 */
export { ProductionBlocked }
