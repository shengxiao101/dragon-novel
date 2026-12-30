/**
 * 写操作的一次性授权（审计 B10）。
 *
 * ## 缺陷本身
 *
 * 审计的原话：`assets/typert-host.js` 声称只导出查询，实际表里包含设定写入、世界书增删改、
 * 绑定、生成、正文提交/回退与 `runOperation`。而 `runBrowserOperation` 对写操作主要检查
 * `confirm === true` —— **任何能调用这个方法的前端代码都能构造这个布尔值**。它没有绑定
 * 作者看过的计划、作品版本、参数或 Session。
 *
 * 换句话说：`confirm` 表达的是"界面上有人点了确定"，而不是"宿主确认过这次写是作者批准的
 * 那一次"。两者在单用户、无恶意代码的世界里看起来一样；一旦有任何第三方前端代码、扩展、
 * 或者一个被注入的脚本，它们就完全不是一回事。
 *
 * ## 本模块的模型：预览发牌，提交消费
 *
 * ```text
 *   预览（作者看到"会写什么"）              提交（作者点了确定）
 *   ─────────────────────────             ────────────────────
 *   previewOperation                        runOperation
 *        ↓                                       ↓
 *   规范化 argv 摘要 + 基线摘要           带着 token 回来
 *        ↓                                       ↓
 *   签发一次性 token ────────────────────▶ 重新校验 + 原子消费
 *   （写进作品运行时目录）                  （用掉就作废）
 * ```
 *
 * token 绑定六件事，任何一件对不上都拒绝：
 *
 * | 绑定 | 防的是 |
 * |---|---|
 * | `sessionId` | 另一个会话拿走了这个 token |
 * | `projectId` | 另一个作品拿走了这个 token |
 * | `operation` | 把"批准 apply"改成"执行 apply-migration" |
 * | `inputDigest` | 批准之后**改了参数**再提交 |
 * | `baseDigest` | 批准之后**计划文件被换掉**（基线变了） |
 * | `expiresAt` | 一份很久以前签发的牌被翻出来用 |
 *
 * **一次性**：消费是原子的（锁内读改写），第二次提交拿到 `AUTH_TOKEN_ALREADY_CONSUMED`
 * 而不是"再执行一遍"。并发双提交里只有一个能赢。
 *
 * ## `confirm` 现在是什么
 *
 * 它仍然被接受，但只表达**界面意图**：调用方要先拿到 token，再带 `confirm: true` 提交。
 * 少了 token 就是 `AUTH_TOKEN_REQUIRED`，无论 `confirm` 传什么。把两者分开的意义是：
 * 前者可以被任何前端代码构造，后者不能 —— 它必须先向 Host 要，而 Host 只在**完整的、
 * 可审阅的输入**上签发。
 *
 * @module host/mutation-authorization
 */

import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteJson } from '../lib/fsx.js'
import { sha256Text } from '../lib/hashing.js'
import { canonicalJson } from '../lib/json.js'
import { LockError, LockTimeout, pathLock } from '../runtime/locking.js'

/** 本模块报出的稳定码。 */
export const AUTHORIZATION_CODES = Object.freeze({
  /** 写操作没有携带授权 token。 */
  TOKEN_REQUIRED: 'AUTH_TOKEN_REQUIRED',
  /** token 形状非法，或存储里没有这一张。 */
  TOKEN_UNKNOWN: 'AUTH_TOKEN_UNKNOWN',
  /** 超过有效期。 */
  TOKEN_EXPIRED: 'AUTH_TOKEN_EXPIRED',
  /** 已经被消费过：一次性授权不能重放。 */
  TOKEN_ALREADY_CONSUMED: 'AUTH_TOKEN_ALREADY_CONSUMED',
  /** 会话或作品对不上。 */
  SCOPE_MISMATCH: 'AUTH_SCOPE_MISMATCH',
  /** 操作名对不上：批准的和要执行的不是同一个操作。 */
  OPERATION_MISMATCH: 'AUTH_OPERATION_MISMATCH',
  /** 参数在批准之后被改动过。 */
  INPUT_CHANGED: 'AUTH_INPUT_CHANGED',
  /** 基线（计划文件、目标文件）在批准之后被改动过。 */
  BASE_CHANGED: 'AUTH_BASE_CHANGED',
  /** 授权存储损坏。 */
  STORE_CORRUPT: 'AUTH_STORE_CORRUPT',
  /** 另一个进程正持有授权存储的锁，预算用尽。 */
  STORE_LOCKED: 'AUTH_STORE_LOCKED',
})

/** 授权存储所在的运行时目录（相对作品根）。 */
export const AUTHORIZATION_DIRECTORY = '.novel-runtime/authorizations'

/** token 的默认有效期（秒）。 */
export const AUTHORIZATION_TTL_SECONDS = 900

/**
 * token 的形状。
 *
 * 与编译产物 id 同理：token 会被拼进文件路径，所以必须在**入口**就拒绝一切可能逃出目录
 * 的写法，而不是指望调用方不传坏值。
 */
const TOKEN_PATTERN = /^MA-[0-9a-f]{32}$/u

/** 等待授权存储锁的默认预算（秒）。 */
export const AUTHORIZATION_LOCK_TIMEOUT = 10.0

/**
 * 规范化 JSON 摘要。
 *
 * 用**固定键序**：`JSON.stringify` 的键序取决于构造顺序，同一份 argv 用不同顺序拼出来会
 * 得到不同摘要 —— 那会让"参数没变"被误判成"参数变了"，作者每提交一次就要重新预览一次。
 *
 * @param {unknown} value - 待摘要的值。
 * @returns {string} 小写十六进制 sha256。
 */
export function digestOf(value) {
  return sha256Text(canonicalJson(value ?? null))
}

/**
 * 一次写操作的**规范化输入**。
 *
 * argv 逐项 `String()`：`--plan` 与 `--plan=…` 是两种写法，但同一份输入不该因为写法不同
 * 而得到不同的摘要。这里只做规范化，不做语义等价判断 —— 那属于各个命令自己的 argv 解析。
 *
 * @param {object} input - `{ operation, argv }`。
 * @returns {{operation: string, argv: string[]}} 规范化后的输入。
 */
export function normalizeOperationInput(input) {
  return {
    operation: String(input?.operation ?? ''),
    argv: (Array.isArray(input?.argv) ? input.argv : []).map((item) => String(item)),
  }
}

/**
 * 规范化输入的摘要。
 * @param {object} input - `{ operation, argv }`。
 * @returns {string} 摘要。
 */
export function inputDigestOf(input) {
  return digestOf(normalizeOperationInput(input))
}

/**
 * 一次性写授权的存储。
 *
 * 落在 `<作品根>/.novel-runtime/authorizations/<token>.json`：**按作品隔离**。授权是关于
 * 某个作品的某次写的，把它放进共享目录只会制造"另一个作品读到它"的机会。
 */
export class MutationAuthorizationStore {
  /**
   * @param {string} projectRoot - 作品根目录。
   */
  constructor(projectRoot) {
    this.project_root = String(projectRoot)
    this.root = join(this.project_root, ...AUTHORIZATION_DIRECTORY.split('/'))
  }

  /**
   * token 对应的文件路径。
   * @param {string} token - 授权 token。
   * @returns {string} 绝对路径。
   * @throws {Error} `AUTH_TOKEN_UNKNOWN`：形状非法。
   */
  pathOf(token) {
    const value = String(token ?? '')
    if (!TOKEN_PATTERN.test(value)) {
      const error = new Error(`${AUTHORIZATION_CODES.TOKEN_UNKNOWN}: 非法的授权 token ${JSON.stringify(value)}`)
      error.name = 'MutationAuthorizationError'
      throw error
    }
    return join(this.root, `${value}.json`)
  }

  /**
   * 签发一张一次性授权。
   *
   * @param {object} input - 授权内容。
   * @param {string} input.sessionId - 请求授权的会话。
   * @param {string} input.projectId - 作品 id。
   * @param {string} input.operation - 操作名。
   * @param {string} input.inputDigest - 规范化输入的摘要。
   * @param {string} [input.baseDigest] - 基线摘要（计划文件等）；没有基线时传空串。
   * @param {number} [input.ttlSeconds] - 有效期秒数。
   * @param {string} [input.now] - 当前时刻（ISO），用于让测试可复现。
   * @returns {{ok: true, token: string, expiresAt: string, authorization: object}|{ok: false, code: string, reason: string}} 结果。
   */
  issue(input) {
    const sessionId = String(input?.sessionId ?? '')
    if (sessionId === '') {
      return { ok: false, code: AUTHORIZATION_CODES.SCOPE_MISMATCH, reason: '缺少 sessionId：写授权必须绑定到具体的会话' }
    }
    const operation = String(input?.operation ?? '')
    if (operation === '') {
      return { ok: false, code: AUTHORIZATION_CODES.OPERATION_MISMATCH, reason: '缺少 operation' }
    }
    const ttl = Number.isFinite(input?.ttlSeconds) && Number(input.ttlSeconds) > 0
      ? Number(input.ttlSeconds)
      : AUTHORIZATION_TTL_SECONDS
    const issuedAt = typeof input?.now === 'string' && input.now !== '' ? input.now : new Date().toISOString()
    const issuedMs = Date.parse(issuedAt)
    if (!Number.isFinite(issuedMs)) {
      return { ok: false, code: AUTHORIZATION_CODES.STORE_CORRUPT, reason: `无法解析签发时刻 ${JSON.stringify(issuedAt)}` }
    }
    // token 由内容派生：同一份输入重复预览会得到同一张牌（幂等），而不是在磁盘上堆一串
    // 等价授权。nonce 因此来自**内容**而不是随机数 —— 随机 nonce 会让"重放"变成
    // "另一个 token"，从而绕过一次性检查。
    const token = `MA-${digestOf({
      sessionId,
      projectId: String(input?.projectId ?? ''),
      operation,
      inputDigest: String(input?.inputDigest ?? ''),
      baseDigest: String(input?.baseDigest ?? ''),
      issuedAt,
    }).slice(0, 32)}`
    const authorization = {
      version: 1,
      token,
      sessionId,
      projectId: String(input?.projectId ?? ''),
      operation,
      inputDigest: String(input?.inputDigest ?? ''),
      baseDigest: String(input?.baseDigest ?? ''),
      issuedAt,
      expiresAt: new Date(issuedMs + ttl * 1000).toISOString(),
      consumedAt: null,
    }
    try {
      atomicWriteJson(this.pathOf(token), authorization)
    } catch (error) {
      return { ok: false, code: AUTHORIZATION_CODES.STORE_CORRUPT, reason: `授权无法落盘：${String(error?.message ?? error)}` }
    }
    return { ok: true, token, expiresAt: authorization.expiresAt, authorization }
  }

  /**
   * 读回一张授权。
   * @param {string} token - 授权 token。
   * @returns {{ok: true, authorization: object}|{ok: false, code: string, reason: string}} 结果。
   */
  load(token) {
    let target
    try {
      target = this.pathOf(token)
    } catch (error) {
      return { ok: false, code: AUTHORIZATION_CODES.TOKEN_UNKNOWN, reason: String(error?.message ?? error) }
    }
    if (!existsSync(target)) {
      return { ok: false, code: AUTHORIZATION_CODES.TOKEN_UNKNOWN, reason: `没有这张授权：${String(token)}；请重新预览` }
    }
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8').replace(/^\uFEFF/, ''))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, code: AUTHORIZATION_CODES.STORE_CORRUPT, reason: '授权文件的顶层不是对象' }
      }
      return { ok: true, authorization: parsed }
    } catch (error) {
      return { ok: false, code: AUTHORIZATION_CODES.STORE_CORRUPT, reason: `授权文件无法解析：${String(error?.message ?? error)}` }
    }
  }

  /**
   * 校验并**原子消费**一张授权。
   *
   * 校验顺序是刻意的，因为它决定了作者看到的错误码：
   *
   * 1. **存在与未消费** —— "这张牌还有没有效"是最先要回答的问题；
   * 2. **作用域** —— 会话 / 作品对不上，是"这张牌不是给你的"；
   * 3. **操作** —— 批准的是 apply，提交的是 apply-migration；
   * 4. **有效期** —— 牌本身有效，只是太久了；
   * 5. **输入与基线** —— 牌是给你的，但你改过东西了。
   *
   * 只有全部通过才写 `consumedAt`。写入在**锁内**完成，因此并发双提交只有一个能赢。
   *
   * @param {object} input - 提交内容。
   * @param {string} input.token - 授权 token。
   * @param {string} input.sessionId - 当前会话。
   * @param {string} input.projectId - 当前作品 id。
   * @param {string} input.operation - 要执行的操作。
   * @param {string} input.inputDigest - 当前规范化输入的摘要。
   * @param {string} [input.baseDigest] - 当前基线摘要。
   * @param {string} [input.now] - 当前时刻（ISO）。
   * @param {number} [input.timeout] - 锁预算（秒）。
   * @returns {{ok: true, authorization: object}|{ok: false, code: string, reason: string}} 结果。
   */
  consume(input) {
    let handle
    try {
      handle = pathLock(this.root, { timeout: Number.isFinite(input?.timeout) ? Number(input.timeout) : AUTHORIZATION_LOCK_TIMEOUT })
    } catch (error) {
      if (error instanceof LockTimeout || error instanceof LockError) {
        return { ok: false, code: AUTHORIZATION_CODES.STORE_LOCKED, reason: `授权存储正被另一个进程占用：${error.message}` }
      }
      throw error
    }
    try {
      const loaded = this.load(input?.token)
      if (loaded.ok !== true) return loaded
      const authorization = loaded.authorization

      if (authorization.consumedAt !== null && authorization.consumedAt !== undefined) {
        return {
          ok: false,
          code: AUTHORIZATION_CODES.TOKEN_ALREADY_CONSUMED,
          reason: `这张授权已于 ${String(authorization.consumedAt)} 使用过：一次性授权不能重放，请重新预览`,
        }
      }
      if (String(authorization.sessionId ?? '') !== String(input?.sessionId ?? '')
        || String(authorization.projectId ?? '') !== String(input?.projectId ?? '')) {
        return {
          ok: false,
          code: AUTHORIZATION_CODES.SCOPE_MISMATCH,
          reason: '这张授权不是给当前会话 / 当前作品的',
        }
      }
      if (String(authorization.operation ?? '') !== String(input?.operation ?? '')) {
        return {
          ok: false,
          code: AUTHORIZATION_CODES.OPERATION_MISMATCH,
          reason: `批准的是 ${String(authorization.operation)}，提交的是 ${String(input?.operation)}`,
        }
      }
      const now = typeof input?.now === 'string' && input.now !== '' ? input.now : new Date().toISOString()
      const expiresAt = Date.parse(String(authorization.expiresAt ?? ''))
      if (!Number.isFinite(expiresAt)) {
        return { ok: false, code: AUTHORIZATION_CODES.STORE_CORRUPT, reason: '授权缺少可解析的 expiresAt' }
      }
      if (Date.parse(now) >= expiresAt) {
        return {
          ok: false,
          code: AUTHORIZATION_CODES.TOKEN_EXPIRED,
          reason: `这张授权已于 ${String(authorization.expiresAt)} 过期：请重新预览`,
        }
      }
      if (String(authorization.inputDigest ?? '') !== String(input?.inputDigest ?? '')) {
        return {
          ok: false,
          code: AUTHORIZATION_CODES.INPUT_CHANGED,
          reason: '预览之后参数被改动过：请重新预览再提交',
        }
      }
      if (String(authorization.baseDigest ?? '') !== String(input?.baseDigest ?? '')) {
        return {
          ok: false,
          code: AUTHORIZATION_CODES.BASE_CHANGED,
          reason: '预览之后计划文件（或它引用的基线）被改动过：请重新预览再提交',
        }
      }

      const consumed = { ...authorization, consumedAt: now }
      atomicWriteJson(this.pathOf(authorization.token), consumed)
      return { ok: true, authorization: consumed }
    } finally {
      handle.release()
    }
  }

  /**
   * 列出目录里现有的授权 token。
   * @returns {string[]} token 列表。
   */
  list() {
    if (!existsSync(this.root)) return []
    return readdirSync(this.root)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((token) => TOKEN_PATTERN.test(token))
      .sort()
  }

  /**
   * 清理已消费或已过期的授权。
   *
   * 一次性授权用过就不该留在盘上：留着只会让人以为还能用，而"能不能用"这个问题的答案
   * 已经写在文件里了 —— 那是最容易读错的一种状态。
   *
   * @param {object} [options] - 选项。
   * @param {string} [options.now] - 当前时刻（ISO）。
   * @returns {{removed: number, failed: number}} 清理结果。
   */
  prune(options = {}) {
    const now = Date.parse(typeof options.now === 'string' && options.now !== '' ? options.now : new Date().toISOString())
    let removed = 0
    let failed = 0
    for (const token of this.list()) {
      const target = join(this.root, `${token}.json`)
      let dead = false
      try {
        const parsed = JSON.parse(readFileSync(target, 'utf8'))
        const expiresAt = Date.parse(String(parsed?.expiresAt ?? ''))
        dead = (parsed?.consumedAt !== null && parsed?.consumedAt !== undefined)
          || !Number.isFinite(expiresAt)
          || now >= expiresAt
      } catch {
        dead = true
      }
      if (!dead) continue
      try {
        rmSync(target)
        removed += 1
      } catch {
        failed += 1
      }
    }
    return { removed, failed }
  }
}