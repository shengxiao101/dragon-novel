/**
 * The browser's controlled channel to the operation layer.
 *
 * ## Why this module exists
 *
 * `src/operations.js` declares 35 operations and every one of them was reachable
 * only from the **tool surface** — the model could run `phase-plan`, `validate`,
 * `change-plan` and `generate-chapter`, and the browser could run none of them.
 * The Remote surface had 42 methods and not one overlapped: the eight screens were
 * viewers over a pipeline only the model could drive.
 *
 * The fix is not 35 new Remote methods. It is **one channel with an explicit
 * allow-list**, because the operation layer takes `argv` and hands it to commands
 * that read and write the work directory — so the question "what may the browser
 * run" has to be answered in one place, not thirty-five.
 *
 * ## The three gates
 *
 * 1. **Allow-list.** An operation not named in {@link BROWSER_ALLOWED_OPERATIONS} is
 *    refused *by name*, with the available set listed. A default-open channel would
 *    hand the filesystem to whatever can reach the loopback port.
 * 2. **Argument hygiene.** The work root is **not** taken from the caller: `cwd` is
 *    pinned to it, and any `--root` that is not `.` is refused, so a caller cannot
 *    aim a command at a directory outside the bound work. Path fragments that climb
 *    (`..`), absolute paths and NUL bytes are refused too — and so are the Win32
 *    spellings that *look* relative while `path.win32.resolve` sends them elsewhere:
 *    drive-relative (`C:foo`), UNC, extended-length (`\\?\`) and NTFS alternate data
 *    streams (`name:stream`). Each path-typed argument is declared in
 *    {@link OPERATION_PATH_ARGUMENTS} rather than guessed, and every one of them is
 *    resolved through `lib/paths.js` — the same function the digest helpers use —
 *    so preview, authorization and execution cannot disagree about which file a
 *    relative path names (audit H04).
 * 3. **Confirmation for writes.** {@link WRITE_OPERATIONS} change the work. They run
 *    only with an explicit `confirm: true`, because the design document's whole
 *    §5 flow is "propose, review, then apply" — a write that runs on a single click
 *    with no diff shown is the thing that flow exists to prevent.
 *
 * ## The fourth gate: a one-time authorization (audit B10)
 *
 * `confirm: true` is a **boolean the caller constructs**. It says "somebody clicked
 * OK in some interface", not "the Host confirmed that this write is the one the
 * author approved". In a single-user, no-third-party-code world the two look the
 * same; with any extension, injected script or second front end they are not.
 *
 * So a write now needs {@link runBrowserOperation}'s `authorization.token`: a token
 * the Host issues only from a **complete, reviewable input**, bound to the session,
 * the project, the operation, the canonical argument digest and the baseline digest,
 * and consumed exactly once. `confirm` keeps its job — expressing interface intent —
 * and loses the one it never could do.
 *
 * ## What is deliberately *not* here
 *
 * `generate-chapter` is **not** in the allow-list. Its `generate` sub-command takes
 * `--request` and `--design` as **file paths** (`generate-chapter.js:153-156`), and a
 * browser cannot write a file for the Host to read. Generation therefore goes
 * through its own Remote (`generateDraft`), which takes the request and the design
 * as **objects** and calls `generateDraft(root, {...})` directly. Listing
 * `generate-chapter` here would create a second, path-shaped way to do the same
 * thing — and the one that cannot work from a browser.
 *
 * @module host/operation-channel
 */

import { readFileSync } from 'node:fs'

import { sha256Text } from '../lib/hashing.js'
import {
  classifyArgvPathValue,
  projectBoundaryCheck,
  relativePosix,
  resolveAndValidateProjectPath,
} from '../lib/paths.js'

import { AUTHORIZATION_CODES, MutationAuthorizationStore, inputDigestOf } from './mutation-authorization.js'

import { OPERATIONS, operationNames, runOperation } from '../operations.js'

/**
 * Operations the browser may run.
 *
 * **Explicit allow-list, not a deny-list.** Adding an entry is a decision about
 * whether that operation can change the author's work without them seeing a diff
 * first, so the list is grouped by what each group does rather than sorted.
 *
 * @type {Readonly<string[]>}
 */
export const BROWSER_ALLOWED_OPERATIONS = Object.freeze([
  // ---- 只读盘点：不改作品，只报告当前状态 ----
  'phase-plan',           // P0–P6 阶段：当前阶段、待回答问题、缺口
  'validate',             // 结构校验（frontmatter、引用、目录所有权）
  'validate-project',     // 正文项目结构、章节与 memory 连续性
  'audit',                // 结构 / 叙事 / 契约三层审计
  'audit-story-bible',    // 叙事层审计
  'audit-volume',         // 单卷审计
  'verify-sources',       // 来源清单摘要与归档完整性
  'show-unit-chapters',   // 列出单元的章节卡
  'check-presets',        // 预设部署与共享内核加载状态

  // ---- 产出草案：写的是草案包，不是正式正文 ----
  'phase-draft',          // P0–P6 阶段草案包
  'volume-plan',          // 卷弧、单元与章节展开计划
  'volume-draft',         // 卷纲草案包与章节卡批次覆盖
  'context-pack',         // 最小依赖上下文包
  'render-preset',        // 渲染酒馆预设提示词包

  // ---- 变更计划：产出计划，不执行 ----
  'change-plan',          // Story Bible 变更计划（供作者审阅）
  'plan-migration',       // 散落资料归档迁移计划
  'plan-contract-migration', // 契约版本升级计划

  // ---- 执行：会改动作品，需要显式确认（见 WRITE_OPERATIONS） ----
  'apply',                // 执行已确认的 Story Bible 变更计划
  'apply-migration',      // 执行迁移计划
])

/**
 * 每个允许 operation 的**路径参数表**（审计 H04）。
 *
 * ## 为什么必须是显式表
 *
 * 旧校验只有一个 `path.isAbsolute(item)`，它把所有参数当成同一类东西。而"哪些取值会被
 * 命令当作路径解析"是**每个命令自己的事**：`--plan` 是路径，`--now` 是 ISO 时刻（含冒号），
 * `--preset` 是预设名（`findPresetFile` 查表，不是路径）。靠猜有两个方向都错的后果 ——
 * 猜宽了会把合法调用拒掉，猜窄了会漏掉一条 `resolve` 的入口。
 *
 * 表项三部分：
 *
 * - `flags`：该 operation 里**会被当作路径解析**的选项（`--root` 是全局的，见
 *   {@link OPERATION_ROOT_ARGUMENTS}，因此不在这里重复登记）；
 * - `positionals`：会被当作路径解析的位置参数，**按命令声明顺序**；
 * - `nonPathPositionals`：同样是位置参数、但不是路径的那些（当前为空，保留字段是为了
 *   让"每个位置参数都被显式分类"这件事可被测试机械校验，而不是靠人记得）。
 *
 * `tests/operation-argv-windows.test.mjs` 会读每个命令的源码，断言这里的每一项都真实
 * 存在，并且命令声明的每一个位置参数都被分类过。
 *
 * @type {Readonly<Record<string, {flags: readonly string[], positionals: readonly string[], nonPathPositionals: readonly string[]}>>}
 */
export const OPERATION_PATH_ARGUMENTS = Object.freeze({
  // 位置参数 `root` / `story_bible` / `project_root` 是"作品根"，只接受 `.`。
  'phase-plan': { flags: ['--cards-dir'], positionals: ['root'], nonPathPositionals: [] },
  validate: { flags: [], positionals: ['root'], nonPathPositionals: [] },
  'validate-project': { flags: [], positionals: ['project_root'], nonPathPositionals: [] },
  audit: { flags: ['--baseline'], positionals: ['root'], nonPathPositionals: [] },
  'audit-story-bible': { flags: [], positionals: ['root'], nonPathPositionals: [] },
  'audit-volume': { flags: [], positionals: ['root'], nonPathPositionals: [] },
  'verify-sources': { flags: [], positionals: ['story_bible', 'manifest'], nonPathPositionals: [] },
  'show-unit-chapters': { flags: ['--out-dir'], positionals: ['root'], nonPathPositionals: [] },
  'check-presets': { flags: ['--presets-dir'], positionals: [], nonPathPositionals: [] },
  'phase-draft': { flags: ['--cards-dir', '--answers-json'], positionals: ['root'], nonPathPositionals: [] },
  'volume-plan': { flags: [], positionals: ['root'], nonPathPositionals: [] },
  'volume-draft': { flags: ['--answers-json'], positionals: ['root'], nonPathPositionals: [] },
  'context-pack': { flags: [], positionals: ['root'], nonPathPositionals: [] },
  // `--preset` **不在**表里：它是预设名（`resolvePreset(presetsDir, name)`），不是路径。
  'render-preset': {
    flags: ['--project-root', '--presets-dir', '--context', '--out'],
    positionals: ['root'],
    nonPathPositionals: [],
  },
  // `--root` 单独登记：它是 change-plan 声明的选项，同时又是全局角色，
  // 因此既出现在这张表里，也出现在 OPERATION_ROOT_ARGUMENTS 里。
  'change-plan': { flags: ['--root'], positionals: ['plan'], nonPathPositionals: [] },
  // `--story-bible` 是 story-bible 的**目录名**（相对作品根），因此按文件路径判定而不是根。
  'plan-migration': { flags: ['--story-bible'], positionals: ['root'], nonPathPositionals: [] },
  'plan-contract-migration': {
    flags: ['--plan-out', '--plan-in', '--work-copy'],
    positionals: ['root'],
    nonPathPositionals: [],
  },
  apply: { flags: ['--plan'], positionals: ['root'], nonPathPositionals: [] },
  'apply-migration': { flags: [], positionals: ['plan'], nonPathPositionals: [] },
})

/**
 * 角色是"作品根"的参数名（选项与位置参数混在一起）。
 *
 * 这些取值只能是 `.`：命令以作品根为 `cwd`，`. ` 是唯一留在作品内的写法。把它们单独列
 * 出来，是因为"作品根由宿主决定，不由调用方指定"这条规则必须对**位置参数**同样成立 ——
 * 旧校验只查 `--root`，于是 `phase-plan other-work` 这样的位置参数写法绕过了它。
 *
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const OPERATION_ROOT_ARGUMENTS = Object.freeze({
  'phase-plan': ['root'],
  validate: ['root'],
  'validate-project': ['project_root'],
  audit: ['root'],
  'audit-story-bible': ['root'],
  'audit-volume': ['root'],
  'verify-sources': ['story_bible'],
  'show-unit-chapters': ['root'],
  'check-presets': [],
  'phase-draft': ['root'],
  'volume-plan': ['root'],
  'volume-draft': ['root'],
  'context-pack': ['root'],
  'render-preset': ['root', '--project-root'],
  'change-plan': ['--root'],
  'plan-migration': ['root'],
  'plan-contract-migration': ['root'],
  apply: ['root'],
  'apply-migration': [],
})

/**
 * 写目标的选项：解析时的操作标签是 `write`，其余是 `read`。
 *
 * 标签只影响拒绝文案里的措辞（"实际写入" vs "读取来源"），但把它写对是有意义的：
 * 作者看到的句子必须说的是他正在做的事。
 *
 * @type {Readonly<string[]>}
 */
export const OPERATION_WRITE_FLAGS = Object.freeze(['--out', '--out-dir', '--plan-out', '--work-copy'])

/**
 * 表中出现过的全部路径 flag，供覆盖测试与文档使用。
 * @type {Readonly<string[]>}
 */
export const OPERATION_PATH_FLAGS = Object.freeze(
  [...new Set([...Object.values(OPERATION_PATH_ARGUMENTS).flatMap((table) => table.flags), '--root'])].sort(),
)

/**
 * 与命令声明无关、在任何 operation 下都是路径的选项。
 *
 * 只有它们需要在**不知道 operation** 的调用里也被识别（`--flag=value` 的连写形式尤其
 * 容易漏：整条 token 以 `--` 开头，结构判定看不出冒号后面是路径）。审计 H04 点名的
 * 正是这四个。
 *
 * @type {Readonly<string[]>}
 */
export const UNIVERSAL_PATH_FLAGS = Object.freeze(['--root', '--plan', '--plan-in', '--out'])

/**
 * 判定一个**路径型**参数取值，并给出规范化后的相对路径（审计 H04）。
 *
 * 通道侧的策略是显式的：不允许绝对路径、不允许 `..`、检查 ADS。与本地 CLI 的差别只在
 * 这几个开关上，判定实现是 `lib/paths.js` 的同一个函数 —— 所以"什么是危险的 Windows
 * 拼写"只有一处定义。
 *
 * @param {unknown} value - argv 里的取值。
 * @returns {{ok: true, code: null, reason: '', relative: string}|{ok: false, code: string, reason: string, relative: null}} verdict.
 */
export function classifyOperationPathValue(value) {
  return classifyArgvPathValue(value, {
    allowAbsolute: false,
    allowParent: false,
    checkAds: true,
    label: '路径取值',
  })
}

/**
 * 定位 argv 里所有**路径型取值**的位置。
 *
 * 只按 {@link OPERATION_PATH_ARGUMENTS} 与 {@link OPERATION_ROOT_ARGUMENTS} 决定，
 * 不猜：不在表里的取值一律按普通字符串处理，因此 `--now 2026-01-01T00:00:00Z`
 * 不会因为含冒号被当成 ADS。
 *
 * @param {string} operation - operation 名。
 * @param {string[]} argv - 参数列表。
 * @returns {{index: number, inline: string|undefined, flag: string, role: 'root'|'file'}[]} 位置记录。
 */
function pathArgumentIndexes(operation, argv) {
  const table = OPERATION_PATH_ARGUMENTS[operation]
  if (table === undefined) return []
  const rootNames = OPERATION_ROOT_ARGUMENTS[operation] ?? []
  const out = []
  let positionalIndex = 0
  let onlyPositional = false
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (typeof token !== 'string') continue
    if (!onlyPositional && token === '--') {
      onlyPositional = true
      continue
    }
    if (!onlyPositional && token.startsWith('-') && token !== '-') {
      const eq = token.indexOf('=')
      const flagName = eq >= 0 ? token.slice(0, eq) : token
      const inline = eq >= 0 ? token.slice(eq + 1) : undefined
      const valueIndex = eq >= 0 ? index : index + 1
      if (flagName === '--root') {
        out.push({ index: valueIndex, inline, flag: '--root', role: 'root' })
      } else if (table.flags.includes(flagName)) {
        out.push({ index: valueIndex, inline, flag: flagName, role: 'file' })
      }
      if (eq < 0) index += 1
      continue
    }
    const name = table.positionals[positionalIndex]
    positionalIndex += 1
    if (name === undefined) continue
    out.push({ index, inline: undefined, flag: name, role: rootNames.includes(name) ? 'root' : 'file' })
  }
  return out
}

/**
 * 作品根取值的唯一合法写法。
 * @param {unknown} value - argv 里的取值。
 * @returns {boolean} 是否表示"就是作品根"。
 */
function isRootArgumentValue(value) {
  return value === '.' || value === './' || value === '.\\'
}

/**
 * 作品根取值不合法时的说明。
 * @param {string} name - 选项名或位置参数名。
 * @param {unknown} value - 实际取值。
 * @returns {string} 中文说明。
 */
function rootArgumentReason(name, value) {
  const subject = name.startsWith('--') ? name : `位置参数 ${name}`
  return `${subject} 只能是 "."（实际 ${String(value)}）；作品根由宿主决定，不由调用方指定`
}

/**
 * Validate one argument list.
 *
 * The work root is **not** accepted from the caller: `cwd` is pinned to it, and a
 * `--root` naming anything but `.` is refused, because the commands resolve `--root`
 * against `cwd` and `.` is the only value that stays inside the bound work.
 *
 * ## Two passes, and why both are needed (audit H04)
 *
 * 1. **Every token** gets the structural refusal: NUL, `..`, and the Windows
 *    spellings that name something other than a plain relative path — drive-relative
 *    (`C:foo`, which `path.isAbsolute` says is *not* absolute while `path.win32.resolve`
 *    turns it into `C:\foo`), UNC, extended-length, and absolute paths in either
 *    flavour. These are refused wherever they appear, because no argument in this
 *    channel legitimately carries them.
 * 2. **Path-typed values** additionally get the ADS rule (`name:stream`) and the
 *    role rule (a root value must be `.`). Those two cannot be applied to every token:
 *    `--now 2026-01-01T00:00:00Z` contains a colon and `--var KEY=…` may too, and
 *    refusing a legitimate ISO timestamp would be a self-inflicted denial of service.
 *
 * Passing `options.operation` enables pass 2. Without it the function is the pure
 * structural check it always was, which is what keeps its existing callers and tests
 * meaningful.
 *
 * @param {string[]} argv - the arguments the caller sent.
 * @param {{operation?: string}} [options] - the operation, when the caller knows it.
 * @returns {{ok: boolean, reason: string}} the verdict.
 */
export function validateOperationArgv(argv, options = {}) {
  if (!Array.isArray(argv)) return { ok: false, reason: 'argv 必须是字符串数组' }
  for (const item of argv) {
    if (typeof item !== 'string') return { ok: false, reason: 'argv 只能包含字符串' }
    if (item.includes('\u0000')) return { ok: false, reason: 'argv 含 NUL 字节' }
    if (item.includes('..')) {
      // `..` in any position: a command that resolves it would leave the work.
      return { ok: false, reason: `argv 含向上跳转片段：${item}` }
    }
    const structural = classifyArgvPathValue(item, { allowAbsolute: false, allowParent: true, checkAds: false })
    if (structural.ok !== true) return { ok: false, reason: `${structural.reason}：${item}` }
  }
  const operation = typeof options.operation === 'string' ? options.operation : ''
  const indexes = pathArgumentIndexes(operation, argv)
  for (const entry of indexes) {
    const value = entry.inline !== undefined ? entry.inline : argv[entry.index]
    if (entry.role === 'root') {
      if (!isRootArgumentValue(value)) return { ok: false, reason: rootArgumentReason(entry.flag, value) }
      continue
    }
    const verdict = classifyOperationPathValue(value)
    if (verdict.ok !== true) return { ok: false, reason: `${verdict.reason}（${entry.flag}）：${String(value)}` }
  }
  // 不知道 operation 时（旧的单参调用）仍然执行两条与命令声明无关的规则：
  // `--root` 只能是 `.`，以及 `--flag=value` 连写形式下四个通用路径 flag 的取值判定。
  if (indexes.length === 0) {
    for (let index = 0; index < argv.length; index += 1) {
      const token = argv[index]
      const inline = /^(--[A-Za-z][\w-]*)=(.*)$/su.exec(token)
      if (inline !== null && UNIVERSAL_PATH_FLAGS.includes(inline[1])) {
        if (inline[1] === '--root') {
          if (!isRootArgumentValue(inline[2])) return { ok: false, reason: rootArgumentReason('--root', inline[2]) }
        } else {
          const verdict = classifyOperationPathValue(inline[2])
          if (verdict.ok !== true) return { ok: false, reason: `${verdict.reason}（${inline[1]}）：${inline[2]}` }
        }
        continue
      }
      if (token !== '--root') continue
      const value = argv[index + 1]
      if (!isRootArgumentValue(value)) return { ok: false, reason: rootArgumentReason('--root', value) }
    }
  }
  return { ok: true, reason: '' }
}

/**
 * 把一次调用的 argv 规范化成**唯一一种拼写**（审计 H04）。
 *
 * ## 为什么规范化必须在三阶段之前发生
 *
 * 预览签发授权时算的是 `inputDigestOf({operation, argv})` 与 `baselineDigestOf(root, argv)`，
 * 提交时重算同一对摘要。如果两边各自 `resolve`，那么"预览读到 `C:\foo`、执行读到
 * `<root>\foo`"这种差别在摘要里根本看不见 —— 授权绑定的是一份作者没审过的内容。
 * 因此：**规范化一次，三阶段共用同一个 argv**，摘要算的是规范化后的结果，
 * 执行用的也是它。
 *
 * 规范化同时把 `./ok.json` 收敛成 `ok.json`，并让已存在文件用盘上的真实大小写
 * （`resolveAndValidateProjectPath` 的 canonical 行为），所以"同一个目标两种拼写"
 * 在授权摘要层面也不再是两件事。
 *
 * @param {string} root - 作品根目录（命令的 `cwd`）。
 * @param {string} operation - operation 名。
 * @param {string[]} argv - 调用方给的参数。
 * @returns {{ok: true, code: null, reason: '', argv: string[], paths: {index: number, flag: string, relative: string}[]}
 *   |{ok: false, code: string, reason: string, argv: string[], paths: never[]}} 结果。
 */
export function normalizeOperationArgv(root, operation, argv) {
  const check = validateOperationArgv(argv, { operation })
  if (check.ok !== true) return { ok: false, code: 'ARGV_REJECTED', reason: check.reason, argv: [], paths: [] }
  const next = [...argv]
  const paths = []
  for (const entry of pathArgumentIndexes(operation, argv)) {
    const raw = entry.inline !== undefined ? entry.inline : argv[entry.index]
    if (entry.role === 'root') {
      next[entry.index] = entry.inline !== undefined ? `${entry.flag}=.` : '.'
      continue
    }
    const classified = classifyOperationPathValue(raw)
    if (classified.ok !== true) {
      return { ok: false, code: 'ARGV_REJECTED', reason: `${classified.reason}（${entry.flag}）：${String(raw)}`, argv: [], paths: [] }
    }
    const label = OPERATION_WRITE_FLAGS.includes(entry.flag) ? 'write' : 'read'
    // 所有路径型参数统一走同一个边界函数：包含性、reparse、canonical 大小写都在里面，
    // 因此 digest helper 与实际执行不可能得出不同的答案。
    const resolved = resolveAndValidateProjectPath(root, classified.relative, label)
    if (resolved.ok !== true) {
      return { ok: false, code: 'ARGV_REJECTED', reason: `${resolved.reason}（${entry.flag}）`, argv: [], paths: [] }
    }
    const relative = relativePosix(/** @type {string} */ (resolved.absolute), root)
    next[entry.index] = entry.inline !== undefined ? `${entry.flag}=${relative}` : relative
    paths.push({ index: entry.index, flag: entry.flag, relative })
  }
  return { ok: true, code: null, reason: '', argv: next, paths }
}

/**
 * 复核作品根当前是否仍然可信（审计 H03/H06）。
 *
 * 预览与执行都要过这一关：绑定之后根可以被换成 junction，而 `cwd` 是字符串 ——
 * 只检查"路径还在不在"看不出目标已经被替换。
 *
 * @param {string} root - 作品根目录。
 * @returns {{ok: true, root: string}|{ok: false, code: string, reason: string}} verdict。
 */
function trustedRoot(root) {
  const boundary = projectBoundaryCheck(root)
  if (boundary.ok !== true) return boundary
  return { ok: true, code: null, reason: '', root: boundary.root }
}

/**
 * Operations that **change the work**.
 *
 * These run only with `confirm: true`. The split is not about danger in the
 * abstract: it is that the design document's §5 flow is propose → review → apply,
 * and a write reachable from one click skips the middle step.
 *
 * @type {Readonly<string[]>}
 */
export const WRITE_OPERATIONS = Object.freeze([
  'apply',                // 执行已确认的 Story Bible 变更计划
  'apply-migration',      // 执行迁移计划
])

/**
 * Operations that are declared but deliberately **not** offered to the browser,
 * with the reason. Kept as data so the reason travels with the decision.
 *
 * Each reason answers **why not**, not "what it does" — the operation's own summary
 * already says what it does, and a reason that restates it is not a decision. The
 * recurring shape is "this writes, and the interface has no way to show the author
 * what it would write first".
 *
 * @type {Readonly<Record<string, string>>}
 */
export const BROWSER_EXCLUDED_OPERATIONS = Object.freeze({
  'generate-chapter': 'generate 子命令要求 --request / --design 是文件路径，而浏览器无法写文件给宿主读；生成改走 generateDraft Remote（对象入参），不在本通道提供第二条路径',
  bootstrap: '会一次性创建整个 story-bible 骨架，而界面还没有"先出计划、作者确认、再执行"的两步流程；放开等于让一次点击决定作品结构',
  'source-manifest': '会写入来源清单，而界面无法先展示"这份清单会变成什么样"；写盘前的差异预览是放开它的前置条件',
  'import-cards': '会批量写入角色对象；导入结果取决于外部文件内容，界面必须先能展示导入预览与冲突，否则作者是在盲签',
  'volume-characters': '会写入分卷角色清单与立绘工作项；立绘工作项的核验流程尚未有界面，先写会让"待核验"堆积成看不见的债',
  'promote-cards': '会把副卡提升为正式设定，属于改变事实权威层级的操作；界面必须先展示提升前后的引用变化',
  'sync-cards': '会按当前卷重写分卷副卡清单，可能删除已不在清单里的条目；界面必须先展示将要移除的条目',
  illustrations: '会写立绘工作项与核验记录，而"生成成功不等于核验通过"这条规则还没有界面承载；先写会让未核验的图看起来已就绪',
  'export-cards': '会往作品目录写导出文件；导出应当是"把内容回传给浏览器下载"，而不是在作品里留副本，方向本身就与设计不符',
  handoff: '会签发卷交接凭据。签发是一次授权行为，需要作者明确按下并看到被签的内容；界面尚无该确认页',
  innovation: '创新会话产出候选方案，而界面还没有方案对比视图；跑完却看不到结果等于没跑',
  'joint-selfcheck': '设定侧联合自检产出报告，而界面还没有承载该报告的视图；报告无处可看时，运行它只会产生无人阅读的输出',
  'init-memory': '会创建写作记忆骨架，而设计明确要求作者理解"空骨架不代表故事事件已经发生"；该说明尚未有界面承载',
  'volume-end-state': '会往作品目录写卷末状态导出文件；与 export-cards 同因，导出应回传而非落盘',
  'illustration-tags': '会写立绘 tags 工作项，而 tags 的审阅流程尚未有界面；写进去无人审等于无效工作项',
  'openai-generator': '仅供显式兼容性 job 适配器调用；它直连模型端点且不具备作品租约、统一上下文、预算、取消或提交语义，浏览器触发会绕过这些约束',
})

/**
 * Whether an operation may be run from the browser at all.
 *
 * @param {string} name - the operation name.
 * @returns {{allowed: boolean, write: boolean, reason: string}} the verdict.
 */
export function operationPolicy(name) {
  if (typeof name !== 'string' || name === '') {
    return { allowed: false, write: false, reason: '缺少操作名' }
  }
  if (!Object.prototype.hasOwnProperty.call(OPERATIONS, name)) {
    return { allowed: false, write: false, reason: `未知操作：${name}` }
  }
  const excluded = BROWSER_EXCLUDED_OPERATIONS[name]
  if (excluded !== undefined) {
    return { allowed: false, write: false, reason: `该操作不对浏览器开放：${excluded}` }
  }
  if (!BROWSER_ALLOWED_OPERATIONS.includes(name)) {
    // Declared, not excluded by name, and not allow-listed: an oversight rather
    // than a decision. Say so instead of letting it look like a policy.
    return {
      allowed: false,
      write: false,
      reason: `该操作既未列入白名单也未登记排除理由，属于遗漏：${name}。`
        + '请在 BROWSER_ALLOWED_OPERATIONS 或 BROWSER_EXCLUDED_OPERATIONS 中作出决定。',
    }
  }
  return { allowed: true, write: WRITE_OPERATIONS.includes(name), reason: '' }
}

/**
 * Run one operation on behalf of the browser.
 *
 * @param {object} request - `{ root, sessionId, operation, argv, confirm, authorization }`.
 * @param {object} [deps] - `{ projectId }` — the Host-resolved project identity. Supplied
 *   by the caller rather than derived here, because the runtime layer must not reach
 *   back into the host layer to find out what project a root is.
 * @returns {Promise<{ok: boolean, code: string, reason: string, operation: string, stdout: string, stderr: string, data: unknown, durationMs: number}>} the outcome.
 */
export async function runBrowserOperation(request, deps = {}) {
  const started = Date.now()
  const operation = typeof request?.operation === 'string' ? request.operation : ''
  const base = {
    ok: false, code: '', reason: '', operation,
    stdout: '', stderr: '', data: null, durationMs: 0,
  }
  const root = typeof request?.root === 'string' ? request.root : ''
  if (root === '') return { ...base, code: 'ROOT_REQUIRED', reason: '缺少作品根目录' }

  const policy = operationPolicy(operation)
  if (!policy.allowed) {
    return {
      ...base,
      code: 'OPERATION_NOT_ALLOWED',
      reason: policy.reason,
      // The available set travels with the refusal so the caller can correct itself
      // without a second round trip, and so a UI can render the real choices.
      data: { available: [...BROWSER_ALLOWED_OPERATIONS] },
    }
  }
  const rawArgv = Array.isArray(request?.argv) ? request.argv : []
  const normalized = normalizeOperationArgv(root, operation, rawArgv)
  if (normalized.ok !== true) return { ...base, code: 'ARGV_REJECTED', reason: normalized.reason }
  // 规范化后的 argv 是**唯一**一份：授权摘要、基线摘要与实际执行都用它，
  // 因此"预览成功、执行越界"在输入不变时不可能发生（审计 H04 第 4 条）。
  const argv = normalized.argv

  if (policy.write && request?.confirm !== true) {
    return {
      ...base,
      code: 'CONFIRM_REQUIRED',
      reason: `该操作会改动作品（${operation}），需要显式确认后才执行`,
      data: { write: true },
    }
  }

  // 执行前的根复核：绑定之后根可以被换成 junction，而 `cwd` 只是一个字符串。
  // 放在确认之后、授权消费之前 —— 拒绝不能烧掉作者已经拿到的牌，但越界的执行
  // 也绝不能开始（审计 H03/H06 验收："operation 与全部写操作都拒绝"）。
  const boundary = trustedRoot(root)
  if (boundary.ok !== true) {
    return { ...base, code: 'ROOT_REJECTED', reason: boundary.reason, data: { boundaryCode: boundary.code, write: policy.write } }
  }

  if (policy.write) {
    // The fourth gate. `confirm` above only says an interface asked for this; the
    // token is what says the Host approved **this exact input**.
    const authorized = authorizeWrite({
      root: boundary.root,
      projectId: String(deps?.projectId ?? ''),
      sessionId: typeof request?.sessionId === 'string' ? request.sessionId : '',
      operation,
      argv,
      token: request?.authorization?.token,
    })
    if (authorized.ok !== true) {
      return { ...base, code: authorized.code, reason: authorized.reason, data: { write: true, authorizationRequired: true } }
    }
  }

  let result
  try {
    // `cwd` is the work root and is **not** taken from the caller. Every path the
    // command resolves is therefore relative to the bound work.
    result = await runOperation(operation, argv, { cwd: boundary.root })
  } catch (error) {
    return { ...base, code: 'OPERATION_THREW', reason: String(error?.message ?? error), durationMs: Date.now() - started }
  }
  return {
    ok: result.ok === true,
    code: result.code ?? '',
    reason: result.reason ?? (result.ok === true ? '' : (result.stderr ?? '').trim()),
    operation,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    data: result.data ?? null,
    durationMs: Date.now() - started,
  }
}

/**
 * 校验并消费一次写授权（审计 B10）。
 *
 * 基线摘要取 argv 里 `--plan` / `--plan-in` 指向的**计划文件内容**：那正是作者审阅过的
 * 东西，也是"批准之后计划被换掉"要防的对象。没有计划文件的写操作（例如
 * `render-preset --out`）基线为空串，授权仍然绑定参数摘要与一次性语义。
 *
 * @param {object} input - 授权输入。
 * @param {string} input.root - 作品根目录。
 * @param {string} input.projectId - 作品 id。
 * @param {string} input.sessionId - 会话 id。
 * @param {string} input.operation - 操作名。
 * @param {string[]} input.argv - 规范化前的 argv。
 * @param {string|undefined} input.token - 调用方带来的 token。
 * @returns {{ok: true, authorization: object}|{ok: false, code: string, reason: string}} 结果。
 */
function authorizeWrite(input) {
  if (typeof input.token !== 'string' || input.token === '') {
    return {
      ok: false,
      code: AUTHORIZATION_CODES.TOKEN_REQUIRED,
      reason: `写操作 ${input.operation} 需要一次性授权：请先预览（previewOperation）拿到 token；`
        + '`confirm: true` 只表达界面意图，不构成授权',
    }
  }
  if (input.sessionId === '') {
    return {
      ok: false,
      code: AUTHORIZATION_CODES.SCOPE_MISMATCH,
      reason: '写操作必须带 sessionId：授权绑定到具体的会话',
    }
  }
  const store = new MutationAuthorizationStore(input.root)
  return store.consume({
    token: input.token,
    sessionId: input.sessionId,
    projectId: input.projectId,
    operation: input.operation,
    inputDigest: inputDigestOf({ operation: input.operation, argv: input.argv }),
    baseDigest: baselineDigestOf(input.root, input.argv),
  })
}

/**
 * 预览一次写操作，并签发它的一次性授权（审计 B10）。
 *
 * 这是"发牌"的那一半：Host 只在**完整的、可审阅的输入**上签发 token。读操作不需要授权，
 * 因此这里对它们只返回"无需授权"，不签发任何东西 —— 签发一张用不上的牌会让"牌的存在"
 * 失去意义。
 *
 * 预览**不执行**操作，也不改动作品：它做的是运行同一个通道的前三道门（白名单、argv 卫生、
 * 写判定），把规范化输入摘要与基线摘要算出来，然后签发。因此"预览成功"与"提交会通过"
 * 在输入不变时是同一件事。
 *
 * @param {object} request - `{ root, sessionId, operation, argv }`。
 * @param {object} [deps] - `{ projectId }`。
 * @returns {object} `{ ok, code, reason, write, token, expiresAt, inputDigest, baseDigest, plan }`。
 */
export function previewBrowserOperation(request, deps = {}) {
  const operation = typeof request?.operation === 'string' ? request.operation : ''
  const base = {
    ok: false, code: '', reason: '', operation,
    write: false, token: '', expiresAt: '', inputDigest: '', baseDigest: '', plan: null,
  }
  const root = typeof request?.root === 'string' ? request.root : ''
  if (root === '') return { ...base, code: 'ROOT_REQUIRED', reason: '缺少作品根目录' }

  const policy = operationPolicy(operation)
  if (!policy.allowed) {
    return { ...base, code: 'OPERATION_NOT_ALLOWED', reason: policy.reason, data: { available: [...BROWSER_ALLOWED_OPERATIONS] } }
  }
  const rawArgv = Array.isArray(request?.argv) ? request.argv : []
  const normalized = normalizeOperationArgv(root, operation, rawArgv)
  if (normalized.ok !== true) return { ...base, code: 'ARGV_REJECTED', reason: normalized.reason }
  const argv = normalized.argv

  // 预览同样复核作品根：签发授权的前提是"这次要动的就是绑定的那个目录"。
  // 少了这一关，预览会在一份已经被换掉的目标上算摘要并签发，而执行侧再拒绝 ——
  // 那正是"预览成功、执行越界"的一半（审计 H04 第 4 条）。
  const boundary = trustedRoot(root)
  if (boundary.ok !== true) {
    return { ...base, code: 'ROOT_REJECTED', reason: boundary.reason, data: { boundaryCode: boundary.code } }
  }

  if (!policy.write) {
    return { ...base, ok: true, write: false, reason: '只读操作不需要授权，直接运行即可' }
  }

  const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
  if (sessionId === '') {
    return { ...base, code: AUTHORIZATION_CODES.SCOPE_MISMATCH, reason: '写操作必须带 sessionId：授权绑定到具体的会话' }
  }
  const inputDigest = inputDigestOf({ operation, argv })
  const baseDigest = baselineDigestOf(boundary.root, argv)
  const store = new MutationAuthorizationStore(boundary.root)
  const issued = store.issue({
    sessionId,
    projectId: String(deps?.projectId ?? ''),
    operation,
    inputDigest,
    baseDigest,
  })
  if (issued.ok !== true) return { ...base, code: issued.code, reason: issued.reason }
  return {
    ...base,
    ok: true,
    write: true,
    token: issued.token,
    expiresAt: issued.expiresAt,
    inputDigest,
    baseDigest,
    // 作者要审阅的东西：计划文件本身。读不出来不是失败（有些写操作没有计划文件），
    // 但要说清楚"这次没有可审阅的计划"，而不是让界面显示一个空的成功。
    plan: readPlanFile(boundary.root, argv),
  }
}

/**
 * 读一份 argv 里指向的计划文件（`--plan` / `--plan-in` 的取值）。
 *
 * 边界与摘要助手共用：两者都经由 {@link resolveAndValidateProjectPath}，
 * 因此"预览读的是哪一份、授权摘要算的是哪一份、执行读的是哪一份"是同一个答案。
 *
 * @param {string} root - 作品根目录（命令的 cwd）。
 * @param {unknown} value - argv 里的路径取值。
 * @returns {{absolute: string}|null} 解析结果，越界或不可读时为 `null`。
 */
function planFileTarget(root, value) {
  if (typeof value !== 'string' || value === '') return null
  const resolved = resolveAndValidateProjectPath(root, value.replace(/\\/g, '/'), 'read')
  if (resolved.ok !== true) return null
  return { absolute: /** @type {string} */ (resolved.absolute) }
}

/**
 * 计划文件（若有）的内容摘要。
 *
 * @param {string} root - 作品根目录（命令的 cwd）。
 * @param {string[]} argv - **规范化后**的 argv。
 * @returns {string} 摘要；没有计划文件时为 `''`。
 */
export function baselineDigestOf(root, argv) {
  const list = Array.isArray(argv) ? argv.map((item) => String(item)) : []
  for (const flag of ['--plan', '--plan-in']) {
    for (let index = 0; index < list.length; index += 1) {
      let value = null
      if (list[index] === flag) value = list[index + 1] ?? null
      else if (list[index].startsWith(`${flag}=`)) value = list[index].slice(flag.length + 1)
      if (typeof value !== 'string' || value === '') continue
      const target = planFileTarget(root, value)
      if (target === null) {
        // 越界或读不到：基线摘要为 `''`，而任何"批准时读到过"的授权都带非空摘要，
        // 于是必然不匹配 —— 这是正确的方向（拒绝而不是放行）。
        return ''
      }
      try {
        return sha256Text(readFileSync(target.absolute, 'utf8'))
      } catch {
        return ''
      }
    }
  }
  return ''
}

/**
 * 读一份计划文件供作者审阅。
 *
 * @param {string} root - 作品根目录。
 * @param {string[]} argv - **规范化后**的 argv。
 * @returns {{path: string, bytes: number, parsed: unknown}|null} 计划；没有计划文件或读不出来时 `null`。
 */
function readPlanFile(root, argv) {
  const list = Array.isArray(argv) ? argv.map((item) => String(item)) : []
  for (const flag of ['--plan', '--plan-in']) {
    for (let index = 0; index < list.length; index += 1) {
      let value = null
      if (list[index] === flag) value = list[index + 1] ?? null
      else if (list[index].startsWith(`${flag}=`)) value = list[index].slice(flag.length + 1)
      if (typeof value !== 'string' || value === '') continue
      const target = planFileTarget(root, value)
      if (target === null) return null
      try {
        const text = readFileSync(target.absolute, 'utf8')
        let parsed = null
        try {
          parsed = JSON.parse(text)
        } catch {
          // 不是 JSON 也照样把路径与字节数交出去：作者至少能看到"审的是什么"。
          parsed = null
        }
        return { path: value, bytes: Buffer.byteLength(text, 'utf8'), parsed }
      } catch {
        return null
      }
    }
  }
  return null
}

/**
 * Describe the browser's operation surface, for the interface to render.
 *
 * @returns {{allowed: {name: string, summary: string, write: boolean}[], excluded: {name: string, reason: string}[]}} the surface.
 */
export function describeOperationSurface() {
  const allowed = BROWSER_ALLOWED_OPERATIONS.map((name) => ({
    name,
    summary: OPERATIONS[name]?.summary ?? '',
    write: WRITE_OPERATIONS.includes(name),
  }))
  const excluded = Object.entries(BROWSER_EXCLUDED_OPERATIONS).map(([name, reason]) => ({ name, reason }))
  return { allowed, excluded }
}

/**
 * Check the three tables against each other and against the operation layer.
 *
 * The three tables are hand-maintained, which is the shape this codebase treats as
 * a defect (ADR-008): a second declaration drifts from the first. So the drift is
 * made mechanical rather than left to review:
 *
 * - every declared operation is either allow-listed or excluded **with a reason** —
 *   an operation that is neither is an oversight, not a policy;
 * - no table names an operation that does not exist — a stale entry is a decision
 *   about something that is gone;
 * - every write operation is allow-listed — otherwise "requires confirmation" is a
 *   rule about an operation nobody can reach.
 *
 * @returns {{ok: boolean, problems: string[]}} the verdict.
 */
export function checkOperationTables() {
  const declared = operationNames()
  const problems = []
  for (const name of declared) {
    const allowed = BROWSER_ALLOWED_OPERATIONS.includes(name)
    const excluded = Object.prototype.hasOwnProperty.call(BROWSER_EXCLUDED_OPERATIONS, name)
    if (!allowed && !excluded) problems.push(`未作决定：${name} 既不在白名单也没有排除理由`)
    if (allowed && excluded) problems.push(`重复决定：${name} 同时在白名单与排除表里`)
  }
  for (const name of [...BROWSER_ALLOWED_OPERATIONS, ...Object.keys(BROWSER_EXCLUDED_OPERATIONS)]) {
    if (!declared.includes(name)) problems.push(`登记了不存在的操作：${name}`)
  }
  for (const name of WRITE_OPERATIONS) {
    if (!BROWSER_ALLOWED_OPERATIONS.includes(name)) problems.push(`写操作未列入白名单：${name}（"需要确认"会变成对不可达操作的规则）`)
  }
  return { ok: problems.length === 0, problems }
}

/**
 * Every operation the layer declares, for the wiring check.
 * @returns {string[]} the names.
 */
export function declaredOperations() {
  return operationNames()
}
