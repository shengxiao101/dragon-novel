/** Bound, expiring review tickets for volume planning and formal handoff. */
import { randomUUID } from 'node:crypto'
import { resolveStoryBible } from '../lib/paths.js'
import { normalizeVolumeToken } from '../story-bible/object-paths.js'
import { buildDraft } from '../story-bible/draft-parts/draft-build.js'
import { buildChangePlan } from '../story-bible/draft-parts/draft-plan.js'
import { signHandoff, handoffPlan, verifyHandoff } from '../story-bible/handoff.js'
import { approvePlan } from '../story-bible/change-plans.js'
import { applyPlan } from '../story-bible/plan-execution.js'
import { dryRunPlan, validatePlanBounds } from './phase-draft.js'
import { readIllustrationWorkspace, buildIllustrationChange, startIllustrationJob, latestPlanningJob } from './planning-illustrations.js'

const tickets = new Map()
const LIFETIME = 15 * 60 * 1000
const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra })
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
function scope(root, input) {
  const volume = normalizeVolumeToken(input?.volume)
  if (!root || !volume || !['volume', 'handoff', 'illustrations', 'illustration-review', 'illustration-waive', 'illustration-config'].includes(input?.kind)) {
    throw new Error('请选择有效的作品、卷号与工作流程。')
  }
  if (input.kind === 'volume') {
    for (const key of ['unitNumber', 'chapterNumber']) {
      if (input[key] != null && (!Number.isSafeInteger(input[key]) || input[key] < 1)) {
        throw new Error('单元号与章节号须为正整数。')
      }
    }
    const batch = input.chapterBatch ?? 1
    if (!Number.isInteger(batch) || batch < 1 || batch > 128) throw new Error('批量章节数须为 1 至 128 的整数。')
  }
  return { kind: input.kind, volume, subphase: input.subphase ?? 'P6a',
    unitNumber: input.unitNumber ?? null, granularity: input.granularity ?? 'unit',
    chapterNumber: input.chapterNumber ?? null, chapterBatch: input.chapterBatch ?? 1,
    branch: typeof input.branch === 'string' ? input.branch : null,
    commitId: typeof input.commitId === 'string' ? input.commitId : null }
}
function packetFor(root, input) {
  const options = scope(root, input)
  const bible = resolveStoryBible(root)
  if (options.kind === 'illustrations') return readIllustrationWorkspace(root, options.volume)
  if (options.kind === 'handoff') {
    const report = signHandoff(bible, options.volume, options)
    return { ...report, ok: true, kind: 'handoff', verification: verifyHandoff(bible, options.volume) }
  }
  const packet = buildDraft(bible, options.volume, options.subphase, options.unitNumber,
    options.granularity, options.chapterNumber, { chapter_batch: options.chapterBatch })
  return { ok: true, kind: 'volume', packet, packetDigest: packet.plan_digest }
}
export function readPlanningWorkspace(root, input, sessionId = '') {
  try { const workspace = packetFor(root, input); return input?.kind === 'illustrations' ? { ...workspace, job: latestPlanningJob(root, sessionId, normalizeVolumeToken(input.volume)) } : workspace }
  catch (error) { return fail('PLANNING_INVALID', error.message) }
}
function build(root, input, createdAt) {
  const options = scope(root, input)
  if (options.kind.startsWith('illustration')) return buildIllustrationChange(root, { ...input, volume: options.volume })
  if (options.kind === 'handoff') {
    const report = signHandoff(resolveStoryBible(root), options.volume, { ...options, createdAt })
    if (!report.ok) return fail('HANDOFF_BLOCKED', '交接证据尚未齐备，请先解决阻塞项。', { issues: report.issues })
    const plan = handoffPlan(report.payload, { projectRoot: root })
    return { ok: true, plan, packet: { phase: 'handoff', plan_digest: report.payload.handoff_digest, report } }
  }
  const { packet } = packetFor(root, options)
  if (!['review', 'prepare'].includes(packet.status)) {
    return fail('VOLUME_DRAFT_BLOCKED', (packet.blocking_reasons ?? []).join('；'), { packet })
  }
  if (input.packetDigest !== packet.plan_digest) return fail('PLANNING_STALE', '卷纲来源已变化，请重新盘点并填写。')
  const plan = buildChangePlan(packet, plain(input.answers) ? input.answers : {}, packet.plan_digest)
  return { ok: true, plan, packet: { ...packet, phase: packet.subphase } }
}
export function previewPlanningChange(root, input, sessionId) {
  try {
    const createdAt = new Date().toISOString()
    const built = build(root, input, createdAt)
    if (!built.ok) return built
    const review = built.illustrationPlan ? { ok: true, planDigest: built.illustrationPlan.plan_digest,
      writeSet: built.illustrationPlan.write_set, cards: built.illustrationPlan.cards,
      files: [], writesFiles: false } : dryRunPlan(root, built.packet, built.plan)
    if (!review.ok) return review
    for (const [id, entry] of tickets) if (entry.expiresAt < Date.now()) tickets.delete(id)
    if (tickets.size >= 64) return fail('PLANNING_PREVIEW_LIMIT', '待审阅计划已达到上限，请稍后重试。')
    const previewId = randomUUID()
    const expiresAt = Date.now() + LIFETIME
    tickets.set(previewId, { root, sessionId, input: structuredClone(input), createdAt,
      planDigest: review.planDigest, expiresAt })
    return { ...review, kind: input.kind, previewId, expiresAt }
  } catch (error) { return fail('PLANNING_INVALID', error.message) }
}
export function validatePlanningChange(root, input, sessionId) {
  const ticket = tickets.get(input?.previewId)
  if (!ticket || ticket.root !== root || ticket.sessionId !== sessionId || ticket.expiresAt < Date.now()
    || ticket.planDigest !== input?.planDigest) return fail('PLANNING_PREVIEW_EXPIRED', '计划不存在、已过期或不属于当前作品与会话，请重新预览。')
  try {
    const current = build(root, ticket.input, ticket.createdAt)
    if (!current.ok) return current
    if ((current.plan ?? current.illustrationPlan).plan_digest !== ticket.planDigest) return fail('PLANNING_STALE', '证据或写入目标已变化，请重新预览。')
    if (current.plan) {
      const bounds = validatePlanBounds(root, current.plan)
      if (!bounds.ok) return bounds.failure
    }
    return current
  } catch (error) { return fail('PLANNING_STALE', error.message) }
}
export function applyPlanningChange(root, input, sessionId, activityOptions={}) {
  const current = validatePlanningChange(root, input, sessionId)
  if (!current.ok) return current
  tickets.delete(input.previewId)
  if (current.illustrationPlan) return startIllustrationJob(root, sessionId, current.illustrationPlan, activityOptions)
  try {
    const plan = approvePlan(current.plan, input.planDigest, { projectRoot: root })
    const result = applyPlan(plan, root, { confirmation: input.planDigest })
    return { ok: result.status === 'complete', result,
      ...(result.status === 'complete' ? {} : { code: 'PLANNING_APPLY_INCOMPLETE', reason: '写入未完整完成，请检查事务结果。' }) }
  } catch (error) { return fail('PLANNING_APPLY_FAILED', error.message) }
}
