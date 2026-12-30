/** General generation rules and skills share one saved preferences revision. */
export function createWorkshopGeneralRules({ React, h, Field }) {
  return function GeneralRulesScreen(props) {
    const { t, data } = props
    const [config, setConfig] = React.useState({ revision: 0, generalGenerationRules: '', defaultGeneralGenerationRules: '', skills: [] })
    const [rules, setRules] = React.useState(''), [skills, setSkills] = React.useState([])
    const [tab, setTab] = React.useState('rules'), [selected, setSelected] = React.useState(null), [drafts, setDrafts] = React.useState({})
    const [query, setQuery] = React.useState(''), [removeId, setRemoveId] = React.useState(null)
    const [loading, setLoading] = React.useState(true), [loaded, setLoaded] = React.useState(false)
    const [busy, setBusy] = React.useState(false), [note, setNote] = React.useState(''), [reason, setReason] = React.useState('')
    const sequence = React.useRef(0), saveLock = React.useRef(false), nextSkill = React.useRef(0), editorRef = React.useRef(null)
    const load = React.useCallback(async () => {
      const ticket = ++sequence.current
      setLoading(true); setReason('')
      try {
        const result = await data.workshopPreferences?.({})
        if (ticket !== sequence.current) return
        if (!result?.ok) throw Error(result?.reason || t('creative.unavailable'))
        setConfig(result); setRules(result.generalGenerationRules ?? ''); setSkills(Array.isArray(result.skills) ? result.skills : []); setLoaded(true)
      } catch (error) { if (ticket === sequence.current) setReason(String(error.message ?? error)) }
      finally { if (ticket === sequence.current) setLoading(false) }
    }, [data, t])
    React.useEffect(() => { void load(); return () => { sequence.current++ } }, [load])
    React.useEffect(() => {
      if (!selected) return
      const editor = editorRef.current
      if (editor?.closest?.('.dsw-workshop')?.clientWidth < 800) editor.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
      editor?.querySelector?.('#dsw-skill-name')?.focus?.({ preventScroll: true })
    }, [selected?.id])
    const blocked = busy || loading || !loaded
    const rulesDirty = rules !== config.generalGenerationRules
    const save = async (nextRules, nextSkills, skillId = null) => {
      if (blocked || saveLock.current) return
      saveLock.current = true; setBusy(true); setReason(''); setNote('')
      const ticket = sequence.current
      try {
        const result = await data.saveWorkshopPreferences({ revision: config.revision, generalGenerationRules: nextRules, skills: nextSkills })
        if (ticket !== sequence.current) return
        if (!result?.ok) throw Error(result?.reason || t('common.actionFailed'))
        setConfig(result); setSkills(result.skills ?? nextSkills)
        if (!skillId) setRules(result.generalGenerationRules ?? nextRules)
        if (skillId) {
          setDrafts(previous => { const next = { ...previous }; delete next[skillId]; return next })
          setSelected((result.skills ?? nextSkills).find(skill => skill.id === skillId) ?? null)
        }
        setRemoveId(null); setNote(t('generalRules.saved'))
      } catch (error) { if (ticket === sequence.current) setReason(String(error.message ?? error)) }
      finally { saveLock.current = false; if (ticket === sequence.current) setBusy(false) }
    }
    const edit = skill => { setSelected(drafts[skill.id] ?? { ...skill }); setRemoveId(null); setNote('') }
    const add = () => {
      const draft = { id: `skill-${Date.now().toString(36)}-${++nextSkill.current}`, name: '', content: '', enabled: true }
      setDrafts(previous => ({ ...previous, [draft.id]: draft })); setSelected(draft); setTab('skills'); setRemoveId(null); setNote('')
    }
    const update = (key, value) => {
      const next = { ...selected, [key]: value }
      const saved = skills.find(skill => skill.id === next.id)
      setSelected(next); setDrafts(previous => { const result = { ...previous }; if (saved && ['name', 'content', 'enabled'].every(field => next[field] === saved[field])) delete result[next.id]; else result[next.id] = next; return result }); setNote('')
    }
    const saveSkill = () => {
      if (!selected?.name?.trim() || !selected?.content?.trim()) { setReason(t('generalRules.skillRequired')); return }
      const value = { ...selected, name: selected.name.trim() }
      const next = skills.some(item => item.id === value.id) ? skills.map(item => item.id === value.id ? value : item) : [...skills, value]
      // A skill save must preserve an unfinished rule draft in the other tab.
      return save(config.generalGenerationRules ?? '', next, value.id)
    }
    const remove = () => save(config.generalGenerationRules ?? '', skills.filter(skill => skill.id !== selected.id), selected.id)
    const cancel = () => {
      setDrafts(previous => { const next = { ...previous }; delete next[selected.id]; return next })
      setSelected(skills.find(skill => skill.id === selected.id) ?? null); setRemoveId(null); setReason('')
    }
    const library = [...skills.map(skill => drafts[skill.id] ?? skill), ...Object.values(drafts).filter(draft => !skills.some(skill => skill.id === draft.id))]
    const filtered = library.filter(skill => `${skill.name} ${skill.content}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    const enabledCount = skills.filter(skill => skill.enabled !== false).length
    const original = selected && skills.find(skill => skill.id === selected.id)
    const skillDirty = selected && (!original || ['name', 'content', 'enabled'].some(key => selected[key] !== original[key]))
    const action = (label, onClick, disabled = blocked, primary = false, extra = {}) => h('button', { type: 'button', className: primary ? 'dsw-button dsw-button-primary' : 'dsw-button', disabled, onClick, ...extra }, label)
    const state = (dirty, enabled) => t(dirty ? 'generalRules.unsaved' : enabled ? 'generalRules.active' : 'generalRules.inactive')
    return h('section', { className: 'dsw-screen dsw-general-rules', 'aria-busy': loading || busy },
      h('header', { className: 'dsw-general-rules-hero' },
        h('div', null, h('span', { className: 'dsw-preferences-eyebrow' }, t('generalRules.eyebrow')), h('h2', null, t('generalRules.title')), h('p', null, t('generalRules.pageHint'))),
        h('span', { className: 'dsw-rules-scope' }, t('generalRules.scope'))),
      h('div', { className: 'dsw-rules-tabs', role: 'tablist', 'aria-label': t('generalRules.title') },
        ['rules', 'skills'].map(id => h('button', { key: id, id: `dsw-rules-tab-${id}`, type: 'button', role: 'tab', className: 'dsw-rules-tab', 'aria-selected': tab === id, 'aria-controls': `dsw-rules-panel-${id}`, tabIndex: tab === id ? 0 : -1, onClick: () => setTab(id), onKeyDown: event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const next = event.key === 'Home' ? 'rules' : event.key === 'End' ? 'skills' : id === 'rules' ? 'skills' : 'rules'; setTab(next); event.currentTarget?.parentElement?.querySelector?.(`#dsw-rules-tab-${next}`)?.focus() } } }, t(id === 'rules' ? 'generalRules.ruleTitle' : 'generalRules.skillsTitle'), h('span', null, id === 'rules' ? '[system]' : String(skills.length))))),
      reason ? h('div', { role: 'alert', className: 'dsw-note dsw-note-danger dsw-rules-feedback' }, h('span', null, reason), !loaded ? action(t('generalRules.retry'), load, loading) : null) : null,
      note ? h('p', { role: 'status', className: 'dsw-note dsw-note-ok' }, note) : null,
      loading ? h('p', { role: 'status', className: 'dsw-muted' }, t('v2.loading')) : null,
      h('div', { id: 'dsw-rules-panel-rules', role: 'tabpanel', 'aria-labelledby': 'dsw-rules-tab-rules', hidden: tab !== 'rules', className: 'dsw-rules-layout' },
        h('section', { className: 'dsw-general-rules-card dsw-rules-document' },
          h('div', { className: 'dsw-rules-document-head' }, h('div', null, h('h3', null, t('generalRules.ruleTitle')), h('p', null, t('generalRules.editorHint'))), h('span', { className: 'dsw-rules-state', 'data-dirty': rulesDirty }, state(rulesDirty, rules.trim()))),
          h(Field, { id: 'dsw-general-rules-editor', label: '[system]' }, h('textarea', { id: 'dsw-general-rules-editor', className: 'dsw-textarea', rows: 12, maxLength: 32000, value: rules, disabled: blocked, spellCheck: false, onChange: event => { setRules(event.target.value); setNote('') } })),
          h('footer', { className: 'dsw-rules-editor-footer' }, h('small', null, `${[...rules].length.toLocaleString()} / 32,000 · ${t('generalRules.characters')}`), action(t(busy ? 'generalRules.saving' : 'generalRules.save'), () => save(rules, skills), blocked || !rulesDirty, true))),
        h('aside', { className: 'dsw-rules-guide' },
          h('section', { className: 'dsw-general-rules-card' }, h('span', { className: 'dsw-v3-eyebrow' }, t('generalRules.application')), h('h3', null, t('generalRules.scope')), h('p', null, t('generalRules.applicationHint')), h('div', { className: 'dsw-rules-guide-status' }, h('span', { className: 'dsw-rules-state' }, state(false, config.generalGenerationRules?.trim())), h('small', null, t('generalRules.savedVersion')))),
          h('section', { className: 'dsw-general-rules-card' }, h('h3', null, t('generalRules.quickActions')), action(t('generalRules.reset'), () => { setRules(config.defaultGeneralGenerationRules ?? ''); setNote('') }), action(t('generalRules.clear'), () => { setRules(''); setNote('') }), h('p', null, t('generalRules.draftHint'))))),
      h('div', { id: 'dsw-rules-panel-skills', role: 'tabpanel', 'aria-labelledby': 'dsw-rules-tab-skills', hidden: tab !== 'skills', className: 'dsw-skills-workspace' },
        h('aside', { className: 'dsw-skills-library' },
          h('div', { className: 'dsw-skills-library-head' }, h('div', null, h('h3', null, t('generalRules.skillsTitle')), h('small', null, `${enabledCount} ${t('generalRules.enabled')} / ${skills.length}`)), action('+', add, blocked, false, { id: 'dsw-skill-add', 'aria-label': t('generalRules.addSkill'), title: t('generalRules.addSkill') })),
          h('input', { id: 'dsw-skills-search', className: 'dsw-input', type: 'search', value: query, 'aria-label': t('generalRules.search'), placeholder: t('generalRules.search'), onChange: event => setQuery(event.target.value) }),
          h('div', { className: 'dsw-general-skill-list' }, filtered.map(skill => h('button', { key: skill.id, type: 'button', className: 'dsw-skill-entry', 'data-skill-id': skill.id, 'aria-pressed': selected?.id === skill.id, disabled: blocked, onClick: () => edit(skill) }, h('span', { className: 'dsw-skill-entry-head' }, h('strong', null, skill.name || t('generalRules.untitled')), h('span', { className: 'dsw-skill-indicator', 'data-enabled': skill.enabled !== false, 'aria-label': t(skill.enabled === false ? 'generalRules.disabled' : 'generalRules.enabled') })), h('small', null, skill.content || t('generalRules.newSkillHint')), drafts[skill.id] ? h('span', { className: 'dsw-skill-draft' }, t('generalRules.unsaved')) : null))),
          !filtered.length ? h('p', { className: 'dsw-skills-list-empty' }, t(query ? 'generalRules.noMatches' : 'generalRules.noSkills')) : null),
        selected ? h('section', { ref: editorRef, className: 'dsw-general-rules-card dsw-general-skill-editor' },
          h('div', { className: 'dsw-rules-document-head' }, h('div', null, h('span', { className: 'dsw-v3-eyebrow' }, t('generalRules.skillEditor')), h('h3', null, selected.name || t('generalRules.untitled'))), h('span', { className: 'dsw-rules-state', 'data-dirty': !!skillDirty }, state(skillDirty, selected.enabled !== false))),
          h(Field, { id: 'dsw-skill-name', label: t('generalRules.skillName') }, h('input', { id: 'dsw-skill-name', className: 'dsw-input', maxLength: 128, value: selected.name, disabled: blocked, onChange: event => update('name', event.target.value) })),
          h(Field, { id: 'dsw-skill-content', label: t('generalRules.skillContent') }, h('textarea', { id: 'dsw-skill-content', className: 'dsw-textarea', rows: 14, maxLength: 32000, value: selected.content, disabled: blocked, onChange: event => update('content', event.target.value) })),
          h('label', { className: 'dsw-rules-enable' }, h('input', { type: 'checkbox', checked: selected.enabled !== false, disabled: blocked, onChange: event => update('enabled', event.target.checked) }), t('generalRules.useSkill')),
          h('footer', { className: 'dsw-rules-editor-footer' }, h('div', { className: 'dsw-actions' }, action(t('generalRules.cancel'), cancel), original ? action(t('generalRules.remove'), () => setRemoveId(selected.id), blocked, false, { className: 'dsw-button dsw-rules-remove' }) : null), action(t(busy ? 'generalRules.saving' : 'generalRules.saveSkill'), saveSkill, blocked || !skillDirty, true)),
          removeId === selected.id ? h('div', { className: 'dsw-note dsw-note-warn dsw-rules-feedback' }, h('span', null, `${t('generalRules.deleteConfirm')} ${selected.name}`), h('div', { className: 'dsw-actions' }, action(t('generalRules.cancel'), () => setRemoveId(null)), action(t('generalRules.remove'), remove, blocked, false, { className: 'dsw-button dsw-button-danger' }))) : null)
          : h('section', { className: 'dsw-general-rules-card dsw-skills-empty' }, h('span', { className: 'dsw-skills-empty-mark', 'aria-hidden': true }, '✦'), h('h3', null, t(skills.length ? 'generalRules.selectSkill' : 'generalRules.startSkills')), h('p', null, t('generalRules.skillsHint')), action(t('generalRules.addSkill'), add, blocked, true)))
    )
  }
}
