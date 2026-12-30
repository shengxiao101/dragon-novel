/** Model connections, generation defaults and local tools in one settings workspace. */
export function createWorkshopPreferences({ React, h, Field, ProjectRecyclePanel, ComfySettings }) {
  const empty = () => ({ id: `connection-${Date.now().toString(36)}`, name: '', baseUrl: '', model: '', apiKey: '', protocol: 'chat-completion', contextLimit: 32768, outputReserve: 4096, timeout: 120, maxRetries: 2, textTemplate: {}, logitBiasSupported: false })
  return function PreferencesScreen(props) {
    const { t, data } = props
    const [config, setConfig] = React.useState({ revision: 0, profiles: [], defaults: {} })
    const [draft, setDraft] = React.useState(empty), [template, setTemplate] = React.useState('{}')
    const [section, setSection] = React.useState(() => props.screenState?.get('workshop:preferences-section') ?? 'connections')
    const [busy, setBusy] = React.useState(false), [reason, setReason] = React.useState(''), [note, setNote] = React.useState('')
    const [test, setTest] = React.useState({ phase: 'idle', id: '', message: '' })
    const epoch = React.useRef(0), lock = React.useRef(false)
    const choose = profile => { setDraft({ ...profile, apiKey: '', clearKey: false }); setTemplate(JSON.stringify(profile.textTemplate ?? {}, null, 2)); setReason(''); setNote(''); setTest({ phase: 'idle', id: '', message: '' }) }
    React.useEffect(() => {
      const current = ++epoch.current
      lock.current = false; setBusy(false)
      Promise.resolve().then(() => data.workshopPreferences?.({})).then(result => {
        if (current !== epoch.current) return
        if (!result?.ok) throw Error(result?.reason || t('creative.unavailable'))
        setConfig(result)
        const initial = result.profiles?.find(profile => profile.id === result.defaults?.global) ?? result.profiles?.[0]
        if (initial) choose(initial)
      }).catch(error => { if (current === epoch.current) setReason(String(error.message ?? error)) })
      return () => { epoch.current++ }
    }, [data])
    const navigate = value => { setSection(value); props.screenState?.set('workshop:preferences-section', value) }
    const update = (key, value) => { setDraft(previous => ({ ...previous, [key]: value })); setNote(''); setReason('') }
    const saved = config.profiles.some(profile => profile.id === draft.id)
    const run = async (action, payload = {}) => {
      if (lock.current) return
      const current = epoch.current, testing = action === 'test-saved' || action === 'test-session'
      const testId = action === 'test-session' ? 'session' : draft.id
      lock.current = true; setBusy(true); setReason(''); setNote('')
      if (testing) setTest({ phase: 'pending', id: testId, message: t('preferences.testing') })
      try {
        let result
        if (testing) {
          if (typeof data.testWorkshopConnection !== 'function') throw Error(t('creative.unavailable'))
          result = await data.testWorkshopConnection(action === 'test-session' ? { source: 'session' } : { source: 'saved', connectionId: draft.id })
        } else if (action === 'save') {
          result = await data.saveWorkshopPreferences({ revision: config.revision, profile: { ...draft, textTemplate: JSON.parse(template) }, defaults: config.profiles.length === 0 ? { global: draft.id } : undefined })
        } else if (action === 'migrate') result = await data.migrateWorkshopPreferences({ revision: config.revision })
        else result = await data.saveWorkshopPreferences({ revision: config.revision, ...payload })
        if (current !== epoch.current) return
        if (!result?.ok) throw Error(result?.reason || t('common.actionFailed'))
        if (testing) setTest({ phase: 'success', id: testId, message: `${t('preferences.connected')}${result.model ? ` · ${result.model}` : ''}${Number.isFinite(result.elapsedMs) ? ` · ${result.elapsedMs} ms` : ''}` })
        else {
          setConfig(result); setDraft(previous => ({ ...previous, apiKey: '', clearKey: false })); setNote(t('preferences.saved'))
          if (action === 'delete') choose(result.profiles?.[0] ?? empty())
          if (action === 'migrate' && result.profiles?.length) choose(result.profiles.at(-1))
        }
      } catch (error) {
        if (current === epoch.current) {
          const message = String(error.message ?? error)
          if (testing) setTest({ phase: 'failed', id: testId, message })
          else setReason(message)
        }
      } finally { if (current === epoch.current) { lock.current = false; setBusy(false) } }
    }
    const stop = async () => {
      const current = epoch.current
      setTest(previous => ({ ...previous, message: t('preferences.stoppingTest') }))
      try {
        const result = await data.stopWorkshopConnection?.({})
        if (current === epoch.current && result?.ok === false) setTest(previous => ({ ...previous, phase: 'failed', message: result.reason || t('common.actionFailed') }))
      } catch (error) { if (current === epoch.current) setTest(previous => ({ ...previous, phase: 'failed', message: String(error.message ?? error) })) }
    }
    const feedback = id => test.id === id && test.phase !== 'idle' ? h('div', {
      id: `dsw-connection-test-result-${id}`, className: `dsw-connection-test-result dsw-note ${test.phase === 'failed' ? 'dsw-note-danger' : test.phase === 'success' ? 'dsw-note-ok' : ''}`,
      role: test.phase === 'failed' ? 'alert' : 'status', 'aria-live': 'polite', 'data-test-phase': test.phase,
    }, h('strong', null, test.message), test.phase === 'pending' ? h('p', null, t('preferences.testingHint')) : null,
    test.phase === 'pending' ? h('button', { type: 'button', className: 'dsw-button', onClick: stop }, t('creative.stop')) : null) : null
    const input = (key, type = 'text') => h(Field, { id: `dsw-connection-${key}`, label: t(`preferences.${key}`) }, h('input', {
      id: `dsw-connection-${key}`, type, className: 'dsw-input', value: draft[key] ?? '', disabled: busy,
      autoComplete: type === 'password' ? 'new-password' : undefined, onChange: event => update(key, type === 'number' ? Number(event.target.value) : event.target.value),
    }))
    const options = () => [h('option', { key: 'default', value: '' }, t('preferences.inherit')), ...config.profiles.map(profile => h('option', { key: profile.id, value: profile.id }, `${profile.name} · ${profile.model}`))]
    const binding = (task, work) => h(Field, { key: task, id: `dsw-${work ? 'work-' : ''}default-${task}`, label: t(`preferences.task.${task}`) }, h('select', {
      id: `dsw-${work ? 'work-' : ''}default-${task}`, className: 'dsw-input', value: (work ? config.works?.[props.root] : config.defaults)?.[task] ?? '',
      disabled: busy || work && !props.root || config.useSessionApi === true,
      onChange: event => run('defaults', work ? { workBinding: { root: props.root, taskType: task, connectionId: event.target.value } } : { defaults: { [task]: event.target.value } }),
    }, ...options()))
    const panel = (id, title, description, ...children) => h('section', { id: `dsw-preferences-${id}`, className: 'dsw-preferences-panel', hidden: section !== id, 'aria-labelledby': `dsw-preferences-heading-${id}` },
      h('header', { className: 'dsw-preferences-panel-heading' }, h('h3', { id: `dsw-preferences-heading-${id}` }, title), h('p', null, description)), ...children)
    const checkbox = (key, label) => h('label', { className: 'dsw-checkbox-row', htmlFor: `dsw-connection-${key}` }, h('input', { id: `dsw-connection-${key}`, type: 'checkbox', checked: draft[key] === true, disabled: busy, onChange: event => update(key, event.target.checked) }), h('span', null, label))
    return h('section', { className: 'dsw-screen dsw-preferences-studio' },
      h('header', { className: 'dsw-preferences-hero' }, h('div', null, h('span', { className: 'dsw-preferences-eyebrow' }, t('preferences.studioEyebrow')), h('h2', null, t('preferences.studioTitle')), h('p', null, t('preferences.studioHint'))), h('span', { className: 'dsw-v2-tag' }, t(config.useSessionApi ? 'preferences.sessionSource' : 'preferences.savedSource'))),
      h('div',{className:'dsw-preferences-workspace'},
      h('nav', { className: 'dsw-preferences-nav', 'aria-label': t('preferences.studioTitle') }, ['connections', 'defaults', 'image', 'project'].map(id => h('button', { key: id, type: 'button', className: 'dsw-button', 'aria-current': section === id ? 'page' : undefined, 'aria-controls': `dsw-preferences-${id}`, onClick: () => navigate(id) }, t(`preferences.section.${id}`)))),
      h('main',{className:'dsw-preferences-content'},
      reason ? h('p', { role: 'alert', className: 'dsw-note dsw-note-danger' }, reason) : null,
      note ? h('p', { role: 'status', className: 'dsw-note dsw-note-ok' }, note) : null,
      panel('connections', t('preferences.connections'), t('preferences.connectionsHint'),
        h('section', { className: 'dsw-preferences-source' }, h('div', null, h('label', { className: 'dsw-checkbox-row', htmlFor: 'dsw-use-session-api' }, h('input', { id: 'dsw-use-session-api', type: 'checkbox', checked: config.useSessionApi === true, disabled: busy, 'aria-describedby': 'dsw-session-api-hint', onChange: event => run('defaults', { useSessionApi: event.target.checked }) }), h('strong', null, t('preferences.useSessionApi'))), h('p', { id: 'dsw-session-api-hint' }, t('preferences.sessionApiHint'))),
          h('button', { id: 'dsw-session-connection-test', type: 'button', className: 'dsw-button', disabled: busy, onClick: () => run('test-session') }, t(test.id === 'session' && test.phase === 'pending' ? 'preferences.testing' : 'preferences.testSession'))), feedback('session'),
        h('div', { className: 'dsw-connections-workspace' },
          h('aside', { className: 'dsw-connections-library' }, h('div', { className: 'dsw-connections-library-heading' }, h('strong', null, t('preferences.savedConnections')), h('span', null, String(config.profiles.length))),
            h('button', { id: 'dsw-connection-new', type: 'button', className: 'dsw-button', disabled: busy, onClick: () => choose(empty()) }, t('preferences.new')),
            !config.profiles.length ? h('p', { className: 'dsw-muted' }, t('preferences.noConnections')) : null,
            ...config.profiles.map(profile => h('button', { key: profile.id, type: 'button', className: 'dsw-connection-item', 'aria-pressed': draft.id === profile.id, disabled: busy, onClick: () => choose(profile) }, h('strong', null, profile.name || profile.model), h('span', null, profile.model), h('small', null, t(profile.keyConfigured ? 'preferences.keySet' : 'preferences.keyMissing')))),
            h('details', null, h('summary', null, t('preferences.migrate')), h('p', { className: 'dsw-muted' }, t('preferences.migrationHint')), h('button', { type: 'button', className: 'dsw-button', disabled: busy, onClick: () => run('migrate') }, t('preferences.migrate')))),
          h('div', { className: 'dsw-connection-editor', 'aria-busy': busy }, h('div', { className: 'dsw-preferences-section-heading' }, h('h4', null, saved ? draft.name || t('preferences.edit') : t('preferences.new')), h('span', { className: 'dsw-v2-tag' }, t(saved ? 'preferences.savedConnection' : 'preferences.newConnection'))),
            h('div', { className: 'dsw-preferences-form-grid' }, input('name'), input('model'), h('div', { className: 'dsw-preferences-wide' }, input('baseUrl')), h('div', { className: 'dsw-preferences-wide' }, input('apiKey', 'password'), h('p', { className: 'dsw-muted' }, t('preferences.keyHint')))),
            h('div', { className: 'dsw-preferences-checks' }, checkbox('clearKey', t('preferences.clearKey'))),
            h('section', { className: 'dsw-connection-limits' }, h('h4', null, t('preferences.limitsTitle')), h('div', { className: 'dsw-preferences-form-grid' }, input('contextLimit', 'number'), input('outputReserve', 'number'))),
            h('details', { className: 'dsw-preferences-advanced' }, h('summary', null, t('preferences.advanced')), h('div', { className: 'dsw-preferences-form-grid' },
              h(Field, { id: 'dsw-connection-protocol', label: t('preferences.protocol') }, h('select', { id: 'dsw-connection-protocol', className: 'dsw-input', value: draft.protocol, disabled: busy, onChange: event => update('protocol', event.target.value) }, h('option', { value: 'chat-completion' }, 'Chat Completions'), h('option', { value: 'text-completion' }, 'Text Completions'))), input('timeout', 'number'), input('maxRetries', 'number')),
              checkbox('logitBiasSupported', t('preferences.logitBiasSupported')),
              draft.protocol === 'text-completion' ? h(Field, { id: 'dsw-connection-template', label: t('preferences.textTemplate') }, h('textarea', { id: 'dsw-connection-template', className: 'dsw-input', rows: 5, value: template, disabled: busy, onChange: event => setTemplate(event.target.value) })) : null),
            h('div', { className: 'dsw-connection-editor-actions' }, h('button', { id: 'dsw-connection-save', type: 'button', className: 'dsw-button dsw-button-primary', disabled: busy, onClick: () => run('save') }, t('preferences.save')),
              h('button', { id: 'dsw-connection-test', type: 'button', className: 'dsw-button', disabled: busy || !saved, 'aria-describedby': 'dsw-connection-test-hint', onClick: () => run('test-saved') }, t(test.id === draft.id && test.phase === 'pending' ? 'preferences.testing' : 'preferences.test'))),
            h('p', { id: 'dsw-connection-test-hint', className: 'dsw-muted' }, t('preferences.savedTestHint')), feedback(draft.id),
            saved ? h('details', { className: 'dsw-connection-remove' }, h('summary', null, t('preferences.remove')), h('p', { className: 'dsw-muted' }, t('preferences.removeHint')), h('button', { type: 'button', className: 'dsw-button dsw-button-danger', disabled: busy, onClick: () => run('delete', { deleteId: draft.id }) }, t('preferences.remove'))) : null))),
      panel('defaults', t('preferences.defaults'), t('preferences.defaultsHint'),
        config.useSessionApi ? h('p', { className: 'dsw-note' }, t('preferences.sessionApiActive')) : null,
        h('section', { className: 'dsw-preferences-card' }, h('h4', null, t('preferences.defaults')), h('div', { className: 'dsw-preferences-form-grid' }, ['global', 'setting', 'prose', 'review'].map(task => binding(task, false)))),
        h('section', { className: 'dsw-preferences-card' }, h('h4', null, t('preferences.workDefaults')), h('p', { className: 'dsw-path' }, props.binding?.title || props.root || t('preferences.projectUnbound')), h('div', { className: 'dsw-preferences-form-grid' }, ['setting', 'prose', 'review'].map(task => binding(task, true))))),
      panel('image', t('v2.comfyTitle'), t('v2.comfyHint'), typeof props.data.workflowRead === 'function' ? h(ComfySettings, { props }) : h('p', { className: 'dsw-note' }, t('creative.unavailable'))),
      panel('project', t('preferences.currentProject'), t('preferences.projectHint'), h(ProjectRecyclePanel, props)),
      )),
      h('footer', { className: 'dsw-preferences-footer' }, t('preferences.storageHint')))
  }
}
