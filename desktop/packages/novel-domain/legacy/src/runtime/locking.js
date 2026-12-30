/**
 * 跨进程 + 跨线程的路径互斥：给"读-改-写"状态文件加锁。
 *
 * 为什么需要：所有写入都走原子替换（`os.replace`），所以**不会出现半写文件**；
 * 但原子替换保证不了"不丢更新"——两个进程各自读同一份状态、各自改一处、各自整份写回，
 * 后写的会把先写的覆盖掉。实测 4 个并发读-改-写写入者最终只留下 1 条更新。
 *
 * 实现选择：用 `os.mkdir` 作为原子 test-and-set。它在 Windows / POSIX / 网络共享上
 * 行为一致，不需要 `fcntl` / `msvcrt` 平台分支，也不需要维护文件描述符。
 * 持锁期间在锁目录里写一份 `owner.json`（pid / 主机 / 获取时间），
 * 这样超时报错时能直接告诉使用者"是谁在占着"，而不是干等。
 *
 * "借走过期锁"用的是**先改名再删**：`os.rename` 是原子的，两个进程同时判定过期时
 * 只有一个能改成功，另一个拿到 `FileNotFoundError` 后重试——不会出现互相删掉对方新锁。
 *
 * **线程间的策略**：`os.mkdir` 锁的占有者是**进程**，所以它对同一进程里的两个线程
 * 完全没有互斥效果——而"两个写入者"在真实调用里常常是同一进程的两个线程。更糟的是，
 * 同进程第二次取锁会命中下面的**自死锁守卫**并抛 {@link LockError}（守卫靠 pid 识别），
 * 于是并发调用从"互相覆盖"变成"直接报错"。
 *
 * 因此对外统一用 {@link pathLock}：它先取**进程内**的 {@link ThreadLock}
 * （按规范化绝对路径共享），再取 `os.mkdir` 文件锁，两层**共享同一个 timeout 预算**：
 *
 * - 线程层挡住同一进程内的并发，拿到后再把**剩余**预算交给文件层；
 * - 文件层挡住跨进程并发，仍然保留 `owner.json` 的占用者诊断。
 *
 * **本锁不可重入**：同一线程嵌套取同一路径的锁会自死锁。不要只在同一临界区里再取一次
 * ——请把要复用的逻辑写成"不再取锁"的内部实现。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/locking.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）：
 *
 * - Python 的 `@contextmanager` 在 JS 没有对应语法。`fileLock` / `pathLock` 返回**句柄**
 *   （`{ lockDir, release() }`），并额外提供 `withFileLock` / `withPathLock` 两个回调式
 *   包装器；包装器保证释放，与 `with` 语句的语义一致——并且**感知 thenable**：`body`
 *   返回 Promise 时锁会持有到它结算之后，而不是在函数返回的瞬间就放掉。
 * - `time.sleep` / `threading.Lock.acquire(timeout=)` 都是阻塞调用，这里用
 *   `Atomics.wait` 做同步睡眠（Node 主线程允许），因此整个 API 是**同步**的。
 *   只有 `body` 自身可以是 `async`（包装器据此延后释放），锁的获取与释放本身仍是同步的。
 * - 错误文案里 `{exc}` 对应 OS 错误文本（Python 是 `[Errno 13] ...`，Node 是
 *   `EACCES: ...`）；文案模板本身逐字符照抄。
 * - `owner.json` 的换行：源实现的 `Path.write_text` 在 Windows 上按文本模式写 CRLF，
 *   这里按全项目约定写 LF（该文件是瞬时文件，两种换行都能被 `json.loads` 读回）。
 *
 * @module runtime/locking
 */

import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve as pathResolve } from 'node:path'
import { hostname } from 'node:os'

import { errorMessage } from '../lib/dsh.js'

/**
 * 源实现的导出清单（`__all__`），按本包命名规则映射为 camelCase；
 * 末尾的 `heartbeat` 是本移植层新增的（源实现没有心跳，见 {@link heartbeat}）。
 */
export const __all__ = [
  'LockError', 'LockTimeout', 'fileLock', 'lockPathFor', 'pathLock', 'threadLockFor',
  'heartbeat',
]

/** 默认取锁超时（秒）。 */
export const DEFAULT_TIMEOUT = 15.0
/** 默认轮询间隔（秒）。 */
export const DEFAULT_POLL = 0.05
/** 超过这个秒数没被释放的锁视为过期（持锁进程崩了）。 */
export const DEFAULT_STALE_AFTER = 600.0

/**
 * 持锁方在**长临界区**内应当调用 {@link heartbeat} 的间隔（秒）。
 *
 * 取 {@link DEFAULT_STALE_AFTER} 的 1/20：只要持锁方按时心跳，目录 mtime 距现在
 * 最多 30 秒，离 600 秒的陈旧阈值有两个数量级的余量——即使某一次心跳因文件系统
 * 繁忙迟到，也仍然远未到会被别的进程借走的地步。
 */
export const HEARTBEAT_INTERVAL = 30.0

/** 线程层自旋的间隔（秒）。Python 用 `threading.Lock` 内部退避；这里只需保证不忙等。 */
const THREAD_POLL = 0.001

/** 锁目录无法创建或无法清理。 */
export class LockError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   * @param {{cause?: unknown}} [options] - 可选的底层错误（对应 Python 的 `raise ... from exc`）。
   */
  constructor(message, options) {
    super(message)
    this.name = 'LockError'
    if (options !== undefined && options.cause !== undefined) this.cause = options.cause
  }
}

/** 在超时时间内没有拿到锁。 */
export class LockTimeout extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'LockTimeout'
  }
}

/**
 * 进程内线程锁的等价物。
 *
 * Python 用 `threading.Lock`：不可重入、`acquire(timeout=)` 阻塞至多 timeout 秒。
 * JS 侧没有可跨 `worker_threads` 共享的同步原语（共享需要 SharedArrayBuffer 且无法携带
 * 对象身份），而本模块的全部调用都在同一个事件循环上同步执行，因此一个布尔量 + 到期为界
 * 的自旋就是同一语义的等价物：同一调用栈内嵌套取同一把锁必然等到超时。
 */
export class ThreadLock {
  constructor() {
    /** 是否已被持有。 */
    this.locked = false
  }

  /**
   * 尝试取锁，最多等 `timeout` 秒。
   * @param {number} [timeout] - 预算秒数；`0` 表示只尝试一次（非阻塞）。
   * @returns {boolean} 是否取到。
   */
  acquire(timeout = 0) {
    if (!this.locked) {
      this.locked = true
      return true
    }
    const budget = Math.max(0, Number(timeout) || 0)
    if (budget <= 0) return false
    const deadline = monotonic() + budget
    for (;;) {
      if (monotonic() >= deadline) return false
      sleepSync(Math.min(THREAD_POLL, Math.max(0, deadline - monotonic())))
      if (!this.locked) {
        this.locked = true
        return true
      }
    }
  }

  /** 释放锁。与 Python 一样不检查持有者，重复释放是幂等的。 */
  release() {
    this.locked = false
  }
}

/** 进程内线程锁注册表。键取路径的 `normcase`（Windows 上大小写不敏感），
 * 让 `"C:\\a"` 与 `"c:\\a"` 共享同一把线程锁。注册表只增不减。 */
const threadLocks = new Map()

/** 同步睡眠用的共享单元（只被 `Atomics.wait` 读写，值恒为 0）。 */
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4))

/**
 * 单调时钟（秒）。等价 `time.monotonic()`。
 * @returns {number} 单调递增的秒数。
 */
function monotonic() {
  return Number(process.hrtime.bigint()) / 1e9
}

/**
 * 单调纳秒计数。等价 `time.monotonic_ns()`。
 * @returns {string} 单调递增的纳秒计数（以字符串返回，避免 BigInt 混入字符串模板）。
 */
function monotonicNs() {
  return process.hrtime.bigint().toString()
}

/**
 * 阻塞当前事件循环 `seconds` 秒。等价 `time.sleep`。
 * @param {number} seconds - 睡眠秒数；非正数立即返回。
 * @returns {void}
 */
function sleepSync(seconds) {
  const millis = Number(seconds) * 1000
  if (!(millis > 0)) return
  Atomics.wait(SLEEP_CELL, 0, 0, millis)
}

/**
 * `os.path.normcase` 的等价实现：Windows 上把 `/` 归一为 `\` 并小写。
 * @param {string} value - 路径文本。
 * @returns {string} 规范化后的比较用路径。
 */
function normcase(value) {
  const text = String(value)
  return process.platform === 'win32' ? text.replace(/\//g, '\\').toLowerCase() : text
}

/**
 * `os.path.abspath` 的等价实现（不解析符号链接）。
 * @param {string} value - 路径文本。
 * @returns {string} 绝对路径。
 */
function abspath(value) {
  return pathResolve(String(value))
}

/**
 * `f"{value}"` 对 JSON 标量的等价渲染（`None` / `True` / `False` 与 Python 一致）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形式。
 */
function pyText(value) {
  if (value === undefined || value === null) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 锁目录路径：目标文件同目录下的 `<名字>.lock/`。
 * @param {string} target - 被保护的目标路径。
 * @returns {string} 锁目录路径。
 */
export function lockPathFor(target) {
  return `${String(target)}.lock`
}

/**
 * 读锁目录里的占用者信息；读不到任何东西一律返回空对象。
 * @param {string} lockDir - 锁目录。
 * @returns {Record<string, unknown>} 解析出的对象，失败时为空对象。
 */
function ownerOf(lockDir) {
  try {
    const payload = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'))
    return payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  } catch {
    return {}
  }
}

/**
 * 测试与金标注入点：对应源测试里的 `mock.patch.object(locking, "_owner_of", ...)`，
 * 以及源实现私有函数的直接对比（`isSelfOwned`）。模块内部一律通过本对象调用这些函数，
 * 生产运行时不要修改。
 */
export const internals = {
  ownerOf,
  isSelfOwned,
  isStale,
  reclaimStale,
  steal,
  stillOurs,
  describeOwner,
}

/**
 * 描述当前占用者，用于超时文案。
 * @param {string} lockDir - 锁目录。
 * @returns {string} 中文占用者描述。
 */
function describeOwner(lockDir) {
  const owner = internals.ownerOf(lockDir)
  if (Object.keys(owner).length === 0) return '（占用者信息不可读）'
  return `pid=${pyText(owner.pid)} host=${pyText(owner.host)} since=${pyText(owner.acquired_at)}`
}

/**
 * 锁是不是本进程持有的（用于识别自死锁）。等价 Python 的 `int(owner.get("pid")) == os.getpid()`。
 * @param {Record<string, unknown>} owner - 占用者信息。
 * @returns {boolean} 是否本进程持有。
 */
function isSelfOwned(owner) {
  const pid = owner.pid
  if (typeof pid === 'number') return Number.isFinite(pid) ? Math.trunc(pid) === process.pid : false
  if (typeof pid === 'boolean') return (pid ? 1 : 0) === process.pid
  if (typeof pid === 'string') {
    return /^[+-]?\d+$/.test(pid.trim()) ? Number(pid.trim()) === process.pid : false
  }
  return false
}

/**
 * `owner.json` 的 `acquired_at` 解析成毫秒时间戳。
 *
 * 该字段由 {@link localTimestamp} 写成**本地时间**（形如 `2026-01-01T12:00:00`，
 * 不带时区）。`Date.parse` 对「日期+时间」形式按**本地时区**解释，与写入端一致。
 *
 * @param {unknown} value - `owner.json` 里的 `acquired_at`。
 * @returns {number|null} 毫秒时间戳；缺失或无法解析时为 `null`。
 */
function parseAcquiredAt(value) {
  if (typeof value !== 'string' || value === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * 锁是否已过期（距最后一次新鲜度证据超过 `staleAfter` 秒）。
 *
 * ## 两套时基，不要统一
 *
 * 本模块同时存在两个时钟，它们**不可互换**：
 *
 * - **陈旧判定用墙上时钟**（`Date.now()`）：它是对**另一个进程**留下的锁目录做判断，
 *   而两个进程唯一共享的时间基准就是墙上时钟。
 * - **取锁预算 `deadline` 用 {@link monotonic}**（`process.hrtime`）：它不会倒流，
 *   适合"最多等 N 秒"这种纯本地的量。
 *
 * 统一任何一侧都会坏掉另一侧：单调值无法与别的进程写下的 `st_mtime` 比较，
 * 而用墙上时钟做取锁预算又会被时钟跳变击穿。所以两套时基并存是**有意的**，
 * 墙上时钟那一半的后果由下面的新鲜度证据来兜。
 *
 * ## 新鲜度证据取「较新者」
 *
 * 目录 mtime 与 `owner.json` 的 `acquired_at` 取较新者，再与阈值比较。这样
 * **任何一方的新鲜证据都能否决"陈旧"**：目录 mtime 粒度粗、或文件系统建文件不改目录
 * mtime 时，`acquired_at` 仍然说得清"这把锁是什么时候拿的"；反过来，持锁方在长临界区
 * 里周期调用 {@link heartbeat} 时，被推新的 mtime 就是"人还活着"的证据。
 *
 * 最典型的一种误判因此被消掉：进程 A 建目录（mtime=T），随后系统时钟**前跳**
 * 一小时（NTP 校时 / 虚拟机恢复），A 才写下 `acquired_at=T+3600`。只比 mtime 时
 * `now - T` 已经是 3600 秒 > 600 秒，A 的锁会被判陈旧并借走；取较新者后
 * `now - (T+3600) ≈ 0`，判定正确。
 *
 * ## 跨主机时 `acquired_at` 不参与
 *
 * `acquired_at` 是**无时区的本地时间**，只有写它的机器自己的墙上时钟才与它可比。
 * 锁目录落在网络共享上、占用者是另一台主机（`owner.host` 不同）时，把它按本机时区
 * 解释会引入最大 ±14 小时的时区偏移：对方时钟偏快就会让一把早已被遗弃的锁
 * **永远**判不出陈旧（虽然调用方仍会拿到 {@link LockTimeout}，但"崩掉的锁会被借走"
 * 这条恢复路径就废了）。因此跨主机一律只认目录 mtime——即本次改动之前的行为。
 *
 * @param {string} lockDir - 锁目录。
 * @param {number} staleAfter - 过期阈值（秒）。
 * @returns {boolean} 是否过期；目录不可读时返回 `false`。
 */
function isStale(lockDir, staleAfter) {
  let mtimeMs
  try {
    mtimeMs = statSync(lockDir).mtimeMs
  } catch {
    return false
  }
  const owner = internals.ownerOf(lockDir)
  const acquiredMs = String(owner.host ?? '') === hostname() ? parseAcquiredAt(owner.acquired_at) : null
  const newestMs = acquiredMs === null ? mtimeMs : Math.max(mtimeMs, acquiredMs)
  return Date.now() / 1000 - newestMs / 1000 > staleAfter
}

/**
 * 给锁目录打一次心跳：把目录 mtime 推到当前时间。
 *
 * ## 为什么必须有
 *
 * {@link isStale} 只能在"持锁方还活着"和"持锁进程崩了"之间做判断，而它唯一能看的
 * 就是锁目录的时间戳。持锁方若在长临界区里（长文生成、大索引重建）一声不响地超过
 * `staleAfter`（默认 {@link DEFAULT_STALE_AFTER} 秒），第二个进程会把**仍然活跃**的锁
 * 判为陈旧并 {@link steal} 借走，两个写者随即同时进临界区——互斥失效，读-改-写丢更新。
 * 系统时钟前跳（NTP 校时、虚拟机恢复）同样会让活跃锁瞬间"变老"。
 *
 * 因此持锁方应在临界区内每隔 {@link HEARTBEAT_INTERVAL} 秒调用一次本函数。
 * 注意 `owner.json` 的 `acquired_at` **不是**新鲜度证据：它只记录获取时刻，写一次就不再变。
 *
 * 失败一律吞掉：锁目录已被别人借走（`utimes` 抛 `ENOENT`）时，下一次 `stillOurs`
 * 会把这件事判出来，而心跳本身不该在临界区里制造一个新的失败点。
 *
 * @param {string} lockDir - 锁目录（`fileLock(...).lockDir` / `pathLock(...).lockDir`）。
 * @returns {void}
 * @remarks 心跳只刷新**目录 mtime**，不改 `owner.json`，因此不影响 {@link stillOurs}
 *   的**主路径**（令牌比对）。代价在兜底路径上：`stillOurs` 第 2 条拿
 *   `createdMtimeNs` 与目录 mtime 比对，而心跳会推新目录 mtime，所以**心跳过的**持锁方
 *   若在释放时恰好读不出 `owner.json`（Windows 上杀毒/索引服务瞬时占用），本次释放会
 *   判成"不是我的"而不删目录。后果有界且自愈：该锁目录此后不再被心跳，`staleAfter`
 *   秒后即被别的进程按正常路径借走，不会永久卡住。
 */
export function heartbeat(lockDir) {
  const now = new Date()
  try {
    utimesSync(lockDir, now, now)
  } catch {
    // 见上：目录已被借走 / 删除 / 权限不足都不在这里报错。
  }
}

/**
 * 借走一把**已被判定为陈旧**的锁，判定与改名之间再确认一次；成功返回 `true`。
 *
 * ## 为什么要二次确认
 *
 * {@link isStale} 与 {@link steal} 之间不是一条指令：前者要 `stat` 锁目录、读并解析
 * `owner.json`，后者要拼一个墓地路径再 `rename`。持锁方在这几微秒里调用
 * {@link heartbeat} 是完全可能的——而心跳的全部意义就是"我还活着，别借走我的锁"。
 * 只判一次的话，那次心跳恰好落在窗口里就会被无视：锁被改名搬走、目录被重建，
 * 于是**两个写者同时在临界区里**，读-改-写开始丢更新。这正是本模块存在的理由，
 * 也是最不该出现的失败模式。
 *
 * 重新读一次新鲜度证据，让"刚刚证明自己还活着"的锁不进入 {@link steal}。窗口不会被
 * 完全关掉（真正的关闭需要文件系统的原子 compare-and-swap，`mkdir` 不提供），但
 * 从"两次系统调用"缩到"一次系统调用"，而心跳间隔（{@link HEARTBEAT_INTERVAL}，
 * 30 秒）比这个窗口大九个数量级。
 *
 * @param {string} lockDir - 锁目录。
 * @param {number} staleAfter - 过期阈值（秒）。
 * @returns {boolean} 是否真的借走了。
 */
function reclaimStale(lockDir, staleAfter) {
  if (!internals.isStale(lockDir, staleAfter)) return false
  if (!internals.isStale(lockDir, staleAfter)) return false
  return internals.steal(lockDir)
}

/**
 * 原子地"借走"一个过期锁；成功返回 `true`。
 * @param {string} lockDir - 锁目录。
 * @returns {boolean} 是否借走成功。
 */
function steal(lockDir) {
  const graveyard = join(dirname(lockDir), `${basename(lockDir)}.stale.${process.pid}.${monotonicNs()}`)
  try {
    renameSync(lockDir, graveyard)
  } catch {
    return false
  }
  try {
    rmSync(graveyard, { recursive: true, force: true })
  } catch {
    // `ignore_errors=True`：清理失败不回退"已借走"的结论。
  }
  return true
}

/**
 * 释放前确认锁目录仍是**本次获取**的那一个。
 *
 * 为什么不能直接 `rmtree`：持锁时间超过 `staleAfter` 时锁会被别的进程借走
 * （{@link steal} 把目录改名移走）并**重建**一个同名目录。原持锁方退出时若无脑删除，
 * 删掉的是新持锁者的锁，第三个进程立刻就能进临界区。
 *
 * 判定顺序：
 * 1. `owner.json` 里的 token 与本进程这次获取的一致 → 是我们的，删；
 * 2. 读不到 token（文件没写成、或对方刚 mkdir 还没来得及写）→ 退化为比较目录
 *    `st_mtime_ns`：与本次落定后记录的值一致才认为没人动过。借锁方重建的目录
 *    时间戳必然不同，因此不会误删；
 * 3. 其余情况（拿到别人的 token、目录已消失）一律不动。
 *
 * 第 2 条是兜底而非主路径：主路径靠 token。之所以还要兜底，是因为 Windows 上
 * `owner.json` 可能瞬时读不出来（杀毒/索引服务占用会抛错，{@link ownerOf} 随即退回空对象）
 * ——那时若直接判"不是我的"，我们自己的锁就永远不会被释放。
 *
 * @param {string} lockDir - 锁目录。
 * @param {string|null} ownerToken - 本次获取的令牌（没拿到锁时为 `null`）。
 * @param {bigint|null} createdMtimeNs - 落定后记录的目录 mtime（纳秒），未知时为 `null`。
 * @returns {boolean} 是否可以删除该锁目录。
 */
function stillOurs(lockDir, ownerToken, createdMtimeNs) {
  const current = internals.ownerOf(lockDir)
  const currentToken = current.token
  if (ownerToken !== null && ownerToken !== undefined && currentToken === ownerToken) return true
  if (currentToken !== null && currentToken !== undefined) return false
  let actual
  try {
    actual = statSync(lockDir, { bigint: true }).mtimeNs
  } catch {
    return false // 目录已不存在（多半是自己被借走后又没重建），无需处理
  }
  if (createdMtimeNs === null) {
    // 不知道当时的 mtime：只有在完全读不到 owner.json 时才敢删，
    // 这等价于旧行为，且仅在 mkdir 后 stat/写 json 双双失败的罕见路径下发生。
    return Object.keys(current).length === 0
  }
  return actual === createdMtimeNs
}

/**
 * 对 `target` 加跨进程互斥锁，调用方必须 `release()`（或用 {@link withFileLock}）。
 *
 * `timeout` 内拿不到就抛 {@link LockTimeout}；`staleAfter` 秒没被释放的锁视为过期
 * （持锁进程崩了），会被借走并在报错信息里说明。
 *
 * `staleAfter` 判的是**新鲜度证据**：目录 mtime 与 `owner.json` 的 `acquired_at` 取较新者
 * （见 {@link isStale}）。持锁方在长临界区里必须周期调用 {@link heartbeat}，否则超过
 * `staleAfter` 秒的活跃锁会被别的进程借走。
 *
 * 借走前会**再确认一次**新鲜度（见 {@link reclaimStale}）：判定为陈旧与真正改名之间
 * 隔着几次系统调用，持锁方恰好在这一刻心跳时，那次心跳必须被听见。
 *
 * @param {string} target - 被保护的目标路径。
 * @param {object} [options] - 选项。
 * @param {number} [options.timeout] - 取锁预算（秒），默认 {@link DEFAULT_TIMEOUT}。
 * @param {number} [options.poll] - 轮询间隔（秒），默认 {@link DEFAULT_POLL}。
 * @param {number} [options.stale_after] - 过期阈值（秒），默认 {@link DEFAULT_STALE_AFTER}；
 *   同时接受 camelCase 拼写 `staleAfter`（跨批次调用方两种都可能传）。
 * @returns {{lockDir: string, lock_dir: string, release: () => void}} 锁句柄；
 *   `release()` 幂等，且只删除**仍属于本次获取**的锁目录。
 * @throws {LockError} 锁目录无法创建/清理，或同进程重复获取（自死锁）。
 * @throws {LockTimeout} 预算内没拿到锁。
 */
export function fileLock(target, options = {}) {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT
  const poll = options.poll ?? DEFAULT_POLL
  const staleAfter = options.stale_after ?? options.staleAfter ?? DEFAULT_STALE_AFTER

  const lockDir = lockPathFor(target)
  const parent = dirname(lockDir)
  try {
    mkdirSync(parent, { recursive: true })
  } catch (error) {
    throw new LockError(`锁目录的父级无法创建：${parent}：${errorMessage(error)}`, { cause: error })
  }

  const deadline = monotonic() + Math.max(0, timeout)
  let ownerToken = null
  for (;;) {
    try {
      mkdirSync(lockDir)
      // 本次获取的令牌：释放前靠它确认"锁目录里躺的还是我这一把"。
      ownerToken = `${process.pid}-${hostname()}-${monotonicNs()}`
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw new LockError(`锁目录无法创建：${lockDir}：${errorMessage(error)}`, { cause: error })
      }
      // 先判过期、再判自死锁。顺序不能反：`isSelfOwned` 只看 pid，
      // 而 pid 会被复用——崩溃进程留下的锁若恰好撞上本进程的 pid，
      // 先判自死锁就会**永远拿不到锁**（过期借锁的代码路径根本走不到），
      // 只能人工删目录；而且错误信息还把人引向"临界区嵌套"这个错误方向。
      //
      // 借锁走 `reclaimStale` 而不是裸 `isStale + steal`：判定与改名之间要再确认一次
      // 新鲜度，否则持锁方恰好在这几微秒里心跳的**活跃锁**会被搬走（见该函数的注释）。
      if (internals.reclaimStale(lockDir, staleAfter)) continue
      const owner = internals.ownerOf(lockDir)
      if (internals.isSelfOwned(owner)) {
        // 同进程重复获取同一把锁：不是竞争，是自己等自己。
        // 直接报错，别让调用方白等满 timeout 才拿到一句"超时"。
        throw new LockError(
          `同一进程重复获取同一把锁（自死锁）：${target}。`
          + '锁不可重入——请把临界区合并，或在锁内改为调用不再取锁的内部函数',
        )
      }
      if (monotonic() >= deadline) {
        throw new LockTimeout(
          `等待 ${target} 的锁超时（${timeout.toFixed(1)}s）：${internals.describeOwner(lockDir)}。`
          + `若确认没有其他进程在写，可删除 ${lockDir} 后重试`,
        )
      }
      sleepSync(poll)
    }
  }

  try {
    writeFileSync(join(lockDir, 'owner.json'), ownerJson(target, ownerToken), 'utf8')
  } catch {
    // 写不了占用者信息不影响互斥本身
  }
  // 快照取在写 owner.json **之后**：这是释放判定的兜底依据，必须反映"目录落定后"
  // 的状态。本机实测 NTFS 上往目录里建文件不会改动目录 mtime，取前取后等价；
  // 但有些文件系统/tmpfs 会，取在写入之前就会让兜底比较恒不命中（= 锁泄漏）。
  // 代价为零，按更保守的一侧写。
  let createdMtimeNs = null
  try {
    createdMtimeNs = statSync(lockDir, { bigint: true }).mtimeNs
  } catch {
    createdMtimeNs = null
  }

  let released = false
  return {
    lockDir,
    lock_dir: lockDir,
    release() {
      if (released) return
      released = true
      if (internals.stillOurs(lockDir, ownerToken, createdMtimeNs)) {
        try {
          rmSync(lockDir, { recursive: true, force: true })
        } catch {
          // `shutil.rmtree(..., ignore_errors=True)`：清理失败不抛。
        }
      }
    },
  }
}

/**
 * `owner.json` 的文本内容（`json.dumps(..., ensure_ascii=False, indent=2)` 的等价形态）。
 * @param {string} target - 被保护的目标路径。
 * @param {string|null} ownerToken - 本次获取的令牌。
 * @returns {string} JSON 文本（无尾随换行）。
 */
function ownerJson(target, ownerToken) {
  return JSON.stringify({
    pid: process.pid,
    host: hostname(),
    acquired_at: localTimestamp(),
    target: String(target),
    token: ownerToken,
  }, null, 2)
}

/**
 * `time.strftime("%Y-%m-%dT%H:%M:%S")` 的等价本地时间戳。
 * @returns {string} 本地时间戳。
 */
function localTimestamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/**
 * 取该路径对应的**进程内**线程锁（不存在则创建）。
 *
 * 注册表只增不减：条目数 = 这个进程见过的路径数，量级远小于任何真实内存约束，
 * 而"能被再次拿到同一把锁"这件事必须靠稳定的对象身份。
 *
 * 键用**规范化后的绝对路径**：同一个文件经 `"x"` / `"./x"` / 相对 cwd 的两种写法
 * 必须命中同一把锁，否则互斥会被绕开。
 *
 * @param {string} target - 目标路径。
 * @returns {ThreadLock} 与之对应的线程锁（同一路径恒定返回同一对象）。
 */
export function threadLockFor(target) {
  const key = normcase(abspath(target))
  const existing = threadLocks.get(key)
  if (existing !== undefined) return existing
  const lock = new ThreadLock()
  threadLocks.set(key, lock)
  return lock
}

/**
 * 同一路径的**线程 + 进程**双层互斥，两层共享**同一个总预算**。
 *
 * 写入方（`GenerationStore` / `DraftStore`）必须用这个而不是裸 {@link fileLock}：
 * 真实调用里两个"写入者"经常是同一进程的两个线程，而 `os.mkdir` 锁只认进程。
 *
 * `timeout` 是**总预算**：线程层用 `Lock.acquire(timeout=剩余)`，拿到后把**剩下的**
 * 预算交给文件层，不再重新给足一份。旧实现把线程锁写成无参 `with`，于是
 * `pathLock(..., { timeout: 0.02 })` 在持有者卡 I/O 时会无期限排队——实测
 * `timeout=0.02` 却 `elapsed=0.253` 且成功进入临界区。
 *
 * `timeout=0` 表示**非阻塞尝试**（拿不到就立刻 {@link LockTimeout}）；负值按
 * 项目既有约定用 `Math.max(0, timeout)` 归零。本锁**不可重入**：同一线程嵌套取同一路径
 * 的锁会自死锁，请在临界区内调用不再取锁的内部实现。
 *
 * @param {string} target - 被保护的目标路径。
 * @param {object} [options] - 同 {@link fileLock}（`timeout` 为**两层共享**的总预算）。
 * @returns {{lockDir: string, lock_dir: string, release: () => void}} 锁句柄；
 *   `release()` 先释放文件层、再释放线程层（与源实现的 `finally` 顺序一致），且幂等。
 * @throws {LockTimeout} 线程层或文件层在预算内没拿到锁。
 * @throws {LockError} 同进程重复获取同一把锁（自死锁）或锁目录无法创建。
 */
export function pathLock(target, options = {}) {
  const timeout = options.timeout ?? DEFAULT_TIMEOUT
  const poll = options.poll ?? DEFAULT_POLL
  const staleAfter = options.stale_after ?? options.staleAfter ?? DEFAULT_STALE_AFTER

  const budget = Math.max(0, timeout)
  const deadline = monotonic() + budget
  const key = normcase(abspath(target))
  const threadLock = threadLockFor(key)
  if (!threadLock.acquire(budget)) {
    throw new LockTimeout(
      `等待 ${target} 的**线程锁**超时（总预算 ${budget.toFixed(3)}s）：`
      + '同一进程内已有线程持有该路径的锁，且未在预算内释放',
    )
  }
  let inner
  try {
    const remaining = Math.max(0, deadline - monotonic())
    inner = fileLock(target, { timeout: remaining, poll, stale_after: staleAfter })
  } catch (error) {
    // 线程层获取成功后**必须**释放；第二层取锁失败（超时/越界）也要走这里。
    threadLock.release()
    throw error
  }

  let released = false
  return {
    lockDir: inner.lockDir,
    lock_dir: inner.lockDir,
    release() {
      if (released) return
      released = true
      try {
        inner.release()
      } finally {
        threadLock.release()
      }
    },
  }
}

/**
 * 回调式包装：取文件锁 → 执行 `body(lockDir)` → 无论成败都释放（等价 `with file_lock(...)`）。
 *
 * **`body` 可以是 `async`**：返回 thenable 时锁会一直持有到它**结算**（resolve 或 reject）
 * 之后才释放。这不是可选的修饰——旧实现用 `try { return body(...) } finally { release() }`，
 * `body` 返回 Promise 时 `finally` 在**函数返回的瞬间**就跑完了，`await` 之后的临界区
 * 全部落在锁外，互斥彻底失效（两个写者同时进临界区，读-改-写丢更新）。
 *
 * 因此调用方要么写同步 body，要么写 `async` body 并 `await withFileLock(...)`；
 * 两者都正确。注意本锁**不可重入**（见模块头），`async` body 里不要再次获取同一路径的锁。
 *
 * @param {string} target - 被保护的目标路径。
 * @param {object} [options] - 同 {@link fileLock}。
 * @param {(lockDir: string) => unknown} body - 临界区；可返回 Promise（也可是 `async` 函数）。
 * @returns {unknown} `body` 的返回值；`body` 返回 Promise 时返回一个在锁释放后结算的 Promise。
 * @throws {LockError|LockTimeout} 取锁失败时（此时 `body` 从未被调用）。
 */
export function withFileLock(target, options, body) {
  const handle = fileLock(target, options)
  let result
  try {
    result = body(handle.lockDir)
  } catch (error) {
    handle.release()
    throw error
  }
  if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
    return Promise.resolve(result).finally(() => handle.release())
  }
  handle.release()
  return result
}

/**
 * 回调式包装：取线程+进程双层锁 → 执行 `body(lockDir)` → 无论成败都释放
 * （等价 `with path_lock(...)`）。
 *
 * **`body` 可以是 `async`**，语义与 {@link withFileLock} 完全一致：返回 thenable 时，
 * 线程层与文件层两层锁都保持到它**结算之后**才释放。旧实现在 `finally` 里同步释放，
 * `await` 之后的临界区落在锁外——对线程层尤其致命，因为同进程的两个"写者"正是靠它互斥。
 *
 * @param {string} target - 被保护的目标路径。
 * @param {object} [options] - 同 {@link pathLock}。
 * @param {(lockDir: string) => unknown} body - 临界区；可返回 Promise（也可是 `async` 函数）。
 * @returns {unknown} `body` 的返回值；`body` 返回 Promise 时返回一个在两层锁都释放后结算的 Promise。
 * @throws {LockError|LockTimeout} 取锁失败时（此时 `body` 从未被调用）。
 */
export function withPathLock(target, options, body) {
  const handle = pathLock(target, options)
  let result
  try {
    result = body(handle.lockDir)
  } catch (error) {
    handle.release()
    throw error
  }
  if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
    return Promise.resolve(result).finally(() => handle.release())
  }
  handle.release()
  return result
}

export default {
  LockError,
  LockTimeout,
  ThreadLock,
  HEARTBEAT_INTERVAL,
  heartbeat,
  fileLock,
  lockPathFor,
  pathLock,
  threadLockFor,
  withFileLock,
  withPathLock,
}
