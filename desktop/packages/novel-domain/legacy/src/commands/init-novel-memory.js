/**
 * 创建小说项目的空记忆骨架（源实现 `skills/novel-maker/scripts/init_novel_memory.py`）。
 *
 * 本模块只做三件事：参数校验、骨架内容、把结果渲染成
 * `{ok, exitCode, stdout, stderr, data}`（见 `PORTING.md` §5.9–§5.11）。
 * 没有领域逻辑，也没有进程级 `argparse`。
 *
 * 与源实现一致的行为契约：
 *
 * - `memory/` 已存在 → `exitCode: 2`，**不改动任何文件**；`--json` 时把
 *   `{status: "exists", message: "memory/ 已存在；本次没有改动任何文件", ...}` 写进 stdout，
 *   否则只打这一行中文（源实现的 `print(payload["message"])`）。
 * - `--dry-run` → `status: "planned"`，同样不落盘，`created_files` 仍报 14。
 * - 正常路径 → 14 个文件，UTF-8 / LF / 原子替换；内容以 `rstrip()` + `"\n"` 收尾。
 * - `main/` 下已有章节时，`manifest.md` 与 `state/current.md` 换成"待恢复"措辞，
 *   并在 stdout 追加一行"未导入任何事实"的提醒。
 *
 * `configure_utf8_stdio()` 在 Node 侧是空操作：Node 的 stdout/stderr 本身就是 UTF-8，
 * 这里保留 {@link configureUtf8Stdio} 的说明性调用（见 `runtime/cli-io.js`）。
 *
 * @module commands/init-novel-memory
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { atomicWriteText } from '../lib/dsh.js'
import { NovelError } from '../lib/dsh.js'
import { jsonDumps } from '../lib/dsh.js'
import { configureUtf8Stdio } from '../runtime/cli-io.js'

/**
 * 命令名。源实现用 `sys.argv[0]` 的基名，因此错误文案里的 `usage:`/`error:` 前缀
 * 与 `python init_novel_memory.py` 的实测输出逐字一致。
 * @type {string}
 */
export const PROG = 'init_novel_memory.py'

/**
 * `init_novel_memory.py` 顶层解析器的 usage 段（argparse 的 HelpFormatter 换行结果，
 * 由 Python 3.14 实测逐字捕获；`project_root` 因为 `nargs="?"` 带方括号）。
 * @type {string}
 */
export const USAGE = 'usage: init_novel_memory.py [-h] [--dry-run] [--json] [project_root]'
const HELP_TEXT = `${USAGE}\n\n创建记忆骨架；已有 memory/ 时拒绝覆盖，不自动导入正文事实。\n\n参数：\n  project_root  项目根目录，默认当前目录\n  --dry-run     仅显示创建计划，不写文件\n  --json        输出 JSON 结果\n  -h, --help    显示帮助并退出\n`

/** `memory/` 已存在时报告的稳定诊断码（源实现抛的是没有码的 `FileExistsError`）。 */
export const MEMORY_EXISTS = 'MEMORY_EXISTS'

/**
 * 记忆骨架的全部文件内容：相对路径 → 正文。
 *
 * 逐字照抄源实现的 `MEMORY_FILES`（含中文全角标点与空行）；落盘时会做
 * `rstrip()` + `"\n"`，所以这里的行尾只表示"原文的样子"，不表示最终字节。
 * @type {Readonly<Record<string, string>>}
 */
export const MEMORY_FILES = Object.freeze({
  'manifest.md': [
    '# 记忆清单',
    '',
    '当前正文终点：尚无正文事实',
    '最近完整区块：无（不足 30 章，不生成 Details）',
    '最近一次维护：初始化',
    '记忆健康状态：已初始化，待从正文恢复',
    '',
    '## 已有分区',
    '',
    '- details：尚未生成完整 30 章区块',
    '- roles：尚未建立角色档案',
    '- state：待从正文恢复（current.md 当前状态、progression.md 成长与资源账本）',
    '- timeline：待从正文恢复',
    '- threads：待从正文恢复',
    '- arcs：待从正文恢复',
    '- relations：待从正文恢复',
    '- knowledge：待从正文恢复',
    '- world：待从正文恢复',
    '- assets：待从正文恢复',
    '',
    '## 事实边界',
    '',
    '本目录只记录完成正文已经发生的事实。初始化不会从文件名、题材或空白模板推断人物、设定、事件或进度。',
    '',
  ].join('\n'),
  'roles/dynamic.md': [
    '# 动态人物状态',
    '',
    '待从完成正文提取。每个人物条目必须记录欲望、恐惧、误判、关系张力、选择代价、能力与资源边界，并附正文证据。',
    '',
  ].join('\n'),
  'state/current.md': [
    '# 当前故事状态',
    '',
    '需要从正文恢复。此文件只记录事实截止点的即时状态，不填写推测或未来计划。',
    '',
    '截至章节：',
    '故事内时间：',
    '主场景/地点：',
    '当前主线目标：',
    '当前主要冲突：',
    '当前风险与时间压力：',
    '世界/势力即时状态：',
    '下一步已确定行动：',
    '仍需核实：',
    '',
  ].join('\n'),
  'state/progression.md': [
    '# 成长与资源账本',
    '',
    '需要从正文恢复。此文件只记录正文已经确认的层级、资源、负债与计时承诺，不得用估算或计划填补。',
    '',
    '截至章节：',
    '体系与层级名称：',
    '',
    '## 层级进度',
    '',
    '## 资源账',
    '',
    '| 资源 | 持有者 | 数量/状态 | 获取或消耗章节 | 限制与风险 | 证据 |',
    '|---|---|---|---|---|---|',
    '',
    '## 负债与计时承诺',
    '',
    '## 体系例外与已付代价',
    '',
  ].join('\n'),
  'timeline/events.md': [
    '# 重大事件时间线',
    '',
    '待从完成正文提取。每项事件附章节证据和后续影响。',
    '',
  ].join('\n'),
  'threads/open.md': [
    '# 未决事项',
    '',
    '待从完成正文提取。只记录已经出现的谜团、伏笔、承诺、支线和未解决冲突。',
    '',
  ].join('\n'),
  'arcs/progress.md': [
    '# 剧情线进度',
    '',
    '待从完成正文或用户确认计划恢复。未来计划必须保留计划状态，不得写成已发生事实。',
    '',
  ].join('\n'),
  'relations/relationships.md': [
    '# 人物关系',
    '',
    '待从完成正文提取。记录有证据的关系状态和变化。',
    '',
  ].join('\n'),
  'knowledge/character-knowledge.md': [
    '# 人物知识与信息差',
    '',
    '待从完成正文提取。区分客观事实、已知者、误解者和尚未知者。',
    '',
  ].join('\n'),
  'world/rules.md': [
    '# 世界与能力规则',
    '',
    '待从完成正文提取。只记录已经展示且会影响后续选择的规则、限制和例外。',
    '',
  ].join('\n'),
  'world/factions.md': [
    '# 势力状态',
    '',
    '待从完成正文提取。只记录正文已经确认的目标、资源、行动和关系。',
    '',
  ].join('\n'),
  'world/locations.md': [
    '# 重要地点',
    '',
    '待从完成正文提取。只记录已经出现且会影响行动或因果的地点信息。',
    '',
  ].join('\n'),
  'assets/items-and-abilities.md': [
    '# 关键物品、能力与资源',
    '',
    '待从完成正文提取。记录取得、消耗、限制、代价和证据。',
    '',
  ].join('\n'),
  'details/README.md': [
    '# Details 区块',
    '',
    '每 30 个已完成章节生成一个 `X-Y_details.md`。在区块完整前不要创建概要，也不要用空白内容伪造进度。',
    '',
  ].join('\n'),
})

/** 章文件名模式：`<正整数>_<任意>.md`，大小写不敏感（源实现 `re.IGNORECASE`）。 */
const CHAPTER_FILE_RE = /^([1-9]\d*)_.+\.md$/i

/**
 * 收集 `main/` 下的章号（已去重、升序）。
 *
 * @param {string} projectRoot - 已解析的项目根目录。
 * @returns {number[]} 章号列表；`main/` 不存在或不是目录时为 `[]`。
 * @remarks 只认**文件**（源实现的 `path.is_file()`），子目录名即使匹配也不算。
 */
export function chapterNumbers(projectRoot) {
  const mainDir = join(resolve(projectRoot), 'main')
  let entries
  try {
    if (!statSync(mainDir).isDirectory()) return []
    entries = readdirSync(mainDir)
  } catch {
    return []
  }
  const numbers = new Set()
  for (const name of entries) {
    const match = CHAPTER_FILE_RE.exec(name)
    if (match === null) continue
    let isFile = false
    try {
      isFile = statSync(join(mainDir, name)).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) continue
    numbers.add(Number.parseInt(match[1], 10))
  }
  return [...numbers].sort((left, right) => left - right)
}

/**
 * 组装机器可读结果（源实现的 `build_payload`）。
 *
 * @param {string} projectRoot - 项目根；返回的 `project`/`memory` 都是**解析后**的绝对路径。
 * @param {string} status - `'created'` | `'planned'` | `'exists'`（源实现直接透传）。
 * @param {number} createdFiles - 本次创建（或将创建）的文件数。
 * @returns {{status: string, project: string, memory: string, created_files: number,
 *   chapter_count: number, chapter_range: number[]|null, imported_facts: boolean,
 *   next_action: string}} 载荷；键序与源实现一致（`--json` 输出会按键排序，不影响）。
 */
export function buildPayload(projectRoot, status, createdFiles) {
  const root = resolve(projectRoot)
  const numbers = chapterNumbers(root)
  return {
    status,
    project: root,
    memory: resolve(root, 'memory'),
    created_files: createdFiles,
    chapter_count: numbers.length,
    chapter_range: numbers.length > 0 ? [numbers[0], numbers[numbers.length - 1]] : null,
    imported_facts: false,
    next_action: numbers.length > 0
      ? '从 main/ 正文提取章节变化集并在获得授权后维护 memory'
      : '写作完成后从正文提取章节变化集',
  }
}

/**
 * `json.dumps(payload, ensure_ascii=True)` + `"\n"` + `sys.stdout.write`。
 *
 * Python 的 `ensure_ascii=True` 会把**所有**非 ASCII 码点转成 `\uXXXX`（大写十六进制、
 * 代理对分开写），与 `ensure_ascii=False` 的默认行为不同，因此这里显式复刻。
 *
 * @param {Record<string, unknown>} payload - 载荷。
 * @returns {string} 单行 JSON 加一个换行（**没有**额外空行）。
 */
export function encodeAsciiJson(payload) {
  let text = jsonDumps(payload)
  // 先按 UTF-16 码元扫描：BMP 之外的字符在 JS 里已经是代理对，逐个码元转义即可
  // 得到 Python 的 `\ud83c\udf89` 形状。
  let out = ''
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code > 0x7f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
      continue
    }
    out += text[index]
  }
  return `${out}\n`
}

/**
 * 建 memory 骨架并返回机器可读结果（源实现的 `initialize_memory`）。
 *
 * @param {string} projectRoot - 项目根目录；相对路径按进程 cwd 解析。
 * @returns {ReturnType<typeof buildPayload>} 载荷，`status` 恒为 `'created'`。
 * @throws {NovelError} `code: 'MEMORY_EXISTS'`，`message` 为
 *   `MEMORY_EXISTS: memory/ 已存在；本次没有改动任何文件`。源实现抛的是**没有稳定码**的
 *   `FileExistsError`（Python 会给它加上 `[Errno 17]` 前缀，那个前缀不是契约的一部分）；
 *   这里按 `PORTING.md` §3.4 保留可识别码，中文文案逐字不变。
 */
export function initializeMemory(projectRoot) {
  const root = resolve(projectRoot)
  const memoryDir = join(root, 'memory')
  if (existsSync(memoryDir)) {
    // 这是公开函数（测试与调用方直接调它），不只是 CLI 的内部实现；
    // 与 main() 分支里的中文措辞保持一致，避免同一种情况两套话术。
    throw new NovelError(MEMORY_EXISTS, 'memory/ 已存在；本次没有改动任何文件')
  }
  const payload = buildPayload(root, 'created', Object.keys(MEMORY_FILES).length)
  const fileContents = memoryFilesForProject(root)
  for (const [relative, content] of Object.entries(fileContents)) {
    const target = join(memoryDir, ...relative.split('/'))
    // 源实现是 `content.rstrip() + "\n"`：只剥行尾空白，正文内部原样保留。
    // `atomicWriteText` 自己会建父目录（等价于 `target.parent.mkdir(parents=True, exist_ok=True)`）。
    atomicWriteText(target, `${content.replace(/\s+$/, '')}\n`)
  }
  return payload
}

/**
 * Return the canonical empty-memory skeleton for a project, including the
 * chapter-aware wording used by both the CLI initializer and the Host preview.
 * This does not read or infer any story facts.
 * @param {string} projectRoot - project root.
 * @returns {Record<string, string>} relative memory path to UTF-8 content.
 */
export function memoryFilesForProject(projectRoot) {
  const root = resolve(projectRoot)
  const payload = buildPayload(root, 'planned', Object.keys(MEMORY_FILES).length)
  const fileContents = { ...MEMORY_FILES }
  if (payload.chapter_count) {
    fileContents['manifest.md'] = fileContents['manifest.md'].replace(
      '当前正文终点：尚无正文事实',
      `当前正文终点：待从 main/ 恢复（检测到第 ${payload.chapter_range[0]}—${payload.chapter_range[1]} 章）`,
    )
    fileContents['state/current.md'] = fileContents['state/current.md'].replace(
      '需要从正文恢复。', '需要从正文恢复当前状态。',
    )
  }
  return fileContents
}

/**
 * 参数校验失败（等价于 `parser.error(...)`）；`message` 是写进 `error:` 之后的部分。
 */
class ArgvError extends Error {
  /**
   * @param {string} message - argparse 判据文本。
   */
  constructor(message) {
    super(message)
    this.name = 'ArgvError'
    this.argvMessage = message
  }
}

/** 组装结果对象。 */
function commandResult(exitCode, stdout = '', stderr = '', data = null) {
  return { ok: exitCode === 0, exitCode, stdout, stderr, data }
}

/** `parser.error(msg)` 的等价渲染：usage 段 + `<prog>: error: <msg>`，退出码由调用方给。 */
function argvError(message) {
  return commandResult(2, '', `${USAGE}\n${PROG}: error: ${message}\n`, { ok: false, error: message })
}

/**
 * 解析 argv（复刻 `argparse` 的顶层解析器）。
 *
 * 支持的写法与源实现一致：`--dry-run`、`--json`、`-h`/`--help`，
 * 以及唯一的可选位置参数 `project_root`。未知选项**不会**被当成
 * 位置参数吞掉——argparse 先按已知选项切分，剩下的才落到位置参数，所以 `--nope`
 * 的报错是 `unrecognized arguments: --nope`（Python 3.14 实测）。
 *
 * @param {string[]} argv - 不含程序名的参数列表。
 * @returns {{values: Record<string, unknown>}} 解析结果。
 * @throws {ArgvError} 参数不合法。
 */
function parseArgs(argv) {
  const values = { 'dry-run': false, json_output: false, project_root: null }
  const positionals = []
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '-h' || token === '--help') {
      values.help = true
      continue
    }
    if (token === '--dry-run') {
      values['dry-run'] = true
      continue
    }
    if (token === '--json') {
      values.json_output = true
      continue
    }
    if (token.startsWith('-') && token !== '-') {
      // 两种未知写法在 argparse 里的文案不同，见 `_get_option_tuples`。
      throw new ArgvError(`unrecognized arguments: ${token}`)
    }
    positionals.push(token)
  }
  if (positionals.length > 1) {
    throw new ArgvError(`unrecognized arguments: ${positionals.slice(1).join(' ')}`)
  }
  if (positionals.length === 1) values.project_root = positionals[0]
  return { values }
}

/**
 * 命令入口（源实现的 `main()`）。
 *
 * 退出码：`0` = 已创建 / 计划；`2` = `memory/` 已存在或参数不合法。
 * 参数错误的用法段与错误行写进 `stderr`；业务结果写进 `stdout`。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string, writeStdout?: (text: string) => void,
 *   writeStderr?: (text: string) => void}} [io] - 注入点；`writeStdout`/`writeStderr`
 *   只用于把文本"顺便"写给真实流，返回值始终带上同样的文本（源实现只写流）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>}
 *   结果；`data` 是载荷本体（参数错误时为 `{ok: false, error}`）。
 * @remarks 本函数不抛异常：`initializeMemory` 的 `MEMORY_EXISTS` 已在 `main()` 的
 *   前置分支里被拦下（见 `if (existsSync(memoryDir))`）。
 */
export async function runInitNovelMemory(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  let parsed
  try {
    parsed = parseArgs(args)
  } catch (error) {
    if (error instanceof ArgvError) return argvError(error.argvMessage)
    throw error
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const root = resolve(cwd, parsed.values.project_root === null ? '.' : String(parsed.values.project_root))
  const asJson = parsed.values.json_output === true
  const dryRun = parsed.values['dry-run'] === true
  const memoryDir = join(root, 'memory')

  // `-h` / `--help` must print usage and stop **before** any filesystem work.
  // Without this branch the flag was parsed and then ignored, so `--help` created a
  // real `memory/` skeleton — a help request with a side effect. argparse handles
  // help before the body for exactly this reason.
  if (parsed.values.help === true) {
    return emit(commandResult(0, HELP_TEXT, '', null), io)
  }

  let result
  if (existsSync(memoryDir)) {
    const payload = buildPayload(root, 'exists', 0)
    payload.message = 'memory/ 已存在；本次没有改动任何文件'
    result = asJson
      ? commandResult(2, encodeAsciiJson(payload), '', payload)
      : commandResult(2, `${payload.message}\n`, '', payload)
    return emit(result, io)
  }

  let payload = buildPayload(root, dryRun ? 'planned' : 'created', Object.keys(MEMORY_FILES).length)
  if (!dryRun) {
    // 本函数的契约是"不抛异常"（见上方 `@remarks`）：写盘失败（目标是普通文件、
    // 目录只读、并发下 `memory/` 已被别人建出）必须落成退出码 2 的结果信封，
    // 而不是让 `atomicWriteText` / `NovelError` 的原始异常穿透入口。
    try {
      payload = initializeMemory(root)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      const message = error.message
      result = commandResult(2, '', `${message}\n`, { ok: false, error: message })
      return emit(result, io)
    }
  }

  if (asJson) {
    result = commandResult(0, encodeAsciiJson(payload), '', payload)
  } else {
    let stdout = `${payload.status}：记忆骨架，共 ${payload.created_files} 个文件\n`
    if (payload.chapter_count) {
      stdout += '未导入任何事实：写连续性记录前，先从 main/ 正文恢复状态。\n'
    }
    result = commandResult(0, stdout, '', payload)
  }
  return emit(result, io)
}

/** 把结果文本写给注入的流（可选），再原样返回结果。 */
function emit(result, io) {
  if (typeof io.writeStdout === 'function' && result.stdout) io.writeStdout(result.stdout)
  if (typeof io.writeStderr === 'function' && result.stderr) io.writeStderr(result.stderr)
  return result
}
