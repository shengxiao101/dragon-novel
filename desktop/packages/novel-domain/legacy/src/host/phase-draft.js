/**
 * Host-side, in-memory P0–P5 phase draft preview and application.
 *
 * The browser supplies answers and two digests, never a filesystem path or a
 * change plan. The Host rebuilds the draft and pending plan against the bound
 * project on both preview and apply, then delegates execution to the existing
 * approved-plan transaction path.
 */

import { buildChangePlan, buildDraft } from '../commands/phase-draft.js'
import { approvePlan } from '../story-bible/change-plans.js'
import { applyPlan, executeTransaction, prepareTransaction } from '../story-bible/plan-execution.js'
import { PHASES } from '../story-bible/p-phases.js'
import { resolveStoryBible } from '../lib/paths.js'

const MAX_PREVIEW_FILES = 128
const MAX_PREVIEW_CONTENT_BYTES = 2 * 1024 * 1024

/**
 * Build the current phase packet and, when answers are present, its pending plan.
 *
 * @param {string} projectRoot - Host-resolved project root.
 * @param {unknown} phaseValue - Phase name supplied by the author.
 * @param {unknown} answersValue - Answer map supplied by the author.
 * @param {unknown} packetDigestValue - Digest shown with the current draft packet.
 * @returns {Promise<Record<string, unknown>>} Packet or read-only plan preview.
 */
export async function previewPhaseDraft(projectRoot, phaseValue, answersValue = {}, packetDigestValue = '') {
  const phase = typeof phaseValue === 'string' ? phaseValue : ''
  if (!PHASES.includes(phase)) return failure('PHASE_DRAFT_INVALID', `阶段必须是 ${PHASES.join('、')}`)

  const root = String(projectRoot ?? '')
  if (root === '') return failure('PROJECT_UNBOUND', '本会话尚未绑定作品。')
  const storyBible = resolveStoryBible(root)
  let packet
  try {
    packet = await buildDraft(storyBible, phase)
  } catch (error) {
    return knownFailure(error, 'PHASE_DRAFT_INVALID')
  }
  const packetDigest = String(packet.plan_digest ?? '')
  const answers = isRecord(answersValue) ? answersValue : {}
  const suppliedPacketDigest = typeof packetDigestValue === 'string' ? packetDigestValue : ''

  if (suppliedPacketDigest === '' && Object.keys(answers).length === 0) {
    return { ok: true, phase, packetDigest, packet }
  }
  if (suppliedPacketDigest !== packetDigest) {
    return failure('PHASE_DRAFT_STALE', '作品内容已变化，草案摘要过期；请重新盘点并审阅草案。', { phase, packetDigest, packet })
  }
  if (packet.status !== 'review') {
    return failure('PHASE_DRAFT_BLOCKED', (packet.blocking_reasons ?? []).join('；') || `阶段 ${phase} 当前不能确认。`, {
      phase, packetDigest, packet,
    })
  }

  let plan
  try {
    plan = await buildChangePlan(packet, answers, suppliedPacketDigest)
  } catch (error) {
    return knownFailure(error, 'PHASE_DRAFT_INVALID', { phase, packetDigest, packet })
  }
  return dryRunPlan(root, packet, plan)
}

/**
 * Rebuild, approve and apply one exact reviewed phase plan.
 *
 * Remote mutation authorization is enforced by `authorizationGuard` before this
 * function is entered. Digests are still checked here against current sources and
 * a freshly rebuilt plan so an old or altered preview cannot be applied.
 *
 * @param {string} projectRoot - Host-resolved project root.
 * @param {unknown} phaseValue - Phase name.
 * @param {unknown} answersValue - Author answers.
 * @param {unknown} packetDigestValue - Reviewed draft digest.
 * @param {unknown} planDigestValue - Reviewed change-plan digest.
 * @returns {Promise<Record<string, unknown>>} Transaction result or a safe refusal.
 */
export async function applyPhaseDraft(projectRoot, phaseValue, answersValue, packetDigestValue, planDigestValue) {
  const phase = typeof phaseValue === 'string' ? phaseValue : ''
  if (!PHASES.includes(phase)) return failure('PHASE_DRAFT_INVALID', `阶段必须是 ${PHASES.join('、')}`)
  const root = String(projectRoot ?? '')
  if (root === '') return failure('PROJECT_UNBOUND', '本会话尚未绑定作品。')
  const storyBible = resolveStoryBible(root)
  let packet
  try {
    packet = await buildDraft(storyBible, phase)
  } catch (error) {
    return knownFailure(error, 'PHASE_DRAFT_INVALID')
  }
  const packetDigest = String(packet.plan_digest ?? '')
  if (typeof packetDigestValue !== 'string' || packetDigestValue !== packetDigest) {
    return failure('PHASE_DRAFT_STALE', '作品内容已变化，草案摘要过期；请重新盘点并审阅草案。')
  }
  if (packet.status !== 'review') {
    return failure('PHASE_DRAFT_BLOCKED', (packet.blocking_reasons ?? []).join('；') || `阶段 ${phase} 当前不能确认。`)
  }

  let plan
  try {
    plan = await buildChangePlan(packet, isRecord(answersValue) ? answersValue : {}, packetDigest)
  } catch (error) {
    return knownFailure(error, 'PHASE_DRAFT_INVALID')
  }
  const bounds = validatePlanBounds(root, plan)
  if (bounds.ok !== true) return bounds.failure
  if (typeof planDigestValue !== 'string' || plan.plan_digest !== planDigestValue) {
    return failure('PHASE_DRAFT_STALE', '计划内容已变化，计划摘要过期；请重新审阅写入清单。')
  }

  try {
    const approved = approvePlan(plan, plan.plan_digest, { projectRoot: root })
    const result = applyPlan(approved, root, { confirmation: plan.plan_digest })
    return {
      ok: result.status === 'complete',
      phase,
      packetDigest,
      planDigest: plan.plan_digest,
      result,
      ...(result.status === 'complete' ? {} : { code: 'PHASE_DRAFT_APPLY_INCOMPLETE', reason: '阶段写入未完整完成；请检查事务结果。' }),
    }
  } catch (error) {
    return knownFailure(error, 'PHASE_DRAFT_APPLY_FAILED', { phase, packetDigest, planDigest: plan.plan_digest })
  }
}

/**
 * Preflight the pending plan and return a bounded, read-only file summary.
 * @param {string} root - Project root.
 * @param {Record<string, any>} packet - Current reviewed packet.
 * @param {Record<string, any>} plan - Current pending plan.
 * @returns {Record<string, unknown>} Query result.
 */
export function dryRunPlan(root, packet, plan) {
  const bounds = validatePlanBounds(root, plan, { phase: packet.phase, packetDigest: packet.plan_digest, packet })
  if (bounds.ok !== true) return bounds.failure
  const { journal, totalContentBytes } = bounds
  const dryRun = executeTransaction(journal, root, { dry_run: true })
  const files = journal.files.map((entry) => ({
    path: String(entry.path ?? ''),
    operation: String(entry.operation ?? ''),
    beforeDigest: String(entry.before_digest ?? ''),
    afterDigest: String(entry.after_digest ?? ''),
    contentDigest: String(entry.after_digest ?? ''),
    contentBytes: Buffer.byteLength(String(entry.after_content ?? ''), 'utf8'),
    contentPreview: String(entry.after_content ?? ''),
  }))
  const writeSet = Array.isArray(plan.write_set) ? plan.write_set.map(String) : []
  return {
    ok: true,
    phase: String(packet.phase ?? ''),
    packetDigest: String(packet.plan_digest ?? ''),
    packet,
    planDigest: String(plan.plan_digest ?? ''),
    writeSet,
    files,
    writesFiles: dryRun.writes_files === true,
    contentBytes: totalContentBytes,
  }
}

/**
 * Re-run transaction preflight and enforce the same review bounds before preview or apply.
 * @param {string} root - Project root.
 * @param {Record<string, any>} plan - Pending plan rebuilt by the Host.
 * @param {Record<string, unknown>} [context] - Safe preview fields for a refusal.
 * @returns {{ok:true,journal:object,totalContentBytes:number}|{ok:false,failure:object}} Bounds verdict.
 */
export function validatePlanBounds(root, plan, context = {}) {
  const [journal, issues] = prepareTransaction(plan, root, { require_approval: false })
  if (issues.length > 0) {
    return { ok: false, failure: failure('PHASE_DRAFT_PREFLIGHT_FAILED', issues.map((item) => `${item.code}: ${item.message}`).join('；'), { ...context, issues }) }
  }
  if (journal.files.length > MAX_PREVIEW_FILES) {
    return { ok: false, failure: failure('PHASE_DRAFT_PREVIEW_TOO_LARGE', `计划包含 ${journal.files.length} 个文件，超过可审阅上限 ${MAX_PREVIEW_FILES}；未写入任何文件。`, {
      ...context, fileCount: journal.files.length, maxFiles: MAX_PREVIEW_FILES,
    }) }
  }
  const totalContentBytes = journal.files.reduce((total, entry) => total + Buffer.byteLength(String(entry.after_content ?? ''), 'utf8'), 0)
  if (totalContentBytes > MAX_PREVIEW_CONTENT_BYTES) {
    return { ok: false, failure: failure('PHASE_DRAFT_PREVIEW_TOO_LARGE', `计划内容共 ${totalContentBytes} 字节，超过可审阅上限 ${MAX_PREVIEW_CONTENT_BYTES}；未写入任何文件。`, {
      ...context, contentBytes: totalContentBytes, maxContentBytes: MAX_PREVIEW_CONTENT_BYTES,
    }) }
  }
  return { ok: true, journal, totalContentBytes }
}

/**
 * Normalize a JSON-style plain object.
 * @param {unknown} value - Candidate value.
 * @returns {value is Record<string, any>} Whether the value is a plain record.
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Convert a known domain exception to a structured result and rethrow programming errors.
 * @param {unknown} error - Caught exception.
 * @param {string} code - Fallback diagnostic code.
 * @param {Record<string, unknown>} [fields] - Additional safe result fields.
 * @returns {Record<string, unknown>} Structured result.
 */
function knownFailure(error, code, fields = {}) {
  if (!(error instanceof Error)) throw error
  const name = String(error.name ?? '')
  if (!['PhaseDraftError', 'PlanError', 'ExecutionError', 'NovelError', 'LockError', 'LockTimeout'].includes(name)
    && typeof error.code !== 'string') throw error
  return failure(code, error.message, fields)
}

/**
 * Structured refusal used by both endpoints.
 * @param {string} code - Stable diagnostic code.
 * @param {string} reason - Human-readable cause.
 * @param {Record<string, unknown>} [fields] - Additional safe result fields.
 * @returns {Record<string, unknown>} Failure DTO.
 */
function failure(code, reason, fields = {}) {
  return { ok: false, code, reason, ...fields }
}
