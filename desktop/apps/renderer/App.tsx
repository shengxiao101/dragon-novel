import {t, getLanguage, subscribeLanguage} from '../../../shared/language.mjs'
import {UpdateNotice} from '../../../shared/UpdateNotice.jsx'
import {useSyncExternalStore} from 'react'
import React, { useEffect, useRef, useState } from 'react'
import {
  BookOpen,
  Library,
  Feather,
  Layers,
  Users,
  Globe2,
  SlidersHorizontal,
  History,
  Settings,
  Sparkles,
  Plus,
  ArrowUpRight,
  ArrowRight,
  ChevronRight,
  Search,
  FolderOpen,
  Check,
  CheckCircle2,
  X,
  Minus,
  Square,
  RotateCcw,
  Download,
  Upload,
  ShieldCheck,
  PanelRightClose,
  PanelRightOpen,
  Save,
  LoaderCircle,
  Eye,
  AlertCircle,
  ScrollText,
  Flower2,
  Moon,
  Sun,
  Trash2,
  Bookmark,
} from 'lucide-react'
import { api, request, type AppRecord } from './api'
import { reportError } from './notification-store.mjs'

import { integerInRange, numberDraft, type NumberDraft } from './number-input'
import { CardActions, ConfirmCardDelete, type CardTarget } from './CardActions'
import { Select } from './Select'
import { PortraitPanel } from './ComfyUI'
import { Button, Modal, Empty, useModalEditor, useSingleAction } from './Controls'

import { MarkdownField } from './Markdown'
import { ChapterCollectionEditor } from './ChapterCollectionEditor'
import { preparationStages, preparationPhase, preparationTarget } from './preparation-navigation.mjs'
import { CharacterDetails } from './CharacterDetails'
import { phases, count } from './workspace-labels'

import { CreationPanel, Assistant } from './CreationPanel'

import { useWorkspace, scopeKey } from './useWorkspace'
const SettingsDialog = React.lazy(() => import('./SettingsDialog').then((m) => ({ default: m.SettingsDialog })))
const CollectionPanel = React.lazy(() =>
  import('./CollectionPanel').then((m) => ({ default: m.CollectionPanel })),
)
const HistoryPanel = React.lazy(() => import('./HistoryPanel').then((m) => ({ default: m.HistoryPanel })))
const PromptAuditDialog = React.lazy(() =>
  import('./PromptAudit').then((m) => ({ default: m.PromptAuditDialog })),
)
const ProseRoom = React.lazy(() => import('./ProseRoom').then((m) => ({ default: m.ProseRoom })))
const Presets = React.lazy(() => import('./PresetWorkshop').then((m) => ({ default: m.Presets })))
const navigation = [
  ['home', '我的书架', Library],
  ['creation', '创作工坊', Feather],
  ['outline', '故事大纲', Layers],
  ['prose', '正文书房', BookOpen],
  ['characters', '角色档案', Users],
  ['world', '世界与记忆', Globe2],
  ['presets', '预设工坊', SlidersHorizontal],
  ['history', '创作记录', History],
] as const
export function App() {
  const language = useSyncExternalStore(subscribeLanguage, getLanguage)
  useEffect(() => { api.window('language:' + language) }, [language])

  const [deletion, setDeletion] = useState<{
      title: string
      description: string
      remove: () => Promise<unknown>
    } | null>(null),
    [editingWork, setEditingWork] = useState<any>(null)
  const [portraitCard, setPortraitCard] = useState<AppRecord | null>(null)
  const [editorEpoch, setEditorEpoch] = useState(0),
    [historySelection, setHistorySelection] = useState('')
  const [works, setWorks] = useState<AppRecord[]>([]),
    [projectId, setProjectId] = useState(localStorage.getItem('dragon:last-project') ?? ''),
    [page, setPage] = useState('home'),
    [startAt, setStartAt] = useState<number>(),
    [volume, setVolume] = useState('volume-01'),
    [phase, setPhase] = useState('P0'),
    [settings, setSettings] = useState<AppRecord | null>(null),
    [modal, setModal] = useState<string | null>(null),
    [busy, setBusy] = useState(false),
    [loading, setLoading] = useState(true),
    [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null),
    [assistant, setAssistant] = useState(true),
    [search, setSearch] = useState(''),
    [theme, setTheme] = useState(localStorage.getItem('dragon:theme') ?? 'light'),
    [draft, setDraft] = useState<AppRecord | null>(null),
    [inspect, setInspect] = useState<any>(null)
  const project = works.find((w) => w.id === projectId),
    settingsSequence = useRef(0),
    pendingRuns = useRef(0),
    cardOpenSequence = useRef(0),
    cardViewScope = useRef('')
  const [snapshot, setSnapshot] = useState<AppRecord | null>(null)
  const stageIds = preparationStages(snapshot?.volumes, volume),
    visiblePhases = phases.filter(([id]) => stageIds.includes(id)),
    effectivePhase = preparationPhase(snapshot?.volumes, volume, phase)
  const updateProgress = (id: string, progress: AppRecord) => {
    setWorks((works) => {
      const index = works.findIndex((work) => work.id === id)
      if (index < 0) return works
      const old = works[index].progress
      if (old?.number === progress.number && old?.volume === progress.volume && old?.count === progress.count)
        return works
      const next = works.slice()
      next[index] = { ...works[index], progress }
      return next
    })
  }
  const { currentRef, queryRef, refresh, runWorkflow } = useWorkspace(page === 'home' ? null : snapshot, setSnapshot, projectId, {
    volume,
    ...(page === 'creation'
      ? { phase: effectivePhase, kind: 'preparation', excludeCharacterImports: true }
      : page === 'prose'
        ? { kind: 'prose' }
        : page === 'history' && historySelection
          ? { jobId: historySelection }
          : {}),
  }, updateProgress)
  // Advance the read generation even when navigation returns to the same page.
  // Scope equality alone cannot reject that earlier (ABA) response.
  const detailScope = JSON.stringify([projectId, volume, page, effectivePhase, modal])
  if (cardViewScope.current !== detailScope) {
    cardViewScope.current = detailScope
    cardOpenSequence.current++
  }
  const closeCard = () => {
    cardOpenSequence.current++
    setDraft(null)
  }
  const closePortrait = () => {
    cardOpenSequence.current++
    setPortraitCard(null)
  }
  const volumeReady = snapshot?.viewScope?.volume === volume && snapshot?.workflowGate?.id === volume,
    creationReady = volumeReady && scopeKey(snapshot?.viewScope) === scopeKey(queryRef.current)
  const changeVolume = (next: string) => {
    setStartAt(undefined)
    setPhase(preparationStages(snapshot?.volumes, next)[0])
    setHistorySelection('')
    setVolume(next)
  }
  const openPreparation = (requested: string) => {
    const target = preparationTarget(snapshot?.volumes, volume, requested)
    setVolume(target.volume)
    setPhase(target.phase)
    setPage('creation')
  }
  const notify = (text: string, error = false) => (error ? reportError(text) : setToast({ text }))
  async function run<T>(fn: () => Promise<T>, message?: string) {
    pendingRuns.current++
    setBusy(true)
    try {
      const result = await fn()
      if (
        message &&
        result !== null &&
        result !== false &&
        result !== undefined &&
        (result as any)?.outcome !== 'partial' &&
        (result as any)?.outcome !== 'cancelled'
      )
        notify(message)
      return result
    } catch (error) {
      reportError(error)
      return undefined
    } finally {
      pendingRuns.current--
      setBusy(pendingRuns.current > 0)
    }
  }
  const refreshLibrary = async () => {
    const data = await request('library.list')
    setWorks(data.works)
    if (currentRef.current && !data.works.some((w: any) => w.id === currentRef.current && !w.unavailable)) {
      setProjectId('')
      setSnapshot(null)
      setStartAt(undefined)
      setPage('home')
      localStorage.removeItem('dragon:last-project')
    }
    return data.works
  }
  const updateSettings = (next: AppRecord) => {
    settingsSequence.current++
    setSettings(next)
  }
  const loadSettings = async () => {
    const sequence = ++settingsSequence.current,
      next = await request('settings.read')
    if (sequence === settingsSequence.current) setSettings(next)
    return next
  }
  const openSettings = () =>
    run(async () => {
      await loadSettings()
      setModal('settings')
    })
  useEffect(() => {
    refreshLibrary()
      .catch(reportError)
      .finally(() => setLoading(false))
    loadSettings().catch(reportError)
  }, [])
  useEffect(() => {
    if (projectId && page !== 'home') {
      localStorage.setItem('dragon:last-project', projectId)
      let live = true
      void run(() => refresh(projectId)).then(data => {
        if (live && page === 'history' && historySelection && data?.job?.id !== historySelection) setHistorySelection('')
      })
      return () => { live = false }
    }
  }, [projectId, volume, page, phase, historySelection])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    localStorage.setItem('dragon:theme', theme)
  }, [theme])
  useEffect(() => {
    if (!toast) return
    const timeout = setTimeout(() => setToast(null), 4000)
    return () => clearTimeout(timeout)
  }, [toast])
  const openProject = (id: string, resume = false) => {
    const work = works.find((w) => w.id === id)
    if (work?.unavailable) {
      notify(t('作品暂时无法打开：') + work.issue, true)
      return
    }
    setSnapshot(null)
    setDraft(null)
    setPortraitCard(null)
    setModal(null)
    setInspect(null)
    setHistorySelection('')
    setProjectId(id)
    setStartAt(resume ? work?.progress?.number : undefined)
    setVolume(resume ? (work?.progress?.volume ?? 'volume-01') : 'volume-01')
    setPhase('P0')
    setPage(resume ? 'prose' : 'creation')
  }
  const action = async (input: AppRecord, message?: string) =>
    run(async () => {
      if (!projectId) throw Error('请先选择作品')
      return runWorkflow(projectId, input)
    }, message)
  const importProject = () =>
    run(async () => {
      const work = await api.importProject()
      if (work) {
        await refreshLibrary()
        openProject(work.id)
      }
      return work
    }, t('作品已导入'))
  const openCard = async (cardId: string) => {
    const id = projectId,
      sequence = ++cardOpenSequence.current
    const card = await request('card.read', { projectId: id, cardId })
    if (currentRef.current === id && sequence === cardOpenSequence.current && card) setDraft(card)
  }
  const openCandidate = async (jobId: string, index: number) => {
    const id = projectId,
      sequence = ++cardOpenSequence.current,
      scope = scopeKey(queryRef.current)
    const card = await request('workflow.inspect', { projectId: id, query: { jobId, candidateIndex: index } })
    if (
      currentRef.current !== id ||
      sequence !== cardOpenSequence.current ||
      scopeKey(queryRef.current) !== scope
    )
      return
    setDraft({
      ...card,
      ...(card.characterState
        ? {
            character: {
              ...card.character,
              state: card.characterState,
              plan: card.characterPlan ?? card.character?.plan ?? '',
              authorNotes: card.characterAuthorNotes ?? card.character?.authorNotes ?? {},
            },
          }
        : {}),
      __candidate: { jobId, index },
    })
  }
  const openPortrait = async (cardId: string) => {
    const id = projectId,
      sequence = ++cardOpenSequence.current
    const card = await request('card.read', { projectId: id, cardId })
    if (currentRef.current === id && sequence === cardOpenSequence.current && card) setPortraitCard(card)
  }
  const editTarget = (target: CardTarget) =>
    run(async () => {
      if (target.kind === 'project') {
        setEditingWork(await request('library.read', { projectId: target.id }))
        return
      }
      if (target.kind === 'candidate') {
        await openCandidate(target.jobId!, target.index!)
        return
      }
      await openCard(target.id)
    })
  const deleteTarget = (target: CardTarget) =>
    run(async () => {
      const id = projectId
      if (target.kind === 'project') {
        const work = await request('library.read', { projectId: target.id })
        setDeletion({
          title: work.title,
          description: t('将删除整部作品及其中的正文、设定、世界书与创作记录，并解除预设绑定。'),
          remove: async () => {
            await request('library.delete', { projectId: work.id, expectedVersion: work.version })
            const prefixes = [`dragon:editor:${work.id}:`, `dragon:character-import:${work.id}:`]
            for (const key of Object.keys(localStorage)) {
              if (prefixes.some((prefix) => key.startsWith(prefix))) localStorage.removeItem(key)
            }
            await refreshLibrary()
            notify(t('作品已删除'))
          },
        })
        return
      }
      if (target.kind === 'candidate') {
        const card = await request('workflow.inspect', {
          projectId: id,
          query: { jobId: target.jobId, candidateIndex: target.index },
        })
        setDeletion({
          title: card.title,
          description: t('删除这张未采纳候选；其余候选和已保存设定保持不变。'),
          remove: async () => {
            await runWorkflow(id, {
              action: 'delete-candidate',
              jobId: target.jobId,
              index: target.index,
              expectedVersion: card.version,
            })
            notify(t('候选已删除'))
          },
        })
        return
      }
      const plan = await request('card.delete-preview', { projectId: id, cardId: target.id })
      setDeletion({
        title: plan.title,
        description:
          plan.cards.length > 1
            ? t('将同时删除 {0} 张关联卡片：{1}。已写正文保留。',plan.cards.length,plan.cards.map((card: any) => card.title).join('、'))
            : t('删除这张卡片及其自动同步的世界书词条。已写正文保留。'),
        remove: async () => {
          await runWorkflow(id, {
            action: 'delete-card',
            cardId: target.id,
            expectedVersion: plan.expectedVersions[target.id],
            expectedVersions: plan.expectedVersions,
            allowDescendants: true,
            noBackup: true,
          })
          setDraft(null)
          setPortraitCard(null)
          notify(t('卡片已删除'))
        },
      })
    })
  const activeJob = snapshot?.jobs?.find((j: any) => j.state === 'running'),
    selectedJob = snapshot?.job
  const navigate = (next: string) => {
    if(next!=='history')setHistorySelection('')
    if (next !== 'home' && next !== 'presets' && !project) {
      notify(t('先在书架选择或新建一本作品'))
      return
    }
    setStartAt(undefined)
    setPage(next)
  }
  const prompt = () => {
    if (
      inspect?.mode === 'preview' &&
      inspect.scope?.projectId === projectId &&
      inspect.scope?.phase === effectivePhase &&
      inspect.scope?.volume === volume &&
      selectedJob?.id !== inspect.jobId
    ) {
      setModal('inspect')
      return
    }
    setInspect({ mode: 'record', jobId: selectedJob?.id })
    setModal('inspect')
  }
  const openAudit = (target: any) => {
    setInspect({ mode: 'record', ...target })
    setModal('inspect')
  }
  return (
    <div className={`app ${page === 'prose' ? 'writing' : ''}`}>
      <div className="titlebar">
        <span>
          <Flower2 size={14} /> {t("龙娘代写")} <i>·</i> {t("陪你把故事写完")}
        </span>
        <div className="window-actions">
          <button onClick={() => api.window('minimize')} aria-label={t("最小化")}>
            <Minus size={15} />
          </button>
          <button onClick={() => api.window('maximize')} aria-label={t("最大化")}>
            <Square size={12} />
          </button>
          <button className="close-window" onClick={() => api.window('close')} aria-label={t("关闭窗口")}>
            <X size={15} />
          </button>
        </div>
      </div>
      <aside className="sidebar">
        <button className="brand" onClick={() => setPage('home')}>
          <img src="./dragon-mark.svg" />
          <span>
            {t("龙娘代写")}<small>{getLanguage() === "en" ? "AI NOVEL STUDIO" : "DRAGON NOVEL"}</small>
          </span>
        </button>
        <div className="side-separator" />
        <span className="nav-label">{t("我的创作空间")}</span>
        <nav>
          {navigation.map(([id, label, Icon]) => (
            <button key={id} className={`nav-item ${page === id ? 'active' : ''}`} onClick={() => navigate(id)}>
              <Icon size={19} strokeWidth={1.65} />
              <span>{t(label)}</span>
              {page === id && <span className="nav-active-dot" />}
            </button>
          ))}
        </nav>
        <div className="side-bottom">
          <div className="side-note">
            <span className="tiny-spark">✦</span>
            <p>
              {t("每一个没写完的故事，")}
              <br />
              {t("都值得被温柔以待。")}
            </p>
            <small>{t("一字一句，都在靠近。")}</small>
          </div>
          <button className="nav-item" onClick={openSettings}>
            <Settings size={18} />
            <span>{t("设置")}</span>
          </button>
          <div className="profile">
            <div className="avatar-small">
              <img src="./dragon-muse.png" />
            </div>
            <div>
              <b>{t("你的创作搭档")}</b>
              <small>
                <span className="status-dot" />
                {t("龙娘已就绪")}
              </small>
            </div>
            <button
              className="icon-button"
              title={t("切换亮暗主题")}
              onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
            >
              {theme === 'light' ? <Moon size={17} /> : <Sun size={17} />}
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        <header className="topbar">
          <div className="breadcrumbs">
            <span>{t("创作空间")}</span>
            <ChevronRight size={14} />
            <b>
              {page === 'home' ? t("我的书架") : (project?.title ?? (page === 'presets' ? t("全局预设库") : t("作品")))}
            </b>
            {page !== 'home' && (
              <>
                <ChevronRight size={14} />
                <span>{t(navigation.find((n) => n[0] === page)?.[1])}</span>
              </>
            )}
          </div>
          <div className="top-actions">
            <span className="local-indicator">
              <ShieldCheck size={15} />
              {t("本地创作，安心落笔")}
            </span>
            <button className="icon-button" title={t("设置")} aria-label={t("打开设置")} onClick={openSettings}>
              <SlidersHorizontal size={18} />
            </button>
          </div>
        </header>
        <React.Suspense
          fallback={
            <div className="list-empty" role="status">
              {t("正在打开…")}
            </div>
          }
        >
          <div className={`page-body ${page === 'prose' ? 'page-body-prose' : ''}`}>
            {page === 'home' ? (
              <>
                <section className="hero">
                  <div className="hero-stars star-a">✧</div>
                  <div className="hero-stars star-b">✦</div>
                  <div className="hero-text">
                    <span className="hero-label">
                      <span />
                      {t("你的灵感，值得一个完整的故事")}
                    </span>
                    <h1>
                      {t("故事的下一页，")}
                      <br />
                      {t("我们")}<span>{t("一起写。")}</span>
                      <span className="quill-line">✧</span>
                    </h1>
                    <p>
                      {t("把脑海中的世界，慢慢写成书。")}
                      <br />
                      {t("从第一缕灵感，到最后一个句点，龙娘一直都在。")}
                    </p>
                    <div className="hero-buttons">
                      <Button variant="primary" onClick={() => setModal('create')}>
                        <Plus size={17} />
                        {t("开启新故事")}
                      </Button>
                      <Button variant="ghost" onClick={importProject}>
                        <FolderOpen size={17} />
                        {t("导入已有作品")}
                        <ArrowUpRight size={14} />
                      </Button>
                    </div>
                    <div className="hero-foot">
                      <span className="mini-flower">✽</span> {t("不必着急，伟大的故事都从一句话开始。")}
                    </div>
                  </div>
                  <div className="hero-art">
                    <div className="art-halo" />
                    <div className="halo-ring" />
                    <img src="./dragon-muse.png" alt={t("白发紫眸的龙娘创作搭档")} />
                    <span className="art-caption">{t("让灵感生长，让故事发光。")}</span>
                  </div>
                </section>
                <div className="library-heading">
                  <div>
                    <span className="eyebrow">YOUR STORIES</span>
                    <h2>
                      {t("我的书架")} <span className="count-pill">{works.length}</span>
                    </h2>
                    <p>{t("每一个世界，都从这里继续。")}</p>
                  </div>
                  <div className="library-tools">
                    <label className="search">
                      <Search size={16} />
                      <input
                        placeholder={t("寻找你的故事…")}
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                      />
                    </label>
                    <Button onClick={importProject}>
                      <Upload size={15} />
                      {t("导入作品")}
                    </Button>
                  </div>
                </div>
                {loading ? (
                  <Empty icon={LoaderCircle} title={t("正在打开书架")} description={t("为你准备一处安静的创作空间。")} />
                ) : (
                  <div className="book-grid">
                    {works
                      .filter((w) => w.title.includes(search) || w.genre?.includes(search))
                      .map((work, i) => (
                        <article
                          className="book-card"
                          role="group"
                          data-card-kind="project"
                          data-card-id={work.id}
                          data-card-title={work.title}
                          key={work.id}
                          onClick={() => openProject(work.id)}
                        >
                          <button
                            className="open-book"
                            aria-label={t('打开 ') + work.title + ' ' + (work.genre ?? '')}
                            type="button"
                          />
                          <div className={`book-cover cover-${i % 4}`}>
                            <span className="cover-series">DRAGON NOVEL / {String(i + 1).padStart(2, '0')}</span>
                            <span className="cover-ornament">✧</span>
                            <div className="cover-title">{work.title}</div>
                            <div className="cover-rule" />
                            <span className="cover-genre">{work.genre}</span>
                            <Feather size={42} strokeWidth={0.6} />
                          </div>
                          <div className="book-info">
                            <div>
                              <h3>{work.title}</h3>
                              <span className="book-tag">{work.unavailable ? t("需要修复") : work.genre}</span>
                            </div>
                            <p>{work.unavailable ? work.issue : work.idea || t("故事正等待你落下第一笔。")}</p>
                            {work.progress?.count > 0 && !work.unavailable && (
                              <div className="book-progress">
                                <span
                                  style={{
                                    width:
                                      Math.min(
                                        100,
                                        (100 * work.progress.count) / (work.volumeCount * work.chapterCount),
                                      ) + '%',
                                  }}
                                />
                              </div>
                            )}
                            <footer>
                              {work.progress?.count > 0 && !work.unavailable ? (
                                <>
                                  <span>
                                    {t("已写")} {work.progress.count} / {work.volumeCount * work.chapterCount} {t("章")}
                                  </span>
                                  <button
                                    className="continue-book"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      openProject(work.id, true)
                                    }}
                                    title={t('从第 ') + Number(work.progress.volume?.split('-')[1]) + t(' 卷继续')}
                                  >
                                    {t("回到第 {0} 章", work.progress.number)}<ArrowUpRight size={14} />
                                  </button>
                                </>
                              ) : (
                                <>
                                  <span>
                                    {work.volumeCount} {t("卷 · 每卷")} {work.chapterCount} {t("章")}
                                  </span>
                                  <ArrowUpRight size={16} />
                                </>
                              )}
                            </footer>
                          </div>
                        </article>
                      ))}
                    <button className="new-book-card" onClick={() => setModal('create')}>
                      <span className="new-book-plus">
                        <Plus size={25} strokeWidth={1.3} />
                      </span>
                      <h3>{t("再种下一颗故事的种子")}</h3>
                      <p>
                        {t("那些尚未说出口的奇思妙想，")}
                        <br />
                        {t("都可以在这里开始。")}
                      </p>
                      <span className="text-link">
                        {t("创建新作品")} <ArrowRight size={15} />
                      </span>
                    </button>
                  </div>
                )}
                <div className="home-footer">
                  <Flower2 size={15} />
                  <span>{t("灵感可以很远，第一步就在眼前。")}</span>
                  <i />
                  {t("龙娘代写 · 本地作品库")}
                </div>
              </>
            ) : page === 'presets' && !project ? (
              <Presets key="global" run={run} notify={notify} />
            ) : project && snapshot ? (
              <>
                <div className="workspace-heading">
                  <div>
                    <span className="eyebrow">
                      {page === 'prose' ? 'THE WRITING ROOM' : 'YOUR STORY, TAKING SHAPE'}
                    </span>
                    <h1>
                      {page === 'creation'
                        ? t("让故事，有迹可循。")
                        : page === 'prose'
                          ? t("静下心，写下一页。")
                          : t(navigation.find((n) => n[0] === page)?.[1]??'')}
                    </h1>
                  </div>
                  <div className="workspace-tools">
                    <Button onClick={() => run(() => api.backupProject(projectId), t('作品备份已完成'))}>
                      <Download size={14} />
                      {t("备份")}
                    </Button>
                    {page !== 'presets' && page !== 'history' && (
                      <Select aria-label={t("当前卷")} value={volume} onChange={(e) => changeVolume(e.target.value)}>
                        {snapshot.volumes?.map((v: any) => (
                          <option value={v.id} key={v.id}>
                            {v.title}
                          </option>
                        ))}
                      </Select>
                    )}
                    {page === 'prose' && (
                      <>
                        <Button onClick={() => setModal('export')}>
                          <Download size={15} />
                          {t("导出")}
                        </Button>
                      </>
                    )}
                    {(page === 'creation' || page === 'prose') && (
                      <Button onClick={() => setModal('proseSettings')}>
                        <Settings size={15} />
                        {t("创作设置")}
                      </Button>
                    )}
                    {(page === 'creation' || page === 'prose') && (
                      <button
                        className="icon-button"
                        title={t("切换龙娘助手")}
                        onClick={() => setAssistant(!assistant)}
                      >
                        {assistant ? <PanelRightClose size={19} /> : <PanelRightOpen size={19} />}
                      </button>
                    )}
                  </div>
                </div>
                {page === 'creation' ? (
                  <div className={`studio-layout ${!assistant ? 'no-assistant' : ''}`}>
                    <div className="studio-main">
                      <div
                        className="phase-stepper"
                        style={{ gridTemplateColumns: `repeat(${visiblePhases.length},minmax(0,1fr))` }}
                      >
                        {visiblePhases.map(([id, label], i) => {
                          const gate = snapshot.workflowGate?.phases?.[id]
                          return (
                            <button
                              className={`${effectivePhase === id ? 'selected' : ''} ${gate?.complete ? 'done' : ''}`}
                              disabled={!volumeReady || gate?.navigationAllowed !== true}
                              aria-current={effectivePhase === id ? 'step' : undefined}
                              onClick={() => setPhase(id)}
                              key={id}
                            >
                              <span>{gate?.complete ? <Check size={14} /> : String(i + 1).padStart(2, '0')}</span>
                              <b>{t(label)}</b>
                              <small>{id}</small>
                            </button>
                          )
                        })}
                      </div>
                      <CreationPanel
                        key={`${projectId}:${volume}:${effectivePhase}`}
                        {...{
                          projectId,
                          snapshot,
                          volume,
                          action,
                          busy,
                          openCard,
                          openPortrait,
                          openCandidate,
                          setInspect,
                          setModal,
                          run,
                          refresh,
                          notify,
                        }}
                        phase={effectivePhase}
                        ready={creationReady}
                      />
                    </div>
                    {assistant && (
                      <Assistant
                        project={project}
                        job={selectedJob}
                        active={activeJob}
                        onSettings={openSettings}
                        onPrompt={prompt}
                      />
                    )}
                  </div>
                ) : page === 'prose' ? (
                  <ProseRoom
                    key={`${projectId}:${volume}:${editorEpoch}`}
                    {...{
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
                    }}
                  />
                ) : page === 'presets' ? (
                  <Presets key={projectId} projectId={projectId} run={run} notify={notify} />
                ) : page === 'history' ? (
                  <HistoryPanel selectedId={historySelection} covered={!!modal} snapshot={snapshot} onSelect={setHistorySelection} openAudit={openAudit} />
                ) : (
                  <CollectionPanel
                    key={`${projectId}:${volume}:${page}`}
                    {...{
                      page,
                      snapshot,
                      projectId,
                      volume,
                      run,
                      action,
                      openCard,
                      openPortrait,
                      setPage,
                      setPhase,
                      openPreparation,
                      refresh,
                    }}
                  />
                )}
              </>
            ) : (
              <Empty title={t("正在整理你的作品")} description={t("加载设定与创作记录…")} />
            )}
          </div>
        </React.Suspense>
      </main>
      {busy && (
        <div className="busy-indicator">
          <LoaderCircle size={16} className="spin" />
          {t("正在处理")}
        </div>
      )}
      <UpdateNotice kind={window.dragon?.updateKind??'setup'} hidden={!!(modal||toast||busy)} open={openSettings}/>
      {toast && (
        <div role="status" className={`toast ${toast.error ? 'error' : ''}`}>
          {toast.error ? <AlertCircle size={19} /> : <CheckCircle2 size={19} />}
          <span>{toast.text}</span>
          <button onClick={() => setToast(null)} aria-label={t("关闭提示")} title={t("关闭提示")}>
            <X size={15} />
          </button>
        </div>
      )}
      {modal === 'create' && (
        <CreateDialog
          onClose={() => setModal(null)}
          busy={busy}
          onSubmit={(data: any) =>
            run(async () => {
              const work = await request('library.create', data)
              await refreshLibrary()
              openProject(work.id)
              setModal(null)
              return work
            }, t('新的故事已经开始'))
          }
        />
      )}
      {modal === 'settings' && settings && (
        <React.Suspense fallback={null}>
          <SettingsDialog theme={theme} onTheme={setTheme} blocked={busy||!!activeJob} value={settings} onClose={() => setModal(null)} run={run} onChanged={updateSettings} />
        </React.Suspense>
      )}
      {modal === 'proseSettings' && (
        <ProseSettings
          snapshot={snapshot}
          busy={busy}
          onDelete={() => setModal('deleteProse')}
          onClose={() => setModal(null)}
          onSave={(policy: any) =>
            action(
              { action: 'save-prose-validation', policy, expectedRevision: snapshot?.validationPolicy?.revision },
              '创作设置已保存',
            ).then((result) => {
              if (result) setModal(null)
            })
          }
        />
      )}
      {modal === 'export' && (
        <ExportDialog
          onClose={() => setModal(null)}
          onSave={(range: any) =>
            run(async () => {
              const value = await request('export.prose', { projectId, volume, ...range })
              if (!(await api.saveFile(value))) return false
              setModal(null)
              return true
            }, t('正文已导出'))
          }
        />
      )}
      {modal === 'deleteProse' && (
        <DeleteProseDialog
          projectId={projectId}
          onClose={() => setModal(null)}
          run={run}
          onDeleted={async () => {
            await refresh()
            setHistorySelection('')
            setStartAt(undefined)
            setEditorEpoch((n) => n + 1)
            setModal(null)
            notify(t('正文与关联记忆已删除'))
          }}
        />
      )}
      {portraitCard && (
        <Modal
          title={t("{0} · 角色立绘", portraitCard.title)}
          className="portrait-dialog"
          onClose={closePortrait}
          wide
        >
          <PortraitPanel key={`${projectId}:${portraitCard.id}`} projectId={projectId} card={portraitCard} />
        </Modal>
      )}
      {draft && (
        <CardDialog projectId={projectId} snapshot={snapshot}
          key={JSON.stringify([draft.__candidate?.jobId, draft.__candidate?.index, draft.id, draft.version])}
          card={draft}
          onClose={closeCard}
          onSave={(card: any) => {
            const sequence = cardOpenSequence.current
            return action(
              card.__candidate
                ? { action: 'edit-candidate', ...card.__candidate, expectedVersion: card.expectedVersion, card }
                : card.type === 'unit-memory'
                  ? {
                      action: 'save-unit-memory',
                      volume: card.volume,
                      number: card.number,
                      content: card.content,
                      expectedVersion: card.expectedVersion,
                      expectedSourceVersions: card.expectedSourceVersions,
                    }
                  : { action: 'save-card', volume, card },
              '设定已保存',
            ).then((result) => {
              if (result && sequence === cardOpenSequence.current) closeCard()
            })
          }}
        />
      )}
      <CardActions onEdit={editTarget} onDelete={deleteTarget} />
      {deletion && (
        <ConfirmCardDelete
          title={deletion.title}
          description={deletion.description}
          onConfirm={deletion.remove}
          onClose={() => setDeletion(null)}
        />
      )}
      {editingWork && (
        <Modal
          title={t("编辑作品信息")}
          description={t("修改书架信息；创作起点与正式设定可在故事大纲单独编辑。")}
          onClose={() => setEditingWork(null)}
        >
          <label className="field">
            <span>{t("作品名称")}</span>
            <input
              value={editingWork.title}
              maxLength={80}
              onChange={(e) => setEditingWork({ ...editingWork, title: e.target.value })}
            />
          </label>
          <label className="field">
            <span>{t("题材")}</span>
            <input
              value={editingWork.genre}
              maxLength={80}
              onChange={(e) => setEditingWork({ ...editingWork, genre: e.target.value })}
            />
          </label>
          <label className="field">
            <span>{t("书架简介")}</span>
            <textarea
              rows={5}
              value={editingWork.idea}
              maxLength={20000}
              onChange={(e) => setEditingWork({ ...editingWork, idea: e.target.value })}
            />
          </label>
          <footer className="modal-actions">
            <Button onClick={() => setEditingWork(null)}>{t("取消")}</Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await request('library.update', {
                    projectId: editingWork.id,
                    title: editingWork.title,
                    genre: editingWork.genre,
                    idea: editingWork.idea,
                    expectedVersion: editingWork.version,
                  })
                  await refreshLibrary()
                  setEditingWork(null)
                  return true
                }, t('作品信息已保存'))
              }
            >
              {t("保存")}
            </Button>
          </footer>
        </Modal>
      )}
      {modal === 'inspect' && (!inspect?.scope||inspect.scope.projectId===projectId) && (
        <React.Suspense fallback={null}>
          <PromptAuditDialog
            key={`${projectId}:${inspect?.mode}:${inspect?.jobId ?? ''}`}
            projectId={projectId}
            target={inspect ?? { mode: 'record' }}
            jobs={snapshot?.jobs ?? []}
            onClose={() => setModal(null)}
            onSend={
              inspect?.mode === 'preview'
                ? async () => {
                    const result = await action({
                      ...inspect.payload,
                      action: 'start',
                      previewId: inspect.preview.id,
                    })
                    if (result) {
                      setInspect({ mode: 'record', jobId: result.job.id })
                      setModal(null)
                    }
                  }
                : undefined
            }
          />
        </React.Suspense>
      )}
    </div>
  )
}
function CreateDialog({ onClose, onSubmit, busy }: any) {
  const [form, setForm] = useState({ title: '', idea: '', genre: '奇幻', volumeCount: '1', chapterCount: '120' }),
    [thinking, setThinking] = useState(false)
  const volumeCount = Number(form.volumeCount),
    enteredChapters = Number(form.chapterCount)
  const chapterCount =
    Number.isInteger(enteredChapters) && enteredChapters >= 1 && enteredChapters <= 1995
      ? Math.ceil(enteredChapters / 15) * 15
      : null
  const bookInput =
    Number.isInteger(volumeCount) && volumeCount >= 1 && volumeCount <= 99 && chapterCount !== null
      ? { ...form, volumeCount, chapterCount }
      : null
  const activeRequest = useRef<string | null>(null)
  const cancel = () => {
    const requestId = activeRequest.current
    activeRequest.current = null
    if (requestId) request('library.cancel-ideation', { requestId }).catch(() => {})
  }
  useEffect(() => () => cancel(), [])
  async function ideate() {
    if (activeRequest.current || busy || !bookInput) return
    const requestId = crypto.randomUUID()
    activeRequest.current = requestId
    setThinking(true)
    try {
      const result = await request('library.ideate', { ...bookInput, requestId })
      if (activeRequest.current === requestId && !result.cancelled)
        setForm((current) => ({
          ...current,
          title: current.title.trim() ? current.title : result.title,
          idea: result.idea,
        }))
    } catch (error) {
      reportError(error)
    } finally {
      if (activeRequest.current === requestId) {
        activeRequest.current = null
        setThinking(false)
      }
    }
  }
  return (
    <Modal
      title={t("种下一个新故事")}
      description={t("写下一点灵感，或让龙娘陪你构思故事的开端。")}
      onClose={() => {
        cancel()
        onClose()
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (!activeRequest.current && !busy && bookInput && form.title.trim()) onSubmit(bookInput)
        }}
      >
        <fieldset className="creation-form-fields" disabled={thinking || busy} aria-busy={thinking}>
          <label className="field">
            <span>{t("作品名称")}</span>
            <input
              aria-label={t("作品名称")}
              autoFocus
              required
              maxLength={80}
              placeholder={t("故事叫什么名字？")}
              value={form.title}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </label>
          <label className="field">
            <span>{t("最初的灵感")}</span>
            <textarea
              aria-label={t("最初的灵感")}
              rows={4}
              maxLength={20000}
              placeholder={t("一个人物、一段关系、一个世界，或者一句让你心动的话…")}
              value={form.idea}
              onChange={(e) => setForm({ ...form, idea: e.target.value })}
            />
          </label>
          <div className="three-fields">
            <label className="field">
              <span>{t("故事类型")}</span>
              <Select
                aria-label={t("故事类型")}
                value={form.genre}
                onChange={(e) => setForm({ ...form, genre: e.target.value })}
              >
                {['奇幻', '仙侠', '都市', '悬疑', '言情', '科幻', '历史', '其他'].map((g) => (
                  <option key={g} value={g}>{t(g)}</option>
                ))}
              </Select>
            </label>
            <label className="field">
              <span>{t("计划卷数")}</span>
              <input
                aria-label={t("计划卷数")}
                type="number"
                min={1}
                max={99}
                required
                value={form.volumeCount}
                onChange={(e) => setForm({ ...form, volumeCount: e.target.value })}
              />
            </label>
            <label className="field">
              <span>{t("每卷章节")}</span>
              <input
                aria-label={t("每卷章节")}
                type="number"
                min={1}
                max={1995}
                required
                value={form.chapterCount}
                onChange={(e) => setForm({ ...form, chapterCount: e.target.value })}
                onBlur={() => {
                  if (chapterCount !== null && enteredChapters !== chapterCount)
                    setForm((current) => ({ ...current, chapterCount: String(chapterCount) }))
                }}
              />
            </label>
          </div>
        </fieldset>
        <div className="notice">
          <Bookmark size={16} />{t("每 15 章为一个单元，章节数会向上补齐。创建后篇幅锁定。")}
        </div>
        <p className="hint ideation-hint" role="status">
          {thinking
            ? t("龙娘正在整理灵感，完成后会填回这里。")
            : t("留空可生成创意，已有灵感可润色；书名和篇幅保留你的选择。")}
        </p>
        <footer className="modal-actions">
          <Button variant="primary" disabled={thinking || busy || !bookInput} onClick={ideate}>
            {thinking ? <LoaderCircle size={16} className="spin" /> : <Sparkles size={16} />}{' '}
            {thinking ? t("龙娘正在构思…") : t("让龙娘来构思")}
          </Button>
          <Button type="submit" variant="primary" disabled={thinking || busy || !bookInput || !form.title.trim()}>
            <Sparkles size={15} />
            {t("开始这个故事")}
          </Button>
        </footer>
      </form>
    </Modal>
  )
}
function ProseSettings({ snapshot, onClose, onSave, busy, onDelete }: any) {
  const [policy, setPolicy] = useState<any>(
    snapshot?.validationPolicy ?? { rounds: 1, authorFirst: false, autoRetry: 0, chapterOutline: false },
  )
  return (
    <Modal title={t("让这一章，更合心意")} description={t("设置适用于下一次开始的正文或创作工坊任务。")} onClose={onClose}>
      <div className="setting-row">
        <span className="setting-icon">
          <ScrollText size={21} />
        </span>
        <div>
          <h3>{t("先写临时章纲")}</h3>
          <p>{t("额外请求一次章纲，再作为本轮要求生成正文。章纲不进入正式设定。")}</p>
        </div>
        <button
          role="switch"
          aria-checked={policy.chapterOutline}
          aria-label={t("临时章纲")}
          className={`switch ${policy.chapterOutline ? 'on' : ''}`}
          onClick={() => setPolicy({ ...policy, chapterOutline: !policy.chapterOutline })}
        >
          <span />
        </button>
      </div>
      <div className="setting-block">
        <div className="setting-row">
          <span className="setting-icon">
            <ShieldCheck size={21} />
          </span>
          <div>
            <h3>{t("正文校验")}</h3>
            <p>{t("生成后检查正文，失败时保留上一可用版本。")}</p>
          </div>
        </div>
        <div className="segment-control">
          {[0, 1, 2].map((n) => (
            <button
              className={policy.rounds === n ? 'active' : ''}
              key={n}
              onClick={() => setPolicy({ ...policy, rounds: n })}
            >
              {n === 0 ? t("不校验") : t("校验 {0} 轮", n)}
            </button>
          ))}
        </div>
      </div>
      <div className="setting-block">
        <div className="setting-row">
          <span className="setting-icon">
            <RotateCcw size={21} />
          </span>
          <div>
            <h3>{t("失败自动重试")}</h3>
            <p>{t("可随时停止任务；重复请求可能产生额外用量。")}</p>
          </div>
        </div>
        <Select
          aria-label={t("自动重试")}
          value={policy.autoRetry}
          onChange={(e) =>
            setPolicy({
              ...policy,
              autoRetry: e.target.value === 'until-success' ? 'until-success' : Number(e.target.value),
            })
          }
        >
          <option value={0}>{t("关闭自动重试")}</option>
          <option value={1}>{t("重试一次")}</option>
          <option value={2}>{t("重试两次")}</option>
          <option value="until-success">{t("重试直到成功")}</option>
        </Select>
      </div>
      <div className="setting-row">
        <span className="setting-icon">
          <Feather size={21} />
        </span>
        <div>
          <h3>{t("作者意图优先")}</h3>
          <p>{t("校验时优先保留作者表达与情节选择。")}</p>
        </div>
        <button
          role="switch"
          aria-checked={policy.authorFirst}
          aria-label={t("作者意图优先")}
          className={`switch ${policy.authorFirst ? 'on' : ''}`}
          onClick={() => setPolicy({ ...policy, authorFirst: !policy.authorFirst })}
        >
          <span />
        </button>
      </div>
      <div className="setting-block">
        <div className="setting-row">
          <span className="setting-icon">
            <Sparkles size={21} />
          </span>
          <div>
            <h3>{t("自动复核并改进")}</h3>
            <p>{t("P0–P6 候选未通过时，自动修复检测到的缺陷，直至通过或达到轮数上限。")}</p>
          </div>
          <button
            role="switch"
            aria-checked={policy.preparationAutoReview ?? true}
            aria-label={t("自动复核并改进")}
            className={`switch ${(policy.preparationAutoReview ?? true) ? 'on' : ''}`}
            onClick={() =>
              setPolicy({ ...policy, preparationAutoReview: !(policy.preparationAutoReview ?? true) })
            }
          >
            <span />
          </button>
        </div>
        <label className="field">
          <span>{t("最多复核轮数")}</span>
          <input
            type="number"
            min={1}
            step={1}
            value={policy.preparationReviewMaxRounds ?? 3}
            onChange={(e) =>
              setPolicy({
                ...policy,
                preparationReviewMaxRounds: e.target.value === '' ? '' : Number(e.target.value),
              })
            }
          />
        </label>
      </div>
      <div className="danger-zone">
        <div>
          <h3>{t("删除正文与关联记忆")}</h3>
          <p>{t("可清理全部正文，或最新若干章。删除后不保留恢复备份。")}</p>
        </div>
        <Button onClick={onDelete}>
          <Trash2 size={14} />
          {t("删除正文")}
        </Button>
      </div>
      <footer className="modal-actions">
        <Button onClick={onClose}>{t("取消")}</Button>
        <Button
          variant="primary"
          disabled={
            busy ||
            !Number.isSafeInteger(policy.preparationReviewMaxRounds ?? 3) ||
            (policy.preparationReviewMaxRounds ?? 3) < 1
          }
          onClick={() => onSave(policy)}
        >
          <Check size={15} />
          {t("保存创作设置")}
        </Button>
      </footer>
    </Modal>
  )
}
function ExportDialog({ onClose, onSave }: any) {
  const [range, setRange] = useState<{ start: NumberDraft; end: NumberDraft; includeDrafts: boolean }>({
    start: 1,
    end: 50,
    includeDrafts: true,
  })
  const validRange = integerInRange(range.start, 1, 1995) && integerInRange(range.end, range.start, 1995)
  return (
    <Modal
      title={t("把故事，带到更远的地方")}
      description={t("按章节范围导出当前卷正文，格式为 Markdown（.md）。")}
      onClose={onClose}
    >
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={range.includeDrafts}
          onChange={(e) => setRange({ ...range, includeDrafts: e.target.checked })}
        />
        {t("包含已保存的本地草稿")}
      </label>
      <div className="export-illustration">
        <BookOpen size={38} strokeWidth={1} />
        <span>{t("从第一笔，到这一刻。")}</span>
      </div>
      <div className="two-fields">
        <label className="field">
          <span>{t("起始章节")}</span>
          <input
            type="number"
            min={1}
            max={1995}
            value={range.start}
            onChange={(e) => setRange({ ...range, start: numberDraft(e.target.value) })}
          />
        </label>
        <label className="field">
          <span>{t("结束章节")}</span>
          <input
            type="number"
            min={range.start || 1}
            max={1995}
            value={range.end}
            onChange={(e) => setRange({ ...range, end: numberDraft(e.target.value) })}
          />
        </label>
      </div>
      <footer className="modal-actions">
        <Button onClick={onClose}>{t("取消")}</Button>
        <Button variant="primary" disabled={!validRange} onClick={() => onSave(range)}>
          <Download size={15} />
          {t("导出正文")}
        </Button>
      </footer>
    </Modal>
  )
}
function CardEditorActions({dirty, onClose, onSave}: {dirty:boolean;onClose:()=>void;onSave:()=>Promise<unknown>}) {
  const {pending, once} = useSingleAction()
  const cancel = useModalEditor(dirty,pending,onClose)
  return <footer className="modal-actions">
    <Button disabled={pending} onClick={cancel}>{t("取消")}</Button>
    <Button disabled={pending} variant="primary" onClick={()=>once(onSave)}>
      <Save size={15} />{t("保存设定")}
    </Button>
  </footer>
}
function CardDialog({ card, projectId, snapshot, onClose, onSave }: any) {
  const [value, setValue] = useState({ ...card, expectedVersion: card.version })
  const original = useRef(value)
  const actions = <CardEditorActions dirty={value!==original.current} onClose={onClose} onSave={()=>onSave(value)} />
  if (card.character?.state) return (
    <Modal title={card.title} onClose={onClose} wide className="character-detail-dialog">
      <CharacterDetails {...{card, projectId, snapshot, onClose, onSave}} />
    </Modal>
  )
  if (value.type === 'chapter-collection' && Array.isArray(value.chapters) && value.chapters.length)
    return (
      <Modal
        title={card.title}
        description={
          card.__candidate
            ? t("待采纳候选，可查看完整资料；保存修改不会自动采纳。")
            : t("正式设定的修改会触发依赖检查，稳定身份与版本由程序保护。")
        }
        onClose={onClose}
        wide
        className="chapter-collection-dialog"
      >
        <ChapterCollectionEditor value={value} onChange={setValue} />
        {actions}
      </Modal>
    )
  return (
    <Modal
      title={card.title}
      description={
        card.__candidate
          ? t("待采纳候选，可查看完整资料；保存修改不会自动采纳。")
          : t("正式设定的修改会触发依赖检查，稳定身份与版本由程序保护。")
      }
      onClose={onClose}
      wide
    >
      <label className="field">
        <span>{t("卡片名称")}</span>
        <input
          readOnly={value.type === 'unit-memory'}
          value={value.title}
          onChange={(e) =>
            setValue({
              ...value,
              title: e.target.value,
            })
          }
        />
      </label>
      <MarkdownField
        label={t("设定正文 · Markdown")}
        value={value.content}
        onChange={(text) => setValue({ ...value, content: text })}
      />
      {actions}
    </Modal>
  )
}
function DeleteProseDialog({ projectId, onClose, run, onDeleted }: any) {
  const [mode, setMode] = useState('latest'),
    [amount, setAmount] = useState<NumberDraft>(20),
    [preview, setPreview] = useState<any>(null)
  const {pending,once}=useSingleAction()
  const validAmount = mode === 'all' || integerInRange(amount, 1, 200000)
  const deleteInput = { projectId, mode, ...(mode === 'latest' ? { count: amount } : {}) }
  const prepare = () => run(async () => setPreview(await request('prose.delete-preview', deleteInput)))
  const remove = () =>
    run(async () => {
      const result = await request('prose.delete', {
        ...deleteInput,
        token: preview.preview.token,
        bufferHash: preview.bufferHash,
      })
      for (const chapter of result.deletedChapters ?? [])
        localStorage.removeItem(`dragon:editor:${projectId}:${chapter.volume}:${chapter.number}`)
      await onDeleted()
    })
  return (
    <Modal
      title={t("清理正文与关联记忆")}
      description={t("仅删除选定正文与相关记忆，设定卡和规划会保留。此操作不保留恢复备份。")}
      onClose={()=>{if(!pending)onClose()}}
    >
      <div className="segment-control">
        <button disabled={pending}
          className={mode === 'latest' ? 'active' : ''}
          onClick={() => {
            setMode('latest')
            setPreview(null)
          }}
        >
          {t("最新若干章")}
        </button>
        <button disabled={pending}
          className={mode === 'all' ? 'active' : ''}
          onClick={() => {
            setMode('all')
            setPreview(null)
          }}
        >
          {t("全部正文")}
        </button>
      </div>
      {mode === 'latest' && (
        <label className="field">
          <span>{t("最新章节数量")}</span>
          <input disabled={pending}
            type="number"
            min={1}
            max={200000}
            value={amount}
            onChange={(e) => {
              setAmount(numberDraft(e.target.value))
              setPreview(null)
            }}
          />
        </label>
      )}
      {preview && (
        <div className="notice error-notice">
          <AlertCircle size={17} />
          <div>
            {t("将删除")} {preview.preview.chapters} {t("章正文、")}{preview.preview.memoryCards} {t("张单元记忆及关联事实。")}
            <br />
            {preview.preview.ranges.map((r: any) => `${r.title}：第${r.from}—${r.to}章`).join('；')}
          </div>
        </div>
      )}
      <footer className="modal-actions">
        <Button disabled={pending} onClick={onClose}>{t("取消")}</Button>
        {preview ? (
          <Button className="danger-button" disabled={pending} onClick={()=>once(remove)}>
            <Trash2 size={15} />
            {t("确认永久删除")}
          </Button>
        ) : (
          <Button disabled={pending||!validAmount} onClick={()=>once(prepare)}>
            <Eye size={15} />
            {t("预览删除范围")}
          </Button>
        )}
      </footer>
    </Modal>
  )
}
