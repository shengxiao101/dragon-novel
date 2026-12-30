import {t} from '../../../shared/language.mjs'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Sparkles,
  X,
  Check,
  Save,
  RotateCcw,
  StopCircle,
  ChevronRight,
  BookOpen,
  LoaderCircle,
  ArrowLeft,
  Users,
  History,
  Trash2,
} from 'lucide-react'
import { api, request, workflow } from './api'
import { reportError } from './notification-store.mjs'
import { Select } from './Select'
import { PreparationReport } from './PreparationReport'
import { integerInRange } from './number-input'
import { Button, CandidateDetail, Conversion, SourcePicker, SourcePreview } from './CharacterImportPanels'

function read(key: string) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}
function persist(key: string, value: any) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    reportError(Error('本机暂存空间不足，请及时保存候选'))
  }
}
const blank = { mode: 'extract', amount: '', userMap: '', instructions: '', model: '' }
const statusLabels: Record<string, string> = {
  running: '转换中',
  completed: '已完成',
  interrupted: '已中断',
  failed: '待处理',
  paused: '已暂停',
  stopped: '已停止',
  cancelled: '已停止',
}
const emptyCards: any[] = []
function restoreDraft(value: any) {
  // Older local drafts used text areas for these two structured fields.
  const next = { ...value, characterState: { ...value.characterState } }
  for (const key of ['relationships', 'customFields']) {
    if (value[key + 'Json'] === undefined) continue
    try {
      const parsed = JSON.parse(value[key + 'Json'])
      if (
        key === 'relationships'
          ? !Array.isArray(parsed) || parsed.some((r: any) => typeof r?.description !== 'string')
          : !parsed ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed) ||
            Object.values(parsed).some((v) => typeof v !== 'string')
      )
        throw Error()
      next.characterState[key] = parsed
    } catch {
      next.invalidField = key
    }
  }
  return next
}
export function CharacterImport({ projectId, volume, snapshot, onClose, onChanged }: any) {
  const storage = `dragon:character-import:${projectId}:${volume}`
  const alive = useRef(true),
    operation = useRef(false),
    sequence = useRef(0),
    targetEpoch = useRef(0),
    autoReport = useRef('')
  const [busy, setBusy] = useState(false),
    [initialized, setInitialized] = useState(false),
    [loadFailed,setLoadFailed] = useState(false),
    [step, setStep] = useState(1)
  const [sources, setSources] = useState<any[]>([]),
    [source, setSource] = useState<any>(null),
    [review, setReview] = useState<any>(null),
    [includeBook, setIncludeBook] = useState(false),
    [savedBook, setSavedBook] = useState<any>(null)
  const [form, setForm] = useState(blank),
    [profiles, setProfiles] = useState<any[]>([]),
    [note, setNote] = useState('')
  const [state, setState] = useState<any>({ job: null, jobs: [] }),
    [selected, setSelected] = useState(0),
    [checked, setChecked] = useState<number[]>([])
  const [reportOpen, setReportOpen] = useState(false),
    [confirm, setConfirm] = useState(''),
    [loadingTarget, setLoadingTarget] = useState(false)
  const [edits, setEdits] = useState<Record<string, any>>({}),
    [links, setLinks] = useState<Record<string, any>>({})
  const sourceId = source?.id ?? '',
    job = state.job,
    jobId = job?.id,
    running = job?.state === 'running',
    cards: any[] = job?.candidates?.cards ?? emptyCards
  const characters = snapshot.cards.filter((c: any) => c.type === 'character'),
    vol = snapshot.volumes.find((v: any) => v.id === volume),
    count = vol?.chapterCount ?? 15
  const defaultEntry = Math.min(
    count,
    Math.max(0, ...snapshot.prose.filter((p: any) => p.volume === volume).map((p: any) => p.number)) + 1,
  )
  const pending = cards.flatMap((c, i) => (c.adoptedId || c.discarded ? [] : [i]))
  const available = cards.flatMap((c, i) => (c.discarded ? [] : [i]))
  const current = available.includes(selected) ? selected : (pending[0] ?? available[0] ?? 0)
  const keyFor = (i: number) => storage + ':draft:' + jobId + ':' + i
  const cached = useMemo(
    () =>
      cards.map((c, i) => {
        const key = keyFor(i),
          saved = read(key)
        return {
          draft: !c.adoptedId && saved?.baseVersion === c.editVersion ? restoreDraft(saved.value) : null,
          resolution: read(key + ':resolution'),
        }
      }),
    [cards, jobId, storage],
  )
  const edited = (i: number) => {
    const key = keyFor(i)
    const value = key in edits ? edits[key] : cached[i]?.draft
    return value && value.version === cards[i]?.editVersion ? value : null
  }
  const card = cards[current],
    dirty = !!edited(current) && !card.adoptedId
  const draft =
    card && !card.discarded && !running
      ? dirty
        ? edited(current)
        : { ...card, version: card.editVersion }
      : null
  const resolutionAt = (i: number) => ({
    match: '',
    entry: defaultEntry,
    fields: [],
    ...(links[keyFor(i)] ?? cached[i]?.resolution),
  })
  const resolution = resolutionAt(current)
  const selections = checked.filter((i) => pending.includes(i))
  const remember = (patch: any) => {
    const key = keyFor(current),
      next = { ...resolution, ...patch }
    setLinks((prev) => ({ ...prev, [key]: next }))
    const { target, ...saved } = next
    persist(key + ':resolution', saved)
  }
  const edit = (patch: any) => {
    const key = keyFor(current),
      next = { ...draft, ...patch }
    setEdits((prev) => ({ ...prev, [key]: next }))
    persist(key, { baseVersion: next.version, value: next })
    setNote('')
  }
  const clearDraft = () => {
    const key = keyFor(current)
    setEdits((prev) => ({ ...prev, [key]: null }))
    persist(key, null)
  }
  const perform = async (fn: () => Promise<any>) => {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setNote('')
    setConfirm('')
    try {
      return await fn()
    } catch (error) {
      if (alive.current) reportError(error)
    } finally {
      operation.current = false
      if (alive.current) setBusy(false)
    }
  }
  const loadJob = async (id = jobId) => {
    const ticket = ++sequence.current
    const result = await request('characters.import-state', { projectId, volume, jobId: id })
    if (alive.current && ticket === sequence.current) setState(result)
    return result
  }
  const fetchSource = (id: string) => request('characters.source', { projectId, sourceId: id })
  const getForm = (id: string, options = profiles) => {
    const last = read(storage),
      saved = read(storage + ':form:' + id) ?? (last?.sourceId === id ? last : null)
    return {
      mode: saved?.mode === 'adapt' ? 'adapt' : 'extract',
      amount: String(saved?.amount ?? ''),
      userMap: saved?.userMap ?? '',
      instructions: saved?.instructions ?? '',
      model: options.some((p: any) => p.id === saved?.model) ? saved.model : '',
    }
  }
  const selectSource = (value: any, options = profiles) => {
    setReview(null)
    setSource(value)
    setForm(getForm(value.id, options))
    setIncludeBook(false)
  }
  useEffect(() => {
    alive.current = true
    let cancelled=false
    queueMicrotask(()=>{
    if(cancelled)return
    void perform(async () => {
      setLoadFailed(false)
      const saved = read(storage)
      const [list, settings, status] = await Promise.all([
        request('characters.sources', { projectId }),
        request('settings.read'),
        loadJob(saved?.jobId),
      ])
      if (cancelled||!alive.current) return
      setSources(list.sources)
      setProfiles(settings.profiles ?? [])
      const task = status.job,
        restore = task && (task.state === 'running' || saved?.step === 3 || !saved?.step)
      const id = restore ? task.sourceId : saved?.sourceId
      const first = list.sources.find((s: any) => s.sourceId === id) ?? list.sources.at(-1)
      if (restore) {
        setSelected(saved?.jobId === task.id ? (saved.selected ?? 0) : 0)
        setStep(3)
      }
      if (first && (!restore || first.sourceId === id))
        selectSource(await fetchSource(first.sourceId), settings.profiles ?? [])
      if (!restore && first && saved?.step === 2) setStep(2)
      if (!cancelled&&alive.current) setInitialized(true)
      return true
    }).then(ok=>{if(!ok&&!cancelled&&alive.current)setLoadFailed(true)})
    })
    return () => {
      cancelled=true
      alive.current = false
      targetEpoch.current++
    }
  }, [storage])
  useEffect(() => {
    if (!initialized) return
    persist(storage, { sourceId, jobId, step, selected: current })
    if (sourceId) persist(storage + ':form:' + sourceId, form)
  }, [initialized, storage, sourceId, jobId, step, current, form])
  useEffect(() => {
    if (!running) return
    let cancelled = false,
      timer: number
    const poll = async () => {
      if (cancelled) return
      if (!operation.current)
        try {
          await loadJob()
        } catch (error) {
          reportError(error)
        }
      if (!cancelled) timer = window.setTimeout(poll, 1200)
    }
    timer = window.setTimeout(poll, 800)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [running, jobId])
  useEffect(() => {
    setChecked(pending)
  }, [jobId, running])
  useEffect(() => {
    setConfirm('')
  }, [jobId, current, step])
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||event.isComposing||
        event.defaultPrevented ||
        operation.current ||
        document.querySelector('[data-dragon-select-content]')
      )
        return
      if (confirm) setConfirm('')
      else if (reportOpen) setReportOpen(false)
      else onClose()
    }
    document.addEventListener('keydown', close)
    return () => document.removeEventListener('keydown', close)
  }, [onClose, reportOpen, confirm])
  const readTarget = async (id: string) => {
    const chosen = await request('card.read', { projectId, cardId: id })
    if (!chosen?.characterId) throw Error('关联人物已不存在，请重新选择')
    const current = characters.find((c: any) => c.characterId === chosen.characterId && c.volume === volume)
    return current && current.id !== id
      ? await request('card.read', { projectId, cardId: current.id })
      : chosen.volume === volume
        ? chosen
        : null
  }
  const chooseMatch = async (id: string, restore = false) => {
    setNote('')
    const ticket = ++targetEpoch.current
    setLoadingTarget(!!id)
    if (!restore) remember({ match: id, fields: [], target: undefined, targetVersion: undefined })
    if (!id) return
    try {
      const target = await readTarget(id)
      if (!alive.current || ticket !== targetEpoch.current) return
      const changed = restore && resolution.targetVersion && resolution.targetVersion !== target?.version
      remember({
        match: id,
        target,
        targetVersion: target?.version,
        fields: restore && !changed ? resolution.fields : [],
      })
      if (changed) setNote('关联资料已更新，请重新选择合并字段。')
    } catch (error) {
      if (alive.current && ticket === targetEpoch.current) reportError(error)
    } finally {
      if (alive.current && ticket === targetEpoch.current) setLoadingTarget(false)
    }
  }
  useEffect(() => {
    setLoadingTarget(false)
    if (step === 3 && draft && !draft.adoptedId && resolution.match) void chooseMatch(resolution.match, true)
    return () => {
      targetEpoch.current++
    }
  }, [jobId, current, step, running, card?.adoptedId])
  const chooseFile = () =>
    perform(async () => {
      const file = await api.openFile('character')
      if (!file || !alive.current) return
      const value = await request('characters.import-preview', { projectId, ...file })
      setReview({ ...value, art: file.base64 ? 'data:image/png;base64,' + file.base64 : null })
      setIncludeBook(false)
      setStep(1)
    })
  const saveSource = () =>
    perform(async () => {
      const value = await request('characters.import-confirm', {
        projectId,
        reviewId: review.reviewId,
        includeWorldbook: includeBook,
      })
      const list = await request('characters.sources', { projectId })
      setSources(list.sources)
      selectSource({
        id: value.sourceId,
        name: value.source.name,
        sourcePreview: review.sourcePreview,
        text: review.textPreview,
      })
      setSavedBook(value.worldbook ? { ...value.worldbook, sourceId: value.sourceId } : null)
      setStep(2)
      setNote(value.reused ? '已复用相同角色资料。' : '来源已保存。')
    })
  const bind = () =>
    perform(async () => {
      await request('worldbooks.bind', { projectId, bookId: savedBook.bookId, enabled: true })
      setSavedBook(null)
      setNote('内嵌世界书已绑定本作品。')
    })
  const readSource = (id: string) =>
    perform(async () => {
      if (id) selectSource(await fetchSource(id))
    })
  const history = (id: string) =>
    perform(async () => {
      const item = state.jobs.find((j: any) => j.id === id)
      if (!item) return
      const value = await fetchSource(item.sourceId)
      const result = await loadJob(id)
      if (!result.job) throw Error('该任务已不存在')
      selectSource(value)
      setSelected(0)
      setStep(3)
    })
  const start = () =>
    perform(async () => {
      const { mode, model, amount, userMap, instructions } = form
      const result = await workflow(projectId, {
        action: 'start',
        kind: 'preparation',
        phase: 'P2',
        volume,
        sourceId,
        mode,
        ...(mode === 'adapt' && amount !== '' ? { candidateCount: Number(amount) } : {}),
        userMap,
        instructions,
        ...(model ? { connectionId: model } : {}),
      })
      setSelected(0)
      await loadJob(result.job.id)
      setStep(3)
    })
  const taskAction = (action: string, version?: string) =>
    perform(async () => {
      const improve = action === 'improve-candidates'
      if (improve) autoReport.current = jobId
      try {
        await workflow(projectId, { action, jobId, expectedVersion: version })
        await loadJob()
        setReportOpen(false)
      } catch (error) {
        autoReport.current = ''
        throw error
      }
    })
  useEffect(() => {
    if (jobId && jobId === autoReport.current && !running && !busy) {
      autoReport.current = ''
      if (['failed', 'completed'].includes(job.state)) setReportOpen(true)
    }
  }, [jobId, running, busy])

  const saveDraft = () =>
    perform(async () => {
      const { title, content, characterState, characterAuthorNotes, characterPlan, extras } = draft
      if (!title.trim()) throw Error('请填写候选名称')
      if (draft.invalidField) throw Error('旧草稿含无效的结构化资料，请重新读取候选后编辑')
      const next = { ...characterState, name: title.trim() }
      if (extras) {
        const names = extras.map(([name]: string[]) => name.trim())
        if (names.some((name: string) => !name) || new Set(names).size !== names.length)
          throw Error('其他资料的名称不能为空或重复')
        next.customFields = Object.fromEntries(extras.map((row: string[], i: number) => [names[i], row[1]]))
      }
      for (const field of ['aliases', 'knowledge', 'resources', 'abilities'])
        if (next[field]) next[field] = next[field].filter((x: string) => x.trim())
      await workflow(projectId, {
        action: 'edit-candidate',
        jobId,
        index: current,
        expectedVersion: draft.version,
        card: {
          title: title.trim(),
          content,
          character: { state: next, plan: characterPlan, authorNotes: characterAuthorNotes },
        },
      })
      await loadJob()
      clearDraft()
      setNote('候选已保存，尚未采纳。')
    })
  const discard = () =>
    perform(async () => {
      await workflow(projectId, {
        action: 'delete-candidate',
        jobId,
        index: current,
        expectedVersion: draft.version,
      })
      clearDraft()
      persist(keyFor(current) + ':resolution', null)
      setSelected(pending.find((i) => i !== current) ?? 0)
      await loadJob()
    })
  const issue = (i: number) => {
    const c = cards[i],
      r = resolutionAt(i)
    if (edited(i)) return '请先保存候选修改'
    if (!integerInRange(r.entry, 1, count)) return '请填写本卷内的生效章节'
    if (r.match && r.target === undefined) return '请打开候选核对关联角色'
    if (r.match && r.target && !r.fields.length) return '请选择需要合并的字段'
    if (
      !r.match &&
      characters.some(
        (item: any) =>
          item.title === c.title || (item.sourceId === job.sourceId && item.sourceTitle === c.title),
      )
    )
      return '请关联已有角色或修改姓名'
    return ''
  }
  const adopt = (indices: number[]) =>
    perform(async () => {
      const matches: Record<number, string> = {},
        mergeFields: Record<number, string[]> = {},
        expectedVersions: Record<string, string> = {},
        expectedCandidateVersions: Record<number, string> = {},
        effectiveFroms: Record<number, number> = {}
      for (const i of indices) {
        const problem = issue(i)
        if (problem) {
          setSelected(i)
          setNote(cards[i].title + ' · ' + problem)
          return
        }
        const r = resolutionAt(i)
        if (r.match) matches[i] = r.match
        if (r.target) expectedVersions[r.target.id] = r.target.version
        mergeFields[i] = r.fields
        effectiveFroms[i] = r.entry
        expectedCandidateVersions[i] = cards[i].editVersion
      }
      try {
        const outcome = await workflow(projectId, {
          action: 'adopt-cards',
          jobId,
          indices,
          matches,
          mergeFields,
          expectedVersions,
          expectedCandidateVersions,
          effectiveFroms,
        })
        if (outcome.outcome === 'partial') {
          setNote(`已采纳 ${outcome.progress.completedCount} 张，未完成的候选仍保留。`)
          if (Number.isInteger(outcome.progress.failedIndex)) setSelected(outcome.progress.failedIndex)
        } else setNote(`已采纳 ${indices.length} 张角色卡，正文事实未改变。`)
      } catch (error) {
        if (resolution.match && /版本|变化/.test((error as Error).message))
          await chooseMatch(resolution.match, true)
        throw error
      } finally {
        const [result] = await Promise.all([loadJob(), onChanged()])
        const next = result.job?.candidates?.cards ?? []
        setChecked((old) => old.filter((i) => next[i] && !next[i].adoptedId && !next[i].discarded))
        if (next[current]?.adoptedId) {
          const index = next.findIndex((c: any) => !c.adoptedId && !c.discarded)
          if (index >= 0) setSelected(index)
        }
      }
    })
  const changing = busy || running
  const locked =
    changing || pending.some((i) => edited(i)) || cards.some((c) => c.adoptedId || c.authorEdited)
  const amountInvalid =
    form.mode === 'adapt' && form.amount !== '' && !integerInRange(Number(form.amount), 1, 150)
  const hint =
    step === 1
      ? t('保存来源后，可在本作品各卷使用。')
      : step === 2
        ? amountInvalid
          ? t('参考人数请填写 1–150 的整数')
          : t('生成候选后，由你决定是否采纳。')
        : running
          ? t('关闭窗口后，转换会继续。')
          : dirty
            ? t('修改已暂存，请保存后再采纳。')
            : draft && !draft.adoptedId
              ? issue(current) || t('采纳后写入本卷角色档案。')
              : ''
  const sourceName = (id: string) => sources.find((s) => s.sourceId === id)?.characterName || '角色卡'
  const go = (i: number) => {
    setStep(i)
    setNote('')
  }
  return (
    <div className="modal-scrim">
      <section
        className="modal wide character-import-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={t("导入角色卡")}
      >
        {reportOpen ? (
          <PreparationReport
            embedded
            projectId={projectId}
            jobId={jobId}
            refreshKey={job?.state}
            busy={locked}
            onClose={() => setReportOpen(false)}
            onImprove={(v: string) => taskAction('improve-candidates', v)}
            onReparse={(v: string) => taskAction('reparse-candidates', v)}
          />
        ) : (
          <>
            <header>
              <div className="ci-title">
                <h2>{t("导入角色卡")}</h2>
                <span className="badge">{vol?.title}</span>
              </div>
              <nav aria-label={t("角色导入步骤")}>
                {['来源资料', '提取与改编', '审阅与采纳'].map((name, i) => (
                  <button
                    key={name}
                    className={step === i + 1 ? 'active' : ''}
                    aria-current={step === i + 1 ? 'step' : undefined}
                    onClick={() => go(i + 1)}
                    disabled={
                      busy ||
                      running ||
                      (i === 1 && (!source || !!review)) ||
                      (i === 2 && (!job || job.sourceId !== sourceId || !!review))
                    }
                  >
                    <span>{i + 1}</span>
                    {name}
                  </button>
                ))}
              </nav>
              <div className="ci-tools">
                {!!state.jobs.length && (
                  <div className="ci-history">
                    <History size={15} />
                    <Select
                      aria-label={t("已有角色转换任务")}
                      value=""
                      disabled={changing || !!review}
                      onChange={(e) => history(e.target.value)}
                    >
                      <option value="">{t("历史任务")}</option>
                      {[...state.jobs].reverse().map((j) => (
                        <option value={j.id} key={j.id}>
                          {sourceName(j.sourceId)} · {j.mode === 'adapt' ? t("改编") : t("提取")} ·{' '}
                          {statusLabels[j.state] ?? j.state}{' '}
                          {j.startedAt ? new Date(j.startedAt).toLocaleString('zh-CN') : ''}
                        </option>
                      ))}
                    </Select>
                  </div>
                )}
                <button className="icon-button" aria-label={t("关闭导入角色卡")} disabled={busy} onClick={onClose}>
                  <X size={19} />
                </button>
              </div>
            </header>
            <div className="character-import-body">
              {loadFailed ? <div className="ci-empty">{t("读取来源失败，请关闭后重新打开。")}</div> : !initialized ? (
                <div className="ci-empty">
                  <LoaderCircle className="spin" />
                  {t("正在读取来源…")}
                </div>
              ) : step === 1 ? (
                <div className={sources.length || review ? 'ci-split' : 'ci-single'}>
                  {!!(sources.length || review) && (
                    <SourcePicker {...{ sources, review, sourceId, chooseFile, busy }} onPick={readSource} />
                  )}
                  <div className="ci-pane" key={review?.reviewId ?? sourceId}>
                    <SourcePreview {...{ review, source, includeBook, setIncludeBook, busy, chooseFile }} />
                  </div>
                </div>
              ) : step === 2 && source ? (
                <div className="ci-split">
                  <Conversion
                    {...{ source, sources, readSource, characters, profiles, form, busy, bind }}
                    savedBook={savedBook?.sourceId === sourceId ? savedBook : null}
                    update={(patch: any) => setForm((prev) => ({ ...prev, ...patch }))}
                  />
                </div>
              ) : (
                <>
                  <div className="ci-task">
                    <strong>{sourceName(job?.sourceId)}</strong>
                    <span>
                      {job?.mode === 'adapt' ? t("改编") : t("提取")} ·{' '}
                      {running ? t("转换中") : t("{0} 人待采纳", pending.length)}
                    </span>
                    {!running && job?.hasRetainedResult && (
                      <Button disabled={busy} onClick={() => setReportOpen(true)}>
                        <BookOpen size={14} />
                        {t("查看报告")}
                      </Button>
                    )}
                    {!running && job?.state === 'failed' && job?.hasRetainedResult && (
                      <>
                        <Button
                          disabled={locked}
                          onClick={() => taskAction('reparse-candidates', job.version)}
                        >
                          {t("重新检查")}
                        </Button>
                        <Button
                          primary
                          disabled={locked}
                          onClick={() => taskAction('improve-candidates', job.version)}
                        >
                          <Sparkles size={14} />
                          {t("复核并改进")}
                        </Button>
                      </>
                    )}
                    {!running && ['failed', 'interrupted', 'paused'].includes(job?.state) && (
                      <Button
                        disabled={busy || pending.some((i) => edited(i))}
                        onClick={() => taskAction('resume')}
                      >
                        <RotateCcw size={14} />
                        {t("重试未完成转换")}
                      </Button>
                    )}
                  </div>
                  {running ? (
                    <div className="ci-empty">
                      <LoaderCircle className="spin" size={26} />
                      {t("龙娘正在整理人物…")}<small>{t("已收到")} {job.receivedCharacters} {t("字符")}</small>
                    </div>
                  ) : (
                    <>
                      {job?.reason && (
                        <details className="ci-failure">
                          <summary>{job.reason}</summary>
                          {job.preview && <pre className="audit-code">{job.preview}</pre>}
                        </details>
                      )}
                      {!available.length ? (
                        <div className="ci-empty">
                          <Users size={26} />
                          {job?.state === 'completed' ? t("本轮没有可采纳的角色") : t("暂时没有候选")}
                          <Button disabled={busy} onClick={() => go(source ? 2 : 1)}>
                            {t("调整转换要求")}
                          </Button>
                        </div>
                      ) : (
                        <div className="ci-split">
                          <aside className="ci-rail">
                            <label className="ci-caption">
                              {available.length > 1 && (
                                <input
                                  type="checkbox"
                                  aria-label={t("选择全部待采纳候选")}
                                  disabled={busy || !pending.length}
                                  checked={!!pending.length && selections.length === pending.length}
                                  onChange={(e) => setChecked(e.target.checked ? pending : [])}
                                />
                              )}
                              {t("候选人物")} <span>{available.length}</span>
                            </label>
                            <div className="ci-scroll">
                              {available.map((i) => {
                                const c = cards[i]
                                return (
                                  <div
                                    className={`import-candidate-row ${current === i ? 'active' : ''}`}
                                    key={i}
                                  >
                                    {available.length > 1 && (
                                      <input
                                        type="checkbox"
                                        aria-label={t("选择候选 {0}", c.title)}
                                        disabled={!!c.adoptedId || busy}
                                        checked={selections.includes(i)}
                                        onChange={(e) =>
                                          setChecked(
                                            e.target.checked
                                              ? [...selections, i]
                                              : selections.filter((n) => n !== i),
                                          )
                                        }
                                      />
                                    )}
                                    <button
                                      disabled={busy}
                                      onClick={() => {
                                        setSelected(i)
                                        setNote('')
                                      }}
                                    >
                                      <strong>{edited(i)?.title || c.title}</strong>
                                      <small>
                                        {c.adoptedId
                                          ? t("已采纳")
                                          : edited(i)
                                            ? t("修改待保存")
                                            : c.origin === 'adapted'
                                              ? t("改编候选")
                                              : t("来源提取")}
                                      </small>
                                    </button>
                                  </div>
                                )
                              })}
                            </div>
                          </aside>
                          {draft && (
                            <CandidateDetail
                              key={keyFor(current)}
                              {...{
                                draft,
                                edit,
                                resolution,
                                remember,
                                chooseMatch,
                                characters,
                                count,
                                busy,
                                loadingTarget,
                              }}
                              volumes={snapshot.volumes}
                              discussion={job.candidates?.discussion}
                            />
                          )}
                        </div>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
            <footer className="modal-actions">
              {confirm ? (
                <>
                  <span className="ci-alert">
                    {confirm === 'discard' ? t("确定放弃当前候选？") : t("重新读取会丢弃本次未保存的修改。")}
                  </span>
                  <Button onClick={() => setConfirm('')}>{t("取消")}</Button>
                  <Button
                    primary
                    onClick={() =>
                      confirm === 'discard'
                        ? discard()
                        : perform(async () => {
                            await loadJob()
                            clearDraft()
                          })
                    }
                  >
                    {confirm === 'discard' ? t("确认放弃") : t("确认重新读取")}
                  </Button>
                </>
              ) : (
                <>
                  {step === 2 && (
                    <Button disabled={busy} onClick={() => go(1)}>
                      <ArrowLeft size={14} />
                      {t("上一步")}
                    </Button>
                  )}
                  {step === 3 && !running && draft && !draft.adoptedId && (
                    <>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t("放弃候选")}
                        title={t("放弃候选")}
                        disabled={busy}
                        onClick={() => setConfirm('discard')}
                      >
                        <Trash2 size={16} />
                      </button>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label={t("重新读取候选")}
                        title={t("重新读取候选")}
                        disabled={busy}
                        onClick={() => (dirty ? setConfirm('reset') : perform(() => loadJob()))}
                      >
                        <RotateCcw size={16} />
                      </button>
                    </>
                  )}
                  <span className="ci-status" role="status" title={note || hint}>
                    {note || hint}
                  </span>
                  {review && (
                    <Button disabled={busy} onClick={() => setReview(null)}>
                      {t("取消选择")}
                    </Button>
                  )}
                  <Button disabled={busy} onClick={onClose}>
                    {t("关闭")}
                  </Button>
                  {step === 1 &&
                    (review ? (
                      <Button primary disabled={busy} onClick={saveSource}>
                        <Save size={14} />
                        {t("保存来源并继续")}
                      </Button>
                    ) : (
                      source && (
                        <Button primary disabled={busy} onClick={() => go(2)}>
                          {t("继续整理")}
                          <ChevronRight size={14} />
                        </Button>
                      )
                    ))}
                  {step === 2 && (
                    <Button primary disabled={changing || !sourceId || amountInvalid} onClick={start}>
                      <Sparkles size={15} />
                      {form.mode === 'adapt' ? t("让龙娘改编") : t("让龙娘提取")}
                    </Button>
                  )}
                  {step === 3 &&
                    (running ? (
                      <Button disabled={busy} onClick={() => taskAction('stop')}>
                        <StopCircle size={14} />
                        {t("停止转换")}
                      </Button>
                    ) : (
                      <>
                        {draft && !draft.adoptedId && (
                          <Button disabled={busy || !dirty} onClick={saveDraft}>
                            <Save size={14} />
                            {t("保存候选")}
                          </Button>
                        )}
                        {available.length > 1 && pending.length > 0 && (
                          <Button
                            disabled={busy || loadingTarget || !selections.length}
                            onClick={() => adopt(selections)}
                          >
                            {t("采纳所选")} {selections.length}
                          </Button>
                        )}
                        {draft && !draft.adoptedId ? (
                          <Button
                            primary
                            disabled={busy || loadingTarget || !!issue(current)}
                            onClick={() => adopt([current])}
                          >
                            <Check size={14} />
                            {t("采纳当前")}
                          </Button>
                        ) : (
                          <Button primary disabled={busy} onClick={() => go(1)}>
                            {t("继续导入")}
                          </Button>
                        )}
                      </>
                    ))}
                </>
              )}
            </footer>
          </>
        )}
      </section>
    </div>
  )
}
