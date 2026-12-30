/**
 * Path-boundary and Windows reparse-point checks.
 *
 * Every path entry point in both plugins goes through
 * {@link resolveAndValidateProjectPath} so the planner, the plan validator, the
 * pre-execution recheck, and the writers cannot drift apart. The rules, in the
 * order they are applied, are: structure (normalized relative path only), then
 * reparse points component by component from the project root, then containment
 * of the resolved parent directory.
 *
 * @module lib/paths
 */

import {
  existsSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { resolve, win32 as winPath, posix as posixPath } from 'node:path'
import { randomUUID } from 'node:crypto'
import { NovelError, PATH_ESCAPE, PATH_INVALID, PATH_OUTSIDE_ROOT, PATH_REPARSE } from './errors.js'

/** Operation name → Chinese label. Diagnostics carry it so the author knows which step refused. */
export const OPERATION_LABELS = Object.freeze({
  plan: '生成变更计划',
  validate: '校验变更计划',
  execute: '执行前核对',
  write: '实际写入',
  read: '读取来源',
})

/**
 * Whether a resolved path stays inside a root.
 * @param {string} candidate - path to test.
 * @param {string} root - containing directory.
 * @returns {boolean} true when `candidate` is inside `root`.
 */
export function resolveInside(candidate, root) {
  return isInside(resolve(candidate), resolve(root))
}

/**
 * Whether `left` is `right` or nested inside it.
 * @param {string} left - candidate path.
 * @param {string} right - boundary path.
 * @returns {boolean} whether `left` is inside `right`.
 */
function isInside(left, right) {
  const relative = winPath.relative(right, left)
  if (relative === '') return true
  if (winPath.isAbsolute(relative)) return false
  return relative.split(winPath.sep)[0] !== '..'
}

/**
 * Whether the path itself is a symbolic link, junction, or reparse point.
 *
 * A single `lstat` covers all three: on Windows a junction and a directory
 * symlink both carry `FILE_ATTRIBUTE_REPARSE_POINT`, and `lstat` reports the
 * link rather than following it.
 * @param {string} candidate - path to inspect.
 * @returns {boolean} true when the entry is a link or reparse point.
 */
export function isReparsePoint(candidate) {
  try {
    return lstatSync(candidate).isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * @param {string} candidate - component to probe.
 * @param {Map<string, boolean>|undefined} memo - optional memo table.
 * @returns {boolean} whether the component is a reparse point.
 */
function probe(candidate, memo) {
  if (memo === undefined) return isReparsePoint(candidate)
  const cached = memo.get(candidate)
  if (cached !== undefined) return cached
  const value = isReparsePoint(candidate)
  memo.set(candidate, value)
  return value
}

/**
 * Whether any component between the root and the target is a reparse point.
 *
 * Raw components are walked without resolving links first, because a link in
 * the middle of the path moves the write outside the project root just as a
 * link at the end does.
 * @param {string} candidate - target path.
 * @param {string} root - boundary the walk starts from.
 * @param {{memo?: Map<string, boolean>}} [options] - optional per-traversal memo of
 *   already-probed components; directories are shared across files, so a caller
 *   auditing many files reuses one memo for the whole pass.
 * @returns {boolean} true when the target is outside the root or crosses a link.
 */
export function hasReparseComponent(candidate, root, options = {}) {
  const memo = options.memo
  const absoluteCandidate = winPath.isAbsolute(candidate) ? candidate : winPath.resolve(candidate)
  const absoluteBoundary = winPath.isAbsolute(root) ? root : winPath.resolve(root)
  if (!isInside(absoluteCandidate, absoluteBoundary)) return true
  if (probe(absoluteBoundary, memo)) return true
  const relative = winPath.relative(absoluteBoundary, absoluteCandidate)
  if (relative === '') return false
  let current = absoluteBoundary
  for (const part of relative.split(winPath.sep)) {
    if (part === '') continue
    current = winPath.join(current, part)
    if (probe(current, memo)) return true
  }
  return false
}

/** Windows 保留设备名（不含扩展名，大小写不敏感）。 */
const WIN_DEVICE_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * 在 Win32 上**无法出现在文件名里**的字符。
 *
 * 两类，成因不同、后果相同：
 *
 * - `\u0000`–`\u001f`（C0 控制字符）：NUL 被 Win32 与 Node 双双拒绝
 *   （`ERR_INVALID_ARG_VALUE: ... without null bytes`），其余控制字符被 Node 的
 *   `uv_fs_open` 拒绝（`ENOENT`）；它们在任何界面上都不可见，于是"两个拼写不同、
 *   看起来一样"的路径会同时进入字面量前置条件的比较。
 * - `< > " | ? *`：Win32 的保留字符集（通配与重定向）。NTFS 本身允许，但每一个
 *   Win32 API 都拒绝，Node 的 `open` 同样以 `ENOENT` 失败。
 *
 * 两者的后果是同一条：校验器对**任何写入者都不可能创建**的目标返回 `ok: true`，
 * 于是失败被推迟到真正的写入，以一句作者无从下手的系统错误呈现，而不是在
 * 本该解释它的那道门上报出来。
 */
const WIN_FORBIDDEN = /[\u0000-\u001f<>"|?*]/

/**
 * Whether one path component is unsafe to write through.
 *
 * Six rules, each one a way for the *string* to name something other than the
 * file the containment check resolved to:
 *
 * - empty / `.` / `..` — not a real component, or an escape;
 * - `:` — an NTFS alternate data stream (`a.md:hidden` writes into a hidden
 *   stream beside the visible file, so the content lands on disk while staying
 *   outside every consistency check that reads the main file), and the residue
 *   of a drive-relative path (`C:foo`) that survived the absolute-path tests;
 * - a trailing `.` or space — Win32 silently strips it, so `a.md.` and `a.md`
 *   name the same file while comparing unequal as strings, which is exactly the
 *   drift the literal-key preconditions cannot survive;
 * - a character Win32 cannot put in a file name — see {@link WIN_FORBIDDEN}:
 *   accepting one returns `ok` for a target no writer can ever create;
 * - a reserved device name — `NUL` / `CON` / `AUX` / `COM1` / `LPT1` are DOS
 *   devices in every directory, and their extension is ignored (`NUL.md` is
 *   still the null device). Writing to one discards the content or opens a
 *   console. The stem is stripped of trailing spaces and dots first, because
 *   Win32 does the same before it decides: `CON .md` opens the console exactly
 *   like `CON.md`, while the trailing-space rule above only sees the end of the
 *   whole component and therefore misses it.
 *
 * @param {string} part - one `/`-separated component of the normalized path.
 * @returns {boolean} whether the component must be refused.
 */
function isUnsafeComponent(part) {
  if (part === '' || part === '.' || part === '..') return true
  if (part.includes(':')) return true
  if (/[ .]$/.test(part)) return true
  if (WIN_FORBIDDEN.test(part)) return true
  const stem = part.split('.')[0].replace(/[ .]+$/, '')
  if (WIN_DEVICE_NAMES.test(stem)) return true
  return false
}

/**
 * 目标在盘上的**真实拼写**；目标不存在、拼写已一致或无法解析时返回 `null`。
 *
 * 存在的意义只有一个：大小写。Windows（以及默认配置的 macOS）的文件系统大小写
 * 不敏感，`A.md` 与 `a.md` 是**同一个文件**，而 {@link resolveAndValidateProjectPath}
 * 只用字符串拼接算出绝对路径，于是同一个文件有了两个不同的 `absolute`。这与
 * "尾点被 Win32 静默丢掉"是同一类漂移：字面量前置条件比较的是字符串，而字符串
 * 说有两个目标，文件系统说只有一个 —— 计划里写「新建 `a.md`」时，盘上已有的
 * `A.md` 不会让这条前置条件失败，写入随即覆盖作者已经写好的正文。
 *
 * `realpathSync.native` 走 Win32 的 `GetFinalPathNameByHandle`，返回的正是盘上的
 * 真实大小写（Node 的 JS 版 realpath 不保证这一点）。它同时会解析链接，所以调用
 * 方必须**在** reparse 检查之后调用它，并对返回值重新做一次包含性判断（见调用点）。
 *
 * @param {string} absolute - 已解析的绝对目标路径。
 * @returns {string|null} 规范化后的绝对路径，或 `null` 表示无需改动。
 */
function canonicalExisting(absolute) {
  try {
    if (!existsSync(absolute)) return null
    const canonical = realpathSync.native(absolute)
    return canonical === absolute ? null : canonical
  } catch {
    // 竞态（刚被删除、权限不足）不在这里报错：字符串路径照旧可用，而调用点的
    // 包含性判断仍然守着边界。
    return null
  }
}

/**
 * Accept only normalized, drive-free paths relative to the current root.
 *
 * Every component is judged by {@link isUnsafeComponent} rather than by an
 * equality test against `.` / `..`, so the Windows-only spellings that name
 * something other than a plain file — alternate data streams, reserved device
 * names, trailing dots — are refused as well. A path that reaches a writer has
 * already passed this function, and each of those spellings would put content
 * on disk under a name no consistency check ever looks at.
 *
 * @param {unknown} value - candidate path string.
 * @returns {boolean} whether the value is a safe normalized relative path.
 */
export function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value === '') return false
  const normalized = value.replace(/\\/g, '/')
  // `path.win32.isAbsolute` alone misses drive-relative (`C:foo`) and some
  // UNC/device paths, so each form is rejected explicitly.
  if (winPath.isAbsolute(normalized)) return false
  if (normalized.startsWith('//') || normalized.startsWith('/')) return false
  const folded = normalized.toLowerCase()
  if (folded.startsWith('\\\\?\\') || folded.startsWith('\\\\.\\')) return false
  if (winPath.parse(normalized).root !== '') return false
  return normalized.split('/').every((part) => !isUnsafeComponent(part))
}

/**
 * Whether the path contains a `.` component, including the path being `.`.
 *
 * `path.win32.normalize('./x.md')` collapses the `.` away, so the check reads the
 * raw string: a non-normalized relative path would let one target have two
 * spellings and break literal-key precondition comparison.
 * @param {unknown} value - candidate path.
 * @returns {boolean} whether a `.` component is present.
 */
export function hasDotComponent(value) {
  return String(value).replace(/\\/g, '/').split('/').some((part) => part === '.')
}

/**
 * Reject a root before resolving it, then return its canonical path.
 * @param {string} candidate - candidate root directory.
 * @returns {string} canonical absolute root.
 * @throws {NovelError} with `code: 'PATH_REPARSE'` when the root or a component is a link.
 */
export function ensureSafeRoot(candidate) {
  const anchor = winPath.parse(candidate).root || winPath.dirname(candidate)
  if (isReparsePoint(candidate) || hasReparseComponent(candidate, anchor)) {
    throw new NovelError(PATH_REPARSE, `路径包含符号链接或 Junction：${candidate}`, { path: candidate })
  }
  return resolve(candidate)
}

// ---------------------------------------------------------------------------
// 项目根的 canonical 身份与统一边界助手（H03 / H06）
// ---------------------------------------------------------------------------

/**
 * 绑定与每次读取都要复核的关键子目录。
 *
 * 这四层是投影真正落脚的目录：`story-bible/` 是设定库、`main/` 是正文、`memory/` 是记忆层，
 * `.novel-runtime/` 承载作品自己的运行时状态（一次性授权、分支记录、任务）。任何一个是
 * reparse point，读取就会落到项目之外 —— 而这与"根目录本身是不是链接"是两件独立的事。
 *
 * @type {Readonly<string[]>}
 */
export const PROJECT_CRITICAL_SUBDIRECTORIES = Object.freeze(['story-bible', 'main', 'memory', '.novel-runtime'])

/**
 * 求一个项目根的 **canonical** 路径，并拒绝根或路径组件中的 reparse point。
 *
 * 契约（H03）：
 *
 * 1. 先走 {@link ensureSafeRoot} —— 从盘符根开始逐组件检查，根本身是 junction/symlink
 *    时立刻拒绝，**在**任何 `looksLikeProject` 形状判断之前；
 * 2. 存在的根用 `realpathSync.native` 求盘上的真实拼写（Win32 的
 *    `GetFinalPathNameByHandle`，Node 的 JS 版 realpath 不保证大小写），
 *    调用方必须把**这个**值写进绑定，而不是调用方给的字符串；
 * 3. canonical 结果再查一次 `isReparsePoint`：`ensureSafeRoot` 与 `realpath` 之间
 *    仍有一个窗口，根可以被换成链接，这里失败关闭。
 *
 * 返回结构化结果而不是抛异常：绑定层要把拒绝码原样交给 Remote 调用方，异常会在
 * 界面里变成一句未捕获错误。
 *
 * @param {unknown} candidate - 候选项目根目录。
 * @returns {{ok: true, code: null, reason: '', root: string}|{ok: false, code: string, reason: string, root: null}} verdict.
 */
export function canonicalProjectRoot(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    return { ok: false, code: PATH_INVALID, reason: '作品根目录必须是非空字符串', root: null }
  }
  let resolved
  try {
    resolved = ensureSafeRoot(candidate)
  } catch (error) {
    return {
      ok: false,
      code: error instanceof NovelError ? error.code : PATH_REPARSE,
      reason: error instanceof NovelError ? error.reason : String(error?.message ?? error),
      root: null,
    }
  }
  let canonical = resolved
  try {
    if (existsSync(resolved)) canonical = realpathSync.native(resolved)
  } catch {
    // 解析失败（权限、竞态）时退回已解析的字符串：调用方仍会做存在性与边界检查。
    canonical = resolved
  }
  if (isReparsePoint(canonical)) {
    return {
      ok: false,
      code: PATH_REPARSE,
      reason: `作品根目录经由符号链接/Junction 指向别处：${candidate}`,
      root: null,
    }
  }
  return { ok: true, code: null, reason: '', root: canonical }
}

/**
 * 项目根的完整边界判定：canonical root + 关键子目录不是 reparse point。
 *
 * 这是**唯一**的"这个根现在还可信吗"的判定入口。绑定、每次读取、每次执行都调它，
 * 因此"绑定时检查过"不等于"现在还可信"。
 *
 * @param {unknown} candidate - 候选项目根目录。
 * @param {{subdirectories?: readonly string[]}} [options] - 覆盖要检查的子目录清单。
 * @returns {{ok: true, code: null, reason: '', root: string}|{ok: false, code: string, reason: string, root: null}} verdict.
 */
export function projectBoundaryCheck(candidate, options = {}) {
  const root = canonicalProjectRoot(candidate)
  if (root.ok !== true) return root
  if (!existsSync(root.root)) {
    return { ok: false, code: PATH_INVALID, reason: `作品根目录不存在：${candidate}`, root: null }
  }
  const subdirectories = options.subdirectories ?? PROJECT_CRITICAL_SUBDIRECTORIES
  for (const name of subdirectories) {
    const child = winPath.join(root.root, name)
    if (isReparsePoint(child)) {
      return {
        ok: false,
        code: PATH_REPARSE,
        reason: `项目根的 ${name}/ 是符号链接/Junction：读取会落到项目之外`,
        root: null,
      }
    }
  }
  return { ok: true, code: null, reason: '', root: root.root }
}

/**
 * 项目内路径的**唯一**解析入口：先复核根，再解析根内相对路径。
 *
 * ## 为什么是"每次操作重新 realpath 复核"这一种策略（H06）
 *
 * 审计给出三条可选策略：受控目录句柄、Host 管理的 opaque project id、每次文件操作
 * realpath 复核。这里选第三条，理由是另外两条在本包的结构下都不成立：
 *
 * - **受控句柄**需要在进程生命周期内长期持有打开的目录句柄，并在每次读写时用它做
 *   相对打开。Node 的 `fs` 没有"相对句柄打开"的稳定 API（`openSync` 的 dirfd 语义
 *   只在 `fs.open` 的 numeric fd 上部分可用），而且句柄跨进程、跨重启都不能持久化 ——
 *   绑定存储本身是磁盘上的一份 JSON，句柄活不过一次重启。
 * - **opaque project id** 要求每次调用都只携带 id、由 Host 查表得到根。本包的
 *   Remote 契约（`assets/typert-host.js`）把 `root` 作为 JSON 参数暴露给浏览器，
 *   改成 id 是 Host/客户端协议变更，超出文件系统边界的范围。
 * - **每次复核**代价是一次 `lstat`（根）加若干次 `lstat`（关键子目录与路径分量），
 *   与投影本身要做的 `readdir`/`readFile` 相比可忽略，且它把"绑定时检查过"这个
 *   假设彻底去掉：任何一个调用点单独拿出来看都是安全的。
 *
 * 因此本函数是硬性契约：project-service 的每一个读取与写入都经由它，不允许
 * `join(root, …)` 之后直接 `readdirSync`/`readFileSync`。
 *
 * @param {string|undefined|null} projectRoot - 项目根目录。
 * @param {unknown} relativePath - 项目根内的相对路径。
 * @param {keyof typeof OPERATION_LABELS|string} [operation] - 操作标签键。
 * @param {{mustExist?: boolean, subdirectories?: readonly string[]}} [options] - 透传选项。
 * @returns {{ok: true, code: null, reason: '', root: string, absolute: string, relative: string}
 *   |{ok: false, code: string, reason: string, root: null, absolute: null, relative: null}} verdict.
 */
export function resolveProjectPathWithin(projectRoot, relativePath, operation = 'read', options = {}) {
  const boundary = projectBoundaryCheck(projectRoot, options)
  if (boundary.ok !== true) {
    return { ok: false, code: boundary.code, reason: boundary.reason, root: null, absolute: null, relative: null }
  }
  const report = resolveAndValidateProjectPath(boundary.root, relativePath, operation, options)
  if (report.ok !== true) {
    return { ok: false, code: report.code ?? PATH_INVALID, reason: report.reason, root: boundary.root, absolute: null, relative: null }
  }
  const absolute = /** @type {string} */ (report.absolute)
  return {
    ok: true,
    code: null,
    reason: '',
    root: boundary.root,
    absolute,
    relative: relativePosix(absolute, boundary.root),
  }
}

// ---------------------------------------------------------------------------
// 命令行路径取值：Win32 拼写的唯一判定入口（H04）
// ---------------------------------------------------------------------------

/**
 * argv 中一个路径取值被拒绝时的稳定码。
 *
 * 调用方（operation-channel、commands/cli-run）把它映射成自己的稳定码
 * （通道侧是 `ARGV_REJECTED`），因此"什么是危险的 Windows 路径拼写"只有一处定义。
 */
export const ARGV_PATH_UNSAFE = 'ARGV_PATH_UNSAFE'

/** Win32 驱动器前缀：`C:`、`C:foo`、`C:\x` 全部命中。 */
const DRIVE_PREFIX = /^[A-Za-z]:/

/** 驱动器**绝对**前缀：`C:\x` / `C:/x`。与驱动器相对的区别就是冒号后面有没有分隔符。 */
const DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/

/** 扩展长度前缀（`\\?\`）与设备命名空间前缀（`\\.\`）。 */
const DEVICE_PREFIX = /^[\\/]{2}[?.][\\/]/

/**
 * 判定一个命令行路径取值是否安全，并给出规范化后的相对路径。
 *
 * ## 缺陷本身（H04）
 *
 * 旧校验只拒绝 `..` 与 `path.isAbsolute(item)`。Win32 的 `C:foo` 是**驱动器相对**路径：
 * `path.isAbsolute('C:foo') === false`，但 `path.win32.resolve(root, 'C:foo') === 'C:\\foo'`。
 * 于是它在检查里合法、在解析时落到另一个盘符，而 `baselineDigestOf`、`readPlanFile`
 * 与 `cli-run.resolveArgvPath` 各自调 `resolve`，三处得到同一个越界结果 ——
 * "预览成功、执行越界"因此成立。
 *
 * ## 规则
 *
 * 同时用 `path.win32` 与 `path.posix` 判断，并逐条显式拒绝那些"看起来相对、
 * 解析到别处"的拼写：驱动器前缀、UNC、扩展长度/设备命名空间、NUL、
 * NTFS 备用数据流（`name:stream`）。默认还拒绝绝对路径与 `..`。
 *
 * `allowAbsolute` / `allowParent` / `checkAds` 是给**本地 CLI** 留的显式开关：
 * 终端用户本来就可以指定机器上的任何文件（`--plan C:\work\p.json`、`--plan ../p.json`），
 * 而浏览器通道的信任域不同，它必须留在作品根内。两者共用同一个判定实现，
 * 差别只在这三个开关上，因此不会各自漂移出一套"危险拼写"清单。
 *
 * @param {unknown} value - 命令行里的路径取值。
 * @param {{allowAbsolute?: boolean, allowParent?: boolean, checkAds?: boolean, label?: string}} [options] - 策略开关。
 * @returns {{ok: true, code: null, reason: '', relative: string, absolute: string|null}
 *   |{ok: false, code: string, reason: string, relative: null, absolute: null}} verdict.
 */
export function classifyArgvPathValue(value, options = {}) {
  const allowAbsolute = options.allowAbsolute === true
  const allowParent = options.allowParent === true
  const checkAds = options.checkAds !== false
  const label = typeof options.label === 'string' && options.label !== '' ? options.label : '路径取值'
  const refuse = (reason) => ({ ok: false, code: ARGV_PATH_UNSAFE, reason: `${label}${reason}`, relative: null, absolute: null })

  if (typeof value !== 'string') return refuse('必须是字符串')
  if (value.trim() === '') return refuse('不能为空')
  if (value.includes('\u0000')) return refuse('含 NUL 字节')
  const slashed = value.replace(/\\/g, '/')

  // 以下三条**与信任域无关**，两个调用方都拒绝：它们的字符串形态与"它实际指向什么"
  // 之间没有可以推理的关系，任何一侧接受它们都只是把风险往后挪。
  //
  // 顺序有意义：`\\?\C:\x` 与 `\\.\C:\x` 都以 `\\` 开头，先按设备命名空间拒绝，
  // 否则理由会退化成"UNC 路径"，而真正的问题是它绕过了整条规范化链路。
  if (DEVICE_PREFIX.test(slashed)) {
    return refuse('是扩展长度/设备命名空间路径（\\\\?\\ 或 \\\\.\\）：Win32 会跳过整条路径规范化')
  }
  if (DRIVE_PREFIX.test(value) && !DRIVE_ABSOLUTE.test(value)) {
    return refuse('是驱动器相对路径（C:foo / C:）：Win32 的 path.resolve 会把它解析成**该盘当前目录**下的路径')
  }

  if (!allowAbsolute) {
    if (slashed.startsWith('//')) {
      return refuse('是 UNC 绝对路径（\\\\server\\share）：网络共享不在作品根内')
    }
    if (DRIVE_PREFIX.test(value)) {
      return refuse('是驱动器绝对路径（C:\\x）：命令以作品根为 cwd，只接受根内相对路径')
    }
    if (winPath.isAbsolute(value) || posixPath.isAbsolute(slashed) || winPath.parse(value).root !== '') {
      return refuse('是绝对路径')
    }
  }
  const parts = slashed.split('/')
  if (!allowParent && parts.some((part) => part === '..')) {
    return refuse('含向上跳转片段（..）')
  }
  // 备用数据流只可能在**分量内部**出现，而盘符前缀本身自带一个冒号：先在 ADS 判定前
  // 剥掉它，否则本地 CLI 的合法绝对路径（`C:\work\plan.json`）会被误判成 `C:` 流。
  const adsBody = slashed.replace(DRIVE_PREFIX, '')
  if (checkAds && adsBody.split('/').some((part) => part.includes(':'))) {
    return refuse('含备用数据流（ADS）写法 name:stream：内容会写进主文件之外的隐藏流')
  }

  const normalized = normalizeRelativeArgvPath(slashed)
  if (allowAbsolute && (winPath.isAbsolute(value) || posixPath.isAbsolute(slashed))) {
    return { ok: true, code: null, reason: '', relative: normalized, absolute: value }
  }
  return { ok: true, code: null, reason: '', relative: normalized, absolute: null }
}

/**
 * 把一个已经通过结构判定的路径取值规范化成项目根相对的 POSIX 拼写。
 *
 * 只做"同一个目标只有一种拼写"这一件事：反斜杠统一成 `/`、去掉前导 `./`、
 * 去掉尾部分隔符。不做 `..` 折叠 —— 含 `..` 的取值在默认策略下已经被拒绝，
 * 而在本地 CLI 策略下交给 `path.resolve` 处理。
 *
 * @param {string} slashed - 已把反斜杠换成 `/` 的取值。
 * @returns {string} 规范化后的相对路径（`.` 表示基准目录本身）。
 */
function normalizeRelativeArgvPath(slashed) {
  let out = slashed
  while (out.startsWith('./')) out = out.slice(2)
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  if (out === '') return '.'
  return out
}

/**
 * 把一个命令行路径取值解析成绝对路径（本地 CLI 与浏览器通道共用的解析器）。
 *
 * 这是包内**唯一**允许把命令行取值变成绝对路径的地方：`commands/cli-run.js` 与
 * `host/operation-channel.js` 都经由它，因此不会出现"三处各自 `resolve`、
 * 三处得到不同答案"的形状（H04）。
 *
 * @param {string} base - 相对取值的基准目录（CLI 是 `cwd`，通道是作品根）。
 * @param {unknown} value - 命令行里的路径取值。
 * @param {{allowAbsolute?: boolean, allowParent?: boolean, checkAds?: boolean, label?: string}} [options] - 策略开关。
 * @returns {{ok: true, code: null, reason: '', absolute: string, relative: string}
 *   |{ok: false, code: string, reason: string, absolute: null, relative: null}} verdict.
 */
export function resolveArgvPathValue(base, value, options = {}) {
  const verdict = classifyArgvPathValue(value, options)
  if (verdict.ok !== true) {
    return { ok: false, code: verdict.code, reason: verdict.reason, absolute: null, relative: null }
  }
  if (verdict.absolute !== null) {
    return { ok: true, code: null, reason: '', absolute: verdict.absolute, relative: verdict.relative }
  }
  const absolute = winPath.resolve(base, verdict.relative.split('/').join(winPath.sep))
  return { ok: true, code: null, reason: '', absolute, relative: verdict.relative }
}

/**
 * POSIX-form relative path of `candidate` inside `root`.
 * @param {string} candidate - target path.
 * @param {string} root - boundary path.
 * @returns {string} relative path with `/` separators.
 */
export function relativePosix(candidate, root) {
  return winPath.relative(root, candidate).split(winPath.sep).join('/')
}

/**
 * POSIX-form relative path, or `undefined` when the target is outside the root.
 * @param {string} candidate - target path.
 * @param {string} root - boundary path.
 * @returns {string|undefined} relative path, or `undefined`.
 */
export function relativePosixOrNone(candidate, root) {
  if (!resolveInside(candidate, root)) return undefined
  return relativePosix(candidate, root)
}

/**
 * @typedef {object} PathValidation
 * @property {boolean} ok - whether the path passed every check performed.
 * @property {string|null} code - stable failure code, or `null` on success.
 * @property {unknown} path - the original caller-supplied value.
 * @property {string|null} absolute - resolved absolute target, or the normalized
 *   relative path when no project root was supplied.
 * @property {string} reason - Chinese explanation, empty on success.
 * @property {boolean} root_required - true when no project root was supplied, so
 *   containment could not be checked.
 * @property {string} operation - operation label key used for diagnostics.
 */

/**
 * Resolve and validate a project-relative path into a safe target.
 *
 * Order is fixed so every caller reaches the same conclusion: structure, then
 * reparse points from the project root down to the target's parent, then
 * containment judged by resolved paths rather than string prefixes.
 * @param {string|undefined|null} projectRoot - absolute project root, or `undefined`
 *   to run structure checks only and report `root_required`.
 * @param {unknown} relativePath - caller-supplied relative path.
 * @param {keyof typeof OPERATION_LABELS|string} [operation] - operation label key.
 * @param {{mustExist?: boolean}} [options] - `mustExist` requires the target to exist.
 * @returns {PathValidation} validation report; `code === null` means no failure.
 */
export function resolveAndValidateProjectPath(projectRoot, relativePath, operation = 'read', options = {}) {
  const label = OPERATION_LABELS[operation] ?? operation
  const hasRoot = projectRoot !== undefined && projectRoot !== null
  /** @type {PathValidation} */
  const report = {
    ok: false,
    code: null,
    path: relativePath,
    absolute: null,
    reason: '',
    root_required: !hasRoot,
    operation,
  }
  if (typeof relativePath !== 'string' || relativePath.trim() === '') {
    return { ...report, code: PATH_INVALID, reason: `${label}：路径必须是非空字符串` }
  }
  const trimmed = relativePath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  // A trailing separator is deliberately accepted: P6a writes the directory-level
  // target `characters/<卷>/`, and rejecting it would kill a legal plan. The
  // separator is removed before the component check so the empty tail component
  // does not read as an escape, while the raw string still decides the code.
  if (trimmed === '') {
    return { ...report, code: PATH_INVALID, reason: `${label}：路径必须指向一个具体目标` }
  }
  if (!isSafeRelativePath(trimmed) || hasDotComponent(relativePath)) {
    return {
      ...report,
      code: PATH_ESCAPE,
      reason: `${label}：路径必须是项目根内的**规范化**相对路径（不得绝对 / 含盘符 / 上跳 / 含 . 分量）：${relativePath}`,
    }
  }
  const normalised = trimmed.replace(/^\/+/, '')
  if (normalised === '' || winPath.parse(normalised).root !== '') {
    return { ...report, code: PATH_INVALID, reason: `${label}：路径必须指向一个具体目标` }
  }
  if (!hasRoot) {
    return { ...report, ok: true, code: null, reason: '', root_required: true, absolute: normalised }
  }
  const rootAbsolute = resolve(String(projectRoot))
  let absolute = winPath.join(rootAbsolute, ...normalised.split('/'))
  report.absolute = absolute
  if (hasReparseComponent(absolute, rootAbsolute)) {
    return {
      ...report,
      code: PATH_REPARSE,
      reason: `${label}：路径经由符号链接/Junction 落到项目根之外：${relativePath}；请先移除该链接或改用真实目录`,
    }
  }
  const parentSegment = winPath.dirname(absolute)
  const parent = resolve(parentSegment === '' ? '.' : parentSegment)
  // Python judged containment with `os.path.commonpath`, which differs from a
  // string prefix test (`C:\root` prefixes `C:\root2`). Walking the resolved
  // parent with `winPath.relative` is the equivalent here; different drives make
  // that result absolute, so the check fails closed.
  if (!isInside(parent, rootAbsolute)) {
    return { ...report, code: PATH_OUTSIDE_ROOT, reason: `${label}：目标父目录不在项目根内：${relativePath}` }
  }
  // 大小写碰撞：`A.md` 与 `a.md` 在大小写不敏感的文件系统上是同一个文件，而字符串
  // 拼接给出两个不同的 `absolute`（见 {@link canonicalExisting}）。目标已存在时改用
  // 盘上的真实拼写，让"一个字面量 = 一个文件"重新成立。它同时解析链接，所以结果必须
  // 再过一次包含性判断：万一在 reparse 检查之后有链接被塞进来，这里会**失败关闭**。
  const canonical = canonicalExisting(absolute)
  if (canonical !== null) {
    if (!isInside(canonical, rootAbsolute)) {
      return { ...report, code: PATH_OUTSIDE_ROOT, reason: `${label}：目标父目录不在项目根内：${relativePath}` }
    }
    absolute = canonical
    report.absolute = canonical
  }
  if (options.mustExist === true && !existsSync(absolute)) {
    return { ...report, code: PATH_INVALID, reason: `${label}：目标不存在：${relativePath}` }
  }
  return { ...report, ok: true, code: null, reason: '', root_required: false, absolute }
}

/**
 * Map a unified path-validation code onto the change-plan gate's stable codes.
 * @param {string|null} code - code from {@link resolveAndValidateProjectPath}.
 * @returns {string} stable plan diagnostic code.
 */
export function planPathIssueCode(code) {
  if (code === PATH_REPARSE) return 'PLAN_PATH_REPARSE'
  if (code === PATH_OUTSIDE_ROOT) return 'PLAN_WRITE_PATH_OUTSIDE_STORY_BIBLE'
  return 'PLAN_PATH_ESCAPE'
}

/**
 * Atomically publish a file after re-running the path validation immediately
 * before the replacement step.
 *
 * Planning, validation, and pre-execution all checked the same path, but a
 * window remains between those checks and the actual replace: the target could
 * be swapped for a reparse point in the meantime. The same validator runs again
 * here rather than a second bespoke check.
 *
 * **Why there is no `unlinkSync(target)` before the rename (audit B27).** The
 * previous implementation deleted the destination and *then* renamed the
 * temporary into place. Those are two syscalls, so a crash, a kill, or a power
 * loss between them left the author with **neither** the old nor the new
 * content: the only two copies of the chapter were gone. `fs.renameSync`
 * already replaces an existing destination atomically on both POSIX
 * (`rename(2)`) and Windows (`MoveFileEx` with `MOVEFILE_REPLACE_EXISTING`), so
 * the delete step bought nothing and cost the whole file. Removing it means the
 * target is only ever observed as either its old bytes or its new bytes.
 *
 * If the rename itself fails — a locked destination on Windows, a destination
 * that turned into a directory — the old content is still in place, the
 * temporary file is cleaned up, and the error is re-thrown. Failing closed on
 * the *old* content is the correct outcome for a prose writer: the author's
 * committed text survives a failed write.
 *
 * The temporary file is fsynced before the rename and the parent directory is
 * fsynced afterwards (best effort: Windows has no directory-fsync), so a
 * crash immediately after a reported success still finds the new bytes on disk
 * rather than an empty file.
 *
 * @param {string|undefined|null} projectRoot - project root the path must stay inside.
 * @param {string} relativePath - project-relative target path.
 * @param {string|Buffer} payload - complete file content.
 * @param {{rename?: (from: string, to: string) => void,
 *   unlink?: (path: string) => void,
 *   exists?: (path: string) => boolean,
 *   syncDir?: (path: string) => void}} [options] - filesystem ports, injectable so a
 *   test can force the rename to fail and prove the old content survives.
 * @returns {string} the written absolute target.
 * @throws {NovelError} when validation fails at any of the three checkpoints.
 */
export function atomicReplaceWithRecheck(projectRoot, relativePath, payload, options = {}) {
  const renamePort = typeof options.rename === 'function' ? options.rename : renameSync
  const unlinkPort = typeof options.unlink === 'function' ? options.unlink : unlinkSync
  const existsPort = typeof options.exists === 'function' ? options.exists : existsSync
  const syncDirPort = typeof options.syncDir === 'function' ? options.syncDir : syncDirectory
  const validation = resolveAndValidateProjectPath(projectRoot, relativePath, 'write')
  if (!validation.ok) throw new NovelError(validation.code, validation.reason)
  const target = /** @type {string} */ (validation.absolute)
  const parentDirectory = winPath.dirname(target)
  mkdirSync(parentDirectory, { recursive: true })
  // Creating directories can introduce new components (a raced-in link), so the
  // check runs again before anything is written.
  const recheck = resolveAndValidateProjectPath(projectRoot, relativePath, 'write')
  if (!recheck.ok) throw new NovelError(recheck.code, recheck.reason)
  // 临时名必须**每次唯一**，不能只用 `pid + 毫秒`（审计 RT-10）：
  // 同一进程在同一毫秒内发起两次替换会算出同一个名字，两个写者于是共用
  // 一个临时文件并互相截断——而那正是这个函数要防的事。配合下面的 `'wx'`
  // （独占创建），万一真的撞名也会**报错**而不是静默覆盖别人的半成品。
  const temporary = `${target}.${process.pid}.${Date.now().toString(36)}.${randomUUID().replace(/-/g, '')}.tmp`
  let descriptor
  try {
    descriptor = openSync(temporary, 'wx')
    writeFileSync(descriptor, payload)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    // Last gate before the swap: the target must still be an ordinary path
    // inside the project root.
    const final = resolveAndValidateProjectPath(projectRoot, relativePath, 'write')
    if (!final.ok) throw new NovelError(final.code, final.reason)
    // One syscall, replacing whatever is there. Never delete first: that is the
    // window this function exists to close.
    renamePort(temporary, target)
    syncDirPort(parentDirectory)
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch {
        // The descriptor is unusable after the failure; the root cause is what matters.
      }
    }
    try {
      if (existsPort(temporary)) unlinkPort(temporary)
    } catch {
      // Cleanup failure must not replace the reported root cause.
    }
    throw error
  }
  return target
}

/**
 * Best-effort `fsync` of a directory, so a rename that was reported as complete
 * survives an immediate crash.
 *
 * Windows cannot open a directory for fsync, and several filesystems refuse it
 * too. A refusal is not a write failure — the file is already in place — so the
 * error is swallowed rather than raised, which is why this is separate from the
 * temp-file fsync above.
 *
 * @param {string} directory - directory to flush.
 * @returns {void}
 */
function syncDirectory(directory) {
  let handle
  try {
    handle = openSync(directory, 'r')
  } catch {
    // Not openable on this platform/filesystem; the rename itself already happened.
    return
  }
  try {
    fsyncSync(handle)
  } catch {
    // Directory fsync is unsupported here; nothing to do.
  } finally {
    try {
      closeSync(handle)
    } catch {
      // Closing a handle that is already gone is not a failure worth reporting.
    }
  }
}

/**
 * Directory parts under story-bible that hold derived artifacts.
 *
 * `export_object_cards` writes `objects.json` plus `cards/<ID>.md`; every
 * scanner, auditor, context pack, and export must skip them from one shared
 * constant, because a per-module exclusion list already drifted once.
 */
export const DERIVED_ROOT_PARTS = Object.freeze(new Set(['_exports']))

/** Migration history area; every scanner, index, export, and recall must exclude it. */
export const MIGRATION_BACKUP_ROOT = '_meta/迁移备份'
/** Migration log area, excluded for the same reason as {@link MIGRATION_BACKUP_ROOT}. */
export const MIGRATION_LOG_DIR = '_meta/迁移日志'

/**
 * Root-level `story-bible` directories that hold **registry and provenance**, not
 * authored setting objects.
 *
 * `_meta` carries the ID registry, entity registry, contract, creation config,
 * illustration record and progress ledger; `_sources` carries the archived
 * author confirmations. Both are read *by* the pipeline, but neither is a
 * world / faction / location / item object, so neither may enter the
 * authoritative setting projection. They stay reachable in the diagnostic view.
 *
 * A per-module exclusion list already drifted once (see
 * {@link DERIVED_ROOT_PARTS}), so this is the single place that decides.
 *
 * @type {ReadonlySet<string>}
 */
export const REGISTRY_ROOT_PARTS = Object.freeze(new Set(['_meta', '_sources']))

/**
 * Whether a path is a **registry or provenance** file rather than an authored
 * setting object.
 *
 * Use this for the authoritative **setting projection** only — the count the
 * main screen shows and the list the setting screen renders. A count that
 * includes `_meta/索引.md` overstates the library, and a list that shows
 * `_sources/作者确认/…` invites the author to edit an archive.
 *
 * **Do not** use this to decide whether a file is *readable*. `_meta/契约.md`
 * declares the library's contract version and `_meta/实体登记表.json` holds
 * identity; the migration, audit and context layers must keep reading them.
 * Those callers want {@link isExcludedHistoryPath}, which is narrower.
 *
 * @param {string} relative - story-bible-relative path.
 * @returns {boolean} true when the path must stay out of the setting projection.
 */
export function isRegistryOrProvenancePath(relative) {
  const parts = String(relative).replace(/\\/g, '/').split('/').filter((part) => part !== '')
  if (parts.length === 0) return false
  return REGISTRY_ROOT_PARTS.has(parts[0])
}

/**
 * Whether a path lies inside a migration-history or derived-artifact area.
 *
 * This is the **scan-exclusion** predicate: these directories hold superseded
 * copies or generated output, and reading them would double-count objects or
 * resurrect a pre-migration state. It deliberately does **not** exclude the rest
 * of `_meta`, because `_meta/契约.md` and `_meta/实体登记表.json` are live
 * inputs for the migration, audit and context layers.
 *
 * @param {string} relative - story-bible-relative path.
 * @returns {boolean} true when the path must be excluded from scans.
 */
export function isExcludedHistoryPath(relative) {
  const parts = String(relative).replace(/\\/g, '/').split('/').filter((part) => part !== '')
  if (parts.length === 0) return false
  if (DERIVED_ROOT_PARTS.has(parts[0])) return true
  const joined = parts.slice(0, 2).join('/')
  if (joined === MIGRATION_BACKUP_ROOT || joined === MIGRATION_LOG_DIR) return true
  return parts.length >= 2 && parts[0] === '_meta' && (parts[1] === '迁移备份' || parts[1] === '迁移日志')
}

/**
 * Whether a path must stay out of the authoritative **setting projection**.
 *
 * Combines both exclusions: registry/provenance roots, plus history and derived
 * areas. This is what `listSettingObjects` and `getSetting` call.
 *
 * @param {string} relative - story-bible-relative path.
 * @returns {boolean} true when the path is not an editable setting object.
 */
export function isNonAuthoritativeSettingPath(relative) {
  return isRegistryOrProvenancePath(relative) || isExcludedHistoryPath(relative)
}

/**
 * Whether a relative path stays inside `storyBibleRoot` **after** both lexical
 * normalisation and reparse-point resolution.
 *
 * `resolveAndValidateProjectPath` guards the *project* root. A setting query
 * needs the stricter rule: the target must be inside `story-bible/`, and no path
 * component may be a symlink or junction that lands outside it. Without the
 * second half, `story-bible/escape/…` reads any file on the machine.
 *
 * @param {string} projectRoot - absolute project root.
 * @param {string} relativePath - caller-supplied path, project-root relative.
 * @param {string} subRoot - required sub-root, e.g. `story-bible`.
 * @param {{mustExist?: boolean}} [options] - `mustExist` requires the target to exist.
 * @returns {{ok: boolean, code: string|null, reason: string, absolute: string|null, relative: string|null}} verdict.
 */
export function resolveInsideSubRoot(projectRoot, relativePath, subRoot, options = {}) {
  // 根目录的复核放在最前（H03/H06）：`story-bible/` 或 `main/` 被换成 junction 之后，
  // 只做包含性判断是看不出来的 —— `hasReparseComponent` 只沿着分量走，
  // 而"根已经不是原来那个目录"这件事必须先被拒绝。
  const boundary = projectBoundaryCheck(projectRoot, options)
  if (boundary.ok !== true) {
    return { ok: false, code: boundary.code, reason: boundary.reason, absolute: null, relative: null }
  }
  const base = resolveAndValidateProjectPath(boundary.root, relativePath, 'read', options)
  if (base.ok !== true) {
    return { ok: false, code: base.code, reason: base.reason, absolute: null, relative: null }
  }
  const subAbsolute = winPath.join(boundary.root, subRoot)
  const absolute = base.absolute
  if (!isInside(absolute, subAbsolute)) {
    return {
      ok: false,
      code: PATH_OUTSIDE_ROOT,
      reason: `目标不在 ${subRoot}/ 内：${relativePath}`,
      absolute: null,
      relative: null,
    }
  }
  // The lexical check above cannot see a junction: `story-bible/escape/x.md`
  // normalises fine and only the resolved parent reveals the escape.
  if (hasReparseComponent(absolute, subAbsolute)) {
    return {
      ok: false,
      code: PATH_REPARSE,
      reason: `路径经由符号链接/Junction 落到 ${subRoot}/ 之外：${relativePath}`,
      absolute: null,
      relative: null,
    }
  }
  const normalised = String(relativePath).replace(/\\/g, '/').replace(/^\/+/, '')
  return { ok: true, code: null, reason: '', absolute, relative: normalised }
}

/** Markers that identify an existing story-bible directory. */
const STORY_BIBLE_MARKERS = Object.freeze(['_meta', '索引.md', '_sources', 'volumes', 'plot'])

/**
 * Whether a directory already looks like a story-bible root.
 * @param {string} candidate - directory to inspect.
 * @returns {boolean} true when any marker exists.
 */
export function looksLikeStoryBible(candidate) {
  try {
    if (!statSync(candidate).isDirectory()) return false
  } catch {
    return false
  }
  return STORY_BIBLE_MARKERS.some((marker) => existsSync(winPath.join(candidate, marker)))
}

/**
 * Resolve a path argument into the story-bible directory.
 *
 * The project convention puts story-bible at `<项目根>/story-bible/`, so callers
 * pass the project root. Passing the story-bible directory itself also works
 * when it carries the story-bible markers.
 * @param {string} candidate - project root or story-bible directory.
 * @returns {string} resolved story-bible directory.
 */
export function resolveStoryBible(candidate) {
  const nested = winPath.join(candidate, 'story-bible')
  try {
    if (statSync(nested).isDirectory()) return nested
  } catch {
    // Not created yet; fall through to the marker check and the conventional path.
  }
  if (looksLikeStoryBible(candidate)) return candidate
  return nested
}
