import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
/**
 * Provider-neutral production generation contracts.
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/model_adapter.py`。
 *
 * 契约要点（改动即为破坏契约）：
 *
 * - 线上载荷只带白名单键（{@link WIRE_MESSAGE_KEYS}）：内部消息字典会携带上游元数据，
 *   其中 `name` 常常是 `null`，而严格的 OpenAI 兼容网关会因为 `name: null` 直接判整条
 *   请求 400（实测文案：`messages.0.name 类型错误`）。收敛逻辑在 {@link wireMessage}。
 * - 校验失败抛 {@link RequestValidationError}，`message` 就是源实现的稳定诊断码文本，
 *   逐字符照抄（`GEN_REQUEST_MODEL_REQUIRED` 等），不附加任何中文说明。
 * - dataclass 字段一律保持 snake_case（`finish_reason`、`max_tokens`…）：它们直接出现在
 *   生成记录与线上 JSON 里，改名即为破坏下游。
 * - `metadata` 永远不进线上载荷；需要往外报时走 {@link GenerationRequest#safeMetadata}，
 *   它会剔除 `api_key` / `authorization` / `token` / `password`。
 *
 * 与源实现的**刻意差异**（Node 侧无同步网络 I/O）：
 *
 * - `collect_stream` 是 `async` 的，并且同时接受同步与异步可迭代对象。
 *   源实现是同步函数；调用方（生产链路）本来就是异步的，改同步反而要额外阻塞技巧。
 *
 * @module runtime/model-adapter
 */

/**
 * 请求构造非法。源实现继承 `ValueError`，这里继承 `Error`（JS 无 `ValueError`）。
 * `message` 是稳定诊断码文本，逐字照抄源实现。
 */
export class RequestValidationError extends Error {
  /**
   * @param {string} message - 稳定诊断码文本（例如 `GEN_REQUEST_MODEL_REQUIRED`）。
   */
  constructor(message) {
    super(message)
    this.name = 'RequestValidationError'
  }
}

/**
 * 允许出现在 `messages[]` 里的键。其余键（尤其是上游带下来的展示用元数据）一律不带出去。
 * @type {ReadonlyArray<string>}
 */
export const WIRE_MESSAGE_KEYS = Object.freeze(['role', 'content', 'name', 'tool_call_id'])

/** 支持的对话角色，顺序即源实现集合的书写顺序。 */
const ROLES = Object.freeze(['system', 'user', 'assistant', 'tool'])

/**
 * 把内部消息对象收敛成合法的线上格式。
 *
 * 背景：内部消息字典可能带 `name`（节名）等上游元数据，其中 `name` 常常是 `None`。
 * `name: null` 在部分实现里会被容忍，但严格的兼容网关会报 `messages[].name 类型错误`
 * 而整条请求失败。这里只保留白名单键，并要求 `name` / `tool_call_id` 是**非空字符串**
 * 才带出。
 *
 * @param {Record<string, unknown>|null|undefined} message - 内部消息对象。
 * @returns {{role: string, content: unknown, name?: string, tool_call_id?: string}} 线上消息；
 *   只有非空字符串的 `name` / `tool_call_id` 会出现。
 */
export function wireMessage(message) {
  const source = message ?? {}
  const wire = {
    role: String(source.role ?? ''),
    content: source.content ?? '',
  }
  for (const key of ['name', 'tool_call_id']) {
    const value = source[key]
    if (typeof value === 'string' && value.trim()) wire[key] = value
  }
  return wire
}

/**
 * 一次生成请求。对应源实现的 `@dataclass(frozen=True) GenerationRequest`。
 *
 * 构造即校验（等价于源实现的 `__post_init__`）；校验不过抛
 * {@link RequestValidationError}，且校验顺序与源实现一致：
 * 模型名 → 消息非空 → 逐条消息的角色/正文 → `max_tokens`。
 */
export class GenerationRequest {
  #outputKey = 'max_tokens'
  /** 字段名（与源实现 dataclass 的字段顺序一致）。 */
  static FIELDS = [
    'messages', 'model', 'temperature', 'top_p', 'max_tokens',
    'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'logit_bias', 'metadata',
  ]

  /**
   * @param {object} payload - 字段对象；缺省值即源实现的 dataclass 默认值。
   * @param {Array<Record<string, unknown>>} [payload.messages] - 消息数组（必填，非空）。
   * @param {string} [payload.model] - 模型名（必填、非空白）。
   * @param {number} [payload.temperature=0.7] - 采样温度。
   * @param {number} [payload.top_p=1.0] - 核采样。
   * @param {number} [payload.max_tokens=2500] - 最大生成 token（必须为正）。
   * @param {number} [payload.frequency_penalty=0.0] - 酒馆预设兼容：缺省保持旧行为（无惩罚）。
   * @param {number} [payload.presence_penalty=0.0] - 同上。
   * @param {number} [payload.repetition_penalty=1.0] - 同上。
   * @param {Record<string, unknown>} [payload.metadata] - 内部元数据，**不会**进线上载荷。
   * @throws {RequestValidationError} 稳定诊断码文本：`GEN_REQUEST_*`。
   */
  constructor(payload = {}, parameters = {}) {
    // Restore canonical sampling keys before validation and capability filtering.
    // The transport applies the provider mapping once, after validation.
    if(payload.max_tokens==null && payload.max_completion_tokens!=null)this.#outputKey='max_completion_tokens'
    for (const key of GenerationRequest.FIELDS) {
      const alias = parameters[key]?.wireName
      if (alias && alias !== key && Object.hasOwn(payload,alias) && !Object.hasOwn(payload,key)) {
        payload = {...payload,[key]:payload[alias]}
      }
    }
    this.messages = payload.messages ?? []
    this.prompt = payload.prompt ?? null
    this.stop = payload.stop ?? null
    this.includeStreamUsage = payload.stream_options?.include_usage === true
    this.model = payload.model ?? ''
    this.temperature = payload.temperature ?? 0.7
    this.top_p = payload.top_p ?? 1.0
    this.max_tokens = payload.max_tokens ?? payload.max_completion_tokens ?? 2500
    this.frequency_penalty = payload.frequency_penalty ?? 0.0
    this.presence_penalty = payload.presence_penalty ?? 0.0
    this.repetition_penalty = payload.repetition_penalty ?? 1.0
    this.logit_bias = payload.logit_bias ?? null
    this.metadata = payload.metadata ?? {}
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。幂等；不改任何字段。
   *
   * @returns {void}
   * @throws {RequestValidationError} 依次可能抛出：
   *   `GEN_REQUEST_MODEL_REQUIRED`、`GEN_REQUEST_MESSAGES_REQUIRED`、
   *   `GEN_REQUEST_INVALID_ROLE`、`GEN_REQUEST_CONTENT_REQUIRED`、
   *   `GEN_REQUEST_MAX_TOKENS_POSITIVE`、`GEN_REQUEST_MAX_TOKENS_NOT_INTEGER`、
   *   `GEN_REQUEST_PARAMETER_NOT_FINITE`。
   */
  validate() {
    if (this.stop !== null && (!Array.isArray(this.stop) || this.stop.length > 4 || this.stop.some(value => typeof value !== 'string' || !value || value.length > 65536))) throw new RequestValidationError('GEN_REQUEST_STOP_INVALID')
    if (!String(this.model ?? '').trim()) {
      throw new RequestValidationError('GEN_REQUEST_MODEL_REQUIRED')
    }
    if (this.prompt !== null && (typeof this.prompt !== 'string' || !this.prompt.trim())) {
      throw new RequestValidationError('GEN_REQUEST_PROMPT_REQUIRED')
    }
    if (this.prompt === null && (!Array.isArray(this.messages) || this.messages.length === 0)) {
      throw new RequestValidationError('GEN_REQUEST_MESSAGES_REQUIRED')
    }
    for (const message of this.messages) {
      if (!ROLES.includes(message?.role)) {
        throw new RequestValidationError('GEN_REQUEST_INVALID_ROLE')
      }
      if (typeof message?.content !== 'string') {
        throw new RequestValidationError('GEN_REQUEST_CONTENT_REQUIRED')
      }
    }
    if (this.prompt === null && !this.messages.some(message => message.content.trim())) {
      throw Object.assign(new RequestValidationError('请求内容为空，未发送到模型'),{code:'INVALID_REQUEST'})
    }
    // The source wrote `self.max_tokens <= 0`, which lets `NaN` through because
    // every comparison with `NaN` is false. That is not a semantic we want to
    // preserve: `max_tokens: NaN` serialises to `null` on the wire and a
    // fractional value is not a token count at all. Validate the domain instead
    // of reproducing a Python comparison quirk.
    if (!Number.isInteger(this.max_tokens)) {
      throw new RequestValidationError(
        Number.isFinite(this.max_tokens) ? 'GEN_REQUEST_MAX_TOKENS_NOT_INTEGER' : 'GEN_REQUEST_MAX_TOKENS_POSITIVE',
      )
    }
    if (this.max_tokens <= 0) {
      throw new RequestValidationError('GEN_REQUEST_MAX_TOKENS_POSITIVE')
    }
    // Every other numeric parameter is a sampling weight: it must be a finite
    // number. `NaN` and `Infinity` cannot be sent to a provider.
    for (const [name, value] of [
      ['temperature', this.temperature],
      ['top_p', this.top_p],
      ['frequency_penalty', this.frequency_penalty],
      ['presence_penalty', this.presence_penalty],
      ['repetition_penalty', this.repetition_penalty],
    ]) {
      if (value === undefined || value === null) continue
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new RequestValidationError(`GEN_REQUEST_PARAMETER_NOT_FINITE:${name}`)
      }
    }
    if (this.logit_bias !== null) {
      if (typeof this.logit_bias !== 'object' || Array.isArray(this.logit_bias)) {
        throw new RequestValidationError('GEN_REQUEST_LOGIT_BIAS_INVALID')
      }
      for (const [tokenId, bias] of Object.entries(this.logit_bias)) {
        if (!/^(0|[1-9]\d*)$/.test(tokenId) || !Number.isSafeInteger(Number(tokenId))
          || typeof bias !== 'number' || !Number.isFinite(bias) || bias < -100 || bias > 100) {
          throw new RequestValidationError('GEN_REQUEST_LOGIT_BIAS_INVALID')
        }
      }
    }
  }

  /**
   * 构造线上请求载荷。**不含 `metadata`**，因此密钥不会被带出去。
   *
   * @param {{stream?: boolean, canonical?: boolean}} [options] - 有能力白名单时先使用规范字段。
   * @returns {{model: string, messages: Array<object>, temperature: number, top_p: number,
   *   max_tokens?: number, max_completion_tokens?: number, frequency_penalty: number, presence_penalty: number,
   *   repetition_penalty: number, stream: boolean}} 载荷（键名即线上字段名，保持 snake_case）。
   */
  toPayload(options = {}) {
    const { stream = false, canonical = false } = options
    return {
      model: this.model,
      ...(this.prompt === null ? { messages: this.messages.map((message) => wireMessage(message)) } : { prompt: this.prompt }),
      ...(this.stop !== null && this.stop.length > 0 ? { stop: [...this.stop] } : {}),
      temperature: this.temperature,
      top_p: this.top_p,
      [canonical ? 'max_tokens' : this.#outputKey]: this.max_tokens,
      frequency_penalty: this.frequency_penalty,
      presence_penalty: this.presence_penalty,
      repetition_penalty: this.repetition_penalty,
      ...(this.logit_bias !== null && Object.keys(this.logit_bias).length > 0
        ? { logit_bias: { ...this.logit_bias } }
        : {}),
      stream,
      ...(stream&&this.prompt===null&&this.includeStreamUsage?{stream_options:{include_usage:true}}:{}),
    }
  }

  /**
   * 可外报的元数据：剔除密钥族（大小写不敏感的全小写比较）。
   *
   * @returns {Record<string, unknown>} 新对象；键值原样，未命中的键全部保留。
   */
  safeMetadata() {
    const secretKeys = new Set(['api_key', 'authorization', 'token', 'password'])
    const safe = {}
    for (const [key, value] of Object.entries(this.metadata ?? {})) {
      if (!secretKeys.has(String(key).toLowerCase())) safe[key] = value
    }
    return safe
  }
}

/**
 * 流式增量。对应源实现 `@dataclass(frozen=True) GenerationChunk`。
 */
export class GenerationChunk {
  /**
   * @param {object} [payload] - 字段对象。
   * @param {string} [payload.text=''] - 增量文本。
   * @param {string|null} [payload.finish_reason=null] - 结束原因；无则 `null`。
   * @param {Record<string, number>} [payload.usage] - 提供方在增量中报告的 token 用量。
   * @param {Record<string, unknown>} [payload.providerUsage] - 仅供审计的上游数值字段。
   */
  constructor(payload = {}) {
    this.text = payload.text ?? ''
    this.finish_reason = payload.finish_reason ?? null
    this.usage = payload.usage
    if (payload.providerUsage) this.providerUsage = payload.providerUsage
  }
}

/**
 * 一次生成的最终结果。对应源实现 `@dataclass(frozen=True) GenerationResult`。
 */
export class GenerationResult {
  /**
   * @param {object} payload - 字段对象。
   * @param {string} payload.text - 生成正文。
   * @param {string} payload.model - 实际使用的模型名。
   * @param {string|null} [payload.finish_reason=null] - 结束原因（`stop` / `cancelled` / …）。
   * @param {Record<string, number>} [payload.usage] - token 用量（键名 `prompt_tokens` 等）。
   * @param {boolean} [payload.incomplete=false] - 是否未完整生成。
   * @param {Record<string, unknown>} [payload.metadata] - 附加元数据。
   */
  constructor(payload = {}) {
    this.text = payload.text
    this.model = payload.model
    this.finish_reason = payload.finish_reason ?? null
    this.usage = payload.usage ?? {}
    this.incomplete = payload.incomplete ?? false
    this.metadata = payload.metadata ?? {}
  }
}

/**
 * 取消令牌。对应源实现的 `threading.Event` 包装。
 *
 * 只用于**协作式**取消：调用方在流式消费的每一步检查 {@link CancellationToken#cancelled}。
 */
export class CancellationToken {
  constructor() {
    /** @type {boolean} */
    this._cancelled = false
  }

  /**
   * 置位；幂等，可重复调用。
   * @returns {void}
   */
  cancel() {
    this._cancelled = true
  }

  /**
   * 是否已取消。
   * @returns {boolean} 已取消返回 `true`。
   */
  get cancelled() {
    return this._cancelled
  }
}

/**
 * Finish reasons a provider may report, and whether each one means the model
 * finished the text it intended to write.
 *
 * `stop` is the only affirmative completion. `length` was truncated by the token
 * budget, `content_filter` was cut by a policy, `cancelled` is our own abort, and
 * `null` means the stream ended **without any termination evidence** — a dropped
 * connection, a half frame, or a server that closed early. None of the four may
 * be treated as complete: the difference between "the model stopped" and "we
 * stopped hearing from it" is exactly what the completeness gate exists for.
 *
 * @type {ReadonlySet<string>}
 */
export const COMPLETE_FINISH_REASONS = Object.freeze(new Set(['stop']))

/** Finish reasons that carry their own stable code. */
export const FINISH_REASON_CODES = Object.freeze({
  STOP: 'stop',
  LENGTH: 'length',
  CONTENT_FILTER: 'content_filter',
  CANCELLED: 'cancelled',
  /** The stream ended with no termination evidence at all. */
  NO_TERMINATION: 'no_termination',
})

/**
 * 合并两个先后到达的结束原因，取**更保守**的那个。
 *
 * 为什么不能简单地"后到的覆盖先到的"：一次流里可以合法地出现两个结束标记。
 * OpenAI 兼容的 SSE 在最后一个 delta 上带 `finish_reason`（`length` /
 * `content_filter` / `stop`），随后再补一帧 `data: [DONE]`。传输层的"流到此结束"
 * 和生成层的"模型写完了"是**两件不同的事实**，后者才是完整性判据。
 *
 * 旧实现是 `if (chunk.finish_reason) finishReason = chunk.finish_reason`：`[DONE]`
 * 帧无条件携带的 `stop` 会把先前真实的 `length` / `content_filter` 抹掉，于是被
 * 截断的正文以 `incomplete: false` 进入候选与提交链路。这是本仓库最贵的一个 BUG：
 * 作者看到的是"生成成功"，拿到的却是半截稿。
 *
 * 归并规则（与 {@link classifyTermination} 的判据同源）：
 *
 * 1. 只有一个有值 → 取有值的那个。
 * 2. 两个相同 → 保持。
 * 3. 先前是**异常终止**（`length` / `content_filter` / `cancelled` / 未知原因）→ 先前胜出，
 *    普通结束标记不能把它"升级"成完整。
 * 4. 先前是 `stop`、后到的是异常终止 → 异常终止胜出。这种顺序在真实提供方那里几乎
 *    不会出现，但一旦出现，宁可报告"不完整"也不能放过。
 *
 * @param {string|null|undefined} previous - 已经收到的结束原因。
 * @param {string|null|undefined} incoming - 新收到的结束原因。
 * @returns {string|null} 归并后的结束原因；两者都为空时返回 `null`。
 */
export function mergeFinishReason(previous, incoming) {
  const before = previous === undefined || previous === null || previous === '' ? null : String(previous)
  const after = incoming === undefined || incoming === null || incoming === '' ? null : String(incoming)
  if (before === null) return after
  if (after === null) return before
  if (before === after) return before
  // 先前是异常终止：它就是这次生成的真实结局，后续的普通结束标记只是传输收尾。
  if (!COMPLETE_FINISH_REASONS.has(before)) return before
  // 先前是 `stop`，后到的是异常终止：异常终止胜出（保守）。
  return after
}

/**
 * 线上请求体里**结构性**的键：它们描述"这是一次什么样的调用"，不是采样参数。
 *
 * 能力过滤只应作用于采样参数。把 `messages` 当成"后端不支持的参数"删掉，得到的是一个空
 * 请求——比不过滤更坏。
 *
 * @type {ReadonlySet<string>}
 */
export const STRUCTURAL_PAYLOAD_KEYS = Object.freeze(new Set(['model', 'messages', 'prompt', 'stream', 'stream_options']))

export const streamUsageOption = profile => profile?.protocol==='chat-completion'&&profile.requestStreamUsage!==false
  ?{stream_options:{include_usage:true}}:{}

/** 请求体里会被能力过滤审视的采样键（`GenerationRequest#toPayload` 的采样部分）。 */
export const SAMPLING_PAYLOAD_KEYS = Object.freeze([
  'temperature', 'top_p', 'max_tokens', 'frequency_penalty', 'presence_penalty', 'repetition_penalty', 'logit_bias', 'stop',
])

/**
 * 能力过滤的结果码。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CAPABILITY_FILTER_CODES = Object.freeze({
  /** 后端明确声明不支持某个**必要**参数：不能降级，必须停。 */
  REQUIRED_UNSUPPORTED: 'CAPABILITY_REQUIRED_UNSUPPORTED',
  /** 能力描述本身不合法（`supported` 只能是字符串数组或星号）。 */
  DESCRIPTION_INVALID: 'CAPABILITY_DESCRIPTION_INVALID',
  LOGIT_BIAS_UNSUPPORTED: 'CAPABILITY_LOGIT_BIAS_UNSUPPORTED',
})

/**
 * 在**最终 payload 边界**执行能力白名单过滤（审计 B03）。
 *
 * ## 为什么必须在这里
 *
 * 预览侧的 `compilation-service.js` 早就调了 `resolveParameters`，但真实发送走的是
 * `production.js` 构造的固定参数集合，`toPayload()` 会无条件带出
 * `repetition_penalty` 等字段。结果是：界面显示"该参数不支持、已移除"，而**实际请求里
 * 它还在**——面对严格拒绝额外字段的提供方时，这是一个确定的接口不匹配。
 *
 * 把过滤放在**构造线上请求体的那一行之前**，是唯一能保证"界面说的"和"发出去的"一致的
 * 位置：任何绕过它的路径都必须显式绕过这一行，而不是忘记调用某个上游函数。
 *
 * ## 语义（与设计第 6.6 节一致）
 *
 * - 与编译器一致，星号放行全部，数组按名单过滤，未给出时使用 unsupported。
 * - 后端支持 → 按 `aliases` 改名后保留（`max_tokens` → `max_completion_tokens` 属于
 *   "改名而非不支持"）。
 * - 后端不支持且**不是必要参数** → 移除，并记下 `reason`，由调用方写进生成记录。
 * - 后端不支持但是**必要参数** → 停：`ok: false`。缺一个必要字段的请求不是作者批准过的那
 *   一条，降级发送等于静默改变语义。
 *
 * @param {Record<string, unknown>} payload - 线上请求体（`toPayload` 的结果）。
 * @param {object|null} capabilities - 连接/模型能力描述 `{ supported, unsupported, required, aliases }`。
 * @returns {{ok: true, payload: Record<string, unknown>, removed: object[], renamed: object[]}
 *   |{ok: false, code: string, reason: string}} 过滤结果。
 */
export function filterPayloadForCapabilities(payload, capabilities) {
  const body = payload === null || typeof payload !== 'object' ? {} : payload
  if (body.logit_bias !== undefined && body.logit_bias !== null
    && !(Array.isArray(capabilities?.supported) && capabilities.supported.includes('logit_bias'))) {
    return {
      ok: false,
      code: CAPABILITY_FILTER_CODES.LOGIT_BIAS_UNSUPPORTED,
      reason: '该连接未明确声明支持 logit_bias，不能静默忽略或冒险发送偏置词条',
    }
  }
  if (capabilities === null || capabilities === undefined) {
    return { ok: true, payload: { ...body }, removed: [], renamed: [] }
  }
  if (typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return {
      ok: false,
      code: CAPABILITY_FILTER_CODES.DESCRIPTION_INVALID,
      reason: '能力描述必须是对象',
    }
  }
  const supported = capabilities.supported
  if (supported != null && supported !== '*' && !Array.isArray(supported)) {
    return {
      ok: false,
      code: CAPABILITY_FILTER_CODES.DESCRIPTION_INVALID,
      reason: '能力描述的 supported 必须是字符串数组或星号',
    }
  }
  const denied = new Set(supported == null && Array.isArray(capabilities.unsupported) ? capabilities.unsupported.map(String) : [])
  const allowed = new Set(Array.isArray(supported) ? supported.map(String) : Object.keys(body).filter(key => !denied.has(key)))
  if (body.stop !== undefined && !allowed.has('stop')) return { ok: false, code: CAPABILITY_FILTER_CODES.REQUIRED_UNSUPPORTED, reason: '当前连接不支持模板要求的 stop，不能静默删除停止词。' }
  const required = new Set(Array.isArray(capabilities.required) ? capabilities.required.map((key) => String(key)) : [])
  const aliases = capabilities.aliases !== null && typeof capabilities.aliases === 'object' && !Array.isArray(capabilities.aliases)
    ? capabilities.aliases
    : {}

  /** @type {Record<string, unknown>} */
  const kept = {}
  const removed = []
  const renamed = []
  for (const [key, value] of Object.entries(body)) {
    if (STRUCTURAL_PAYLOAD_KEYS.has(key)) {
      kept[key] = value
      continue
    }
    if (allowed.has(key)) {
      const wireKey = aliases[key] === undefined ? key : String(aliases[key])
      kept[wireKey] = value
      if (wireKey !== key) renamed.push({ from: key, to: wireKey })
      continue
    }
    if (key === 'max_tokens' || required.has(key)) {
      return {
        ok: false,
        code: CAPABILITY_FILTER_CODES.REQUIRED_UNSUPPORTED,
        reason: `后端声明不支持必要参数 ${key}：缺了它的请求不是作者批准过的那一条，不能降级发送`,
      }
    }
    removed.push({ key, value, reason: 'provider_does_not_support' })
  }
  return { ok: true, payload: kept, removed, renamed }
}

/**
 * 收集一个请求体里**不在白名单内**的采样键，供自检与兼容报告使用。
 *
 * @param {Record<string, unknown>} payload - 线上请求体。
 * @param {string[]} supported - 后端支持的键。
 * @returns {string[]} 会被移除的键（排序后）。
 */
export function unsupportedSamplingKeys(payload, supported) {
  const allowed = new Set((Array.isArray(supported) ? supported : []).map((key) => String(key)))
  return Object.keys(payload ?? {})
    .filter((key) => !STRUCTURAL_PAYLOAD_KEYS.has(key))
    .filter((key) => !allowed.has(key))
    .sort()
}

/**
 * Classify a stream's termination evidence.
 *
 * A `null` finish reason is reported as `no_termination`, not as `stop`: the
 * caller gets a code it can show the author and record in the generation log.
 *
 * @param {string|null} finishReason - the provider's finish reason, if any.
 * @returns {{code: string, complete: boolean, reason: string}} the verdict.
 */
export function classifyTermination(finishReason) {
  if (finishReason === null || finishReason === undefined || finishReason === '') {
    return {
      code: FINISH_REASON_CODES.NO_TERMINATION,
      complete: false,
      reason: '流在没有任何结束标记的情况下终止：内容可能被截断，不能视为完整生成',
    }
  }
  if (finishReason === FINISH_REASON_CODES.LENGTH) {
    return { code: FINISH_REASON_CODES.LENGTH, complete: false, reason: '达到长度上限被截断' }
  }
  if (finishReason === FINISH_REASON_CODES.CONTENT_FILTER) {
    return { code: FINISH_REASON_CODES.CONTENT_FILTER, complete: false, reason: '被内容策略截断' }
  }
  if (finishReason === FINISH_REASON_CODES.CANCELLED) {
    return { code: FINISH_REASON_CODES.CANCELLED, complete: false, reason: '由作者取消' }
  }
  if (COMPLETE_FINISH_REASONS.has(finishReason)) {
    return { code: finishReason, complete: true, reason: '' }
  }
  // An unknown provider reason is not evidence of completion.
  return {
    code: String(finishReason),
    complete: false,
    reason: `未知的结束原因 ${JSON.stringify(finishReason)}：不能视为完整生成`,
  }
}

/**
 * 收集一串流式增量。
 *
 * 与源实现的行为差异有两处：
 *
 * 1. 返回 `Promise`（Node 无同步网络，上游提供的是异步流），且同时接受同步可迭代对象
 *    （数组 / 生成器）与异步可迭代对象（异步生成器）。
 * 2. **缺结束标记不再视为完整**。源实现把 `finish_reason === null` 判为完整，于是断流、
 *    半包和提前关闭都会被当作正常输出放行。这里只认可 `stop`；其余情况保留已收到的片段
 *    并给出稳定码，让完整性门与后续审核能据此拦截提交。
 * 3. **结束原因只归并、不覆盖**。`data: [DONE]` 是传输层收尾，不是生成层结论；它携带的
 *    `stop` 不能把先前的 `length` / `content_filter` / `cancelled` 抹掉（见
 *    {@link mergeFinishReason}）。
 *
 * 取消语义与源实现一致：**在追加每一段之前**检查令牌，命中即返回已收集的部分，
 * `finish_reason` 固定为 `"cancelled"`、`incomplete` 为 `true`。没有传令牌（`null`）
 * 时永不取消。
 *
 * @param {Iterable<GenerationChunk>|AsyncIterable<GenerationChunk>} chunks - 增量流。
 * @param {{cancellation: CancellationToken|null, model: string}} options - 源实现的 keyword-only 参数。
 * @returns {Promise<GenerationResult>} 结果；`incomplete` 只有在结束原因为 `stop` 时才为 `false`。
 */
export async function collectStream(chunks, options = {}) {
  const cancellation = options.cancellation ?? null
  const model = options.model
  const parts = []
  let usage = {}
  let finishReason = null
  for await (const chunk of chunks) {
    if (chunk.requestReset) {
      parts.length = 0
      finishReason = null
      usage = {}
    }
    if (chunk.usage !== null && typeof chunk.usage === 'object') usage = mergeUsageSnapshot(usage, chunk.usage)
    if (cancellation !== null && cancellation.cancelled) {
      return new GenerationResult({
        text: parts.join(''),
        model,
        finish_reason: FINISH_REASON_CODES.CANCELLED,
        incomplete: true,
        ...(Object.keys(usage).length === 0 ? {} : { usage }),
      })
    }
    parts.push(chunk.text)
    // 归并而不是覆盖：`[DONE]` 帧携带的 `stop` 不得抹掉先前真实的 `length` /
    // `content_filter` / `cancelled`（见 {@link mergeFinishReason}）。
    finishReason = mergeFinishReason(finishReason, chunk.finish_reason)
  }
  const verdict = classifyTermination(finishReason)
  return new GenerationResult({
    text: parts.join(''),
    model,
    // Report the classifier's code so a missing reason surfaces as
    // `no_termination` rather than as a bare `null` the caller may re-read as success.
    finish_reason: verdict.code,
    incomplete: !verdict.complete,
    ...(Object.keys(usage).length === 0 ? {} : { usage }),
    // Carried in `metadata` because it is an extra field: `GenerationResult` owns
    // `text`/`model`/`finish_reason`/`usage`/`incomplete` and passes the rest through.
    metadata: { termination_reason: verdict.reason, termination_complete: verdict.complete },
  })
}
