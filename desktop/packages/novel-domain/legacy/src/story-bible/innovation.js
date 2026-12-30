/**
 * 维护创新设定会话：候选、反馈、回退、审计和落盘计划。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/innovation.py`。
 *
 * 契约要点：
 *
 * - 会话是**纯数据**：`session_digest` 覆盖除 `state` / `approval` / `session_digest`
 *   之外的全部字段，内容改一个字节就必须重新生成摘要；
 * - 结构门禁（{@link validateSession}）返回诊断数组、不改抛异常；
 *   状态门禁（{@link recordBatch} / {@link transition} / …）抛 {@link SessionError}，
 *   `message` 与源实现逐字一致；
 * - 所有状态迁移函数都返回**新对象**（`copy.deepcopy` 的等价是 `structuredClone`），
 *   调用方手里的旧会话不会被就地改写。
 *
 * 时间源可注入（PORTING §5 规则 12）：{@link dependencies}.utcNow 优先，生产环境保持 `null`。
 *
 * 调用形态：源实现里 `record_feedback` 与 `build_write_plan` 用关键字参数调用，JS 侧
 * 前者收一个选项对象（键名照抄 keyword 名），后者收 `{project_root}`；其余函数的参数
 * 是位置参数，按原顺序保留。
 *
 * @module story-bible/innovation
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve as resolvePath } from 'node:path'

import { createPlan } from './change-plans.js'
import { VALID_TYPES, isValidId } from './contracts.js'
import { issue, issueAsDict } from '../lib/diagnostics.js'
import { digestJson } from '../lib/hashing.js'
import { atomicWriteText } from './io.js'
import { jsonText, parseJson } from '../lib/json.js'

/** 创新会话状态机。 */
export const STATES = Object.freeze([
  'briefing',
  'candidate-review',
  'rule-lock',
  'conflict-lock',
  'mystery-lock',
  'audit-review',
  'ready-to-write',
  'committed',
  'abandoned',
])

/** 批次 ID → 该批次开始时必须处于的状态。 */
export const BATCH_STATES = Object.freeze({
  A: 'briefing',
  B: 'candidate-review',
  C: 'rule-lock',
  D: 'conflict-lock',
  E: 'mystery-lock',
  F: 'audit-review',
})

/** 批次 ID 的顺序（`tuple(BATCH_STATES)`）。 */
export const BATCH_IDS = Object.freeze(['A', 'B', 'C', 'D', 'E', 'F'])

/** 批次 ID → 完成该批次之后应处于的状态。 */
export const STATE_AFTER_BATCH = Object.freeze({
  A: 'candidate-review',
  B: 'rule-lock',
  C: 'conflict-lock',
  D: 'mystery-lock',
  E: 'audit-review',
  F: 'ready-to-write',
})

/** 允许的状态迁移。 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  briefing: Object.freeze(new Set(['candidate-review', 'abandoned'])),
  'candidate-review': Object.freeze(new Set(['rule-lock', 'abandoned'])),
  'rule-lock': Object.freeze(new Set(['conflict-lock', 'abandoned'])),
  'conflict-lock': Object.freeze(new Set(['mystery-lock', 'abandoned'])),
  'mystery-lock': Object.freeze(new Set(['audit-review', 'abandoned'])),
  'audit-review': Object.freeze(new Set(['ready-to-write', 'abandoned'])),
  'ready-to-write': Object.freeze(new Set(['abandoned'])),
  committed: Object.freeze(new Set()),
  abandoned: Object.freeze(new Set()),
})

/** 候选必须具备的因果组件（缺任何一个都不能进入候选审阅）。 */
export const CANDIDATE_FIELDS = Object.freeze([
  'candidate_id',
  'title',
  'rule',
  'resource_cost',
  'conflict',
  'mystery_hook',
  'connections',
  'risks',
  'pending_questions',
])

/** 会话 ID 模式。 */
export const SESSION_ID_RE = /^INNOV-[0-9]{8}-[0-9]{3}$/

/** 创新对象不得写入的前缀（相对项目根）。 */
export const FORBIDDEN_WRITE_PREFIXES = Object.freeze(['story-bible/_sources/'])

/** 创新会话未通过结构或状态门禁。 */
export class SessionError extends Error {
  /**
   * @param {string} message - 中文说明；与源实现的 `raise SessionError(...)` 逐字一致。
   */
  constructor(message) {
    super(message)
    this.name = 'SessionError'
  }
}

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * `utcNow` 是时间注入点（PORTING §5 规则 12：时间必须可注入以便测试）；生产环境保持 `null`。
 * @type {{utcNow: (() => string)|null}}
 */
export const dependencies = {
  utcNow: null,
}

/**
 * Python `datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")`。
 * @returns {string} `YYYY-MM-DDTHH:MM:SSZ`。
 */
function utcNow() {
  if (typeof dependencies.utcNow === 'function') return String(dependencies.utcNow())
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * Python `str()` 的等价文本。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * Python `repr()` 的等价文本（诊断文案里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value !== 'string') return String(value)
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/**
 * Python `isinstance(value, dict)` 的近似：只认普通对象。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为映射。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python `value in <集合>` 对集合字面量的等价判定。
 * @param {unknown} value - 值。
 * @param {Iterable<string>} collection - 允许取值。
 * @returns {boolean} 是否包含。
 */
function oneOf(value, collection) {
  if (typeof value !== 'string') return false
  for (const item of collection) if (item === value) return true
  return false
}

/**
 * Python `type(value) is int`（排除布尔）的等价判定。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为整数。
 */
function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value)
}

/**
 * 会话摘要的载荷：**排除** `state` / `approval` / `session_digest`。
 *
 * 这三个字段不进摘要是有意的：`approval` 记录的是"对某个摘要的批准"，
 * 把它算进摘要会让"批准"永远改变被批准的内容。
 * @param {Record<string, unknown>} session - 会话。
 * @returns {Record<string, unknown>} 摘要载荷。
 */
function digestPayload(session) {
  /** @type {Record<string, unknown>} */
  const payload = {}
  for (const key of [
    'version',
    'session_id',
    'revision',
    'target_scope',
    'constraints',
    'batches',
    'candidates',
    'author_feedback',
    'planned_objects',
    'validation',
  ]) {
    if (Object.hasOwn(session, key)) payload[key] = session[key]
  }
  return payload
}

/**
 * 会话内容摘要（规范化 JSON 的 sha256）。
 * @param {Record<string, unknown>} session - 会话。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function sessionDigest(session) {
  return digestJson(digestPayload(session))
}

/**
 * 新建一个处于 `briefing` 的创新会话。
 *
 * 建好即自检：结构不合法时抛 {@link SessionError}，不会交出一个"看起来能用的坏会话"。
 * @param {string} sessionId - 会话 ID（`INNOV-YYYYMMDD-NNN`）。
 * @param {Record<string, unknown>|null} [targetScope] - 目标作用域。
 * @param {Record<string, unknown>|null} [constraints] - 约束。
 * @returns {Record<string, unknown>} 会话。
 * @throws {SessionError} 会话结构不合法时。
 */
export function createSession(sessionId, targetScope = null, constraints = null) {
  /** @type {Record<string, unknown>} */
  const session = {
    version: 1,
    session_id: sessionId,
    revision: 0,
    state: 'briefing',
    target_scope: structuredClone(targetScope ?? {}),
    constraints: structuredClone(constraints ?? {}),
    batches: [],
    candidates: [],
    author_feedback: [],
    planned_objects: [],
    approval: { status: 'pending' },
    validation: [],
  }
  session.session_digest = sessionDigest(session)
  const issues = validateSession(session)
  if (issues.length > 0) {
    throw new SessionError(issues.map((item) => item.message).join('; '))
  }
  return session
}

/**
 * 校验一个候选是否具备全部因果组件与正确的字段类型。
 * @param {unknown} candidate - 候选。
 * @param {string} path - 诊断用的定位前缀。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function validateCandidate(candidate, path) {
  if (!isMapping(candidate)) {
    return [issueAsDict(issue('INNOVATION_CANDIDATE_INVALID', path, '候选必须是对象'))]
  }
  /** @type {Array<Record<string, string>>} */
  const issues = []
  for (const field of CANDIDATE_FIELDS) {
    const value = candidate[field] === undefined ? null : candidate[field]
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      issues.push(issueAsDict(issue(
        'INNOVATION_CANDIDATE_FIELD_MISSING', `${path}.${field}`, `候选缺少因果组件：${field}`,
      )))
    }
  }
  for (const field of ['connections', 'risks', 'pending_questions']) {
    if (Object.hasOwn(candidate, field) && !Array.isArray(candidate[field])) {
      issues.push(issueAsDict(issue(
        'INNOVATION_CANDIDATE_FIELD_INVALID', `${path}.${field}`, `候选字段必须是数组：${field}`,
      )))
    } else if (Object.hasOwn(candidate, field)) {
      const values = candidate[field]
      for (let index = 0; index < values.length; index += 1) {
        if (typeof values[index] !== 'string') {
          issues.push(issueAsDict(issue(
            'INNOVATION_CANDIDATE_FIELD_INVALID', `${path}.${field}[${index}]`,
            `候选数组元素必须是字符串：${field}`,
          )))
        }
      }
    }
  }
  for (const field of ['candidate_id', 'title', 'rule', 'resource_cost', 'conflict', 'mystery_hook']) {
    if (Object.hasOwn(candidate, field) && typeof candidate[field] !== 'string') {
      issues.push(issueAsDict(issue(
        'INNOVATION_CANDIDATE_FIELD_INVALID', `${path}.${field}`, `候选字段必须是字符串：${field}`,
      )))
    }
  }
  if (candidate.candidate_id && typeof candidate.candidate_id !== 'string') {
    issues.push(issueAsDict(issue(
      'INNOVATION_CANDIDATE_ID_INVALID', `${path}.candidate_id`, '候选 ID 必须是字符串',
    )))
  }
  return issues
}

/**
 * 校验一个批次的输出形状；批次 B 的输出必须是 1 至 3 个候选。
 * @param {string} batchId - 批次 ID。
 * @param {unknown} output - 批次输出。
 * @param {string} path - 诊断用的定位前缀。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function validateBatchOutput(batchId, output, path) {
  if (batchId === 'B') {
    if (!Array.isArray(output) || !(output.length >= 1 && output.length <= 3)) {
      return [issueAsDict(issue(
        'INNOVATION_BATCH_OUTPUT_INVALID', path, '批次 B 输出必须是 1 至 3 个候选的数组',
      ))]
    }
    /** @type {Array<Record<string, string>>} */
    const issues = []
    for (let index = 0; index < output.length; index += 1) {
      issues.push(...validateCandidate(output[index], `${path}[${index}]`))
    }
    return issues
  }
  if (!isMapping(output)) {
    return [issueAsDict(issue(
      'INNOVATION_BATCH_OUTPUT_INVALID', path, `批次 ${batchId} 输出必须是对象`,
    ))]
  }
  return []
}

/**
 * 校验一个拟创建对象：路径、ID、类型与摘要都必须齐备且合法。
 * @param {unknown} item - 拟创建对象。
 * @param {string} path - 诊断用的定位前缀。
 * @returns {Array<Record<string, string>>} 诊断列表。
 */
function validatePlannedObject(item, path) {
  if (!isMapping(item)) {
    return [issueAsDict(issue('INNOVATION_PLAN_OBJECT_INVALID', path, '拟创建对象必须是对象'))]
  }
  /** @type {Array<Record<string, string>>} */
  const issues = []
  for (const field of ['path', 'id', 'type', 'summary']) {
    const value = item[field]
    if (typeof value !== 'string' || value.trim() === '') {
      issues.push(issueAsDict(issue(
        'INNOVATION_PLAN_OBJECT_FIELD_MISSING', `${path}.${field}`, `拟创建对象缺少字段：${field}`,
      )))
    }
  }
  const objectPath = pyText(item.path === undefined ? '' : item.path).replace(/\\/g, '/').trim()
  if (objectPath && (
    !objectPath.startsWith('story-bible/')
    || FORBIDDEN_WRITE_PREFIXES.some((prefix) => objectPath.toLowerCase().startsWith(prefix))
  )) {
    issues.push(issueAsDict(issue(
      'INNOVATION_PLAN_WRITE_FORBIDDEN', `${path}.path`,
      `创新对象只能写入 story-bible/：${item.path}`,
    )))
  }
  if (item.id && !isValidId(item.id)) {
    issues.push(issueAsDict(issue(
      'INNOVATION_PLAN_OBJECT_ID_INVALID', `${path}.id`, `拟创建对象 ID 非法：${item.id}`,
    )))
  }
  if (item.type && !VALID_TYPES.has(item.type)) {
    issues.push(issueAsDict(issue(
      'INNOVATION_PLAN_OBJECT_TYPE_INVALID', `${path}.type`, `拟创建对象 type 未登记：${item.type}`,
    )))
  }
  return issues
}

/**
 * 结构门禁：校验创新会话的全部字段、批次顺序、反馈回链与摘要。
 *
 * 返回诊断数组而不是抛异常（PORTING §3.4）：调用方要能一次看完所有问题。
 * @param {unknown} session - 会话。
 * @returns {Array<{code: string, level: string, path: string, message: string}>} 诊断列表。
 */
export function validateSession(session) {
  if (!isMapping(session)) {
    return [issueAsDict(issue('INNOVATION_SESSION_INVALID', 'session', '创新会话必须是 JSON 对象'))]
  }
  const required = [
    'version',
    'session_id',
    'revision',
    'state',
    'target_scope',
    'constraints',
    'batches',
    'candidates',
    'author_feedback',
    'planned_objects',
    'approval',
    'validation',
    'session_digest',
  ]
  /** @type {Array<{code: string, level: string, path: string, message: string}>} */
  const issues = []
  for (const field of required) {
    if (!Object.hasOwn(session, field)) {
      issues.push(issueAsDict(issue(
        'INNOVATION_SESSION_FIELD_MISSING', field, `创新会话缺少字段：${field}`,
      )))
    }
  }
  if (!isInt(session.version) || session.version !== 1) {
    issues.push(issueAsDict(issue(
      'INNOVATION_SESSION_VERSION_INVALID', 'version', '创新会话 version 必须为 1',
    )))
  }
  const revision = session.revision
  if (typeof revision === 'boolean' || !isInt(revision) || revision < 0) {
    issues.push(issueAsDict(issue('INNOVATION_REVISION_INVALID', 'revision', 'revision 必须是非负整数')))
  }
  if (typeof session.session_id !== 'string' || !SESSION_ID_RE.test(session.session_id)) {
    issues.push(issueAsDict(issue(
      'INNOVATION_SESSION_ID_INVALID', 'session_id', 'session_id 必须匹配 INNOV-YYYYMMDD-NNN',
    )))
  }
  if (!oneOf(session.state, STATES)) {
    issues.push(issueAsDict(issue(
      'INNOVATION_STATE_INVALID', 'state', `不支持的会话状态：${pyRepr(session.state)}`,
    )))
  }
  for (const field of ['target_scope', 'constraints']) {
    if (!isMapping(session[field])) {
      issues.push(issueAsDict(issue(
        'INNOVATION_SESSION_FIELD_INVALID', field, `${field} 必须是对象`,
      )))
    }
  }
  for (const field of ['batches', 'candidates', 'author_feedback', 'planned_objects', 'validation']) {
    if (!Array.isArray(session[field])) {
      issues.push(issueAsDict(issue(
        'INNOVATION_SESSION_FIELD_INVALID', field, `${field} 必须是数组`,
      )))
    }
  }
  const approval = session.approval
  if (!isMapping(approval) || !oneOf(approval.status, ['pending', 'approved', 'rejected'])) {
    issues.push(issueAsDict(issue(
      'INNOVATION_APPROVAL_INVALID', 'approval',
      'approval.status 必须是 pending、approved 或 rejected',
    )))
  }
  /** @type {Set<string>} */
  const candidateIds = new Set()
  if (Array.isArray(session.candidates)) {
    if (session.candidates.length > 3) {
      issues.push(issueAsDict(issue('INNOVATION_CANDIDATES_LIMIT', 'candidates', '当前候选最多只能有 3 个')))
    }
    for (let index = 0; index < session.candidates.length; index += 1) {
      const candidate = session.candidates[index]
      issues.push(...validateCandidate(candidate, `candidates[${index}]`))
      if (isMapping(candidate) && typeof candidate.candidate_id === 'string') {
        if (candidateIds.has(candidate.candidate_id)) {
          issues.push(issueAsDict(issue(
            'INNOVATION_CANDIDATE_DUPLICATE', `candidates[${index}]`,
            `候选 ID 重复：${candidate.candidate_id}`,
          )))
        }
        candidateIds.add(candidate.candidate_id)
      }
    }
  }
  /** @type {Set<string>} */
  const historicalCandidateIds = new Set(candidateIds)
  /** @type {Set<string>} */
  const activeBatches = new Set()
  /** @type {string[]} */
  const completedBatchIds = []
  if (Array.isArray(session.batches)) {
    for (let index = 0; index < session.batches.length; index += 1) {
      const batch = session.batches[index]
      if (!isMapping(batch) || !oneOf(batch.batch_id, BATCH_IDS)) {
        issues.push(issueAsDict(issue(
          'INNOVATION_BATCH_INVALID', `batches[${index}]`, '批次必须使用 A、B、C、D、E 或 F',
        )))
        continue
      }
      issues.push(...validateBatchOutput(batch.batch_id, batch.output, `batches[${index}].output`))
      if (!oneOf(batch.status, ['completed', 'invalidated'])) {
        issues.push(issueAsDict(issue(
          'INNOVATION_BATCH_STATUS_INVALID', `batches[${index}]`,
          '批次状态必须是 completed 或 invalidated',
        )))
      }
      if (batch.status === 'completed') {
        const batchId = batch.batch_id
        if (activeBatches.has(batchId)) {
          issues.push(issueAsDict(issue(
            'INNOVATION_BATCH_DUPLICATE', `batches[${index}]`, `存在多个生效批次：${batchId}`,
          )))
        }
        activeBatches.add(batchId)
        completedBatchIds.push(batchId)
      }
      if (batch.batch_id === 'B' && Array.isArray(batch.output)) {
        for (const item of batch.output) {
          if (isMapping(item) && typeof item.candidate_id === 'string') {
            historicalCandidateIds.add(item.candidate_id)
          }
        }
      }
    }
  }
  const expectedCompletedBatchIds = BATCH_IDS.slice(0, completedBatchIds.length)
  const completedBatchesAreOrdered = completedBatchIds.length === expectedCompletedBatchIds.length
    && completedBatchIds.every((item, index) => item === expectedCompletedBatchIds[index])
  if (!completedBatchesAreOrdered) {
    issues.push(issueAsDict(issue(
      'INNOVATION_BATCH_ORDER_INVALID', 'batches',
      '生效批次必须按 A、B、C、D、E、F 连续且有序完成',
    )))
  }

  const currentState = session.state
  if (completedBatchesAreOrdered && currentState !== 'abandoned') {
    if (currentState === 'committed') {
      if (completedBatchIds.length !== BATCH_IDS.length) {
        issues.push(issueAsDict(issue(
          'INNOVATION_STATE_BATCH_MISMATCH', 'state', 'committed 状态必须已有完整的 A 至 F 批次',
        )))
      }
    } else if (currentState === 'ready-to-write') {
      if (completedBatchIds.length !== BATCH_IDS.length) {
        issues.push(issueAsDict(issue(
          'INNOVATION_STATE_BATCH_MISMATCH', 'state', 'ready-to-write 状态必须已有完整的 A 至 F 批次',
        )))
      }
    } else {
      let expectedStates
      if (completedBatchIds.length > 0) {
        const lastBatchId = completedBatchIds[completedBatchIds.length - 1]
        expectedStates = new Set([BATCH_STATES[lastBatchId], STATE_AFTER_BATCH[lastBatchId]])
      } else {
        expectedStates = new Set([BATCH_STATES.A])
      }
      if (!oneOf(currentState, expectedStates)) {
        issues.push(issueAsDict(issue(
          'INNOVATION_STATE_BATCH_MISMATCH', 'state',
          `当前 state 与已完成批次不一致，期望：${[...expectedStates].sort().join(', ')}`,
        )))
      }
    }
  } else if (oneOf(currentState, ['ready-to-write', 'committed'])) {
    issues.push(issueAsDict(issue(
      'INNOVATION_STATE_BATCH_MISMATCH', 'state', `${currentState} 状态的批次顺序不完整`,
    )))
  }

  /** @type {Set<string>} */
  const feedbackIds = new Set()
  if (Array.isArray(session.author_feedback)) {
    const existingBatchIds = new Set(
      (Array.isArray(session.batches) ? session.batches : [])
        .filter((item) => isMapping(item))
        .map((item) => item.batch_id),
    )
    for (let index = 0; index < session.author_feedback.length; index += 1) {
      const feedback = session.author_feedback[index]
      if (!isMapping(feedback)) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_INVALID', `author_feedback[${index}]`, '作者反馈必须是对象',
        )))
        continue
      }
      for (const field of [
        'feedback_id', 'batch_id', 'action', 'payload', 'candidate_ids', 'revision', 'created_at',
      ]) {
        if (!Object.hasOwn(feedback, field)) {
          issues.push(issueAsDict(issue(
            'INNOVATION_FEEDBACK_FIELD_MISSING', `author_feedback[${index}].${field}`,
            `作者反馈缺少字段：${field}`,
          )))
        }
      }
      const feedbackId = feedback.feedback_id
      if (Object.hasOwn(feedback, 'feedback_id')
        && (typeof feedbackId !== 'string' || feedbackId.trim() === '')) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_FIELD_INVALID', `author_feedback[${index}].feedback_id`,
          '反馈 feedback_id 必须是非空字符串',
        )))
      } else if (typeof feedbackId === 'string') {
        if (feedbackIds.has(feedbackId)) {
          issues.push(issueAsDict(issue(
            'INNOVATION_FEEDBACK_DUPLICATE', `author_feedback[${index}]`, `反馈 ID 重复：${feedbackId}`,
          )))
        }
        feedbackIds.add(feedbackId)
      }
      const feedbackBatchId = feedback.batch_id
      if (Object.hasOwn(feedback, 'batch_id')
        && (typeof feedbackBatchId !== 'string' || !oneOf(feedbackBatchId, BATCH_IDS))) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_BATCH_INVALID', `author_feedback[${index}].batch_id`,
          '反馈 batch_id 必须是 A、B、C、D、E 或 F',
        )))
      } else if (!existingBatchIds.has(feedbackBatchId)) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_BATCH_MISSING', `author_feedback[${index}]`,
          '作者反馈引用了不存在的批次',
        )))
      }
      const action = feedback.action
      if (Object.hasOwn(feedback, 'action')
        && (typeof action !== 'string' || action.trim() === '')) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_FIELD_INVALID', `author_feedback[${index}].action`,
          '反馈 action 必须是非空字符串',
        )))
      }
      if (!Array.isArray(feedback.candidate_ids)) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_CANDIDATE_INVALID', `author_feedback[${index}]`,
          'candidate_ids 必须是数组',
        )))
      } else {
        for (let candidateIndex = 0; candidateIndex < feedback.candidate_ids.length; candidateIndex += 1) {
          const candidateId = feedback.candidate_ids[candidateIndex]
          if (typeof candidateId !== 'string' || candidateId.trim() === '') {
            issues.push(issueAsDict(issue(
              'INNOVATION_FEEDBACK_FIELD_INVALID',
              `author_feedback[${index}].candidate_ids[${candidateIndex}]`,
              '反馈 candidate_ids 元素必须是非空字符串',
            )))
          } else if (!historicalCandidateIds.has(candidateId)) {
            issues.push(issueAsDict(issue(
              'INNOVATION_FEEDBACK_CANDIDATE_MISSING', `author_feedback[${index}]`,
              `作者反馈引用了不存在的候选：${candidateId}`,
            )))
          }
        }
      }
      if (!isMapping(feedback.payload)) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_PAYLOAD_INVALID', `author_feedback[${index}]`,
          '作者反馈 payload 必须是对象',
        )))
      }
      const feedbackRevision = feedback.revision
      if (typeof feedbackRevision === 'boolean' || !isInt(feedbackRevision) || feedbackRevision < 0) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_REVISION_INVALID', `author_feedback[${index}]`,
          '作者反馈 revision 必须是非负整数',
        )))
      }
      const createdAt = feedback.created_at
      if (Object.hasOwn(feedback, 'created_at')
        && (typeof createdAt !== 'string' || createdAt.trim() === '')) {
        issues.push(issueAsDict(issue(
          'INNOVATION_FEEDBACK_FIELD_INVALID', `author_feedback[${index}].created_at`,
          '反馈 created_at 必须是非空字符串',
        )))
      }
    }
  }
  if (Array.isArray(session.planned_objects)) {
    for (let index = 0; index < session.planned_objects.length; index += 1) {
      issues.push(...validatePlannedObject(session.planned_objects[index], `planned_objects[${index}]`))
    }
  }
  const suppliedDigest = session.session_digest
  if (typeof suppliedDigest !== 'string' || !/^[0-9a-f]{64}$/.test(suppliedDigest)) {
    issues.push(issueAsDict(issue(
      'INNOVATION_SESSION_DIGEST_INVALID', 'session_digest',
      'session_digest 必须是 64 位小写十六进制摘要',
    )))
  } else if (suppliedDigest !== sessionDigest(session)) {
    issues.push(issueAsDict(issue(
      'INNOVATION_SESSION_DIGEST_MISMATCH', 'session_digest', '会话内容已变化，必须重新生成摘要',
    )))
  }
  if (isMapping(approval) && approval.status === 'approved') {
    if (approval.approved_digest !== suppliedDigest
      || approval.approved_revision !== session.revision) {
      issues.push(issueAsDict(issue(
        'INNOVATION_APPROVAL_DIGEST_MISMATCH', 'approval', '批准摘要与会话摘要不一致',
      )))
    }
  }
  if (session.state === 'committed' && (!isMapping(approval) || approval.status !== 'approved')) {
    issues.push(issueAsDict(issue(
      'INNOVATION_COMMITTED_APPROVAL_REQUIRED', 'approval', 'committed 会话必须保留批准记录',
    )))
  }
  return issues
}

/**
 * 结构门禁：不合法即抛 {@link SessionError}。
 * @param {Record<string, unknown>} session - 会话。
 * @returns {void}
 * @throws {SessionError} 会话不合法时。
 */
function requireValid(session) {
  const issues = validateSession(session)
  if (issues.length > 0) {
    throw new SessionError(issues.map((item) => item.message).join('; '))
  }
}

/**
 * 该批次是否已有生效（completed）记录。
 * @param {Record<string, unknown>} session - 会话。
 * @param {string} batchId - 批次 ID。
 * @returns {boolean} 是否存在。
 */
function hasCompletedBatch(session, batchId) {
  return (session.batches ?? []).some((item) => item.batch_id === batchId && item.status === 'completed')
}

/**
 * 重算并写回 `session_digest`（就地改写传入的会话）。
 * @param {Record<string, unknown>} session - 会话。
 * @returns {Record<string, unknown>} 同一个会话对象。
 */
function refreshDigest(session) {
  session.session_digest = sessionDigest(session)
  return session
}

/**
 * 会话里出现过的全部候选 ID（含被回退作废的批次 B 输出）。
 * @param {Record<string, unknown>} session - 会话。
 * @returns {Set<string>} 候选 ID 集合。
 */
function allCandidateIds(session) {
  /** @type {Set<string>} */
  const candidateIds = new Set()
  for (const item of (Array.isArray(session.candidates) ? session.candidates : [])) {
    if (isMapping(item) && typeof item.candidate_id === 'string') candidateIds.add(item.candidate_id)
  }
  for (const batch of (Array.isArray(session.batches) ? session.batches : [])) {
    if (!isMapping(batch) || batch.batch_id !== 'B' || !Array.isArray(batch.output)) continue
    for (const item of batch.output) {
      if (isMapping(item) && typeof item.candidate_id === 'string') candidateIds.add(item.candidate_id)
    }
  }
  return candidateIds
}

/**
 * 构造一条作者反馈记录（含全部回链校验）。
 * @param {Record<string, unknown>} session - 会话。
 * @param {string} feedbackId - 反馈 ID。
 * @param {string} batchId - 批次 ID。
 * @param {string[]} candidateIds - 引用的候选 ID。
 * @param {string} action - 动作。
 * @param {Record<string, unknown>} payload - 载荷。
 * @param {string} createdAt - 创建时间（空串时用当前 UTC 时间）。
 * @param {unknown} [legacyFeedback] - 旧版 `feedback` 字段。
 * @returns {Record<string, unknown>} 反馈记录。
 * @throws {SessionError} 任一字段不合法时。
 */
function feedbackEntry(
  session, feedbackId, batchId, candidateIds, action, payload, createdAt, legacyFeedback = null,
) {
  if (typeof feedbackId !== 'string' || feedbackId.trim() === '') {
    throw new SessionError('feedback_id 必须是非空字符串')
  }
  if (typeof batchId !== 'string' || !oneOf(batchId, BATCH_IDS)) {
    throw new SessionError('反馈 batch_id 必须是 A、B、C、D、E 或 F')
  }
  if (!hasCompletedBatch(session, batchId)) {
    throw new SessionError(`反馈引用的生效批次不存在：${batchId}`)
  }
  const known = allCandidateIds(session)
  if (!Array.isArray(candidateIds) || candidateIds.some((item) => (
    typeof item !== 'string' || item.trim() === '' || !known.has(item)
  ))) {
    throw new SessionError('反馈引用了不存在的候选')
  }
  if (typeof action !== 'string' || action.trim() === '') {
    throw new SessionError('反馈 action 必须是非空字符串')
  }
  if (!isMapping(payload)) {
    throw new SessionError('反馈 payload 必须是对象')
  }
  if (typeof createdAt !== 'string') {
    throw new SessionError('反馈 created_at 必须是字符串')
  }
  const normalizedCreatedAt = createdAt.trim() || utcNow()
  if ((session.author_feedback ?? []).some(
    (item) => isMapping(item) && item.feedback_id === feedbackId,
  )) {
    throw new SessionError(`反馈 ID 重复：${feedbackId}`)
  }
  return {
    feedback_id: feedbackId,
    batch_id: batchId,
    candidate_ids: [...candidateIds],
    action,
    payload: structuredClone(payload),
    revision: session.revision,
    created_at: normalizedCreatedAt,
    feedback: legacyFeedback !== null ? legacyFeedback : payload,
  }
}

/**
 * 追加一条反馈：字符串按 `note` 记，对象按显式字段记。
 * @param {Record<string, unknown>} session - 会话（就地改写）。
 * @param {string} batchId - 批次 ID。
 * @param {string|Record<string, unknown>} feedback - 反馈。
 * @returns {void}
 * @throws {SessionError} 反馈不合法时。
 */
function appendFeedback(session, batchId, feedback) {
  let entry
  if (typeof feedback === 'string') {
    if (feedback.trim() === '') throw new SessionError('feedback 必须是非空字符串')
    const serial = String(session.author_feedback.length + 1).padStart(3, '0')
    entry = feedbackEntry(
      session,
      `FB-${session.session_id}-${serial}`,
      batchId,
      [],
      'note',
      { text: feedback },
      '',
      feedback,
    )
  } else if (isMapping(feedback)) {
    entry = feedbackEntry(
      session,
      feedback.feedback_id === undefined ? '' : feedback.feedback_id,
      batchId,
      feedback.candidate_ids === undefined ? [] : feedback.candidate_ids,
      feedback.action === undefined ? 'note' : feedback.action,
      feedback.payload === undefined ? {} : feedback.payload,
      feedback.created_at === undefined ? '' : feedback.created_at,
      feedback.feedback === undefined ? null : feedback.feedback,
    )
  } else {
    throw new SessionError('feedback 必须是字符串或对象')
  }
  session.author_feedback.push(entry)
}

/**
 * 记录一条作者反馈（不改写传入的会话）。
 *
 * @param {Record<string, unknown>} session - 会话。
 * @param {{feedback_id: string, batch_id: string, candidate_ids?: string[]|null,
 *   action?: string, payload?: Record<string, unknown>|null, created_at?: string}} options -
 *   反馈字段（键名照抄源实现的关键字参数）。
 * @returns {Record<string, unknown>} 更新后的会话副本。
 * @throws {SessionError} 会话不合法、已关闭或反馈不合法时。
 */
export function recordFeedback(session, options = {}) {
  requireValid(session)
  if (session.state === 'committed' || session.state === 'abandoned') {
    throw new SessionError('committed 或 abandoned 会话不可追加反馈')
  }
  const updated = structuredClone(session)
  const entry = feedbackEntry(
    updated,
    options.feedback_id === undefined ? '' : options.feedback_id,
    options.batch_id === undefined ? '' : options.batch_id,
    options.candidate_ids === undefined || options.candidate_ids === null ? [] : options.candidate_ids,
    options.action === undefined ? 'note' : options.action,
    options.payload === undefined || options.payload === null ? {} : options.payload,
    options.created_at === undefined ? '' : options.created_at,
  )
  updated.author_feedback.push(entry)
  updated.revision += 1
  const refreshed = refreshDigest(updated)
  requireValid(refreshed)
  return refreshed
}

/**
 * 记录一个批次；批次 B 的输出同时成为当前候选，批次 F 的输出成为拟创建对象。
 *
 * @param {Record<string, unknown>} session - 会话。
 * @param {string} batchId - 批次 ID（A–F）。
 * @param {unknown} output - 批次输出。
 * @param {string|Record<string, unknown>|null} [feedback] - 可选的同批反馈。
 * @returns {Record<string, unknown>} 更新后的会话副本。
 * @throws {SessionError} 批次未知、状态不符或输出不合法时。
 */
export function recordBatch(session, batchId, output, feedback = null) {
  requireValid(session)
  if (!oneOf(batchId, BATCH_IDS)) {
    throw new SessionError(`未知创新批次：${batchId}`)
  }
  if (session.state !== BATCH_STATES[batchId]) {
    throw new SessionError(`批次 ${batchId} 不能在状态 ${session.state} 记录`)
  }
  if (batchId === 'B') {
    if (!Array.isArray(output) || output.length === 0 || output.length > 3) {
      throw new SessionError('候选批次必须提供 1 至 3 个候选')
    }
    /** @type {Array<Record<string, string>>} */
    const candidateIssues = []
    for (let index = 0; index < output.length; index += 1) {
      candidateIssues.push(...validateCandidate(output[index], `candidates[${index}]`))
    }
    if (candidateIssues.length > 0) {
      throw new SessionError(candidateIssues.map((item) => item.message).join('; '))
    }
  } else if (!isMapping(output)) {
    throw new SessionError(`批次 ${batchId} 输出必须是对象`)
  }
  const updated = structuredClone(session)
  updated.batches.push({ batch_id: batchId, output: structuredClone(output), status: 'completed' })
  if (batchId === 'B') updated.candidates = structuredClone(output)
  if (batchId === 'F' && Array.isArray(output.planned_objects)) {
    updated.planned_objects = structuredClone(output.planned_objects)
  }
  updated.revision += 1
  if (feedback !== null) appendFeedback(updated, batchId, feedback)
  const refreshed = refreshDigest(updated)
  requireValid(refreshed)
  return refreshed
}

/**
 * 状态迁移；`ready-to-write` 之前必须已完成对应批次。
 *
 * @param {Record<string, unknown>} session - 会话。
 * @param {string} targetState - 目标状态。
 * @returns {Record<string, unknown>} 更新后的会话副本。
 * @throws {SessionError} 迁移不被允许、批次未完成或缺少拟创建对象时。
 */
export function transition(session, targetState) {
  requireValid(session)
  const currentState = session.state
  const allowed = ALLOWED_TRANSITIONS[currentState] ?? new Set()
  if (!allowed.has(targetState)) {
    throw new SessionError(`不允许从 ${currentState} 转移到 ${targetState}`)
  }
  const afterBatchStates = Object.values(STATE_AFTER_BATCH)
  if (afterBatchStates.includes(targetState)) {
    const requiredBatch = Object.keys(STATE_AFTER_BATCH)
      .find((batchId) => STATE_AFTER_BATCH[batchId] === targetState)
    if (!hasCompletedBatch(session, requiredBatch)) {
      throw new SessionError(`进入 ${targetState} 前必须完成批次 ${requiredBatch}`)
    }
  }
  if (targetState === 'ready-to-write' && !(session.planned_objects ?? []).length) {
    throw new SessionError('进入 ready-to-write 前必须形成至少一个拟创建对象')
  }
  const updated = structuredClone(session)
  updated.state = targetState
  updated.revision += 1
  if (targetState !== 'committed') updated.approval = { status: 'pending' }
  return refreshDigest(updated)
}

/**
 * 回退到某个**已完成**批次之后的状态：更晚的生效批次被标记为 `invalidated`。
 *
 * 回退会清空受影响的下游产物（候选 / 拟创建对象），避免"状态退回去了、
 * 候选还留着"这种自相矛盾的会话。
 *
 * @param {Record<string, unknown>} session - 会话。
 * @param {string} batchId - 目标批次 ID。
 * @returns {Record<string, unknown>} 更新后的会话副本。
 * @throws {SessionError} 会话已关闭或批次未完成时。
 */
export function rollbackToBatch(session, batchId) {
  requireValid(session)
  if (session.state === 'committed' || session.state === 'abandoned') {
    throw new SessionError('committed 或 abandoned 会话不可回退')
  }
  if (!Object.hasOwn(STATE_AFTER_BATCH, batchId) || !hasCompletedBatch(session, batchId)) {
    throw new SessionError(`只能回退到已完成的批次：${batchId}`)
  }
  const targetOrder = BATCH_IDS.indexOf(batchId)
  const updated = structuredClone(session)
  for (const batch of updated.batches) {
    if (batch.status === 'completed' && BATCH_IDS.indexOf(batch.batch_id) > targetOrder) {
      batch.status = 'invalidated'
    }
  }
  if (targetOrder < BATCH_IDS.indexOf('B')) updated.candidates = []
  if (targetOrder < BATCH_IDS.indexOf('F')) updated.planned_objects = []
  updated.state = STATE_AFTER_BATCH[batchId]
  updated.approval = { status: 'pending' }
  updated.revision += 1
  return refreshDigest(updated)
}

/**
 * 批准一个 `ready-to-write` 会话：确认摘要必须与当前 `session_digest` 一致。
 *
 * @param {Record<string, unknown>} session - 会话。
 * @param {string} confirmation - 作者确认的摘要。
 * @returns {Record<string, unknown>} 更新后的会话副本。
 * @throws {SessionError} 状态不是 `ready-to-write` 或确认摘要不匹配时。
 */
export function approveSession(session, confirmation) {
  requireValid(session)
  if (session.state !== 'ready-to-write') {
    throw new SessionError('只有 ready-to-write 会话可以批准')
  }
  if (confirmation !== session.session_digest) {
    throw new SessionError('确认摘要与当前创新会话不匹配')
  }
  const approved = structuredClone(session)
  approved.approval = {
    status: 'approved',
    approved_digest: session.session_digest,
    approved_revision: session.revision,
  }
  return refreshDigest(approved)
}

/**
 * 把 ready-to-write 会话转成落盘计划。
 *
 * `project_root` 可选：给了就会记录写集前置条件，并做符号链接/Junction 越界检查
 * （见 `change-plans.js` 的 `validatePlan`）。不给则行为与旧版一致。
 * @param {Record<string, unknown>} session - 会话。
 * @param {{project_root?: string|null}} [options] - 项目根。
 * @returns {Record<string, unknown>} 变更计划。
 * @throws {SessionError} 会话不是 `ready-to-write` 或没有拟创建对象时。
 */
export function buildWritePlan(session, options = {}) {
  requireValid(session)
  if (session.state !== 'ready-to-write') {
    throw new SessionError('只有 ready-to-write 会话可以生成落盘计划')
  }
  if (!(session.planned_objects ?? []).length) {
    throw new SessionError('没有拟创建对象，不能生成落盘计划')
  }
  return createPlan({
    mode: 'innovation',
    scope: { ...session.target_scope, session_id: session.session_id },
    readSet: ['story-bible/索引.md', 'story-bible/_meta/契约.md'],
    writeSet: session.planned_objects.map((item) => item.path),
    changeSet: structuredClone(session.planned_objects),
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
    projectRoot: options.project_root === undefined ? null : options.project_root,
  })
}

/**
 * 提交会话：必须已在 `ready-to-write` 状态获得显式批准。
 *
 * @param {Record<string, unknown>} session - 会话。
 * @returns {Record<string, unknown>} 更新后的会话副本。
 * @throws {SessionError} 未获批准时。
 */
export function commitSession(session) {
  requireValid(session)
  if (session.state !== 'ready-to-write' || session.approval?.status !== 'approved') {
    throw new SessionError('创新会话必须先在 ready-to-write 状态获得显式批准')
  }
  const committed = structuredClone(session)
  committed.state = 'committed'
  return refreshDigest(committed)
}

/**
 * 原子保存会话到 `<story-bible>/_meta/innovation/<session_id>.json`。
 *
 * 先写**同目录**临时文件再替换（`io.js` 的 `atomicWriteText`），失败时抛
 * {@link SessionError}，目标文件保持原状。
 * @param {string} storyBible - story-bible 根目录。
 * @param {Record<string, unknown>} session - 会话。
 * @returns {string} 写出的文件路径。
 * @throws {SessionError} 路径不是目录或写入失败时。
 */
export function saveSession(storyBible, session) {
  requireValid(session)
  const root = resolvePath(String(storyBible))
  let isDirectory = false
  try {
    isDirectory = statIsDirectory(root)
  } catch {
    isDirectory = false
  }
  if (!isDirectory && existsSync(root)) {
    throw new SessionError(`Story Bible 路径不是目录：${root}`)
  }
  const targetDirectory = join(root, '_meta', 'innovation')
  const target = join(targetDirectory, `${session.session_id}.json`)
  try {
    atomicWriteText(target, jsonText(session))
  } catch {
    throw new SessionError(`无法原子保存创新会话：${target}`)
  }
  return target
}

/**
 * 读取并校验创新会话文件（`utf-8-sig`，剥 BOM）。
 * @param {string} path - 会话文件路径。
 * @returns {Record<string, unknown>} 会话。
 * @throws {SessionError} 读不到、解析失败或结构不合法时。
 */
export function loadSession(path) {
  const target = String(path)
  let session
  try {
    session = parseJson(readFileSync(target, 'utf8')).value
  } catch {
    throw new SessionError(`无法读取创新会话：${target}`)
  }
  requireValid(session)
  return session
}

/**
 * `Path.is_dir()`。
 * @param {string} path - 路径。
 * @returns {boolean} 是否目录。
 */
function statIsDirectory(path) {
  return statSync(path).isDirectory()
}

// 源实现函数名的 snake_case 别名（跨分区调用方按源拼写 import 时不落空）。
export {
  approveSession as approve_session,
  buildWritePlan as build_write_plan,
  commitSession as commit_session,
  createSession as create_session,
  loadSession as load_session,
  recordBatch as record_batch,
  recordFeedback as record_feedback,
  rollbackToBatch as rollback_to_batch,
  saveSession as save_session,
  sessionDigest as session_digest,
  validateSession as validate_session,
}

/** 本模块的公开名字（camelCase 为主，snake_case 为源拼写别名）。 */
export const __ALL__ = Object.freeze([
  'ALLOWED_TRANSITIONS', 'BATCH_IDS', 'BATCH_STATES', 'CANDIDATE_FIELDS',
  'FORBIDDEN_WRITE_PREFIXES', 'SESSION_ID_RE', 'STATES', 'STATE_AFTER_BATCH', 'SessionError',
  'dependencies', 'approveSession', 'buildWritePlan', 'commitSession', 'createSession',
  'loadSession', 'recordBatch', 'recordFeedback', 'rollbackToBatch', 'saveSession',
  'sessionDigest', 'transition', 'validateSession',
  'approve_session', 'build_write_plan', 'commit_session', 'create_session', 'load_session',
  'record_batch', 'record_feedback', 'rollback_to_batch', 'save_session', 'session_digest',
  'transition', 'validate_session',
])