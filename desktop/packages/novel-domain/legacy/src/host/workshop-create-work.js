import { mkdirSync, existsSync, statSync, rmdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname, resolve, isAbsolute } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { ensureSafeRoot, resolveProjectPathWithin } from '../lib/paths.js'
import { bindPreset } from './preset-binding.js'
import { createRevision, saveRevision } from '../compat/preset-revision.js'
import { previewProjectInitialization, initializeProject } from './project-initialization.js'
import { createWorkflowStore } from './workflow-v2-store.js'
import { normalizeChapterCount } from '../lib/preparation-structure.js'
import { creationOriginCard } from '../lib/creation-origin.js'

const fail = (code, reason) => ({ ok: false, code, reason })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function anchorOf(parent) {
  ensureSafeRoot(parent)
  let anchor = parent
  while (!existsSync(anchor) && dirname(anchor) !== anchor) anchor = dirname(anchor)
  const stat = statSync(anchor)
  if (!stat.isDirectory()) throw Error('作品工作区必须是目录。')
  return { path: anchor, dev: stat.dev, ino: stat.ino }
}

/** New work establishment is independent of an existing binding. The reviewed ticket
 * freezes the host-owned destination, model, preset bytes and runtime identity. */
export function createWorkCreationService({ home, connections, bind, grants, resolveWorkspace, initializationOptions = {}, now = Date.now }) {
  const tickets = new Map(), executing = new Set(), managedParent = resolve(home, 'novel-workshop', 'works')
  async function workspace(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return fail('WORK_SESSION_REQUIRED', '新建作品需要有效会话。')
    try {
      const selected = typeof resolveWorkspace === 'function' ? await resolveWorkspace(sessionId) : null
      if (selected?.root && !isAbsolute(selected.root)) return fail('WORKSPACE_ROOT_INVALID', '会话工作区必须是绝对路径。')
      const root = selected?.root || managedParent
      anchorOf(root)
      return { ok: true, root, source: selected?.source || 'managed', managedRoot: managedParent }
    } catch (error) { return fail(error.code || 'WORKSPACE_ROOT_INVALID', String(error.message ?? error)) }
  }
  async function preview(input = {}, sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return fail('WORK_SESSION_REQUIRED', '新建作品需要有效会话。')
    try {
      const title = typeof input.title === 'string' ? input.title.normalize('NFC').trim() : ''
      if (!title || title.length > 80 || /[<>:"/\\|?*\x00-\x1f]/u.test(title) || /[. ]$/u.test(title) || /^\.+$/u.test(title) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(title)) return fail('WORK_TITLE_INVALID', '书名需为 1–80 个字符，不能包含路径符号、尾部句点或系统保留名称。')
      const idea = typeof input.idea === 'string' ? input.idea.trim() : ''
      if (!idea || Buffer.byteLength(idea) > 60000) return fail('WORK_IDEA_INVALID', '请填写不超过 60 KiB 的创作想法。')
      let scale
      {
        if([input.volumeCount,input.chapterCount].some(value=>value!=null&&!['number','string'].includes(typeof value)))return fail('WORK_SCALE_INVALID','卷数和章节数必须是数字。')
        const volumeCount=Number(input.volumeCount??8),chapterCountInput=Number(input.chapterCount??120)
        if(!Number.isInteger(volumeCount)||volumeCount<1||volumeCount>99)return fail('WORK_SCALE_INVALID','总卷数须为1–99的整数。')
        try { const chapterCount=normalizeChapterCount(chapterCountInput);scale={volumeCount,chapterCountInput,chapterCount,unitsPerVolume:chapterCount/15,totalChapters:volumeCount*chapterCount} }
        catch(error){return fail('WORK_SCALE_INVALID',String(error.message??error))}
      }
      let parent = managedParent
      let location = input.location === 'managed' ? 'managed' : 'session'
      if (input.workspaceGrant) {
        const grant = grants?.consume({ token: input.workspaceGrant, sessionId })
        if (!grant?.ok) return fail('WORKSPACE_GRANT_INVALID', grant?.reason || '工作区授权已失效，请使用工坊默认工作区。')
        parent = grant.root
        location = 'granted'
      } else if (location === 'session') {
        const selected = await workspace(sessionId)
        if (!selected.ok) return selected
        parent = selected.root
      }
      const anchor = anchorOf(parent), root = join(parent, title)
      ensureSafeRoot(root)
      if (existsSync(root)) return fail('WORK_ALREADY_EXISTS', '同名作品目录已存在，请更换书名。')
      const model = await connections.resolve({ connectionId: input.connectionId, taskType: 'setting', sessionId })
      if (!model.ok) return model
      const presetText = typeof input.presetText === 'string' ? input.presetText : ''
      const presetName = typeof input.presetName === 'string' ? input.presetName : '新作预设.json'
      if (Buffer.byteLength(presetText) > 2 * 1024 * 1024) return fail('WORK_PRESET_INVALID', '预设文件不能超过 2 MiB。')
      if (presetText) createRevision({ sourceName: presetName, rawText: presetText })
      const frozen = { title, idea, root, parent, anchor, location, workflowVersion:2, scale, connectionId: model.source==='session'?'':model.profile.id, bindConnection: model.source!=='session'&&Boolean(input.connectionId), revision: model.revision, presetText, presetName }
      for (const [id, ticket] of tickets) if (now() > ticket.expires) tickets.delete(id)
      if (tickets.size >= 128) return fail('WORK_REVIEW_LIMIT', '新建预览过多，请稍后重试。')
      const reviewId = randomUUID(), planDigest = digest(frozen)
      tickets.set(reviewId, { sessionId, frozen, planDigest, expires: now() + 10 * 60 * 1000 })
      return { ok: true, reviewId, planDigest, title, root, model: model.profile.model, presetName: presetText ? presetName : '未使用预设', phase: 'P0',...(scale?{scale}: {}) }
    } catch (error) { return fail(error.code || 'WORK_PREVIEW_FAILED', String(error.message ?? error)) }
  }
  async function execute(ticket, sessionId) {
    const f = ticket.frozen
    let owned = false, identity = null
    try {
      if (f.location === 'session') {
        const selected = await workspace(sessionId)
        if (!selected.ok || selected.root !== f.parent) return fail('WORK_PLAN_STALE', '会话工作区已变化或不可用，请重新预览新建位置。')
      }
      if (digest(anchorOf(f.anchor.path)) !== digest(f.anchor)) return fail('WORK_PLAN_STALE', '作品工作区已变化，请重新预览。')
      ensureSafeRoot(f.root)
      if (existsSync(f.root)) return fail('WORK_ALREADY_EXISTS', '同名作品目录已存在，请重新预览。')
      const model = await connections.resolve({ connectionId: f.connectionId, taskType: 'setting', sessionId })
      if (!model.ok) return model
      if (model.revision !== f.revision) return fail('WORK_PLAN_STALE', '模型设置已变化，请重新预览。')
      // Recheck after asynchronous model resolution, immediately before writes.
      if (f.location === 'session') {
        const selected = await workspace(sessionId)
        if (!selected.ok || selected.root !== f.parent) return fail('WORK_PLAN_STALE', '会话工作区已变化或不可用，请重新预览新建位置。')
      }
      ensureSafeRoot(f.parent); mkdirSync(f.parent, { recursive: true }); ensureSafeRoot(f.parent)
      mkdirSync(f.root); owned = true; identity = statSync(f.root); ensureSafeRoot(f.root)
      const plan = previewProjectInitialization(f.root, 'story-bible', initializationOptions)
      if (!plan.ok) throw Object.assign(Error(plan.reason), { code: plan.code })
      const initialized = initializeProject(f.root, 'story-bible', plan.plan.planDigest, initializationOptions)
      if (!initialized.ok) throw Object.assign(Error(initialized.reason), { code: initialized.code })
      // Once the skeleton exists, retain the work on all subsequent failures.
      owned = false
      const store=createWorkflowStore(f.root)
      store.initialize({volumeCount:f.scale.volumeCount,chapterCount:f.scale.chapterCount})
      store.confirmScale({volumeCount:f.scale.volumeCount,allChapterCount:f.scale.chapterCountInput})
      const originCard = store.saveCard(creationOriginCard(f))
      const message = '请依据全书设定卡「创作起点（作者意图）」共创 P0 创作方向，只提供可编辑候选，不自动采纳。'
      const target = resolveProjectPathWithin(f.root, '.novel-workshop/creation.json', 'write')
      if (!target.ok) throw Error(target.reason)
      mkdirSync(dirname(target.absolute), { recursive: true })
      const checked = resolveProjectPathWithin(f.root, '.novel-workshop/creation.json', 'write')
      if (!checked.ok) throw Error(checked.reason)
      writeFileSync(checked.absolute, JSON.stringify({ title: f.title, idea: f.idea, message, connectionId: f.connectionId, originCardId: originCard.id }, null, 2), { flag: 'wx' })
      const binding = await bind(sessionId, f.root)
      if (!binding.ok) return { ok: false, created: true, root: f.root, code: 'WORK_BIND_FAILED', reason: binding.reason || binding.issues?.join('；') || '作品已创建，但绑定失败，请从作品列表打开。' }
      const base = { ok: true, created: true, root: binding.root || f.root, binding, initialMessage: message, connectionId: f.connectionId, phase: 'P0',...(f.scale?{scale:{...f.scale,locked:true}}:{}) }
      try {
        if (f.bindConnection) {
          const config = await connections.read()
          if (!config.ok || config.revision !== f.revision) throw Error('模型设置已变化，作品已保留，请在 P0 重新选择模型。')
          const selected = await connections.save({ revision: config.revision, workBinding: { root: base.root, taskType: 'setting', connectionId: f.connectionId } })
          if (!selected.ok) throw Error(selected.reason)
        }
        let presetId = ''
        if (f.presetText) {
          presetId = saveRevision(f.root, createRevision({ sourceName: f.presetName, rawText: f.presetText })).id
          // An imported preset at creation time is the work's default.  A
          // setting-only binding makes P0 appear correct while prose/review
          // silently resolve to the built-in preset, because those tasks use
          // their own task slots before falling back to the project slot.
          const bound = bindPreset({ root: f.root, scope: 'project', presetId })
          if (!bound.ok) throw Error(bound.reason)
        }
        // Every creation entrypoint prepares bindings and scale. Generation is explicit.
        return {...base,workflowVersion:2}
      } catch (error) { return { ...base, authoringError: String(error.message ?? error) } }
    } catch (error) {
      if (owned) { try { ensureSafeRoot(f.root); const current = statSync(f.root); if (current.dev === identity.dev && current.ino === identity.ino) rmdirSync(f.root) } catch { /* Only remove our unchanged empty directory. */ } }
      return { ...fail(error.code || 'WORK_CREATION_FAILED', String(error.message ?? error)), ...(existsSync(f.root) ? { created: true, root: f.root } : {}) }
    }
  }
  function create(input = {}, sessionId) {
    const ticket = tickets.get(input.reviewId)
    if (!ticket || ticket.sessionId !== sessionId || ticket.planDigest !== input.planDigest || now() > ticket.expires) return Promise.resolve(fail('WORK_REVIEW_INVALID', '新建预览已失效，请重新预览。'))
    // Install promise before awaiting anything: retries share one execution.
    if (!ticket.execution) {
      executing.add(ticket)
      ticket.execution = execute(ticket, sessionId).finally(() => executing.delete(ticket))
    }
    return ticket.execution
  }
  function readSeed(root) {
    try {
      const target = resolveProjectPathWithin(root, '.novel-workshop/creation.json', 'read')
      if (!target.ok || !existsSync(target.absolute) || statSync(target.absolute).size > 128 * 1024) return null
      const seed = JSON.parse(readFileSync(target.absolute, 'utf8'))
      return typeof seed.message === 'string' ? { initialMessage: seed.message, connectionId: seed.connectionId ?? '' } : null
    } catch { return null }
  }
  return { workspace, preview, create, readSeed, isRunning: sessionId => [...executing].some(ticket => ticket.sessionId === sessionId), dispose() { tickets.clear() } }
}
