import {t} from '../../../shared/language.mjs'
import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import {
  Focus,
  Eye,
  Save,
  RotateCcw,
  Sparkles,
  Pause,
  Play,
  X,
  Info,
  ShieldCheck,
  ScrollText,
} from 'lucide-react'
import { Button } from './Controls'
import { request } from './api'
import { LiveProseEditor } from './LiveProseEditor'
import { ChapterTree } from './ChapterTree'
import { useDraftBuffer } from './useDraftBuffer'
import { scopeKey } from './useWorkspace'
import { integerInRange, numberDraft, type NumberDraft } from './number-input'
import { preparationStages } from './preparation-navigation.mjs'
import { statuses } from './workspace-labels'
export function ProseRoom({
  projectId,
  snapshot,
  volume,
  action,
  busy,
  assistant,
  project,
  setModal,
  notify,
  run,
  refresh,
  openAudit,
  startAt,
}: any) {
  const [number, setNumber] = useState<number>(() => startAt ?? 1),
    [text, setText] = useState(''),
    [source, setSource] = useState<any>(null),
    [instructions, setInstructions] = useState(''),
    [target, setTarget] = useState<NumberDraft>(2500),
    [amount, setAmount] = useState<NumberDraft>(1),
    [dirty, setDirty] = useState(false),
    [focus, setFocus] = useState(false),
    [chapterLoading, setChapterLoading] = useState(true)
  const [chapterReadFailed, setChapterReadFailed] = useState(false),
    [readAttempt, setReadAttempt] = useState(0)
  const chapterUnavailable = chapterLoading || chapterReadFailed
  const bufferKey = `dragon:editor:${projectId}:${volume}:${number}`
  const selected = useRef(bufferKey),
    loadedKey = useRef(''),
    settledKey = useRef(''),
    dirtyRef = useRef(false),
    editSequence = useRef(0),
    readSequence = useRef(0),
    savingKeys = useRef(new Set<string>())
  selected.current = bufferKey
  const draft = useDraftBuffer(bufferKey)
  const entries = useMemo(
    () =>
      new Map<number, any>(snapshot.prose.filter((p: any) => p.volume === volume).map((p: any) => [p.number, p])),
    [snapshot.prose, volume],
  )
  const recordVersion = entries.get(number)?.version ?? null
  const select = useCallback(
    (n: number) => {
      if (n === number) return true
      if (dirtyRef.current && !window.confirm(t('本章有未保存修改，确认切换章节？'))) return false
      setNumber(n)
      return true
    },
    [number],
  )
  const deletionVersion = snapshot.proseDeletionVersion ?? null,
    deletionSeen = useRef(deletionVersion)
  // Navigation updates the selected volume before its workspace read resolves.
  // Never expose commands from another volume or a selected historical task.
  const currentScope = scopeKey(snapshot.viewScope) === scopeKey({ volume, kind: 'prose' })
  const job = currentScope && snapshot.job?.kind === 'prose' && snapshot.job.volume === volume &&
    !snapshot.job.proseDeleted ? snapshot.job : null,
    jobChapter = job?.chapters?.find((c: any) => c.number === number),
    isRunning = job?.state === 'running'
  // Canonical reads and task previews share one owner. Separate effects could
  // invalidate each other's sequence, then both discard their only response
  // when the selected task/candidate changed, leaving the editor loading forever.
  useEffect(() => {
    draft.flush()
    const changed = loadedKey.current !== bufferKey
    const deletionChanged = deletionSeen.current !== deletionVersion
    deletionSeen.current = deletionVersion
    if (
      !changed &&
      settledKey.current === bufferKey &&
      dirtyRef.current &&
      !deletionChanged &&
      ((source?.version ?? null) === recordVersion || savingKeys.current.has(bufferKey))
    )
      return
    setChapterReadFailed(false)
    loadedKey.current = bufferKey
    let retained: any = null
    if (changed || deletionChanged || (dirtyRef.current && settledKey.current !== bufferKey))
      try {
        retained = JSON.parse(localStorage.getItem(bufferKey) ?? 'null')
      } catch {}
    if (changed) {
      setText('')
      setDirty(!!retained)
      dirtyRef.current = !!retained
      setSource(
        retained ? { version: retained.version, deletionVersion: retained.deletionVersion ?? null } : null,
      )
      editSequence.current++
    }
    if (
      changed ||
      deletionChanged ||
      settledKey.current !== bufferKey ||
      (source?.version ?? null) !== recordVersion
    ) {
      settledKey.current = ''
      setChapterLoading(true)
    }
    const sequence = ++readSequence.current
    let active = true
    request('chapter.read', { projectId, volume, number })
      .then((result) => {
        if (!active || selected.current !== bufferKey || sequence !== readSequence.current) return
        const base = retained ?? source,
          stale =
            dirtyRef.current &&
            base &&
            ((base.version ?? null) !== (result.version ?? null) ||
              (base.deletionVersion ?? null) !== (result.deletionVersion ?? null))
        // Also clear a no-op draft left by older versions after undoing an edit.
        if (stale || (retained && retained.text === result.text)) {
          draft.reset()
          localStorage.removeItem(bufferKey)
          retained = null
          dirtyRef.current = false
          setDirty(false)
          editSequence.current++
          if (stale) notify(t('已自动读取最新正文'))
        }
        // Keep the persisted chapter as the baseline even when showing a local
        // edit or the partial output of an interrupted attempt.
        setSource(result)
        if (!dirtyRef.current) {
          const preview =
            !isRunning &&
            jobChapter?.text &&
            !jobChapter.adopted &&
            recordVersion === (jobChapter.targetVersion ?? null) &&
            (result.version ?? null) === (jobChapter.targetVersion ?? null)
          setText(preview ? jobChapter.text : (result.text ?? ''))
        } else if (retained) setText(retained.text ?? '')
        settledKey.current = bufferKey
        setChapterLoading(false)
      })
      .catch(() => {
        if (active && selected.current === bufferKey && sequence === readSequence.current) {
          settledKey.current = ''
          setChapterLoading(false)
          setChapterReadFailed(true)
        }
      })
    return () => {
      active = false
    }
  }, [
    bufferKey,
    recordVersion,
    deletionVersion,
    job?.id,
    isRunning,
    jobChapter?.adopted,
    jobChapter?.targetVersion,
    isRunning ? null : jobChapter?.version,
    isRunning ? null : jobChapter?.text,
    readAttempt,
  ])
  const size = snapshot.volumes.find((v: any) => v.id === volume)?.chapterCount ?? 15
  const limit = Math.min(100, size - number + 1)
  const frozenTarget = isRunning ? Number(job?.targetLength) || target : target,
    frozenAmount = isRunning ? job?.chapters?.length || amount : amount,
    policy = snapshot.validationPolicy ?? {},
    calls = 1 + (policy.chapterOutline ? 1 : 0) + (policy.rounds ?? 1)
  const available = integerInRange(amount, 1, limit)
  const validWritingAmounts = integerInRange(target, 100, 30000) && available
  const activeChapter = job?.chapters?.find((c: any) => !c.adopted)?.number
  const from = isRunning ? (job.chapters?.[0]?.number ?? number) : number
  const end = from + Number(frozenAmount) - 1
  const overwritten =
    available && !isRunning ? [...entries.keys()].filter((n) => n >= number && n <= end).length : 0
  const label = isRunning
    ? t('龙娘正在创作…')
    : Number(amount) > 1
      ? t('开始创作 ') + amount + t(' 章')
      : source?.text
        ? t('重新创作这一章')
        : t('开始创作这一章')
  const save = () => {
    draft.flush()
    const key = bufferKey,
      sequence = editSequence.current,
      savedText = text,
      expectedVersion = source?.version ?? null
    return run(async () => {
      savingKeys.current.add(key)
      const reload = async (item: any) => {
        draft.reset()
        localStorage.removeItem(key)
        if (selected.current === key) {
          readSequence.current++
          editSequence.current++
          setText(item.text ?? '')
          setSource(item)
          setDirty(false)
          dirtyRef.current = false
          setChapterLoading(false)
          setChapterReadFailed(false)
        }
        await refresh()
        notify(t('已自动读取最新正文'))
      }
      try {
        const result = await request('chapter.save', {
          projectId,
          volume,
          number,
          text: savedText,
          expectedVersion,
          deletionVersion: source?.deletionVersion ?? null,
          reloadOnConflict: true,
        })
        const item =
          result.reloaded && result.chapter
            ? result.chapter
            : await request('chapter.read', { projectId, volume, number })
        if (result.reloaded || item.text !== savedText) {
          await reload(item)
          return result
        }
        if (selected.current === key) draft.flush()
        let retained: any = null
        try {
          retained = JSON.parse(localStorage.getItem(key) ?? 'null')
        } catch {}
        if (retained?.text === savedText && retained?.version === expectedVersion) localStorage.removeItem(key)
        if (retained && retained.text !== savedText && retained.version === expectedVersion) {
          try {
            localStorage.setItem(
              key,
              JSON.stringify({
                ...retained,
                version: item.version ?? null,
                deletionVersion: item.deletionVersion ?? null,
              }),
            )
          } catch {
            notify(t('本地暂存失败，请手动保存正文'))
          }
        }
        if (selected.current === key) {
          setSource(item)
          if (editSequence.current === sequence) {
            draft.reset()
            setText(item.text)
            setDirty(false)
            dirtyRef.current = false
          }
        }
        await refresh()
        notify(result.buffer ? t('正文已保存为本地草稿，准备完成后可正式采纳') : t('正文已保存'))
        return result
      } catch (error) {
        // Older bridges may still deliver a version conflict as an exception.
        if (/正文版本|编辑缓冲版本|本章曾被删除/.test((error as Error).message)) {
          await reload(await request('chapter.read', { projectId, volume, number }))
          return null
        }
        throw error
      } finally {
        savingKeys.current.delete(key)
      }
    })
  }

  const ready =
    currentScope && snapshot.workflowGate?.id === volume && snapshot.workflowGate.preparationComplete === true
  const titles = currentScope ? snapshot.chapterTitles : undefined
  const hasDraft = (targets: number[]) => {
    for (const n of targets) {
      const record = entries.get(n)
      if (record?.buffer || (n === number && (dirtyRef.current || source?.buffer))) {
        notify(`第 ${n} 章有本地修改，请先保存正文`)
        return true
      }
      // Drafts on other chapters can still be in renderer storage after navigation.
      let retained
      try {
        retained = JSON.parse(localStorage.getItem(`dragon:editor:${projectId}:${volume}:${n}`) ?? 'null')
      } catch {
        continue
      }
      if (retained?.text?.trim?.() && (retained.version ?? null) === (record?.version ?? null)) {
        notify(`第 ${n} 章有未保存的修改，请先保存正文`)
        return true
      }
    }
    return false
  }
  const resume = () => {
    if (hasDraft(job.chapters.filter((c: any) => !c.adopted).map((c: any) => c.number))) return
    action({ action: 'resume', jobId: job.id })
  }
  const start = () => {
    if (!ready || !validWritingAmounts || isRunning || chapterUnavailable) return
    if (hasDraft(Array.from({ length: Number(amount) }, (_, i) => number + i))) return
    action({
      action: 'start',
      kind: 'prose',
      volume,
      start: number,
      count: amount,
      targetLength: target,
      instructions,
      ...(overwritten || source?.text ? { regenerate: true } : {}),
    })
  }
  return (
    <div className={`writing-layout ${focus ? 'focus-mode' : ''} ${!assistant ? 'no-assistant' : ''}`}>
      <ChapterTree
        size={size}
        entries={entries}
        titles={titles}
        number={number}
        onSelect={select}
        active={isRunning ? activeChapter : undefined}
        failed={job?.state === 'failed' ? activeChapter : undefined}
      />
      <section className="editor-panel">
        <div className="editor-toolbar">
          <div>
            <span className={dirty ? 'badge editor-dirty' : 'badge'}>{t("第 {0} 章", number)}</span>
            {chapterReadFailed ? (
              <Button onClick={() => setReadAttempt((attempt) => attempt + 1)}>
                <RotateCcw size={13} />
                {t("重新读取正文")}
              </Button>
            ) : (
              <span className="hint">
                {chapterLoading ? t("正在读取正文…") : dirty ? t("有未保存的修改") : t("你的文字，妥善保存")}
              </span>
            )}
          </div>
          <div className="button-row">
            <Button disabled={!job} onClick={() => openAudit({ jobId: job.id, number })}>
              <Eye size={14} />
              {t("查看提示词拼接")}
            </Button>
            <button className="icon-button" title={t("专注模式")} onClick={() => setFocus(!focus)}>
              <Focus size={17} />
            </button>
            <Button disabled={busy || chapterUnavailable || !text.trim() || isRunning} onClick={save}>
              <Save size={14} />
              {t("保存正文")}
            </Button>
          </div>
        </div>
        <LiveProseEditor
          projectId={projectId}
          volume={volume}
          number={number}
          job={job}
          chapter={jobChapter}
          activeChapter={activeChapter}
          title={titles?.[number - 1]}
          sourceVersion={source?.version ?? null}
          recordVersion={recordVersion}
          text={text}
          dirty={dirty}
          loading={chapterUnavailable}
          target={frozenTarget}
          onChange={(value: string) => {
            setText(value)
            editSequence.current++
            // An in-flight save may establish a new baseline before the next read.
            const modified = savingKeys.current.has(bufferKey) || value !== (source?.text ?? '')
            setDirty(modified)
            dirtyRef.current = modified
            if (modified) draft.write(value, source)
            else {
              draft.reset()
              localStorage.removeItem(bufferKey)
            }
          }}
        />
      </section>
      {assistant && !focus && (
        <aside className="writing-controls">
          <div className="writing-form">
            <div className="mini-assistant">
              <div className="avatar-small">
                <img src="./dragon-muse.png" alt="" />
              </div>
              <h3>{t("这一次，写些什么？")}</h3>
              <Sparkles size={16} />
            </div>
            <label className="field direction-field">
              <span>{t("本轮创作要求")}</span>
              <textarea
                rows={4}
                value={instructions}
                disabled={isRunning}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder={t("想推进的情节，或脑海中的一个画面…")}
              />
            </label>
            <div className="two-fields">
              <label className="field">
                <span>{t("目标字数")}</span>
                <input
                  type="number"
                  min={100}
                  max={30000}
                  step={100}
                  disabled={isRunning}
                  value={frozenTarget}
                  onChange={(e) => setTarget(numberDraft(e.target.value))}
                />
              </label>
              <label className="field">
                <span>{t("连续章节")}</span>
                <input
                  type="number"
                  min={1}
                  max={isRunning ? 100 : limit}
                  disabled={isRunning}
                  value={frozenAmount}
                  onChange={(e) => setAmount(numberDraft(e.target.value))}
                />
              </label>
            </div>
            <div className="policy-summary">
              <span>
                <ScrollText size={13} />
                {policy.chapterOutline ? t("含章纲") : t("无章纲")}
              </span>
              <span>
                <ShieldCheck size={13} />
                {policy.rounds === 0 ? t("不校验") : t('校验 ') + (policy.rounds ?? 1) + t(' 轮')}
              </span>
              <button
                className="info-trigger"
                aria-label={t("查看请求与重试设置")}
                onClick={() =>
                  notify(
                    t('每章计划 ') +
                      calls +
                      t(' 次请求。') +
                      (policy.autoRetry === 'until-success'
                        ? t('失败后重试至成功')
                        : policy.autoRetry
                          ? t('失败后重试 ') + policy.autoRetry + t(' 次')
                          : t('失败重试已关闭')) +
                      t('，重试与记忆任务另计。'),
                  )
                }
              >
                <Info size={15} />
              </button>
            </div>
          </div>
          <div className="writing-dock" data-job-state={job?.state}>
            {!isRunning && !validWritingAmounts ? (
              <span className="range-hint">
                {!available ? t('本次可写 1–') + limit + t(' 章') : t("目标字数为 100–30000")}
              </span>
            ) : !currentScope ? (
              <span className="range-hint">{t("正在读取本卷…")}</span>
            ) : !ready && !isRunning ? (
              <span className="range-hint">
                {t("请先完成本卷")} {preparationStages(snapshot.volumes, volume)[0]}—P6
              </span>
            ) : (
              Number(frozenAmount) > 1 && (
                <span className="range-hint">
                  {t("第 {0}–{1} 章",from,end)} {overwritten > 0 ? t(' · 含 ') + overwritten + t(' 章重写') : ''}
                </span>
              )
            )}
            {isRunning ? (
              <>
                <div className="writing-now">
                  <span className="status-dot pulse" />
                  {activeChapter ? t('正在创作第 ') + activeChapter + t(' 章') : t("正在整理本轮创作…")}
                </div>
                <div className="writing-actions">
                  <Button onClick={() => action({ action: 'pause', jobId: job.id })}>
                    <Pause size={14} />
                    {t("暂停")}
                  </Button>
                  <Button onClick={() => action({ action: 'stop', jobId: job.id })}>
                    <X size={14} />
                    {t("停止")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <Button
                  className="full-width"
                  variant="primary"
                  disabled={busy || chapterUnavailable || !validWritingAmounts || !ready}
                  onClick={start}
                >
                  <Sparkles size={16} />
                  {t(label)}
                </Button>
                {job && ['paused', 'failed', 'interrupted'].includes(job.state) && (
                  <div className="resume-row">
                    <span title={job.reason}>{t(statuses[job.state])}</span>
                    <Button disabled={busy} onClick={resume}>
                      <Play size={13} />
                      {t("恢复任务")}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
      )}
    </div>
  )
}
