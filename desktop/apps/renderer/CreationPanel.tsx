import {t} from '../../../shared/language.mjs'
import { Info } from 'lucide-react'
import React, { useEffect, useRef, useState } from 'react'
import {
  Users,
  SlidersHorizontal,
  Sparkles,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Pause,
  RotateCcw,
  ShieldCheck,
  Save,
  NotebookPen,
  LoaderCircle,
  Eye,
  AlertCircle,
  ScrollText,
  StopCircle,
  Heart,
  Wind,
} from 'lucide-react'
import { CharacterPortraitCard } from './CharacterPortraitCard'
import { PreparationReport } from './PreparationReport'
import { Button, Modal, useSingleAction } from './Controls'
import { MarkdownContent } from './Markdown'
import { phases, phaseTypes, statuses } from './workspace-labels'
import { UsageSummary } from './UsageSummary'
export function Assistant({ project, job, active, onSettings, onPrompt }: any) {
  return (
    <aside className="assistant-card">
      <div className="assistant-portrait">
        <span className="assistant-spark">✧</span>
        <img src="./dragon-muse.png" alt={t("龙娘")} />
        <span className="assistant-online">
          <span className="status-dot" />
          {t("你的创作搭档")}
        </span>
      </div>
      <div className="assistant-copy">
        <UsageSummary job={job} />
        <span className="eyebrow">A LITTLE COMPANY</span>
        <h3>{t("故事很长，我陪着你。")}</h3>
        <p>
          {active
            ? t("我正在认真创作。你可以先去整理设定，回来时进度会一直保留。")
            : job?.reason
              ? t("这一步遇到了一点问题，已接收的内容会保留。我们可以复核后继续。")
              : t("「{0}」的世界，正在一点点变得清晰。不着急，我们慢慢把它写好。", project.title)}
        </p>
        {job && (
          <div className="assistant-task">
            <span className={active ? 'status-dot pulse' : 'status-dot'} />
            <span>{t(statuses[job.state] ?? job.state)}</span>
            <small>{job.kind === 'preparation' ? job.phase : t("正文任务")}</small>
          </div>
        )}
        <button className="assistant-link" onClick={onPrompt}>
          <Eye size={15} />
          {t("查看提示词拼接")}
          <ArrowUpRight size={14} />
        </button>
        <button className="assistant-link" onClick={onSettings}>
          <SlidersHorizontal size={15} />
          {t("模型与创作偏好")}
          <ArrowUpRight size={14} />
        </button>
      </div>
      <div className="assistant-footer">
        <Heart size={12} />
        {t("写下去，故事会回答你。")}
      </div>
    </aside>
  )
}
export function CreationPanel({
  projectId,
  snapshot,
  phase,
  volume,
  action:dispatch,
  busy:appBusy,
  openCard,
  openPortrait,
  openCandidate,
  setInspect,
  setModal,
  run,
  ready,
  notify,
}: any) {
  const {once,pending}=useSingleAction()
  const busy=appBusy||pending
  const action=(...args:any[])=>once<any>(()=>dispatch(...args))
  const previewEpoch=useRef(0)
  const repairTarget=useRef<{id:string;number:number;version:string}|null>(null)
  const [reportJob, setReportJob] = useState(''),
    autoReport = useRef('')
  const [instructions, setInstructions] = useState(''),
    [candidateCount, setCandidateCount] = useState(''),
    [preview, setPreview] = useState<any>(null),
    [repairText, setRepairText] = useState<string | null>(null)
  useEffect(() => {
    setPreview(null)
    setInstructions('')
    setRepairText(null)
    setCandidateCount('')
    setReportJob('')
    autoReport.current = ''
  }, [phase, volume, projectId])
  const meta = phases.find((p) => p[0] === phase)!,
    gate = snapshot.workflowGate?.phases?.[phase],
    cards =
      snapshot.cards?.filter((c: any) => c.type === phaseTypes[phase] && (!c.volume || c.volume === volume)) ??
      [],
    job = snapshot.job?.phase === phase && snapshot.job?.volume === volume ? snapshot.job : null,
    running = job?.state === 'running'
  const showPortraits = phase === 'P2' && cards.some((card:any) => snapshot.portraits?.[card.id] || snapshot.portraitJobs?.some((job:any) => job.cardId === card.id && job.state === 'running'))
  const quantityValid =
    phase !== 'P2' ||
    candidateCount === '' ||
    (Number.isInteger(Number(candidateCount)) && Number(candidateCount) >= 1 && Number(candidateCount) <= 150)
  const canGenerate = ready && gate?.allowed === true && gate?.navigationAllowed === true && quantityValid,
    blockedReason = !quantityValid
      ? t('参考人数须为1–150的整数；也可以留空按需生成。')
      : !gate
        ? t('阶段状态暂不可用，请重新打开页面。')
        : snapshot.workflowGate?.unlocked === false
          ? t('前一卷尚未完成，本卷尚未解锁。')
          : t('请先完成前面的准备阶段，再继续创作。')
  const input = {
    kind: 'preparation',
    phase,
    volume,
    blueprintSchemaVersion: 2,
    instructions,
    ...(phase === 'P2'
      ? { mode: 'adapt', ...(candidateCount !== '' ? { candidateCount: Number(candidateCount) } : {}) }
      : {}),
  }
  useEffect(() => {
    setInspect((previous: any) =>
      previous?.mode === 'preview' &&
      previous.scope?.projectId === projectId &&
      previous.scope?.volume === volume &&
      previous.scope?.phase === phase &&
      previous.signature !== JSON.stringify(input)
        ? { ...previous, stale: true }
        : previous,
    )
  }, [projectId, volume, phase, instructions, candidateCount])
  async function reparse(version = job?.chapters?.[0]?.version) {
    const result = await action(
      { action: 'reparse-candidates', jobId: job.id, expectedVersion: version },
      t('保留结果已恢复为候选，未调用模型'),
    )
    if (result) setReportJob('')
  }
  async function improve(version = job?.chapters?.[0]?.version) {
    if (!job || busy || running) return
    autoReport.current = job.id
    setReportJob('')
    const result = await action({ action: 'improve-candidates', jobId: job.id, expectedVersion: version })
    if (!result) autoReport.current = ''
  }
  useEffect(() => {
    if (job?.id === autoReport.current && !running && !busy) {
      autoReport.current = ''
      if (job.state === 'failed') setReportJob(job.id)
    }
  }, [job?.id, job?.state, busy, running])
  React.useLayoutEffect(()=>()=>{previewEpoch.current++},[projectId,phase,volume,instructions,candidateCount])
  async function prepare() {
    const epoch=++previewEpoch.current
    const result = await action({ action: 'preview-task', ...input })
    if (epoch===previewEpoch.current&&result?.preview) {
      setPreview(result.preview)
      setInspect({
        mode: 'preview',
        preview: result.preview,
        jobId: result.preview.jobId,
        payload: input,
        signature: JSON.stringify(input),
        scope: { projectId, phase, volume },
      })
      setModal('inspect')
    }
  }
  return (
    <>
      {reportJob && (
        <PreparationReport
          projectId={projectId}
          jobId={reportJob}
          refreshKey={job?.state}
          busy={busy || running}
          onClose={() => setReportJob('')}
          onImprove={improve}
          onReparse={reparse}
        />
      )}
      {repairText !== null && job?.chapters?.[0] && repairTarget.current?.id===job.id && (
        <Modal
          title={t("编辑保留的候选结果")}
          description={t("保存后重新检查格式、字段和字数。合格结果可以继续采纳。")}
          onClose={() => setRepairText(null)}
          wide
        >
          <label className="field">
            <span>{t("候选 JSON")}</span>
            <textarea rows={20} value={repairText} onChange={(e) => setRepairText(e.target.value)} />
          </label>
          <footer className="modal-actions">
            <Button onClick={() => setRepairText(null)}>{t("取消")}</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                action({
                  action: 'edit-draft',
                  jobId: job.id,
                  number: repairTarget.current!.number,
                  text: repairText,
                  expectedVersion: repairTarget.current!.version,
                  complete: true,
                }).then((result: any) => {
                  if (result) setRepairText(null)
                })
              }
            >
              <Save size={14} />
              {t("保存并重新检查")}
            </Button>
          </footer>
        </Modal>
      )}
      <section className="panel creation-intro">
        <div className="section-kicker">
          <span className="phase-badge">{phase}</span>
          <span>{t("故事准备 /")} {t(meta[1])}</span>
          <button
            className="info-trigger phase-help"
            aria-label={t("阶段说明")}
            title={t("阶段说明")}
            onClick={() =>
              notify(
                phase === 'P0'
                  ? t('把题材、阅读体验、叙事风格和作者要求，整理成全书创作的基石。')
                  : phase === 'P1'
                    ? t('从故事核心到成长与支线，统筹整个故事的方向。')
                    : t('依据已采纳的上游设定，生成可编辑、可复核的候选。'),
              )
            }
          >
            <Info size={16} />
          </button>
          <span className={`badge ${gate?.complete ? 'success' : ''}`}>
            {!ready
              ? t("正在加载阶段状态")
              : gate?.complete
                ? t("已完成")
                : canGenerate
                  ? t("可以开始")
                  : snapshot.workflowGate?.unlocked === false
                    ? t("本卷尚未解锁")
                    : t("等待前置设定")}
          </span>
        </div>
        <h2>
          {t(meta[2])}
          <span> ✧</span>
        </h2>
        <label className="field">
          <span>
            {t("这一次，你想怎样展开？")} <small>{t("可选")}</small>
          </span>
          <textarea
            value={instructions}
            onChange={(e) => {
              setInstructions(e.target.value)
              setPreview(null)
            }}
            placeholder={t("可以补充希望保留的想法、特别在意的细节，或交给龙娘自由构思…")}
            rows={4}
          />
        </label>
        <div className="generation-controls">
          <div>
            {phase === 'P2' && (
              <label className="inline-field">
                {t("参考人数 · 可选")}
                <input
                  aria-label={t("角色参考人数")} data-field="cast-count"
                  type="number"
                  min={1}
                  max={150}
                  placeholder={t("按需生成")}
                  value={candidateCount}
                  onChange={(e) => {
                    setCandidateCount(e.target.value)
                    setPreview(null)
                  }}
                />
              </label>
            )}
            <span className="hint">
              <ShieldCheck size={14} />
              {phase === 'P2'
                ? t("留空按需生成；人数仅供参考，合格候选全部保留。")
                : t("生成结果先作为候选，由你决定采纳。")}
            </span>
          </div>
          <div className="button-row">
            <Button disabled={busy || running || !canGenerate} onClick={prepare}>
              <Eye size={15} />
              {t("预览提示词")}
            </Button>
            <Button
              variant="primary"
              disabled={busy || running || !canGenerate}
              onClick={() => action({ action: 'start', ...input, ...(preview ? { previewId: preview.id } : {}) })}
            >
              {running ? <LoaderCircle size={16} className="spin" /> : <Sparkles size={16} />}{t("让龙娘构思")}
            </Button>
          </div>
        </div>
        {ready && !canGenerate && (
          <div className="notice">
            <AlertCircle size={16} />
            {blockedReason}
          </div>
        )}
      </section>
      {job && (
        <section className="panel results-panel">
          <div className="panel-heading">
            <h3>
              <Wind size={18} />
              {t("本轮创作")}
            </h3>
            <span className={`badge ${running ? 'working' : ''}`}>
              {running && job.preparationAutoReview?.rounds
                ? t("自动复核 {0} / {1} 轮", job.preparationAutoReview.rounds, job.preparationAutoReview.maxRounds)
                : (t(statuses[job.state] ?? job.state))}
            </span>
          </div>
          {job.reason && <div className="notice error-notice">{job.reason}</div>}
          <div className="button-row result-actions">
            {phase === 'P2' && job.candidates && (
              <span className="hint">
                {job.candidateCount ? t("参考约{0}人 · ", job.candidateCount) : t("按需生成 · ")}{t("本轮候选")}{' '}
                {job.candidates.cards.filter((c: any) => !c.discarded).length} {t("人")}
              </span>
            )}
            {running ? (
              <>
                <Button disabled={pending} onClick={() => action({ action: 'pause', jobId: job.id })}>
                  <Pause size={14} />
                  {t("暂停")}
                </Button>
                <Button disabled={pending} onClick={() => action({ action: 'stop', jobId: job.id })}>
                  <StopCircle size={14} />
                  {t("停止")}
                </Button>
              </>
            ) : (
              <>
                {job.chapters?.[0]?.text && (
                  <Button disabled={busy} onClick={() => setReportJob(job.id)}>
                    <ShieldCheck size={14} />
                    {t("查看报告")}
                  </Button>
                )}
                {job.state === 'failed' && phase === 'P2' && job.chapters?.[0]?.finishReason === 'stop' && (
                  <Button
                    disabled={busy || job.candidates?.cards?.some((c: any) => c.adoptedId || c.authorEdited)}
                    onClick={() => reparse()}
                  >
                    <RotateCcw size={14} />
                    {t("重新检查保留结果")}
                  </Button>
                )}
                {job.state === 'failed' && (
                  <Button
                    variant="primary"
                    disabled={
                      busy ||
                      !job.chapters?.[0]?.text ||
                      job.candidates?.cards?.some((c: any) => c.adoptedId || c.authorEdited)
                    }
                    onClick={() => improve()}
                  >
                    <Sparkles size={14} />
                    {t("复核并改进")}
                  </Button>
                )}
                {job.state === 'failed' && (
                  <Button disabled={busy||!job.chapters?.[0]} onClick={() => {
                    const chapter=job?.chapters?.[0]
                    if(!chapter)return
                    repairTarget.current={id:job.id,number:chapter.number,version:chapter.version}
                    setRepairText(chapter.text??'')
                  }}>
                    <NotebookPen size={14} />
                    {t("编辑保留结果")}
                  </Button>
                )}
                {['failed', 'paused', 'interrupted'].includes(job.state) && (
                  <Button disabled={pending} onClick={() => action({ action: 'resume', jobId: job.id })}>
                    <RotateCcw size={14} />
                    {t("重试未完成候选")}
                  </Button>
                )}
                {job.candidates?.cards?.some((c: any) => !c.adoptedId && !c.discarded) && (
                  <>
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => action({ action: 'adopt-cards', jobId: job.id }, t('候选已采纳到正式设定'))}
                    >
                      <Check size={14} />
                      {t("采纳全部候选")}
                    </Button>
                    <Button
                      disabled={busy}
                      onClick={() => action({ action: 'discard-candidates', jobId: job.id }, t('未采纳候选已放弃'))}
                    >
                      {t("放弃候选")}
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
          {job.candidates?.cards?.length ? (
            <div className="candidate-grid">
              {job.candidates.cards.map((card: any, i: number) =>
                card.discarded ? null : (
                  <article
                    className="candidate"
                    role="button"
                    aria-label={t("查看{0} {1}", t(card.adoptedId ? '已采纳卡片' : '候选卡片'), card.title)}
                    tabIndex={0}
                    onClick={() =>
                      run(() => (card.adoptedId ? openCard(card.adoptedId) : openCandidate(job.id, i)))
                    }
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault()
                        run(() => (card.adoptedId ? openCard(card.adoptedId) : openCandidate(job.id, i)))
                      }
                    }}
                    data-card-kind={card.adoptedId ? 'formal' : 'candidate'}
                    data-card-id={card.adoptedId ?? String(i)}
                    data-card-title={card.title}
                    data-card-job={job.id}
                    data-card-index={i}
                    key={i}
                  >
                    <span className="eyebrow">CANDIDATE {String(i + 1).padStart(2, '0')}</span>
                    <h3>{card.title}</h3>
                    <MarkdownContent className="candidate-content" text={card.content} />
                    <span className="badge">{card.adoptedId ? t("已采纳") : t("待采纳")}</span>
                  </article>
                ),
              )}
            </div>
          ) : job.state === 'completed' && phase === 'P2' && job.candidates ? (
            <div className="gentle-empty">
              <Users size={24} />
              <span>{job.candidates.discussion || t("本轮无需新增角色，可调整要求再次构思。")}</span>
            </div>
          ) : (
            <pre className="stream-output">{job.chapters?.[0]?.text || t("正在等待模型返回内容…")}</pre>
          )}
        </section>
      )}
      <section className="saved-section">
        <div className="section-title">
          <h3>{t("已保存的")}{t(meta[1])}</h3>
          <span>{cards.length} {t("张卡片")}</span>
          {['P2', 'P3'].includes(phase) && cards.length === 0 && (
            <Button
              disabled={busy || running || !canGenerate}
              onClick={() =>
                action({ action: 'complete-phase', phase, volume, skip: true }, t('本阶段已设为无需新增'))
              }
            >
              <CheckCircle2 size={14} />
              {t("本阶段无需新增")}
            </Button>
          )}
        </div>
        {cards.length ? (
          <div className={showPortraits ? 'saved-card-grid character-gallery' : 'saved-card-grid'}>
            {cards.map((card: any, i: number) => showPortraits ? (
              <CharacterPortraitCard key={card.id} projectId={projectId} card={card} snapshot={snapshot}
                onOpen={() => run(() => openCard(card.id))} onPortrait={() => run(() => openPortrait(card.id))} />
            ) : (
              <button
                className="saved-card"
                data-card-kind="formal"
                data-card-id={card.id}
                data-card-title={card.title}
                key={card.id}
                onClick={() => run(() => openCard(card.id))}
              >
                <span className="card-number">{String(i + 1).padStart(2, '0')}</span>
                <h3>{card.title}</h3>
                <MarkdownContent className="card-excerpt" text={card.excerpt} />
                <footer>
                  <span>
                    <CheckCircle2 size={12} />
                    {t("已保存")}
                  </span>
                  <ArrowUpRight size={16} />
                </footer>
              </button>
            ))}
          </div>
        ) : (
          <div className="gentle-empty">
            <ScrollText size={24} strokeWidth={1.2} />
            <span>{t("这里将收好你为故事写下的每一份设定。")}</span>
          </div>
        )}
      </section>
    </>
  )
}
