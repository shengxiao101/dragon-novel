/** Project-scoped portrait plans, review records and background generation. */
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { resolveStoryBible, resolveAndValidateProjectPath } from '../lib/paths.js'
import { sha256Text, sha256FileSync } from '../lib/hashing.js'
import { createPlan } from '../story-bible/change-plans.js'
import { CONTRACT_VERSION } from '../story-bible/object-paths.js'
import { planIllustrations, illustrationStatus, auditIllustrations, loadRecordState, recordEntries,
  executeIllustrationPlan, loadConfig, parseConfig, HttpComfyUIBackend, RECORD_RELATIVE } from '../story-bible/comfyui.js'
import { workflowDigest } from '../story-bible/comfyui.js'

const jobs = new Map()
const fail = (code, reason) => ({ ok: false, code, reason })
export function readIllustrationWorkspace(root, volume) {
  const plan = planIllustrations(root, volume)
  const record = loadRecordState(resolveStoryBible(root))
  const entries = recordEntries(record.record) ?? []
  return { ok: true, kind: 'illustrations', packetDigest: plan.plan_digest, configPath: plan.config_path,
    configText: plan.configured ? readFileSync(plan.config_path, 'utf8') : '',
    configured: plan.configured, status: illustrationStatus(root, volume),
    issues: auditIllustrations(root, volume).findings, reason: plan.reason ?? '',
    cards: plan.cards.map((card) => ({ ...card, record: entries.find((entry) => entry.character_id === card.character_id && entry.path === card.target) ?? null })) }
}
export function buildIllustrationChange(root, input) {
  if (input.kind === 'illustration-config') {
    const content = typeof input.content === 'string' ? input.content : ''
    if (!content || Buffer.byteLength(content, 'utf8') > 64 * 1024) return fail('ILLUSTRATION_CONFIG_INVALID', '请提供不超过 64 KiB 的完整配置。')
    const bible = resolveStoryBible(root)
    const path = `${basename(bible)}/_meta/ComfyUI.md`
    const config = parseConfig(content, { path })
    const url = new URL(config.get('comfyui', 'base_url'))
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return fail('ILLUSTRATION_CONFIG_INVALID', 'ComfyUI 地址须使用 HTTP 或 HTTPS，不在地址中嵌入凭据。')
    const plan = createPlan({ mode: 'incremental-edit', scope: { kind: input.kind }, readSet: [], writeSet: [path], projectRoot: root,
      changeSet: [{ operation: 'write-file', path, content, content_digest: sha256Text(content) }], validation: [] })
    return { ok: true, plan, packet: { phase: input.kind, plan_digest: sha256Text(content) } }
  }
  const plan = planIllustrations(root, input.volume)
  if (input.kind === 'illustrations') {
    if (!plan.safe_to_execute) return fail('ILLUSTRATION_BLOCKED', plan.reason || (plan.errors ?? []).map((item) => item.message).join('；') || '没有需要生成的立绘。')
    if (input.packetDigest !== plan.plan_digest) return fail('PLANNING_STALE', '立绘来源或配置已变化，请重新读取。')
    if (plan.cards.length > 128 || Buffer.byteLength(JSON.stringify(plan), 'utf8') > 2 * 1024 * 1024) return fail('ILLUSTRATION_TOO_LARGE', '立绘计划超过可审阅上限。')
    return { ok: true, illustrationPlan: plan }
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : ''
  if (!reason || reason.length > 4000) return fail('ILLUSTRATION_REASON_REQUIRED', '请填写不超过 4000 字的核验依据或明确豁免理由。')
  const card = plan.cards.find((item) => item.character_id === input.objectId)
  if (!card || !card.key || !card.target) return fail('ILLUSTRATION_OBJECT_INVALID', '该角色不在当前卷的可核验计划中，请补齐角色与视觉素材。')
  const bible = resolveStoryBible(root)
  const verdict = resolveAndValidateProjectPath(root, `${basename(bible)}/${card.target}`, 'read')
  if (!verdict.ok) return fail('ILLUSTRATION_PATH_INVALID', verdict.reason)
  const target = join(bible, card.target)
  let imageDigest = null
  if (input.kind === 'illustration-review') {
    if (!existsSync(target)) return fail('ILLUSTRATION_IMAGE_MISSING', '当前角色还没有可核验的图片，请先生成。')
    const bytes = readFileSync(target)
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return fail('ILLUSTRATION_IMAGE_INVALID', '当前资源不是可用 PNG，不能登记为已核验。')
    imageDigest = createHash('sha256').update(bytes).digest('hex')
  }
  const stored = loadRecordState(bible)
  if (stored.status === 'corrupt') return fail('ILLUSTRATION_RECORD_CORRUPT', stored.message)
  const previous = recordEntries(stored.record) ?? []
  const records = Array.isArray(stored.record?.records) ? stored.record.records.filter((record) => record.object_id !== card.character_id || record.volume !== input.volume).map(record => ({ ...record })) : previous.filter((entry) => entry.character_id !== card.character_id || !entry.path?.startsWith(`characters/${input.volume}/`))
    .map((entry) => ({ object_id: entry.character_id, volume: entry.path?.split('/')[1], state: entry.state,
      visual_fingerprint: entry.key, workflow_digest: entry.workflow_digest ?? entry.key, image: entry.path,
      image_digest: entry.sha256 ?? null, verified_ref: entry.verified_ref ?? null, waiver_ref: entry.waiver_ref ?? null }))
  records.push({ object_id: card.character_id, volume: input.volume, state: input.kind === 'illustration-review' ? 'verified' : 'waived',
    visual_fingerprint: card.key, workflow_digest: card.key, image: card.target, image_digest: imageDigest,
    card_digest: sha256FileSync(join(bible, card.path)),
    verified_ref: input.kind === 'illustration-review' ? reason : null, waiver_ref: input.kind === 'illustration-waive' ? reason : null })
  const content = `${JSON.stringify({ schema_version: 1, contract_version: CONTRACT_VERSION, records }, null, 2)}\n`
  const path = `${basename(bible)}/${RECORD_RELATIVE}`
  const change = createPlan({ mode: 'incremental-edit', scope: { kind: input.kind, volume: input.volume, objectId: input.objectId },
    readSet: [], writeSet: [path], projectRoot: root,
    changeSet: [{ operation: 'write-file', path, content, content_digest: sha256Text(content) }], validation: [] })
  return { ok: true, plan: change, packet: { phase: input.kind, plan_digest: plan.plan_digest } }
}
export function startIllustrationJob(root, sessionId, plan, {acquireActivity=()=>()=>{}}={}) {
  for (const [id, job] of jobs) if (job.state !== 'running' && Date.now() - job.startedAt > 60 * 60 * 1000) jobs.delete(id)
  if ([...jobs.values()].some((job) => job.root === root && job.state === 'running')) return fail('ILLUSTRATION_RUNNING', '本作品已有立绘任务，等待完成后再开始。')
  if (jobs.size >= 64) return fail('ILLUSTRATION_JOB_LIMIT', '任务记录已达到上限，请稍后重试。')
  let backend
  try {
    const profile = loadConfig(plan.config_path)
    if (!profile) return fail('ILLUSTRATION_CONFIG_INVALID', '立绘配置已消失，请重新读取配置并预览。')
    backend = new HttpComfyUIBackend(profile.get('comfyui', 'base_url'))
  } catch (error) { return fail('ILLUSTRATION_CONFIG_INVALID', error.message) }
  let release
  try{release=acquireActivity(root)}catch(error){return fail('PROJECT_BUSY',error.message)}
  const jobId = randomUUID()
  const job = { root, sessionId, volume: plan.volume, state: 'running', startedAt: Date.now(), cancelled: false,
    controller: new AbortController(), completed: 0, total: plan.cards.filter((card) => ['create', 'changed'].includes(card.action)).length, reason: '', result: null }
  jobs.set(jobId, job)
  backend.signal = job.controller.signal
  Promise.resolve().then(async () => {
    try {
      const result = await executeIllustrationPlan(plan, { root, generatedAt: new Date().toISOString(),
        onCheckpoint() { job.completed += 1 }, backend: {
        async render(workflow, options) {
          if (job.cancelled) throw new Error('已停止后续生成')
          const bible = resolveStoryBible(root)
          const recordPath = join(bible, RECORD_RELATIVE)
          const beforeRecord = existsSync(recordPath) ? sha256FileSync(recordPath) : null
          const beforeConfig = sha256FileSync(plan.config_path)
          const expected = plan.cards.find(card => card.key === workflowDigest(workflow))
          const current = planIllustrations(root, plan.volume, { configPath: plan.config_path })
          const card = current.cards.find(card => card.character_id === expected?.character_id)
          if (job.stale || !expected || !current.safe_to_execute || card?.key !== expected.key || !['create', 'changed'].includes(card?.action)) throw new Error('立绘输入或资源归属已变化，请重新预览。')
          const bytes = await backend.render(workflow, options)
          if (job.cancelled) throw new Error('已停止接收生成结果；服务器任务可能仍在运行')
          const after = planIllustrations(root, plan.volume, { configPath: plan.config_path })
          if (sha256FileSync(plan.config_path) !== beforeConfig || (existsSync(recordPath) ? sha256FileSync(recordPath) : null) !== beforeRecord
            || !after.safe_to_execute || after.cards.find(card => card.character_id === expected.character_id)?.key !== expected.key) {
            job.stale = true
            throw new Error('等待图片期间输入或记录已变化，拒绝写入迟到结果，请重新预览。')
          }
          return bytes
        },
      } })
      job.result = result
      job.state = job.cancelled ? 'cancelled' : (result.complete ? 'complete' : 'failed')
    } catch (error) { job.state = job.cancelled ? 'cancelled' : 'failed'; job.reason = error.message }
    finally{release()}
  })
  return { ok: true, jobId, state: 'running', total: job.total }
}
export function isPlanningWorkRunning(root) { return [...jobs.values()].some(job => job.root === root && job.state === 'running') }
export function readPlanningJob(root, sessionId, jobId) {
  const job = jobs.get(jobId)
  if (!job || job.root !== root || job.sessionId !== sessionId) return fail('PLANNING_JOB_MISSING', '当前会话没有该任务。')
  return { ok: true, jobId, volume: job.volume, state: job.state, completed: job.completed, total: job.total, reason: job.reason, result: job.result }
}
export function latestPlanningJob(root, sessionId, volume) {
  const match = [...jobs.entries()].reverse().find(([, job]) => job.root === root && job.sessionId === sessionId && job.volume === volume)
  return match ? readPlanningJob(root, sessionId, match[0]) : null
}
export function stopPlanningJob(root, sessionId, jobId) {
  const report = readPlanningJob(root, sessionId, jobId)
  if (!report.ok) return report
  const job = jobs.get(jobId)
  if (job.state === 'running') { job.cancelled = true; job.controller.abort() }
  return { ...report, stopRequested: job.cancelled, serverInterrupted: false }
}
