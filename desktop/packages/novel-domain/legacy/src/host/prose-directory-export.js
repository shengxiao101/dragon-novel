import { closeSync, fstatSync, openSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureSafeRoot, resolveProjectPathWithin } from '../lib/paths.js'
import { inspectProject, listCommittedChapters, parseFrontmatter } from './project-service.js'
import { selectChapters, stripFrontmatter } from './prose-export.js'

const fail = (code, reason) => ({ ok: false, code, reason })
const keyOf = c => Number.isInteger(c.number) ? `${c.volume}:${c.number}` : c.fileName
const visible = text => Array.from(String(text ?? '').replace(/\s/gu, '')).length
const cleanName = name => String(name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 64) || '正文'

/** Freeze an export on the host. Never resume a job or send a model request. */
export function buildDirectoryExport(root, input, snapshot = {}) {
  if (!['markdown', 'text'].includes(input.format)) throw Error('请选择 Markdown 或 TXT 格式。')
  if (!['work', 'volume', 'chapter', 'range'].includes(input.scope)) throw Error('请选择有效的导出范围。')
  if (input.scope !== 'work' && !/^volume-\d{2}$/.test(input.volume ?? '')) throw Error('请选择有效的卷。')
  if (input.scope === 'chapter' && (!Number.isInteger(input.number) || input.number < 1)) throw Error('请选择有效的章节。')
  if (input.scope === 'range' && (!Number.isSafeInteger(input.from) || !Number.isSafeInteger(input.to) || input.from < 1 || input.to < input.from)) throw Error('请输入有效的起止章节：章号须为正整数，结束章节不能小于起始章节。')
  const chapters = new Map()
  for (const c of listCommittedChapters(root)) {
    const path = resolveProjectPathWithin(root, `main/${c.fileName}`, 'read')
    if (!path.ok) throw Error(path.reason)
    const raw=readFileSync(path.absolute,'utf8'),meta=parseFrontmatter(raw)
    if(meta.status==='draft'&&input.includeDrafts!==true)continue
    const declared=Number(meta.chapter),number=Number.isInteger(declared)&&declared>0?declared:c.declaredNumber??c.number
    const chapter={...c,number,volume:c.volume||'volume-01',text:stripFrontmatter(raw),draft:meta.status==='draft'}
    if(input.scope!=='work'&&chapter.volume!==input.volume)continue
    if(input.scope==='chapter'&&chapter.number!==input.number)continue
    if(input.scope==='range'&&(!Number.isInteger(chapter.number)||chapter.number<input.from||chapter.number>input.to))continue
    if(chapters.has(keyOf(chapter)))throw Error(`同一卷第 ${number} 章有多个正文文件，请整理后导出。`)
    chapters.set(keyOf(chapter),chapter)
  }
  if (input.includeDrafts === true) {
    // The latest prose task in each volume is the visible candidate branch.
    // Older tasks and incomplete responses must never overwrite a complete version.
    const latest = new Map()
    for (const job of snapshot.jobs ?? []) if (job.kind === 'prose') latest.set(job.volume, job)
    for (const job of latest.values()) for (const c of job.chapters ?? []) {
      if (c.adopted || c.state !== 'completed' || !c.generated || c.selectedVersion && c.selectedVersion.complete !== true) continue
      const text = c.selectedVersion?.complete ? c.selectedVersion.text : c.text
      if (!visible(text)) continue
      chapters.set(keyOf({ ...c, volume: job.volume }), { ...c, volume: job.volume, text, draft: true })
    }
    for (const c of snapshot.drafts ?? []) if (visible(c.text)) chapters.set(keyOf(c), { ...c, draft: true })
  }
  const selection = selectChapters([...chapters.values()], input.scope === 'chapter'
    ? { scope: 'range', volume: input.volume, from: input.number, to: input.number } : input)
  if (!selection.ok) throw Error(input.includeDrafts ? '所选范围没有可导出的已保存正文或完整生成稿。' : selection.reason)
  const title = inspectProject(root).title || basename(root)
  const md = input.format === 'markdown', parts = [md ? `# ${title}` : title]
  let volume = null, characters = 0
  for (const c of selection.selected) {
    if (c.volume !== volume) {
      volume = c.volume
      const label = snapshot.project?.volumes?.find(v => v.id === volume)?.title || `第${Number(volume?.split('-')[1]) || 1}卷`
      parts.push(md ? `## ${label}` : label)
    }
    let body = c.text.trim()
    if (!visible(body)) throw Error(`第 ${c.number ?? '?'} 章正文为空，未生成导出文件。`)
    const heading = /^#{1,6}[ \t]+([^\r\n]+)\r?\n?/.exec(body)
    const chapterTitle = heading?.[1] || (c.number ? `第${c.number}章${c.title ? ` ${c.title}` : ''}` : c.title || '未命名章节')
    if (heading) body = body.slice(heading[0].length).trimStart()
    parts.push(`${md ? '### ' : ''}${chapterTitle}\n\n${md ? body : body.replace(/^#{1,6}[ \t]+/gm, '')}`)
    characters += visible(c.text)
  }
  const suffix = input.scope === 'work' ? '全书' : input.scope === 'volume' ? input.volume : input.scope === 'range' ? `${input.volume}-第${input.from}-${input.to}章` : `${input.volume}-第${input.number}章`
  return { text: `${parts.join('\n\n')}\n`, fileBase: cleanName(`${title}-${suffix}`), format: input.format,
    chapters: selection.selected.length, drafts: selection.selected.filter(c => c.draft).length, characters }
}

/** Destination comes exclusively from the native picker, never from a request path. */
export function createProseDirectoryExporter({ picker, getBinding, snapshot }) {
  const pending = new Map()
  return {
    async export(root, input, session) {
      if (!session) return fail('EXPORT_SESSION_REQUIRED', '导出需要有效的当前会话。')
      if (pending.has(session)) return fail('EXPORT_RUNNING', '正文导出已在进行，请完成当前文件夹选择。')
      const controller = new AbortController()
      pending.set(session, controller)
      try {
        const cap = picker()
        if (cap?.kind !== 'native') return fail('EXPORT_PICKER_UNAVAILABLE', '当前宿主未提供系统文件夹选择器，请在桌面版 DSH 中导出。')
        const document = buildDirectoryExport(root, input, snapshot(root))
        const selected = await cap.pick(controller.signal)
        if (!selected || controller.signal.aborted) return { ok: true, cancelled: true }
        if (getBinding(session) !== root) return fail('EXPORT_WORK_CHANGED', '当前作品已切换，请重新导出。')
        const directory = realpathSync.native(ensureSafeRoot(selected)), before = statSync(directory)
        if (!before.isDirectory()) throw Error('所选位置不是文件夹。')
        const extension = document.format === 'markdown' ? 'md' : 'txt'
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-')
        const fileName = `${document.fileBase}-${stamp}-${randomUUID().slice(0, 8)}.${extension}`
        const path = join(directory, fileName)
        // Recheck the directory and create a new file exclusively; never overwrite.
        ensureSafeRoot(directory)
        const after = statSync(directory)
        if (before.dev !== after.dev || before.ino !== after.ino) throw Error('所选文件夹已变化，请重新选择。')
        let fd
        try {
          fd = openSync(path, 'wx', 0o600)
          if (!fstatSync(fd).isFile()) throw Error('无法创建导出文件。')
          writeFileSync(fd, document.text, 'utf8')
        } finally { if (fd !== undefined) closeSync(fd) }
        return { ok: true, path, directory, fileName, format: document.format, chapters: document.chapters,
          drafts: document.drafts, characters: document.characters }
      } catch (error) { return fail('PROSE_EXPORT_FAILED', `正文导出失败：${error.message ?? error}`) }
      finally { if (pending.get(session) === controller) pending.delete(session) }
    },
    dispose() { for (const controller of pending.values()) controller.abort(); pending.clear() },
  }
}
