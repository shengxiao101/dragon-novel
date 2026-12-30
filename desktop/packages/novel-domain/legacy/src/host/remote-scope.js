/**
 * 项目作用域门：浏览器的 Remote 只能作用于**本会话绑定的那个作品**（审计 B09）。
 *
 * ## 缺陷本身
 *
 * 多个 Remote 把 `root` 当作普通 JSON 参数或 `payload.root` 接收。项目 Remote 必须先由
 * Gateway 的 session lookup 解析运行时身份，再用 Host 绑定覆盖调用方给的 root；payload 里的
 * `sessionId` 是普通 JSON，不能用来挑选另一个会话的绑定。
 *
 * 这不是普通的 `../` 路径穿越：调用方可以提供一个**另一个合法绝对目录**，内部的相对路径
 * 检查不会拒绝。于是"打开作品 A 的会话"可以读写作品 B。
 *
 * ## 本模块的做法：一个拦截点，而不是六十个签名
 *
 * 门包在**服务对象**外面，在方法体之前运行。它靠 descriptor 声明的参数名定位调用方给的
 * `root` 与独立 runtime `sessionId`。带作品 root 的 payload Remote 将 lookup 作为第二个必需参数。
 *
 * ```text
 *   浏览器 ──▶ scopeGuard（解析会话 → 解析绑定 → 校验 root）
 *                    │
 *                    ├── 通过：把 root **换成**宿主解析出来的 canonical root
 *                    └── 不通过：结构化拒绝，方法体根本不执行
 * ```
 *
 * 一个容易被忽略的细节：门**替换**root，而不是只做校验。校验通过之后仍然使用调用方给的那
 * 个字符串，等于把"这两个路径指的是同一个目录"当成已经证明过的事实 —— 而 `C:\a\b` 与
 * `c:\a\b\.` 是两个不同的字符串。用宿主解析出来的那一个，后续所有路径拼接都以它为准。
 *
 * ## 两个方向的不对称（以及为什么读操作是**改道**而不是拒绝）
 *
 * 写操作在作用域无法确认时**拒绝**（fail closed）：写是不可逆的，"这次拿不准"的代价远
 * 小于"写错了作品"。这条能成立，是因为每个写方法的 result schema 都声明了 `code` /
 * `reason`，拒绝本身才是一个**合法响应** —— `tools/check-remote-authorization.mjs` 会断言
 * 这一点，否则一个没有这两个字段的 schema 会把拒绝投影成 `{ok:false}`，理由消失，界面
 * 只看到"失败了"。
 *
 * 已绑定会话的读操作则**改道**：把调用方给的 root 换成宿主解析出来的 canonical root，然后照常执行。
 * 不拒绝有两个理由，都指向同一件事 —— 拒绝在这里既不必要也不安全：
 *
 * - **它没有要保护的东西。** 读操作读的是本会话绑定的作品，而改道之后它读的**就是**
 *   那一个。作者看到的是自己的作品，而不是一句"作用域不匹配"。
 * - **它的 result schema 大多没有 `code` / `reason`。** `object()` 会把未声明的字段
 *   **投影掉**，于是拒绝会退化成 `{ok:false}`：界面拿到一个既没有理由也没有补救办法的
 *   失败。把 40 个只读方法的 schema 全加上这两个字段、再让 wire-shape 的"幽灵字段"检查
 *   接受它们，代价远大于收益。
 *
 * 改道的代价写在这里，不藏着：**调用方传入的 root 会被静默忽略**。这是有意的 ——
 * "浏览器说它想操作哪个目录"从来不是一个应当被尊重的输入。`summary(root)` 仍然返回一个
 * `root` 字段，那正是宿主解析出来的那一个，调用方可以据此发现自己的假设不成立。
 *
 * runtime 身份有效但没有作品绑定时，读操作会把 payload root 清空后交给业务方法，不能凭一个
 * 有效 session lookup 就读取任意作品。Gateway 缺少 lookup 参数会在方法执行前拒绝；无身份的本地
 * 内部调用仍保留原来的直接路径。哪些方法属于哪一类，是 {@link UNSCOPED_METHODS} 里的**数据**，由
 * `tools/check-remote-authorization.mjs` 断言覆盖完整 —— 新加一个取 root 的 Remote 却
 * 不登记，构建会失败。
 *
 * 预设资产另有一个固定的宿主本机库：仅 LOCAL_PRESET_METHODS 可选择这个目录，仍需可信
 * runtime 身份和原有写授权。它不是作品绑定；文件导入必须是 preset 类型，作品写操作不放行。
 *
 * @module host/remote-scope
 */

import { getBinding } from './project-binding-service.js'
import { projectIdOf } from './project-service.js'
import { attachTypertRemote, markRemoteMethodsOn } from './typert-remote-binding.js'
import {ensureSafeRoot} from '../lib/paths.js'

/** Only preset assets may use the host-owned local library without a work. */
export const LOCAL_PRESET_METHODS = Object.freeze([
  'listPresets','loadRevision','exportPreset','importPreset','importPresetFromText',
  'setPresetPromptEnabled','movePresetPrompt','setPresetPromptContent','setPresetSampling',
  'loadPresetLogitBias','savePresetLogitBias','diffPresetRevisions',
  'previewFileImport','commitFileImport',
])

/** 本模块报出的稳定码。 */
export const SCOPE_CODES = Object.freeze({
  /** 会话可解析、但调用方没有提供会话标识，而这个方法是必须可验证的。 */
  REQUIRED: 'PROJECT_SCOPE_REQUIRED',
  /** 调用方提供的 root 与会话绑定的作品不一致。 */
  MISMATCH: 'PROJECT_SCOPE_MISMATCH',
  /** 会话尚未绑定任何作品。 */
  UNBOUND: 'PROJECT_UNBOUND',
  /** 绑定指向的目录已经不在了。 */
  ROOT_MISSING: 'PROJECT_ROOT_MISSING',
  /** 目录存在但不是作品根。 */
  NOT_A_PROJECT: 'PROJECT_NOT_A_PROJECT',
  /**
   * 调用方**声明了一个身份**，但那个身份没有可用的绑定（审计 H02）。
   *
   * 与 {@link UNBOUND} 的区别是"谁在说谎"：`UNBOUND` 是"这个会话还没打开作品"，
   * `IDENTITY` 是"你自称的那个会话我解析不出绑定"。两者都不放行，但拒绝理由不同，
   * 而作者需要看到的是后者 —— 前者会让他去打开作品，那不会有帮助。
   */
  IDENTITY: 'PROJECT_IDENTITY_UNRESOLVED',
})

/**
 * 声明了身份、但**不把身份用于解析项目绑定**的方法。
 *
 * 这张表存在的原因是一条具体的边界，而不是方便：门在"自报身份查不到绑定"时一律拒绝
 * （H02 的核心收紧），而那条规则的前提是**方法要用身份去解析项目绑定**。有少数方法不满足
 * 这个前提 —— 它们按身份管理**自己的**会话级运行状态，根本不接触作品目录：
 *
 * - `generationState`：`generationState(sessionId)` 查的是"本会话有没有生成在跑"，参数里
 *   没有 `root`，实现里也没有 `getBinding`。对它套用"必须先绑定一部作品"，等于要求作者
 *   **打开一部作品才能问"有没有在生成"** —— 而界面在挂载时问的就是这一句。
 * - `cancelGeneration`：同一个状态机的另一面（取消本会话的生成）。它的结果 schema 声明了
 *   `code` / `reason`，所以即使将来收紧也不会投影掉理由。
 *
 * 表里的每一个方法都必须满足"实现里不出现 `getBinding` / `resolveProjectRoot` /
 * `bindSession`"，`tests/remote-scope.test.mjs` 会读源码断言这一点 —— 一个把 `getBinding`
 * 加进 `generationState` 的改动会让那条断言红，而不是让门静默地放行一次越权读。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const IDENTITY_FREE_METHODS = Object.freeze({
  projectRecycleRecords: '有效 runtime 会话读取宿主当前用户的本地回收元信息，客户端不能指定目录。',
  clearProjectRecycleCopies: '只清理宿主当前用户的本地回收副本，不接受客户端提供的路径。',
  restoreRecycledProject: '解绑后恢复入口，只接受宿主回收记录 ID；目标由日志限定，恢复不覆盖已有内容。',
  workLibrary: '仅发现真实会话工作区、自己的绑定和宿主管理目录，客户端不能指定扫描根。',
  chooseWorkDirectory: '宿主目录选择器返回作者选定的目录，仅签发本 runtime session 的短期选择票据。',
  browseWorkDirectory: '仅浏览宿主选择器已签发给本 runtime session 的目录票据。',
  openLibraryWork: '绑定建立入口：消费本 runtime session 的作品选择票据，复查目录身份、绑定基线和运行状态。',
  suggestNewWork: '按 runtime session 隔离灵感生成，只返回表单文本，不读写作品。',
  stopNewWorkSuggestion: '只停止本 runtime session 中请求标识匹配的灵感生成，不读写作品。',
  workshopPreferences: '读取宿主用户目录的工坊配置，无作品路径；身份来自独立 session lookup。',
  saveWorkshopPreferences: '写入宿主配置并校验修订，无作品写入；身份来自独立 session lookup。',
  migrateWorkshopPreferences: '显式迁移宿主旧模型配置，校验设置修订，不读写作品。',
  testWorkshopConnection: '按 runtime session 隔离连接测试，无作品路径。',
  stopWorkshopConnection: '停止本 runtime session 的连接测试，无作品路径。',
  generationState: '它按身份查**自己的**生成状态（`generationState(sessionId)`），参数里没有 root，实现里没有 getBinding。要求"先绑定作品"会让界面挂载时的第一句查询失败。',
  cancelGeneration: '同一个会话级状态机的另一面：取消的是本会话发起的那一次运行。它不接触作品目录，且结果 schema 声明了 code / reason，拒绝不会被投影掉。',
})

/**
 * 不需要作用域的方法，以及理由。
 *
 * 这张表是**门禁的输入**，不是绕过它的口子：`tools/check-remote-authorization.mjs` 断言
 * 每一个取 root 的方法要么被门保护，要么在这里给出理由，并且这里的每一条都还在表里。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const UNSCOPED_METHODS = Object.freeze({
  previewNewWork: '新建前尚无作品绑定：宿主只接受书名与创意，目标由宿主管理目录或本会话工作区授权确定。',
  createNewWork: '绑定建立入口：宿主冻结预览票据限定会话、目录、模型与预设，单次执行，不接受调用方目录。',
  // ## 逐个理由（H02 要求：收紧之前先说清哪一个真的需要无身份直通）
  //
  // 这张表在 H02 之后被逐个复核过。结论是**五个都留**，但每一个的理由被重新写了一遍，
  // 因为原来那几条理由里混着"sessionId 尚未由宿主身份解析"——那句话在 H02 之后不再成立。
  //
  // 判据是：**这个方法能不能在"不知道调用方是谁"的前提下被安全执行？** 能，才留在这里。
  bindProject: '它是绑定的**建立**者：调用它的时候会话按定义还没有绑定，要求"必须先绑定"是一个死循环。身份由 descriptor 的 session lookup 提供（H02），`root` 由作者通过宿主的工作区选择器选定 —— 而"选择器给的 root 是不是真的"是 H05 的 workspace grant 要回答的问题，不是这一层。',
  currentProject: '它按身份查**自己**的绑定，参数里没有 `root`，因此没有可越界的目录。它的身份也是 lookup（H02）：网关把解析出的 Session 交下来，调用方无法用别人的 id 问出别人的绑定 —— 查的是"我被绑到哪儿"，而"我"是运行时说的。',
  worldbookEntryFields: '返回字段目录（一个常量表），不接触任何作品目录，也不读任何会话状态。没有可越界的东西。',
  operationSurface: '返回浏览器可运行的操作清单（一个常量表），同上。',
  capabilityReport: '返回兼容性报告；`buildCapabilityReport({})` 不带 `projectRoot`，因此不接触任何作品目录。同上。',
  listWorks: '它的两个参数是**会话身份**与**一个 Host 签发的 grant token**，没有 `root` —— 作用域门那条按名字取 `root` 的判据对它无对象可用。范围由下面两层共同承担，而且**都不是这一层**：(1) `sessionId` 声明为 lookup（HOST-01），网关把运行时解析出的 Session 交下来，伪造或缺失的 id 在方法体之前就被拒；(2) 方法体自己在没有可解析身份时返回 `WORKSPACE_SESSION_REQUIRED`，并用 `grantedRootsWithSessions(session)` 只列**本会话**登记的根 —— 这正是 HOST-01 关掉的那件事：以前"没有身份"等于"列出所有会话登记的根"，也就是范围最大的一档。把 `process.cwd()` 当作"范围"是 H05 堵掉的另一件事，所以它既不落到直通分支，也不回落到 cwd。参数名 `workspaceRoot` 保留（它仍是 wire 字段），但语义是 token。',
})

/**
 * 取一个参数声明，按**名字**。
 *
 * @param {object[]} parameters - descriptor 的 `parameters`。
 * @param {string} name - 参数名。
 * @returns {object|null} 参数声明，或 `null`。
 */
function parameterNamed(parameters, name) {
  if (!Array.isArray(parameters)) return null
  return parameters.find((parameter) => String(parameter?.name ?? '') === name) ?? null
}

/**
 * 从一个**已解析的身份**里取出会话 id（审计 H02）。
 *
 * 两种形态都是合法的，而且它们的可信度**不同**，所以取值的函数同时回答"这是什么"：
 *
 * - `source: 'lookup'` 的参数由网关的 lookup provider 解析，交下来的是**运行时对象**
 *   （`dsh-session` 的 `Session`，`session.id` 来自它自己的 header）。调用方无法伪造它：
 *   wire 上只能给一个字符串，而字符串会被 provider 解析成对象，解析不出来就是
 *   `gateway/lookup-not-found`，方法体根本不会执行。
 * - `source: 'lookup'` 的顶层 `sessionId` 由 Gateway 先通过运行时 Session 解析，随后将
 *   Session 对象传到这里。Gateway 正常路径因此可信；测试/内部适配器可传已解析的字符串。
 * - `source: 'json'`（例如遗留 `payload.sessionId`）始终由调用方控制，不能证明调用者身份。
 *
 * @param {object|null} declaration - `sessionId` 参数的声明。
 * @param {unknown} value - 该参数位上的实参。
 * @returns {{id: string, trusted: boolean}|null} 身份，或 `null`（没有声明位 / 没有值）。
 */
export function identityOf(declaration, value) {
  if (declaration === null) return null
  if (value === null || value === undefined || value === '') return null
  // `Session` 对象的 id 来自它自己的 header；网关的 `resolveParameter` 只可能把**对象**
  // 放在 lookup 参数位上，所以这里的存在就是"已由运行时解析"的证据。
  if (declaration.source === 'lookup' && typeof value === 'object' && !Array.isArray(value) && typeof value.id === 'string' && value.id !== '') {
    return { id: value.id, trusted: true }
  }
  // 兼容：一个 lookup 参数位上直接给出 id 字符串（测试与内部调用会这样），仍视为可信 ——
  // 因为 wire 上的字符串本来就由 provider 解析，能走到方法体说明它已经被解析过。
  if (typeof value === 'string') return { id: value, trusted: declaration.source === 'lookup' }
  return null
}

/**
 * 从 descriptor 的参数名与实参里取出调用方给的 `root` 与身份。
 *
 * 只认三种已知形状，并且**按名字**而不是按位置：descriptor 是这条契约的唯一声明处，
 * 位置约定一旦变化，按位置取值的代码会安静地取到另一个参数。
 *
 * `identity` 与 `sessionId` 的区别是这一轮（H02）加上去的：`sessionId` 是"调用方写在
 * 哪个字段上"（用于报告与拒绝理由），`identity` 是"这个值能不能当作身份"（`trusted`
 * 表示它由运行时 lookup 解析而来）。把两件事合成一个字符串，正是原来那个缺陷的形状。
 *
 * @param {object[]} parameters - descriptor 的 `parameters`。
 * @param {unknown[]} args - 实参。
 * @returns {{root: string|null, sessionId: string|null, identity: {id: string, trusted: boolean}|null, payload: object|null}} 取到的值。
 */
export function scopeArgsOf(parameters, args) {
  const names = (Array.isArray(parameters) ? parameters : []).map((parameter) => String(parameter?.name ?? ''))
  const payloadIndex = names.indexOf('payload')
  if (payloadIndex >= 0) {
    const payload = args[payloadIndex]
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      return { root: null, sessionId: null, identity: null, payload: null }
    }
    const claimed = typeof payload.sessionId === 'string' ? payload.sessionId : null
    const sessionIndex = names.indexOf('sessionId')
    const declaration = parameterNamed(parameters, 'sessionId')
    const rawSession = sessionIndex >= 0 ? args[sessionIndex] : undefined
    const identity = sessionIndex >= 0
      ? identityOf(declaration, rawSession)
      : (claimed === null || claimed === '' ? null : { id: claimed, trusted: false })
    return {
      root: typeof payload.root === 'string' ? payload.root : null,
      // Separate runtime lookup is authoritative; payload.sessionId is only a
      // legacy fallback for old descriptors and is always marked untrusted.
      sessionId: identity?.id ?? claimed,
      identity,
      payload,
    }
  }
  const rootIndex = names.indexOf('root')
  const sessionIndex = names.indexOf('sessionId')
  const rawSession = sessionIndex >= 0 ? args[sessionIndex] : undefined
  const declaration = parameterNamed(parameters, 'sessionId')
  const identity = identityOf(declaration, rawSession)
  return {
    root: rootIndex >= 0 && typeof args[rootIndex] === 'string' ? args[rootIndex] : null,
    // 只有**非空**字符串形态才有 `sessionId` 可言：lookup 解析出来的对象不是调用方写的字段，
    // 而 `''` 是"没有身份"而不是"身份是空字符串"（它是客户端没有会话时的占位）。
    sessionId: typeof rawSession === 'string' && rawSession !== '' ? rawSession : (identity === null ? null : identity.id),
    identity,
    payload: null,
  }
}

/**
 * 把宿主解析出来的 canonical root 与运行时 sessionId **写回 payload**。
 * 覆盖 payload 自报值，确保后续业务逻辑也使用 scopeGuard 已验证的身份。
 *
 * @param {object[]} parameters - descriptor 的 `parameters`。
 * @param {unknown[]} args - 实参（会被就地修改）。
 * @param {string} root - 宿主解析出来的 canonical root。
 * @returns {unknown[]} 同一个数组。
 */
function placeResolvedRoot(parameters, args, root, sessionId = null) {
  const names = (Array.isArray(parameters) ? parameters : []).map((parameter) => String(parameter?.name ?? ''))
  const payloadIndex = names.indexOf('payload')
  if (payloadIndex >= 0) {
    const payload = { ...args[payloadIndex] }
    if (typeof root === 'string') payload.root = root
    if (typeof sessionId === 'string' && sessionId !== '') payload.sessionId = sessionId
    args[payloadIndex] = payload
    return args
  }
  const rootIndex = names.indexOf('root')
  if (rootIndex >= 0 && typeof root === 'string') args[rootIndex] = root
  return args
}

/**
 * 构造一次结构化拒绝。
 *
 * 形状固定为 `{ ok: false, code, reason }`。它之所以能用，是因为 descriptor 的结果
 * schema 为每个方法都声明了可选的 `code` / `reason`（见 `assets/typert-host.js` 里把每个
 * `result` 过一遍 `withScopeFields` 的那一处）—— 否则严格编解码会把拒绝本身判成非法响应，
 * 于是"拒绝"变成界面上的未捕获错误。
 *
 * @param {string} code - 稳定码。
 * @param {string} reason - 中文说明。
 * @returns {object} 拒绝对象。
 */
function refusal(code, reason) {
  return { ok: false, code, reason }
}

/**
 * 解析一个会话的绑定作品。
 *
 * 这里**不用** `resolveProjectRoot`，虽然它看起来正是为这件事写的。它对"会话没绑定"
 * 与"会话绑定了、但请求的是另一个作品"返回**同一个码**（`PROJECT_UNBOUND`），而门需要
 * 区分这两件事：前者没有可改道的目标，后者必须改道（读）或拒绝（写）。把两种事实压成
 * 一个码，是那种"看起来能用的抽象"。
 *
 * @param {string} storePath - 绑定存储路径。
 * @param {string} sessionId - 调用方声明的会话。
 * @returns {{ok: true, root: string, projectId: string}|{ok: false, code: string, reason: string}} 解析结果。
 */
function resolveScope(storePath, sessionId) {
  const binding = getBinding({ storePath, sessionId })
  if (binding.ok !== true) {
    return {
      ok: false,
      code: binding.code === 'PROJECT_ROOT_MISSING' ? SCOPE_CODES.ROOT_MISSING : SCOPE_CODES.UNBOUND,
      reason: binding.reason,
    }
  }
  return { ok: true, root: binding.binding.root, projectId: String(binding.binding.projectId ?? '') }
}

/**
 * 造一个**参数名与个数都正确**的包装函数。
 *
 * 这不是洁癖。`tools/check-remote-arity.mjs` 与 `tests/remote-arity.test.mjs` 用
 * `Function.prototype.toString.call(fn)` 解析实现的形参列表，把它与 descriptor 声明的
 * **名字与个数**逐一对齐 —— 那是"网关按个数与顺序校验实参"这条契约在构建期的唯一证据。
 * 而 `Function.prototype.toString` 读的是函数的**内部源码**：`function (...args)` 报 0 个
 * 参数，`function (a0, a1)` 报的是 `a0, a1`，两者都无法用一个自定义的 `toString` 骗过去。
 *
 * 所以包装必须**真的**声明那些名字，而这只能靠生成代码。代价是这一处 `new Function`；
 * 收益是"门的参数表与 descriptor 逐字一致"从注释里的一句话变成门禁能证明的事实。参数名
 * 先按标识符校验：不合法就退回按个数包装，由门禁报出来，而不是生成一个语法错误的函数。
 *
 * @param {Function} inner - 真正的门实现，签名 `(host, args) => unknown`。
 * @param {string[]} names - descriptor 声明的参数名。
 * @returns {Function} 参数名与个数都与声明一致的包装。
 */
function withDeclaredParameters(inner, names) {
  if (!names.every((name) => /^[A-Za-z_$][\w$]*$/u.test(name))) {
    // 声明里出现了不是标识符的参数名：退回按个数包装，让门禁的**名字**比对去报错。
    return withArity(inner, names.length)
  }
  const factory = new Function(
    'inner',
    `return function (${names.join(', ')}) { return inner(this, Array.prototype.slice.call(arguments)) }`,
  )
  return factory(inner)
}

/**
 * 造一个**参数个数正确**的包装函数。
 *
 * {@link withDeclaredParameters} 的退路：只在参数名不是合法标识符时使用。
 *
 * @param {Function} inner - 真正的门实现，签名 `(host, args) => unknown`。
 * @param {number} arity - 需要声明的参数个数。
 * @returns {Function} 参数个数为 `arity` 的包装。
 */
function withArity(inner, arity) {
  if (arity === 0) return function () { return inner(this, []) }
  if (arity === 1) return function (a0) { return inner(this, [a0]) }
  if (arity === 2) return function (a0, a1) { return inner(this, [a0, a1]) }
  if (arity === 3) return function (a0, a1, a2) { return inner(this, [a0, a1, a2]) }
  if (arity === 4) return function (a0, a1, a2, a3) { return inner(this, [a0, a1, a2, a3]) }
  return function () { return inner(this, Array.prototype.slice.call(arguments)) }
}

/**
 * 把作用域门包在一个服务对象外面。
 *
 * ## 它同时是 Remote 绑定的挂载点（审计 H01，P0）
 *
 * 本函数返回的对象就是 `ctx.provide('novelWorkshop', …)` 交出去的那一个，也就是网关的
 * `originalOf(ctx.get('novelWorkshop'))`。因此 `typertRemote` **必须**挂在这里 —— 挂在被
 * 包住的 `service`（`authorizationGuard` 的产物，或最初的 `projectService`）上，网关读不到，
 * 每一次调用都会在业务方法之前返回 `gateway/binding-invalid`。
 *
 * 绑定与 marker 的语义见 `src/host/typert-remote-binding.js`。这里只负责"挂在哪一个对象上"。
 *
 * @param {Record<string, unknown>} service - 原始服务对象。
 * @param {object} options - 门禁配置。
 * @param {string} options.storePath - 绑定存储路径。
 * @param {string} [options.presetLibraryRoot] - 宿主限定的本机预设库，不接受调用方定义的目录。
 * @param {object[]} options.descriptors - 该服务的 descriptor 表。
 * @param {string} [options.serviceKey] - Cordis service key；给了就挂 `typertRemote`。
 * @param {string} [options.namespace] - wire namespace。
 * @returns {Record<string, unknown>} 包装后的服务对象。
 */
export function scopeGuard(service, options) {
  const storePath = String(options?.storePath ?? '')
  const presetLibraryRoot = typeof options?.presetLibraryRoot === 'string' ? options.presetLibraryRoot : ''
  const descriptors = Array.isArray(options?.descriptors) ? options.descriptors : []
  const byMethod = new Map(descriptors.map((descriptor) => [String(descriptor.method), descriptor]))
  // `Object.create(null)` 而不是 `{}`：SRC 回退路径要在**原型**上写 Remote marker
  // （`markRemoteMethodsOn` 用 `Object.defineProperty` 写 `Object.getPrototypeOf(service)`），
  // 而一个字面量对象的原型是 `Object.prototype` —— 往那里写会污染**整个进程**里的每一个对象。
  // 无原型的对象让 `Object.getPrototypeOf` 返回 `null`，标记代码因此直接跳过，
  // 把一个安静的全进程副作用变成一个可见的"没有挂 marker"。
  const guarded = Object.create(null)

  for (const [name, value] of Object.entries(service)) {
    if (typeof value !== 'function') {
      guarded[name] = value
      continue
    }
    const descriptor = byMethod.get(name)
    // 不在 descriptor 表里的成员（内部助手、常量函数）原样透出：它们不是 Remote 入口，
    // 门管的是**入口**，把门铺到每一个内部函数上只会让真正的入口更难被看见。
    if (descriptor === undefined) {
      guarded[name] = value
      continue
    }
    if (UNSCOPED_METHODS[name] !== undefined) {
      guarded[name] = value
      continue
    }
    const parameters = descriptor.parameters
    const parameterNames = (Array.isArray(parameters) ? parameters : []).map((parameter) => String(parameter?.name ?? ''))
    const isWrite = descriptor.classification === 'mutation' || descriptor.classification === 'job'
    guarded[name] = withDeclaredParameters(function gate(host, args) {
      const taken = scopeArgsOf(parameters, args)
      if (taken.root === null && taken.identity === null) {
        // 这个方法按 descriptor 既不取 root 也不声明身份 —— 没有可越界的东西，也没有可
        // 冒充的身份。`capabilityReport` / `operationSurface` / `worldbookEntryFields` 是
        // 这一类的全部：它们返回的是常量目录，不接触任何作品目录。
        return value.apply(host, args)
      }
      if (taken.identity === null) {
        // 宿主内部 CLI / 工具可直接调用服务而没有浏览器会话，故不在这里强制身份。
        // 所有带 payload 且有作品作用域的 Remote descriptor 都声明必填的顶层 lookup；
        // Gateway 缺少 lookup 参数时会在业务方法前拒绝。`payloadWithSession()` 仅是
        // 旧调用的输入校验，不承担 Remote 身份认证。
        return value.apply(host, args)
      }
      if (!taken.identity.trusted && taken.root !== null && IDENTITY_FREE_METHODS[name] === undefined) {
        // A legacy payload.sessionId is caller-controlled JSON. Even a real, already
        // bound session id is not proof that this caller is that session.
        return refusal(
          SCOPE_CODES.IDENTITY,
          `作品操作需要独立的运行时会话 lookup：${taken.identity.id}。payload.sessionId 不能作为身份凭据。`,
        )
      }
      const presetMethod=name==='previewMutation'?taken.payload?.method:name
      const presetPayload=name==='previewMutation'?taken.payload?.payload:taken.payload
      if(presetLibraryRoot&&taken.identity.trusted&&LOCAL_PRESET_METHODS.includes(presetMethod)&&
        (!['previewFileImport','commitFileImport'].includes(presetMethod)||presetPayload?.kind==='preset')&&
        (name!=='previewMutation'||byMethod.get(presetMethod)?.classification==='mutation')&&
        (taken.root===''||taken.root!==null&&projectIdOf(taken.root)===projectIdOf(presetLibraryRoot))){
        // Resolve the directory on the Host; never adopt a client-supplied root.
        // The normal authorization gate still requires a single-use write token.
        try{ensureSafeRoot(presetLibraryRoot)}catch(error){return refusal(error.code??SCOPE_CODES.MISMATCH,String(error.message??error))}
        return value.apply(host,placeResolvedRoot(parameters,args,presetLibraryRoot,taken.identity.id))
      }
      const resolved = resolveScope(storePath, taken.identity.id)
      if (resolved.ok !== true) {
        if (!taken.identity.trusted && IDENTITY_FREE_METHODS[name] === undefined) {
          // 旧的 payload-only descriptor 自报身份且查不到绑定时一律拒绝。
          //
          // 这一步以前是"交给方法自己报"，也就是**直通**：只要调用方写一个不存在的
          // `sessionId`，门就完全不作判定，方法体按调用方给的 root 执行。那条路让"自报身份"
          // 变成一个可以主动放弃的负担 —— 而放弃之后没有任何检查接手。
          //
          // 现在它返回一个稳定拒绝码，读与写一样。理由用 `IDENTITY` 而不是把
          // `resolveScope` 的 `PROJECT_UNBOUND` 原样透出：两者都不放行，但作者需要看到的
          // 是"你自称的那个会话我解析不出绑定"，而不是"这个会话还没打开作品" ——
          // 后者的补救动作（去打开一个作品）对前者没有帮助。
          return refusal(
            SCOPE_CODES.IDENTITY,
            `无法用调用方声明的会话解析作品绑定：${taken.identity.id}。`
            + '身份必须由运行时解析（Gateway 的 session lookup）；一个自报的、查不到绑定的会话不被信任。',
          )
        }
        if (IDENTITY_FREE_METHODS[name] !== undefined && taken.root === null) {
          return value.apply(host, placeResolvedRoot(parameters, args, null, taken.identity.id))
        }
        if (isWrite) return refusal(resolved.code, resolved.reason)
        // A resolved but unbound session has no project to read. Clear the caller's
        // root before dispatch so a valid session lookup alone cannot authorize an
        // arbitrary directory. Local callers without a Gateway identity retain the
        // direct path above.
        return value.apply(host, placeResolvedRoot(parameters, args, taken.root === null ? null : '', taken.identity.id))
      }
      // 调用方明确点了一个**不是本会话绑定的作品**：写拒绝，读改道。
      //
      // 写为什么不能也改道：B10 的授权绑定的是**输入**（操作、argv、基线摘要），root
      // 不在那个摘要里。把一次针对 B 的写静默落到 A 上，等于用 A 的上下文执行一份为 B
      // 准备的计划 —— 那不是"保护"，是另一种错。
      if (taken.root !== null && isWrite && projectIdOf(taken.root) !== resolved.projectId) {
        return refusal(
          SCOPE_CODES.MISMATCH,
          `请求的作品不是本会话绑定的作品：会话绑定 ${resolved.projectId}，请求 ${projectIdOf(taken.root)}`,
        )
      }
      // **改道**：不论调用方给了什么，都换成宿主解析出来的那一个。校验通过之后仍然用
      // 调用方给的字符串，等于把"这两个路径指同一个目录"当成已证明的事实。
      return value.apply(host, placeResolvedRoot(parameters, args, resolved.root, taken.identity.id))
    }, parameterNames)
  }

  // 绑定挂在**最外层**对象上：这就是网关 `originalOf(ctx.get(serviceKey))` 看到的那个。
  //
  // 没有 `serviceKey` 时不挂：绑定必须写出精确的 service key 与 namespace，猜一个会写出
  // 一个网关**拒绝**的绑定 —— 那比没有绑定更坏，因为它看起来像已经配好了。
  const serviceKey = typeof options?.serviceKey === 'string' ? options.serviceKey : ''
  if (serviceKey !== '') {
    const namespace = typeof options?.namespace === 'string' && options.namespace !== ''
      ? options.namespace
      : serviceKey
    attachTypertRemote(guarded, serviceKey, { namespace })
    // SRC 回退路径的 marker。`markRemoteMethodsOn` 需要一个**有原型**的对象，而 `guarded`
    // 是 `Object.create(null)` 的产物 —— 所以先给它一个专属的、无原型链的干净原型。
    // 每一个 `guarded` 得到的是**自己的**原型对象，写 marker 不会影响任何别的对象。
    if (Object.getPrototypeOf(guarded) === null) {
      Object.setPrototypeOf(guarded, Object.create(null))
    }
    markRemoteMethodsOn(guarded, descriptors.map((descriptor) => String(descriptor.method)))
  }
  return guarded
}
