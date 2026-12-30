/**
 * 发布/迁移后的共享预设部署检查（独立于生成 CLI）。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/scripts/check_preset_deployment.py`。
 *
 * 背景
 * ----
 * 「正文能生成」**不等于**「预设仍然有效」。创作侧 `runtime/preset-adapter.js` 按仓库相对路径
 * 加载设定侧的共享预设核心；一旦目录布局被破坏（只复制了 novel-maker、改名、搬走 setting 的
 * 实现），共享包会加载失败，预设能力整体关闭——**不报错、不中断**，只是破限与预设编排静默消失。
 *
 * 本命令把这件事变成一次显式检查，用于联合发布验收；它**不改变**生成 CLI 的降级行为与
 * stdout 协议（那里仍然按既有约定继续生成）。
 *
 * 检查项
 * ------
 * 1. 共享实现是否加载成功，以及它**实际来自哪个文件**（应为 setting 侧）；
 * 2. 共享核心在仓库里是否**只有一份**（没有 maker 自带副本）；
 * 3. 类型身份：`resolvePreset` 返回的实例必须是适配器公开的 `PresetResolution`；
 * 4. 预设启用态：给一份最小预设时 `enabled=true` 且顺序块为 100001。
 *
 * 用法
 * ----
 *     python <skill>/scripts/check_preset_deployment.py
 *     python <skill>/scripts/check_preset_deployment.py --json
 *     python <skill>/scripts/check_preset_deployment.py --presets-dir <预设目录>
 *
 * `--presets-dir` 只做**只读**资源检查（存在、可列举、每个 JSON 可解析）；启用探测永远在本命令
 * 自己的临时目录里做，因此这个参数**不会**在用户目录里创建、覆盖或删除任何文件。
 *
 * 退出码：0 全部通过；1 存在不合格项；2 输入不可用。失败时判该交付不合格，但仍由发布者决定
 * 是否回滚——本命令只报告。
 *
 * 移植约定（`PORTING.md` §5 第 9/10/11 条）
 * ---------------------------------------
 * - 不移植进程级 `argparse`：导出 {@link runCheckPresetDeployment}，返回
 *   `{ok, exitCode, stdout, stderr, data}`；`print(...)` 收进 `stdout`（本命令的失败输出
 *   也走 stdout，与源实现一致），`return 2` / `return 1` 变成对应 `exitCode`；
 * - 参数校验见 {@link parseArgv}，文案逐字照抄；
 * - 源实现**没有**调用 `configure_utf8_stdio()`（它不 import `cli_io`），因此本模块也不调用：
 *   保留这条说明即等价；
 * - 领域逻辑来自 `../runtime/preset-adapter.js`，本模块只有定位、检查与输出组装。
 *
 * 「sibling 目录」→ 显式候选路径（本移植的设计决定）
 * ------------------------------------------------
 * 源实现用 `Path(__file__).resolve().parent.parent.parents[2]` 定位**仓库根**，也就是把仓库层级
 * 写死在代码里。本移植改为显式候选（与 `runtime/preset-adapter.js` 同一策略），
 * 见 {@link repositoryRootCandidates} 的候选顺序。
 *
 * 共享核心的目录名同理：源实现 `rglob("tavern_preset")` 扫的是 Python 交付物的目录名；移植后的
 * 交付物目录名是 `tavern-preset`（`packages/novel-setting/src/story-bible/tavern-preset/`），
 * 因此默认扫描 {@link DEFAULT_CORE_DIR_NAMES}。可用 `options.coreDirNames` 覆盖（例如在混合仓库里
 * 同时盯住旧目录名）。
 *
 * @module commands/check-preset-deployment
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { compareCodePoints, dumps, JsonSyntaxError, parse, relativePosix } from '../lib/dsh.js'

/**
 * `argparse` 的 prog 名（`sys.argv[0]` 的文件名）。
 * @type {string}
 */
export const PROG = 'check_preset_deployment.py'

/**
 * `usage:` 段，由源实现（Python 3.14，默认 80 列）逐字捕获。
 * @type {string}
 */
export const USAGE = 'usage: check_preset_deployment.py [-h] [--presets-dir PRESETS_DIR] [--json]'

/**
 * `--help` 的完整输出（usage + 折叠后的 description + `options:` 段），由源实现
 * （Python 3.14，默认 80 列）逐字捕获后内联；理由见
 * `commands/export-volume-end-state.js` 的同名常量。
 *
 * @type {string}
 */
export const HELP_TEXT = "usage: check_preset_deployment.py [-h] [--presets-dir PRESETS_DIR] [--json]\n\n检查 novel-maker 是否正确绑定了设定侧共享预设核心（发布验收用）\n\noptions:\n  -h, --help            show this help message and exit\n  --presets-dir PRESETS_DIR\n                        额外只读检查这个预设目录（存在性、可列举、JSON\n                        可解析）；启用探测始终在本脚本自己的临时目录里做，不会写这个目录\n  --json                输出机器可读结果\n"

/**
 * 启用探测用的最小预设（源实现 `MINIMAL_PRESET` 逐字照抄）。
 *
 * `temperature: 1.0` 在 Python 是 float；写出探测文件时用 {@link writeProbePreset} 保留 `1.0`
 * 的字面量，避免读改写把 float 变成 int。
 *
 * @type {Readonly<Record<string, unknown>>}
 */
export const MINIMAL_PRESET = Object.freeze({
  temperature: 1.0,
  top_p: 0.95,
  prompts: [
    {
      identifier: 'jailbreak',
      role: 'system',
      content: '{{setvar::JailbreakPrompt::部署检查占位破限文本}}',
    },
    { identifier: 'enhanceDefinitions', role: 'system', content: '{{getvar::JailbreakPrompt}}' },
    { identifier: 'chatHistory', role: 'user', marker: true },
  ],
  prompt_order: [{
    character_id: 100001,
    order: [
      { identifier: 'jailbreak', enabled: true },
      { identifier: 'enhanceDefinitions', enabled: true },
      { identifier: 'chatHistory', enabled: true },
    ],
  }],
})

/**
 * 默认扫描的共享核心目录名：源实现扫 `tavern_preset`（Python 交付物），移植后的交付物是
 * `tavern-preset`（见 `runtime/preset-adapter.js` 的 `RELATIVE_RUNTIME_CANDIDATES`）。
 * @type {ReadonlyArray<string>}
 */
export const DEFAULT_CORE_DIR_NAMES = Object.freeze(['tavern-preset'])

/**
 * 标记「这里是仓库根」的两个相对路径（同时存在才算命中）。
 * @type {ReadonlyArray<string>}
 */
export const REPO_ROOT_MARKERS = Object.freeze(['novel-maker-skill', 'novel-setting-skill'])

/**
 * 覆盖仓库根位置的环境变量名（取第一个非空值）。
 * @type {ReadonlyArray<string>}
 */
export const REPO_ROOT_ENV_VARS = Object.freeze(['NOVEL_REPO_ROOT'])

/**
 * 参数声明（源实现的两个 `add_argument`）。
 * @type {ReadonlyArray<{names: string[], dest: string, kind: 'flag'|'value',
 *   default?: unknown, metavar?: string, exits?: boolean, help: string}>}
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
    names: ['--presets-dir'],
    dest: 'presetsDir',
    kind: 'value',
    default: null,
    metavar: 'PRESETS_DIR',
    help: '额外只读检查这个预设目录（存在性、可列举、JSON 可解析）；'
      + '启用探测始终在本脚本自己的临时目录里做，不会写这个目录',
  },
  {
    names: ['--json'],
    dest: 'asJson',
    kind: 'flag',
    default: false,
    help: '输出机器可读结果',
  },
])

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
    /** 与 `message` 相同。 */
    this.argvMessage = message
  }
}

/**
 * `argparse` 的 `_get_action_name`。
 * @param {{names: string[], dest: string, metavar?: string}} action - 参数声明。
 * @returns {string} 报错文案里使用的名字。
 */
function actionName(action) {
  return action.names.length > 0 ? action.names.join('/') : (action.metavar ?? action.dest)
}

/**
 * 解析并校验 argv，复刻源实现 `parser.parse_args(argv)` 的行为与文案。
 *
 * 本命令**没有必填参数**（与源实现一致），因此负例只有未知参数与取值缺失两类。
 *
 * @param {string[]|null|undefined} argv - 不含程序名的参数列表。
 * @returns {{help: boolean, presetsDir: string|null, asJson: boolean}} 解析结果。
 * @throws {ArgvError} 未知参数（`unrecognized arguments: ...`）或取值缺失
 *   （`argument --presets-dir: expected one argument`）。
 */
export function parseArgv(argv) {
  /** @type {Record<string, unknown>} */
  const values = {}
  for (const action of ARGUMENTS) values[action.dest] = action.default
  /** @type {string[]} */
  const unrecognized = []
  const tokens = [...(argv ?? [])]
  while (tokens.length > 0) {
    const token = tokens.shift()
    if (token === '--') {
      // 没有位置参数：`--` 之后的一切都是多余参数。
      unrecognized.push(...tokens.splice(0, tokens.length))
      break
    }
    if (token.length <= 1 || !token.startsWith('-')) {
      unrecognized.push(token)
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
        throw new ArgvError(`argument ${actionName(action)}: ignored explicit argument '${explicit}'`)
      }
      values[action.dest] = true
      // argparse 的 `-h` 动作在处理到这个 token 时**立刻**打印 help 并退出，
      // 因此它优先于末尾的 extras 报告。
      if (action.exits === true) return /** @type {any} */ (values)
      continue
    }
    let value
    if (explicit !== null) {
      value = explicit
    } else {
      const next = tokens[0]
      if (next === undefined || (next.length > 1 && next.startsWith('-'))) {
        throw new ArgvError(`argument ${actionName(action)}: expected one argument`)
      }
      value = tokens.shift()
    }
    values[action.dest] = value
  }
  if (unrecognized.length > 0) {
    throw new ArgvError(`unrecognized arguments: ${unrecognized.join(' ')}`)
  }
  return /** @type {any} */ (values)
}

/**
 * 按 argparse 的规则匹配选项写法（含 `--long` 的唯一前缀缩写）。
 * @param {string} name - 用户写出的选项名。
 * @returns {{names: string[], dest: string, kind: string, [key: string]: unknown}|null} 声明。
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
 * 渲染 `argparse` 写进 stderr 的两段。
 * @param {string} message - {@link ArgvError} 的文案。
 * @returns {string} 完整 stderr 文本（含结尾换行）。
 */
export function renderArgvError(message) {
  return `${USAGE}\n${PROG}: error: ${message}\n`
}

/**
 * 仓库根候选路径，**顺序即优先级**（对应源实现的 `SKILL_ROOT.parents[2]`）：
 *
 * 1. 显式传入的 `options.repoRoot`；
 * 2. 环境变量 `NOVEL_REPO_ROOT`；
 * 3. 从本模块所在目录**逐级向上**，第一个同时含 `novel-maker-skill/` 与
 *    `novel-setting-skill/` 的祖先目录（模拟"仓库布局"而不写死层级）。
 *
 * @param {{repoRoot?: string|null, env?: Record<string, string>|null, moduleUrl?: string|URL}} [options]
 *   `repoRoot` 显式根；`env` 环境变量表（缺省 `process.env`）；`moduleUrl` 覆盖向上探测的起点。
 * @returns {string[]} 去重后的候选（未做存在性判断）。
 */
export function repositoryRootCandidates(options = {}) {
  /** @type {string[]} */
  const out = []
  if (options.repoRoot) out.push(String(options.repoRoot))
  const envTable = options.env ?? process.env
  for (const name of REPO_ROOT_ENV_VARS) {
    const value = String(envTable?.[name] ?? '').trim()
    if (value) {
      out.push(value)
      break
    }
  }
  const startFile = options.moduleUrl ? fileURLToPath(options.moduleUrl) : fileURLToPath(import.meta.url)
  let directory = dirname(startFile)
  for (;;) {
    const hit = REPO_ROOT_MARKERS.every((marker) => isDirectory(join(directory, marker)))
    if (hit) {
      out.push(directory)
      break
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  const seen = new Set()
  const deduped = []
  for (const candidate of out) {
    const folded = candidate.toLowerCase()
    if (seen.has(folded)) continue
    seen.add(folded)
    deduped.push(candidate)
  }
  return deduped
}

/**
 * 第一个存在的仓库根；都没有时 `null`。
 *
 * @param {{repoRoot?: string|null, env?: Record<string, string>|null, moduleUrl?: string|URL}} [options]
 *   同 {@link repositoryRootCandidates}。
 * @returns {string|null} 仓库根目录，或 `null`。
 */
export function repositoryRoot(options = {}) {
  for (const candidate of repositoryRootCandidates(options)) {
    if (isDirectory(candidate)) return resolve(candidate)
  }
  return null
}

/**
 * 检查共享实现是否加载成功、来自哪里（源实现 `_check_shared_loaded`）。
 *
 * 源实现在 **import 期**就完成共享包绑定（`_SHARED`），因此这里先调用适配器的
 * {@link import('../runtime/preset-adapter.js').loadSharedRuntime} 再读 `_SHARED`
 * （适配器的加载幂等且带缓存，效果与 import 期绑定相同）。
 *
 * @param {object} adapter - `../runtime/preset-adapter.js` 的命名空间。
 * @param {Array<{name: string, passed: boolean, detail: string}>} checks - 结果累积数组（原地追加）。
 * @param {{shared?: object|null, entry?: string|null}|null} [loaded] - {@link loadSharedRuntime} 的返回值。
 * @returns {void}
 * @remarks 共享实现的文件路径取源实现读的 `shared.__file__`；JS 模块命名空间没有它，
 *   回退到适配器实际加载的入口文件（`loaded.entry`）。注入替身请自带 `__file__`。
 */
/**
 * 路径标记：命中任一即认为共享实现来自「设定侧」。
 *
 * - `novel-setting-skill`：分两个包的旧布局，共享实现在设定技能树里；
 * - `story-bible/tavern-preset` 与 `story-bible\tavern-preset`：合并包
 *   （`novel-workshop`）里共享实现位于本包的 `src/story-bible/tavern-preset/`，
 *   它就是同一份唯一实现，不是 maker 自带的第二份副本。
 *
 * @type {ReadonlyArray<string>}
 */
export const SETTING_SIDE_MARKERS = Object.freeze([
  'novel-setting-skill',
  'story-bible/tavern-preset',
  'story-bible\\tavern-preset',
])

/**
 * 判断一个共享实现路径是否来自设定侧。
 * @param {string|null} source - 共享实现所在文件的绝对路径。
 * @returns {boolean} 是否来自设定侧。
 */
function isSettingSide(source) {
  if (typeof source !== 'string' || source === '') return false
  const posix = toPosix(source)
  return SETTING_SIDE_MARKERS.some((marker) => posix.includes(toPosix(marker)))
}

export function checkSharedLoaded(adapter, checks, loaded = null) {
  const shared = adapter?._SHARED ?? null
  const ok = shared !== null && shared !== undefined
  const file = sharedFile(shared, loaded)
  const source = file === null ? null : resolve(file)
  checks.push({
    name: '共享实现已加载',
    passed: ok,
    detail: ok ? /** @type {string} */ (source) : '未加载：共享预设能力已整体关闭',
  })
  if (ok) {
    checks.push({
      name: '共享实现来自 setting 侧',
      passed: isSettingSide(source),
      detail: /** @type {string} */ (source),
    })
  }
}

/**
 * 取共享实现所在的文件（源实现 `shared.__file__`）。
 * @param {object|null} shared - 共享实现命名空间。
 * @param {{entry?: string|null}|null} loaded - 适配器加载结果。
 * @returns {string|null} 文件路径，或 `null`。
 */
function sharedFile(shared, loaded) {
  if (shared && typeof shared.__file__ === 'string' && shared.__file__) return shared.__file__
  if (loaded && typeof loaded.entry === 'string' && loaded.entry) return loaded.entry
  return null
}

/**
 * 共享核心只允许有一份（源实现 `_check_single_core`）。
 *
 * 排除**点开头**的路径分量：快照、临时目录、工作副本与回滚材料都不是"被加载的交付内容"，
 * 把它们算成"第二份实现"是误判。旧实现用一份写死的目录名清单（`.snapshots` /
 * `.upgrade-backup` / …），漏一个就误报一次——实测一个临时快照目录 `.snapshot/` 就让本项判
 * 不合格。按形状排除后不再需要维护清单。
 *
 * @param {string|null} repoRoot - 仓库根；`null` 时本项直接判"未找到共享核心目录"。
 * @param {Array<{name: string, passed: boolean, detail: string}>} checks - 结果累积数组。
 * @param {{coreDirNames?: ReadonlyArray<string>}} [options] - 覆盖核心目录名（缺省
 *   {@link DEFAULT_CORE_DIR_NAMES}）。
 * @returns {void}
 */
export function checkSingleCore(repoRoot, checks, options = {}) {
  const dirNames = options.coreDirNames ?? DEFAULT_CORE_DIR_NAMES
  const cores = repoRoot === null || repoRoot === undefined
    ? []
    : findCoreDirs(repoRoot, new Set(dirNames))
  checks.push({
    name: '共享核心只有一份',
    passed: cores.length === 1,
    detail: cores.length > 0 ? cores.join(', ') : '未找到共享核心目录',
  })
}

/**
 * 递归找出核心目录，返回相对 POSIX 路径（升序）。
 *
 * 与源实现的 `rglob` 一致：只按目录名匹配，点开头的分量与 `__pycache__` 不进结果
 * （此处**提前剪枝**，观测结果等价而代价更低）。
 *
 * @param {string} root - 仓库根。
 * @param {Set<string>} dirNames - 核心目录名集合。
 * @returns {string[]} 相对 POSIX 路径（升序）。
 */
function findCoreDirs(root, dirNames) {
  const found = []
  const walk = (directory) => {
    let names
    try {
      names = readdirSync(directory)
    } catch {
      return
    }
    for (const name of names) {
      if (name.startsWith('.') || name === '__pycache__') continue
      // Test fixtures and the extracted field catalogs are data, not a second
      // implementation: counting `golden/tavern-preset` here would report a
      // duplicate that does not exist.
      if (name === 'fixtures' || name === 'golden' || name === 'assets') continue
      const child = join(directory, name)
      if (!isDirectory(child)) continue
      if (dirNames.has(name)) found.push(relativePosix(child, root))
      walk(child)
    }
  }
  walk(root)
  return found.sort(compareCodePoints)
}

/**
 * 类型身份与启用态（源实现 `_check_type_identity`）。
 *
 * @param {object} adapter - `../runtime/preset-adapter.js` 的命名空间。
 * @param {string} presetsDir - 探测预设目录（源实现总给它自己的临时目录）。
 * @param {Array<{name: string, passed: boolean, detail: string}>} checks - 结果累积数组。
 * @returns {void}
 * @remarks `type(resolution) is adapter.PresetResolution` 在 JS 侧写成
 *   `resolution.constructor === adapter.PresetResolution`（模块级活绑定，读取时机相同）。
 *   `detail` 的 Python 形态是 `<module>.<Class>`；JS 的类没有模块元数据，因此只输出类名
 *   （若共享实现自带 `__module__` 则一并输出）。
 */
export function checkTypeIdentity(adapter, presetsDir, checks) {
  const resolution = adapter.resolvePreset(presetsDir, 'deployment-probe')
  const expected = adapter.PresetResolution
  const same = resolution !== null
    && typeof resolution === 'object'
    && typeof expected === 'function'
    && resolution.constructor === expected
  checks.push({
    name: '类型身份一致',
    passed: same,
    detail: classDetail(resolution),
  })
  const enabled = Boolean(resolution?.enabled)
  checks.push({
    name: '预设真正启用',
    passed: enabled,
    detail: `启用状态：${enabled ? '已启用' : '未启用'}；所用顺序块：${pyStr(resolution?.prompt_order_used)}`,
  })
  if (enabled) {
    checks.push({
      name: '顺序块为对话补全 100001',
      passed: Number(resolution.prompt_order_used) === 100001,
      detail: pyStr(resolution.prompt_order_used),
    })
  }
}

/**
 * 显式 `--presets-dir` 的**只读**资源检查：目录存在、可列举、JSON 可解析（源实现
 * `_check_presets_dir_readable`）。
 *
 * 为什么不是"往这个目录写一份自己的探测预设"：那是一次**覆盖副作用**。实测用户目录里已有的
 * `deployment-probe.json` 会被静默替换，检查完只留下自己的内容（`user_content_lost = true`）；
 * 即使原本没有该文件，检查也会在用户目录里留下一个新文件。检查工具不得改动被检查的资源。
 *
 * @param {string} presetsDir - 要检查的目录（绝对路径）。
 * @param {Array<{name: string, passed: boolean, detail: string}>} checks - 结果累积数组。
 * @param {{display?: string|null}} [options] - `display` 是回显形态（源实现 `str(Path)`）；
 *   缺省用给定路径本身。
 * @returns {void}
 * @remarks 只读：只 `stat` / `readdir` / 读文件，不写任何内容。
 */
export function checkPresetsDirReadable(presetsDir, checks, options = {}) {
  const display = options.display ?? join(String(presetsDir))
  const exists = existsSync(presetsDir)
  const isDir = isDirectory(presetsDir)
  let passed = exists && isDir
  /** @type {string} */
  let detail
  if (!exists) {
    detail = `目录不存在：${display}`
  } else if (!isDir) {
    detail = `不是目录：${display}`
  } else {
    try {
      const entries = presetJsonNames(presetsDir)
      detail = `${display}：可读，含 ${entries.length} 个预设 JSON`
    } catch (error) {
      passed = false
      detail = `目录无法列举：${pythonErrorName(error)}: ${errorMessage(error)}`
    }
  }
  checks.push({ name: '指定预设目录可读（只读检查）', passed, detail })
  if (!passed) return

  // 逐个**只读解析**：这是"用户预设本身有效"的唯一诚实证据——写自己的测试文件
  // 只能证明目录可写，证明不了用户的预设能用。
  /** @type {string[]} */
  const invalid = []
  for (const name of presetJsonNames(presetsDir)) {
    let payload
    try {
      payload = readJsonTextUtf8Sig(join(presetsDir, name))
    } catch (error) {
      invalid.push(`${name}（${pythonErrorName(error)}）`)
      continue
    }
    if (!isMapping(payload)) {
      invalid.push(`${name}（顶层不是 JSON 对象）`)
    }
  }
  checks.push({
    name: '指定预设目录内的预设可解析',
    passed: invalid.length === 0,
    detail: invalid.length === 0 ? '全部可解析' : `无法解析：${invalid.join('、')}`,
  })
}

/**
 * 目录里的 `.json` 文件名（升序）。
 * @param {string} directory - 目录路径。
 * @returns {string[]} 文件名数组。
 * @throws {Error} 目录不可列举（源实现 `iterdir()` 的 `OSError`）。
 */
function presetJsonNames(directory) {
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json') && isFile(join(directory, name)))
    .sort(compareCodePoints)
}

/**
 * 按 `utf-8-sig` 语义读文本并解析 JSON（源实现 `Path.read_text(encoding="utf-8-sig")` +
 * `json.loads`）。
 *
 * @param {string} path - 文件路径。
 * @returns {unknown} 解析结果。
 * @throws {Error} 读取失败（`name` 为 `OSError`）、非法 UTF-8（`name` 为 `UnicodeDecodeError`）
 *   或 JSON 非法（`name` 为 `JSONDecodeError`）。
 */
function readJsonTextUtf8Sig(path) {
  let buffer
  try {
    buffer = readFileSync(path)
  } catch (cause) {
    throw namedError('OSError', `${errorMessage(cause)}`, cause)
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch (cause) {
    throw namedError('UnicodeDecodeError', `无法按 UTF-8 解码：${path}`, cause)
  }
  try {
    return parse(text).value
  } catch (cause) {
    if (cause instanceof JsonSyntaxError) {
      throw namedError('JSONDecodeError', cause.message, cause)
    }
    throw cause
  }
}

/**
 * 造一个带 Python 异常类名的错误（源实现文案里的 `type(exc).__name__`）。
 * @param {string} name - Python 异常类名。
 * @param {string} message - 文案。
 * @param {unknown} cause - 原始异常。
 * @returns {Error} 该错误。
 */
function namedError(name, message, cause) {
  const error = new Error(message)
  error.name = name
  error.cause = cause
  return error
}

/**
 * 把 JS 异常映射成源实现会打印的 Python 异常类名。
 *
 * @param {unknown} error - 捕获到的值。
 * @returns {string} `OSError` / `UnicodeDecodeError` / `JSONDecodeError` / 原名。
 */
function pythonErrorName(error) {
  if (error instanceof Error) {
    if (error.name === 'JsonSyntaxError') return 'JSONDecodeError'
    if (typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code)) return 'OSError'
    return error.name
  }
  return 'Exception'
}

/**
 * 跑完整套部署检查；返回结构化的报告（源实现 `run_checks`）。
 *
 * 启用探测（{@link checkTypeIdentity}）**永远**在自己的临时目录里做：它对探测目录有写需求，
 * 而调用方传入的 `presetsDir` 只当作**待检查资源**只读使用。
 *
 * @param {object} [options] - 检查选项。
 * @param {{display: string, absolute: string}|null} [options.presetsDir=null] - 额外只读检查的目录。
 * @param {string|null} [options.repoRoot] - 覆盖仓库根（不传则走 {@link repositoryRoot}）。
 * @param {ReadonlyArray<string>} [options.coreDirNames] - 覆盖核心目录名。
 * @param {Record<string, string>|null} [options.env] - 环境变量表（缺省 `process.env`）。
 * @param {string|URL} [options.moduleUrl] - 向上探测仓库根的起点（测试用）。
 * @returns {Promise<{passed: boolean, checks: Array<{name: string, passed: boolean, detail: string}>,
 *   shared_warnings: string[]}>} 报告。
 * @throws {Error} 适配器模块加载失败或共享实现加载期抛错（源实现的 `except Exception` →
 *   调用方渲染成"部署检查无法执行"并返回 2）。
 * @remarks 只读，唯一写入发生在自己的临时目录里且必然清理。
 *   已知差异：源实现用 `warnings.catch_warnings(record=True)` **捕获且不打印**降级警告；
 *   Node 的 `process.emitWarning` 即使挂了 `warning` 监听器仍会由运行时打印一行到进程 stderr
 *   （实测 Node 24）。返回值里的 `stderr` 因此仍然是 `''`（与源实现的 stdout/stderr 契约一致），
 *   差别只在那行进程级告警文本。
 */
export async function runChecks(options = {}) {
  const checks = []
  const presetsDir = options.presetsDir ?? null
  /** @type {object} */
  let adapter
  let loaded = null
  const captured = []
  const listener = (warning) => {
    if (warning && typeof warning.message === 'string') captured.push(String(warning.message))
  }
  process.on('warning', listener)
  try {
    // 源实现：`with warnings.catch_warnings(record=True): warnings.simplefilter("always");
    // from runtime import preset_adapter as adapter`。
    // JS 侧的等价物是把 `process.emitWarning`（适配器的 RuntimeWarning）录下来。
    adapter = await import('../runtime/preset-adapter.js')
    loaded = adapter.loadSharedRuntime()
    // Node 的 `process.emitWarning` 在 nextTick 派发；等一个 macrotask 再收起监听器。
    await new Promise((resolveTick) => { setImmediate(resolveTick) })
  } finally {
    process.removeListener('warning', listener)
  }

  const degraded = [...new Set(captured)].sort(compareCodePoints)
  if (degraded.length > 0) {
    checks.push({ name: '无降级警告', passed: false, detail: degraded.join('; ') })
  }

  checkSharedLoaded(adapter, checks, loaded)
  checkSingleCore(
    options.repoRoot === undefined ? repositoryRoot({ env: options.env, moduleUrl: options.moduleUrl }) : options.repoRoot,
    checks,
    { coreDirNames: options.coreDirNames },
  )

  // 自己拥有的探测目录：正常结束与异常路径都清理。
  const ownerTmp = mkdtempSync(join(tmpdir(), 'check-preset-deployment-'))
  try {
    const probeDir = join(ownerTmp, 'presets')
    mkdirSync(probeDir)
    writeProbePreset(join(probeDir, 'deployment-probe.json'))
    checkTypeIdentity(adapter, probeDir, checks)
  } finally {
    rmSync(ownerTmp, { recursive: true, force: true })
  }

  if (presetsDir !== null) {
    checkPresetsDirReadable(presetsDir.absolute, checks, { display: presetsDir.display })
  }

  return {
    passed: checks.every((item) => item.passed),
    checks,
    shared_warnings: degraded,
  }
}

/**
 * 写出探测预设：`json.dumps(MINIMAL_PRESET, ensure_ascii=False, indent=2)`（**无**结尾换行）。
 *
 * @param {string} path - 目标文件。
 * @returns {void}
 * @remarks `temperature: 1.0` 用 `rawNumbers` 保留 float 字面量（Python 写的是 `1.0`）。
 */
function writeProbePreset(path) {
  const rawNumbers = new Map([[1, '1.0']])
  writeFileSync(path, dumps(MINIMAL_PRESET, { indent: '  ', rawNumbers }), 'utf8')
}

/**
 * 运行 `check_preset_deployment.py`。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {object} [io] - 注入点。
 * @param {string} [io.cwd] - 相对路径的基准目录；缺省 `process.cwd()`。
 * @param {Record<string, string>|null} [io.env] - 环境变量表；缺省 `process.env`。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>}
 *   结果；`data` 是报告（含 `checks` 与 `shared_warnings`）。源实现的失败输出走 **stdout**，
 *   因此这里的 `stderr` 恒为空字符串。
 * @remarks 只读；唯一写入发生在自己的临时目录里且必然清理。
 */
export async function runCheckPresetDeployment(argv = null, io = {}) {
  return emitOutput(io, await checkPresetDeploymentResult(argv, io))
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
 * {@link runCheckPresetDeployment} 的实现体（参数解析、检查、输出组装）。
 * 与导出入口的唯一差别是不向 `io.writeStdout` / `io.writeStderr` 转发。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {object} [io] - 注入点。
 * @returns {Promise<object>} 同 {@link runCheckPresetDeployment}。
 */
async function checkPresetDeploymentResult(argv = null, io = {}) {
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
          options: ARGUMENTS.map((item) => ({
            flags: item.names,
            metavar: item.metavar ?? null,
            required: false,
            help: item.help,
          })),
        },
      },
    }
  }

  const presetsDir = args.presetsDir === null
    ? null
    : { display: join(String(args.presetsDir)), absolute: resolve(cwd, String(args.presetsDir)) }

  /** @type {{passed: boolean, checks: Array<object>, shared_warnings: string[]}} */
  let report
  try {
    report = await runChecks({ presetsDir, env: io?.env })
  } catch (error) {
    // 源实现 `except Exception`（输入不可用）：JSON 模式回紧凑单行，文本模式回一行中文。
    const message = `${errorName(error)}: ${errorMessage(error)}`
    const stdout = args.asJson
      ? `${dumps({ passed: false, error: message })}\n`
      : `部署检查无法执行：${message}\n`
    return { ok: false, exitCode: 2, stdout, stderr: '', data: { passed: false, error: message } }
  }

  const lines = []
  if (args.asJson) {
    lines.push(dumps(report, { indent: '  ' }))
  } else {
    for (const item of report.checks) {
      const mark = item.passed ? '通过' : '不合格'
      lines.push(`[${mark}] ${item.name}：${item.detail}`)
    }
    lines.push(`部署检查：${report.passed ? '全部通过' : '存在不合格项，判该交付不合格'}`)
  }
  const exitCode = report.passed ? 0 : 1
  return { ok: exitCode === 0, exitCode, stdout: `${lines.join('\n')}\n`, stderr: '', data: report }
}

/**
 * 异常类名（源实现 `type(exc).__name__`）。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 类名。
 */
function errorName(error) {
  const name = error?.constructor?.name
  return typeof name === 'string' && name ? name : 'Exception'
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
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python `str()` 的等价渲染（`None` / `True` / `False`）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/**
 * `type(resolution).__module__` + `__name__` 的近似渲染。
 * @param {unknown} value - 解析结果。
 * @returns {string} 类名；`None` 时为 `NoneType`。
 */
function classDetail(value) {
  const ctor = value?.constructor
  if (typeof ctor !== 'function') return 'NoneType'
  const module = typeof ctor.__module__ === 'string' ? `${ctor.__module__}.` : ''
  return `${module}${ctor.name}`
}

/**
 * 路径分隔符归一成 POSIX（源实现 `Path.as_posix()`）。
 * @param {string} target - 路径。
 * @returns {string} 用 `/` 分隔的路径。
 */
function toPosix(target) {
  return String(target).split(sep).join('/')
}

/**
 * 文件判定（源实现 `Path.is_file()`）。
 * @param {string} target - 路径。
 * @returns {boolean} 是文件时返回 true。
 */
function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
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
