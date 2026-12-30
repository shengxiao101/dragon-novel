/**
 * M1 生产领域对象：严格校验、可往返转换为契约 JSON。
 *
 * 与 `runtime/models.py` 一一对应。Python 用 `@dataclass` + `__post_init__`；
 * JS 用 `class` + 构造函数末尾调用 `validate()`（等价于 `__post_init__`），
 * `to_dict` / `from_dict` 改名为 `toJSON` / `fromJSON`。
 *
 * 落盘字段名**保持 snake_case**（`entity_id`、`context_packet_hash`…），
 * 因为它们直接进入契约 JSON 与摘要。
 *
 * @module runtime/models
 */

/**
 * 领域对象输入不符合 M1 契约。
 *
 * 源实现是 `class ModelValidationError(ValueError)`，`message` 就是中文原因本身，
 * 因此保持原样；`code` 是 JS 侧为分支判断补的可寻址标识。
 */
export class ModelValidationError extends Error {
  /**
   * @param {string} message - 中文原因，逐字照抄源实现。
   */
  constructor(message) {
    super(message)
    this.name = 'ModelValidationError'
    this.code = 'MODEL_INVALID'
  }
}

/** 64 位小写 SHA-256 十六进制摘要。 */
const HASH = /^[0-9a-f]{64}$/u

/**
 * 判断值是否为 JSON 对象（源实现里的 `isinstance(x, dict)`）。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是对象（且非数组、非 null）时为 true。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 校验对象字段集合：必填齐备、且没有未知字段（源实现 `_object`）。
 * @param {unknown} payload - 待校验的输入。
 * @param {string[]} required - 必填字段。
 * @param {string[]} allowed - 允许出现的全部字段。
 * @returns {{[key: string]: unknown}} 原样返回的输入对象（不做拷贝，与源实现一致）。
 * @throws {ModelValidationError} `模型输入必须是对象` / `缺少字段：…` / `未知字段：…`。
 * @remarks 未知字段按 Python `sorted(set(payload) - set(allowed))` 排序后报告。
 */
function requireObjectFields(payload, required, allowed) {
  if (!isPlainObject(payload)) {
    throw new ModelValidationError('模型输入必须是对象')
  }
  const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(payload, key))
  const allowedSet = new Set(allowed)
  const unknown = Object.keys(payload).filter((key) => !allowedSet.has(key)).sort()
  if (missing.length > 0) {
    throw new ModelValidationError(`缺少字段：${missing.join(', ')}`)
  }
  if (unknown.length > 0) {
    throw new ModelValidationError(`未知字段：${unknown.join(', ')}`)
  }
  return payload
}

/**
 * 要求值是非空字符串（源实现 `_text`）。
 * @param {unknown} value - 待校验的值。
 * @param {string} field - 诊断里使用的字段名。
 * @returns {string} 原值。
 * @throws {ModelValidationError} `<field> 必须是非空字符串`。
 */
function requireText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ModelValidationError(`${field} 必须是非空字符串`)
  }
  return value
}

/**
 * 要求值是 64 位小写 SHA-256 hex（源实现 `_hash`）。
 * @param {unknown} value - 待校验的值。
 * @param {string} field - 诊断里使用的字段名。
 * @returns {string} 原值。
 * @throws {ModelValidationError} `<field> 必须是 64 位小写 SHA-256 hex`。
 */
function requireHash(value, field) {
  const text = requireText(value, field)
  if (!HASH.test(text)) {
    throw new ModelValidationError(`${field} 必须是 64 位小写 SHA-256 hex`)
  }
  return text
}

/**
 * 要求值是大于等于 `minimum` 的整数（源实现 `_int`；布尔值被拒绝）。
 * @param {unknown} value - 待校验的值。
 * @param {string} field - 诊断里使用的字段名。
 * @param {number} [minimum] - 下界，默认 0。
 * @returns {number} 原值。
 * @throws {ModelValidationError} `<field> 必须是大于等于 <minimum> 的整数`。
 */
function requireInt(value, field, minimum = 0) {
  if (
    typeof value === 'boolean'
    || typeof value !== 'number'
    || !Number.isInteger(value)
    || value < minimum
  ) {
    throw new ModelValidationError(`${field} 必须是大于等于 ${minimum} 的整数`)
  }
  return value
}

/**
 * 要求值是布尔（源实现 `_bool`）。
 * @param {unknown} value - 待校验的值。
 * @param {string} field - 诊断里使用的字段名。
 * @returns {boolean} 原值。
 * @throws {ModelValidationError} `<field> 必须是布尔值`。
 */
function requireBool(value, field) {
  if (typeof value !== 'boolean') {
    throw new ModelValidationError(`${field} 必须是布尔值`)
  }
  return value
}

/**
 * 要求值是非空字符串列表，或允许空列表（源实现 `_texts`）。
 * @param {unknown} value - 待校验的值。
 * @param {string} field - 诊断里使用的字段名前缀。
 * @param {boolean} [nonEmpty] - 是否禁止空列表（默认 false）。
 * @returns {string[]} 原列表（逐项校验）。
 * @throws {ModelValidationError} `<field> 必须是列表` / `<field> 不能为空` / `<field>[i] 必须是非空字符串`。
 */
function requireTexts(value, field, nonEmpty = false) {
  if (!Array.isArray(value)) {
    throw new ModelValidationError(`${field} 必须是列表`)
  }
  if (nonEmpty && value.length === 0) {
    throw new ModelValidationError(`${field} 不能为空`)
  }
  return value.map((item, index) => requireText(item, `${field}[${index}]`))
}

/**
 * 要求值是列表，**不做逐项校验**（嵌套对象列表由各自的 `fromJSON` 负责）。
 *
 * 存在的理由：`validate()` 里对调用方给进来的集合直接 `.map()` 时，非数组会抛出裸
 * `TypeError: x.map is not a function`，与各 `fromJSON` 声明的
 * `@throws {ModelValidationError}` 不符，也让"字段值非法"与"代码本身出错"在调用方
 * 眼里无法区分。这里的判定与 {@link requireTexts} 的 `必须是列表` 分支同文案。
 *
 * @param {unknown} value - 待校验的值。
 * @param {string} field - 诊断里使用的字段名。
 * @returns {unknown[]} 原列表（同一个引用）。
 * @throws {ModelValidationError} `<field> 必须是列表`。
 */
function requireList(value, field) {
  if (!Array.isArray(value)) {
    throw new ModelValidationError(`${field} 必须是列表`)
  }
  return value
}

/**
 * 要求 version 为 1（源实现 `_version`）。
 * @param {unknown} value - 待校验的值。
 * @returns {unknown} 原值。
 * @throws {ModelValidationError} `version 必须为 1`。
 */
function requireVersion(value) {
  if (value !== 1) {
    throw new ModelValidationError('version 必须为 1')
  }
  return value
}

/**
 * 把可接受的对象/实例统一成类实例（源实现的 `x if isinstance(x, C) else C.from_dict(x)`）。
 * @template T
 * @param {unknown} value - 待转换的值。
 * @param {new (...args: never[]) => T} cls - 目标类。
 * @returns {T} 转换后的实例。
 */
function coerceInstance(value, cls) {
  return value instanceof cls ? value : cls.fromJSON(value)
}

/**
 * 章节设计契约对象。
 */
export class ChapterDesign {
  /**
   * 字段顺序与源 `dataclass` 声明顺序一致（`toJSON` 的键序照抄）。
   * @type {string[]}
   */
  static FIELDS = [
    'version', 'chapter', 'pov', 'reader_expectation', 'immediate_goal',
    'opposition', 'choice', 'cost', 'required_state_change',
    'forbidden_revelations', 'scene_beats', 'ending_effect', 'status',
  ]

  /**
   * @param {object} payload - 字段对象；键名与 {@link ChapterDesign.FIELDS} 相同。
   * @param {number} payload.version - 必须为 1。
   * @param {number} payload.chapter - 正整数字号。
   * @param {string} payload.pov - POV 实体 ID。
   * @param {string} payload.reader_expectation - 读者预期。
   * @param {string} payload.immediate_goal - 本章目标。
   * @param {string} payload.opposition - 对抗。
   * @param {string} payload.choice - 选择。
   * @param {string} payload.cost - 代价。
   * @param {string|object} payload.required_state_change - 必填的状态变化（字符串或结构化对象）。
   * @param {string[]} payload.forbidden_revelations - 禁止提前揭示的内容。
   * @param {Array<string|object>} payload.scene_beats - 场景节拍，不能为空。
   * @param {string} payload.ending_effect - 收束效果。
   * @param {string} payload.status - draft/confirmed/needs-review。
   */
  constructor(payload) {
    this.version = payload.version
    this.chapter = payload.chapter
    this.pov = payload.pov
    this.reader_expectation = payload.reader_expectation
    this.immediate_goal = payload.immediate_goal
    this.opposition = payload.opposition
    this.choice = payload.choice
    this.cost = payload.cost
    this.required_state_change = payload.required_state_change
    this.forbidden_revelations = payload.forbidden_revelations
    this.scene_beats = payload.scene_beats
    this.ending_effect = payload.ending_effect
    this.status = payload.status
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    requireVersion(this.version)
    requireInt(this.chapter, 'chapter', 1)
    for (const field of ChapterDesign.FIELDS.slice(2, 8)) {
      requireText(this[field], field)
    }
    if (typeof this.required_state_change === 'string') {
      requireText(this.required_state_change, 'required_state_change')
    } else if (isPlainObject(this.required_state_change)) {
      const required = ['entity', 'field', 'before', 'after', 'verification']
      const change = this.required_state_change
      const missing = required.filter((key) => !Object.prototype.hasOwnProperty.call(change, key))
      if (missing.length > 0 || change.before === change.after) {
        throw new ModelValidationError('required_state_change 必须描述可验证的前后变化')
      }
      for (const key of required) {
        requireText(String(change[key]), `required_state_change.${key}`)
      }
    } else {
      throw new ModelValidationError('required_state_change 必须是字符串或结构化对象')
    }
    requireTexts(this.forbidden_revelations, 'forbidden_revelations')
    if (!Array.isArray(this.scene_beats) || this.scene_beats.length === 0) {
      throw new ModelValidationError('scene_beats 不能为空')
    }
    this.scene_beats.forEach((beat, index) => {
      if (typeof beat === 'string') {
        requireText(beat, `scene_beats[${index}]`)
      } else if (isPlainObject(beat)) {
        for (const key of ['purpose', 'cause', 'turn']) {
          requireText(beat[key], `scene_beats[${index}].${key}`)
        }
      } else {
        throw new ModelValidationError(`scene_beats[${index}] 必须是字符串或结构化节拍`)
      }
    })
    requireText(this.ending_effect, 'ending_effect')
    if (!['draft', 'confirmed', 'needs-review'].includes(this.status)) {
      throw new ModelValidationError('status 必须为 draft/confirmed/needs-review')
    }
  }

  /**
   * 转成契约 JSON 对象（等价于 `dataclasses.asdict`：浅拷贝一层，嵌套值按原引用）。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象。
   */
  toJSON() {
    const payload = {}
    for (const field of ChapterDesign.FIELDS) payload[field] = this[field]
    return payload
  }

  /**
   * 从契约 JSON 对象构造；未知字段与缺失字段都会被拒绝。
   * @param {unknown} payload - 输入对象。
   * @returns {ChapterDesign} 通过校验的实例。
   * @throws {ModelValidationError} 字段集合不合法或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, ChapterDesign.FIELDS, ChapterDesign.FIELDS)
    const fields = {}
    for (const field of ChapterDesign.FIELDS) fields[field] = data[field]
    return new ChapterDesign(fields)
  }
}

/**
 * OpenAI 兼容接口的一条 message。
 */
export class PromptMessage {
  /** @type {string[]} */
  static FIELDS = ['role', 'content', 'name']

  /**
   * @param {object} payload - 字段对象。
   * @param {string} payload.role - system/user/assistant/tool。
   * @param {string} payload.content - 消息正文（可为空串）。
   * @param {string} [payload.name] - 可选名字。
   */
  constructor(payload) {
    this.role = payload.role
    this.content = payload.content
    this.name = payload.name
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 角色不支持、content 不是字符串、name 非法。
   */
  validate() {
    if (!['system', 'user', 'assistant', 'tool'].includes(this.role)) {
      throw new ModelValidationError('message.role 不是支持的角色')
    }
    if (typeof this.content !== 'string') {
      throw new ModelValidationError('message.content 必须是字符串')
    }
    if (this.name !== null && this.name !== undefined) {
      requireText(this.name, 'message.name')
    }
  }

  /**
   * 从契约 JSON 对象构造；`name` 可缺省。
   * @param {unknown} payload - 输入对象。
   * @returns {PromptMessage} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, ['role', 'content'], PromptMessage.FIELDS)
    return new PromptMessage({
      role: data.role,
      content: data.content,
      name: Object.prototype.hasOwnProperty.call(data, 'name') ? data.name : undefined,
    })
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{role: string, content: string, name?: string}} 载荷。
   * @remarks
   * 不带 name 时**不要**输出 `name: null`：这个对象会直接作为 OpenAI 兼容接口的
   * `messages[]` 发出去，而严格的网关会因 `name` 不是字符串判整条请求 400
   * （实测：「messages.0.name 类型错误」）。
   */
  toJSON() {
    const payload = { role: this.role, content: this.content }
    if (this.name !== null && this.name !== undefined) payload.name = this.name
    return payload
  }
}

/**
 * 提示词分区记录。
 */
export class PromptSection {
  /** @type {string[]} */
  static FIELDS = [
    'id', 'kind', 'source', 'reason', 'priority', 'mandatory',
    'estimated_tokens', 'included', 'content_hash',
  ]

  /**
   * @param {object} payload - 字段对象。
   * @param {string} payload.id - 分区 ID。
   * @param {string} payload.kind - 分区类型。
   * @param {string} payload.source - 来源引用。
   * @param {string} payload.reason - 入选/拒选原因。
   * @param {number} payload.priority - 整数优先级（可负）。
   * @param {boolean} payload.mandatory - 是否强制。
   * @param {number} payload.estimated_tokens - 估算 token，非负整数。
   * @param {boolean} payload.included - 是否入包。
   * @param {string} payload.content_hash - 内容摘要（64 位小写 hex）。
   */
  constructor(payload) {
    this.id = payload.id
    this.kind = payload.kind
    this.source = payload.source
    this.reason = payload.reason
    this.priority = payload.priority
    this.mandatory = payload.mandatory
    this.estimated_tokens = payload.estimated_tokens
    this.included = payload.included
    this.content_hash = payload.content_hash
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法；`priority` 为布尔值时按「必须是整数」拒绝。
   */
  validate() {
    for (const field of ['id', 'kind', 'source', 'reason']) {
      requireText(this[field], `section.${field}`)
    }
    if (
      typeof this.priority === 'boolean'
      || typeof this.priority !== 'number'
      || !Number.isInteger(this.priority)
    ) {
      throw new ModelValidationError('section.priority 必须是整数')
    }
    requireBool(this.mandatory, 'section.mandatory')
    requireInt(this.estimated_tokens, 'section.estimated_tokens')
    requireBool(this.included, 'section.included')
    requireHash(this.content_hash, 'section.content_hash')
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象。
   */
  toJSON() {
    const payload = {}
    for (const field of PromptSection.FIELDS) payload[field] = this[field]
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {PromptSection} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, PromptSection.FIELDS, PromptSection.FIELDS)
    const fields = {}
    for (const field of PromptSection.FIELDS) fields[field] = data[field]
    return new PromptSection(fields)
  }
}

/**
 * 提示词预算使用情况。
 */
export class PromptBudget {
  /** @type {string[]} */
  static FIELDS = ['allocated', 'used', 'truncated', 'fallback_tokenizer']

  /**
   * @param {object} payload - 字段对象。
   * @param {number} payload.allocated - 预算上限，非负整数。
   * @param {number} payload.used - 已用，非负整数。
   * @param {boolean} payload.truncated - 是否发生截断。
   * @param {boolean} payload.fallback_tokenizer - 是否使用回退分词器。
   */
  constructor(payload) {
    this.allocated = payload.allocated
    this.used = payload.used
    this.truncated = payload.truncated
    this.fallback_tokenizer = payload.fallback_tokenizer
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    requireInt(this.allocated, 'budget.allocated')
    requireInt(this.used, 'budget.used')
    requireBool(this.truncated, 'budget.truncated')
    requireBool(this.fallback_tokenizer, 'budget.fallback_tokenizer')
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象。
   */
  toJSON() {
    const payload = {}
    for (const field of PromptBudget.FIELDS) payload[field] = this[field]
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {PromptBudget} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, PromptBudget.FIELDS, PromptBudget.FIELDS)
    const fields = {}
    for (const field of PromptBudget.FIELDS) fields[field] = data[field]
    return new PromptBudget(fields)
  }
}

/**
 * 一次编译产出的完整提示词包。
 */
export class PromptEnvelope {
  /** @type {string[]} */
  static FIELDS = [
    'version', 'request_id', 'model', 'messages', 'sections', 'budget',
    'context_hash', 'prompt_hash',
  ]

  /**
   * @param {object} payload - 字段对象。
   * @param {number} payload.version - 必须为 1。
   * @param {string} payload.request_id - 请求 ID。
   * @param {string} payload.model - 目标模型。
   * @param {Array<PromptMessage|object>} payload.messages - 消息列表（非空）。
   * @param {Array<PromptSection|object>} payload.sections - 分区列表（非空）。
   * @param {PromptBudget|object} payload.budget - 预算。
   * @param {string} payload.context_hash - 上下文摘要。
   * @param {string} payload.prompt_hash - 提示词摘要。
   */
  constructor(payload) {
    this.version = payload.version
    this.request_id = payload.request_id
    this.model = payload.model
    this.messages = payload.messages
    this.sections = payload.sections
    this.budget = payload.budget
    this.context_hash = payload.context_hash
    this.prompt_hash = payload.prompt_hash
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`：会把嵌套的普通对象**就地转成实例**。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   * @remarks 副作用：`messages` / `sections` / `budget` 会被替换为实例（与源实现一致）。
   */
  validate() {
    requireVersion(this.version)
    requireText(this.request_id, 'request_id')
    requireText(this.model, 'model')
    // 先断言是列表再展开：非数组 payload 必须给 `ModelValidationError`（见 requireList）。
    this.messages = requireList(this.messages, 'messages')
      .map((item) => coerceInstance(item, PromptMessage))
    this.sections = requireList(this.sections, 'sections')
      .map((item) => coerceInstance(item, PromptSection))
    if (this.messages.length === 0) {
      throw new ModelValidationError('messages 不能为空')
    }
    if (this.sections.length === 0) {
      throw new ModelValidationError('sections 不能为空')
    }
    if (!(this.budget instanceof PromptBudget)) {
      this.budget = PromptBudget.fromJSON(this.budget)
    }
    requireHash(this.context_hash, 'context_hash')
    requireHash(this.prompt_hash, 'prompt_hash')
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 载荷对象。
   * @remarks messages 逐条走 {@link PromptMessage.toJSON}，避免把 `name: undefined` 也带出去。
   */
  toJSON() {
    const payload = {}
    for (const field of PromptEnvelope.FIELDS) payload[field] = this[field]
    payload.messages = this.messages.map((message) => message.toJSON())
    payload.sections = this.sections.map((section) => section.toJSON())
    payload.budget = this.budget.toJSON()
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {PromptEnvelope} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, PromptEnvelope.FIELDS, PromptEnvelope.FIELDS)
    const fields = {}
    for (const field of PromptEnvelope.FIELDS) fields[field] = data[field]
    return new PromptEnvelope(fields)
  }
}

/**
 * 审查发现项。
 */
export class ReviewFinding {
  /** @type {string[]} */
  static FIELDS = ['id', 'code', 'message', 'evidence_ids']

  /**
   * @param {object} payload - 字段对象。
   * @param {string} payload.id - 发现项 ID。
   * @param {string} payload.code - 稳定诊断码。
   * @param {string} payload.message - 中文说明。
   * @param {string[]} payload.evidence_ids - 关联证据 ID（可空列表）。
   */
  constructor(payload) {
    this.id = payload.id
    this.code = payload.code
    this.message = payload.message
    this.evidence_ids = payload.evidence_ids
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    for (const field of ['id', 'code', 'message']) {
      requireText(this[field], `finding.${field}`)
    }
    requireTexts(this.evidence_ids, 'finding.evidence_ids')
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象。
   */
  toJSON() {
    const payload = {}
    for (const field of ReviewFinding.FIELDS) payload[field] = this[field]
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {ReviewFinding} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, ReviewFinding.FIELDS, ReviewFinding.FIELDS)
    const fields = {}
    for (const field of ReviewFinding.FIELDS) fields[field] = data[field]
    return new ReviewFinding(fields)
  }
}

/**
 * 审查证据。
 */
export class ReviewEvidence {
  /** @type {string[]} */
  static FIELDS = ['id', 'source', 'quote', 'location']

  /**
   * @param {object} payload - 字段对象。
   * @param {string} payload.id - 证据 ID。
   * @param {string} payload.source - 来源文件。
   * @param {string} payload.quote - 引文。
   * @param {string} [payload.location] - 可选位置。
   */
  constructor(payload) {
    this.id = payload.id
    this.source = payload.source
    this.quote = payload.quote
    this.location = payload.location
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    for (const field of ['id', 'source', 'quote']) {
      requireText(this[field], `evidence.${field}`)
    }
    if (this.location !== null && this.location !== undefined) {
      requireText(this.location, 'evidence.location')
    }
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象（`location` 缺席时为 null）。
   */
  toJSON() {
    const payload = {}
    for (const field of ReviewEvidence.FIELDS) {
      payload[field] = this[field] === undefined ? null : this[field]
    }
    return payload
  }

  /**
   * 从契约 JSON 对象构造；`location` 可缺省。
   * @param {unknown} payload - 输入对象。
   * @returns {ReviewEvidence} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, ['id', 'source', 'quote'], ReviewEvidence.FIELDS)
    const fields = {}
    for (const field of ReviewEvidence.FIELDS) {
      fields[field] = Object.prototype.hasOwnProperty.call(data, field) ? data[field] : undefined
    }
    return new ReviewEvidence(fields)
  }
}

/**
 * 一次审查的完整报告。
 */
export class ReviewReport {
  /** @type {string[]} */
  static FIELDS = [
    'version', 'review_id', 'chapter', 'reviewed_text_hash', 'hard_failures',
    'soft_findings', 'evidence', 'revision_instructions',
  ]

  /**
   * @param {object} payload - 字段对象。
   * @param {number} payload.version - 必须为 1。
   * @param {string} payload.review_id - 审查 ID。
   * @param {number} payload.chapter - 正整数字号。
   * @param {string} payload.reviewed_text_hash - 被审正文摘要。
   * @param {Array<ReviewFinding|object>} payload.hard_failures - 硬失败。
   * @param {Array<ReviewFinding|object>} payload.soft_findings - 软发现。
   * @param {Array<ReviewEvidence|object>} payload.evidence - 证据。
   * @param {string[]} payload.revision_instructions - 修订指令。
   */
  constructor(payload) {
    this.version = payload.version
    this.review_id = payload.review_id
    this.chapter = payload.chapter
    this.reviewed_text_hash = payload.reviewed_text_hash
    this.hard_failures = payload.hard_failures
    this.soft_findings = payload.soft_findings
    this.evidence = payload.evidence
    this.revision_instructions = payload.revision_instructions
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`：嵌套普通对象就地转成实例。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    requireVersion(this.version)
    requireText(this.review_id, 'review_id')
    requireInt(this.chapter, 'chapter', 1)
    requireHash(this.reviewed_text_hash, 'reviewed_text_hash')
    // 同 PromptEnvelope.validate：非数组必须先给 `ModelValidationError`，不能抛裸 TypeError。
    this.hard_failures = requireList(this.hard_failures, 'hard_failures')
      .map((item) => coerceInstance(item, ReviewFinding))
    this.soft_findings = requireList(this.soft_findings, 'soft_findings')
      .map((item) => coerceInstance(item, ReviewFinding))
    this.evidence = requireList(this.evidence, 'evidence')
      .map((item) => coerceInstance(item, ReviewEvidence))
    requireTexts(this.revision_instructions, 'revision_instructions')
  }

  /**
   * 转成契约 JSON 对象（嵌套对象递归展开，等价于 `dataclasses.asdict`）。
   * @returns {{[key: string]: unknown}} 载荷对象。
   */
  toJSON() {
    const payload = {}
    for (const field of ReviewReport.FIELDS) payload[field] = this[field]
    payload.hard_failures = this.hard_failures.map((item) => item.toJSON())
    payload.soft_findings = this.soft_findings.map((item) => item.toJSON())
    payload.evidence = this.evidence.map((item) => item.toJSON())
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {ReviewReport} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, ReviewReport.FIELDS, ReviewReport.FIELDS)
    const fields = {}
    for (const field of ReviewReport.FIELDS) fields[field] = data[field]
    return new ReviewReport(fields)
  }
}

/**
 * 生成记录的审查摘要。
 */
export class GenerationReviewSummary {
  /** @type {string[]} */
  static FIELDS = ['review_id', 'status', 'hard_failure_count', 'soft_finding_count']

  /**
   * @param {object} payload - 字段对象。
   * @param {string} payload.review_id - 审查 ID。
   * @param {string} payload.status - pending/pass/fail。
   * @param {number} payload.hard_failure_count - 硬失败数。
   * @param {number} payload.soft_finding_count - 软发现数。
   */
  constructor(payload) {
    this.review_id = payload.review_id
    this.status = payload.status
    this.hard_failure_count = payload.hard_failure_count
    this.soft_finding_count = payload.soft_finding_count
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    requireText(this.review_id, 'review.review_id')
    if (!['pending', 'pass', 'fail'].includes(this.status)) {
      throw new ModelValidationError('review.status 必须为 pending/pass/fail')
    }
    requireInt(this.hard_failure_count, 'review.hard_failure_count')
    requireInt(this.soft_finding_count, 'review.soft_finding_count')
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象。
   */
  toJSON() {
    const payload = {}
    for (const field of GenerationReviewSummary.FIELDS) payload[field] = this[field]
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {GenerationReviewSummary} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, GenerationReviewSummary.FIELDS, GenerationReviewSummary.FIELDS)
    const fields = {}
    for (const field of GenerationReviewSummary.FIELDS) fields[field] = data[field]
    return new GenerationReviewSummary(fields)
  }
}

/**
 * 一次生成（可能被重试、被选中、被写回）。
 */
export class GenerationRecord {
  /** @type {string[]} */
  static FIELDS = [
    'version', 'generation_id', 'chapter', 'context_request_hash', 'context_packet_hash',
    'prompt_hash', 'model', 'sampling', 'started_at', 'ended_at', 'status', 'retry_count',
    'error', 'output_text', 'truncated', 'finish_reason', 'review', 'selected', 'saved',
    'delta_committed',
  ]

  /** @type {string[]} */
  static STATUSES = [
    'requested', 'designed', 'context_ready', 'prompt_ready', 'generating', 'draft_ready',
    'reviewed', 'selected', 'saved', 'delta_proposed', 'memory_committed', 'failed', 'cancelled',
  ]

  /**
   * @param {object} payload - 字段对象。
   * @param {number} payload.version - 必须为 1。
   * @param {string} payload.generation_id - 生成 ID。
   * @param {number} payload.chapter - 正整数字号。
   * @param {string} payload.context_request_hash - 请求摘要。
   * @param {string} payload.context_packet_hash - 上下文包摘要。
   * @param {string} payload.prompt_hash - 提示词摘要。
   * @param {string} payload.model - 模型名。
   * @param {object} payload.sampling - 采样参数（原样保存）。
   * @param {string} payload.started_at - 开始时间（ISO 字符串）。
   * @param {string|null} [payload.ended_at] - 结束时间。
   * @param {string} payload.status - 见 {@link GenerationRecord.STATUSES}。
   * @param {number} payload.retry_count - 重试次数。
   * @param {string|null} [payload.error] - 错误文本。
   * @param {string} payload.output_text - 输出正文（可为空串）。
   * @param {boolean} payload.truncated - 是否截断。
   * @param {string|null} [payload.finish_reason] - 结束原因。
   * @param {GenerationReviewSummary|object|null} [payload.review] - 审查摘要。
   * @param {boolean} payload.selected - 是否被选中。
   * @param {boolean} payload.saved - 是否已保存。
   * @param {boolean} payload.delta_committed - 增量是否已写回。
   */
  constructor(payload) {
    this.version = payload.version
    this.generation_id = payload.generation_id
    this.chapter = payload.chapter
    this.context_request_hash = payload.context_request_hash
    this.context_packet_hash = payload.context_packet_hash
    this.prompt_hash = payload.prompt_hash
    this.model = payload.model
    this.sampling = payload.sampling
    this.started_at = payload.started_at
    this.ended_at = payload.ended_at
    this.status = payload.status
    this.retry_count = payload.retry_count
    this.error = payload.error
    this.output_text = payload.output_text
    this.truncated = payload.truncated
    this.finish_reason = payload.finish_reason
    this.review = payload.review
    this.selected = payload.selected
    this.saved = payload.saved
    this.delta_committed = payload.delta_committed
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`：`review` 为普通对象时就地转成实例。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    requireVersion(this.version)
    requireText(this.generation_id, 'generation_id')
    requireInt(this.chapter, 'chapter', 1)
    requireHash(this.context_request_hash, 'context_request_hash')
    requireHash(this.context_packet_hash, 'context_packet_hash')
    requireHash(this.prompt_hash, 'prompt_hash')
    requireText(this.model, 'model')
    if (!isPlainObject(this.sampling)) {
      throw new ModelValidationError('sampling 必须是对象')
    }
    requireText(this.started_at, 'started_at')
    if (this.ended_at !== null && this.ended_at !== undefined) {
      requireText(this.ended_at, 'ended_at')
    }
    if (!GenerationRecord.STATUSES.includes(this.status)) {
      throw new ModelValidationError('status 不是支持的生成状态')
    }
    requireInt(this.retry_count, 'retry_count')
    if (this.error !== null && this.error !== undefined && typeof this.error !== 'string') {
      throw new ModelValidationError('error 必须是字符串或 null')
    }
    if (typeof this.output_text !== 'string') {
      throw new ModelValidationError('output_text 必须是字符串')
    }
    requireBool(this.truncated, 'truncated')
    if (this.finish_reason !== null && this.finish_reason !== undefined) {
      requireText(this.finish_reason, 'finish_reason')
    }
    if (
      this.review !== null
      && this.review !== undefined
      && !(this.review instanceof GenerationReviewSummary)
    ) {
      this.review = GenerationReviewSummary.fromJSON(this.review)
    }
    requireBool(this.selected, 'selected')
    requireBool(this.saved, 'saved')
    requireBool(this.delta_committed, 'delta_committed')
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象。
   * @remarks 源实现直接 `asdict`，实例态 `review` 会被递归展开；这里同样展开成对象。
   */
  toJSON() {
    const payload = {}
    for (const field of GenerationRecord.FIELDS) {
      const value = this[field]
      payload[field] = value === undefined ? null : value
    }
    if (this.review instanceof GenerationReviewSummary) {
      payload.review = this.review.toJSON()
    }
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {GenerationRecord} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, GenerationRecord.FIELDS, GenerationRecord.FIELDS)
    const fields = {}
    for (const field of GenerationRecord.FIELDS) {
      fields[field] = Object.prototype.hasOwnProperty.call(data, field) ? data[field] : undefined
    }
    return new GenerationRecord(fields)
  }
}

/**
 * 分支状态（从某一章/某条消息分叉出来的候选线）。
 */
export class BranchState {
  /** @type {string[]} */
  static FIELDS = [
    'version', 'branch_id', 'parent_branch_id', 'parent_version', 'fork_chapter',
    'fork_message_index', 'candidate_text_path', 'memory_overlay', 'status',
  ]

  /**
   * @param {object} payload - 字段对象。
   * @param {number} payload.version - 必须为 1。
   * @param {string} payload.branch_id - 分支 ID。
   * @param {string|null} [payload.parent_branch_id] - 父分支 ID。
   * @param {string} payload.parent_version - 分叉点版本摘要。
   * @param {number} payload.fork_chapter - 正整数字号。
   * @param {number} payload.fork_message_index - 消息下标，非负整数。
   * @param {string} payload.candidate_text_path - 候选正文路径。
   * @param {object} payload.memory_overlay - memory 覆盖。
   * @param {string} payload.status - draft/selected/promoted/abandoned。
   */
  constructor(payload) {
    this.version = payload.version
    this.branch_id = payload.branch_id
    this.parent_branch_id = payload.parent_branch_id
    this.parent_version = payload.parent_version
    this.fork_chapter = payload.fork_chapter
    this.fork_message_index = payload.fork_message_index
    this.candidate_text_path = payload.candidate_text_path
    this.memory_overlay = payload.memory_overlay
    this.status = payload.status
    this.validate()
  }

  /**
   * 等价于源实现的 `__post_init__`。
   * @returns {void}
   * @throws {ModelValidationError} 任一字段非法。
   */
  validate() {
    requireVersion(this.version)
    requireText(this.branch_id, 'branch_id')
    if (this.parent_branch_id !== null && this.parent_branch_id !== undefined) {
      requireText(this.parent_branch_id, 'parent_branch_id')
    }
    requireHash(this.parent_version, 'parent_version')
    requireInt(this.fork_chapter, 'fork_chapter', 1)
    requireInt(this.fork_message_index, 'fork_message_index')
    requireText(this.candidate_text_path, 'candidate_text_path')
    if (!isPlainObject(this.memory_overlay)) {
      throw new ModelValidationError('memory_overlay 必须是对象')
    }
    if (!['draft', 'selected', 'promoted', 'abandoned'].includes(this.status)) {
      throw new ModelValidationError('status 必须为 draft/selected/promoted/abandoned')
    }
  }

  /**
   * 转成契约 JSON 对象。
   * @returns {{[key: string]: unknown}} 平铺后的字段对象（`parent_branch_id` 缺席时为 null）。
   */
  toJSON() {
    const payload = {}
    for (const field of BranchState.FIELDS) {
      payload[field] = this[field] === undefined ? null : this[field]
    }
    return payload
  }

  /**
   * 从契约 JSON 对象构造。
   * @param {unknown} payload - 输入对象。
   * @returns {BranchState} 实例。
   * @throws {ModelValidationError} 字段集合或字段值非法。
   */
  static fromJSON(payload) {
    const data = requireObjectFields(payload, BranchState.FIELDS, BranchState.FIELDS)
    const fields = {}
    for (const field of BranchState.FIELDS) fields[field] = data[field]
    return new BranchState(fields)
  }
}
