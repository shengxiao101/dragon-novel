/**
 * 按酒馆（SillyTavern）语义渲染预设 Prompt 的命令行工具。
 *
 * 与 `python -m tavern_preset` 等价；供设定侧 P0–P6 共创流程直接调用::
 *
 *     # 在项目根目录下运行（story-bible 位于 <项目根>/story-bible/）
 *     node src/commands/render-tavern-preset.js . --format prefix
 *     node src/commands/render-tavern-preset.js . --preset "<预设名>" --format summary
 *
 * 源实现：`novel-setting-skill/scripts/tavern_preset/__main__.py`。
 *
 * **为什么不委托 `__main__.js`**
 * ----------------------------
 * 本模块原先委托 `../story-bible/tavern-preset/__main__.js`，但该文件从未被移植
 * 进本包（`src/story-bible/tavern-preset/` 只有 index / preset / plan / macros /
 * env / divergences 六个模块），因此 `render-preset` 操作**整体不可用**，任何调用都
 * 返回 `TAVERN_PRESET_UNAVAILABLE: COMMAND_DEPENDENCY_MISSING`。
 *
 * 现在改为**直接调用库**：`tavern-preset/index.js` 已经导出了这条链路需要的全部
 * 函数（`resolvePreset` / `buildPlan` / `planMessages` / `summarizePlan` /
 * `MacroScope` / `deriveEnv` / `defaultPresetsDir`），CLI 层只剩参数解析与格式化。
 * 这样既消除了那个缺失的模块，也让「库是活的、命令却死了」这种状态不可能再出现。
 *
 * 参数表照抄 `tavern_preset/__main__.py` 的 `build_parser()`：
 * `root` 是**可省略**位置参数（缺省 `.`），`--format` 有 6 个可选值，
 * `--slot` / `--task` / `--material` / `--history` / `--instruction` / `--var` /
 * `--env` 可重复，且值支持 `@路径` 从文件读取（UTF-8 with BOM 容忍）。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/render-tavern-preset
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  appendOption,
  commandResult,
  flag,
  option,
  parseArgvOrError,
  positional,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'

/** 命令名与 usage：`tavern_preset` 是源实现里 argparse 的 prog（见 `__main__.py` 的 `build_parser`）。 */
const PROG = 'render_tavern_preset.py'

/**
 * `tavern_preset` 的 usage 段；由源实现 `python -m tavern_preset --help` 逐字捕获
 * （见 `tests/fixtures/golden/commands/usage-lines.json` 的 `render_tavern_preset`）。
 */
const USAGE = [
  'usage: tavern_preset [-h] [--project-root PROJECT_ROOT]',
  '                     [--presets-dir PRESETS_DIR] [--preset PRESET]',
  '                     [--order ORDER] [--context CONTEXT] [--slot MARKER=VALUE]',
  '                     [--task TASK] [--material MATERIAL] [--history HISTORY]',
  '                     [--instruction INSTRUCTION] [--var NAME=VALUE]',
  '                     [--env NAME=VALUE] [--chat-id CHAT_ID] [--seed SEED]',
  '                     [--now NOW]',
  '                     [--format {summary,json,messages,text,prefix,prompt}]',
  '                     [--out OUT] [--require-enabled]',
  '                     [root]',
].join('\n')

/**
 * `--help` 的完整输出，由源实现（Python 3.14，默认 80 列）逐字捕获后内联。
 *
 * 与同目录其它命令（`check-preset-deployment.js` 的 `HELP_TEXT`、
 * `export-volume-end-state.js` 的同名常量）保持同一约定：usage 与选项说明是**逐字
 * 契约**，不重新排版，避免 Python 与 JS 两侧的换行位置漂移。
 *
 * @type {string}
 */
export const HELP_TEXT = [
  'usage: tavern_preset [-h] [--project-root PROJECT_ROOT]',
  '                     [--presets-dir PRESETS_DIR] [--preset PRESET]',
  '                     [--order ORDER] [--context CONTEXT] [--slot MARKER=VALUE]',
  '                     [--task TASK] [--material MATERIAL] [--history HISTORY]',
  '                     [--instruction INSTRUCTION] [--var NAME=VALUE]',
  '                     [--env NAME=VALUE] [--chat-id CHAT_ID] [--seed SEED]',
  '                     [--now NOW]',
  '                     [--format {summary,json,messages,text,prefix,prompt}]',
  '                     [--out OUT] [--require-enabled]',
  '                     [root]',
  '',
  '按酒馆（SillyTavern）语义解析预设并渲染与酒馆同序的 Prompt 编排。',
  '',
  'positional arguments:',
  '  root                  项目根目录（story-bible 位于 <项目根>/story-bible/）；也可直接给 story-',
  '                        bible 目录',
  '',
  'options:',
  '  -h, --help            show this help message and exit',
  '  --project-root PROJECT_ROOT',
  '                        同 root；两种写法都接受',
  '  --presets-dir PRESETS_DIR',
  '                        直接指定预设目录',
  '  --preset PRESET       预设文件名或主干名；省略则尝试 default.json',
  '  --order ORDER         prompt_order 顺序块 character_id（默认酒馆对话补全 dummyId=100001）',
  '  --context CONTEXT     上下文 JSON（slots/fallback/task/env/variables）',
  '  --slot MARKER=VALUE   把内容投放到指定酒馆标记，可重复',
  '  --task TASK           任务侧内容，可重复',
  '  --material MATERIAL   资料区兜底内容，可重复',
  '  --history HISTORY     历史区兜底内容，可重复',
  '  --instruction INSTRUCTION',
  '                        指令区兜底内容，可重复',
  '  --var NAME=VALUE      预置酒馆局部变量（先于预设内 setvar 生效）',
  '  --env NAME=VALUE      运行时宏映射（user / char / lastusermessage …）',
  '  --chat-id CHAT_ID     {{pick}} 的一致种子所用的 chat 标识（对应酒馆的 chat id）',
  '  --seed SEED           {{random}} 的随机种子；给定可跨运行复现，缺省为真随机（与酒馆一致）',
  '  --now NOW             时间族宏的取值时刻（ISO 格式）；缺省为真实当前时间（与酒馆一致）',
  '  --format {summary,json,messages,text,prefix,prompt}',
  '                        输出格式',
  '  --out OUT             写入文件而不是打印到 stdout',
  '  --require-enabled     预设未启用时以非零退出码结束（便于脚本判定）',
  '',
].join('\n')

/** 参数声明，顺序照抄 `tavern_preset/__main__.py::build_parser()`。 */
const SPECS = [
  positional('root', { default: '.', help: '项目根目录（story-bible 位于 <项目根>/story-bible/）；也可直接给 story-bible 目录' }),
  option('--project-root', { default: null, help: '同 root；两种写法都接受' }),
  option('--presets-dir', { default: null, help: '直接指定预设目录' }),
  option('--preset', { default: null, help: '预设文件名或主干名；省略则尝试 default.json' }),
  option('--order', { default: null, type: 'int', help: 'prompt_order 顺序块 character_id（默认酒馆对话补全 dummyId=100001）' }),
  option('--context', { default: null, help: '上下文 JSON（slots/fallback/task/env/variables）' }),
  appendOption('--slot', { help: '把内容投放到指定酒馆标记，可重复' }),
  appendOption('--task', { help: '任务侧内容，可重复' }),
  appendOption('--material', { help: '资料区兜底内容，可重复' }),
  appendOption('--history', { help: '历史区兜底内容，可重复' }),
  appendOption('--instruction', { help: '指令区兜底内容，可重复' }),
  appendOption('--var', { help: '预置酒馆局部变量（先于预设内 setvar 生效）' }),
  appendOption('--env', { help: '运行时宏映射（user / char / lastusermessage …）' }),
  option('--chat-id', { default: null, help: '{{pick}} 的一致种子所用的 chat 标识（对应酒馆的 chat id）' }),
  option('--seed', { default: null, type: 'int', help: '{{random}} 的随机种子；给定可跨运行复现，缺省为真随机（与酒馆一致）' }),
  option('--now', { default: null, help: '时间族宏的取值时刻（ISO 格式）；缺省为真实当前时间（与酒馆一致）' }),
  option('--format', {
    default: 'summary',
    choices: ['summary', 'json', 'messages', 'text', 'prefix', 'prompt'],
    help: '输出格式',
  }),
  option('--out', { default: null, help: '写入文件而不是打印到 stdout' }),
  flag('--require-enabled', { help: '预设未启用时以非零退出码结束（便于脚本判定）' }),
]

/**
 * 读取一个参数值；`@路径` 表示从文件读取。
 *
 * 与源实现 `_read_value` 同语义，`utf-8-sig` 对应「容忍 BOM」。
 *
 * @param {unknown} value - 原始参数值。
 * @param {string} cwd - 相对路径的基准目录。
 * @returns {string} 字面文本或文件内容。
 * @throws {Error} 文件不可读时。
 */
function readValue(value, cwd) {
  const text = String(value)
  if (!text.startsWith('@')) return text
  const path = resolve(cwd, text.slice(1))
  const buffer = readFileSync(path)
  // `utf-8-sig`：去掉 BOM（若存在）。
  return buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF
    ? buffer.subarray(3).toString('utf8')
    : buffer.toString('utf8')
}

/**
 * 解析可重复的 `NAME=VALUE` 参数。
 *
 * @param {unknown[]} items - 原始参数项。
 * @param {string} flagName - 参数名，用于报错文案。
 * @param {string} cwd - 相对路径的基准目录。
 * @returns {Record<string, string>} 解析结果。
 * @throws {Error} 缺少 `=` 时。
 */
function readPairs(items, flagName, cwd) {
  const result = {}
  for (const item of items ?? []) {
    const text = String(item)
    const at = text.indexOf('=')
    if (at < 0) throw new Error(`${flagName} 需要 NAME=VALUE 形式：${JSON.stringify(text)}`)
    result[text.slice(0, at).trim()] = readValue(text.slice(at + 1), cwd)
  }
  return result
}

/**
 * 读取 `--context` 指向的 JSON。
 *
 * @param {unknown} path - 上下文文件路径，缺省为空。
 * @param {string} cwd - 相对路径的基准目录。
 * @returns {Record<string, unknown>} 上下文对象。
 * @throws {Error} 读取或解析失败，或不是 JSON 对象时。
 */
function loadContext(path, cwd) {
  if (path === null || path === undefined || path === '') return {}
  const target = resolve(cwd, String(path))
  let text
  try {
    const buffer = readFileSync(target)
    text = buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF
      ? buffer.subarray(3).toString('utf8')
      : buffer.toString('utf8')
  } catch (error) {
    throw new Error(`context 读取失败：${String(path)}：${errorMessage(error)}`)
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw new Error(`context 读取失败：${String(path)}：${errorMessage(error)}`)
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('context 必须是 JSON 对象')
  }
  return data
}

/**
 * 把 `slots` / `fallback` 里的一项规范成字符串数组（源实现的 `_as_list` 同语义）。
 *
 * @param {unknown} value - 原值。
 * @returns {string[]} 字符串数组。
 */
function asStringList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item))
  return value === undefined || value === null ? [] : [String(value)]
}

/**
 * 把 `MacroScope` 的字符串映射按 key 排序（源实现 `dict(sorted(...))` 同语义）。
 *
 * @param {unknown} record - 形如 `{key: value}` 的对象。
 * @returns {Record<string, string>} 排序后的字符串映射。
 */
function sortedStrings(record) {
  const entries = Object.entries(record ?? {}).map(([key, value]) => [key, String(value)])
  entries.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
  return Object.fromEntries(entries)
}

/**
 * 同上，但保留值本身（`deterministic` / `resolved_time` 的值不是字符串）。
 *
 * @param {unknown} record - 形如 `{key: value}` 的对象。
 * @returns {Record<string, unknown>} 排序后的映射。
 */
function sortedValues(record) {
  const entries = Object.entries(record ?? {})
  entries.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
  return Object.fromEntries(entries)
}

/**
 * 渲染酒馆预设 Prompt。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（`cwd` 决定相对路径基准）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 */
export async function runRenderTavernPreset(argv = null, io = {}) {
  // `--help` short-circuits before parsing: argparse prints the help and exits 0,
  // and the ported arg parser would otherwise treat it as an unknown option and
  // return exit 2 with a usage error line.
  const tokens = argv ?? []
  if (tokens.includes('--help') || tokens.includes('-h')) {
    return commandResult({ exitCode: 0, stdout: HELP_TEXT, data: { help: true } })
  }
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const args = parsed.values
  const cwd = typeof io.cwd === 'string' && io.cwd ? io.cwd : process.cwd()

  let tavern
  try {
    tavern = await import('../story-bible/tavern-preset/index.js')
  } catch (error) {
    const message = `TAVERN_PRESET_UNAVAILABLE: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }
  const required = ['resolvePreset', 'buildPlan', 'planMessages', 'summarizePlan', 'MacroScope', 'deriveEnv']
  const missing = required.filter((name) => typeof tavern[name] !== 'function')
  if (missing.length > 0) {
    const message = `TAVERN_PRESET_UNAVAILABLE: 依赖的领域模块缺少 ${missing.join(' / ')}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  let output
  try {
    output = render(tavern, args, cwd)
  } catch (error) {
    // 源实现把参数/上下文错误也走 `SystemExit`，这里同样收敛成结构化失败而不是抛出。
    const message = errorMessage(error)
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  if (output.exitCode !== 0) {
    return commandResult({
      exitCode: output.exitCode,
      stdout: output.text,
      data: output.data,
    })
  }
  if (args.out !== null && args.out !== undefined && args.out !== '') {
    // 写盘失败（父目录不存在、目标只读、路径被占用）必须落成结构化失败：移植前这里
    // 没有任何 try，`writeFileSync` 的原始异常直接穿透 `runRenderTavernPreset`，
    // 调用方拿不到 `{ok, exitCode, stdout, stderr, data}` 信封。
    try {
      writeFileSync(resolve(cwd, String(args.out)), output.text)
    } catch (error) {
      const message = `TAVERN_PRESET_WRITE_FAILED: ${errorMessage(error)}`
      return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
    }
    return commandResult({ exitCode: 0, stdout: '', data: output.data })
  }
  return commandResult({ exitCode: 0, stdout: output.text, data: output.data })
}

/**
 * 组装输入、解析预设、渲染成选定格式。
 *
 * 步骤与源实现 `main()` 逐段对应：上下文 → slots → fallback → task → env →
 * variables → scope → resolvePreset → buildPlan → planMessages → 格式化。
 *
 * @param {object} tavern - `tavern-preset` 模块命名空间。
 * @param {Record<string, unknown>} args - 已解析的参数。
 * @param {string} cwd - 相对路径的基准目录。
 * @returns {{exitCode: number, text: string, data: unknown}} 退出码、输出文本与结构化结果。
 */
function render(tavern, args, cwd) {
  const context = loadContext(args.context, cwd)

  const slots = {}
  for (const [key, value] of Object.entries(context.slots ?? {})) {
    slots[String(key)] = asStringList(value)
  }
  for (const item of args.slot ?? []) {
    const text = String(item)
    const at = text.indexOf('=')
    if (at < 0) throw new Error(`--slot 需要 MARKER=VALUE 形式：${JSON.stringify(text)}`)
    const marker = text.slice(0, at).trim()
    if (slots[marker] === undefined) slots[marker] = []
    slots[marker].push(readValue(text.slice(at + 1), cwd))
  }

  const fallback = {}
  for (const [zone, value] of Object.entries(context.fallback ?? {})) {
    fallback[String(zone)] = asStringList(value)
  }
  for (const [zone, values] of [['material', args.material], ['history', args.history], ['instruction', args.instruction]]) {
    for (const value of values ?? []) {
      if (fallback[zone] === undefined) fallback[zone] = []
      fallback[zone].push(readValue(value, cwd))
    }
  }

  const task = Array.isArray(context.task) ? context.task.map((item) => String(item)) : (context.task ? [String(context.task)] : [])
  for (const value of args.task ?? []) task.push(readValue(value, cwd))

  const env = {}
  for (const [key, value] of Object.entries(context.env ?? {})) env[String(key)] = String(value)
  Object.assign(env, readPairs(args.env, '--env', cwd))

  const variables = context.variables ?? {}
  const local = {}
  for (const [key, value] of Object.entries(variables.local ?? {})) local[String(key)] = value
  Object.assign(local, readPairs(args.var, '--var', cwd))
  const global_ = {}
  for (const [key, value] of Object.entries(variables.global ?? {})) global_[String(key)] = value

  const root = args['project-root'] !== null && args['project-root'] !== undefined
    ? String(args['project-root'])
    : String(args.root ?? '.')
  const presetsDir = args['presets-dir'] !== null && args['presets-dir'] !== undefined && args['presets-dir'] !== ''
    ? resolve(cwd, String(args['presets-dir']))
    : tavern.defaultPresetsDir(root)

  // 运行时宏的兜底推导：不给映射时 `{{user}}` / `{{char}}` 会原样漏进提示词。
  // 源实现先 derive 再让显式 `--env` 覆盖，这里保持同一顺序。
  const baseEnv = tavern.deriveEnv(root, { task_text: task.join('\n') })
  for (const [key, value] of Object.entries(env)) baseEnv[String(key)] = String(value)

  const scope = new tavern.MacroScope({
    local,
    global_,
    env: baseEnv,
    chat_id: args['chat-id'] !== null && args['chat-id'] !== undefined
      ? String(args['chat-id'])
      : String(context.chat_id ?? ''),
    rng_seed: args.seed !== null && args.seed !== undefined ? Number(args.seed) : context.rng_seed,
    now: args.now !== null && args.now !== undefined ? String(args.now) : context.now,
  })

  const resolution = tavern.resolvePreset(presetsDir, args.preset ?? undefined, {
    order_id: args.order === null || args.order === undefined ? undefined : Number(args.order),
    scope,
  })

  if (!resolution.enabled) {
    const payload = { enabled: false, presets_dir: String(presetsDir), preset: args.preset ?? null }
    return {
      exitCode: args['require-enabled'] === true ? 1 : 0,
      text: `${JSON.stringify(payload, null, 2)}\n`,
      data: payload,
    }
  }

  const plan = tavern.buildPlan(resolution, {
    slots,
    fallback,
    task,
    // `MacroScope` 的 `local` / `global_` / `deterministic` / `resolved_time` 是普通
    // 对象，`unresolved` / `random_draws` 是数组——源实现用 `dict(sorted(...))`
    // 排序，这里保持同一确定性顺序。
    variable_snapshot: {
      local: sortedStrings(scope.local),
      global: sortedStrings(scope.global_),
      chat_id: scope.chat_id,
      rng_seed: scope.rng_seed,
      unresolved_macros: [...scope.unresolved],
      deterministic_picks: sortedValues(scope.deterministic),
      random_draws: [...scope.random_draws],
      resolved_time: sortedValues(scope.resolved_time),
    },
  })
  const messages = tavern.planMessages(plan)

  const format = args.format ?? 'summary'
  if (format === 'messages') {
    return { exitCode: 0, text: `${JSON.stringify(messages, null, 2)}\n`, data: { messages } }
  }
  if (format === 'text') {
    const text = messages.map((message) => `[${message.role}]\n${message.content}`).join('\n\n')
    return { exitCode: 0, text: `${text}\n`, data: { messageCount: messages.length } }
  }
  if (format === 'prefix') {
    // 设定侧 P0–P5 共创：把这一段原样放在系统提示最前（破限在最前一项）。
    const prefix = (plan.items ?? [])
      .filter((item) => item?.zone === 'pre')
      .flatMap((item) => item?.texts ?? [])
      .map((text) => String(text))
      .filter((text) => text.trim() !== '')
    return { exitCode: 0, text: prefix.length > 0 ? `${prefix.join('\n\n')}\n` : '', data: { prefixBlocks: prefix.length } }
  }
  if (format === 'prompt') {
    // 全量正文，按酒馆投放顺序拼接。
    const text = messages.map((message) => message.content).join('\n\n')
    return { exitCode: 0, text: `${text}\n`, data: { messageCount: messages.length } }
  }
  if (format === 'json') {
    const payload = { preset: resolution.toJSON(), plan, messages }
    return { exitCode: 0, text: `${JSON.stringify(payload, null, 2)}\n`, data: payload }
  }

  const summary = {
    presets_dir: String(presetsDir),
    preset: {
      file: resolution.preset_file,
      name: resolution.preset_name,
      type: resolution.preset_type,
      order_id: resolution.prompt_order_used,
      digest: resolution.digest,
      sampling: resolution.sampling,
    },
    variables: plan.variables,
    plan: tavern.summarizePlan(plan),
    message_count: messages.length,
    total_chars: messages.reduce((total, message) => total + [...String(message.content)].length, 0),
  }
  return { exitCode: 0, text: `${JSON.stringify(summary, null, 2)}\n`, data: summary }
}