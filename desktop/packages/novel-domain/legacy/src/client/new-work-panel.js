export function createNewWorkPanel({React,h,Field,fill,Audit}) {
function NewWorkPanel(props) {
  const { t, data } = props
  const [open, setOpen] = React.useState(false), [title, setTitle] = React.useState(''), [idea, setIdea] = React.useState('')
  const [connectionId, setConnectionId] = React.useState(''), [profiles, setProfiles] = React.useState([]), [preset, setPreset] = React.useState(null)
  const [useSessionApi, setUseSessionApi] = React.useState(false)
  const [volumeCount,setVolumeCount]=React.useState(8),[chapterCount,setChapterCount]=React.useState(120)
  const [location, setLocation] = React.useState('session'), [review, setReview] = React.useState(null), [reason, setReason] = React.useState(''), [busy, setBusy] = React.useState(false)
  const [workspace, setWorkspace] = React.useState({ phase: 'loading', root: '', managedRoot: '', source: '', reason: '' })
  const [assisting, setAssisting] = React.useState(false), [undo, setUndo] = React.useState(null), [assistNotice, setAssistNotice] = React.useState('')
  const [assistAudit,setAssistAudit]=React.useState(null)
  const assistRun = React.useRef(null), inputVersion = React.useRef(0)
  const epoch = React.useRef(0), lock = React.useRef(false)
  React.useEffect(() => {
    const current = ++epoch.current; lock.current = false; setBusy(false); setAssisting(false); setUndo(null); setAssistNotice(''); setReview(null);setAssistAudit(null)
    if (open) Promise.resolve().then(() => data.workshopPreferences?.({})).then(result => {
      if (current !== epoch.current) return
      if (result?.ok) {setProfiles(result.profiles ?? []);setUseSessionApi(result.useSessionApi===true)} else setReason(result?.reason ?? t('creative.unavailable'))
    }, error => { if (current === epoch.current) setReason(String(error.message ?? error)) })
    if (open) {
      setWorkspace({ phase: 'loading', root: '', managedRoot: '', source: '', reason: '' })
      Promise.resolve().then(() => typeof data.newWorkWorkspace === 'function' ? data.newWorkWorkspace({}) : { ok: true, root: '', source: 'managed' }).then(result => {
        if (!result?.ok) throw Error(result?.reason || t('creative.unavailable'))
        if (current === epoch.current) setWorkspace({ ...result, phase: 'done', reason: '' })
      }).catch(error => { if (current === epoch.current) setWorkspace({ phase: 'failed', root: '', managedRoot: '', source: '', reason: String(error.message ?? error) }) })
    }
    return () => {
      epoch.current++
      const active = assistRun.current
      if (active) { active.cancelled = true; Promise.resolve().then(() => active.data.stopNewWorkSuggestion?.({ requestId: active.requestId })).catch(() => {}) }
      assistRun.current = null
    }
  }, [open, data, props.root, props.sessionId])
  const change = setter => event => { inputVersion.current++; setter(event.target.value); setReview(null); setUndo(null); setAssistNotice(''); setReason('') }
  const normalizedChapters=Number(chapterCount)>0&&Number(chapterCount)<=1995?Math.ceil(Number(chapterCount)/15)*15:null
  const validScale=Number.isInteger(Number(volumeCount))&&Number(volumeCount)>=1&&Number(volumeCount)<=99&&normalizedChapters!==null
  const suggest = async () => {
    if (lock.current || typeof data.suggestNewWork !== 'function') return
    const current = epoch.current, version = inputVersion.current, original = { title, idea }
    const active = { requestId: `idea-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`, data, cancelled: false }
    assistRun.current = active; lock.current = true; setBusy(true); setAssisting(true); setReason(''); setAssistNotice('');setAssistAudit(null)
    try {
      const result = await data.suggestNewWork({ ...original, requestId: active.requestId, connectionId, ...(preset ? { presetText: preset.text, presetName: preset.name } : {}) })
      if (current !== epoch.current) return
      if (version !== inputVersion.current) { setAssistNotice(t('newWork.assistChanged')); return }
      if(result?.diagnostics||result?.raw)setAssistAudit({diagnostics:result.diagnostics,usage:result.usageNormalized,raw:result.raw??''})
      if(active.cancelled)return
      if (!result?.ok) throw Error(result?.reason || t('common.actionFailed'))
      if (typeof result.title !== 'string' || !result.title.trim() || typeof result.idea !== 'string' || !result.idea.trim()) throw Error(t('common.actionFailed'))
      setTitle(result.title); setIdea(result.idea); setUndo(original); setReview(null); setAssistNotice(t('newWork.assistDone'))
    } catch (error) { if (current === epoch.current && !active.cancelled) setReason(String(error.message ?? error)) }
    finally { if (current === epoch.current) { if (assistRun.current === active) assistRun.current = null; lock.current = false; setBusy(false); setAssisting(false) } }
  }
  const stopSuggestion = async () => {
    const active = assistRun.current, current = epoch.current
    if (!active || active.cancelled) return
    active.cancelled = true; setAssistNotice(t('newWork.assistStopped'))
    try { const result = await active.data.stopNewWorkSuggestion?.({ requestId: active.requestId }); if (current === epoch.current && result?.ok === false) setReason(result.reason || t('common.actionFailed')) }
    catch (error) { if (current === epoch.current) setReason(String(error.message ?? error)) }
  }
  const selectPreset = async event => {
    const file = event.target.files?.[0]; event.target.value = ''
    if (!file || lock.current) return
    const current = epoch.current; lock.current = true; setBusy(true); setReview(null); setReason('')
    try {
      if (!/\.json$/i.test(file.name) || file.size === 0 || file.size > 2 * 1024 * 1024) throw Error(t('newWork.presetSize'))
      const text = await file.text()
      if (current === epoch.current) setPreset({ name: file.name, text })
    } catch (error) { if (current === epoch.current) { setPreset(null); setReason(String(error.message ?? error)) } }
    finally { if (current === epoch.current) { lock.current = false; setBusy(false) } }
  }
  const run = async action => {
    if (lock.current || (action === 'create' && !review)) return
    const current = epoch.current; lock.current = true; setBusy(true); setReason('')
    try {
      const payload = { title, idea, connectionId, location, workflowVersion:2,volumeCount:Number(volumeCount),chapterCount:Number(chapterCount), ...(preset ? { presetName: preset.name, presetText: preset.text } : {}), ...(location === 'granted' ? { workspaceGrant: props.binding?.workspaceGrant } : {}) }
      const result = action === 'preview' ? await data.previewNewWork(payload) : await data.createNewWork({ reviewId: review.reviewId, planDigest: review.planDigest })
      if (current !== epoch.current) return
      if (!result?.ok) throw Error(result?.reason ?? t('common.actionFailed'))
      if (action === 'preview') setReview(result)
      else props.onCreated?.(result)
    } catch (error) { if (current === epoch.current) { setReview(null); setReason(String(error.message ?? error)) } }
    finally { if (current === epoch.current) { lock.current = false; setBusy(false) } }
  }

  return h('section', { className: props.compact ? open ? 'dsw-new-work dsw-new-work-inline dsw-new-work-expanded' : 'dsw-new-work dsw-new-work-inline' : 'dsw-card dsw-new-work', 'aria-busy': busy },
    h('div', { className: props.compact && !open ? 'dsw-main-create-trigger' : 'dsw-actions' },
      h('button', { id: 'dsw-new-work-open', type: 'button', className: 'dsw-button', 'aria-expanded': open, 'aria-controls': 'dsw-new-work-form', disabled: busy && !assisting, onClick: () => setOpen(value => !value) }, t('newWork.title'))),
    open ? h('div', { id: 'dsw-new-work-form', className: 'dsw-new-work-studio' },
      h('header', { className: 'dsw-new-work-intro' }, h('h3', null, t('newWork.startTitle')), h('p', null, t('newWork.flow'))),
      h('div', { className: 'dsw-new-work-layout' },
        h('div', { className: 'dsw-new-work-main' },
          h('section', { className: 'dsw-new-work-group' }, h('h4', null, t('newWork.originSection')),
            h(Field, { id: 'dsw-new-work-title', label: t('newWork.bookTitle') }, h('input', { id: 'dsw-new-work-title', className: 'dsw-input', value: title, maxLength: 80, disabled: busy, onChange: change(setTitle) })),
            h(Field, { id: 'dsw-new-work-idea', label: t('newWork.idea') }, h('textarea', { id: 'dsw-new-work-idea', className: 'dsw-textarea', value: idea, rows: 7, disabled: busy, onChange: change(setIdea) })),
            h('p', null, t('newWork.originHint')),
            h('div', { className: 'dsw-new-work-assist' }, h('div', { className: 'dsw-main-create-trigger' },
              h('button', { id: 'dsw-new-work-assist', type: 'button', className: 'dsw-button', disabled: busy || typeof data.suggestNewWork !== 'function', 'aria-busy': assisting, onClick: suggest }, t(assisting ? 'newWork.assisting' : title.trim() || idea.trim() ? 'newWork.polish' : 'newWork.generate')),
              assisting ? h('button', { id: 'dsw-new-work-assist-stop', type: 'button', className: 'dsw-button', disabled: assistRun.current?.cancelled === true, onClick: stopSuggestion }, t('creative.stop')) : null,
              undo ? h('button', { id: 'dsw-new-work-undo', type: 'button', className: 'dsw-button', disabled: busy, onClick: () => { inputVersion.current++; setTitle(undo.title); setIdea(undo.idea); setUndo(null); setReview(null); setAssistNotice(''); setReason('') } }, t('newWork.undo')) : null),
              h('span', { className: 'dsw-muted' }, t('newWork.assistHint')), assistNotice ? h('span', { className: 'dsw-muted', role: 'status' }, assistNotice) : null),
            assistAudit ? h('details', { id: 'dsw-new-work-ai-audit', className: 'dsw-v4 dsw-v4-panel' }, h('summary', null, t('v2.newWorkAIAudit')),
              Audit && assistAudit.diagnostics ? h(Audit, { props, diagnostics: assistAudit.diagnostics, usage: assistAudit.usage }) : null,
              assistAudit.raw ? h('details', null, h('summary', null, t('v2.rawCandidate')), h('pre', { className: 'dsw-v2-stream' }, assistAudit.raw)) : null) : null)),
        h('div', { className: 'dsw-new-work-side' },
          h('fieldset', { className: 'dsw-new-work-scale', 'data-create-scale': true }, h('legend', null, t('v2.newScaleTitle')),
            h('div', { className: 'dsw-new-work-scale-body' },
              h('div', { className: 'dsw-new-work-scale-presets' }, [[8,120,'scaleLong'],[8,60,'scaleBalanced'],[4,60,'scaleShort']].map(([volumes,chapters,label]) => h('button', { key: label, type: 'button', className: 'dsw-button', disabled: busy, 'aria-pressed': Number(volumeCount) === volumes && normalizedChapters === chapters, onClick: () => { inputVersion.current++; setVolumeCount(volumes); setChapterCount(chapters); setReview(null); setReason('') } }, h('span', null, t(`newWork.${label}`)), h('small', null, `${volumes} × ${chapters}`)))),
              h('div', { className: 'dsw-new-work-scale-fields' },
                h(Field, { id: 'dsw-new-work-volume-count', label: t('v2.volumeCount') }, h('input', { id: 'dsw-new-work-volume-count', type: 'number', min: 1, max: 99, step: 1, className: 'dsw-input', value: volumeCount, disabled: busy, onChange: change(setVolumeCount) })),
                h(Field, { id: 'dsw-new-work-chapter-count', label: t('v2.chaptersPerVolume') }, h('input', { id: 'dsw-new-work-chapter-count', type: 'number', min: 1, max: 1995, step: 15, className: 'dsw-input', value: chapterCount, disabled: busy, onChange: change(setChapterCount), onBlur: () => { if (normalizedChapters !== null) setChapterCount(normalizedChapters) } }))),
              validScale ? h('div', { className: 'dsw-new-work-scale-summary', role: 'status' }, h('strong', null, `${volumeCount} ${t('v2.volumes')} × ${normalizedChapters} ${t('v2.chapters')}`),
                h('dl', { className: 'dsw-new-work-scale-totals' }, [[t('newWork.totalChapters'), Number(volumeCount)*normalizedChapters],[t('v2.unitsPerVolume'), normalizedChapters/15],[t('newWork.chaptersPerUnit'), 15]].map(([label,value]) => h('div', { key: label }, h('dt', null, label), h('dd', null, String(value)))))) : h('p', { className: 'dsw-note dsw-note-warn', role: 'status' }, t('v2.newScaleInvalid')),
              h('p', { className: 'dsw-muted' }, t('v2.newScaleHint')))),
          h('section', { className: 'dsw-new-work-group' }, h('h4', null, t('newWork.optionsSection')),
            h(Field, { id: 'dsw-new-work-model', label: t('newWork.model') }, h('select', { id: 'dsw-new-work-model', className: 'dsw-input', value: useSessionApi ? '' : connectionId, disabled: busy || useSessionApi, onChange: change(setConnectionId) },
              h('option', { value: '' }, t(useSessionApi ? 'preferences.useSessionApi' : 'newWork.defaultModel')), ...profiles.map(profile => h('option', { key: profile.id, value: profile.id }, profile.name || profile.model)))),
            useSessionApi ? h('p', { className: 'dsw-muted' }, t('preferences.sessionApiActive')) : null,
            profiles.length === 0 && !useSessionApi ? h('button', { type: 'button', className: 'dsw-button', disabled: busy, onClick: () => props.setScreen?.('preferences') }, t('newWork.configure')) : null,
            h(Field, { id: 'dsw-new-work-location', label: t('newWork.location') }, h('select', { id: 'dsw-new-work-location', className: 'dsw-input', value: location, disabled: busy, onChange: change(setLocation) },
              h('option', { value: 'session' }, t(workspace.source === 'bound' ? 'newWork.boundLocation' : 'newWork.sessionLocation')), h('option', { value: 'managed' }, t('newWork.managed')), props.binding?.workspaceGrant ? h('option', { value: 'granted' }, t('newWork.granted')) : null)),
            location === 'session' ? h('p', { className: workspace.reason ? 'dsw-note dsw-note-warn' : 'dsw-muted dsw-path', role: workspace.reason ? 'alert' : 'status' }, workspace.reason || (workspace.phase === 'loading' ? t('newWork.readingLocation') : workspace.source === 'managed' ? fill(t('newWork.fallbackLocation'), { root: workspace.root }) : workspace.root)) : location === 'managed' && workspace.managedRoot ? h('p', { className: 'dsw-muted dsw-path' }, workspace.managedRoot) : null,
            h(Field, { id: 'dsw-new-work-preset', label: t('newWork.preset') }, h('input', { id: 'dsw-new-work-preset', type: 'file', accept: '.json,application/json', disabled: busy, onChange: selectPreset })),
            h('p', { className: 'dsw-muted' }, preset?.name ?? t('newWork.builtin')),
            preset ? h('button', { type: 'button', className: 'dsw-button', disabled: busy, onClick: () => { setPreset(null); setReview(null) } }, t('newWork.removePreset')) : null))),
      review ? h('div', { className: 'dsw-new-work-review', role: 'status' }, h('p', { className: 'dsw-path' }, `${t('newWork.location')}：${review.root}`), h('p', null, `${review.model} · ${review.presetName} · P0`), review.scale ? h('p', null, `${review.scale.volumeCount} ${t('v2.volumes')} × ${review.scale.chapterCount} ${t('v2.chapters')} · ${review.scale.totalChapters} ${t('v2.chapters')} · ${t('v2.newScaleWillLock')}`) : null) : null,
      reason ? h('p', { className: 'dsw-note dsw-note-warn', role: 'alert' }, reason) : null,
      h('footer', { className: 'dsw-new-work-footer' }, h('p', null, t('newWork.reviewHint')), h('div', { className: 'dsw-actions' },
        h('button', { id: 'dsw-new-work-preview', type: 'button', className: 'dsw-button', disabled: busy || !title.trim() || !idea.trim() || !validScale || (location === 'session' && workspace.phase !== 'done'), onClick: () => run('preview') }, t('newWork.preview')),
        h('button', { id: 'dsw-new-work-create', type: 'button', className: 'dsw-button dsw-button-primary', disabled: busy || !review, onClick: () => run('create') }, t('newWork.create'))))) : null)

}

return NewWorkPanel
}
