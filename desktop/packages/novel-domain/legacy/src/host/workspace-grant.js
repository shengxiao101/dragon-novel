/**
 * Host 侧的工作区授权（workspace grant）：`listWorks` 只能看**已登记**的根（审计 H05）。
 *
 * ## 缺陷本身
 *
 * `index.js` 的 `listWorks(workspaceRoot)` 直接用调用方给的**任意绝对路径**，空参数时回落
 * `process.cwd()`。返回的每条记录带绝对 `root`、标题、阶段、契约版本与 issues。也就是说：
 * 一个能触达 Remote 的调用方可以递归探测本机上任何可读目录，读出目录结构与作品元数据 ——
 * 而且**不需要**先绑定任何东西。
 *
 * 这个模块把"可以扫描哪些目录"从**调用方的输入**变成**Host 自己的登记**：
 *
 * ```text
 *   调用方 ──▶ listWorks(grant, sessionId)
 *                    │
 *                    ├── grant 非空：解析它 → 只能拿到那一棵子树（一次性 / 有限次 / 有 TTL）
 *                    └── grant 为空：只列出**本会话已登记**的根（没有就是空列表，不是 cwd）
 * ```
 *
 * ## 为什么"登记"而不是"每次都传路径"
 *
 * 传路径是一个**请求**，登记是一个**事实**。请求可以由调用方构造，事实不能：登记只发生在
 * 两个地方 —— 会话真的绑定了一部作品（`bindProject`），或者 Host 自己（配置、环境变量、
 * 测试）把某个根加进允许集合。调用方**没有任何**参数能让一个没登记过的目录出现在结果里。
 *
 * ## 三个上限，缺一不可
 *
 * `discoverProjects` 是递归的，`inspectProject` 对每个命中都要读盘。一个指向 `C:\` 或
 * 一个网络盘的"合法"根会让 Host 在一次调用里扫上几分钟，而调用方只需要发一个请求。所以：
 *
 * - {@link MAX_SCAN_DEPTH} —— 递归深度；
 * - {@link MAX_SCAN_ENTRIES} —— 返回的条数上限（超出时**如实报告**被截断，不假装完整）；
 * - {@link SCAN_TIMEOUT_MS} —— 单次扫描的墙钟预算（超时返回已找到的部分 + 一个 issue）。
 *
 * ## canonical 与 reparse
 *
 * 每一个被登记的根都要过 `src/lib/paths.js` 的 `ensureSafeRoot`（拒绝根或组件里的
 * reparse point）并取 `realpathSync.native` 的 canonical 拼写。理由与 H03 相同：一个
 * junction 根会让"扫描这个目录"变成"扫描 junction 指向的目录"，而登记时看到的名字与之后
 * 实际读到的东西不是同一个。
 *
 * @module host/workspace-grant
 */

import { randomBytes } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, relative, sep } from 'node:path'

import { ensureSafeRoot } from '../lib/paths.js'

/** 本模块报出的稳定码。 */
export const GRANT_CODES = Object.freeze({
  /** 没有可用的工作区授权：调用方既没给 grant，本会话也没有已登记的根。 */
  NOT_GRANTED: 'WORKSPACE_NOT_GRANTED',
  /** grant 不认识（伪造、已过期、已用尽、或属于另一个会话）。 */
  GRANT_INVALID: 'WORKSPACE_GRANT_INVALID',
  /** 登记时被拒绝：路径是相对路径、reparse point、或系统目录。 */
  ROOT_REJECTED: 'WORKSPACE_ROOT_REJECTED',
  /** 扫描超出了深度/条目/时间预算。结果仍然返回，但**如实**带这个标记。 */
  SCAN_TRUNCATED: 'WORKSPACE_SCAN_TRUNCATED',
  /**
   * 调用没有给出**可解析的会话身份**（审计 HOST-01 第 5 步）。
   *
   * `listWorks` 的范围是"本会话已登记的根"，所以"本会话是谁"是这个方法的**必要输入**，
   * 不是可选的补充信息。以前身份是从 token 反查出来的，于是"没有身份"这条路等于"列出所有
   * 会话登记的根" —— 那正是 HOST-01 要堵的范围合并。
   *
   * 内部调用方（工具、CLI、测试）要显式传会话 id，而不是依赖"没传身份就算内部"这种模糊
   * 假设：一个能被省略的检查等于没有检查。
   */
  SESSION_REQUIRED: 'WORKSPACE_SESSION_REQUIRED',
})

/**
 * 一个 grant token 携带的随机位数（审计 HOST-05）。
 *
 * 128 bit 是这条 token 承担 bearer 授权时的下限：它不是"碰撞概率低"这种统计性质，而是
 * "除了签发者没有人能构造出来"这一条。原来的 token 是 `wg-<序列>-<毫秒>`，两者都是**可预测**
 * 的 —— 一个能观察到若干次签发的调用方可以算出下一个，而它同时是"这个会话已登记的工作区"
 * 的凭据。
 *
 * **随机 token 不能代替身份校验**，这一点必须写在代码里而不是靠读者推断：一个不可预测的
 * token 只解决"猜不出来"，不解决"这个 token 是不是你的"。后者由 `consume({ token, sessionId })`
 * 的会话比对承担，而"谁是这个会话"必须来自宿主解析的运行时身份（见 `index.js` 的
 * `listWorks`），不能来自调用方自报的字段。
 */
export const GRANT_TOKEN_BYTES = 16

/**
 * 同时存活的 grant 记录上限。
 *
 * 签发是不限次的（作者可以反复打开作品），所以"限额清理"是必须的：没有它，一次长时间运行的
 * 会话里的每一次 `bindProject` 都会留下一条永不回收的记录。清理在**签发时**做，因为那是唯一
 * 一个既知道总数、又不需要在读取路径上加锁的地方。
 */
export const MAX_LIVE_GRANTS = 512

/** 默认的 grant 有效期（毫秒）。 */
export const DEFAULT_GRANT_TTL_MS = 10 * 60 * 1000

/** 默认的可用次数。 */
export const DEFAULT_GRANT_USES = 8

/** 递归深度上限。 */
export const MAX_SCAN_DEPTH = 3

/** 单次扫描返回的条目上限。 */
export const MAX_SCAN_ENTRIES = 200

/** 单次扫描的墙钟预算（毫秒）。 */
export const SCAN_TIMEOUT_MS = 5000

/**
 * 遍历里每处理多少个条目检查一次预算（审计 HOST-05）。
 *
 * 预算检查必须**下沉到遍历中**，而不是等 `discover` 返回后再看时钟：一个同步递归的
 * `readdirSync` 遇到一个慢盘（网络盘、休眠的机械盘、被杀毒软件盯住的目录）时，单次系统调用
 * 可以阻塞数百毫秒，而"返回之后再检查"只能决定"下一次要不要再扫"，对**这一次**已经发生的
 * 阻塞毫无作用 —— 调用方在拿到答案之前，Host 一直是卡住的。
 *
 * 每 N 个条目检查一次而不是每个条目都查：`Date.now()` 本身有开销，而预算的量级是秒，不是
 * 微秒。16 是一个"最坏情况下多读 15 个目录项"的界，代价可忽略，收益是遍历本身有界。
 */
export const SCAN_BUDGET_CHECK_INTERVAL = 16

/**
 * 一次扫描的预算：墙钟上限、条目上限、以及一个**遍历中可查询**的截止时刻。
 *
 * `discoverProjects` 与 `scanGrantedRoot` 共用同一个对象，所以"谁发现得对"和"什么时候必须
 * 停"是同一份数据，而不是两处各自记一次时间。`expired()` 是遍历里的检查点；`entries()` 是
 * 条目计数器，两者都在 `discover` 的循环里被问到。
 *
 * ## 它做不到什么（如实说明，不假装）
 *
 * 同步的文件系统调用**不可中断**：一个已经进入 `readdirSync` 的调用不会因为预算到了而返回。
 * 所以这里保证的是"不再发起新的系统调用"，而不是"立刻返回"。真正的硬中断需要 worker 隔离
 * （见方案 HOST-05 的可选部分），而那是另一组改动：把一个同步投影拆到 worker 之后，所有
 * 返回值都要跨线程结构化克隆，而 `inspectProject` 的产物是普通 JSON —— 代价可控但不小，且
 * 与本次的"预算下沉"是两件独立的事。
 */
export class ScanBudget {
  /**
   * @param {{timeoutMs?: number, maxEntries?: number, now?: () => number}} [options] - 预算。
   */
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    this.timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : SCAN_TIMEOUT_MS
    this.maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : MAX_SCAN_ENTRIES
    this.startedAt = this.now()
    this.deadline = this.startedAt + this.timeoutMs
    this.count = 0
    /** 预算是否已经到期。 */
    this.timedOut = false
    /** 条目计数是否已经到顶。 */
    this.entryCapped = false
  }

  /**
   * 记一个已访问的条目，并回答"还该不该继续"。
   *
   * 返回值是**遍历的继续条件**，不是诊断：调用方据此 `return`，所以这个方法的语义是
   * "预算还允许吗"，而不是"发生了什么"。
   *
   * @returns {boolean} 是否还可以继续遍历。
   */
  step() {
    this.count += 1
    if (this.count > this.maxEntries) {
      this.entryCapped = true
      return false
    }
    // 每 N 个条目查一次时钟：`Date.now()` 有开销，而预算量级是秒。
    if (this.count % SCAN_BUDGET_CHECK_INTERVAL === 0 && this.now() > this.deadline) {
      this.timedOut = true
      return false
    }
    return true
  }

  /**
   * 墙钟是否已到期（进入一个目录之前查一次）。
   *
   * @returns {boolean} 是否已到期。
   */
  expired() {
    if (this.now() > this.deadline) {
      this.timedOut = true
      return true
    }
    return false
  }

  /** 已经走过的毫秒数。 */
  elapsedMs() {
    return this.now() - this.startedAt
  }
}

/**
 * 绝不作为扫描根或扫描结果的目录名（小写比较）。
 *
 * 这一条挡的不是"越界"，而是"合法但危险"：`C:\Windows` 是一个**绝对路径**、也可能被
 * 显式登记，但扫描它既没有业务价值，又会把 Host 拖住。列表按平台无关的名字写，Windows 与
 * Unix 各覆盖一部分 —— 一个在另一个平台上不存在的名字不会造成误判。
 *
 * @type {ReadonlySet<string>}
 */
export const FORBIDDEN_ROOT_NAMES = Object.freeze(new Set([
  'windows', 'system32', 'syswow64', 'winsxs', 'program files', 'program files (x86)',
  'programdata', 'recovery', '$recycle.bin', 'system volume information',
  'etc', 'proc', 'sys', 'dev', 'boot', 'bin', 'sbin', 'lib', 'lib64', 'usr',
  'private', 'var', 'tmp', 'node_modules', '.git', '.ssh', '.gnupg',
]))

/**
 * 一个根是否指向**文件系统根**或盘符根。
 *
 * `C:\`、`\`、`/`、`\\server\share` 都是"整个卷"。把整个卷登记为工作区等于把上面那三个
 * 上限变成唯一的保护 —— 而它们只是**限额**，不是边界。
 *
 * @param {string} candidate - 绝对路径。
 * @returns {boolean} 是否是卷根。
 */
function isVolumeRoot(candidate) {
  const trimmed = candidate.replace(/[\\/]+$/u, '')
  // `C:` 与 `` 与 `\\server\share` 归一化之后都会落在这里。
  return trimmed === '' || /^[A-Za-z]:$/u.test(trimmed) || /^\\\\[^\\]+\\[^\\]+$/u.test(trimmed)
}

/**
 * 求一个候选根的 canonical 路径，并在最前面拒绝明显不该被登记的形状。
 *
 * 顺序是有意的，而且与 H03 一致：**先拒绝，再 canonical 化**。先 realpath 会把一个 junction
 * 变成它指向的真实目录，于是"调用方登记的是 junction"这件事在之后再也看不出来。
 *
 * @param {unknown} candidate - 调用方或配置给的根。
 * @returns {{ok: true, root: string}|{ok: false, code: string, reason: string}} 结果。
 */
export function canonicalGrantedRoot(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: '工作区根必须是一个非空字符串' }
  }
  if (!isAbsolute(candidate)) {
    // 相对路径会被解释成"相对 Host 的 cwd"，而 cwd 是 Host 的状态、不是调用方的输入。
    // 接受它等于把 `process.cwd()` 这条老路从另一个门放回来。
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: `工作区根必须是绝对路径：${candidate}` }
  }
  if (isVolumeRoot(candidate)) {
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: `整个卷不能登记为工作区：${candidate}` }
  }
  const name = basename(candidate.replace(/[\\/]+$/u, '')).toLowerCase()
  if (FORBIDDEN_ROOT_NAMES.has(name)) {
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: `系统目录不能登记为工作区：${candidate}` }
  }
  let safe
  try {
    // `ensureSafeRoot` 拒绝根或组件里的 reparse point，并抛 `PATH_REPARSE`。
    safe = ensureSafeRoot(candidate)
  } catch (error) {
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: `工作区根被拒绝：${String(error?.message ?? error)}` }
  }
  if (!existsSync(safe)) {
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: `工作区根不存在：${safe}` }
  }
  let canonical
  try {
    // `realpathSync.native` 而不是 JS 版：Win32 上只有它走 `GetFinalPathNameByHandle`，
    // 因此大小写与短名（8.3）都会被归一。登记时写下的拼写必须是盘上真实的那一个。
    canonical = realpathSync.native(safe)
  } catch (error) {
    return { ok: false, code: GRANT_CODES.ROOT_REJECTED, reason: `无法解析工作区根：${String(error?.message ?? error)}` }
  }
  return { ok: true, root: canonical }
}

/**
 * 一个根是否是另一个根的**祖先**（或相等）。
 *
 * 用于拒绝"把父目录登记成子目录的工作区"：父目录包含子目录，所以一次父目录扫描会把子目录
 * 里所有作品都算进来 —— 调用方于是用一次登记换到了比它被允许的更大的范围。
 *
 * @param {string} ancestor - 候选祖先。
 * @param {string} descendant - 候选后代。
 * @returns {boolean} 是否是祖先或相等。
 */
export function isAncestorOrSame(ancestor, descendant) {
  const from = ancestor.replace(/[\\/]+$/u, '')
  const to = descendant.replace(/[\\/]+$/u, '')
  if (from === to) return true
  const rest = relative(from, to)
  return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest)
}

/**
 * 把一个根变成给界面看的**相对显示名**。
 *
 * 结果里不出现绝对路径是 H05 的一条验收标准：一次扫描不该告诉调用方"这台机器的目录树长
 * 什么样"。显示名取最后一段目录名 —— 那是作者认得出的东西 —— 重复时由调用方用
 * `projectId` 区分。
 *
 * @param {string} root - canonical 根。
 * @returns {string} 显示名。
 */
export function displayNameOf(root) {
  const trimmed = root.replace(/[\\/]+$/u, '')
  const name = basename(trimmed)
  return name === '' ? trimmed : name
}

/**
 * 一个受限的工作区根集合。
 *
 * ## 它是按**会话**登记的，不是全局的
 *
 * 登记的键是 `sessionId`。这让"会话 A 登记过 /tmp/a"不会让会话 B 也看到它 —— 与
 * `project-binding-service` 的会话隔离是同一个方向。
 *
 * ## 有效期与次数
 *
 * 每次 `issue` 产生一个 token，带 TTL 与剩余次数。`consume` 扣一次。用尽或过期之后
 * `consume` 返回 {@link GRANT_CODES.GRANT_INVALID}，而不是悄悄降级成"没有 grant"——
 * 后者会让一个过期 token 变成一次范围更小的成功，而那正是"看起来能用"的失败。
 */
export class WorkspaceGrantStore {
  /**
   * @param {{now?: () => number, tokenBytes?: number, maxLiveGrants?: number}} [options] - 注入点。
   */
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : () => Date.now()
    /** @type {Map<string, {root: string, sessionId: string, issuedAt: number, expiresAt: number, remaining: number}>} */
    this.grants = new Map()
    /** @type {Map<string, Set<string>>} 会话 → 已登记的 canonical 根 */
    this.roots = new Map()
    /** token 的随机字节数；测试可以调小，生产路径不该动它。 */
    this.tokenBytes = Number.isInteger(options.tokenBytes) && options.tokenBytes > 0 ? options.tokenBytes : GRANT_TOKEN_BYTES
    this.maxLiveGrants = Number.isInteger(options.maxLiveGrants) && options.maxLiveGrants > 0 ? options.maxLiveGrants : MAX_LIVE_GRANTS
  }

  /**
   * 登记一个根。
   *
   * @param {object} input - 登记请求。
   * @param {string} input.sessionId - 会话。
   * @param {string} input.root - 候选根（绝对路径）。
   * @param {string} [input.grantedBy] - 谁登记的（`bindProject` / `host-config` / 测试），只用于理由文本。
   * @returns {{ok: true, root: string, displayName: string}|{ok: false, code: string, reason: string}} 结果。
   */
  registerRoot({ sessionId, root, grantedBy = 'host' }) {
    if (typeof sessionId !== 'string' || sessionId.trim() === '') {
      return { ok: false, code: GRANT_CODES.NOT_GRANTED, reason: '登记工作区需要 sessionId' }
    }
    const canonical = canonicalGrantedRoot(root)
    if (canonical.ok !== true) return canonical

    const existing = this.roots.get(sessionId) ?? new Set()
    for (const known of existing) {
      // 换根要显式：把一个**祖先**登记进来会把已登记的子目录一并覆盖，而那等于扩大范围。
      if (known === canonical.root) return { ok: true, root: canonical.root, displayName: displayNameOf(canonical.root) }
      if (isAncestorOrSame(canonical.root, known)) {
        return {
          ok: false,
          code: GRANT_CODES.ROOT_REJECTED,
          reason: `该根是本会话已登记工作区的祖先（已登记 ${displayNameOf(known)}）—— 登记一个祖先会扩大可扫描范围`,
        }
      }
    }
    existing.add(canonical.root)
    this.roots.set(sessionId, existing)
    void grantedBy
    return { ok: true, root: canonical.root, displayName: displayNameOf(canonical.root) }
  }

  /**
   * 列出本会话已登记的 canonical 根。
   *
   * @param {string} sessionId - 会话。
   * @returns {string[]} canonical 根，按登记顺序。
   */
  grantedRoots(sessionId) {
    return [...(this.roots.get(sessionId) ?? [])]
  }

  /**
   * 一个 token 指向的 canonical 根与它**为哪个会话签发**，**不消费**、不检查过期与次数。
   *
   * ## 它现在只用于诊断，不再用于决定身份（审计 HOST-01 第 4 步）
   *
   * 这个方法曾经是 `listWorks` 的**身份来源**：wire 参数上没有会话字段，于是 Host 从 token
   * 反查"它是为哪个会话签发的"，再把那个会话当作调用方。那是一个循环 —— 被验证的东西
   * （会话 id）来自被出示的凭据，而不是来自运行时身份，于是任何拿到 token 的调用方"就是"
   * 那个会话。
   *
   * `listWorks` 现在要求一个**宿主解析的**会话参数，并用 `consume({ token, sessionId })`
   * 校验二者一致（不一致返回 {@link GRANT_CODES.GRANT_INVALID}）。这个方法留在原处是因为
   * 拒绝理由需要说清"这个 token 属于另一个会话"，而理由与授权是两件事。
   *
   * 对未知 token 返回 `null`：调用方不得把它当成"一个空的会话"。
   *
   * @param {string} token - token。
   * @returns {{root: string, sessionId: string}|null} 记录，或 `null`。
   */
  rootOf(token) {
    const record = typeof token === 'string' ? this.grants.get(token) : undefined
    return record === undefined ? null : { root: record.root, sessionId: record.sessionId }
  }

  /**
   * **一个会话**已登记的 canonical 根，带登记它的会话（即它自己）。
   *
   * ## 为什么这个方法取代了 `allGrantedRoots`（审计 HOST-01）
   *
   * 旧方法返回**所有**会话登记的根的并集，而 `listWorks('')` 用的就是它。于是"本会话能列出
   * 哪些工作区"并不取决于本会话是谁：A 打开过的工作区会出现在 B 的列表里，连同它的标题、
   * `issues` 与（在没有 token 时被刻意抹掉的）`root`。范围仍然成立 —— 结果只可能包含 Host
   * 自己登记过的根 —— 但它不是**按会话**隔离的，而"工作区列表"是一个选择器要渲染的东西。
   *
   * 会话 id 为空时返回 `[]`，而不是"全部"：一个没有身份的调用方不该因此获得更大的范围。
   * 这条是欠账方向的默认值 —— 范围随身份变小时，失败是"列表为空"；随身份变大时，失败是
   * "看到别人的作品"。两者不对等。
   *
   * @param {string} sessionId - 会话。
   * @returns {Array<{root: string, sessions: string[]}>} 该会话登记的根。
   */
  grantedRootsWithSessions(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return []
    return this.grantedRoots(sessionId).map((root) => ({ root, sessions: [sessionId] }))
  }

  /**
   * 为一个已登记的根签发一个 token。
   *
   * ## token 是**密码学随机**的（审计 HOST-05）
   *
   * 旧实现是 `wg-${sequence}-${Date.now()}`：两个分量都是可预测的。序列号在同一个进程里单调
   * 递增，时间戳至少可以被粗略猜到，于是"猜到下一个 token"变成一个可以离线做的搜索。这条
   * token 承担的是"这个会话的哪个工作区"的授权，所以它必须满足的是**不可构造**，而不是
   * "不容易撞上"。
   *
   * `randomBytes(16)` 给出 128 bit 的均匀随机值，用 base64url 表示（不含 `-`/`_` 之外的字符，
   * 因此可以直接放进 JSON、URL 与日志）。**它绑定会话、根、到期时间与剩余次数**，四者都在
   * 记录里；token 本身只是一个不透明的句柄。
   *
   * @param {object} input - 签发请求。
   * @param {string} input.sessionId - 会话。
   * @param {string} input.root - 必须是**已登记**的 canonical 根。
   * @param {number} [input.ttlMs] - 有效期。
   * @param {number} [input.uses] - 可用次数。
   * @returns {{ok: true, token: string, root: string, expiresAt: number, remaining: number}|{ok: false, code: string, reason: string}} 结果。
   */
  issue({ sessionId, root, ttlMs = DEFAULT_GRANT_TTL_MS, uses = DEFAULT_GRANT_USES }) {
    const granted = this.grantedRoots(sessionId)
    if (!granted.includes(root)) {
      // 签发一个**没有登记过**的根是 H05 想堵的那件事的形状，所以它在签发处就被拒绝，
      // 而不是留到消费时。
      return { ok: false, code: GRANT_CODES.NOT_GRANTED, reason: '只能为本会话已登记的工作区签发授权' }
    }
    // 限额清理：先回收已经不能用的记录（过期 / 用尽），仍然超限时再按签发时间丢最旧的。
    // 放在签发处而不是消费处：消费路径是**热路径**，而在那里做一次全表扫描会让每一次
    // `listWorks` 的代价随历史签发数增长。
    this.pruneGrants()
    const token = randomBytes(this.tokenBytes).toString('base64url')
    const expiresAt = this.now() + ttlMs
    this.grants.set(token, {
      root,
      sessionId,
      issuedAt: this.now(),
      expiresAt,
      remaining: Math.max(1, Math.trunc(uses)),
    })
    return { ok: true, token, root, expiresAt, remaining: Math.max(1, Math.trunc(uses)) }
  }

  /**
   * 回收 grant 记录，把 `grants` 压回限额之内。
   *
   * 两条清理规则，顺序有意义：先丢掉**已经无效**的（过期或用尽），因为它们是纯粹的垃圾；
   * 仍然超限时才按 `issuedAt` 丢最旧的，因为那一步会牺牲一个**仍然有效**的 token —— 而
   * 那个代价是"作者需要重新打开一次作品"，比无界增长好，但只有在前一步不够时才付。
   *
   * 淘汰最旧的 token 是**安全的**：token 是 bearer 凭据，失效的后果是重新签发，而不是
   * 某个操作落到错误的范围上（`consume` 对未知 token 返回 `GRANT_INVALID`）。
   *
   * @returns {number} 回收掉的记录数。
   */
  pruneGrants() {
    const now = this.now()
    let removed = 0
    for (const [token, record] of this.grants) {
      if (now >= record.expiresAt || record.remaining <= 0) {
        this.grants.delete(token)
        removed += 1
      }
    }
    if (this.grants.size < this.maxLiveGrants) return removed
    // 仍然超限：按签发时间从旧到新淘汰到限额之下。
    const ordered = [...this.grants.entries()].sort((left, right) => left[1].issuedAt - right[1].issuedAt)
    const excess = this.grants.size - this.maxLiveGrants + 1
    for (let index = 0; index < excess && index < ordered.length; index += 1) {
      this.grants.delete(ordered[index][0])
      removed += 1
    }
    return removed
  }

  /**
   * 消费一个 token，得到它指向的 canonical 根。
   *
   * ## 消费是**原子**的
   *
   * 检查到期、检查剩余次数、以及扣减这三步之间没有任何 `await`：整个方法在 Node 的事件循环里
   * 是不可分割的一段，因此两次并发的 `consume` 不可能看到同一个 `remaining`。这不是"因为
   * 单线程所以大概没事"——它是有意的实现约束，所以这里**不能**引入任何异步步骤（例如把记录
   * 写进磁盘）。写成异步的话，两个调用方会各自读到 `remaining: 1` 然后都通过。
   *
   * 扣减到零**不**在这里删除记录，而是留一条 `remaining: 0` 的记录：`consume` 需要它来
   * 区分「用尽」与「不认识这个 token」（见该方法里那段说明）。真正的回收发生在
   * {@link pruneGrants} —— 签发是冷路径，而消费是热路径，全表扫描放在冷的那一侧。
   *
   * @param {object} input - 消费请求。
   * @param {string} input.token - token。
   * @param {string} input.sessionId - 提出请求的会话。
   * @returns {{ok: true, root: string}|{ok: false, code: string, reason: string}} 结果。
   */
  consume({ token, sessionId }) {
    if (typeof token !== 'string' || token === '') {
      return { ok: false, code: GRANT_CODES.NOT_GRANTED, reason: '没有工作区授权' }
    }
    const record = this.grants.get(token)
    // 三条失败合成一个码是**有意的**：一个调用方不该能从错误码区分"这个 token 存在但不属于
    // 你"与"这个 token 不存在" —— 前者会变成一个 oracle。
    if (record === undefined) {
      return { ok: false, code: GRANT_CODES.GRANT_INVALID, reason: '工作区授权无效或已失效：请重新选择一个工作区' }
    }
    if (record.sessionId !== sessionId) {
      return { ok: false, code: GRANT_CODES.GRANT_INVALID, reason: '工作区授权属于另一个会话' }
    }
    if (this.now() >= record.expiresAt) {
      this.grants.delete(token)
      return { ok: false, code: GRANT_CODES.GRANT_INVALID, reason: '工作区授权已过期：请重新选择一个工作区' }
    }
    // **剩余次数的检查必须在扣减之前，而"扣减到零即删除"不能把这一段变成死代码。**
    //
    // 上一次改动同时做了两件事：扣减到零就删除记录（为了不让 `grants` 无界增长），以及保留
    // 这一条"已用尽"的分支。两件事合在一起让这一条**永远不可达** —— 用尽的那一刻记录已经
    // 没了，下一次 `consume` 走的是上面那一条"不认识这个 token"，于是作者看到的是
    // 「授权无效或已失效」而不是「已用尽」。
    //
    // 两者的下一步动作不同：**用尽**要说的是"再选一次工作区就能继续"，而**无效**听起来像
    // 出了错。所以这里不再删除，而是留一条 `remaining: 0` 的记录由 `pruneGrants`（签发时
    // 清理）回收 —— 签发是冷路径，那里的全表扫描不随读取次数增长。
    if (record.remaining <= 0) {
      return { ok: false, code: GRANT_CODES.GRANT_INVALID, reason: '工作区授权已用尽：请重新选择一个工作区' }
    }
    record.remaining -= 1
    return { ok: true, root: record.root }
  }

  /**
   * 当前存活（未过期、未用尽）的 grant 记录数。
   *
   * 存在的原因只有一个：限额清理是可观察的行为，而"上限生效"这件事必须能被断言，不能只写在
   * 注释里。`tests/listworks-boundary.test.mjs` 用它证明签发到上限之后记录数不再增长。
   *
   * @returns {number} 存活记录数。
   */
  liveGrantCount() {
    return this.grants.size
  }
}

/** 进程级的默认 store。Host 只有一个工作区选择器，所以一个实例够了。 */
export const defaultWorkspaceGrants = new WorkspaceGrantStore()

/**
 * 在一个根下受限地列出作品目录。
 *
 * 这个函数只做**发现**，不读作品内容：`inspectProject` 由调用方在拿到路径之后自己做，
 * 而调用方（`index.js`）会把结果投影成不含绝对路径的形状。
 *
 * ## 预算**下沉到遍历中**（审计 HOST-05）
 *
 * 旧实现把 `timeoutMs` 用在"`discover` 返回之后再比较时钟"上，那条检查只能决定下一次调用要
 * 不要继续，对已经发生的递归无能为力。现在同一个 {@link ScanBudget} 被交给发现器
 * （`options.budget`），由它在每进入一个目录、每走过 N 个条目时查询；而 `scanGrantedRoot`
 * 自己在返回之后仍然复核一次，两条一起覆盖"发现器遵守了预算"与"发现器没有遵守"两种情况。
 *
 * ## 它仍然不是硬中断
 *
 * 同步的 `readdirSync` 不会因为预算到了而返回。这里保证的是**不再发起新的系统调用** ——
 * 一个已经阻塞在系统调用里的线程无法从 JavaScript 里中断（见 {@link ScanBudget} 的说明）。
 * 把它写成"超时就中断"会是这个文件里最容易被相信、也最容易是错的一句话。
 *
 * @param {string} root - canonical 根。
 * @param {(root: string, options: object) => string[]} discover - `discoverProjects`。
 * @param {object} [options] - 上限。
 * @param {number} [options.maxDepth] - 递归深度。
 * @param {number} [options.maxEntries] - 条目上限。
 * @param {number} [options.timeoutMs] - 墙钟预算。
 * @param {() => number} [options.now] - 注入时钟，供测试构造"慢发现器"。
 * @returns {{roots: string[], truncated: boolean, issues: string[]}} 结果。
 */
export function scanGrantedRoot(root, discover, options = {}) {
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : MAX_SCAN_DEPTH
  const maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : MAX_SCAN_ENTRIES
  const timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : SCAN_TIMEOUT_MS
  const issues = []
  const budget = new ScanBudget({ timeoutMs, maxEntries, now: options.now })

  let roots = []
  try {
    // 预算作为**参数**交给发现器，而不是让它自己去猜时间：发现器与这份预算是同一份数据，
    // 于是"什么时候必须停下来"只有一处定义。发现器不认识 `budget` 时（一个只接受
    // `{ maxDepth }` 的实现）它被忽略，而下面的复核仍然守着上限。
    roots = discover(root, { maxDepth, budget })
  } catch (error) {
    issues.push(`扫描失败：${String(error?.message ?? error)}`)
    return { roots: [], truncated: false, issues }
  }

  let truncated = false
  // 复核发现器是否遵守了预算。两条都要报，因为它们指向不同的修法：`timedOut` 是发现器没有
  // 查询预算（或单次系统调用本身就慢过长），`entryCapped` 是它没有检查条目数。
  if (budget.timedOut) {
    const elapsed = budget.elapsedMs()
    issues.push(`${GRANT_CODES.SCAN_TRUNCATED}: 扫描用时 ${elapsed}ms，超过 ${timeoutMs}ms 预算；结果可能不完整`)
    truncated = true
  }
  if (budget.entryCapped) {
    issues.push(`${GRANT_CODES.SCAN_TRUNCATED}: 遍历超过 ${maxEntries} 条，已按预算停止`)
    truncated = true
  }

  if (roots.length > maxEntries) {
    roots = roots.slice(0, maxEntries)
    truncated = true
    issues.push(`${GRANT_CODES.SCAN_TRUNCATED}: 结果超过 ${maxEntries} 条，已截断`)
  }
  // 只保留**确实在这个根之下**的条目。`discoverProjects` 已经只返回子树里的路径，但这一条
  // 是"范围"这件事的最后一个防线：即使它将来跟随了一个链接，越界的条目也出不去。
  const inside = roots.filter((candidate) => isAncestorOrSame(root, candidate))
  if (inside.length !== roots.length) {
    truncated = true
    issues.push(`${GRANT_CODES.SCAN_TRUNCATED}: 丢弃了 ${roots.length - inside.length} 条落在授权根之外的条目`)
  }
  return { roots: inside, truncated, issues }
}

/**
 * 把一个根**只**作为显示用的相对名。
 *
 * 与 {@link displayNameOf} 的区别：这里的输入是"相对某个已授权根的子路径"，输出保留层级
 * （`作品集/第一部`），因为项目选择器要能区分两个同名目录。
 *
 * @param {string} root - 已授权的 canonical 根。
 * @param {string} candidate - 候选路径。
 * @returns {string} 相对显示名；不在根下时返回空串。
 */
export function relativeDisplayName(root, candidate) {
  if (!isAncestorOrSame(root, candidate)) return ''
  const rest = relative(root, candidate)
  return rest === '' ? displayNameOf(root) : rest.split(sep).join('/')
}