/**
 * 读取 novel-maker runtime schema 并做结构化校验（无第三方依赖）。
 *
 * 与 `runtime/contracts.py` 一一对应：这里**不读进程参数**，只导出校验函数；
 * 诊断文案与 schema 文件名逐字符照抄源实现。
 *
 * @module runtime/contracts
 */

import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { readJsonFile } from '../lib/dsh.js'
import { normalizeVolumeToken } from './story-bible-contract.js'

/**
 * 契约加载或校验失败。
 *
 * 源实现是 `class ContextContractError(ValueError)`，`message` 就是中文原因本身
 * （不像 `NovelError` 那样带 `"<CODE>: "` 前缀），因此 `message` 保持原样。
 * `code` 字段是 JS 侧为分支判断补的可寻址标识，不影响文案。
 */
export class ContextContractError extends Error {
  /**
   * @param {string} message - 中文原因，逐字照抄源实现。
   */
  constructor(message) {
    super(message)
    this.name = 'ContextContractError'
    this.code = 'CONTRACT_INVALID'
  }
}

/**
 * schema 目录候选位置，按“最靠近运行布局”排序。
 *
 * 源实现写的是 `Path(__file__).resolve().parents[1] / "schemas"`，即 `<skill-root>/schemas/`
 * （与 `runtime/` 同级的上一层的 `schemas`，也就是 `skills/novel-maker/schemas/`）。
 * 移植后模块位于 `<package>/src/runtime/`，同一相对位置是 `<package>/src/schemas/`；
 * `install.ps1` 又会把技能根的 `schemas/` 复制到 `<package>/schemas/`。
 * 三处任一存在即可工作，取第一个存在的目录。
 *
 * @type {string[]}
 */
export const SCHEMA_DIR_CANDIDATES = [
  join(dirname(fileURLToPath(import.meta.url)), '..', 'schemas'),
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas'),
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'skills', 'novel-maker', 'schemas'),
]

/**
 * 实际存在的 schema 目录；都不存在时回退到第一个候选，
 * 以便报出与 Python 同形的“读不到文件”错误而不是静默替换。
 */
export const SCHEMA_DIR = SCHEMA_DIR_CANDIDATES.find((candidate) => existsSync(candidate))
  ?? SCHEMA_DIR_CANDIDATES[0]

/** schema 名称 → 文件名。 */
export const SCHEMA_FILES = {
  context_request: 'context-request.schema.json',
  context_packet: 'context-packet.schema.json',
  chapter_delta: 'chapter-delta.schema.json',
}

/**
 * 判断值是否为 JSON 对象（源实现里的 `isinstance(x, dict)`）。
 * 数组与 `null` 都不算对象。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是对象时为 true。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 判断值是否为整数（源实现里的 `isinstance(x, int)`，且 Python 的 `bool` 也是 `int`）。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是整数（含布尔）时为 true。
 */
function isIntLike(value) {
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isInteger(value))
}

/**
 * 判断值是否为非空字符串（`str.strip()` 后非空）。
 * @param {unknown} value - 待判断的值。
 * @returns {boolean} 是**非空**字符串时为 true。
 */
function isNonBlankString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 读取并解析一个 runtime schema。
 * @param {string} name - schema 名称，必须是 {@link SCHEMA_FILES} 的键。
 * @returns {{[key: string]: unknown}} 解析后的 schema 对象。
 * @throws {ContextContractError} 名称未知、文件读不到、JSON 无法解析，或顶层不是对象。
 *   读/解析失败时文案沿用冻结基础层的 `JSON_READ_FAILED: 无法读取 JSON 文件：<path>`
 *   / `JSON_PARSE_FAILED: JSON 无法解析：<path>`（Python 同处置的原生 OSError/JSONDecodeError
 *   文本不同，此处以 JS 基础层为准）。
 */
export function loadSchema(name) {
  if (!Object.prototype.hasOwnProperty.call(SCHEMA_FILES, name)) {
    throw new ContextContractError(`未知 schema：${name}`)
  }
  const path = join(SCHEMA_DIR, SCHEMA_FILES[name])
  let schema
  try {
    schema = readJsonFile(path).value
  } catch (error) {
    throw new ContextContractError(`无法读取 schema ${name}：${error?.message ?? String(error)}`)
  }
  if (!isPlainObject(schema)) {
    throw new ContextContractError(`schema ${name} 顶层必须是对象`)
  }
  return schema
}

/**
 * 汇总一批错误消息，非空时抛错（源实现 `_fail`）。
 * @param {string[]} messages - 错误消息列表。
 * @param {string} context - 上下文前缀。
 * @returns {void}
 * @throws {ContextContractError} `messages` 非空时，文案为 `"<context>：<消息用 ; 连接>"`。
 */
function fail(messages, context) {
  if (messages.length > 0) {
    throw new ContextContractError(`${context}：${messages.join('; ')}`)
  }
}

/**
 * 要求一组字段都是非空字符串（源实现 `_require_string_fields`）。
 * @param {{[key: string]: unknown}} payload - 待校验对象。
 * @param {string[]} fields - 必须为非空字符串的字段名。
 * @param {string} context - 错误消息前缀。
 * @returns {void}
 * @throws {ContextContractError} 任一字段不是字符串或空白字符串。
 */
function requireStringFields(payload, fields, context) {
  const errors = fields.filter((field) => !isNonBlankString(payload[field]))
  fail(errors.map((field) => `${field} 必须是非空字符串`), context)
}

/**
 * 要求值是实体引用列表，且每一项都有非空 `id`（源实现 `_require_entity_list`）。
 * @param {unknown} value - 待校验的值。
 * @param {string} context - 错误消息前缀。
 * @param {boolean} [allowEmpty] - 允许空列表（源实现 `allow_empty`，默认 false）。
 * @returns {void}
 * @throws {ContextContractError} 不是列表、为空（未允许时），或存在缺少非空 `id` 的项。
 */
function requireEntityList(value, context, allowEmpty = false) {
  if (!Array.isArray(value)) {
    throw new ContextContractError(`${context} 必须是列表`)
  }
  if (!allowEmpty && value.length === 0) {
    throw new ContextContractError(`${context} 不能为空`)
  }
  for (const item of value) {
    if (!isPlainObject(item) || !isNonBlankString(item.id)) {
      throw new ContextContractError(`${context} 中的每一项都必须有非空 id`)
    }
  }
}

/**
 * 校验 ContextRequest 契约。
 * @param {{[key: string]: unknown}} payload - 请求对象。
 * @returns {void} 校验通过时无返回。
 * @throws {ContextContractError} 缺失必填字段、version 不为 1、chapter 非正整数等。
 * @remarks
 * `volume_id` 的规范化统一走 `./story-bible-contract.js` 的 `normalizeVolumeToken`
 * （与源实现一致，`contracts.py` 只是从同目录借用了这个函数）。
 */
export function validateContextRequest(payload) {
  if (!isPlainObject(payload)) {
    throw new ContextContractError('ContextRequest 必须是对象')
  }
  fail(
    ['version', 'chapter', 'pov', 'objective']
      .filter((key) => !Object.prototype.hasOwnProperty.call(payload, key))
      .map((key) => `${key} 缺失`),
    'ContextRequest',
  )
  if (payload.version !== 1) {
    throw new ContextContractError('ContextRequest version 必须为 1')
  }
  const chapter = payload.chapter
  if (!isIntLike(chapter) || chapter < 1) {
    throw new ContextContractError('ContextRequest chapter 必须是正整数')
  }
  requireStringFields(payload, ['objective'], 'ContextRequest')
  requireEntityList(payload.pov, 'ContextRequest.pov')
  const cast = Object.prototype.hasOwnProperty.call(payload, 'cast') ? payload.cast : []
  if (cast !== null && cast !== undefined) {
    requireEntityList(cast, 'ContextRequest.cast', true)
  }
  const threads = Object.prototype.hasOwnProperty.call(payload, 'active_threads')
    ? payload.active_threads
    : []
  if (threads !== null && threads !== undefined) {
    requireEntityList(threads, 'ContextRequest.active_threads', true)
  }
  const history = payload.history
  if (history !== null && history !== undefined && (!isIntLike(history) || history < 0)) {
    throw new ContextContractError('ContextRequest.history 必须是非负整数')
  }
  const budget = payload.budget_tokens
  if (budget !== null && budget !== undefined && (!isIntLike(budget) || budget < 0)) {
    throw new ContextContractError('ContextRequest.budget_tokens 必须是非负整数')
  }
  const topK = payload.semantic_top_k
  if (topK !== null && topK !== undefined && (!isIntLike(topK) || topK < 0)) {
    throw new ContextContractError('ContextRequest.semantic_top_k 必须是非负整数')
  }
  const excluded = payload.semantic_exclude_ids
  if (excluded !== null && excluded !== undefined) {
    if (!Array.isArray(excluded) || !excluded.every((item) => typeof item === 'string' && item)) {
      throw new ContextContractError('ContextRequest.semantic_exclude_ids 必须是非空字符串列表')
    }
  }
  const perspective = payload.perspective
  if (
    perspective !== null
    && perspective !== undefined
    && !['pov', 'writer', 'author'].includes(perspective)
  ) {
    throw new ContextContractError('ContextRequest.perspective 必须是 pov/writer/author 之一')
  }
  const truthIds = payload.truth_ids
  if (truthIds !== null && truthIds !== undefined) {
    if (!Array.isArray(truthIds) || !truthIds.every((item) => typeof item === 'string' && item)) {
      throw new ContextContractError('ContextRequest.truth_ids 必须是非空字符串列表')
    }
  }
  // 目标卷与配置期望摘要：**期望值**，不是权威内容。编译器必须重新读真实配置再比较，
  // 不能接受调用方传来的配置覆盖作品设置（方案 9.2）。
  const volumeId = payload.volume_id
  if (volumeId !== null && volumeId !== undefined) {
    if (!isNonBlankString(volumeId)) {
      throw new ContextContractError('ContextRequest.volume_id 必须是非空字符串（如 volume-01）')
    }
    if (normalizeVolumeToken(volumeId) === null) {
      throw new ContextContractError(
        `ContextRequest.volume_id 无法规范化：${pyRepr(volumeId)}（应形如 volume-01）`,
      )
    }
  }
  const policyDigest = payload.policy_digest
  if (policyDigest !== null && policyDigest !== undefined) {
    if (typeof policyDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(policyDigest)) {
      throw new ContextContractError('ContextRequest.policy_digest 必须是 64 位小写十六进制摘要')
    }
  }
  const chapterId = payload.chapter_id
  if (chapterId !== null && chapterId !== undefined && !isNonBlankString(chapterId)) {
    throw new ContextContractError('ContextRequest.chapter_id 必须是非空字符串（如 01-03）')
  }
}

/**
 * 校验 ChapterContextPacket 契约。
 * @param {{[key: string]: unknown}} payload - 上下文包对象。
 * @returns {void} 校验通过时无返回。
 * @throws {ContextContractError} 缺失必填字段、knowledge 缺 knows/does_not_know、truth 条目非法等。
 */
export function validateContextPacket(payload) {
  if (!isPlainObject(payload)) {
    throw new ContextContractError('ChapterContextPacket 必须是对象')
  }
  fail(
    ['version', 'chapter', 'contract', 'current_state', 'knowledge', 'constraints']
      .filter((key) => !Object.prototype.hasOwnProperty.call(payload, key))
      .map((key) => `${key} 缺失`),
    'ChapterContextPacket',
  )
  if (payload.version !== 1) {
    throw new ContextContractError('ChapterContextPacket version 必须为 1')
  }
  const chapter = payload.chapter
  if (!isIntLike(chapter) || chapter < 1) {
    throw new ContextContractError('ChapterContextPacket chapter 必须是正整数')
  }
  const contract = payload.contract
  if (!isPlainObject(contract)) {
    throw new ContextContractError('ChapterContextPacket.contract 必须是对象')
  }
  requireEntityList(contract.pov, 'ChapterContextPacket.contract.pov')
  requireStringFields(contract, ['objective'], 'ChapterContextPacket.contract')
  const knowledge = payload.knowledge
  if (!isPlainObject(knowledge)) {
    throw new ContextContractError('ChapterContextPacket.knowledge 必须是对象')
  }
  if (
    !Object.prototype.hasOwnProperty.call(knowledge, 'knows')
    || !Object.prototype.hasOwnProperty.call(knowledge, 'does_not_know')
  ) {
    throw new ContextContractError('ChapterContextPacket.knowledge 必须包含 knows 与 does_not_know')
  }
  for (const bucket of ['knows', 'does_not_know']) {
    const entries = Array.isArray(knowledge[bucket]) ? knowledge[bucket] : []
    for (const entry of entries) {
      if (!isPlainObject(entry) || typeof entry.text !== 'string') {
        throw new ContextContractError(`ChapterContextPacket.knowledge.${bucket} 条目必须有 text`)
      }
    }
  }
  if (!Array.isArray(payload.constraints)) {
    throw new ContextContractError('ChapterContextPacket.constraints 必须是列表')
  }
  const truth = payload.truth
  if (truth !== null && truth !== undefined) {
    if (!Array.isArray(truth)) {
      throw new ContextContractError('ChapterContextPacket.truth 必须是列表')
    }
    for (const entry of truth) {
      if (!isPlainObject(entry)) {
        throw new ContextContractError('ChapterContextPacket.truth 条目必须是对象')
      }
      requireStringFields(entry, ['id', 'text'], 'ChapterContextPacket.truth 条目')
      if (!['author', 'writer', 'pov'].includes(entry.visibility)) {
        throw new ContextContractError('ChapterContextPacket.truth 条目 visibility 必须是 author/writer/pov')
      }
    }
  }
}

/**
 * 校验 ChapterDelta 契约。
 * @param {{[key: string]: unknown}} payload - 章节增量对象。
 * @returns {void} 校验通过时无返回。
 * @throws {ContextContractError} 缺失必填字段、proposed_changes 为空或条目缺证据字段等。
 */
export function validateChapterDelta(payload) {
  if (!isPlainObject(payload)) {
    throw new ContextContractError('ChapterDelta 必须是对象')
  }
  fail(
    ['version', 'chapter', 'source', 'proposed_changes']
      .filter((key) => !Object.prototype.hasOwnProperty.call(payload, key))
      .map((key) => `${key} 缺失`),
    'ChapterDelta',
  )
  if (payload.version !== 1) {
    throw new ContextContractError('ChapterDelta version 必须为 1')
  }
  const chapter = payload.chapter
  if (!isIntLike(chapter) || chapter < 1) {
    throw new ContextContractError('ChapterDelta chapter 必须是正整数')
  }
  requireStringFields(payload, ['source'], 'ChapterDelta')
  const changes = payload.proposed_changes
  if (!Array.isArray(changes) || changes.length === 0) {
    throw new ContextContractError('ChapterDelta.proposed_changes 必须是非空列表')
  }
  for (const change of changes) {
    if (!isPlainObject(change)) {
      throw new ContextContractError('ChapterDelta.proposed_changes 条目必须是对象')
    }
    requireStringFields(
      change,
      ['target', 'field', 'new', 'evidence'],
      'ChapterDelta.proposed_changes 条目',
    )
  }
}

/**
 * 复刻 Python `repr()` 的字符串字面量形状（源实现用 `{volume_id!r}`）。
 * 引号按 Python 规则选择：内容含单引号但不含双引号时用双引号，否则用单引号。
 * @param {string} value - 待渲染的字符串。
 * @returns {string} 形如 `'volume-'` 或 `"it's"` 的字面量文本。
 * @remarks 只复刻本项目诊断里会出现的 ASCII/中文内容；控制字符按 Python 的
 *   `\xNN` / `\n` / `\t` / `\r` 转义，不做 `\N{...}` 这类完整 repr 复刻。
 */
function pyRepr(value) {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/gu, (char) => `\\x${char.codePointAt(0).toString(16).padStart(2, '0')}`)
  if (escaped.includes("'") && !escaped.includes('"')) {
    return `"${escaped}"`
  }
  return `'${escaped.replaceAll("'", "\\'")}'`
}

