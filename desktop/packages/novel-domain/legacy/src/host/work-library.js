import { existsSync, readdirSync, statSync, realpathSync } from 'node:fs'
import { join, relative, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectBoundaryCheck, ensureSafeRoot, resolveProjectPathWithin } from '../lib/paths.js'
import { canonicalGrantedRoot, scanGrantedRoot } from './workspace-grant.js'
import { discoverProjects, inspectProject, looksLikeProject, chapterNumberOf } from './project-service.js'

const fail = (code, reason) => ({ ok: false, code, reason })
const identity = root => { const s = statSync(root); return `${s.dev}:${s.ino}` }
// The picker browses one level; a drive root may be navigated but never becomes a recursive scan root.
function browserRoot(root) {
  try { if (typeof root !== 'string' || !isAbsolute(root)) throw Error('path'); const safe = realpathSync.native(ensureSafeRoot(root)); if (!statSync(safe).isDirectory()) throw Error('directory'); return { ok: true, root: safe } }
  catch { return fail('WORK_DIRECTORY_INVALID', '文件夹不可读取或已变化，请重新选择。') }
}

/** Host-owned discovery and short-lived, session-bound choices. No model calls or project writes. */
export function createWorkLibraryService({ home, resolveWorkspace, getBinding, bind, picker, isBusy = () => false, now = Date.now }) {
  const tickets = new Map(), choosers = new Map(), opening = new Set()
  const bound = session => getBinding(session)?.binding?.root || ''
  function issue(session, root, kind) {
    for (const [id, t] of tickets) if (t.expires < now()) tickets.delete(id)
    if (tickets.size >= 4096) throw Error('作品选择过多，请稍后刷新。')
    const ticket = randomUUID()
    tickets.set(ticket, { session, root, kind, stamp: identity(root), binding: bound(session), expires: now() + 600000 })
    return ticket
  }
  function consume(input, session, kind) {
    const t = tickets.get(input?.ticket)
    if (!t || t.session !== session || t.kind !== kind) return fail('WORK_TICKET_INVALID', '作品选择已失效，请刷新后重选。')
    if (t.expires < now()) { tickets.delete(input.ticket); return fail('WORK_TICKET_EXPIRED', '作品选择已过期，请刷新后重选。') }
    try { const c = kind === 'directory' ? browserRoot(t.root) : canonicalGrantedRoot(t.root); if (!c.ok || c.root !== t.root || identity(t.root) !== t.stamp) throw Error('changed') }
    catch { return fail('WORK_CHANGED', '作品目录已变化，请刷新后重选。') }
    return { ok: true, ...t }
  }
  function project(root, session, parent = root, mint = true) {
    if (!canonicalGrantedRoot(root).ok) return null
    const boundary = projectBoundaryCheck(root)
    if (!boundary.ok || !looksLikeProject(boundary.root)) return null
    const manifest = inspectProject(boundary.root)
    let chapters = 0, latestAt = '', truncated = false, remaining = 2000
    // Count only recognizable committed chapter filenames; never parse whole books to paint the library.
    const stack = manifest.present.main ? [join(boundary.root, 'main')] : []
    while (stack.length && remaining > 0) {
      const directory = stack.pop()
      const safeDirectory = resolveProjectPathWithin(boundary.root, relative(boundary.root, directory), 'read')
      if (!safeDirectory.ok) { truncated = true; continue }
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (--remaining < 0) { truncated = true; break }
        const safeEntry = resolveProjectPathWithin(boundary.root, relative(boundary.root, join(directory, entry.name)), 'read')
        if (!safeEntry.ok) { truncated = true; continue }
        const path = safeEntry.absolute
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) stack.push(path)
        else if (entry.isFile() && /\.md$/i.test(entry.name) && chapterNumberOf(entry.name) !== null) {
          chapters++
          const modified = statSync(path).mtime.toISOString()
          if (modified > latestAt) latestAt = modified
        }
      }
    }
    if (stack.length) truncated = true
    return { projectId: manifest.projectId, ticket: mint ? issue(session, boundary.root, 'work') : '', title: manifest.title, location: boundary.root,
      displayName: relative(parent, boundary.root) || manifest.title, phase: manifest.currentPhase || 'P0',
      chapters, latestAt, truncated, bound: bound(session) === boundary.root,
      missing: ['story-bible', 'main', 'memory'].filter((name, i) => !manifest.present[['storyBible', 'main', 'memory'][i]]), issues: manifest.issues }
  }
  function capability() { try { return picker?.() } catch { return null } }
  async function directory(cap, root, session) {
    const listing = await cap.list(root, new AbortController().signal)
    const checked = browserRoot(listing.path)
    if (!checked.ok) return fail('WORK_DIRECTORY_INVALID', checked.reason)
    const entries = []
    for (const e of listing.entries ?? []) {
      if (entries.length >= 128) break
      const c = browserRoot(e.path)
      if (c.ok && existsSync(c.root)) entries.push({ name: e.name, ticket: issue(session, c.root, 'directory') })
    }
    const crumbs = []
    for (const e of (listing.crumbs ?? []).slice(0, 32)) {
      const c = browserRoot(e.path)
      if (c.ok && existsSync(c.root)) crumbs.push({ name: e.name, ticket: issue(session, c.root, 'directory') })
    }
    return { ok: true, kind: 'browse', directory: { path: checked.root, entries, crumbs,
      truncated: listing.truncated === true || (listing.entries?.length ?? 0) > 128 }, work: project(checked.root, session) }
  }
  async function list(_input, session) {
    if (!session) return fail('WORK_SESSION_REQUIRED', '我的作品需要有效的当前会话。')
    try {
      const selected = await resolveWorkspace(session)
      const managed = join(home, 'novel-workshop', 'works')
      const roots = [selected?.root, bound(session), existsSync(managed) ? managed : null].filter(Boolean)
      const seen = new Set(), works = [], issues = []; let truncated = false
      for (const root of new Set(roots)) {
        const checked = canonicalGrantedRoot(root)
        if (!checked.ok) { issues.push(checked.reason); continue }
        if (!existsSync(checked.root)) continue
        const scan = scanGrantedRoot(checked.root, discoverProjects, { maxDepth: 3, maxEntries: 1000, timeoutMs: 1000 })
        truncated ||= scan.truncated; issues.push(...scan.issues)
        for (const candidate of scan.roots) {
          if (seen.has(candidate)) continue
          seen.add(candidate)
          if (works.length >= 64) { truncated = true; break }
          try { const row = project(candidate, session, checked.root); if (row) works.push(row) } catch { issues.push('有作品无法读取，请检查目录权限后刷新。') }
        }
      }
      works.sort((a, b) => Number(b.bound) - Number(a.bound) || b.latestAt.localeCompare(a.latestAt) || a.title.localeCompare(b.title))
      return { ok: true, works, workspace: selected?.root || managed, truncated, issues, pickerKind: capability()?.kind || 'unavailable' }
    } catch { return fail('WORK_LIBRARY_FAILED', '无法读取作品工作区，请检查会话工作区后重试。') }
  }
  return {
    list,
    async choose(_input, session) {
      if (!session) return fail('WORK_SESSION_REQUIRED', '选择作品需要有效的当前会话。')
      const cap = capability()
      if (!cap) return fail('WORK_PICKER_UNAVAILABLE', '当前宿主未提供文件夹选择器，请在宿主打开作品所在工作区后刷新。')
      if (choosers.has(session)) return fail('WORK_PICKER_RUNNING', '文件夹选择器已经打开。')
      const controller = new AbortController(); choosers.set(session, controller)
      try {
        if (cap.kind === 'browse') return await directory(cap, undefined, session)
        if (cap.kind !== 'native') return fail('WORK_PICKER_UNAVAILABLE', '当前宿主未提供可用的文件夹选择器。')
        const root = await cap.pick(controller.signal)
        if (!root || controller.signal.aborted) return { ok: true, cancelled: true }
        const checked = canonicalGrantedRoot(root)
        if (!checked.ok) return fail('WORK_DIRECTORY_INVALID', checked.reason)
        const work = project(checked.root, session)
        return work ? { ok: true, kind: 'native', work } : fail('WORK_NOT_A_PROJECT', '所选目录没有 story-bible/、main/ 或 memory/，请选择小说作品文件夹。')
      } catch { return fail('WORK_PICKER_FAILED', '无法读取所选文件夹，请检查权限后重试。') }
      finally { if (choosers.get(session) === controller) choosers.delete(session) }
    },
    async browse(input, session) {
      const choice = consume(input, session, 'directory'); if (!choice.ok) return choice
      const cap = capability(); if (cap?.kind !== 'browse') return fail('WORK_PICKER_UNAVAILABLE', '文件夹浏览器不可用，请重新选择。')
      try { return await directory(cap, choice.root, session) } catch { return fail('WORK_PICKER_FAILED', '无法读取文件夹，请检查权限后重试。') }
    },
    async open(input, session) {
      if (opening.has(session) || isBusy(session)) return fail('WORK_SWITCH_BUSY', '当前会话正在创建作品或生成内容，请等待完成，或先停止生成后切换。')
      const choice = consume(input, session, 'work'); if (!choice.ok) return choice
      if (bound(session) !== choice.binding) return fail('WORK_BINDING_CHANGED', '当前作品已变化，请刷新列表后重选。')
      const row = project(choice.root, session, choice.root, false); if (!row) return fail('WORK_CHANGED', '作品结构已变化，请刷新后重选。')
      opening.add(session)
      try {
        const binding = await bind(session, choice.root)
        if (!binding.ok) return fail('WORK_BIND_FAILED', binding.reason || binding.issues?.join('；') || '作品无法打开。')
        tickets.delete(input.ticket)
        return { ok: true, binding, phase: row.phase, missing: row.missing }
      } finally { opening.delete(session) }
    },
    dispose() { for (const c of choosers.values()) c.abort(); choosers.clear(); tickets.clear() },
  }
}
