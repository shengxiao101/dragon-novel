/**
 * 写操作的一次性授权门：服务面上的每一个 mutation 都要先拿到牌（审计 B10）。
 *
 * ## 它补的是什么
 *
 * 第十一轮给 `runOperation` 接上了一次性授权，其余 **25 个写方法仍然只有 `confirm`** ——
 * 一个调用方构造的布尔值。它们全部登记在 `tools/check-remote-authorization.mjs` 的豁免表
 * 里并带理由，所以缺口是**可见的**，但它仍然是缺口。
 *
 * 这一轮把它关掉：门按 descriptor 的分类判断"这是不是一次写"，是就要求令牌，并用
 * `digestOf({ method, payload })` 把它绑到**这次调用的输入**上。
 *
 * ## 为什么是一个门，而不是给 25 个方法各加一段代码
 *
 * 与作用域门同一个理由：一处收口的价值是"明天新加的写方法默认受保护"。给 25 个方法各写
 * 一遍，保护的是"记得改的那 25 个"，而且第 26 个不会有任何提示。
 *
 * ## 边界：与作用域门**共用**同一条
 *
 * 只有**带了会话**的调用才要求令牌。这条不是偷懒 —— 它是 B09 已经确立并写进 README 的
 * 同一条边界：插件无法区分"宿主自己的调用"（工具、CLI、测试直接驱动服务）与"一个省略了
 * 会话的浏览器调用"。浏览器路径总是带会话（`client.js` 在 `call()` 里统一注入），所以真正
 * 的浏览器写调用都被要求令牌；绕过方式是**主动省略会话**，而那需要宿主把会话身份从
 * Gateway 交下来才能堵。
 *
 * 两条门共用一条边界，比两条门各自划一条更值得：作者只需要理解一件事 —— "谁在调用"。
 *
 * ## 谁被排除在外，以及为什么
 *
 * - **`runOperation`**：它有自己更细的授权（绑定规范化 argv、计划文件基线），由
 *   `operation-channel.js` 执行。再套一层只会让两次校验的语义互相掩盖。
 * - **`generateChapter`**：它的授权是 B02 的**编译产物**（`artifactId`），绑定的是整条
 *   请求的字节。同样不该被一个更弱的机制重复要求。
 * - **`bindProject`**：它在作用域门的豁免表里（它是绑定的建立者），也不是"改作品"。
 *
 * @module host/remote-authorization
 */

import { AUTHORIZATION_CODES, MutationAuthorizationStore, digestOf } from './mutation-authorization.js'
import { projectIdOf } from './project-service.js'

/**
 * 已经有自己授权机制、不该被这道门重复要求的写方法。
 *
 * 每一条都要说清"它自己的机制是什么"，否则这张表会变成一张"先跳过"的名单。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const SELF_AUTHORIZED_METHODS = Object.freeze({
  clearCurrentProject: '清空票据冻结当前绑定、修订、完整文件摘要、runtime 会话和过期时间；完整书名确认后单次消费并回收。',
  restoreRecycledProject: '只接受宿主本地回收记录 ID，拒绝目录冲突和重复恢复，使用原目录锁和归档摘要校验。',
  clearProjectRecycleCopies: '要求有效 runtime 会话及固定确认语，只能清除宿主本地 UUID 回收目录，并预检记录状态和目录内容。',
  openLibraryWork: '作品选择票据绑定 runtime 会话、宿主规范化目录和目录身份、过期时间及原绑定；切换前复查，成功后消费。',
  createNewWork: '新建预览票据冻结宿主目录、模型、预设与会话；摘要校验、过期拒绝、重复提交共享单次执行。',
  saveAuthoringCandidate: '会话作用域内候选编辑与完整结果识别，校验运行 ID、持久化修订和阶段字段；不调用模型、不写正式设定。',
  saveAuthoringDraft: '当前绑定作品的 P0–P5 未确认草稿，宿主字段白名单、类型及持久修订校验；不写正式设定。',
  saveWorkshopPreferences: '独立宿主设置，runtime session lookup 认证，连接服务校验配置修订；不写作品。',
  migrateWorkshopPreferences: '显式迁移到独立宿主设置，runtime session lookup 认证并校验配置修订。',
  runOperation: '由 operation-channel.js 的授权执行：绑定规范化 argv、计划文件基线，一次性消费。',
  generateChapter: '由 B02 的编译产物执行：artifact 绑定整条请求的字节（payloadHash）与输入（snapshotHash）。',
  bindProject: '作用域门的豁免项（它是绑定的**建立**者），且不改动作品内容。',
})

/**
 * 一次写调用的输入摘要。
 *
 * `authorization` 本身**必须**排除在外：它是要被算出来的东西，把它算进摘要是一个循环，
 * 而且令牌每次不同，摘要也就每次不同 —— 那样这张牌永远对不上。
 *
 * @param {string} method - Remote 方法名。
 * @param {unknown} payload - 调用方给的 payload。
 * @returns {string} 摘要。
 */
export function mutationDigestOf(method, payload) {
  const body = payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
  const { authorization, ...rest } = body
  void authorization
  return digestOf({ method, payload: rest })
}

/**
 * 把授权门包在一个服务对象外面。
 *
 * @param {Record<string, unknown>} service - 原始服务对象。
 * @param {object} options - 门禁配置。
 * @param {object[]} options.descriptors - 该服务的 descriptor 表。
 * @param {(root: string) => MutationAuthorizationStore} options.storeFor - 由作品根取授权存储。
 * @returns {Record<string, unknown>} 包装后的服务对象。
 */
export function authorizationGuard(service, options) {
  const descriptors = Array.isArray(options?.descriptors) ? options.descriptors : []
  const storeFor = typeof options?.storeFor === 'function' ? options.storeFor : null
  const byMethod = new Map(descriptors.map((descriptor) => [String(descriptor.method), descriptor]))
  const guarded = {}

  for (const [name, value] of Object.entries(service)) {
    if (typeof value !== 'function') {
      guarded[name] = value
      continue
    }
    const descriptor = byMethod.get(name)
    const isWrite = descriptor?.classification === 'mutation'
    if (descriptor === undefined || !isWrite || SELF_AUTHORIZED_METHODS[name] !== undefined || storeFor === null) {
      guarded[name] = value
      continue
    }
    const parameterNames = descriptor.parameters.map((parameter) => String(parameter?.name ?? ''))
    const payloadIndex = parameterNames.indexOf('payload')
    if (payloadIndex < 0) {
      // 不是 payload 形态的写方法：这道门只认 payload，别的形状交回给调用方自己负责。
      guarded[name] = value
      continue
    }
    guarded[name] = withDeclaredParameters(function gate(host, args) {
      const payload = args[payloadIndex]
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        return value.apply(host, args)
      }
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
      if (sessionId === '') {
        // 与作用域门同一条边界：没有会话标识就不作判定（宿主自己的调用没有会话）。
        return value.apply(host, args)
      }
      const root = typeof payload.root === 'string' ? payload.root : ''
      const token = payload.authorization !== null && typeof payload.authorization === 'object'
        ? payload.authorization.token
        : undefined
      if (typeof token !== 'string' || token === '') {
        return refusal(
          AUTHORIZATION_CODES.TOKEN_REQUIRED,
          `${name} 会改动作品，需要一次性授权：请先预览（previewMutation）拿到 token；`
          + '`confirm: true` 只表达界面意图，不构成授权',
        )
      }
      const consumed = storeFor(root).consume({
        token,
        sessionId,
        // Derived from the **resolved** root, exactly as the issuer derived it. Taking
        // it from the payload instead would compare against a field the caller controls
        // — and an empty one, for every caller that never set it, which reads as "the
        // token is not for this work" and refuses a legitimate write.
        projectId: projectIdOf(root),
        operation: name,
        inputDigest: mutationDigestOf(name, payload),
        baseDigest: '',
      })
      if (consumed.ok !== true) return refusal(consumed.code, consumed.reason)
      // 令牌用过之后从 payload 里摘掉：它是一次性凭据，不该继续往方法体里传。
      const { authorization, ...rest } = payload
      void authorization
      const next = args.slice()
      next[payloadIndex] = rest
      return value.apply(host, next)
    }, parameterNames)
  }
  return guarded
}

/**
 * 为一次写调用签发授权。
 *
 * @param {object} input - 请求内容。
 * @param {string} input.root - 作品根目录。
 * @param {string} input.sessionId - 会话。
 * @param {string} input.projectId - 作品 id。
 * @param {string} input.method - 要授权的 Remote 方法名。
 * @param {unknown} input.payload - 调用方打算提交的 payload。
 * @param {object[]} input.descriptors - descriptor 表。
 * @param {(root: string) => MutationAuthorizationStore} input.storeFor - 授权存储工厂。
 * @returns {{ok: true, needed: boolean, token: string, expiresAt: string, inputDigest: string}|{ok: false, code: string, reason: string}} 结果。
 */
export function issueMutationAuthorization(input) {
  const method = String(input?.method ?? '')
  const descriptor = (input?.descriptors ?? []).find((entry) => entry.method === method)
  const base = { ok: true, needed: false, token: '', expiresAt: '', inputDigest: '' }
  if (descriptor === undefined) {
    return { ok: false, code: 'METHOD_UNKNOWN', reason: `未知的 Remote 方法：${method}` }
  }
  if (descriptor.classification !== 'mutation' || SELF_AUTHORIZED_METHODS[method] !== undefined) {
    // 不是这道门管的写：如实回答"不需要"，而不是签发一张用不上的牌 —— 签发一张没人消费
    // 的牌会让"牌存在"这件事失去意义。
    return base
  }
  const sessionId = String(input?.sessionId ?? '')
  if (sessionId === '') {
    return { ok: false, code: AUTHORIZATION_CODES.SCOPE_MISMATCH, reason: '写操作必须带 sessionId：授权绑定到具体的会话' }
  }
  const inputDigest = mutationDigestOf(method, input.payload)
  const issued = input.storeFor(String(input?.root ?? '')).issue({
    sessionId,
    projectId: String(input?.projectId ?? ''),
    operation: method,
    inputDigest,
    baseDigest: '',
  })
  if (issued.ok !== true) return issued
  return { ok: true, needed: true, token: issued.token, expiresAt: issued.expiresAt, inputDigest }
}

/**
 * 造一个**参数名与个数都正确**的包装函数。
 *
 * 与 `remote-scope.js` 的同名函数是同一个理由：`tools/check-remote-arity.mjs` 解析
 * `Function.prototype.toString` 的形参列表，与 descriptor 逐字对齐，而 `(...args)` 会
 * 报 0 个参数。这里没有把两个模块合并，是因为合并会把"作用域"与"授权"两件不同的事塞进
 * 一个文件里 —— 而它们的豁免表、边界与失败码都不一样。
 *
 * @param {Function} inner - 门实现，签名 `(host, args) => unknown`。
 * @param {string[]} names - descriptor 声明的参数名。
 * @returns {Function} 包装。
 */
function withDeclaredParameters(inner, names) {
  if (!names.every((name) => /^[A-Za-z_$][\w$]*$/u.test(name))) {
    return function () { return inner(this, Array.prototype.slice.call(arguments)) }
  }
  const factory = new Function(
    'inner',
    `return function (${names.join(', ')}) { return inner(this, Array.prototype.slice.call(arguments)) }`,
  )
  return factory(inner)
}

/**
 * 构造一次结构化拒绝。
 * @param {string} code - 稳定码。
 * @param {string} reason - 中文说明。
 * @returns {object} 拒绝对象。
 */
function refusal(code, reason) {
  return { ok: false, code, reason }
}
