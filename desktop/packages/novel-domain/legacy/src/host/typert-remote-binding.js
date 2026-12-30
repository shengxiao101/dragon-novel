/**
 * Typert Remote 绑定：让网关认得出 `novelWorkshop` 这个 service。
 *
 * ## 为什么需要它（审计 H01，P0）
 *
 * `assets/typert-host.js` 声明 service key `novelWorkshop` 与 wire namespace
 * `novel-workshop`，`index.js` 用 `ctx.provide('novelWorkshop', scopeGuard(...))` 暴露服务。
 * 但运行时网关在**业务方法之前**执行 `validateBinding`
 * （`@deepseek-ai/dsh-api-gateway/lib/index.js:743-762` → `:998-1006`），它要求
 * `Reflect.get(originalOf(receiver), 'typertRemote')` 是一个满足 `readBinding`
 * （`:1007-1010`）四项条件的对象：
 *
 * ```text
 * isObject(value)                     // 是对象或函数
 * value.service   === original        // 严格同一对象（不是副本、不是内层被包住的那个）
 * value.serviceKey === serviceKey     // 'novelWorkshop'
 * typeof value.namespace === 'string'
 * value.namespace === namespace       // 'novel-workshop'
 * ```
 *
 * 缺了它，一次**正确**的 `POST /api/novel-workshop/settings` 会在业务方法之前拿到
 * `gateway/binding-invalid` —— 与"端点名拼错了"看起来完全不同，但界面看到的都是失败。
 *
 * ## 为什么不 import `@deepseek-ai/dsh-typert-protocol`
 *
 * 协议包导出了 `bindTypertRemote(service, serviceKey, { namespace })`
 * （`dsh-typert-protocol/lib/index.js:64-73`），语义与本文件完全一致。但本插件的硬约束是
 * **不 import 任何 `@deepseek-ai/*` 值**（`package.json` 无运行时依赖，`install.ps1` 把包
 * 放在任何 profile 的 `node_modules` 里都能加载）。为一个四个字段的冻结对象新增一条运行时
 * 依赖，代价是"在没有该包的部署里整个插件加载失败"，收益是省掉下面这十几行。
 *
 * 所以这里是**本地等价实现**，并逐字满足 `readBinding` 的四项条件；`tests/host-rpc-binding.test.mjs`
 * 把四条断言照抄成测试，`tests/host-rpc-gateway.test.mjs` 用**真实网关**再验证一次。
 * 两个文件合起来是"本地实现与协议包等价"这句话的证据。
 *
 * ## 绑定必须挂在最外层对象上
 *
 * `scopeGuard` 与 `authorizationGuard` 各自返回一个**新对象**。网关看到的是
 * `ctx.get('novelWorkshop')` 返回的那一个 —— `scopeGuard` 的最外层产物。绑定写在内层
 * （例如原始 `projectService`）上，网关读不到：它读的是 `originalOf(ctx.get(...))`。
 * 这一点在 `index.js` 的 `ctx.provide(...)` 处显式传下来，并由测试钉住。
 *
 * @module host/typert-remote-binding
 */

/**
 * 网关读取绑定所用的属性名。
 *
 * 这是**字面量**，不是可以改的常量：`dsh-api-gateway` 里写的是
 * `Reflect.get(original, 'typertRemote')`。改这个名字会让网关读不到绑定。
 *
 * @type {string}
 */
export const TYPERT_REMOTE_PROPERTY = 'typertRemote'

/**
 * 协议包在原型上写 Remote 方法 marker 所用的属性名。
 *
 * 与 `dsh-typert-protocol/lib/index.js:56` 的 `REMOTE_METHOD_DESCRIPTOR` 一致。
 *
 * @type {string}
 */
export const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/**
 * endpoint 段（namespace / method / service key）允许的字符表。
 *
 * 与协议包 `isTypertRemoteSegment`（`dsh-typert-protocol/lib/index.js:47-55`）一致：网关把
 * `${namespace}/${method}` 当作一条 URL 路径段来拼，一个带 `/`、空格或 `#` 的 namespace
 * 拼出来的 endpoint 在路由层就分不开了。
 *
 * @type {RegExp}
 */
const SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/u

/**
 * 校验一个 endpoint 段。
 *
 * @param {string} subject - 出错时的中文说明主语。
 * @param {unknown} value - 待校验的值。
 * @returns {void}
 * @throws {TypeError} 当值不是合法的 endpoint 段时。
 */
function validateSegment(subject, value) {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..' || !SEGMENT_PATTERN.test(value)) {
    throw new TypeError(
      `typert-remote-binding: ${subject} 必须是只含 RPC endpoint 段字符（字母、数字、_ $ . -）的非空字符串，实际是 ${JSON.stringify(value)}`,
    )
  }
}

/**
 * 造一个网关能接受的 `typertRemote` 绑定。
 *
 * 返回的对象是**冻结**的：`service` / `serviceKey` / `namespace` 任何一个被后来者改写，
 * 网关都会在每一次调用上返回 `gateway/binding-invalid`，而失败点离改写点很远。冻结把一个
 * 安静的运行时失败变成一个立即抛出的赋值错误。
 *
 * 与协议包 `bindTypertRemote`（`dsh-typert-protocol/lib/index.js:64-73`）的行为一致：
 * `namespace` 省略时回落到 `serviceKey`。
 *
 * @param {object} service - 网关看到的那个 service 对象**本身**（不是副本）。
 * @param {string} serviceKey - 精确的 Cordis service key，本插件是 `novelWorkshop`。
 * @param {{namespace?: string}} [options] - 可选的、与 service key 不同的 wire namespace。
 * @returns {Readonly<{service: object, serviceKey: string, namespace: string}>} 冻结的绑定。
 */
export function bindTypertRemote(service, serviceKey, options = {}) {
  validateSegment('service key', serviceKey)
  const namespace = options?.namespace ?? serviceKey
  validateSegment('namespace', namespace)
  return Object.freeze({ service, serviceKey, namespace })
}

/**
 * 把 `typertRemote` 挂在一个服务对象上。
 *
 * 返回绑定，同时**就地**写入 `service.typertRemote` —— 网关读的是
 * `Reflect.get(original, 'typertRemote')`，只返回不写入等于什么都没做。
 *
 * 写入用 `Object.defineProperty` 而不是赋值：一个可枚举的自有属性会进入
 * `Object.keys(service)`，而 `scopeGuard` 的构造循环、`tools/check-remote-arity.mjs`
 * 的服务成员枚举、以及若干测试都遍历那个列表。绑定是**元数据**，不是服务成员，所以它
 * 不可枚举。
 *
 * @param {object} service - 要挂载的服务对象。
 * @param {string} serviceKey - 精确的 Cordis service key。
 * @param {{namespace?: string}} [options] - 可选 namespace。
 * @returns {Readonly<object>} 写进去的那个绑定。
 */
export function attachTypertRemote(service, serviceKey, options = {}) {
  const binding = bindTypertRemote(service, serviceKey, options)
  Object.defineProperty(service, TYPERT_REMOTE_PROPERTY, {
    value: binding,
    enumerable: false,
    writable: false,
    configurable: true,
  })
  return binding
}

/**
 * 读取一个服务对象上的 Remote 方法 marker，形状与协议包 `remoteMethods` 一致。
 *
 * 网关的 **SRC 回退路径**（`collectSrcClaims` / `resolveSrcDescriptor`）读的就是这个：它按
 * `ctx.reflect.props` 里每个 `type === 'service'` 的 key 找 `typertRemote`，再读
 * `remoteMethods(original)` 的原型 marker。严格 descriptor 路径不走这里，但一个同时满足两条
 * 路径的服务对象才是完整的 —— 严格定义被撤回后（`hasSeen` 为真）网关会拒绝回退，而只有
 * marker 而没有严格定义的组合下，回退是唯一能救回来的路。
 *
 * 对没有 marker 的对象返回**空数组**而不是抛错：网关会对组合里的**每一个** service 调用它，
 * 抛错会把"本插件没标记"升级成"整张 claims 表算不出来"。
 *
 * @param {object} service - 服务对象。
 * @returns {object[]} marker 的快照（浅拷贝，调用方改不动内部记录）。
 */
export function remoteMethodsOf(service) {
  if (service === null || typeof service !== 'object') return []
  const prototype = Object.getPrototypeOf(service)
  if (prototype === null) return []
  const property = Object.getOwnPropertyDescriptor(prototype, REMOTE_METHOD_DESCRIPTOR)
  if (property === undefined) return []
  const descriptor = property.value
  if (descriptor === null || typeof descriptor !== 'object') return []
  if (descriptor.version !== 1) return []
  const methods = descriptor.methods
  if (!Array.isArray(methods)) return []
  return methods.map((marker) => ({ ...marker }))
}

/**
 * 在服务对象的原型上写入 Remote 方法 marker。
 *
 * 与协议包 `mark`（`dsh-typert-protocol/lib/index.js:154-174`）写出的形状一致：一个
 * `{ version: 1, methods: [...] }` 的冻结记录，每个 method 带 `{ method, invocation }`。
 * 这里没有 decorator 可用（纯 JS + JSDoc，无 TypeScript 编译期），所以 marker 是**手工**写的。
 *
 * 每个方法都标记为 `invocation: { kind: 'direct' }`：本插件的 Remote 都直接在
 * `novelWorkshop` 上解析实现，没有 Context receiver。
 *
 * @param {object} service - 服务对象；marker 写在它的原型上。
 * @param {string[]} methods - 方法名。
 * @returns {object[]} 写进去的 marker。
 */
export function markRemoteMethodsOn(service, methods) {
  const prototype = Object.getPrototypeOf(service)
  if (prototype === null) {
    throw new TypeError('typert-remote-binding: 无法在一个没有原型的对象上标记 Remote 方法')
  }
  const existing = remoteMethodsOf(service)
  const seen = new Set(existing.map((marker) => marker.method))
  const added = []
  for (const method of methods) {
    if (seen.has(method)) continue
    seen.add(method)
    added.push(Object.freeze({ method, invocation: Object.freeze({ kind: 'direct' }) }))
  }
  if (added.length === 0) return existing
  Object.defineProperty(prototype, REMOTE_METHOD_DESCRIPTOR, {
    value: Object.freeze({ version: 1, methods: Object.freeze([...existing, ...added]) }),
    configurable: true,
    writable: true,
    enumerable: false,
  })
  return remoteMethodsOf(service)
}