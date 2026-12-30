import { PREPARATION_BLUEPRINTS } from '../lib/preparation-blueprints.js'
import {unitMemoryLength} from '../lib/unit-memory-text.js'
import { createMarkdownRenderer } from './markdown-renderer.js'
const unicodeWhitespace=/^\p{White_Space}$/u
function visibleCharacterCount(value) {
  let count=0
  for(const character of value)if(!unicodeWhitespace.test(character))count++
  return count
}
function lineAt(value,target) {
  let start=0
  for(let line=0;line<target;line++){const next=value.indexOf('\n',start);if(next<0)return '';start=next+1}
  const end=value.indexOf('\n',start)
  return value.slice(start,end<0?value.length:end)
}
/** Development source. tools/build-workflow-v2-client.mjs embeds this in the classic client bundle. */
export function createWorkflowV2UI({ React, h, Dialog, FileImportPanel, MainScreen, WorldbookScreen, CharactersScreen, OutlineScreen, downloadText }) {
  // Keep interpolation available when this module is exercised directly in
  // the contract tests.  The bundled client also exposes a shell-level
  // `fill`, but source-module consumers do not share that outer scope.
  const fill = (template, values = {}) => String(template).replace(/\{(\w+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : whole)
  const Markdown=createMarkdownRenderer(h)
  const phases = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6']
  const types = ['direction', 'story', 'character', 'world', 'volume-outline', 'unit', 'chapter-collection']
  const characterFields = ['name','aliases','identity','appearance','personality','motivation','abilities','resources','relationships','pastEvents','currentCondition','knowledge','customFields']
  const characterArrays = ['aliases','abilities','resources','knowledge']
  const beforeCharacterPoint=(a,b)=>Number(a.volume.split('-')[1])<Number(b.volume.split('-')[1])||a.volume===b.volume&&a.number<b.number
  const characterAvailableAt=(card,volume,number)=>{
    if(!card||card.type!=='character'||card.volume!==volume)return false
    const point=card.character?.effectiveFrom??card.availableFrom
    if(!point)return true
    return beforeCharacterPoint(point,{volume,number})||point.volume===volume&&Number(point.number??1)<=Number(number)
  }
  const characterPresentAt=(life,point)=>[...(life?.absences??[]),life].every(period=>!period?.exitAt||!beforeCharacterPoint(period.exitAt,point)||!!period.returnAt&&!beforeCharacterPoint(point,period.returnAt))
  const emptyCharacter = (card) => ({name:card?.title??'',aliases:[],identity:'',appearance:'',personality:'',motivation:'',abilities:[],resources:[],relationships:[],pastEvents:card?.character?'':card?.content??'',currentCondition:'',knowledge:[],customFields:{},...(card?.character?.state??{})})
  function useStored(props, key, initial) {
    const name = `v2:${props.root}:${key}`
    const currentName = React.useRef(name); currentName.current=name
    const [state, setValue] = React.useState(() => ({name,value:props.screenState?.get(name) ?? initial}))
    const read=()=>{const stored=props.screenState?.get(name);return stored===undefined?(state.name===name?state.value:initial):stored}
    React.useEffect(() => {
      const update=()=>{if(currentName.current===name)setValue(previous=>{const stored=props.screenState?.get(name),value=stored===undefined?(previous.name===name?previous.value:initial):stored;return previous.name===name&&Object.is(previous.value,value)?previous:{name,value}})}
      update();return props.screenState?.subscribeKey?.(name,update)??props.screenState?.subscribe(update)
    }, [props.screenState, name])
    return [read(), next => { const resolved = typeof next === 'function' ? next(read()) : next; if(currentName.current===name)setValue({name,value:resolved}); props.screenState?.set(name, resolved) }]
  }
  function useWorkspace(props, options = {}) {
    const volumeStorageKey=`volume:${options.libraryKey ?? options.kind ?? 'library'}`
    const [storedVolume, setVolume] = useStored(props, volumeStorageKey, options.independent ? 'volume-01' : (options.initialVolume ?? props.volume ?? 'volume-01'))
    const volume=options.fixedVolume??storedVolume
    React.useEffect(()=>{if(!options.fixedVolume&&props.screenState?.get(`v2:${props.root}:${volumeStorageKey}`)===undefined)setVolume(volume)},[props.root,props.screenState,volumeStorageKey,volume,options.fixedVolume])
    React.useEffect(() => { if(!options.independent)props.setVolume?.(volume) }, [volume])
    const jobStorageKey=options.jobStorageKey??`job:${options.kind ?? ''}:${options.phase ?? ''}:${options.global?'global':volume}`
    const [jobId, selectJob] = useStored(props, jobStorageKey, '')
    const workspaceKey=`${options.kind??'library'}:${options.global?'global':volume}:${options.phase??''}`
    const [prepared,setPrepared]=useStored(props,`prepared:${workspaceKey}`,null)
    const [pending,setPending]=useStored(props,`pending:${workspaceKey}`,null),busy=!!pending
    const [loaded, setLoaded] = React.useState(null), [reason, setReason] = React.useState('')
    const sequence = React.useRef(0), mounted = React.useRef(true)
    const scopeNumber=options.kind==='prose'?undefined:options.number
    const readOptions=options.kind==='prose'
      ?{...options,number:undefined,historyNumber:options.number,skipPointContext:true}
      :options
    const scopeName=[props.root,options.global?'global':volume,options.kind,options.phase,scopeNumber,jobId].join(':')
    const currentScope=React.useRef(null)
    if(!currentScope.current||currentScope.current.name!==scopeName||currentScope.current.data!==props.data)currentScope.current={name:scopeName,data:props.data}
    const scopeKey=currentScope.current
    // A scope change must hide the old snapshot in this render, before effects
    // can validate previews or prune character selections for the new volume.
    const snapshot=loaded?.scope===scopeKey?loaded.value:null
    React.useEffect(()=>{setLoaded(null);setReason('')},[scopeKey])
    React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; sequence.current++ } }, [props.root])
    const pollState=React.useRef(null)
    const refresh = React.useCallback(async (polling=false) => {
      const ticket = ++sequence.current
      try {
        const previous=pollState.current?.scope===scopeKey?pollState.current:null
        const useVersion=polling===true&&previous&&Date.now()-previous.fullReadAt<5000
        const response = await props.data.workflowRead(props.root, { volume, ...readOptions, ...(jobId ? { jobId } : {}),lightweight:true,...(useVersion&&previous.version?{pollVersion:previous.version}:{}) })
        let result=response
        if (!mounted.current || ticket !== sequence.current || currentScope.current!==scopeKey) return
        if (!result.ok) throw Error(result.reason)
        if(result.unchanged)return
        if(result.patch){if(!previous)return;result={...previous.value,...result};delete result.patch}
        pollState.current={scope:scopeKey,version:result.pollVersion,value:result,fullReadAt:useVersion?previous.fullReadAt:Date.now()}
        if(options.kind==='prose'&&result.job?.validationPolicy&&!result.job.proseDeleted){
          const job=result.job,latest=(result.jobs??[]).filter(j=>j.kind==='prose'&&j.volume===job.volume).at(-1)
          if(!latest||latest.id===job.id)for(const chapter of job.chapters??[]){
            if(!chapter.bufferCommit||!chapter.selectedVersion?.complete)continue
            const commitId=`${job.id}:${chapter.number}:${chapter.bufferCommit}`,marker=`v2:${props.root}:modelCommit:${job.volume}:${chapter.number}`
            if(props.screenState?.get(marker)===commitId)continue
            const key=`v2:${props.root}:prose:${job.volume}:${chapter.number}`,before=props.screenState?.get(key)
            if(before?.dirty&&before.text!==chapter.selectedVersion.text){
              const historyKey=`v2:${props.root}:bufferHistory:${job.volume}:${chapter.number}`,entry={...before,at:Date.now(),commitId}
              props.screenState?.set(historyKey,[...(props.screenState.get(historyKey)??[]),entry])
              void props.data.workflowWrite(props.root,{action:'preserve-prose-buffer',volume:job.volume,number:chapter.number,jobId:job.id,text:before.text,version:before.version,commitId}).catch(()=>{if(mounted.current)setReason(props.t('v2.validationHistoryPending'))})
            }
            props.screenState?.set(marker,commitId)
            props.screenState?.set(key,{text:chapter.selectedVersion.text,version:chapter.selectedVersion.version,...(chapter.adopted?{}:{jobId:job.id}),dirty:false,bufferEpoch:(before?.bufferEpoch??0)+1,modelCommit:commitId})
          }
        }
        setLoaded({scope:scopeKey,value:result})
      } catch (error) { if (mounted.current && ticket === sequence.current && currentScope.current===scopeKey) setReason(String(error.message ?? error)) }
    }, [props.data, props.root, volume, options.kind, options.phase, scopeNumber, options.jobId, jobId])
    React.useEffect(() => { void refresh() }, [refresh])
    React.useEffect(() => {
      if (snapshot?.job?.state !== 'running' && !(options.watchAllJobs&&snapshot?.jobs?.some(j=>j.state==='running')) && !snapshot?.portraitJobs?.some(j=>j.state==='running') && !snapshot?.characterJobs?.some(j=>j.state==='running') && !snapshot?.memoryStatus?.jobs?.some(j=>['pending','running'].includes(j.state))) return undefined
      let reading = false
      const timer = setInterval(async () => { if (reading) return; reading = true; await refresh(true); reading = false }, 1500)
      return () => clearInterval(timer)
    }, [refresh, snapshot?.job?.state, options.watchAllJobs&&snapshot?.jobs?.some(j=>j.state==='running'), snapshot?.portraitJobs?.some(j=>j.state==='running'),snapshot?.characterJobs?.some(j=>j.state==='running'),snapshot?.memoryStatus?.jobs?.some(j=>['pending','running'].includes(j.state))])
    async function write(payload,options={}) {
      const pendingKey=`v2:${props.root}:pending:${workspaceKey}`
      if(props.screenState?.get(pendingKey)||busy)return null
      const operation={};setPending(operation);setReason('')
      try {
        const result = await props.data.workflowWrite(props.root, { volume, ...payload })
        // Persist scoped editor buffers even if the user changed screens while the host wrote.
        // This callback stays local; it is never sent as part of the wire payload.
        options.onResult?.(result)
        if(result.ok&&['start','check-prose','recheck'].includes(payload.action)&&result.job?.id){
          // The Host owns the task even if its originating screen was unmounted.
          if(props.screenState)props.screenState.set(`v2:${props.root}:${jobStorageKey}`,result.job.id)
          else if(mounted.current&&currentScope.current===scopeKey)selectJob(result.job.id)
        }
        if(result.ok&&payload.action==='start'&&payload.previewId)setPrepared(null)
        if (!mounted.current || currentScope.current!==scopeKey) return null
        if (!result.ok) {await refresh();throw Error(result.reason)}
        await refresh(); props.reloadProject?.(); return result
      } catch (error) { if (mounted.current&&currentScope.current===scopeKey) setReason(String(error.message ?? error)); return null }
      finally { if(!props.screenState||props.screenState.get(pendingKey)===operation)setPending(null) }
    }
    async function prepare(payload,inputSignature){return write({...payload,action:'preview-task'},{onResult:result=>{if(result.ok&&result.preview)setPrepared({preview:result.preview,payload,inputSignature})}})}
    async function sendPrepared(){if(!prepared)return null;const result=await write({...prepared.payload,action:'start',previewId:prepared.preview.id});if(result)setPrepared(null);return result}
    return { snapshot, reason, busy, refresh, write, prepare,prepared,sendPrepared,clearPreview:()=>setPrepared(null), volume, setVolume, selectJob, isCurrent:()=>mounted.current&&currentScope.current===scopeKey, kind: options.kind, phase: options.phase }
  }
  function previewModel(props,model,taskType='setting') {
    const selection=props.screenState?.get(`v2:${props.root}:presetSelection:${taskType}`)
    const override=selection===undefined?model.presetId??'':selection?.id??''
    const binding=props.screenState?.get(`v2:${props.root}:presetBinding:${taskType}`)
    return [props.screenState?.get(`v2:${props.root}:connection`)??model.connectionId??'',override,override?null:[binding?.id??'',binding?.revision??null]]
  }
  function usePreviewValidity(workspace,inputSignature) {
    // Loading and remounting are not author edits. Compare once the restored
    // controls and authoritative policy are available, rather than clear on mount.
    React.useEffect(()=>{if(workspace.snapshot&&workspace.prepared&&workspace.prepared.inputSignature!==inputSignature)workspace.clearPreview()},[!!workspace.snapshot,workspace.prepared?.preview?.id,inputSignature])
  }
  const button = (text, onClick, disabled = false, extra = {}) => h('button', { type: 'button', className: 'dsw-button', disabled, onClick, ...extra }, text)
  function field(t, key, node) { return h('label', { className: 'dsw-v2-field' }, h('span', null, t(`v2.${key.slice(3)}`)), node) }
  function ScopePicker({props,value,items,onChange,label='v2.volumeNavigation'}) {
    return h('label',{className:'dsw-scope-picker'},h('span',null,props.t(label)),h('select',{value:items.length?value:'',disabled:!items.length,'aria-label':props.t(label),onChange:event=>{const item=items.find(candidate=>candidate.id===event.target.value);if(item?.disabled!==true)onChange(event.target.value)}},items.length?items.map(item=>h('option',{key:item.id,value:item.id,disabled:item.disabled===true},item.title)):h('option',{value:''},props.t('v2.scopeEmpty'))))
  }
  function FilterSummary({props,count,total,onClear,filtered}) {
    return h('div',{className:'dsw-filter-summary'},h('small',{role:'status','aria-live':'polite'},`${props.t('v2.resultsShown')} ${count} / ${total}`),filtered?button(props.t('v2.clearFilters'),onClear,false,{className:'dsw-button dsw-filter-clear'}):null)
  }
  function WorkspaceEmpty({props,title,hint,action,onAction}) {
    return h('section',{className:'dsw-workspace-empty'},h('span',{'aria-hidden':true},'✦'),h('h3',null,props.t(title)),h('p',null,props.t(hint)),action?button(props.t(action),onAction,false,{className:'dsw-button dsw-button-primary'}):null)
  }
  function Status({ workspace }) { return workspace.reason ? h('p', { role: 'alert', className: 'dsw-note dsw-note-danger' }, workspace.reason) : null }
  const displayNumber=value=>typeof value==='number'&&Number.isFinite(value)?value.toLocaleString():'—'
  function ResultTaskSummary({props,task}) {
    const t=props.t,chapters=task.chapters??[],range=chapters.length?`${task.volume} · ${chapters[0].number}–${chapters.at(-1).number}`:task.volume
    const fields=[['v2.auditTaskType',`${t(`v2.taskType.${task.kind??'prose'}`)} ${task.phase??''}`],['v2.auditTarget',range],['v2.auditMode',t(`v2.generationMode.${task.blueprintMode??task.mode??'generate'}`)],['v2.auditCount',task.candidateCount??chapters.length],['v2.auditLength',task.targetLength]]
    return h('details',{className:'dsw-audit-details'},h('summary',null,t('v2.auditTaskSummary')),h('dl',{className:'dsw-audit-facts'},fields.map(([label,value])=>h('div',{key:label},h('dt',null,t(label)),h('dd',null,value==null?'—':String(value))))),h('h4',null,t('v2.instructions')),h('p',null,task.instructions||t('v2.auditDefaultInstructions')))
  }
  function ResultError({props,job}) {
    return job.reason?h('aside',{className:'dsw-note dsw-note-danger',role:'alert'},h('strong',null,props.t('v2.failureReason')),h('p',null,job.reason),job.error?.code?h('code',null,job.error.code):null):null
  }
  function ResultBudget({props,diagnostics,usage,pending=false}) {
    const t=props.t,audit=diagnostics?.promptAudit,budget=diagnostics?.budget,cache=usage?.cache
    const fields=[['v2.auditInput',audit?.estimatedInputTokens??budget?.inputActual],['v2.auditOutputReserve',audit?.outputReserve??budget?.outputReservation],['v2.auditContextLimit',audit?.contextLimit??budget?.contextLimit]]
    const actual=[['v2.auditActualInput',usage?.promptTokens],['v2.auditActualOutput',usage?.completionTokens],['v2.auditCacheHit',cache?.hitTokens],['v2.auditCacheMiss',cache?.missTokens]]
    const total=audit?.estimatedTotal??(fields[0][1]??0)+(fields[1][1]??0)+(budget?.templateOverhead??0),limit=fields[2][1]
    return h('section',{className:'dsw-audit-budget'},h('div',{className:'dsw-v2-section-head'},h('h4',null,t('v2.auditBudget')),h('span',{className:'dsw-v2-tag'},t('v2.auditEstimated'))),
      h('div',{className:'dsw-audit-metrics'},fields.map(([label,value])=>h('article',{key:label},h('small',null,t(label)),h('strong',null,displayNumber(value))))),
      h('p',{className:'dsw-muted'},t('v2.auditEstimateHint')),
      limit>0?h('div',null,h('p',{className:'dsw-muted'},`${t('v2.auditContextUsage')} · ${(total/limit*100).toFixed(1)}%`),h('progress',{className:'dsw-audit-context-progress',max:limit,value:Math.min(limit,total),'aria-label':t('v2.auditContextUsage')})):null,
      usage&&usage.requestCount!==0?h(React.Fragment,null,h('div',{className:'dsw-audit-metrics'},actual.map(([label,value])=>h('article',{key:label},h('small',null,t(label)),h('strong',null,value==null?t(pending?'v2.auditUsagePending':'v2.auditUnavailable'):displayNumber(value))))),
       h('p',{className:'dsw-muted'},`${t('v2.auditCacheRate')} · ${typeof cache?.hitRate==='number'?`${(cache.hitRate*100).toFixed(1)}%`:t(pending?'v2.auditUsagePending':'v2.auditUnavailable')}`),
       h('p',{className:'dsw-muted'},t('v2.auditCacheHint'))):h('p',{className:'dsw-muted'},t('v2.auditActualAfterResponse')),
      pending?h('p',{className:'dsw-muted',role:'status'},t('v2.auditUsageInProgress')):null)
  }
  function ResultConfiguration({props,diagnostics}) {
    const t=props.t,preset=diagnostics?.preset,trace=diagnostics?.worldbookTrace??diagnostics?.worldbook
    const contract=diagnostics?.taskContract
    const fields=[['v2.auditModel',diagnostics?.model],['v2.auditConnection',diagnostics?.connectionId],['v2.auditTaskContract',contract?.id?`${contract.id} · v${contract.version??'?'}`:null],['v2.auditPresetRevision',preset?.revisionNumber],['v2.auditSnapshot',diagnostics?.snapshotHash],['v2.auditConfig',diagnostics?.configHash]]
    return h('details',{className:'dsw-audit-details'},h('summary',null,t('v2.auditConfiguration')),
      h('dl',{className:'dsw-audit-facts'},fields.map(([label,value])=>h('div',{key:label},h('dt',null,t(label)),h('dd',null,value==null?'—':String(value))))),
      h('h4',null,t('v2.auditWorldbooks')),diagnostics?.worldbookBindings?.length?h('ul',null,diagnostics.worldbookBindings.map(book=>h('li',{key:book.id},h('span',null,`${book.name} · r${book.revision??'—'}`),book.scopes?.length?h('p',{className:'dsw-muted'},book.scopes.map(scope=>t(`v2.bindingScope.${scope}`)).join(' / ')):null))):h('p',{className:'dsw-muted'},t('v2.auditNoExternalBooks')),h('p',null,`${t('v2.auditActivated')} · ${displayNumber(trace?.activated)} / ${t('v2.auditExcluded')} · ${displayNumber(trace?.excluded)}`),
      h('p',{className:'dsw-muted'},`${t('v2.auditPlacement')} · ${trace?.placementStrategy??'cache-first'}`),
      trace?.moves?.length?h('ul',null,trace.moves.map((move,i)=>h('li',{key:i},h('code',null,move.id),h('span',null,` → ${move.to}`)))):null,
      diagnostics?.parameters?h('details',null,h('summary',null,t('v2.auditModelParameters')),h('pre',{className:'dsw-v2-stream'},JSON.stringify(diagnostics.parameters,null,2))):null)
  }
  function PromptBlock({props,block,changed,compilationId}) {
    const [expanded,setExpanded]=React.useState(false),[resolved,setResolved]=React.useState(null),[reason,setReason]=React.useState('')
    React.useEffect(()=>{setResolved(null);setReason('')},[props.root,compilationId,block.id,block.contentHash])
    React.useEffect(()=>{
      if(!expanded||!compilationId||block.content!==undefined||resolved)return undefined
      let live=true
      props.data.workflowRead(props.root,{compiledRequestId:compilationId,blockId:block.id}).then(result=>{
        if(!live)return
        if(!result?.ok)throw Error(result?.reason)
        setResolved(result.compiledContext.blocks[0])
      }).catch(error=>{if(live)setReason(String(error.message??error))})
      return()=>{live=false}
    },[expanded,props.root,compilationId,block.id,block.contentHash])
    const t=props.t
    const messageText=message=>`[${message.role}]\n${message.content}`
    return h('article',{className:'dsw-audit-block','data-changed':!!changed},h('div',{className:'dsw-v2-section-head'},h('h4',null,block.label),h('span',{className:'dsw-v2-tag'},t(block.stable?'v2.auditStable':'v2.auditDynamic'))),
      h('p',{className:'dsw-muted'},`${displayNumber(block.characterCount)} ${t('v2.auditCharacters')} · ${displayNumber(block.estimatedTokens)} token · ${block.sourceIds?.length??0} ${t('v2.auditSources')}`),
      changed?h('p',{className:'dsw-note'},t('v2.auditFirstChange')):null,
      block.id!=='preset'&&block.sourceIds?.length?h('details',null,h('summary',null,t('v2.auditSources')),h('ul',{className:'dsw-audit-source-list'},block.sourceIds.map(id=>h('li',{key:id},h('code',null,id),h('small',null,String(block.sourceVersions?.[id]??'').slice(0,12)))))):null,
      block.exclusionReasons?.length?h('details',null,h('summary',null,`${t('v2.auditExcluded')} · ${block.exclusionReasons.length}`),h('pre',{className:'dsw-v2-stream'},JSON.stringify(block.exclusionReasons,null,2))):null,
      h('details',{onToggle:e=>setExpanded(!!e.currentTarget.open)},h('summary',null,t('v2.auditPromptText')),reason?h('p',{className:'dsw-note dsw-note-danger',role:'alert'},reason):null,expanded?h('pre',{className:'dsw-v2-stream'},(resolved??block).messages?.map(messageText).join('\n\n')??(resolved??block).content??t('v2.loading')):null))
  }
  function ResultPromptBlocks({props,diagnostics,previous}) {
    const blocks=(diagnostics?.compiledContext?.blocks??[]).filter(block=>block.applicable!==false||block.characterCount>0||block.exclusionReasons?.length),old=new Map((previous?.compiledContext?.blocks??[]).map(b=>[b.id,b.contentHash]))
    const changed=old.size?blocks.find(b=>old.get(b.id)!==b.contentHash)?.id:diagnostics?.promptAudit?.firstChangedBlock??null
    return blocks.length?h('details',{className:'dsw-audit-details'},h('summary',null,props.t('v2.auditContextBlocks')),h('div',{className:'dsw-audit-blocks'},blocks.map(block=>h(PromptBlock,{key:block.id,props,block,changed:changed===block.id,compilationId:diagnostics.compilationId})))):null
  }
  function ResultAudit({props,diagnostics,usage,previous,state}) {
    if(!diagnostics)return null
    const pending=['pending','running'].includes(state)
    return h('div',{className:'dsw-generation-audit'},h(ResultBudget,{props,diagnostics,usage,pending}),!pending&&usage?.missingUsageCount?h('aside',{className:'dsw-note dsw-note-warn'},props.t('v2.auditPartialUsage'),h('p',null,`${usage.missingUsageCount} / ${usage.requestCount} · ${props.t('v2.auditRequests')}`)):null,h(ResultConfiguration,{props,diagnostics}),h(ResultPromptBlocks,{props,diagnostics,previous}),
      diagnostics.promptAudit?.warnings?.length?h('aside',{className:'dsw-note dsw-note-warn',role:'status'},h('strong',null,props.t('v2.auditContextGap')),h('ul',null,diagnostics.promptAudit.warnings.map((warning,i)=>h('li',{key:i},`${warning.volume??''} / ${warning.unit??''} · ${warning.message}`)))):null)
  }
  function PreparedPreview({props,workspace}) {
    const prepared=workspace.prepared,preview=prepared?.preview,previewRef=React.useRef(null)
    React.useEffect(()=>{if(preview?.id){previewRef.current?.scrollIntoView?.({block:'start',behavior:'auto'});previewRef.current?.focus?.({preventScroll:true})}},[preview?.id])
    if(!preview)return null
    const target=preview.phase??workspace.snapshot?.volumes?.find(volume=>volume.id===preview.volume)?.title??preview.volume
    return h('section',{className:'dsw-v4-panel dsw-audit-preview',role:'region','aria-label':props.t('v2.auditBeforeSend'),ref:previewRef,tabIndex:-1},h('header',{className:'dsw-v2-section-head'},h('div',null,h('h3',null,props.t('v2.auditBeforeSend')),h('p',{className:'dsw-muted'},props.t('v2.auditPreviewHint'))),h('span',{className:'dsw-v2-tag'},[props.t(`v2.taskType.${preview.kind}`),target].filter(Boolean).join(' · '))),
      h('div',{className:'dsw-audit-preview-body',role:'region','aria-label':props.t('v2.auditPreviewDetails'),tabIndex:0},
        preview.validationPolicy?h(ValidationPlan,{props,policy:preview.validationPolicy,count:preview.targetCount,planned:preview.plannedRequests,showHint:true,models:preview.validationModels}):null,
        preview.instructions?h('div',{className:'dsw-audit-instructions'},h('strong',null,props.t('v2.instructions')),h('p',null,preview.instructions)):null,
        preview.blocked?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},props.t('v2.auditBudgetBlocked')):null,h(ResultAudit,{props,diagnostics:preview.diagnostics,previous:workspace.snapshot?.job?.chapters?.[0]?.diagnostics}),
        preview.requests?.length>1?h('details',{className:'dsw-audit-details'},h('summary',null,`${props.t('v2.auditSubrequests')} · ${preview.requests.length}`),preview.requests.map(request=>h('article',{key:request.number},h('h4',null,`${props.t('v2.unit')} ${request.number}`),h(ResultBudget,{props,diagnostics:request.diagnostics})))):null),
      h('div',{className:'dsw-v2-actions dsw-audit-preview-actions'},button(props.t('v2.auditSendPrepared'),()=>workspace.sendPrepared(),workspace.busy||preview.blocked,{className:'dsw-button dsw-button-primary'}),button(props.t('v2.cancel'),()=>workspace.clearPreview(),workspace.busy)))
  }
  function ScaleConfirmation({props,workspace}) {
    const snapshot=workspace.snapshot,locked=snapshot?.scale?.locked
    const [count,setCount]=React.useState(8),[chapters,setChapters]=React.useState(120),[perVolume,setPerVolume]=React.useState({})
    const structure=JSON.stringify(snapshot?.volumes??[])
    React.useEffect(()=>{setCount(snapshot?.volumes?.length??8);setChapters(snapshot?.volumes?.[0]?.chapterCount??120);setPerVolume(Object.fromEntries((snapshot?.volumes??[]).map(v=>[v.id,v.chapterCount])))},[props.root,structure])
    if(!snapshot||locked)return null
    const round=n=>n>0&&n<=1995?Math.ceil(n/15)*15:n
    const migration=!!snapshot.scaleMigration
    return h('section',{className:'dsw-v4-panel dsw-book-length','data-scale-locked':false},
      h('div',{className:'dsw-v2-section-head'},h('h3',null,props.t('v2.scaleConfirm')),h('span',{className:'dsw-v2-tag'},`${snapshot.volumes?.length??count} ${props.t('v2.volumes')}`)),
      h(React.Fragment,null,h('p',{className:'dsw-muted'},props.t(migration?'v2.scaleMigrationHint':'v2.scaleConfirmHint')),
        h('div',{className:'dsw-v2-fields'},migration?(snapshot.volumes??[]).map(v=>h('label',{key:v.id,className:'dsw-v2-field'},h('span',null,v.title),h('input',{type:'number',min:1,max:1995,value:perVolume[v.id]??v.chapterCount,disabled:workspace.busy,onChange:e=>setPerVolume({...perVolume,[v.id]:Number(e.target.value)}),onBlur:()=>setPerVolume({...perVolume,[v.id]:round(perVolume[v.id])})}))):[
          field(props.t,'v2.volumeCount',h('input',{key:'volumes',type:'number',min:1,max:99,value:count,disabled:workspace.busy,onChange:e=>setCount(Number(e.target.value))})),
          field(props.t,'v2.chaptersPerVolume',h('input',{key:'chapters',type:'number',min:1,max:1995,value:chapters,disabled:workspace.busy,onChange:e=>setChapters(Number(e.target.value)),onBlur:()=>setChapters(round(chapters))}))]),
        button(props.t('v2.scaleConfirm'),()=>workspace.write({action:'confirm-scale',...(migration?{volumes:snapshot.volumes.map(v=>({id:v.id,chapterCount:round(perVolume[v.id])}))}:{volumeCount:count,allChapterCount:round(chapters)})}),workspace.busy,{className:'dsw-button dsw-button-primary'})))
  }
  function WorkflowGate({props,workspace,prose=false}) {
    const gate=workspace.snapshot?.workflowGate,phase=gate?.phases?.[workspace.phase]
    const navigationAllowed=phase?.navigationAllowed??phase?.allowed
    if(prose&&gate?.proseConflicts?.length)return h(WorkflowConflicts,{props,conflicts:gate.proseConflicts,cards:workspace.snapshot?.cards??[]})
    if(!gate||(!prose&&navigationAllowed)||(prose&&gate.preparationComplete))return null
    const blockers=(gate.blockingItems??[]).map(item=>item.message).filter(Boolean)
    const pendingPhases=Object.values(gate.phases??{}).filter(item=>!item.complete)
    return h('aside',{className:'dsw-workflow-gate',role:'status','data-workflow-gate':prose?'prose':'phase'},
      h('div',{className:'dsw-workflow-gate-mark','aria-hidden':true},'!'),
      h('div',{className:'dsw-workflow-gate-content'},
        h('div',{className:'dsw-workflow-gate-heading'},h('div',null,h('span',{className:'dsw-workflow-gate-kicker'},props.t('v2.workflowLocked')),h('strong',null,props.t(prose?'v2.proseGateHint':'v2.phaseGateHint')))),
        blockers.length?h('p',{className:'dsw-workflow-gate-reason'},blockers.join(' / ')):null,
        pendingPhases.length?h('div',{className:'dsw-workflow-gate-route'},h('span',{className:'dsw-workflow-gate-route-label'},props.t('v2.workflowRoute')),h('div',{className:'dsw-workflow-gate-steps'},pendingPhases.map((item,index)=>h(React.Fragment,{key:item.phase},index?h('span',{className:'dsw-workflow-gate-arrow','aria-hidden':true},'→'):null,h('span',{className:'dsw-workflow-gate-step'},h('b',null,item.phase),h('small',null,props.t(`v2.${item.phase}`))))))):null
      ),
      prose?button(props.t('v2.prepareVolume'),()=>{props.screenState?.set(`v2:${props.root}:volume:preparation`,workspace.volume);props.setScreen?.('author')},workspace.busy,{className:'dsw-button dsw-workflow-gate-action'}):null)
  }
  function WorkflowConflicts({props,conflicts=[],cards=[]}) {
    if(!conflicts.length)return null
    const labels={DUPLICATE_CARD_ID:'v2.conflictIdentity',DUPLICATE_PURPOSE:'v2.conflictPurpose',DUPLICATE_OUTLINE:'v2.conflictOutline',DUPLICATE_UNIT:'v2.conflictUnit',UNIT_OUT_OF_RANGE:'v2.conflictUnitRange',CHAPTER_OUT_OF_RANGE:'v2.conflictChapterRange'}
    const title=id=>cards.find(c=>c.id===id)?.title??id
    return h('aside',{className:'dsw-note dsw-note-warn',role:'status','data-workflow-conflicts':true},h('strong',null,props.t('v2.conflictTitle')),h('p',null,props.t('v2.conflictHint')),
      h('ul',null,conflicts.map((c,i)=>h('li',{key:i},props.t(labels[c.code]??'v2.conflictTitle'),c.number!=null?` · ${c.number}`:'',c.title?` · ${c.title}`:'',c.cardIds?.length?` · ${c.cardIds.map(title).join('、')}`:c.cardId?` · ${title(c.cardId)}`:''))))
  }
  function UnitMemories({props,workspace,model}) {
    const [editing,setEditing]=React.useState(null),[content,setContent]=React.useState('')
    const scope=`${props.root}:${workspace.volume}`
    const status=workspace.snapshot?.memoryStatus
    const cards=(status?.cards??[]).filter(c=>c.volume===workspace.volume)
    const latest=new Map((status?.jobs??[]).filter(j=>j.volume===workspace.volume).map(j=>[j.number,j]))
    const complete=new Map((status?.completeUnits??[]).filter(u=>u.volume===workspace.volume).map(u=>[u.number,u]))
    const numbers=[...new Set([...cards.map(c=>c.number),...latest.keys(),...complete.keys()])].sort((a,b)=>a-b)
    const busy=workspace.busy||(status?.jobs??[]).some(j=>['pending','running'].includes(j.state))
    const cancel=()=>{setEditing(null);setContent('')}
    React.useEffect(cancel,[scope])
    if(!numbers.length)return null
    return h('details',{className:'dsw-v4-panel'},h('summary',null,`${props.t('v2.unitMemories')} · ${cards.filter(c=>c.valid).length}`),
      h('p',{className:'dsw-muted'},props.t('v2.unitMemoryHint')),
      numbers.map(number=>{const card=cards.find(c=>c.number===number),job=latest.get(number),open=editing?.scope===scope&&editing.number===number
        return h('article',{key:number,className:'dsw-v4-panel'},h('div',{className:'dsw-v2-section-head'},h('strong',null,`${props.t('v2.unit')} ${number}`),h('span',{className:'dsw-v2-tag'},props.t(card?.valid?'v2.memoryValid':job?.state==='running'?'v2.state.running':'v2.memoryMissing'))),
          job?.reason&&!card?.valid?h('p',{className:'dsw-note dsw-note-warn',role:'status'},job.reason):null,
          card?h(Markdown,{text:card.content}):null,
          !card?.valid?h('p',{className:'dsw-muted'},props.t(complete.has(number)?'v2.memorySourceReview':'v2.memorySourceIncomplete')):null,
          job?.text&&!card?.valid?h('details',null,h('summary',null,props.t('v2.rawCandidate')),h('pre',{className:'dsw-v2-stream'},job.text)):null,
          job?.diagnostics?h(ResultAudit,{props,diagnostics:job.diagnostics,usage:job.usageNormalized,state:job.state}):null,
          open?h('div',null,h('textarea',{className:'dsw-v2-card-text',value:content,'aria-label':props.t('v2.unitMemories'),onChange:e=>setContent(e.target.value)}),h('small',null,`${unitMemoryLength({volume:workspace.volume,number,content})} / 1000 · ${props.t('v2.memoryLengthIncludesHeading')}`),
            button(props.t('v2.saveCard'),async()=>{const result=await workspace.write({action:'save-unit-memory',number,content,expectedVersion:editing.version,expectedSourceVersions:editing.sourceVersions});if(result)cancel()},busy||!complete.has(number)||!content.trim()||unitMemoryLength({volume:workspace.volume,number,content})>1000),button(props.t('v2.cancel'),cancel,busy)):
            h('div',{className:'dsw-v2-actions'},button(props.t('v2.editCard'),()=>{setEditing({scope,number,version:card?.version??null,sourceVersions:complete.get(number)?.sourceVersions});setContent(card?.valid?card.content:job?.draftContent??card?.content??'')},busy||!complete.has(number)),
              button(props.t('v2.regenerateMemory'),()=>workspace.write({action:'generate-unit-memory',number,...model}),busy||!complete.has(number))))
      }))
  }
  function ComfySettings({ props }) {
    const [config,setConfig] = React.useState(null), [models,setModels] = React.useState([]), [busy,setBusy] = React.useState(false), [message,setMessage] = React.useState(''), [failed,setFailed] = React.useState(false)
    const scope = React.useRef(null),mounted=React.useRef(false),lock=React.useRef(null)
    if(!scope.current||scope.current.root!==props.root||scope.current.data!==props.data)scope.current={root:props.root,data:props.data}
    const ticket=scope.current
    React.useEffect(() => {
      let live = true; mounted.current=true;lock.current=null;setConfig(null); setMessage(''); setModels([]); setBusy(false)
      const request = props.data.workshopPreferences ? props.data.workshopPreferences({comfy:true}) : props.data.workflowRead(props.root,{comfy:true})
      request.then(r => { if (!live) return; if (!r.ok) throw Error(r.reason); setConfig(r.config) }).catch(e => { if (live) {setFailed(true);setMessage(String(e.message ?? e))} })
      return () => { live = false;mounted.current=false }
    },[props.root,props.data])
    const update = (key,value) => { setConfig({...config,[key]:value});setMessage(''); if(key==='url')setModels([]) }
    async function run(action) {
      const isCurrent=()=>mounted.current&&scope.current===ticket
      if(!isCurrent()||!config||lock.current===ticket)return
      lock.current=ticket
      setBusy(true);setMessage('')
      try {
        const r = action === 'comfy-test' && props.data.testWorkshopConnection ? await props.data.testWorkshopConnection({section:'comfy',url:config.url}) : action === 'comfy-save' && props.data.saveWorkshopPreferences ? await props.data.saveWorkshopPreferences({section:'comfy',config,expectedRevision:config.revision}) : await props.data.workflowWrite(props.root,action==='comfy-test'?{action,url:config.url}:{action,config,expectedRevision:config.revision})
        if(!isCurrent())return
        if(!r.ok)throw Error(r.reason)
        if(r.config)setConfig(r.config)
        if(r.checkpoints)setModels(r.checkpoints)
        setFailed(false);setMessage(props.t(action==='comfy-test'?'v2.comfyConnected':'v2.comfySaved'))
      } catch(e) { if(isCurrent()){setFailed(true);setMessage(String(e.message??e))} }
      finally { if(lock.current===ticket)lock.current=null;if(isCurrent())setBusy(false) }
    }
    return h('section',{className:'dsw-v2-comfy'},
      h('div',{className:'dsw-v2-section-head'},h('div',null,h('small',{className:'dsw-muted'},props.t('v2.localStudio')),h('h3',null,props.t('v2.comfyTitle'))),h('span',{className:'dsw-v2-tag'},props.t('v2.machineSettings'))),
      h('p',{className:'dsw-muted'},props.t('v2.comfyHint')),
      config ? h(React.Fragment,null,
        h('div',{className:'dsw-v2-fields'},field(props.t,'v2.comfyURL',h('input',{type:'url',value:config.url,disabled:busy,onChange:e=>update('url',e.target.value)})),button(props.t('v2.comfyTest'),()=>run('comfy-test'),busy)),
        h('div',{className:'dsw-v2-fields'},field(props.t,'v2.comfyCheckpoint',models.length?h('select',{value:config.checkpoint,disabled:busy,onChange:e=>update('checkpoint',e.target.value)},h('option',{value:''},props.t('v2.comfyChooseModel')),config.checkpoint&&!models.includes(config.checkpoint)?h('option',{value:config.checkpoint},config.checkpoint):null,models.map(name=>h('option',{key:name,value:name},name))):h('input',{value:config.checkpoint,disabled:busy,placeholder:props.t('v2.comfyChooseModel'),onChange:e=>update('checkpoint',e.target.value)}))),
        h('div',{className:'dsw-v2-fields'},['width','height','steps','cfg'].map(key=>field(props.t,`v2.comfy${key}`,h('input',{type:'number',min:key==='cfg'?1:key==='steps'?1:256,max:key==='cfg'?30:key==='steps'?100:2048,step:key==='cfg'?0.5:key==='steps'?1:8,value:config[key],disabled:busy,onChange:e=>update(key,Number(e.target.value))})))),
        field(props.t,'v2.comfyNegative',h('textarea',{rows:2,value:config.negative,disabled:busy,onChange:e=>update('negative',e.target.value)})),
        h('details',null,h('summary',null,props.t('v2.comfyAdvanced')),h('p',{className:'dsw-muted'},props.t('v2.comfyWorkflowHint')),field(props.t,'v2.comfyWorkflow',h('textarea',{className:'dsw-v2-card-text',value:config.workflow,disabled:busy,onChange:e=>update('workflow',e.target.value)}))),
        h('div',{className:'dsw-v2-actions'},button(props.t('v2.comfySave'),()=>run('comfy-save'),busy,{className:'dsw-button dsw-button-primary'}))) : h('p',null,props.t('v2.loading')),
      message?h('p',{role:failed?'alert':'status',className:failed?'dsw-note dsw-note-danger':'dsw-note'},message):null)
  }
  function CharacterImage({ props, card, version }) {
    const [image,setImage] = React.useState(null)
    React.useEffect(() => {
      let live = true;setImage(null)
      if(version) props.data.workflowRead(props.root,{portraitCardId:card.id}).then(r=>{if(live&&r.ok)setImage(r.portrait?.image??null)}).catch(()=>{})
      return () => {live=false}
    },[props.root,props.data,card.id,version])
    return image?h('img',{className:'dsw-v2-character-image',src:image,alt:card.title}):h('div',{className:'dsw-v2-character-placeholder','aria-hidden':true},h('span',null,card.title.slice(0,1)),h('small',null,props.t('v2.portraitEmpty')))
  }
  function PortraitPanel({ props, card, title, content, disabled, onGenerate, job, onRefresh, refreshKey, workspace, state, version, effectiveFrom, model }) {
    const promptIdentity=card?.id??`new:${workspace?.volume??'volume-01'}`
    const initialPrompt=`${title}\n${content}`.slice(0,5000)
    const [prompt,setPrompt] = useStored(props,`portraitPrompt:${promptIdentity}`,initialPrompt)
    React.useEffect(()=>{
      const key=`v2:${props.root}:portraitPrompt:${promptIdentity}`
      if(initialPrompt.trim()&&props.screenState&&props.screenState.get(key)===undefined)props.screenState.set(key,initialPrompt)
    },[props.root,promptIdentity,props.screenState,initialPrompt])
    const [negative,setNegative]=useStored(props,`portraitNegative:${promptIdentity}`,undefined)
    const [artInstructions,setArtInstructions]=useStored(props,`portraitArt:${promptIdentity}`,'')
    const [promptAIId,setPromptAIId]=useStored(props,`portraitAI:${promptIdentity}`,'')
    const [result,setResult] = React.useState(null),[busy,setBusy]=React.useState(false),[reason,setReason]=React.useState('')
    const lastImage=React.useRef(null),negativeRef=React.useRef(negative),lock=React.useRef(null),mounted=React.useRef(false)
    negativeRef.current=negative
    const updateNegative=value=>{negativeRef.current=value;setNegative(value)}
    const scope=React.useRef(null)
    if(!scope.current||scope.current.root!==props.root||scope.current.identity!==promptIdentity||scope.current.data!==props.data)scope.current={root:props.root,identity:promptIdentity,data:props.data}
    const ticket=scope.current,isCurrent=()=>mounted.current&&scope.current===ticket
    React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
    React.useEffect(()=>{
      let live=true;lastImage.current=null;setResult(null);setReason('');setBusy(false)
      if(negativeRef.current===undefined)props.data.workflowRead(props.root,{comfy:true}).then(r=>{if(live&&scope.current===ticket&&r.ok&&negativeRef.current===undefined){negativeRef.current=r.config?.negative??'';setNegative(negativeRef.current)}}).catch(()=>{})
      return()=>{live=false}
    },[ticket])
    React.useEffect(()=>{
      let live=true,reading=false
      const refresh=async()=>{if(reading||!card?.id)return;reading=true;try{const r=await props.data.workflowRead(props.root,{portraitCardId:card.id,portraitVersion:lastImage.current?.id});if(live){if(!r.ok)throw Error(r.reason);if(r.portrait?.image)lastImage.current=r.portrait;if(r.portrait&&!r.portrait.image&&r.portrait.id===lastImage.current?.id)r.portrait=lastImage.current;setResult(r)}}catch(e){if(live)setReason(String(e.message??e))}finally{reading=false}}
      void refresh();const timer=card?.id&&(result?.portraitJob?.state==='running'||job?.state==='running')?setInterval(()=>{void refresh()},1500):null
      return()=>{live=false;if(timer)clearInterval(timer)}
    },[props.root,props.data,card?.id,card?.version,job?.state,result?.portraitJob?.state,refreshKey])
    const running=result?.portraitJob?.state==='running',error=result?.portraitJob?.reason||reason
    const promptAI=(workspace?.snapshot?.characterJobs??[]).find(j=>j.id===promptAIId&&j.kind==='portrait-prompt')
    const aiRunning=promptAI?.state==='running',aiLocked=!!workspace?.snapshot?.workflowGate&&!workspace.snapshot.workflowGate.phases?.P2?.allowed
    const sameState=promptAI&&JSON.stringify(characterFields.map(k=>promptAI.stateInput[k]))===JSON.stringify(characterFields.map(k=>k==='name'?state?.[k]?.trim():state?.[k]))
    const candidateStale=!!promptAI&&(!sameState||(promptAI.expectedVersion??null)!==(version??null)||card&&promptAI.expectedVersion!==card.version||promptAI.effectiveFrom.number!==effectiveFrom?.number||promptAI.positive!==prompt||promptAI.negative!==(negative??promptAI.negative)||promptAI.instructions!==artInstructions)
    async function generate() {
      if(!isCurrent()||lock.current===ticket)return
      lock.current=ticket;setBusy(true);setReason('')
      try{const r=await onGenerate(prompt,negative);if(isCurrent()&&r)setResult(prior=>({...prior,portraitJob:r.portraitJob}))}
      catch(e){if(isCurrent())setReason(String(e.message??e))}
      finally{if(lock.current===ticket)lock.current=null;if(isCurrent())setBusy(false)}
    }
    async function generatePrompt(mode) {
      if(!isCurrent()||lock.current===ticket||aiRunning)return
      lock.current=ticket;setBusy(true);setReason('')
      try {
        const r=await workspace.write({action:'character-portrait-prompt',mode,cardId:card?.id,expectedVersion:version,state,effectiveFrom,positive:prompt,negative,instructions:artInstructions,...model})
        if(isCurrent()&&r?.characterJob)setPromptAIId(r.characterJob.id)
      } catch(e){if(isCurrent())setReason(String(e.message??e))}
      finally{if(lock.current===ticket)lock.current=null;if(isCurrent())setBusy(false)}
    }
    function applyPrompt() {
      if(!isCurrent()||!promptAI?.candidate||candidateStale)return
      setPrompt(promptAI.candidate.positive);updateNegative(promptAI.candidate.negative);setPromptAIId('')
    }
    async function stop() {
      const jobId=result.portraitJob.id
      try{const r=await props.data.workflowWrite(props.root,{action:'portrait-stop',portraitJobId:jobId});if(!isCurrent())return;if(!r.ok)throw Error(r.reason);setResult(prior=>prior?.portraitJob?.id===jobId?{...prior,portraitJob:r.portraitJob}:prior);void onRefresh?.()}catch(e){if(isCurrent())setReason(String(e.message??e))}
    }
    return h('section',{className:'dsw-v2-portrait-panel'},h('div',{className:'dsw-v2-section-head'},h('h3',null,props.t('v2.portraitTitle')),button(props.t('v2.comfyOpenSettings'),()=>{props.screenState?.set('workshop:preferences-section','image');props.setScreen?.('preferences')})),
      h('div',{className:'dsw-v2-portrait-layout'},h('div',{className:'dsw-v2-portrait-preview'},result?.portrait?.image?h('img',{src:result.portrait.image,alt:title}):h('div',{className:'dsw-v2-character-placeholder'},h('span',null,title.slice(0,1)||'✦'),h('small',null,props.t('v2.portraitEmpty')))),
        h('div',{className:'dsw-v2-editor'},field(props.t,'v2.portraitPrompt',h('textarea',{rows:6,value:prompt,maxLength:12000,disabled:busy||running,onChange:e=>setPrompt(e.target.value)})),
          field(props.t,'v2.portraitNegative',h('textarea',{rows:3,value:negative??'',maxLength:8000,disabled:busy||running,onChange:e=>updateNegative(e.target.value)})),
          h('p',{className:'dsw-muted'},props.t('v2.portraitHint')),
          h('p',{className:'dsw-muted'},props.t('v2.portraitNegativeHint')),
          workspace?h('section',{className:'dsw-v3-ai'},h('h4',null,props.t('v2.portraitAI')),h('p',{className:'dsw-muted'},props.t('v2.portraitAIHint')),field(props.t,'v2.portraitArtInstructions',h('textarea',{rows:3,value:artInstructions,maxLength:20000,onChange:e=>setArtInstructions(e.target.value)})),
            h('div',{className:'dsw-v2-actions'},button(props.t('v2.portraitAIGenerate'),()=>generatePrompt('generate'),disabled||busy||running||aiRunning||aiLocked),button(props.t('v2.portraitAIPolish'),()=>generatePrompt('polish'),disabled||busy||running||aiRunning||aiLocked||!prompt.trim()),aiRunning?button(props.t('v2.stop'),()=>workspace.write({action:'character-stop',characterJobId:promptAI.id})):null),
            promptAI?.state==='failed'||promptAI?.state==='interrupted'?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},promptAI.reason||props.t('v2.portraitAIInterrupted')):null,
            promptAI?.raw&&!promptAI.candidate?h('details',null,h('summary',null,props.t('v2.rawCandidate')),h('pre',{className:'dsw-v2-stream'},promptAI.raw)):null,
            promptAI?.candidate?h('div',{className:'dsw-v3-comparison'},h('h4',null,props.t('v2.aiCandidate')),['positive','negative'].map(key=>h('article',{key},h('strong',null,props.t(key==='positive'?'v2.portraitPrompt':'v2.portraitNegative')),h('div',{className:'dsw-v3-compare-grid'},h('pre',null,key==='positive'?prompt:negative??''),h('pre',null,promptAI.candidate[key])))),h('p',null,promptAI.candidate.explanation),promptAI.candidate.warnings.map((warning,i)=>h('p',{key:i,className:'dsw-note'},warning)),candidateStale?h('p',{role:'status',className:'dsw-note'},props.t('v2.portraitAIStale')):null,h('div',{className:'dsw-v2-actions'},button(props.t('v2.portraitAIApply'),applyPrompt,candidateStale||busy||running,{className:'dsw-button dsw-button-primary'}),button(props.t('v2.discardCandidate'),()=>setPromptAIId('')))):null):null,
          button(props.t(busy||running?'v2.portraitGenerating':'v2.portraitGenerate'),generate,disabled||busy||running||!prompt.trim(),{className:'dsw-button dsw-button-primary','aria-busy':busy||running}),
          running?button(props.t('v2.portraitStop'),stop):null,
          result?.portraitJob?.state==='completed'?h('p',{role:'status'},props.t('v2.portraitReady')):null,error?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},error):null)))
  }
  function CharacterProfile({props,state}) {
    const renderValue=value=>typeof value==='string'?value:Array.isArray(value)?value.map(v=>typeof v==='string'?`- ${v}`:`- ${props.identities?.find(c=>c.id===v.targetCharacterId)?.name??''}${v.targetCharacterId?' · ':''}${v.description}`).join('\n'):Object.entries(value??{}).map(([k,v])=>`- **${k}**：${v}`).join('\n')
    const groups=[['overview',['aliases','identity','appearance']],['personality',['personality','motivation']],['condition',['abilities','resources','currentCondition']],['background',['relationships','pastEvents','knowledge','customFields']]]
    return h('div',{className:'dsw-volume-profile'},groups.map(([group,fields])=>h('section',{className:'dsw-volume-profile-group',key:group},h('h3',null,props.t(`v2.volumeCard.${group}`)),h('dl',{className:'dsw-volume-profile-fields'},fields.map(key=>h('div',{key},h('dt',null,props.t(`v2.characterField.${key}`)),h('dd',null,h(Markdown,{text:renderValue(state?.[key])||props.t('v2.unknown')}))))))))
  }
  function CharacterDossier({props,card,workspace,onEdit,onOpenCard}) {
    const t=props.t,volumes=workspace.snapshot?.volumes??[],volumeName=id=>volumes.find(v=>v.id===id)?.title??id
    const lifecycle=workspace.snapshot?.roster?.[card.characterId]
    const staleExits=[...(lifecycle?.absences??[]),lifecycle].filter(period=>period?.exitAt&&period.exitNeedsReview)
    const cards=(workspace.snapshot?.characterCards??workspace.snapshot?.cards??[]).filter(c=>c.id===card.id||card.characterId&&c.characterId===card.characterId).sort((a,b)=>Number(a.volume.split('-')[1])-Number(b.volume.split('-')[1]))
    const point=card.character?.effectiveFrom?.number??1
    return h('div',{className:'dsw-v2-character-detail'},h('aside',{className:'dsw-v3-dossier-cover'},h(CharacterImage,{props,card,version:workspace.snapshot?.portraits?.[card.id]?.id}),h('div',{className:'dsw-v2-tags'},h('span',{className:'dsw-v2-tag'},volumeName(card.volume)),h('span',{className:'dsw-v2-tag'},t(`v2.cardStatus.${card.character?.status??'draft'}`))),
      h('h4',null,t('v2.otherVolumeCards')),h('nav',{className:'dsw-volume-card-links','aria-label':t('v2.otherVolumeCards')},cards.map(c=>button(volumeName(c.volume),()=>onOpenCard(c),false,{key:c.id,'aria-current':c.id===card.id?'page':undefined,'data-volume-card':c.id})))),
      h('div',{className:'dsw-dossier-main'},h('header',{className:'dsw-dossier-title'},h('div',null,h('small',{className:'dsw-v3-eyebrow'},`${volumeName(card.volume)} · ${t('v2.volumeCard.profile')}`),h('h2',null,card.title),h('p',null,card.character?.state.identity||t('v2.unknown'))),button(t('v2.characterEdit'),onEdit,workspace.busy,{className:'dsw-button dsw-button-primary'})),
        h('aside',{className:'dsw-volume-card-intro'},h('strong',null,t(point===1?'v2.volumeCard.beforeVolume':'v2.volumeCard.beforeEntry')),h('p',null,point===1?t('v2.volumeCard.snapshotHint'):`${t('v2.availableChapter')} · ${point} ${t('v2.chapter')}。${t('v2.volumeCard.entryHint')}`)),h(Status,{workspace}),
        card.needsReview?h('p',{className:'dsw-note dsw-note-warn'},t('v2.characterNeedsReview')):null,
        staleExits.map(period=>h('aside',{className:'dsw-note dsw-note-warn',key:`${period.exitAt.volume}:${period.exitAt.number}`},h('p',{role:'status'},`${t('v2.exitNeedsReview')} ${volumeName(period.exitAt.volume)} · ${period.exitAt.number} ${t('v2.chapter')}`),button(t('v2.volumeCard.manageCast'),()=>{props.screenState?.set(`v2:${props.root}:characterEditorTab:${card.id}`,'author');onEdit()}))),
        card.character?h(CharacterProfile,{props:{...props,identities:workspace.snapshot?.identities},state:card.character.state}):h(Markdown,{text:card.content})))
  }
  function CharacterFacts({props,workspace}) {
    const [edits,setEdits]=useStored(props,`factDecisions:${workspace.volume}`,{})
    const facts=(workspace.snapshot?.facts??[]).filter(f=>f.volume===workspace.volume&&f.fields?.length)
    const identities=workspace.snapshot?.identities??[]
    const fieldAliases={姓名:'name',别名:'aliases',身份:'identity',外貌:'appearance',性格:'personality',动机:'motivation',能力:'abilities',资源:'resources',装备:'resources',关系:'relationships',经历:'pastEvents',状态:'currentCondition',伤势:'currentCondition',已知信息:'knowledge'}
    const defaults=field=>({decision:field.decision==='excluded'?'exclude':'include',characterId:field.characterId??(identities.filter(c=>c.name===field.entity).length===1?identities.find(c=>c.name===field.entity).id:''),field:characterFields.includes(field.field)?field.field:fieldAliases[field.field]??'',operation:field.operation??'set',targetCharacterId:field.targetCharacterId??''})
    const set=(fact,index,patch)=>{const key=`${fact.chapterId}:${fact.sourceHash}:${fact.memoryHash}:${index}`;setEdits({...edits,[key]:{...defaults(fact.fields[index]),...edits[key],...patch}})}
    const get=(fact,index)=>({...defaults(fact.fields[index]),...edits[`${fact.chapterId}:${fact.sourceHash}:${fact.memoryHash}:${index}`]})
    return h('details',{className:'dsw-v3-preparation'},h('summary',null,props.t('v2.confirmCharacterFacts')),h('p',{className:'dsw-muted'},props.t('v2.confirmCharacterFactsHint')),
      facts.length?facts.map(fact=>h('details',{key:fact.chapterId},h('summary',null,`${fact.number} · ${props.t('v2.chapter')}`),fact.fields.map((f,index)=>{const edit=get(fact,index);return h('article',{className:'dsw-v3-field-group',key:index},h('blockquote',null,f.quote),h('p',null,`${f.entity} · ${f.field}: ${Array.isArray(f.value)?f.value.join(', '):f.value}`),
        h('label',null,h('input',{type:'checkbox',checked:edit.decision==='include',onChange:e=>set(fact,index,{decision:e.target.checked?'include':'exclude'})}),props.t('v2.useCharacterFact')),
        h('div',{className:'dsw-v2-fields'},field(props.t,'v2.existingIdentity',h('select',{value:edit.characterId,onChange:e=>set(fact,index,{characterId:e.target.value})},h('option',{value:''},props.t('v2.unknown')),identities.map(c=>h('option',{key:c.id,value:c.id},c.name)))),
          field(props.t,'v2.stateField',h('select',{value:edit.field,onChange:e=>set(fact,index,{field:e.target.value})},h('option',{value:''},props.t('v2.unknown')),characterFields.filter(k=>k!=='customFields').map(key=>h('option',{key,value:key},props.t(`v2.characterField.${key}`))))),field(props.t,'v2.changeOperation',h('select',{value:edit.operation,onChange:e=>set(fact,index,{operation:e.target.value})},['set','add','remove'].map(key=>h('option',{key,value:key},props.t(`v2.change.${key}`))))),
          edit.field==='relationships'?field(props.t,'v2.relationTarget',h('select',{value:edit.targetCharacterId,onChange:e=>set(fact,index,{targetCharacterId:e.target.value})},h('option',{value:''},props.t('v2.unknown')),identities.map(c=>h('option',{key:c.id,value:c.id},c.name)))):null))}),
        button(props.t('v2.confirmCharacterFacts'),()=>workspace.write({action:'character-confirm-facts',chapterId:fact.chapterId,expectedSourceHash:fact.sourceHash,expectedMemoryHash:fact.memoryHash,decisions:fact.fields.map((_,index)=>get(fact,index))}),workspace.busy||fact.fields.some((_,index)=>{const e=get(fact,index);return e.decision==='include'&&(!e.characterId||!e.field||e.field==='relationships'&&!e.targetCharacterId)})))):h('p',null,props.t('v2.noFacts')))
  }
  function CharacterPreparation({props,workspace,instructions=''}) {
    const t=props.t,[selection,setSelection]=React.useState(null),[confirmUnknown,setConfirmUnknown]=React.useState({}),[candidateId,setCandidateId]=React.useState(''),[includeExited,setIncludeExited]=React.useState(false)
    const [connectionId]=useStored(props,'connection',''),[presetSelection]=useStored(props,'presetSelection:setting',null)
    const inheritanceOptions={instructions,connectionId:connectionId||undefined,presetId:presetSelection?.id||undefined}
    const volume=workspace.volume,snapshot=workspace.snapshot,cast=snapshot?.casts?.[volume],phaseLocked=!!snapshot?.workflowGate&&!snapshot.workflowGate.phases?.P2?.allowed
    const excluded=selection?.excluded??cast?.excluded??[]
    const availableIdentities=(snapshot?.identities??[]).filter(c=>c.cards.some(card=>Number(card.volume.split('-')[1])<=Number(volume.split('-')[1])))
    const eligible=availableIdentities.filter(c=>includeExited||c.cards.some(card=>card.volume===volume)||characterPresentAt(snapshot?.roster?.[c.id],{volume,number:1}))
    const selectedIds=eligible.filter(c=>!excluded.includes(c.id)&&c.cards.some(card=>Number(card.volume.split('-')[1])<Number(volume.split('-')[1]))).map(c=>c.id)
    const cards=(snapshot?.characterCards??snapshot?.cards??[]).filter(c=>c.type==='character'&&c.volume===volume)
    const jobs=(snapshot?.characterJobs??[]).filter(j=>j.kind==='inherit'&&j.state==='completed'&&!j.adoptedId&&!excluded.includes(j.candidate?.characterId))
    const inferenceJobs=(snapshot?.characterJobs??[]).filter(j=>j.kind==='inherit'&&['pending','running','failed','interrupted'].includes(j.state)&&!excluded.includes(j.candidate?.characterId))
    const inferenceBusy=inferenceJobs.some(job=>['pending','running'].includes(job.state))
    const candidate=jobs.find(j=>j.id===candidateId),scope=React.useRef(null),mounted=React.useRef(false),saving=React.useRef(false),latestSelection=React.useRef(selection);latestSelection.current=selection
    if(!scope.current||scope.current.root!==props.root||scope.current.volume!==volume||scope.current.data!==props.data)scope.current={root:props.root,volume,data:props.data}
    const ticket=scope.current,isCurrent=()=>mounted.current&&scope.current===ticket
    React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
    React.useEffect(()=>{setSelection(null);setCandidateId('');setConfirmUnknown({});setIncludeExited(false)},[props.root,volume])
    const previous=snapshot?.volumes?.find(v=>Number(v.id.split('-')[1])===Number(volume.split('-')[1])-1),closure=previous?snapshot?.closures?.[previous.id]:null
    const ending=snapshot?.previousVolumeEnding,endingNumber=ending?.chapterId?.startsWith(`${previous?.id}-chapter-`)?Number(ending.chapterId.split('-').at(-1)):0
    const ready=!!previous&&!!closure&&!closure.needsReview
    async function saveCast(){if(saving.current||workspace.busy||!isCurrent())return;saving.current=true;const submitted=latestSelection.current;try{const result=await workspace.write({action:'character-cast',excluded:submitted?.excluded??cast?.excluded??[],expectedVersion:submitted?.version??cast?.version});if(result&&isCurrent()&&latestSelection.current===submitted)setSelection(null)}finally{saving.current=false}}
    const change=(id,checked)=>{const next={excluded:checked?excluded.filter(value=>value!==id):[...excluded,id],version:selection?.version??cast?.version};latestSelection.current=next;setSelection(next)}
    const apply=async job=>{const result=await workspace.write({action:'character-apply',characterJobId:job.id,confirmUnknown:!!confirmUnknown[job.id]});if(result&&isCurrent())setCandidateId('')}
    const candidateBody=candidate?h('div',{className:'dsw-volume-candidate-detail'},h('div',{className:'dsw-volume-candidate-reading'},h('header',{className:'dsw-volume-card-intro'},h('h2',null,candidate.candidate.value.state.name),h('p',null,t('v2.volumeCard.candidateHint'))),h(Status,{workspace}),h(CharacterProfile,{props:{...props,identities:snapshot?.identities},state:candidate.candidate.value.state}),
      candidate.candidate.conflicts?.length?h('aside',{className:'dsw-note dsw-note-warn'},h('p',null,t('v2.pendingChanges')),h('ul',null,candidate.candidate.conflicts.map((fact,index)=>h('li',{key:index},`${fact.entity??candidate.candidate.value.state.name} · ${characterFields.includes(fact.field)?t(`v2.characterField.${fact.field}`):fact.field} · ${fact.quote??''}`))),h('label',null,h('input',{type:'checkbox',checked:!!confirmUnknown[candidate.id],onChange:e=>setConfirmUnknown({...confirmUnknown,[candidate.id]:e.target.checked})}),t('v2.confirmUnresolved'))):null),
      candidate.candidate.evidence?.length?h('details',{className:'dsw-audit-details'},h('summary',null,t('v2.inheritanceEvidence')),h('ul',null,candidate.candidate.evidence.map((item,index)=>h('li',{key:index},h('strong',null,t(`v2.characterField.${item.field}`)),h('p',null,item.quote),h('small',{className:'dsw-muted'},item.sourceId))))):null,
      candidate.candidate.warnings?.length?h('aside',{className:'dsw-note dsw-note-warn'},h('strong',null,t('v2.inheritanceReview')),h('ul',null,candidate.candidate.warnings.map((warning,index)=>h('li',{key:index},warning))),h('label',null,h('input',{type:'checkbox',checked:!!confirmUnknown[candidate.id],onChange:e=>setConfirmUnknown({...confirmUnknown,[candidate.id]:e.target.checked})}),t('v2.inheritanceConfirmGap'))):null,
      h(ResultAudit,{props,diagnostics:candidate.diagnostics,usage:candidate.usageNormalized,state:candidate.state}),
      h('footer',{className:'dsw-v3-save'},button(t('v2.inheritanceDiscard'),async()=>{const result=await workspace.write({action:'character-discard',characterJobId:candidate.id});if(result&&isCurrent())setCandidateId('')},workspace.busy),button(t('v2.confirmSnapshot'),()=>apply(candidate),workspace.busy||inferenceBusy||phaseLocked||(!!candidate.candidate.conflicts?.length||!!candidate.candidate.warnings?.length)&&!confirmUnknown[candidate.id],{className:'dsw-button dsw-button-primary'}))):null
    return h('section',{className:'dsw-v3-preparation'},h('div',{className:'dsw-v2-section-head'},h('div',null,h('small',{className:'dsw-muted'},t('v2.volumeStart')),h('h3',null,t('v2.volumeCharacters'))),h('span',{className:'dsw-v2-tag'},`${cards.filter(c=>c.character?.status==='confirmed'&&!c.needsReview).length} / ${cards.length} · ${t('v2.confirmed')}`)),h('p',{className:'dsw-muted'},t('v2.inheritHint')),
      availableIdentities.length?h('details',{className:'dsw-volume-cast'},h('summary',null,t('v2.inheritRoster')),h('p',{className:'dsw-muted'},t('v2.volumeCard.castHint')),h('label',null,h('input',{type:'checkbox',checked:includeExited,onChange:e=>setIncludeExited(e.target.checked)}),t('v2.includeExited')),h('div',{className:'dsw-v3-roster'},eligible.map(c=>h('label',{key:c.id},h('input',{type:'checkbox',checked:!excluded.includes(c.id),onChange:e=>change(c.id,e.target.checked)}),c.name))),button(t('v2.volumeCard.saveCast'),saveCast,workspace.busy||!selection),selection?h('p',{role:'status',className:'dsw-muted'},t('v2.volumeCard.saveCastFirst')):null):null,
      previous?h('aside',{className:'dsw-volume-card-intro'},h('strong',null,`${previous.title} · ${t(ready?'v2.closedVolume':'v2.unclosedVolume')}`),h('p',null,t('v2.volumeCard.closureHint')),!ready?button(t('v2.volumeCard.closePrevious'),()=>workspace.write({action:'character-close-volume',volume:previous.id,through:endingNumber}),workspace.busy||!endingNumber||ending?.needsReview):null):null,
      h('div',{className:'dsw-v2-actions'},button(t('v2.inheritCharacters'),()=>workspace.write({action:'character-prepare',characterIds:selectedIds,includeExited,...inheritanceOptions}),workspace.busy||inferenceBusy||phaseLocked||!ready||!selectedIds.length||!!selection),button(t('v2.rebuildCharacters'),()=>workspace.write({action:'character-prepare',rebuild:true,characterIds:selectedIds,includeExited,...inheritanceOptions}),workspace.busy||inferenceBusy||phaseLocked||!ready||!selectedIds.length||!!selection),button(t('v2.viewVolumeCharacters'),()=>{props.screenState?.set(`v2:${props.root}:charactersJump`,volume);props.setScreen?.('characters')})),
      inferenceJobs.length?h('section',{'data-inheritance-tasks':volume,className:'dsw-v4-panel'},h('h4',null,t('v2.inheritanceTasks')),inferenceJobs.map(job=>h('article',{key:job.id},h('div',{className:'dsw-v2-section-head'},h('strong',null,job.candidate?.value.state.name),h('span',{className:'dsw-v2-tag'},t(`v2.state.${job.state}`))),h(ResultError,{props,job}),h(ResultAudit,{props,diagnostics:job.diagnostics,usage:job.usageNormalized,state:job.state}),job.raw?h('details',{className:'dsw-audit-details'},h('summary',null,t('v2.inheritanceRaw')),h('pre',{className:'dsw-v2-stream'},job.raw)):null,
        ['pending','running'].includes(job.state)?button(t('v2.inheritanceCancel'),()=>workspace.write({action:'character-stop',characterJobId:job.id}),workspace.busy):button(t('v2.inheritanceRetry'),()=>workspace.write({action:'character-prepare',characterIds:[job.characterId],rebuild:true,instructions:job.instructions,connectionId:job.connectionId,presetId:job.presetId}),workspace.busy||inferenceBusy||phaseLocked||!ready)))):null,
      h('div',{className:'dsw-v3-roster'},cards.map(c=>h('div',{key:c.id},h('strong',null,c.title),h('span',{className:'dsw-v2-tag'},t(c.needsReview?'v2.needsReview':`v2.cardStatus.${c.character?.status??'draft'}`))))),
      jobs.length?h('div',{className:'dsw-volume-candidate-grid'},jobs.map((job,index)=>h(CharacterCandidateCard,{key:job.id,props,card:{title:job.candidate.value.state.name,characterState:job.candidate.value.state,content:''},index,onOpen:()=>setCandidateId(job.id)}))):null,
      candidate?Dialog?h(Dialog,{id:'dsw-volume-candidate-dialog',size:'wide',title:t('v2.volumeCard.candidateTitle'),t:key=>props.t(key==='common.cancel'?'v2.close':key),onClose:()=>setCandidateId(''),closeDisabled:workspace.busy},candidateBody):h('section',{role:'dialog','aria-modal':true,'aria-label':t('v2.volumeCard.candidateTitle')},button(t('v2.close'),()=>setCandidateId(''),workspace.busy),candidateBody):null)
  }
  function CharacterMigration({props,workspace}) {
    const [preview,setPreview]=React.useState(null),[matches,setMatches]=React.useState({}),[restore,setRestore]=React.useState(null)
    const migration=workspace.snapshot?.migrations?.filter(m=>m.status!=='reverted').at(-1)
    if(!workspace.snapshot?.migration?.length&&!migration)return null
    return h('details',{className:'dsw-v3-migration'},h('summary',null,props.t('v2.migrateCharacters')),h('p',{className:'dsw-muted'},props.t('v2.migrateHint')),button(props.t('v2.migratePreview'),async()=>{const r=await workspace.write({action:'character-migrate-preview'});if(r)setPreview(r.preview)},workspace.busy),
      preview? h('div',{className:'dsw-v2-editor'},preview.map(c=>h('article',{key:c.id},h('strong',null,c.title),h('p',null,`${c.volume} · ${(c.volumes??[]).join(', ')}`),field(props.t,'v2.existingIdentity',h('select',{value:matches[c.id]??c.proposedCharacterId,onChange:e=>setMatches({...matches,[c.id]:e.target.value})},preview.map(other=>h('option',{key:other.id,value:other.proposedCharacterId},other.title)),(workspace.snapshot?.identities??[]).map(other=>h('option',{key:other.id,value:other.id},other.name))))))):null,
      preview?button(props.t('v2.migrateConfirm'),async()=>{const r=await workspace.write({action:'character-migrate',mappings:preview.map(c=>({cardId:c.id,characterId:matches[c.id]??c.proposedCharacterId,volume:c.volume??workspace.volume,expectedVersion:c.version}))});if(r)setPreview(null)},workspace.busy,{className:'dsw-button dsw-button-primary'}):null,
      migration?button(props.t('v2.restoreMigrationPreview'),async()=>{const r=await workspace.write({action:'character-migration-restore-preview',migrationId:migration.id});if(r)setRestore(r.preview)},workspace.busy):null,
      restore?h('div',null,h('p',null,props.t('v2.restoreMigrationHint')),h('pre',{className:'dsw-v2-stream'},restore.cards.map(c=>`${c.volume} · ${c.title}`).join('\n')),button(props.t('v2.restoreMigration'),async()=>{const r=await workspace.write({action:'character-migration-restore',migrationId:restore.migrationId,expectedVersion:restore.version});if(r)setRestore(null)},workspace.busy)):null)
  }
  function CharacterModal({ props, card, workspace, mode, onClose, onSaved }) {
    const [shownId,setShownId]=React.useState(card?.id??''),[shownVolume,setShownVolume]=React.useState(card?.volume??workspace.volume),[editing,setEditing]=React.useState(mode==='edit')
    const own=useWorkspace(props,{kind:'preparation',phase:'P2',libraryKey:'characterDialog',independent:true,fixedVolume:shownVolume,number:1})
    const snapshot=own.snapshot??workspace.snapshot
    const selected=(snapshot?.characterCards??snapshot?.cards??[]).find(c=>c.id===shownId)??(card?.id===shownId?card:null)
    const modalWorkspace={...own,snapshot,busy:own.busy||workspace.busy,write:async payload=>{if(!workspace.isCurrent())return null;const result=await own.write(payload);return workspace.isCurrent()?result:null}}
    const openCard=c=>{setShownId(c.id);setShownVolume(c.volume);setEditing(false)}
    const saved=c=>{setShownId(c.id);if(c.volume===workspace.volume)onSaved?.(c);void workspace.refresh()}
    const title=props.t(editing?selected?'v2.characterEdit':'v2.newCharacterCard':'v2.characterDossier')
    const body=editing?h('div',{className:'dsw-character-create-body'},h('header',{className:'dsw-character-create-cover'},h('span',{className:'dsw-character-edit-monogram','aria-hidden':true},selected?.title?.slice(0,1)||'✦'),h('div',null,h('span',{className:'dsw-v3-eyebrow'},props.t('v2.characterLibrary')),h('h2',null,selected?.title||props.t('v2.newCharacterCard')),h('p',null,props.t('v2.characterCreateHint'))),h('div',{className:'dsw-character-edit-meta'},h('span',{className:'dsw-v2-tag'},snapshot?.volumes?.find(v=>v.id===shownVolume)?.title??shownVolume),h('span',{className:'dsw-v2-tag'},props.t(`v2.cardStatus.${selected?.character?.status??'draft'}`)))),h(Status,{workspace:modalWorkspace}),h(CardEditor,{key:selected?.id??`new:${shownVolume}`,props,card:selected,workspace:modalWorkspace,type:'character',withPortrait:true,onSaved:saved})):selected?h(CharacterDossier,{key:selected.id,props,card:selected,workspace:modalWorkspace,onEdit:()=>setEditing(true),onOpenCard:openCard}):h('p',null,props.t('v2.loading'))
    return Dialog?h(Dialog,{key:`character:${editing}`,id:'dsw-v2-character-dialog',size:'wide',t:key=>props.t(key==='common.cancel'?'v2.close':key),title,onClose,closeDisabled:modalWorkspace.busy},body):h('section',{role:'dialog','aria-modal':true,'aria-label':title},button(props.t('v2.close'),onClose,modalWorkspace.busy),body)
  }
  function VolumeContext({props,workspace,onSelectPhase}) {
    const ending=workspace.snapshot?.previousVolumeEnding,impact=workspace.snapshot?.preparationImpact
    return h(React.Fragment,null,ending?h('details',null,h('summary',null,props.t('v2.actualPreviousEnding')),h('p',null,ending.summary),h('small',null,ending.chapterId),ending.needsReview?h('p',{className:'dsw-note'},props.t('v2.needsReview')):null):null,
      impact?h('aside',{className:'dsw-note dsw-note-warn','data-preparation-impact':workspace.volume},h('strong',null,props.t('v2.preparationImpact')),h('p',null,props.t('v2.impactReviewHint')),
        h('details',{className:'dsw-audit-details'},h('summary',null,props.t('v2.impactSources')),h('ul',null,(impact.sources??[{id:impact.chapterId}]).map(source=>h('li',{key:source.id},`${source.volume??''} · ${source.number??''} ${props.t('v2.chapter')} · ${source.id}`,source.valid===false?h('span',{className:'dsw-v2-tag'},props.t('v2.needsReview')):null)))),
        (impact.stages??[]).map(stage=>h('details',{key:stage.phase,className:'dsw-audit-details','data-impact-stage':stage.phase},h('summary',null,`${stage.phase} · ${props.t(`v2.${stage.phase}`)} · ${props.t(stage.reviewed?'v2.impactReviewed':stage.ready?'v2.impactPending':'v2.impactRepairFirst')}`),
          h('ul',null,stage.cards.map(card=>h('li',{key:card.id},card.title||card.id)),stage.removed.map(card=>h('li',{key:card.id},`${card.title||card.id} · ${props.t('v2.impactRemoved')}`))),
          !stage.ready?h('p',{className:'dsw-muted'},props.t('v2.impactRepairHint')):null,h('div',{className:'dsw-v2-actions'},onSelectPhase?button(props.t('v2.impactViewPhase'),()=>onSelectPhase(stage.phase),workspace.busy):null,
            button(props.t('v2.impactReviewPhase'),()=>workspace.write({action:'review-impact-phase',phase:stage.phase,expectedImpactVersion:impact.version,expectedSnapshotHash:stage.snapshotHash}),workspace.busy||!stage.ready||stage.reviewed||impact.sources?.some(source=>!source.valid),{'data-review-impact-phase':stage.phase})))),
        button(props.t('v2.confirmPreparation'),()=>workspace.write({action:'confirm-preparation',expectedImpactVersion:impact.version,expectedReviewHash:impact.snapshotHash}),workspace.busy||!impact.canConfirm,{'data-complete-impact':true})):null)
  }
  function Volume({ props, workspace, global = false, selected, onChange }) {
    const fallbackId=workspace.volume||'volume-01',fallbackNumber=Number(String(fallbackId).split('-')[1])||1
    const rawVolumes=workspace.snapshot?.volumes ?? [{ id: fallbackId, title: fill(props.t('toolbar.volumeFallback'), { number: fallbackNumber }) }]
    const overview=new Map((workspace.snapshot?.workflowOverview?.volumes ?? []).map(v=>[v.id,v]))
    const volumes=rawVolumes.map(v=>({...v,unlocked:overview.size?overview.get(v.id)?.unlocked!==false:true}))
    const options=global?[{id:'global',title:props.t('v2.global'),unlocked:true},...volumes]:volumes
    const value=selected ?? workspace.volume
    const current=options.find(option=>option.id===value)??options[0]
    const [open,setOpen]=React.useState(false)
    const rootRef=React.useRef(null)
    const menuId=React.useRef(`dsw-volume-menu-${Math.random().toString(36).slice(2)}`).current
    React.useEffect(()=>{
      if(!open||typeof document==='undefined')return undefined
      const close=e=>{if(!rootRef.current?.contains(e.target))setOpen(false)}
      const escape=e=>{if(e.key==='Escape'){setOpen(false);rootRef.current?.querySelector('.dsw-volume-trigger')?.focus()}}
      document.addEventListener('pointerdown',close)
      document.addEventListener('keydown',escape)
      return()=>{document.removeEventListener('pointerdown',close);document.removeEventListener('keydown',escape)}
    },[open])
    const choose=id=>{
      const target=options.find(option=>option.id===id)
      if(!target||target.unlocked===false)return
      ;(onChange ?? workspace.setVolume)?.(id)
      setOpen(false)
    }
    const selectOptions=options.map(option=>h('option',{key:option.id,value:option.id,disabled:option.unlocked===false},option.title))
    return field(props.t,'v2.volume',h('div',{className:'dsw-volume-picker',ref:rootRef,'data-open':open},
      // Keep a native control in the tree for form semantics and keyboard fallback; the visible menu is styled consistently below.
      h('select',{className:'dsw-volume-native',value,tabIndex:-1,'aria-hidden':true,onChange:e=>choose(e.target.value)},selectOptions),
      h('button',{type:'button',className:'dsw-volume-trigger','aria-haspopup':'listbox','aria-expanded':open,'aria-controls':menuId,onClick:()=>setOpen(value=>!value),onKeyDown:e=>{if((e.key==='ArrowDown'||e.key==='Enter'||e.key===' ')&&!open){e.preventDefault();setOpen(true)}},disabled:!options.length},
        h('span',{className:'dsw-volume-trigger-value'},current?.title??props.t('v2.scopeEmpty')),
        h('span',{className:'dsw-volume-trigger-chevron','aria-hidden':true})),
      open?h('div',{id:menuId,className:'dsw-volume-menu',role:'listbox','aria-label':props.t('v2.volume')},options.map(option=>h('button',{key:option.id,type:'button',className:'dsw-volume-option',role:'option','aria-selected':option.id===current?.id,disabled:option.unlocked===false,onClick:()=>choose(option.id),onKeyDown:e=>{if(e.key==='Escape'){e.preventDefault();setOpen(false);rootRef.current?.querySelector('.dsw-volume-trigger')?.focus()}}},h('span',null,option.title),option.id===current?.id?h('span',{className:'dsw-volume-option-check','aria-hidden':true},'✓'):null))):null
    ))
  }
  function Models({ props, onChange, taskType = 'setting' }) {
    const [settings, setSettings] = React.useState(null), [presets, setPresets] = React.useState([])
    const [connectionId, setConnection] = useStored(props, 'connection', '')
    // Inherited bindings and an author's explicit override are different values.
    // Keep the override across internal navigation, scoped by task type; never
    // turn a resolved setting binding into an explicit prose/review override.
    const [selection,setSelection]=useStored(props,`presetSelection:${taskType}`,null)
    const [binding,setBinding]=useStored(props,`presetBinding:${taskType}`,null)
    const presetId=selection?.id??binding?.id??''
    React.useEffect(() => {
      let live = true
      const bindingRequest = typeof props.data.resolvePresetBinding === 'function'
        ? props.data.resolvePresetBinding(props.root, { taskType })
        : Promise.resolve(null)
      Promise.allSettled([props.data.workshopPreferences?.({}), props.data.listPresets?.(props.root), bindingRequest]).then(results => {
        if (!live) return
        if (results[0].status === 'fulfilled') setSettings(results[0].value)
        if (results[1].status === 'fulfilled') setPresets(results[1].value?.presets ?? [])
        if (results[2].status === 'fulfilled' && results[2].value!==null && results[2].value?.available !== false) {
          setBinding({id:results[2].value.presetId??'',revision:results[2].value.revision??null})
        }
      }); return () => { live = false }
    }, [props.data, props.root, taskType])
    React.useEffect(() => { onChange({ connectionId: connectionId || undefined, presetId: selection?.id || undefined }) }, [connectionId, selection?.id,binding?.id,binding?.revision])
    const choosePreset = event => setSelection(event.target.value?{id:event.target.value}:null)
    return h('div', { className: 'dsw-v2-fields' },
      field(props.t, 'v2.model', h('select', { value: connectionId, disabled: settings?.useSessionApi, onChange: e => setConnection(e.target.value) },
        h('option', { value: '' }, props.t(settings?.useSessionApi ? 'v2.sessionApi' : 'v2.defaultBinding')),
        (settings?.profiles ?? []).map(p => h('option', { key: p.id, value: p.id }, p.name || p.model)))),
      field(props.t, 'v2.preset', h('select', { value: presetId, onChange: choosePreset }, h('option', { value: '' }, props.t('v2.defaultBinding')),
        presets.map(p => h('option', { key: p.id ?? p.presetId, value: p.id ?? p.presetId }, p.sourceName || p.name || p.id)))))
  }
  function CharacterEditor({ props, card, workspace, onSaved, withPortrait = false }) {
    const identity=card?.id??`new:${workspace.volume}`
    const defaultChapter=Math.max(0,...(workspace.snapshot?.prose??[]).filter(p=>p.volume===workspace.volume&&p.adopted).map(p=>p.number))+1
    const initial={state:emptyCharacter(card),plan:card?.character?.plan??'',secrets:card?.character?.authorNotes?.secrets??'',notes:card?.character?.authorNotes?.notes??'',chapter:card?.character?.effectiveFrom.number??defaultChapter,version:card?.version,characterId:card?.characterId??'',presence:card?.character?.presence??'active',revisionMode:'',dirty:false,creationRequestId:globalThis.crypto?.randomUUID?.()??`${Date.now()}-${Math.random()}`}
    const [draft,setDraft]=useStored(props,`characterDraft:${identity}`,initial)
    const latest=React.useRef(draft);latest.current=draft
    const effectiveChapter=card?.character?.effectiveFrom?.number??draft.chapter
    const affectsWritten=(workspace.snapshot?.prose??[]).some(p=>p.volume===workspace.volume&&p.adopted&&p.number>=effectiveChapter)
    const [fields,setFields]=React.useState([]),[instructions,setInstructions]=React.useState(''),[model,setModel]=React.useState({}),[aiId,setAiId]=useStored(props,`characterAI:${identity}`,''),[notice,setNotice]=React.useState('')
    const [editorTab,setEditorTab]=useStored(props,`characterEditorTab:${identity}`,'profile')
    const [customName,setCustomName]=React.useState('')
    const mounted=React.useRef(false),saving=React.useRef(false),scope=React.useRef(null)
    if(!scope.current||scope.current.root!==props.root||scope.current.volume!==workspace.volume||scope.current.identity!==identity||scope.current.data!==props.data)scope.current={root:props.root,volume:workspace.volume,identity,data:props.data}
    const ticket=scope.current
    React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
    const isCurrent=()=>mounted.current&&scope.current===ticket
    const update=patch=>{const next={...latest.current,...patch,dirty:true};latest.current=next;setDraft(next)}
    const updateField=(key,value)=>update({state:{...latest.current.state,[key]:value}})
    const submittedState=state=>({...state,...Object.fromEntries(characterArrays.map(key=>[key,state[key].filter(value=>value.trim())]))})
    const ai=(workspace.snapshot?.characterJobs??[]).find(j=>j.id===aiId),running=ai?.state==='running',aiLocked=!!workspace.snapshot?.workflowGate&&!workspace.snapshot.workflowGate.phases?.P2?.allowed
    const candidateStale=(value=latest.current)=>!!ai&&(ai.kind!=='form'||(ai.cardId??null)!==(card?.id??null)||ai.volume!==workspace.volume||
      (ai.expectedVersion??null)!==(value.version??null)||card&&ai.expectedVersion!==card.version||ai.effectiveFrom.number!==Number(card?.character?.effectiveFrom?.number??value.chapter))
    async function save(status='draft') {
      if(saving.current)return null
      saving.current=true;setNotice('')
      const submitted=latest.current
      try {
        const point={volume:workspace.volume,number:Number(card?.character?.effectiveFrom?.number??submitted.chapter)}
        const character={...(card?.character??{}),state:submittedState(submitted.state),plan:submitted.plan,authorNotes:{secrets:submitted.secrets,notes:submitted.notes},presence:submitted.presence,status,effectiveFrom:point,
          asOf:card?.character?.asOf??{volume:workspace.volume,number:point.number-1}}
        const result=await workspace.write({action:'character-save',requestId:submitted.creationRequestId,revisionMode:submitted.revisionMode==='historical'?'historical':'',card:{...(card??{}),id:card?.id,characterId:submitted.characterId||undefined,type:'character',title:submitted.state.name,content:'',volume:workspace.volume,character,expectedVersion:submitted.version}})
        if(!isCurrent()||!result?.card)return null
        const next={...latest.current,version:result.card.version,dirty:latest.current!==submitted}
        latest.current=next
        if(!card&&onSaved){
          props.screenState?.set(`v2:${props.root}:characterDraft:${result.card.id}`,next)
          for(const key of ['portraitPrompt','portraitNegative','portraitArt','portraitAI','characterEditorTab']){
            const value=props.screenState?.get(`v2:${props.root}:${key}:new:${workspace.volume}`)
            if(value!==undefined)props.screenState?.set(`v2:${props.root}:${key}:${result.card.id}`,value)
          }
        }else setDraft(next)
        onSaved?.(result.card);return result.card
      } finally {saving.current=false}
    }
    async function generate(mode) {
      const submitted=latest.current
      const result=await workspace.write({action:'character-generate',mode,state:submittedState(submitted.state),fields,instructions,effectiveFrom:{volume:workspace.volume,number:Number(effectiveChapter)},cardId:card?.id,expectedVersion:submitted.version,...model})
      if(isCurrent()&&result?.characterJob)setAiId(result.characterJob.id)
    }
    function applyAI(){
      if(!isCurrent()||!ai?.candidate||candidateStale()||latest.current!==draft)return
      // Applying a candidate is explicit, and only touches fields returned by this request.
      const state={...latest.current.state};for(const key of ai.candidate.fields)state[key]=ai.candidate.state[key]
      update({state});setAiId('');setNotice(props.t('v2.aiApplied'))
    }
    const inputFor=key=>characterArrays.includes(key)?h('textarea',{rows:key==='aliases'?1:3,value:draft.state[key].join('\n'),placeholder:props.t('v2.onePerLine'),onChange:e=>updateField(key,e.target.value.split('\n'))}):h(key==='name'?'input':'textarea',{rows:3,value:draft.state[key],onChange:e=>updateField(key,e.target.value)})
    const addCustomField=()=>{const name=customName.trim();if(!name||Object.hasOwn(latest.current.state.customFields,name))return;updateField('customFields',{...latest.current.state.customFields,[name]:''});setCustomName('')}
    const tabs=['profile','state','ai',...(withPortrait?['portrait']:[])]
    const activeTab=tabs.includes(editorTab)?editorTab:'profile'
    const editorNode=React.useRef(null),previousTab=React.useRef(null)
    React.useEffect(()=>{const changed=previousTab.current!==null&&previousTab.current!==activeTab;previousTab.current=activeTab;if(changed)editorNode.current?.querySelector?.('[role="tabpanel"]:not([hidden])')?.scrollIntoView?.({block:'start'})},[activeTab])
    const tabId=key=>`dsw-character-edit-${key}`
    const panelProps=key=>({role:'tabpanel',id:`${tabId(key)}-panel`,'aria-labelledby':tabId(key),hidden:activeTab!==key,className:'dsw-character-edit-panel',tabIndex:0})
    const heading=key=>h('header',{className:'dsw-character-edit-heading'},h('h3',null,props.t(`v2.editor.${key}`)),h('p',null,props.t(`v2.editor.${key}Hint`)))
    const group=(label,keys)=>h('fieldset',{className:'dsw-v3-field-group'},h('legend',null,props.t(`v2.${label}`)),h('div',{className:'dsw-character-edit-fields'},keys.map(key=>h('div',{key,'data-field':key,className:key==='identity'||key==='currentCondition'?'dsw-character-edit-full':undefined},field(props.t,`v2.characterField.${key}`,inputFor(key))))))
    const form=h('div',{className:'dsw-v3-form'},
      h('nav',{className:'dsw-character-create-nav',role:'tablist','aria-label':props.t('v2.characterEdit')},tabs.map(key=>button(props.t(`v2.editor.${key}`),()=>setEditorTab(key),false,{key,id:tabId(key),role:'tab','aria-selected':activeTab===key,'aria-controls':`${tabId(key)}-panel`,tabIndex:activeTab===key?0:-1,onKeyDown:e=>{const move={ArrowRight:1,ArrowLeft:-1,Home:'first',End:'last'}[e.key];if(move===undefined)return;e.preventDefault();const index=move==='first'?0:move==='last'?tabs.length-1:(tabs.indexOf(key)+move+tabs.length)%tabs.length;setEditorTab(tabs[index]);e.currentTarget.parentElement?.querySelectorAll?.('[role="tab"]')?.[index]?.focus?.()}}))),
      card&&draft.version!==card.version?h('aside',{className:'dsw-note dsw-note-warn'},props.t('v2.staleCard'),button(props.t('v2.reloadCard'),()=>{latest.current=initial;setDraft(initial)})):null,
      h('section',panelProps('profile'),heading('profile'),
      !card?field(props.t,'v2.existingIdentity',h('select',{value:draft.characterId,onChange:e=>update({characterId:e.target.value})},h('option',{value:''},props.t('v2.createCharacter')),(workspace.snapshot?.identities??[]).map(c=>h('option',{key:c.id,value:c.id},c.name)))):null,
      (!card||affectsWritten)?h('div',{className:'dsw-character-baseline'},!card?field(props.t,'v2.editor.entryChapter',h('input',{type:'number',min:1,max:workspace.snapshot?.volumes?.find(v=>v.id===workspace.volume)?.chapterCount??2000,value:effectiveChapter,disabled:!!card,onChange:e=>update({chapter:Number(e.target.value)})})):null,card?field(props.t,'v2.revisionMode',h('select',{value:draft.revisionMode==='historical'?'historical':'',onChange:e=>update({revisionMode:e.target.value})},h('option',{value:''},props.t('v2.chooseRevision')),h('option',{value:'historical'},props.t('v2.historicalRevision')))):null):null,
      group('identityGroup',['name','aliases','identity']),group('appearanceGroup',['appearance','personality','motivation'])),
      h('section',panelProps('state'),heading('state'),group('stateGroup',['abilities','resources','currentCondition','pastEvents','knowledge']),
      h('fieldset',{className:'dsw-v3-field-group'},h('legend',null,props.t('v2.characterField.relationships')),(draft.state.relationships??[]).map((relation,index)=>h('div',{className:'dsw-v3-relation',key:index},
        field(props.t,'v2.relationTarget',h('select',{value:relation.targetCharacterId??'',onChange:e=>updateField('relationships',draft.state.relationships.map((r,i)=>i===index?{...r,targetCharacterId:e.target.value||null}:r))},h('option',{value:''},props.t('v2.unknown')), (workspace.snapshot?.identities??[]).filter(c=>c.id!==draft.characterId).map(c=>h('option',{key:c.id,value:c.id},c.name)))),
        field(props.t,'v2.relationDescription',h('textarea',{rows:2,value:relation.description,onChange:e=>updateField('relationships',draft.state.relationships.map((r,i)=>i===index?{...r,description:e.target.value}:r))})),button(props.t('v2.removeRelation'),()=>updateField('relationships',draft.state.relationships.filter((_,i)=>i!==index))))),button(props.t('v2.addRelation'),()=>updateField('relationships',[...draft.state.relationships,{targetCharacterId:null,description:''}]))),
      h('details',{className:'dsw-v3-field-group'},h('summary',null,props.t('v2.characterField.customFields')),Object.entries(draft.state.customFields).map(([key,value])=>h('div',{key},h('label',{className:'dsw-v2-field'},h('span',null,key),h('textarea',{value,onChange:e=>updateField('customFields',{...draft.state.customFields,[key]:e.target.value})})),button(props.t('v2.removeCustomField'),()=>updateField('customFields',Object.fromEntries(Object.entries(draft.state.customFields).filter(([name])=>name!==key)))))),
        h('div',{className:'dsw-v2-actions'},h('input',{'aria-label':props.t('v2.editor.customName'),placeholder:props.t('v2.editor.customName'),value:customName,onChange:e=>setCustomName(e.target.value),onKeyDown:e=>{if(e.key==='Enter'){e.preventDefault();addCustomField()}}}),button(props.t('v2.editor.addCustom'),addCustomField,!customName.trim()||Object.hasOwn(draft.state.customFields,customName.trim()))))),
      h('section',panelProps('ai'),heading('ai'),h('section',{className:'dsw-v3-ai'},h('p',{className:'dsw-muted'},props.t('v2.aiFormHint')),
        field(props.t,'v2.instructions',h('textarea',{rows:4,value:instructions,placeholder:props.t('v2.editor.instructionsHint'),onChange:e=>setInstructions(e.target.value)})),
        h('fieldset',{className:'dsw-character-ai-fields'},h('legend',null,props.t('v2.editor.selectFields')),characterFields.map(key=>h('label',{key,className:'dsw-character-ai-choice'},h('input',{type:'checkbox',checked:fields.includes(key),onChange:e=>setFields(previous=>e.target.checked?[...new Set([...previous,key])]:previous.filter(v=>v!==key))}),props.t(`v2.characterField.${key}`)))),
        h('details',{className:'dsw-character-model-options'},h('summary',null,props.t('v2.generationModel')),h(Models,{props,onChange:setModel})),
        h('div',{className:'dsw-v2-actions'},button(props.t('v2.aiGenerate'),()=>generate('generate'),workspace.busy||running||aiLocked),button(props.t('v2.aiComplete'),()=>generate('complete'),workspace.busy||running||!fields.length||aiLocked),button(props.t('v2.aiPolish'),()=>generate('polish'),workspace.busy||running||!fields.length||aiLocked),running?button(props.t('v2.stop'),()=>workspace.write({action:'character-stop',characterJobId:ai.id})):null),
        ai?.diagnostics?h(ResultAudit,{props,diagnostics:ai.diagnostics,usage:ai.usageNormalized,state:ai.state}):null,ai?.reason?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},ai.reason):null,
        ai?.raw&&!ai.candidate?h('details',null,h('summary',null,props.t('v2.rawCandidate')),h('pre',{className:'dsw-v2-stream'},ai.raw)):null,
        ai?.candidate?h('div',{className:'dsw-v3-comparison'},h('h4',null,props.t('v2.aiCandidate')),ai.candidate.fields.map(key=>h('article',{key},h('strong',null,props.t(`v2.characterField.${key}`)),h('div',{className:'dsw-v3-compare-grid'},h('pre',null,typeof draft.state[key]==='string'?draft.state[key]:JSON.stringify(draft.state[key],null,2)),h('pre',null,typeof ai.candidate.state[key]==='string'?ai.candidate.state[key]:JSON.stringify(ai.candidate.state[key],null,2))))),h('p',{className:'dsw-muted'},props.t('v2.aiCandidateHint')),candidateStale()?h('p',{role:'status',className:'dsw-note'},props.t('v2.aiCandidateStale')):null,button(props.t('v2.applyCandidate'),applyAI,candidateStale(),{className:'dsw-button dsw-button-primary'}),button(props.t('v2.discardCandidate'),()=>setAiId(''))):null)),
      withPortrait?h('aside',{...panelProps('portrait'),className:'dsw-character-edit-panel dsw-v2-editor'},heading('portrait'),h('details',{className:'dsw-character-model-options'},h('summary',null,props.t('v2.generationModel')),h(Models,{props,onChange:setModel})),h(PortraitPanel,{props,card,title:draft.state.name,content:draft.state.appearance,workspace,state:submittedState(draft.state),version:draft.version??card?.version,effectiveFrom:{volume:workspace.volume,number:Number(effectiveChapter)},model,job:workspace.snapshot?.portraitJobs?.filter(j=>j.cardId===card?.id).at(-1),onRefresh:workspace.refresh,refreshKey:workspace.snapshot?.portraits?.[card?.id]?.id,disabled:workspace.busy||!draft.state.name.trim(),onGenerate:async(prompt,negative)=>{const saved=await save(card?.character?.status??'draft');if(!saved)return null;return workspace.write({action:'portrait-start',cardId:saved.id,expectedVersion:saved.version,prompt,negative})}}),
      card?.character?(workspace.snapshot?.cards??[]).filter(c=>c.id!==card.id&&c.characterId===card.characterId&&c.character?.state.appearance===card.character.state.appearance&&workspace.snapshot?.portraits?.[c.id]).map(c=>button(`${props.t('v2.reusePortrait')} · ${workspace.snapshot?.volumes?.find(v=>v.id===c.volume)?.title??c.volume}`,()=>workspace.write({action:'portrait-inherit',cardId:card.id,fromCardId:c.id,expectedVersion:card.version,expectedSourceVersion:c.version}),workspace.busy||draft.dirty,{key:c.id})):null):null,
      h('footer',{className:'dsw-v3-save'},h('div',null,h('strong',null,props.t(draft.dirty?'v2.editor.unsaved':'v2.completeSnapshot')),h('small',{className:'dsw-muted'},props.t(draft.state.name.trim()?'v2.unknownAllowed':'v2.editor.nameRequired')),notice?h('p',{role:'status'},notice):null),h('div',{className:'dsw-v2-actions'},button(props.t('v2.saveDraft'),()=>save('draft'),workspace.busy||!draft.state.name.trim()),button(props.t('v2.confirmSnapshot'),()=>save('confirmed'),workspace.busy||!draft.state.name.trim(),{className:'dsw-button dsw-button-primary'}))))
    return h('div',{ref:editorNode,className:'dsw-v2-character-edit'},form)
  }
  function CardEditor({ props, card, workspace, type, scope, onSaved, onSelect, withPortrait = false }) {
    const numbered=['chapter','unit'].includes(type)||type==='chapter-collection'&&(!card||card.number!==undefined)
    if(type==='character')return h(CharacterEditor,{props,card,workspace,onSaved,withPortrait})
    const identity = card?.id ?? `new:${type}:${scope || workspace.volume}`
    const globalScope=scope==='global'||!scope&&card?.scope==='global'
    const fixedBlueprint=globalScope?Object.values(PREPARATION_BLUEPRINTS).find(plan=>plan.type===type):null
    const defaultSlot=card?.blueprintSlot??(!card?fixedBlueprint?.slots.find(slot=>!(workspace.snapshot?.cards??[]).some(c=>c.type===type&&c.scope==='global'&&c.blueprintSlot===slot.id&&!c.missing))?.id:'')
    const draftVolume=globalScope?'global':workspace.volume,draftKey=`card:${identity}:${draftVolume}`
    const legacyDraft=globalScope?props.screenState?.get(`v2:${props.root}:card:${identity}:${workspace.volume}`):undefined
    const collectionNumber=card?.number??1
    const collectionStart=(collectionNumber-1)*15+1
    const defaultChapters=type==='chapter-collection'&&!card?Array.from({length:15},(_,index)=>({number:collectionStart+index,title:`${props.t('v2.chapterPrefix')}${collectionStart+index}${props.t('v2.chapterSuffix')}`,content:''})):[]
    const legacyChapters=type==='chapter-collection'&&card&&!card.chapters?.length
      ?(card.chapterIds??[]).map(id=>workspace.snapshot?.cards?.find(item=>item.id===id)).filter(Boolean).map(item=>({number:item.number,title:item.title,content:item.content??''}))
      :[]
    const [draft, setDraft] = useStored(props, draftKey, legacyDraft??{ title: card?.title ?? '', content: card?.unitSummary ?? card?.content ?? '', chapters: card?.chapters?.length?card.chapters:(legacyChapters.length?legacyChapters:defaultChapters), version: card?.version, parentId: card?.parentId ?? '', volumes: card?.volumes ?? (globalScope?[]:[workspace.volume]), number: card?.number ?? 1, blueprintSlot:defaultSlot??'',volumePlan: card?.volumePlans?.[workspace.volume] ?? '',availableVolume:card?.availableFrom?.volume??card?.volume??workspace.volume,availableChapter:card?.availableFrom?.number??0 })
    React.useEffect(()=>{const key=`v2:${props.root}:${draftKey}`;if(globalScope&&legacyDraft!==undefined&&props.screenState?.get(key)===undefined)props.screenState.set(key,legacyDraft)},[props.root,props.screenState,draftKey])
    const latestDraft = React.useRef(draft); latestDraft.current=draft
    const scopeKey=`${props.root}:${identity}:${draftVolume}`
    const currentScope=React.useRef(scopeKey);currentScope.current=scopeKey
    const mounted=React.useRef(true),saving=React.useRef(false)
    React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
    const updateDraft = next => {latestDraft.current=next;setDraft(next)}
    const update = (key, value) => updateDraft({ ...latestDraft.current, [key]: value })
    const updateNumber = number => {
      const current=latestDraft.current
      const titleOf=value=>`${props.t('v2.chapterPrefix')}${value}${props.t('v2.chapterSuffix')}`
      updateDraft({...current,number,...(type==='chapter-collection'?{chapters:(current.chapters??[]).map((chapter,index)=>{
        const nextNumber=(number-1)*15+index+1
        return {...chapter,number:nextNumber,title:chapter.title===titleOf(chapter.number)?titleOf(nextNumber):chapter.title}
      })}:{})})
    }
    async function save() {
      if(saving.current)return null
      saving.current=true
      const submitted=latestDraft.current
      const submittedChapters=type==='chapter-collection'
        ?(submitted.chapters??[]).map((chapter,index)=>({...chapter,number:(Number(submitted.number)-1)*15+index+1}))
        :undefined
      try {
        const result = await workspace.write({ action: 'save-card', card: { ...(card ?? {}), type, title: submitted.title, content: submitted.content,
          ...(type==='chapter-collection'?{chapters:submittedChapters}:{}),
          ...(fixedBlueprint&&submitted.blueprintSlot?{blueprintSlot:submitted.blueprintSlot}:{}),
          volume: card?.volume ?? (scope === 'global' ? undefined : workspace.volume), scope: scope ? scope === 'global' ? 'global' : 'volume' : card?.scope ?? 'volume',
          parentId: submitted.parentId || null, volumes: globalScope?card?.volumes??[]:submitted.volumes, number: numbered ? submitted.number : card?.number,
          ...(card?.unitSummary!==undefined?{unitSummary:submitted.content}:{}),
          availableFrom:type==='world'&&submitted.availableChapter?{volume:submitted.availableVolume,number:submitted.availableChapter}:undefined,
          volumePlans: type === 'character' ? { ...(card?.volumePlans ?? {}), [workspace.volume]: submitted.volumePlan } : card?.volumePlans, expectedVersion: submitted.version } },{onResult:result=>{
            if(result?.ok&&result.card&&!card&&currentScope.current===scopeKey&&latestDraft.current!==submitted)
              props.screenState?.set(`v2:${props.root}:card:${result.card.id}:${draftVolume}`,{...latestDraft.current,version:result.card.version})
          }})
        if(!mounted.current||currentScope.current!==scopeKey)return null
        if (result?.card) {
          const next={...latestDraft.current,version:result.card.version}
          if(!card&&onSaved){
            // The saved editor has a new identity; carry over text entered while saving.
            props.screenState?.set(`v2:${props.root}:card:${result.card.id}:${draftVolume}`,next)
            updateDraft({...next,title:'',content:'',chapters:defaultChapters,number:1,blueprintSlot:'',version:undefined,volumePlan:''})
          }else updateDraft(next)
          onSaved?.(result.card)
        }
        return result?.card
      } finally {saving.current=false}
    }
    const form = h('section', { className: 'dsw-v2-editor' },
      h('h3', null, props.t(card ? 'v2.editCard' : 'v2.newCard')),
      card && draft.version !== card.version ? h('p', { role: 'alert' }, props.t('v2.staleCard')) : null,
       card && draft.version !== card.version ? button(props.t('v2.reloadCard'),()=>updateDraft({...draft,title:card.title,content:card.unitSummary??card.content,chapters:card.chapters?.length?card.chapters:(legacyChapters.length?legacyChapters:defaultChapters),version:card.version,parentId:card.parentId??'',volumes:card.volumes??[],number:card.number??1,volumePlan:card.volumePlans?.[workspace.volume]??'',availableVolume:card.availableFrom?.volume??card.volume??workspace.volume,availableChapter:card.availableFrom?.number??0})) : null,
      field(props.t, 'v2.title', h('input', { value: draft.title, onChange: e => update('title', e.target.value) })),
      fixedBlueprint?field(props.t,'v2.blueprintPurpose',h('select',{value:card?.blueprintSlot??draft.blueprintSlot??'',disabled:!!card?.blueprintSlot,onChange:e=>update('blueprintSlot',e.target.value)},h('option',{value:''},props.t('v2.blueprintChoosePurpose')),fixedBlueprint.slots.map(slot=>h('option',{key:slot.id,value:slot.id,disabled:(workspace.snapshot?.cards??[]).some(c=>c.id!==card?.id&&c.type===type&&c.scope==='global'&&c.blueprintSlot===slot.id&&!c.missing)},props.t(`v2.blueprintTitle.${slot.id}`))))):null,
       numbered ? field(props.t, 'v2.cardNumber', h('input', { type: 'number', min: 1, value: draft.number, disabled:!!card,onChange: e => updateNumber(Number(e.target.value)) })) : null,
      type === 'world' ? field(props.t, 'v2.parent', h('select', { value: draft.parentId, onChange: e => update('parentId', e.target.value) },
        h('option', { value: '' }, props.t('v2.treeRoot')), (workspace.snapshot?.cards ?? []).filter(c => c.type === 'world' && c.id !== card?.id).map(c => h('option', { key: c.id, value: c.id }, c.title)))) : null,
      type==='world'?h('details',null,h('summary',null,props.t('v2.knowledgePoint')),field(props.t,'v2.volume',h('select',{value:draft.availableVolume,onChange:e=>update('availableVolume',e.target.value)},(workspace.snapshot?.volumes??[]).map(v=>h('option',{key:v.id,value:v.id},v.title)))),field(props.t,'v2.availableChapter',h('input',{type:'number',min:0,value:draft.availableChapter,onChange:e=>update('availableChapter',Number(e.target.value))}))):null,
      field(props.t, card?.unitSummary!==undefined?'v2.unitSummary':'v2.cardContent', h('textarea', { className: 'dsw-v2-card-text', value: draft.content, onChange: e => update('content', e.target.value) })),
      card?.unitSummary!==undefined?h('p',{className:'dsw-muted'},props.t('v2.unitSummaryHint')):null,
      type==='chapter-collection'?h('section',{className:'dsw-embedded-chapter-editor'},h('h4',null,props.t('v2.chapterCollectionContents')),(draft.chapters??[]).map((chapter,index)=>h('article',{key:index,className:'dsw-embedded-chapter-editor-row'},h('strong',null,`${props.t('v2.chapterPrefix')}${(Number(draft.number)-1)*15+index+1}`),field(props.t,'v2.title',h('input',{value:chapter.title??'',onChange:e=>update('chapters',(draft.chapters??[]).map((item,i)=>i===index?{...item,title:e.target.value}:item))})),field(props.t,'v2.cardContent',h('textarea',{rows:3,value:chapter.content??'',onChange:e=>update('chapters',(draft.chapters??[]).map((item,i)=>i===index?{...item,content:e.target.value}:item))}))))) : null,
      button(props.t('v2.saveCard'), save, workspace.busy || !draft.title.trim() || !!fixedBlueprint&&(!draft.content.trim()||!card&&!draft.blueprintSlot),{className:'dsw-button dsw-button-primary'}),
       card?.type==='chapter-collection'&&!card.chapters?.length?h('p',{className:'dsw-muted'},props.t('v2.legacyChapterCollectionHint')):null,
      card ? h('small', null, card.sourcePath) : null)
    return form
  }
  function Job({ props, workspace, prose = false }) {
    const job = workspace.snapshot?.job
    const jobs = (workspace.snapshot?.jobs ?? []).filter(j => (PREPARATION_BLUEPRINTS[workspace.phase]||j.volume === workspace.volume) && (!workspace.kind || j.kind === workspace.kind) && (!workspace.phase || j.phase === workspace.phase))
    return h(React.Fragment, null, jobs.length ? field(props.t, 'v2.jobHistory', h('select', { value: job?.id ?? '', onChange: e => workspace.selectJob(e.target.value) },
      jobs.map(j => h('option', { key: j.id, value: j.id }, `${j.id.slice(0,8)} · ${props.t(`v2.state.${j.state}`)}`)))) : null,
      job ? h(JobContent, { key: job.id, props, workspace, prose, job }) : null)
  }
  function candidateCharacterState(props, card) {
    const state = { ...emptyCharacter({ title: card.title }), ...(card.character?.state ?? card.characterState) }
    // Older retained candidates may only have Markdown. Read labelled sections
    // for the summary without changing the candidate submitted for adoption.
    const sections = (card.content ?? '').split(/^#{1,6}[ \t]+/m).slice(1)
    const brief = { identity: props.t('v2.characterBrief.identity'), personality: props.t('v2.characterBrief.personality'), motivation: props.t('v2.characterBrief.motivation'), currentCondition: props.t('v2.characterBrief.currentCondition') }
    for (const key of characterFields) {
      if (key === 'name' || state[key]?.length || key === 'customFields') continue
      const section = sections.find(s => [props.t(`v2.characterField.${key}`), brief[key], key].includes(s.split(/\r?\n/, 1)[0].trim()))
      if (section?.includes('\n') && !characterArrays.includes(key) && key !== 'relationships') state[key] = section.slice(section.indexOf('\n') + 1).trim()
    }
    return state
  }
  function candidateValue(value, workspace, props) {
    if (typeof value === 'string') return value
    if (Array.isArray(value)) return value.map(v => typeof v === 'string' ? v : `${workspace.snapshot?.identities?.find(c => c.id === v.targetCharacterId)?.name ?? props.t('v2.unknown')} · ${v.description ?? ''}`).join('\n')
    return Object.entries(value ?? {}).map(([key, text]) => `${key}: ${text}`).join('\n')
  }
  function CharacterCandidateCard({ props, card, index, onOpen, saved = false }) {
    const state = candidateCharacterState(props, card)
    return h('article', { className: 'dsw-role-candidate-tile', 'data-adopted': !!card.adoptedId },
      button(h(React.Fragment, null,
        h('div', { className: 'dsw-role-candidate-top' }, h('span', { className: 'dsw-role-candidate-number', 'aria-hidden': true }, String(index + 1).padStart(2, '0')), h('span', { className: 'dsw-v2-tag' }, props.t(saved?`v2.cardStatus.${card.character?.status??'draft'}`:card.adoptedId ? 'v2.adopted' : `v2.origin.${card.origin ?? 'generated'}`))),
        h('h4', null, card.title),
        h('p', { className: 'dsw-role-candidate-identity' }, state.identity || props.t('v2.characterNoIntro')),
        h('dl', { className: 'dsw-role-candidate-highlights' }, h('div', null, h('dt', null, props.t('v2.characterBrief.personality')), h('dd', null, state.personality || props.t('v2.unknown'))), h('div', null, h('dt', null, props.t('v2.characterBrief.motivation')), h('dd', null, state.motivation || props.t('v2.unknown')))),
        h('span', { className: 'dsw-role-candidate-open' }, props.t(saved?'v2.characterDossier':'v2.viewCharacterCandidate'), h('span', { 'aria-hidden': true }, '↗'))), onOpen, false,
      { className: 'dsw-role-candidate-card', 'aria-label': `${props.t(saved?'v2.characterDossier':'v2.viewCharacterCandidate')} · ${card.title}`, 'aria-haspopup': 'dialog', ...(saved?{'data-saved-character':card.id}:{'data-candidate-index':index}) }))
  }
  function CharacterCandidateModal({ props, workspace, job, card, index, controls, disabled, onAdopt, onClose }) {
    const state = candidateCharacterState(props, card)
    const body = h('div', { className: 'dsw-role-candidate-detail' },
      h('header', { className: 'dsw-role-candidate-cover' }, h('span', { className: 'dsw-v3-eyebrow' }, props.t('v2.characterCandidate')), h('h2', null, card.title),
        h('div', { className: 'dsw-v2-tags' }, h('span', { className: 'dsw-v2-tag' }, workspace.snapshot?.volumes?.find(v => v.id === job.volume)?.title ?? job.volume), h('span', { className: 'dsw-v2-tag' }, props.t(card.adoptedId ? 'v2.adopted' : `v2.origin.${card.origin ?? 'generated'}`))),
        state.identity ? h('p', null, state.identity) : null),
      h('section', { className: 'dsw-role-candidate-reading' }, h('h3', null, props.t('v2.characterKeyInfo')),
        h('dl', { className: 'dsw-v3-facts' }, characterFields.filter(key => key !== 'name' && key !== 'identity' && (candidateValue(state[key], workspace, props) || ['personality', 'motivation'].includes(key))).map(key => h('div', { key }, h('dt', null, props.t(`v2.characterField.${key}`)), h('dd', null, candidateValue(state[key], workspace, props) || props.t('v2.unknown'))))),
        h('details', { className: 'dsw-role-candidate-original' }, h('summary', null, props.t('v2.characterCompleteCandidate')), h(Markdown,{className:'dsw-setting-reading',text:card.content??''})),
        card.evidence?.length ? h('details', { className: 'dsw-role-candidate-original' }, h('summary', null, props.t('v2.characterCandidateEvidence')), card.evidence.map((text, i) => h('p', { key: i }, text))) : null,
        card.unverifiedEvidence?.length ? h('details',{className:'dsw-role-candidate-original'},h('summary',null,`${props.t('v2.unverifiedEvidence')} · ${card.unverifiedEvidence.length}`),h('p',{className:'dsw-muted'},props.t('v2.unverifiedEvidenceHint')),card.unverifiedEvidence.map((item,i)=>h('p',{key:i},item.text))) : null),
      h('section', { className: 'dsw-role-candidate-review' }, h('h3', null, props.t('v2.characterCandidateReview')), h('p', { className: 'dsw-muted' }, props.t('v2.characterCandidateReviewHint')), controls, h(Status, { workspace })),
      h('footer', { className: 'dsw-role-candidate-footer' }, h('small', null, props.t(card.adoptedId ? 'v2.adopted' : 'v2.characterCandidateDraft')), h('div', { className: 'dsw-v2-actions' }, button(props.t('v2.close'), onClose), button(props.t('v2.adoptCard'), onAdopt, disabled, { className: 'dsw-button dsw-button-primary', 'data-adopt-candidate': index }))))
    return Dialog ? h(Dialog, { id: 'dsw-role-candidate-dialog', size: 'wide', title: props.t('v2.viewCharacterCandidate'), t: key => props.t(key === 'common.cancel' ? 'v2.close' : key), onClose }, body) : h('section', { id: 'dsw-role-candidate-dialog', role: 'dialog', 'aria-modal': true, 'aria-label': props.t('v2.viewCharacterCandidate') }, body)
  }
  function PlanCandidateCard({props,card,index,onOpen}) {
    const summary=Markdown.summary(card.unitSummary??card.content).slice(0,300)
    const headings=(card.content??'').split(/\r?\n/).filter(line=>/^##\s/.test(line)).slice(0,3).map(line=>line.replace(/^#+\s*/,''))
    return h('article',{className:'dsw-role-candidate-tile','data-adopted':!!card.adoptedId},button(h(React.Fragment,null,
      h('div',{className:'dsw-role-candidate-top'},h('span',{className:'dsw-role-candidate-number'},String(card.number??index+1).padStart(2,'0')),h('span',{className:'dsw-v2-tag'},props.t(`v2.type.${card.type}`))),
      h('h4',null,card.title),h('p',{className:'dsw-role-candidate-identity'},summary||props.t('v2.planNoContent')),
      h('div',{className:'dsw-plan-candidate-meta'},h('span',null,card.startChapter?`${card.startChapter}–${card.endChapter} · ${props.t('v2.chapters')}`:headings.join(' · ')||props.t('v2.global')),h('small',null,props.t(card.adoptedId?'v2.adopted':'v2.origin.generated'))),
      h('span',{className:'dsw-role-candidate-open'},props.t('v2.viewSettingCard'),h('span',{'aria-hidden':true},'↗'))),onOpen,false,{className:'dsw-role-candidate-card dsw-plan-candidate-card','aria-label':`${props.t('v2.viewSettingCard')} · ${card.title}`,'aria-haspopup':'dialog','data-candidate-index':index}))
  }
  function PlanCandidateModal({props,workspace,card,index,disabled,onAdopt,onClose}) {
    const body=h('div',{className:'dsw-role-candidate-detail'},
      h('header',{className:'dsw-role-candidate-cover'},h('span',{className:'dsw-v3-eyebrow'},props.t(`v2.type.${card.type}`)),h('h2',null,card.title),h('div',{className:'dsw-v2-tags'},h('span',{className:'dsw-v2-tag'},props.t(card.adoptedId?'v2.adopted':'v2.origin.generated')),card.startChapter?h('span',{className:'dsw-v2-tag'},`${card.startChapter}–${card.endChapter} · ${props.t('v2.chapters')}`):null)),
      h('section',{className:'dsw-role-candidate-reading dsw-setting-reading'},h(Markdown,{text:card.type==='chapter-collection'&&card.chapters?.length?card.unitSummary??card.content:card.content}),card.type==='chapter-collection'&&card.chapters?.length?h(EmbeddedChapters,{props,chapters:card.chapters??[]}):null),
      h(Status,{workspace}),h('footer',{className:'dsw-role-candidate-footer'},h('small',null,props.t(card.adoptedId?'v2.adopted':'v2.candidateWorkflow')),h('div',{className:'dsw-v2-actions'},button(props.t('v2.close'),onClose),button(props.t('v2.adoptCard'),onAdopt,disabled,{className:'dsw-button dsw-button-primary','data-adopt-candidate':index}))))
    return Dialog?h(Dialog,{id:'dsw-plan-candidate-dialog',size:'wide',title:props.t('v2.viewSettingCard'),t:key=>props.t(key==='common.cancel'?'v2.close':key),onClose},body):h('section',{id:'dsw-plan-candidate-dialog',role:'dialog','aria-modal':true,'aria-label':props.t('v2.viewSettingCard')},body)
  }
  function EmbeddedChapters({props,chapters}) {
    return h('section',{className:'dsw-embedded-chapter-list'},h('h4',null,`${props.t('v2.chapterCollectionContents')} · ${chapters.length} / 15`),
      chapters.map(chapter=>{
        const summary=Markdown.summary(chapter.content??'')
        return h('details',{key:chapter.number,className:'dsw-embedded-chapter'},h('summary',null,h('strong',null,`${props.t('v2.chapterPrefix')}${chapter.number} · ${chapter.title}`),h('span',{className:'dsw-muted'},summary.length>96?`${summary.slice(0,96)}…`:summary)),h(Markdown,{text:chapter.content||''}))
      }))
  }
  function JobContent({ props, workspace, prose, job }) {
    if(job.proseDeleted)workspace={...workspace,busy:true}
    const unsaved=job.chapters?.some(c=>{const buffer=props.screenState?.get(`v2:${props.root}:prose:${job.volume}:${c.number}`);return buffer?.jobId===job.id&&buffer.dirty})
    const [raw, setRaw] = useStored(props, `candidate:${job.id}`, null)
    const rawRef = React.useRef(raw); rawRef.current = raw
    const rawText = typeof raw === 'string' ? raw : raw?.text
    // A failed preparation can still contain a complete, reparsable raw
    // response (for example a provider-side validation error). Only label it
    // as a partial stream when the host recorded an explicit transport
    // interruption or an interrupted/paused job state; inferring partialness
    // from `failed + text` hides the raw-candidate recovery controls.
    const interruptedCandidate = !prose && (
      job.error?.code === 'STREAM_INTERRUPTED' ||
      job.error?.code === 'PI_AI_ERROR' ||
      ['paused', 'interrupted'].includes(job.state) && !!job.chapters[0]?.text
    )
    const rawVersion = typeof raw === 'object' && raw ? raw.version : undefined
    const dirtyCandidate = !prose && raw !== null
    const staleCandidate = dirtyCandidate && rawVersion !== job.chapters[0]?.version
    const [matches,setMatches]=useStored(props,`matches:${job.id}`,{})
    const [mergeFields,setMergeFields]=useStored(props,`mergeFields:${job.id}`,{})
    const [suggestionMatches,setSuggestionMatches]=useStored(props,`suggestionMatches:${job.id}`,{})
    const [plotStatuses,setPlotStatuses]=useStored(props,`plotStatuses:${job.id}`,{})
    const candidates = job.candidates?.cards ?? []
    const unverifiedEvidenceCount=candidates.reduce((count,card)=>count+(card.unverifiedEvidence?.length??0),0)
    const [selectedCharacter, setSelectedCharacter] = React.useState(null)
    const candidateScope = `${props.root}:${job.id}:${workspace.phase}:${workspace.volume}`
    const openedCharacter = selectedCharacter?.scope === candidateScope ? candidates[selectedCharacter.index] : null
    const blueprint=job.blueprintVersion===1?PREPARATION_BLUEPRINTS[job.phase]:null
    const compactCandidates=['P3','P4','P5','P6'].includes(job.phase)
    const adoptDisabled = card => workspace.busy || job.state === 'running' || !!job.castNeedsReview || dirtyCandidate || !!card.adoptedId || !!card.discarded
    function adoptCandidate(index) {
      if (!candidates[index] || adoptDisabled(candidates[index]) || rawRef.current !== null) return
      return workspace.write({ action: 'adopt-cards', jobId: job.id, indices: [index], matches, mergeFields, expectedVersions: Object.fromEntries((workspace.snapshot?.cards ?? []).map(p => [p.id, p.version])) })
    }
    function characterControls(card, index) {
      const matched = workspace.snapshot?.cards.find(p => p.id === matches[index])
      const existing = matched && workspace.snapshot?.cards.find(p => p.characterId === matched.characterId && p.volume === job.volume)
      const candidateState = card.characterState ?? emptyCharacter({ title: card.title, content: card.content })
      return h(React.Fragment, null,
        field(props.t, 'v2.linkCharacter', h('select', { value: matches[index] ?? '', disabled: adoptDisabled(card), onChange: e => setMatches({ ...matches, [index]: e.target.value }) }, h('option', { value: '' }, props.t('v2.createCharacter')), (workspace.snapshot?.cards ?? []).filter(p => p.type === 'character' && p.characterId).map(p => h('option', { key: p.id, value: p.id }, `${p.title} · ${workspace.snapshot?.volumes?.find(v => v.id === p.volume)?.title ?? p.volume}`)))),
        existing?.character ? h('details', { className: 'dsw-v3-comparison', open: true }, h('summary', null, props.t('v2.compareImportFields')), characterFields.map(key => h('article', { key },
          h('label', null, h('input', { type: 'checkbox', disabled: adoptDisabled(card), checked: (mergeFields[index] ?? []).includes(key), onChange: e => setMergeFields({ ...mergeFields, [index]: e.target.checked ? [...(mergeFields[index] ?? []), key] : (mergeFields[index] ?? []).filter(v => v !== key) }) }), props.t(`v2.characterField.${key}`)),
          h('div', { className: 'dsw-v3-compare-grid' }, h('pre', null, candidateValue(existing.character.state[key], workspace, props) || props.t('v2.unknown')), h('pre', null, candidateValue(candidateState[key], workspace, props) || props.t('v2.unknown')))))) : null)
    }
    function editCandidate(text) {
      const before = rawRef.current
      const next = text === job.chapters[0]?.text ? null : { text, version: before === null ? job.chapters[0]?.version : typeof before === 'object' ? before.version : undefined }
      rawRef.current = next; setRaw(next)
    }
    async function saveCandidate() {
      if (raw === null || staleCandidate || workspace.busy || job.state === 'running') return
      const submitted = rawRef.current
      const result = await workspace.write({ action: 'edit-draft', jobId: job.id, number: job.chapters[0].number, text: submitted.text, expectedVersion: submitted.version })
      const saved = result?.job?.chapters?.find(c => c.number === job.chapters[0].number)
      if (!saved) return
      const current = props.screenState ? props.screenState.get(`v2:${props.root}:candidate:${job.id}`) : rawRef.current
      if (current === submitted) { rawRef.current = null; setRaw(null) }
      else if (current && current.version === submitted.version) { const next = { ...current, version: saved.version }; rawRef.current = next; setRaw(next) }
    }
    async function finishDraft(chapter) {
      const key=`v2:${props.root}:prose:${job.volume}:${chapter.number}`, before=props.screenState?.get(key)
      if(before?.jobId===job.id&&before.dirty)return
      const result=await workspace.write({action:'edit-draft',jobId:job.id,number:chapter.number,text:chapter.text,expectedVersion:chapter.version,complete:true})
      const completed=result?.job?.chapters?.find(c=>c.number===chapter.number), buffer=props.screenState?.get(key)
      if(completed&&buffer?.jobId===job.id&&!buffer.dirty&&buffer.version===chapter.version&&buffer.text===chapter.text){
        props.screenState.set(key,{...buffer,text:completed.text,version:completed.version})
      }
    }
    return h('section', { className: 'dsw-v2-job', 'aria-label': props.t('v2.task') },
      h('header', { className: 'dsw-job-heading' }, h('div',{className:'dsw-job-title'},h('small',null,job.phase||props.t('v2.chapter')),h('strong', null, props.t('v2.task'))), h('span', { className:'dsw-job-state',role: 'status','data-state':job.state }, props.t(`v2.state.${job.state}`)),job.state==='running'?button(props.t('v2.cancelGeneration'),()=>workspace.write({action:'stop',jobId:job.id}),workspace.busy):null,
        !prose&&job.state==='failed'&&job.chapters[0]?.text?.trim()?button(props.t('v2.improveCandidates'),()=>workspace.write({action:'improve-candidates',jobId:job.id,expectedVersion:job.chapters[0].version}),workspace.busy||dirtyCandidate||!!job.castNeedsReview||candidates.some(c=>c.adoptedId)||!!job.candidates?.plots?.some(p=>p.adoptedId)):null,
        prose?h('small',{'aria-live':'polite'},`${job.chapters.filter(c=>c.state==='completed'||c.adopted).length} / ${job.chapters.length} · ${props.t('v2.chapter')}`):null,
        job.state !== 'running' && job.castNeedsReview?button(props.t('v2.resumeCurrentContext'),()=>workspace.write({action:'resume',jobId:job.id,refreshContext:true}),workspace.busy||dirtyCandidate):job.state !== 'running' && ['failed', 'paused', 'interrupted'].includes(job.state) ? [button(props.t(!prose?'v2.retryPreparation':'v2.resume'), () => workspace.write({ action: 'resume', jobId: job.id }), workspace.busy || dirtyCandidate),
            !job.validationPolicy?button(props.t('v2.resumeCurrentContext'), () => workspace.write({ action: 'resume', jobId: job.id, refreshContext: true }), workspace.busy || dirtyCandidate):null] : null),
      prose&&job.validationPolicy?h(ValidationProgress,{props,job}):null,
      h(ResultTaskSummary,{props,task:job}),h(ResultError,{props,job}),
      unverifiedEvidenceCount?h('aside',{className:'dsw-note dsw-note-warn',role:'status'},h('strong',null,`${props.t('v2.unverifiedEvidence')} · ${unverifiedEvidenceCount}`),h('p',null,props.t('v2.unverifiedEvidenceHint'))):null,
      job.castNeedsReview?h('p',{role:'status',className:'dsw-note dsw-note-warn'},props.t('v2.volumeCard.castChanged')):null,
      !prose&&PREPARATION_BLUEPRINTS[job.phase]&&!blueprint?h('p',{className:'dsw-note',role:'status'},props.t('v2.blueprintLegacy')):null,
      unsaved?h('p',{role:'status'},props.t('v2.unsaved')):null,
      dirtyCandidate ? h('p', { role: 'status' }, props.t('v2.unsaved')) : null,
      staleCandidate ? h('p', { role: 'alert', className: 'dsw-note dsw-note-danger' }, props.t('v2.staleCandidate')) : null,
      job.candidates?.discussion?h('details',{className:'dsw-job-discussion'},h('summary',null,props.t('v2.generationSummary')),h(Markdown,{text:job.candidates.discussion})):null,
      job.chapters[0]?.unitProgress?h('div',{className:'dsw-job-progress',role:'status'},h('span',null,`${props.t('v2.unitProgress')} · ${job.chapters[0].unitProgress.completed} / ${job.chapters[0].unitProgress.total}`),h('progress',{max:job.chapters[0].unitProgress.total,value:job.chapters[0].unitProgress.completed,'aria-label':props.t('v2.unitProgress')}),h('small',null,(job.chapters[0].unitProgress.active??[]).length?`${props.t('v2.generatingUnits')} ${(job.chapters[0].unitProgress.active??[]).join(' / ')}`:props.t('v2.unitProgressHint'))):null,
      job.candidates?.excludedCards?.length?h('aside',{className:'dsw-note dsw-note-warn',role:'status'},h('strong',null,props.t('v2.misplacedCandidates')),h('p',null,props.t('v2.misplacedCandidatesHint')),h('details',null,h('summary',null,`${job.candidates.excludedCards.length} · ${props.t('v2.retainedMaterials')}`),job.candidates.excludedCards.map((card,index)=>h('article',{key:index},h('h4',null,card.title),h('pre',{className:'dsw-v2-stream'},card.content))))):null,
      job.candidates?.duplicateCards?.length?h('aside',{className:'dsw-note',role:'status'},h('strong',null,props.t('v2.duplicatesSkipped')),h('p',null,`${job.candidates.duplicateCards.length} · ${job.candidates.duplicateCards.map(c=>c.title).join('、')}`),h('small',null,props.t('v2.incrementalHint'))):null,
      job.candidates?.missingCount ? h('p',{role:'status'},`${candidates.length} / ${job.candidateCount} · ${props.t('v2.insufficientRoles')}`,job.mode==='adapt'?button(props.t('v2.supplement'),()=>workspace.write({action:'supplement',jobId:job.id}),workspace.busy||job.state==='running'||dirtyCandidate):null) : null,
      prose && job.validationPolicy ? job.chapters.map(c=>h('details',{key:c.number,className:'dsw-validation-chapter',open:c.state==='chapter-text-unavailable'||c.state==='running'},
        h('summary',null,h('strong',null,`${props.t('v2.chapter')} ${c.number}`),h('span',null,props.t(c.state==='chapter-text-unavailable'?'v2.validationMissing':c.state==='completed'?'v2.validationFinished':'v2.validationGenerating')),c.length?h('small',null,`${c.length.actual} / ${c.length.target??'—'} · ${props.t('v2.visibleCharacters')}`):null),
        h('pre',{className:'dsw-v2-stream'},c.text),h(ValidationRecord,{props,chapter:c,job}),
        h('div',{className:'dsw-v2-actions'},
          c.state==='chapter-text-unavailable'&&c.text&&!c.responseRejected?button(props.t('v2.continueDraft'),()=>workspace.write({action:'resume',jobId:job.id,continueFragment:true}),workspace.busy||job.state==='running'):null,
          c.state==='completed'?button(props.t('v2.editDraft'),()=>{props.screenState?.set(`v2:${props.root}:chapter:${job.volume}`,c.number)},workspace.busy):null,
          c.state==='completed'?button(props.t('v2.recheck'),()=>workspace.write({action:'recheck',jobId:job.id,number:c.number}),workspace.busy||job.state==='running'):null,
          c.state==='completed'?button(props.t('v2.adoptThrough'),()=>workspace.write({action:'adopt',jobId:job.id,through:c.number,expectedVersions:Object.fromEntries((workspace.snapshot.prose??[]).filter(p=>p.volume===job.volume).map(p=>[p.number,p.version]))}),workspace.busy||unsaved||job.state==='running'||c.adopted):null))) : prose ? job.chapters.map(c => h('details', { key: c.number, open: c.state === 'running' || c.needsReview },
        h('summary', null, `${c.number} · ${props.t(`v2.state.${c.state}`)}${c.needsReview ? ` · ${props.t('v2.needsReview')}` : ''}`),
        h('pre', { className: 'dsw-v2-stream' }, c.text),
        c.review?.findings?.length ? h('div', null, c.review.findings.map((f,i) => h('article', { key:i }, h('p',null,f.message),
          f.sourced ? h('blockquote',null,`${f.previousChapterId}: ${f.previousQuote}\n${c.number}: ${f.currentQuote}`) : null))) : null,
        c.review?.status === 'needs-author' || c.needsReview ? h('div', {className:'dsw-v2-actions'},
          button(props.t('v2.intentional'),()=>workspace.write({action:'review-decision',jobId:job.id,number:c.number,decision:'intentional',expectedVersion:c.version}),workspace.busy),
          button(props.t('v2.falsePositive'),()=>workspace.write({action:'review-decision',jobId:job.id,number:c.number,decision:'false-positive',expectedVersion:c.version}),workspace.busy)) : null,
        c.provisionalFacts?.facts?.length ? h('details',null,h('summary',null,props.t('v2.extractedFacts')),h('pre',{className:'dsw-v2-stream'},JSON.stringify(c.provisionalFacts.facts,null,2))) : null,
        c.review?.suggestions?.length?h('details',null,h('summary',null,props.t('v2.settingSuggestions')),c.review.suggestions.map((s,i)=>h('article',{key:i},h('h4',null,s.title),h('p',null,s.content),h('blockquote',null,s.quote),
          field(props.t,'v2.linkSetting',h('select',{value:suggestionMatches[`${c.number}:${i}`]??'',onChange:e=>setSuggestionMatches({...suggestionMatches,[`${c.number}:${i}`]:e.target.value})},h('option',{value:''},props.t('v2.newCard')),(workspace.snapshot?.cards??[]).filter(p=>p.type===s.type).map(p=>h('option',{key:p.id,value:p.id},p.title)))),
          button(props.t('v2.adoptCard'),()=>{const existingId=suggestionMatches[`${c.number}:${i}`];return workspace.write({action:'adopt-suggestion',jobId:job.id,number:c.number,index:i,existingId,expectedVersion:workspace.snapshot?.cards.find(p=>p.id===existingId)?.version})},workspace.busy||!!s.adoptedId)))):null,
        c.text && c.state !== 'running' ? h('div', { className: 'dsw-v2-actions' },
          button(props.t('v2.editDraft'), () => { const key=`v2:${props.root}:prose:${job.volume}:${c.number}`;if(props.screenState?.get(key)?.dirty)return;props.screenState?.set(key, { text: c.text, version: c.version, jobId: job.id, adopted: c.adopted }); props.screenState?.set(`v2:${props.root}:chapter:${job.volume}`, c.number) },!!props.screenState?.get(`v2:${props.root}:prose:${job.volume}:${c.number}`)?.dirty),
          c.generated ? button(props.t('v2.recheck'),()=>workspace.write({action:'recheck',jobId:job.id,number:c.number}),workspace.busy||job.state==='running') : button(props.t('v2.finishDraft'),()=>finishDraft(c),workspace.busy||unsaved),
          !c.generated?button(props.t('v2.continueDraft'),()=>workspace.write({action:'continue-draft',jobId:job.id,number:c.number,expectedVersion:c.version}),workspace.busy||job.state==='running'||unsaved):null,
          button(props.t('v2.adoptThrough'), () => workspace.write({ action: 'adopt', jobId: job.id, through: c.number,
            expectedVersions: Object.fromEntries((workspace.snapshot.prose ?? []).filter(p => p.volume === job.volume).map(p => [p.number, p.version])) }), workspace.busy || unsaved || job.state === 'running' || c.adopted || c.state !== 'completed' || c.review?.status === 'needs-author')) : null,
        h('small', null, props.t('v2.provisional')))) : h(React.Fragment, null,
        candidates.length ? h('div', { className: blueprint?'dsw-v2-candidate-grid dsw-blueprint-candidates':compactCandidates||candidates.some(c=>c.type==='character')?'dsw-v2-candidate-grid dsw-role-candidate-grid':'dsw-v2-candidate-grid' }, candidates.map((c, i) => c.type === 'character' ? h(CharacterCandidateCard, { key: i, props, card: c, index: i, onOpen: () => setSelectedCharacter({ scope: candidateScope, index: i }) }) : compactCandidates?h(PlanCandidateCard,{key:i,props,card:c,index:i,onOpen:()=>setSelectedCharacter({scope:candidateScope,index:i})}):h('article', { key: i },
          blueprint?h('div',{className:'dsw-blueprint-candidate-head'},h('span',{className:'dsw-blueprint-number'},String(i+1).padStart(2,'0')),h('span',{className:'dsw-v2-tag'},props.t(`v2.blueprintTitle.${c.blueprintSlot}`))):null,
          h('h4', null, c.title), h('small', null, `${props.t(`v2.origin.${c.origin??'generated'}`)}${c.adoptedId ? ` · ${props.t('v2.adopted')}` : ''}`),
          h(Markdown, { className:'dsw-candidate-markdown', text:c.content }),
          c.evidence?.length ? h('small', null, c.evidence.join('\n')) : null,
          blueprint?field(props.t,'v2.blueprintTarget',h('select',{value:matches[i]??'',disabled:workspace.busy||!!c.adoptedId,onChange:e=>setMatches({...matches,[i]:e.target.value})},h('option',{value:''},props.t('v2.blueprintAutoTarget')),(workspace.snapshot?.cards??[]).filter(p=>p.type===c.type&&p.scope==='global'&&(!p.blueprintSlot||p.blueprintSlot===c.blueprintSlot)).map(p=>h('option',{key:p.id,value:p.id},p.title)))):null,
          blueprint?(()=>{const old=(workspace.snapshot?.cards??[]).find(p=>p.id===(matches[i]||c.adoptedId)||!matches[i]&&p.type===c.type&&p.scope==='global'&&p.blueprintSlot===c.blueprintSlot);return old?h('details',null,h('summary',null,props.t('v2.blueprintCompare')),h('strong',null,old.title),h(Markdown,{text:old.content})):null})():null,
          button(props.t('v2.adoptCard'), () => adoptCandidate(i), adoptDisabled(c))))) : null,
        openedCharacter?.type === 'character' ? h(CharacterCandidateModal, { key: `${candidateScope}:${selectedCharacter.index}`, props, workspace, job, card: openedCharacter, index: selectedCharacter.index, controls: characterControls(openedCharacter, selectedCharacter.index), disabled: adoptDisabled(openedCharacter), onAdopt: () => adoptCandidate(selectedCharacter.index), onClose: () => setSelectedCharacter(null) }) : null,
        openedCharacter&&openedCharacter.type!=='character'&&compactCandidates?h(PlanCandidateModal,{key:`${candidateScope}:${selectedCharacter.index}`,props,workspace,card:openedCharacter,index:selectedCharacter.index,disabled:adoptDisabled(openedCharacter),onAdopt:()=>adoptCandidate(selectedCharacter.index),onClose:()=>setSelectedCharacter(null)}):null,
        job.candidates?.plots?.length?h('details',null,h('summary',null,props.t('v2.plotCandidates')),job.candidates.plots.map((p,i)=>h('article',{key:p.id},h('h4',null,p.title),h('p',null,p.content),
          field(props.t,'v2.plotStatus',h('select',{value:plotStatuses[i]??p.status,onChange:e=>setPlotStatuses({...plotStatuses,[i]:e.target.value})},['background','material','planned'].map(s=>h('option',{key:s,value:s},props.t(`v2.plotStatus.${s}`))))),
          button(props.t('v2.adoptPlot'),()=>workspace.write({action:'adopt-plot',jobId:job.id,index:i,status:plotStatuses[i]??p.status,expectedVersion:workspace.snapshot?.cards.find(c=>c.id===p.adoptedId)?.version}),workspace.busy||job.state==='running'||!!job.castNeedsReview||dirtyCandidate)))):null,
        job.chapters[0]?.responseRejected ? h('details', {className:'dsw-v2-raw-candidate',open:true},h('summary',null,props.t('v2.providerRejection')),
          h('p',{className:'dsw-muted'},props.t('v2.providerRejectionHint')),
          h('pre',{className:'dsw-v2-stream',tabIndex:0},job.chapters[0].text)) : h('details', { className: 'dsw-v2-raw-candidate', open: job.state === 'failed' && !!job.chapters[0]?.text }, h('summary', null, props.t(interruptedCandidate?'v2.partialCandidate':'v2.rawCandidate')),
          interruptedCandidate?h('p',{className:'dsw-muted'},props.t('v2.partialCandidateHint')):null,
          h('textarea', { className: 'dsw-v2-card-text', 'aria-label': props.t(interruptedCandidate?'v2.partialCandidate':'v2.rawCandidate'), value: rawText ?? job.chapters[0]?.text ?? '', disabled: workspace.busy || job.state === 'running', onChange: e => editCandidate(e.target.value) }),
          h('div', { className: 'dsw-v2-actions' },
            job.state === 'failed' && job.chapters[0]?.finishReason === 'stop' && (!job.candidates || job.supplementBase) ? button(props.t('v2.reparseCandidate'), () => workspace.write({ action: 'reparse-candidates', jobId: job.id, expectedVersion: job.chapters[0].version }), workspace.busy || dirtyCandidate) : null,
            button(props.t('v2.saveCandidate'), saveCandidate, workspace.busy || raw === null || staleCandidate || job.state === 'running'),
            dirtyCandidate ? button(props.t('v2.reloadCandidate'), () => { rawRef.current = null; setRaw(null) }, workspace.busy || job.state === 'running') : null)),
        candidates.some(c => !c.adoptedId&&!c.discarded) ? button(props.t('v2.adoptAllCards'), () => workspace.write({ action: 'adopt-cards', jobId: job.id, indices: candidates.flatMap((c, i) => c.adoptedId||c.discarded ? [] : [i]),matches,mergeFields,expectedVersions:Object.fromEntries((workspace.snapshot?.cards??[]).map(p=>[p.id,p.version])) }), workspace.busy || job.state === 'running' || dirtyCandidate) : null),
      h(ResultAudit,{props,diagnostics:job.chapters[0]?.diagnostics,usage:job.usageNormalized??job.chapters[0]?.usageNormalized,state:job.state}),h('details', null, h('summary', null, props.t('v2.contextReview')), h('pre', { className: 'dsw-v2-stream' }, JSON.stringify(job.chapters[0]?.diagnostics ?? {}, null, 2))))
  }
  function PlanLibrary({ props, cards, selected, onSelect, wholeCard = false }) {
    if(wholeCard&&cards.length)return h('div',{className:'dsw-v4-plan-grid'},cards.map(card=>h('article',{key:card.id,className:'dsw-v4-plan-card dsw-setting-tile','data-selected':selected===card.id},
      button(h(React.Fragment,null,h('div',{className:'dsw-v2-tags'},h('span',{className:'dsw-v2-tag'},props.t(`v2.type.${card.type}`)),card.number?h('span',{className:'dsw-v2-tag'},String(card.number).padStart(2,'0')):null),h('strong',null,card.title),h('p',null,Markdown.summary(card.content).slice(0,130)||props.t('v2.planNoContent')),card.type==='chapter-collection'?h('small',null,`${card.chapters?.length||card.chapterIds?.length||0}/15 ${props.t('v2.chapters')}`):null,h('small',null,props.t('v2.viewSettingCard'))),()=>onSelect(card.id),false,{className:'dsw-setting-card','aria-label':card.title,'aria-haspopup':'dialog'}))))
    return cards.length ? h('div', { className: 'dsw-v4-plan-grid' }, cards.map(card => h('article', { key: card.id, className: 'dsw-v4-plan-card', 'data-selected': selected === card.id },
      h('div', { className: 'dsw-v2-tags' }, h('span', { className: 'dsw-v2-tag' }, props.t(`v2.type.${card.type}`)), card.number ? h('span', { className: 'dsw-v2-tag' }, String(card.number).padStart(2, '0')) : null),
      button(card.title, () => onSelect(card.id), false, { 'aria-pressed': selected === card.id }),
      h('p', null, Markdown.summary(card.content).slice(0, 130) || props.t('v2.planNoContent'))))) :
      h('div', { className: 'dsw-v2-empty' }, h('span', { className: 'dsw-v3-empty-mark', 'aria-hidden': true }, '✦'), h('h3', null, props.t('v2.planEmpty')), h('p', null, props.t('v2.planEmptyHint')))
  }
  function Preparation(props) {
    const resultsRef=React.useRef(null)
    const [phase, setPhase] = useStored(props, 'phase', 'P0'), [instructions, setInstructions] = useStored(props, `instructions:${phase}`, phase === 'P0' ? props.creationSeed?.initialMessage ?? '' : '')
    const [model, setModel] = React.useState({})
    const blueprint=PREPARATION_BLUEPRINTS[phase]
    const independent=['P0','P1','P4','P5','P6'].includes(phase)
    const workspace = useWorkspace(props, { kind: 'preparation', phase, global:!!blueprint })
    const gate=workspace.snapshot?.workflowGate,phaseState=gate?.phases?.[phase],phaseAllowed=(phaseState?.navigationAllowed??phaseState?.allowed)===true,phaseCompletionAllowed=phaseState?.completionAllowed??phaseAllowed
    const visiblePhases=workspace.volume==='volume-01'?phases:phases.slice(2)
    React.useEffect(()=>{if(workspace.volume!=='volume-01'&&['P0','P1'].includes(phase))setPhase('P2')},[workspace.volume,phase])
    React.useEffect(()=>{
      if(!gate||phaseAllowed)return
      const first=visiblePhases.find(p=>{
        const state=gate.phases?.[p]
        return (state?.navigationAllowed??state?.allowed)===true
      })
      if(first&&first!==phase)setPhase(first)
    },[gate,phaseAllowed,phase,workspace.volume])
    const previewSignature=JSON.stringify([phase,instructions,...previewModel(props,model)])
    usePreviewValidity(workspace,previewSignature)
    const generationLock=React.useRef(false)
    async function generatePreparation(mode='generate'){
      if(generationLock.current)return
      generationLock.current=true
      try {
        if(!phaseAllowed)return
        const result=await workspace.prepare({action:'start',kind:'preparation',phase,instructions,...(blueprint?{blueprintSchemaVersion:2}:{}),...(blueprint&&mode==='generate'?{candidateCount:blueprint.slots.length}:{}),...(independent?{blueprintMode:mode}:{}),...model},previewSignature)
        if(result?.preview){resultsRef.current?.scrollIntoView?.({behavior:'smooth',block:'start'});resultsRef.current?.focus?.({preventScroll:true})}
        return result
      } finally {generationLock.current=false}
    }
    React.useEffect(() => {
      const seed = workspace.snapshot?.creationSeed ?? props.creationSeed
      if (phase === 'P0' && seed?.initialMessage && props.screenState?.get(`v2:${props.root}:instructions:P0`) === undefined && !(workspace.snapshot?.jobs ?? []).some(j => j.kind === 'preparation' && j.phase === 'P0')) setInstructions(seed.initialMessage)
    }, [props.root, phase, workspace.snapshot?.creationSeed?.initialMessage, props.creationSeed?.initialMessage])
    const labels = [props.t('v2.P0'), props.t('v2.P1'), props.t('v2.P2'), props.t('v2.P3'), props.t('v2.P4'), props.t('v2.P5'), props.t('v2.P6')]
    const type = types[phases.indexOf(phase)], cards = (workspace.snapshot?.cards ?? []).filter(c => c.type === type &&
      (blueprint?c.scope==='global'&&!c.volume:phase==='P3'?(!c.availableFrom||Number(c.availableFrom.volume.split('-')[1])<=Number(workspace.volume.split('-')[1])):c.volume === workspace.volume || c.type!=='character'&&c.volumes?.includes(workspace.volume)))
    const [selected, setSelected] = useStored(props, `phaseCard:${phase}`, '')
    const [modal,setModal]=React.useState(null)
    const modalScope=`${props.root}:${blueprint?'global':workspace.volume}:${phase}`
    const scopeRef=React.useRef(modalScope);scopeRef.current=modalScope
    const opened=modal?.scope===modalScope?modal:null
    const selectedCard=cards.find(c=>c.id===selected)
    const selectCard = (id,edit=false) => {if(workspace.busy)return;setSelected(id);setModal({scope:modalScope,mode:!id||edit?'edit':'view'})}
    const closeModal=()=>{if(!workspace.busy)setModal(null)}
    const changeMode=mode=>setModal({...opened,mode,...(mode==='delete'?{expectedVersion:selectedCard?.version}:{})})
    const selectLinked=id=>{const linked=workspace.snapshot?.cards.find(c=>c.id===id);if(linked?.type===type)return selectCard(id);props.screenState?.set(`v2:${props.root}:settingScope`,workspace.volume);props.screenState?.set(`v2:${props.root}:settingCard`,id);props.screenState?.set(`v2:${props.root}:openSettingCard`,{id,scope:workspace.volume});props.setScreen?.('settings')}
    async function deleteSelected(){const ticket=modalScope,result=await workspace.write({action:'delete-card',cardId:selectedCard.id,expectedVersion:opened.expectedVersion});if(result&&scopeRef.current===ticket){setSelected('');setModal(null)}}
    const savedCards=cards.filter(c=>!c.missing)
    const phaseNeedsReview=!!gate?.phases?.[phase]?.staleCardIds?.length
    const characterCoverage=phase==='P2'?gate?.phases?.P2?.characterCoverage:null
    const characterCoverageBlocked=characterCoverage?.complete===false
    const completedSlots=blueprint?(gate?.phases?.[phase]?.savedCount??blueprint.slots.filter(s=>cards.some(c=>c.blueprintSlot===s.id&&!c.missing&&!c.needsReview&&c.content?.trim()&&c.status!=='draft')).length):0
    const pendingCandidates=workspace.snapshot?.jobs?.filter(j=>j.kind==='preparation'&&j.volume===workspace.volume&&j.phase===phase).reduce((count,j)=>count+(j.pendingCandidateCount??0),0)??0
    const reviewCandidates=()=>{resultsRef.current?.scrollIntoView?.({behavior:'smooth',block:'start'});resultsRef.current?.focus?.({preventScroll:true})}
    const upstreamPhase=phase==='P5'?'P4':phase==='P6'?'P5':null
    const upstream=(workspace.snapshot?.cards??[]).filter(c=>c.type===(phase==='P5'?'volume-outline':'unit')&&c.volume===workspace.volume&&!c.missing&&c.content.trim())
    const outlineReady=(workspace.snapshot?.cards??[]).filter(c=>c.type==='volume-outline'&&c.volume===workspace.volume&&!c.missing&&c.content?.trim()).length===1
    const upstreamCount=phase==='P5'?1:Math.ceil((workspace.snapshot?.volumes?.find(v=>v.id===workspace.volume)?.chapterCount??120)/15)
    const upstreamReady=phase==='P5'?upstream.length===1:Array.from({length:upstreamCount},(_,i)=>upstream.filter(c=>c.number===i+1).length===1).every(Boolean)
    return h('div', { className: 'dsw-v2-preparation dsw-v4-studio' },
      h('header', { className: 'dsw-v3-hero' }, h('div', null, h('span', { className: 'dsw-v3-eyebrow' }, props.t('v2.preparationStudio')), h('h2', null, props.t('v2.preparationTitle')), h('p', null, props.t('v2.preparationHint'))), h('div', { className: 'dsw-v3-hero-count' }, h('strong', null, `${visiblePhases.filter(p=>gate?.phases?.[p]?.complete).length} / ${visiblePhases.length}`), h('span', null, props.t('v2.studioCompleted')))),
      h(Status, { workspace }),
      h(WorkflowGate,{props,workspace}),
      h('div', { className: 'dsw-v3-toolbar' }, h(Volume, { props, workspace }), button(props.t('v2.openSettings'), () => props.setScreen?.('settings')),
        button(props.t(gate?.preparationComplete?'v2.openProse':'v2.viewProse'), () => { props.screenState?.set(`v2:${props.root}:volume:prose`,workspace.volume); props.setScreen?.('prose') }),h(ScaleConfirmation,{props,workspace})),
      h('div', { className: 'dsw-v3-library' },
        h('nav', { className: 'dsw-v3-volumes dsw-v4-steps', 'aria-label': props.t('v2.phases') }, h('h3', null, props.t('v2.phases')), visiblePhases.map(p => { const state=gate?.phases?.[p],navigationAllowed=state?.navigationAllowed??state?.allowed; return button(h(React.Fragment,null,h('span',{className:'dsw-studio-step-number','aria-hidden':true},state?.complete?'✓':String(phases.indexOf(p)+1).padStart(2,'0')),h('span',{className:'dsw-studio-step-label'},h('strong',null,labels[phases.indexOf(p)]),h('small',null,`${p} · ${props.t(state?.complete?'v2.saved':!navigationAllowed?'v2.studioLocked':'v2.pending')}`))), () => setPhase(p), !navigationAllowed, { key: p, 'data-phase': p, 'aria-label':`${p} ${labels[phases.indexOf(p)]}`, 'aria-current': phase === p ? 'step' : undefined })})),
        h('main', { className: 'dsw-v3-volume-content' },
          !blueprint?h(VolumeContext,{props,workspace,onSelectPhase:setPhase}):null,
          h('section', { className: 'dsw-v4-panel dsw-studio-composer' }, h('div', { className: 'dsw-v2-section-head' }, h('div', null, h('span', { className: 'dsw-v3-eyebrow' }, `${phase} · ${props.t('v2.studioCurrent')}`), h('h3', null, labels[phases.indexOf(phase)])), h('span', { className: 'dsw-v2-tag' }, props.t(['P0','P1','P3'].includes(phase) ? 'v2.global' : 'v2.volume'))),
            blueprint?h('details',{className:'dsw-blueprint',open:true, 'aria-label':props.t('v2.blueprintPlan')},h('summary',{className:'dsw-blueprint-progress'},h('strong',null,props.t('v2.blueprintPlan')),h('span',null,`${completedSlots} / ${blueprint.slots.length} · ${props.t('v2.blueprintSaved')}`)),h('p',{className:'dsw-muted'},props.t('v2.blueprintHint')),h('div',{className:'dsw-blueprint-slots',tabIndex:0},blueprint.slots.map((slot,i)=>{const card=cards.find(c=>c.blueprintSlot===slot.id&&!c.missing);return h('article',{key:slot.id,'data-blueprint-slot':slot.id,'data-complete':!!card},h('span',{className:'dsw-blueprint-number'},String(i+1).padStart(2,'0')),h('div',null,h('h4',null,props.t(`v2.blueprintTitle.${slot.id}`)),h('small',null,props.t(card?'v2.blueprintReady':'v2.blueprintPending'))),card?button(props.t('v2.editCard'),()=>selectCard(card.id,true),workspace.busy):null)}))):null,
            ['P4','P5','P6'].includes(phase)?h('p',{className:'dsw-v2-tag'},`${props.t('v2.fixedCardCount')} · ${phase==='P4'?1:Math.ceil((workspace.snapshot?.volumes?.find(v=>v.id===workspace.volume)?.chapterCount??120)/15)} ${props.t('v2.cards')}${phase==='P4'?'':` · ${props.t('v2.unitsOf15')}`}`):null,
            h('p', { className: 'dsw-muted' }, props.t(`v2.phaseHint.${phase}`)),
            ['P2','P3'].includes(phase)?h('p',{className:'dsw-note'},props.t('v2.incrementalHint')):null,
            upstreamPhase?h('aside',{className:'dsw-note dsw-preparation-upstream','data-upstream':upstreamPhase},h('strong',null,`${props.t('v2.planningSource')} · ${upstreamPhase}`),h('p',null,upstreamReady?`${props.t('v2.planningSourceReady')} · ${upstream.map(c=>c.title).join('、')}`:props.t(phase==='P5'?'v2.outlineRequired':'v2.unitsRequired')),h('dl',{className:'dsw-upstream-status'},phase==='P6'?h('div',null,h('dt',null,props.t('v2.upstreamOutlineStatus')),h('dd',null,props.t(outlineReady?'v2.upstreamLoaded':'v2.upstreamMissing'))):null,h('div',null,h('dt',null,props.t(phase==='P5'?'v2.upstreamOutlineStatus':'v2.upstreamUnitsStatus')),h('dd',null,upstreamReady?`${props.t('v2.upstreamLoaded')} · ${phase==='P5'?1:upstreamCount}`:props.t('v2.upstreamMissing')))),button(`${props.t('v2.openPlanningSource')} ${upstreamPhase}`,()=>setPhase(upstreamPhase),workspace.busy)):null,
            field(props.t, 'v2.instructions', h('textarea', { className: 'dsw-v4-instructions', rows: 6, value: instructions, placeholder: props.t(`v2.phaseHint.${phase}`), onChange: e => setInstructions(e.target.value) })),
            h('div', { className: 'dsw-v4-generate-footer' }, h('small', { className: 'dsw-muted' }, props.t('v2.candidateWorkflow')), h('div', { className: 'dsw-v2-actions' }, independent?button(props.t('v2.blueprintPolish'),()=>generatePreparation('polish'),workspace.busy||workspace.snapshot?.job?.state==='running'||!workspace.snapshot||!savedCards.length||!phaseAllowed):null, button(props.t(independent?'v2.generateAlternative':'v2.generatePreparation'),()=>generatePreparation('generate'),workspace.busy||workspace.snapshot?.job?.state==='running'||!workspace.snapshot||!phaseAllowed,{className:'dsw-button dsw-button-primary'}))),
            h('details', { className: 'dsw-studio-models' }, h('summary', null, props.t('v2.generationModel'),h('span',null,props.t(model.connectionId||model.presetId?'v2.studioModelCustom':'v2.studioModelHint'))), h(Models, { props, onChange: setModel }),independent?h('p',{className:'dsw-studio-regeneration-hint'},props.t('v2.p0RegenerationHint')):null)),
          characterCoverageBlocked?h('aside',{className:'dsw-note dsw-note-warn','data-character-coverage':workspace.volume,role:'status'},h('strong',null,props.t('v2.characterCoverageTitle')),h('p',null,props.t('v2.characterCoverageHint')),h('ul',null,characterCoverage.issues.map((item,index)=>h('li',{key:`${item.characterId}:${index}`},h('strong',null,item.title||item.characterId),` · ${props.t(`v2.characterCoverage.${item.code}`)}`)))):null,
          ['P2','P3'].includes(phase)?h(React.Fragment,null,pendingCandidates?h('p',{className:'dsw-note dsw-note-warn','data-phase-pending-candidates':phase,role:'status'},props.t('v2.candidatesNotSaved')):null,h('div',{className:'dsw-v2-actions'},button(props.t('v2.completePhase'),()=>workspace.write({action:'complete-phase',phase}),workspace.busy||!phaseCompletionAllowed||!savedCards.length||characterCoverageBlocked||phaseNeedsReview||!!pendingCandidates),button(props.t('v2.discardCandidates'),()=>workspace.write({action:'discard-candidates',phase}),workspace.busy||!pendingCandidates),!savedCards.length?button(props.t('v2.skipPhase'),()=>workspace.write({action:'complete-phase',phase,skip:true}),workspace.busy||!phaseCompletionAllowed||characterCoverageBlocked||phaseNeedsReview||!!pendingCandidates):null)):null,
          phase==='P2'?h('details', {open:workspace.volume!=='volume-01'}, h('summary', null, props.t('v2.volumeCharacters')), h(CharacterPreparation,{props,workspace,instructions})):null,
           h('section', { ref:resultsRef,tabIndex:-1,className: 'dsw-v4-panel dsw-results-panel', 'aria-label': props.t('v2.generationResults') }, h('div',{className:'dsw-v2-section-head'},h('h3', null, props.t('v2.generationResults')),h('span',{className:'dsw-v2-tag'},String(pendingCandidates))),pendingCandidates>0?h('aside',{className:'dsw-note','data-pending-adoption':phase},h('strong',null,`${props.t('v2.pendingAdoption')} · ${pendingCandidates}`),h('p',null,props.t('v2.candidatesNotSaved'))):null, h(PreparedPreview,{props,workspace}),h(Job, { props, workspace }), !workspace.snapshot?.job ? h('div', { className: 'dsw-studio-results-empty' },h('span',{'aria-hidden':true},'✧'),h('strong',null,props.t('v2.studioReady')),h('p',null,props.t('v2.resultsEmpty'))) : null),
          h('section', { className: 'dsw-v4-panel', 'data-saved-library':phase }, h('div', { className: 'dsw-v2-section-head' }, h('h3', null, `${props.t(phase==='P2'?'v2.savedCharacterCards':'v2.savedCards')} · ${cards.length}`), button(props.t('v2.newCard'), () => selectCard(''),workspace.busy||!phaseAllowed,{'aria-haspopup':'dialog',className:'dsw-button dsw-button-primary'})),
            h(WorkflowConflicts,{props,conflicts:gate?.phases?.[phase]?.conflicts,cards}),
            gate?.phases?.[phase]?.staleCardIds?.length?h('aside',{className:'dsw-note dsw-note-warn','data-review-phase':phase},h('strong',null,props.t('v2.phaseReviewTitle')),h('p',null,props.t('v2.phaseReviewHint')),h('p',null,cards.filter(c=>gate.phases[phase].staleCardIds.includes(c.id)).map(c=>c.title).join('、')),
              button(props.t('v2.phaseReviewConfirm'),()=>workspace.write({action:'review-phase',phase,expectedInputHash:gate.phases[phase].inputHash,expectedVersions:Object.fromEntries(savedCards.filter(c=>!c.virtual&&c.version&&c.content?.trim()&&c.status!=='draft').map(c=>[c.id,c.version]))}),workspace.busy||!phaseAllowed)):null,
             h('p',{className:'dsw-muted'},props.t('v2.savedFormalHint')),pendingCandidates>0?h('aside',{className:'dsw-note','data-saved-awaiting-adoption':phase},h('strong',null,props.t('v2.pendingAdoption')),h('p',null,props.t('v2.candidatesNotSaved')),button(props.t('v2.reviewCandidates'),reviewCandidates,false,{className:'dsw-button dsw-button-primary'})):null,
            phase==='P2'&&cards.length?h('div',{className:'dsw-v2-candidate-grid dsw-role-candidate-grid dsw-saved-role-grid'},cards.map((card,index)=>h(CharacterCandidateCard,{key:card.id,props,card,index,saved:true,onOpen:()=>selectCard(card.id)}))):h(PlanLibrary, { props, cards, selected, onSelect: selectCard,wholeCard:true })),
          opened&&(opened.mode==='edit'||selectedCard)?phase==='P2'?h(CharacterModal,{key:`${modalScope}:${selected}:${opened.mode}`,props,workspace,card:selectedCard,mode:opened.mode==='view'?'detail':'edit',onClose:closeModal,onEdit:()=>changeMode('edit'),onSaved:c=>{if(scopeRef.current===modalScope)setSelected(c.id)}}):h(SettingModal,{key:`${modalScope}:${selected}`,props,workspace,card:selectedCard,missing:selectedCard?.missing,type,scope:['P0','P1','P3'].includes(phase)?'global':workspace.volume,settingTypes:[type],setType:()=>{},mode:opened.mode,onClose:closeModal,onEdit:()=>changeMode('edit'),onDelete:()=>changeMode('delete'),onCancelDelete:()=>changeMode('view'),onConfirmDelete:deleteSelected,onSaved:c=>{if(scopeRef.current===modalScope)setSelected(c.id)},onSelect:selectLinked}):null,
          h('details', { className: 'dsw-v4-panel' }, h('summary', null, props.t('v2.discussionHistory')), (workspace.snapshot?.conversation??[]).map((m,i)=>h('p',{key:i},`${props.t(m.role==='user'?'v2.authorMessage':'v2.assistantMessage')}：${m.text}`))))
      ))
  }
  function SettingModal({props,workspace,card,missing,type,scope,settingTypes,mode,setType,onClose,onEdit,onDelete,onCancelDelete,onConfirmDelete,onSaved,onSelect,note}) {
    const contentRef=React.useRef(null)
    React.useEffect(()=>{if(mode==='edit')contentRef.current?.querySelector?.('input, select, textarea')?.focus?.()},[mode,card?.id,type])
    const scopeTitle=scope==='global'?props.t('v2.global'):workspace.snapshot?.volumes?.find(v=>v.id===scope)?.title??scope
    const body=h('div',{className:'dsw-setting-dialog-content',ref:contentRef},
      h('header',{className:'dsw-setting-cover'},h('span',{className:'dsw-v3-eyebrow'},props.t(type==='world'?'v2.worldCatalog':'v2.settingLibrary')),h('h2',null,card?.title||props.t('v2.newCard')),h('div',{className:'dsw-v2-tags'},h('span',{className:'dsw-v2-tag'},scopeTitle),h('span',{className:'dsw-v2-tag'},props.t(`v2.type.${card?.type??type}`)),card?.number?h('span',{className:'dsw-v2-tag'},`${props.t('v2.cardNumber')} ${card.number}`):null)),
      h(Status,{workspace}),note?h('p',{role:'status',className:'dsw-note'},note):null,
      missing?h('p',{role:'alert',className:'dsw-note'},props.t('v2.settingMissing')):mode==='delete'?h('section',{className:'dsw-setting-delete'},h('h3',null,props.t('v2.deleteSettingAsk')),h('p',null,props.t('v2.deleteSettingHint')),h('strong',null,card?.title)):
        mode==='edit'?h('section',{className:'dsw-setting-form'},!card&&settingTypes.length>1?field(props.t,'v2.cardType',h('select',{value:type,onChange:e=>setType(e.target.value),disabled:workspace.busy},settingTypes.map(value=>h('option',{key:value,value},props.t(`v2.type.${value}`))))):null,
          h(CardEditor,{key:card?.id??`${scope}:${type}`,props,workspace,card,type:card?.type??type,scope,onSaved,onSelect}),h('small',{className:'dsw-muted'},props.t('v2.settingDraftHint'))):
        h('section',{className:'dsw-setting-reading'},card?h(React.Fragment,null,(card.type==='chapter-collection'?card.unitSummary??card.content:card.content).trim()?h(Markdown,{text:card.type==='chapter-collection'?card.unitSummary??card.content:card.content}):h('p',{className:'dsw-muted'},props.t('v2.planNoContent')),
          card.type==='chapter-collection'?h(EmbeddedChapters,{props,chapters:card.chapters?.length?card.chapters:(card.chapterIds??[]).map(id=>workspace.snapshot?.cards.find(c=>c.id===id)).filter(Boolean)}):null,
          h('details',{className:'dsw-setting-source'},h('summary',null,props.t('v2.cardSource')),h('small',null,card.sourcePath))):h('p',{role:'alert'},props.t('v2.settingMissing'))),
      h('footer',{className:'dsw-setting-footer'},mode==='delete'?h(React.Fragment,null,button(props.t('v2.cancelDeleteSetting'),onCancelDelete,workspace.busy),button(props.t('v2.confirmDeleteSetting'),onConfirmDelete,workspace.busy||!card,{className:'dsw-button dsw-setting-danger'})):
        h(React.Fragment,null,card&&['direction','story','setting','plot-material','volume-outline','unit','chapter-collection'].includes(card.type)?button(props.t('v2.deleteSettingCard'),onDelete,workspace.busy||card.missing,{className:'dsw-button dsw-setting-danger'}):null,h('div',{className:'dsw-v2-actions'},mode==='view'&&card&&card.type!=='chapter'?button(props.t('v2.editCard'),onEdit,workspace.busy,{className:'dsw-button dsw-button-primary'}):null,mode==='edit'&&card?button(props.t('v2.backToSetting'),onCancelDelete,workspace.busy):null,button(props.t('v2.close'),onClose,workspace.busy)))))
    return Dialog?h(Dialog,{id:'dsw-setting-dialog',size:'wide',title:props.t(mode==='delete'?'v2.deleteSettingCard':mode==='edit'?card?'v2.editCard':'v2.newCard':'v2.viewSettingCard'),t:key=>props.t(key==='common.cancel'?'v2.close':key),onClose,closeDisabled:workspace.busy},body):h('section',{id:'dsw-setting-dialog',role:'dialog','aria-modal':true,'aria-label':props.t('v2.viewSettingCard')},body)
  }
  function Settings(props) {
    const workspace = useWorkspace(props), [scope, setScope] = useStored(props, 'settingScope', 'global'), [selected, setSelected] = useStored(props, 'settingCard', '')
    const [filter, setFilter] = useStored(props, 'cardFilter', ''), [type, setType] = useStored(props, 'newSettingType', 'direction')
    const [typeFilter, setTypeFilter] = useStored(props, 'settingTypeFilter', 'all')
    const [modal,setModal]=React.useState(null),[note,setNote]=React.useState(''),[deleted,setDeleted]=React.useState(null)
    const modalRef=React.useRef(modal);modalRef.current=modal
    const context=React.useRef(null),live=React.useRef(true),deleting=React.useRef(null)
    if(!context.current||context.current.root!==props.root||context.current.scope!==scope||context.current.data!==props.data)context.current={root:props.root,scope,data:props.data}
    const ticket=context.current
    React.useEffect(()=>{setModal(null);setNote('')},[props.root,scope])
    React.useEffect(()=>{live.current=true;return()=>{live.current=false}},[])
    const selectCard = id => { if(workspace.busy)return;setSelected(id);setNote('');setModal({root:props.root,scope,mode:id?'view':'edit'}) }
    const closeModal=()=>{if(!workspace.busy){setModal(null);setNote('')}}
    const changeMode=mode=>{setNote('');setModal({...modal,mode,...(mode==='delete'?{expectedVersion:card?.version}: {})})}
    const deleteSelected=async()=>{
      if(workspace.busy||!card||modalRef.current!==modal||deleting.current===ticket)return
      deleting.current=ticket
      try {
        const result=await localWorkspace.write({action:'delete-card',cardId:card.id,expectedVersion:modal.expectedVersion})
        if(result&&live.current&&context.current===ticket&&modalRef.current===modal){setDeleted({root:props.root,scope,path:result.backupPath});setSelected('');setModal(null)}
      } finally {if(deleting.current===ticket)deleting.current=null}
    }
    React.useEffect(()=>setType(scope==='global'?'direction':'volume-outline'),[scope])
    // Standalone chapter cards belong to the legacy read-only compatibility
    // layer. New settings UI manages the collection card and its embedded
    // plans; exposing child cards here would open an editor that the new save
    // endpoint intentionally rejects.
    const scopedCards = (workspace.snapshot?.cards ?? []).filter(c => !['character', 'world', 'chapter'].includes(c.type) &&
      (scope === 'global' ? c.scope === 'global' : c.volume === scope))
    const cards = scopedCards.filter(c => (typeFilter === 'all' || c.type === typeFilter) && (!filter || `${c.title}\n${c.content}`.toLocaleLowerCase().includes(filter.toLocaleLowerCase())))
    const card = scopedCards.find(c => c.id === selected)
    React.useEffect(()=>{
      const pending=props.screenState?.get(`v2:${props.root}:openSettingCard`)
      if(pending?.scope===scope&&scopedCards.some(c=>c.id===pending.id)){
        setSelected(pending.id);setModal({root:props.root,scope,mode:'view'});props.screenState.set(`v2:${props.root}:openSettingCard`,null)
      }
    },[props.root,scope,workspace.snapshot?.cards])
    const localProps = { ...props, volume: scope === 'global' ? workspace.volume : scope }
    const localWorkspace = { ...workspace, volume: localProps.volume, write:async payload=>{
      const result=await workspace.write(payload)
      if(!result&&live.current&&context.current===ticket)await workspace.refresh()
      return result
    } }
    const rawVolumes = workspace.snapshot?.volumes ?? [], overview = new Map((workspace.snapshot?.workflowOverview?.volumes ?? []).map(v => [v.id, v])), volumes = rawVolumes.map(v => ({...v, disabled: overview.size ? overview.get(v.id)?.unlocked === false : false})), allCards = (workspace.snapshot?.cards ?? []).filter(c => !['character', 'world', 'chapter'].includes(c.type))
    const chooseScope = value => { if(workspace.busy||volumes.find(v=>v.id===value)?.disabled)return;setScope(value); setSelected('');setModal(null);setNote('') }
    const settingTypes = scope==='global'?['direction','story','setting','plot-material']:['volume-outline','unit','chapter-collection','setting','plot-material']
    return h('div', { className: 'dsw-v2-settings dsw-v4-studio' },
      h('header', { className: 'dsw-v3-hero' }, h('div', null, h('span', { className: 'dsw-v3-eyebrow' }, props.t('v2.settingLibrary')), h('h2', null, props.t('v2.settingTitle')), h('p', null, props.t('v2.settingHint'))), h('div', { className: 'dsw-v3-hero-count' }, h('strong', null, String(scopedCards.length)), h('span', null, props.t('v2.savedCards')))), h(Status, { workspace }),
      h(ScopePicker,{props,value:scope,items:[{id:'global',title:props.t('v2.global')},...volumes],onChange:chooseScope}),
      h('div', { className: 'dsw-v3-library' }, h('nav', { className: 'dsw-v3-volumes', 'aria-label': props.t('v2.volumeNavigation') }, h('h3', null, props.t('v2.volumeNavigation')),
        button(h(React.Fragment, null, h('span', { className: 'dsw-v3-volume-number' }, '✦'), h('span', null, props.t('v2.global')), h('small', null, String(allCards.filter(c => c.scope === 'global').length))), () => chooseScope('global'), false, { 'aria-current': scope === 'global' ? 'page' : undefined }),
        volumes.map((v,i) => button(h(React.Fragment, null, h('span', { className: 'dsw-v3-volume-number' }, String(i+1).padStart(2,'0')), h('span', null, v.title), h('small', null, String(allCards.filter(c => c.volume === v.id).length))), () => chooseScope(v.id), v.disabled, { key: v.id, 'data-scope': v.id, 'aria-current': scope === v.id ? 'page' : undefined }))),
        h('main', { className: 'dsw-v3-volume-content' },
          h('div', { className: 'dsw-v2-section-head' }, h('div', null, h('h3', null, scope === 'global' ? props.t('v2.global') : volumes.find(v => v.id === scope)?.title ?? scope), h('small', { className: 'dsw-muted' }, props.t(scope === 'global' ? 'v2.globalSettingsHint' : 'v2.volumeSettingsHint'))),
            h('div', { className: 'dsw-v2-actions' }, button(props.t('v2.newCard'), () => selectCard(''), false, { className: 'dsw-button dsw-button-primary' }), button(props.t('v2.prepareVolume'), () => { const volume=scope === 'global' ? workspace.volume : scope; props.screenState?.set(`v2:${props.root}:volume:preparation`,volume); props.setVolume?.(volume); props.setScreen?.('author') }))),
          h('div', { className: 'dsw-v3-toolbar' }, field(props.t, 'v2.searchCards', h('input', { type: 'search', value: filter, placeholder: props.t('v2.settingSearchHint'), onChange: e => setFilter(e.target.value) })), field(props.t, 'v2.settingTypeFilter', h('select', { value: typeFilter, onChange: e => setTypeFilter(e.target.value) }, ['all', ...new Set(allCards.map(c=>c.type))].map(value => h('option', { key: value, value }, props.t(value === 'all' ? 'v2.allSettingTypes' : `v2.type.${value}`)))))),
          h(FilterSummary,{props,count:cards.length,total:scopedCards.length,filtered:!!filter||typeFilter!=='all',onClear:()=>{setFilter('');setTypeFilter('all')}}),
          cards.length?h(PlanLibrary, { props, cards, selected, onSelect: selectCard, wholeCard:true }):workspace.snapshot?h(WorkspaceEmpty,{props,title:scopedCards.length?'v2.noMatchingCards':'v2.settingsEmptyTitle',hint:scopedCards.length?'v2.filterEmptyHint':'v2.settingsEmptyHint',action:scopedCards.length?'v2.clearFilters':'v2.newCard',onAction:()=>scopedCards.length?(setFilter(''),setTypeFilter('all')):selectCard('')}):h('p',{role:'status',className:'dsw-muted'},props.t('v2.loading')),
          deleted?.root===props.root&&deleted.scope===scope?h('p',{role:'status',className:'dsw-note'},props.t('v2.settingDeleted'),h('small',{className:'dsw-setting-backup'},deleted.path)):null,
          modal?.root===props.root&&modal.scope===scope?h(SettingModal,{props:localProps,workspace:localWorkspace,card,missing:!!selected&&!card,type,scope,settingTypes,mode:modal.mode,setType,onClose:closeModal,onEdit:()=>changeMode('edit'),onDelete:()=>changeMode('delete'),onCancelDelete:()=>changeMode('view'),onConfirmDelete:deleteSelected,onSaved:c=>{setSelected(c.id);setNote(props.t('v2.settingSaved'))},onSelect:selectCard,note}):null,
      )))
  }
  function CharacterImport({props,targetVolume,targetTitle,onClose}) {
    const workspace=useWorkspace(props,{kind:'preparation',phase:'P2',libraryKey:'character-import',jobStorageKey:`characterImportJob:${targetVolume}`,independent:true,fixedVolume:targetVolume})
    const [sourceId,setSource]=useStored(props,`characterImportSource:${targetVolume}`,''),[sources,setSources]=React.useState([]),[model,setModel]=React.useState({}),[mode,setMode]=React.useState('extract'),[count,setCount]=React.useState(1),[userMap,setUserMap]=React.useState(''),[instructions,setInstructions]=React.useState(''),[sourceError,setSourceError]=React.useState('')
    const sourceScope=React.useRef(null)
    if(!sourceScope.current||sourceScope.current.root!==props.root||sourceScope.current.data!==props.data)sourceScope.current={root:props.root,data:props.data}
    const sourceTicket=sourceScope.current,sourceLive=React.useRef(false)
    const refreshSources=async()=>{try{const r=await props.data.workshopSources?.(props.root);if(!r?.ok)throw Error(r?.reason||props.t('v2.characterSourcesFailed'));if(sourceLive.current&&sourceScope.current===sourceTicket){setSources(r.sources.filter(s=>s.kind==='character'));setSourceError('')}}catch(error){if(sourceLive.current&&sourceScope.current===sourceTicket)setSourceError(String(error.message??error))}}
    React.useEffect(()=>{sourceLive.current=true;setSources([]);void refreshSources();return()=>{sourceLive.current=false}},[props.root,props.data])
    const job=workspace.snapshot?.job,importJob=job?.source?.id===sourceId&&!!sourceId?job:null,running=importJob?.state==='running'
    const body=h('div',{className:'dsw-character-import'},h('div',{className:'dsw-character-import-body'},
      h('div',{className:'dsw-character-import-intro'},h('span',{className:'dsw-v3-eyebrow'},targetTitle||workspace.snapshot?.volumes?.find(v=>v.id===targetVolume)?.title||props.t('v2.loading')),h('h3',null,props.t('v2.characterImportHeading')),h('p',null,props.t('v2.importTargetHint'))),h(Status,{workspace}),
      h('section',{className:'dsw-character-import-step'},h('h4',null,h('span',{'aria-hidden':true},'01'),props.t('v2.characterImportSource')),
      h(FileImportPanel,{t:props.t,data:props.data,root:props.root,kind:'character',id:'v2-character',volume:targetVolume,allowEmbeddedWorldbook:true,onImported:result=>{if(result.sourceId)setSource(result.sourceId);if(result.worldbook&&typeof props.reloadWorldbooks==='function')props.reloadWorldbooks();void refreshSources()}}),
      field(props.t,'v2.source',h('select',{value:sourceId,disabled:workspace.busy||running,onChange:e=>setSource(e.target.value)},h('option',{value:''},props.t('v2.chooseSource')),sources.map(s=>h('option',{key:s.id,value:s.id},s.name)))),sourceError?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},sourceError):null),
      h('section',{className:'dsw-character-import-step'},h('h4',null,h('span',{'aria-hidden':true},'02'),props.t('v2.characterImportConvert')),
      h('div',{className:'dsw-character-import-fields'},
        field(props.t,'v2.importMode',h('select',{value:mode,onChange:e=>setMode(e.target.value)},h('option',{value:'extract'},props.t('v2.extract')),h('option',{value:'adapt'},props.t('v2.adapt')))),
        mode==='adapt'?field(props.t,'v2.roleCount',h('input',{id:'dsw-v2-role-count',type:'number',min:1,max:20,value:count,onChange:e=>setCount(Number(e.target.value))})):null,field(props.t,'v2.userMap',h('input',{value:userMap,onChange:e=>setUserMap(e.target.value)}))),
      field(props.t,'v2.characterImportInstructions',h('textarea',{value:instructions,placeholder:props.t('v2.characterImportInstructionsHint'),onChange:e=>setInstructions(e.target.value)})),h('p',{className:'dsw-muted'},props.t('v2.importRoleHint')),h('details',null,h('summary',null,props.t('v2.generationModel')),h(Models,{props,onChange:setModel}))),
      importJob?h('section',{className:'dsw-character-import-step'},h('h4',null,h('span',{'aria-hidden':true},'03'),props.t('v2.characterImportReview')),h(Job,{props,workspace})):null),
      h('footer',{className:'dsw-v2-actions'},button(props.t('v2.close'),onClose,workspace.busy),button(props.t('v2.extractRoles'),()=>workspace.write({action:'start',kind:'preparation',phase:'P2',sourceId,candidateCount:mode==='adapt'?count:undefined,mode,userMap:userMap.trim(),instructions,...model}),workspace.busy||running||!sourceId||!workspace.snapshot||mode==='adapt'&&(!Number.isInteger(count)||count<1||count>20),{className:'dsw-button dsw-button-primary'})))
    return Dialog?h(Dialog,{id:'dsw-character-import-dialog',title:props.t('v2.importRoles'),t:props.t,closeIcon:true,closeDisabled:workspace.busy,onClose:()=>{if(!workspace.busy)onClose()}},body):h('section',{role:'dialog','aria-modal':true,'aria-label':props.t('v2.importRoles')},body)
  }
  function Characters(props) {
    const workspace=useWorkspace(props,{kind:'preparation',phase:'P2',libraryKey:'characters',independent:true,number:1})
    const directory=React.useRef({root:props.root,volumes:[],cards:[],overview:[]})
    if(directory.current.root!==props.root)directory.current={root:props.root,volumes:[],cards:[],overview:[]}
    if(workspace.snapshot)directory.current={root:props.root,volumes:workspace.snapshot.volumes??[],cards:workspace.snapshot.characterCards??(workspace.snapshot.cards??[]).filter(c=>c.type==='character'),overview:workspace.snapshot.workflowOverview?.volumes??[]}
    const [selected,setSelected]=useStored(props,'roleCard',''),[search,setSearch]=useStored(props,'characterSearch',''),[filter,setFilter]=React.useState('all'),[modal,setModal]=React.useState(null),[importTarget,setImportTarget]=React.useState(null)
    React.useEffect(()=>{const jump=props.screenState?.get(`v2:${props.root}:charactersJump`);workspace.setVolume(jump||'volume-01');if(jump)props.screenState?.set(`v2:${props.root}:charactersJump`,null);setModal(null);setImportTarget(null)},[props.root])
    React.useEffect(()=>{setModal(null);setSelected('')},[workspace.volume])
    const allCards=directory.current.cards
    const cards=allCards.filter(c=>c.volume===workspace.volume)
    const visible=cards.filter(c=>(!search||`${c.title}\n${c.content}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()))&&(filter==='all'||filter==='review'?filter==='all'||c.needsReview:c.character?.status===filter))
    const selectedCard=cards.find(c=>c.id===selected)
    const rawVolumes=directory.current.volumes,overview=new Map(directory.current.overview.map(v=>[v.id,v])),volumes=rawVolumes.map(v=>({...v,disabled:overview.size?overview.get(v.id)?.unlocked===false:false})),selectedVolume=volumes.find(v=>v.id===workspace.volume)
    const portraitJob=workspace.snapshot?.portraitJobs?.find(j=>j.state==='running')??workspace.snapshot?.portraitJobs?.at(-1)
    return h('div',{className:'dsw-v2-characters'},
      h('header',{className:'dsw-v3-hero'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},props.t('v2.characterLibrary')),h('h2',null,props.t('v2.characterTitle')),h('p',null,props.t('v2.volumeCardHint'))),h('div',{className:'dsw-v3-hero-count'},h('strong',null,String(cards.length)),h('span',null,props.t('v2.volumeCharacters')))),h(Status,{workspace}),
      h(ScopePicker,{props,value:workspace.volume,items:volumes,onChange:value=>{if(!volumes.find(v=>v.id===value)?.disabled)workspace.setVolume(value)}}),
      h('div',{className:'dsw-v3-library'},h('nav',{className:'dsw-v3-volumes','aria-label':props.t('v2.volumeNavigation')},h('h3',null,props.t('v2.volumeNavigation')),volumes.map((v,index)=>button(h(React.Fragment,null,h('span',{className:'dsw-v3-volume-number'},String(index+1).padStart(2,'0')),h('span',null,v.title),h('small',null,String(allCards.filter(c=>c.volume===v.id).length))),()=>{if(!v.disabled)workspace.setVolume(v.id)},v.disabled,{key:v.id,'aria-current':workspace.volume===v.id?'page':undefined}))),
        h('main',{className:'dsw-v3-volume-content','aria-busy':!workspace.snapshot},h('div',{className:'dsw-v2-section-head'},h('div',null,h('h3',null,selectedVolume?.title??props.t('v2.loading')),h('small',{className:'dsw-muted'},props.t('v2.volumeStart'))),h('div',{className:'dsw-v2-actions'},button(props.t('v2.newCharacterCard'),()=>{setSelected('');setModal('edit')},!workspace.snapshot,{className:'dsw-button dsw-button-primary',id:'dsw-v3-new-character'}),button(props.t('v2.importRoles'),()=>setImportTarget(workspace.volume),!workspace.snapshot))),
          h('div',{className:'dsw-v3-toolbar'},field(props.t,'v2.searchCards',h('input',{type:'search',value:search,onChange:e=>setSearch(e.target.value),placeholder:props.t('v2.characterSearchHint')})),field(props.t,'v2.cardFilter',h('select',{value:filter,onChange:e=>setFilter(e.target.value)},['all','draft','candidate','confirmed','review'].map(v=>h('option',{key:v,value:v},props.t(`v2.filter.${v}`)))))),
          portraitJob?h('aside',{className:portraitJob.state==='failed'?'dsw-note dsw-note-danger':'dsw-note',role:portraitJob.state==='failed'?'alert':'status'},`${allCards.find(c=>c.id===portraitJob.cardId)?.title??''} · ${portraitJob.state==='running'?props.t('v2.portraitGenerating'):portraitJob.state==='completed'?props.t('v2.portraitReady'):portraitJob.reason}`,portraitJob.state==='running'?button(props.t('v2.portraitStop'),()=>workspace.write({action:'portrait-stop',portraitJobId:portraitJob.id}),workspace.busy):null):null,
          workspace.snapshot?h(FilterSummary,{props,count:visible.length,total:cards.length,filtered:!!search||filter!=='all',onClear:()=>{setSearch('');setFilter('all')}}):null,
          workspace.snapshot?h('div',{className:'dsw-v2-character-grid'},visible.map(c=>h('button',{type:'button',className:'dsw-v2-character-card',key:c.id,onClick:()=>{setSelected(c.id);setModal('detail')},'aria-label':`${props.t('v2.characterDossier')} · ${c.title}`},h('div',{className:'dsw-v3-card-cover'},h(CharacterImage,{props,card:c,version:workspace.snapshot?.portraits?.[c.id]?.id}),h('span',{className:'dsw-v3-card-status'},props.t(c.needsReview?'v2.needsReview':`v2.cardStatus.${c.character?.status??'draft'}`))),h('div',{className:'dsw-v2-character-caption'},h('h3',null,c.title),h('p',null,c.character?.state.identity||c.character?.state.motivation||(!c.character?c.content.replace(/^#+\s*/gm,'').slice(0,100):'')||props.t('v2.characterNoIntro')),h('div',{className:'dsw-v2-tags'},h('span',{className:'dsw-v2-tag'},props.t((workspace.snapshot?.casts?.[workspace.volume]?.excluded??[]).includes(c.characterId)?'v2.volumeCard.notInCast':'v2.volumeCard.inCast')),c.availableFrom?.number>1?h('span',{className:'dsw-v2-tag'},`${c.availableFrom.number} · ${props.t('v2.chapter')}`):null))))):null,
          !workspace.snapshot?h('section',{className:'dsw-character-volume-loading',role:'status'},h('p',null,props.t(workspace.reason?'v2.characterVolumeUnavailable':'v2.loading')),workspace.reason?button(props.t('v2.characterReload'),()=>workspace.refresh()):null):null,
          !visible.length&&workspace.snapshot?h(WorkspaceEmpty,{props,title:cards.length?'v2.characterNoMatch':'v2.emptyVolumeTitle',hint:cards.length?'v2.filterEmptyHint':'v2.emptyVolumeHint',action:cards.length?'v2.clearFilters':'v2.newCharacterCard',onAction:()=>{if(cards.length){setSearch('');setFilter('all')}else{setSelected('');setModal('edit')}}}):null,
          workspace.snapshot?h('details',{className:'dsw-character-preparation'},h('summary',null,props.t('v2.volumeCharacters')),h(CharacterPreparation,{props,workspace})):null,
          workspace.snapshot?h(CharacterMigration,{props,workspace}):null)),
      modal&&(modal==='edit'||selectedCard)?h(CharacterModal,{key:`${props.root}:${workspace.volume}:${modal}`,props,workspace,mode:modal,card:selectedCard,onClose:()=>setModal(null),onEdit:()=>setModal('edit'),onSaved:c=>setSelected(c.id)}):null,
      importTarget?h(CharacterImport,{key:`${props.root}:${importTarget}`,props,targetVolume:importTarget,targetTitle:volumes.find(v=>v.id===importTarget)?.title,onClose:()=>{setImportTarget(null);void workspace.refresh()}}):null)
  }

  function Worldbook(props) {
    const workspace=useWorkspace(props),t=props.t
    const [selected,setSelected]=useStored(props,'worldCard',''),[search,setSearch]=useStored(props,'worldSearch',''),[branch,setBranch]=useStored(props,'worldBranch','')
    const [mode,setMode]=useStored(props,'worldStudioMode','catalog'),[modal,setModal]=React.useState(null)
    const cards=(workspace.snapshot?.cards??[]).filter(c=>c.type==='world'&&!c.missing),byId=new Map(cards.map(c=>[c.id,c])),card=byId.get(selected)
    React.useEffect(()=>setModal(null),[props.root])
    const paths=new Map(),children=new Map(),branchCounts=new Map()
    const pathOf=c=>{if(paths.has(c.id))return paths.get(c.id);const path=[],seen=new Set([c.id]);let p=byId.get(c.parentId);while(p&&!seen.has(p.id)){seen.add(p.id);path.unshift(p);p=byId.get(p.parentId)}paths.set(c.id,path);return path}
    for(const c of cards){const parent=c.parentId||'';if(!children.has(parent))children.set(parent,[]);children.get(parent).push(c);for(const id of [c.id,...pathOf(c).map(p=>p.id)])branchCounts.set(id,(branchCounts.get(id)??0)+1)}
    const activeBranch=byId.has(branch)?branch:'',needle=search.trim().toLocaleLowerCase()
    const visible=cards.filter(c=>(!activeBranch||c.id===activeBranch||pathOf(c).some(p=>p.id===activeBranch))&&(!needle||`${c.title}\n${c.content}`.toLocaleLowerCase().includes(needle)))
    const rows=[],seen=new Set(),walk=roots=>{const stack=roots.map(c=>({c,depth:0})).reverse();while(stack.length){const {c,depth}=stack.pop();if(seen.has(c.id))continue;seen.add(c.id);rows.push({c,depth});const next=children.get(c.id)??[];for(let i=next.length-1;i>=0;i--)stack.push({c:next[i],depth:Math.min(depth+1,6)})}}
    walk(children.get('')??[]);for(const c of cards)if(!seen.has(c.id))walk([c])
    const open=id=>{if(workspace.busy)return;setSelected(id);setModal({root:props.root,mode:id?'view':'edit'})},close=()=>{if(!workspace.busy)setModal(null)}
    return h('div',{className:'dsw-world-studio'},
      h('header',{className:'dsw-v3-hero'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},t('v2.worldCatalog')),h('h2',null,t('v2.worldStudio')),h('p',null,t('v2.worldStudioHint'))),h('div',{className:'dsw-world-stats'},h('div',null,h('strong',null,String(cards.length)),h('span',null,t('v2.worldCatalog'))),h('div',null,h('strong',null,String(props.worldbookLibrary?.items?.length??0)),h('span',null,t('v2.worldBooksCount'))))),
      h('nav',{className:'dsw-v3-tabs','aria-label':t('v2.worldStudio')},[['catalog','v2.worldCatalog'],['books','v2.worldManagement']].map(([value,label])=>button(t(label),()=>setMode(value),workspace.busy||!!modal,{key:value,'aria-pressed':mode===value}))),
      h('section',{hidden:mode==='books',className:'dsw-world-catalog'},h(Status,{workspace}),
        h(ScopePicker,{props,value:activeBranch,items:[{id:'',title:t('v2.worldBrowseAll')},...rows.map(({c,depth})=>({id:c.id,title:`${'· '.repeat(depth)}${c.title}`}))],onChange:setBranch,label:'v2.worldBranches'}),
        h('div',{className:'dsw-world-layout'},h('nav',{className:'dsw-world-directory','aria-label':t('v2.worldBranches')},h('h3',null,t('v2.worldBranches')),button(h(React.Fragment,null,h('span',null,t('v2.worldBrowseAll')),h('small',null,String(cards.length))),()=>setBranch(''),false,{'aria-current':!activeBranch?'page':undefined}),rows.map(({c,depth})=>button(h(React.Fragment,null,h('span',{className:'dsw-world-indent','aria-hidden':true},'·'.repeat(depth)),h('span',null,c.title),h('small',null,String(branchCounts.get(c.id)??0))),()=>setBranch(c.id),false,{key:c.id,'aria-current':activeBranch===c.id?'page':undefined}))),
          h('main',{className:'dsw-world-content'},h('div',{className:'dsw-v2-section-head'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},t('v2.global')),h('h3',null,byId.get(activeBranch)?.title??t('v2.worldBrowseAll')),h('small',{className:'dsw-muted'},`${visible.length} / ${cards.length}`)),button(t('v2.newCard'),()=>open(''),workspace.busy,{className:'dsw-button dsw-button-primary',id:'dsw-world-new-card'})),
            field(t,'v2.searchCards',h('input',{type:'search',value:search,placeholder:t('v2.worldSearchHint'),onChange:e=>setSearch(e.target.value)})),
            h(FilterSummary,{props,count:visible.length,total:cards.length,filtered:!!search||!!activeBranch,onClear:()=>{setSearch('');setBranch('')}}),
            h('div',{className:'dsw-world-card-grid'},visible.map((c,index)=>h('button',{key:c.id,type:'button',className:'dsw-world-card','aria-label':`${t('v2.worldViewEntry')} · ${c.title}`,onClick:()=>open(c.id)},h('div',{className:'dsw-world-card-top'},h('span',null,String(index+1).padStart(2,'0')),h('span',{className:'dsw-v2-tag'},c.parentId?byId.has(c.parentId)?t('v2.worldParent'):t('v2.worldUnlinked'):t('v2.worldRoot'))),h('h3',null,c.title),h('p',null,Markdown.summary(c.content)||t('v2.planNoContent')),h('div',{className:'dsw-world-card-bottom'},h('small',null,pathOf(c).map(p=>p.title).join(' / ')||t('v2.global')),h('span',null,'↗'))))),
            !visible.length&&workspace.snapshot?h(WorkspaceEmpty,{props,title:cards.length?'v2.worldNoMatch':'v2.worldEmptyTitle',hint:cards.length?'v2.filterEmptyHint':'v2.worldEmptyHint',action:cards.length?'v2.worldBrowseAll':'v2.newCard',onAction:()=>cards.length?(setSearch(''),setBranch('')):open('')}):null,
            h('p',{className:'dsw-world-guide'},t('v2.worldSyncHint'))))),
      h('div',{hidden:mode!=='books',className:'dsw-world-management'},h(WorldbookScreen,props)),
      modal?.root===props.root?h(SettingModal,{props,workspace,card,missing:!!selected&&!card,type:'world',scope:'global',settingTypes:['world'],mode:modal.mode,onClose:close,onEdit:()=>setModal({...modal,mode:'edit'}),onCancelDelete:()=>setModal({...modal,mode:'view'}),onSaved:c=>{setSelected(c.id);setModal({root:props.root,mode:'edit'})},onSelect:open}):null)
  }
  function ValidationPlan({props,policy,count=1,planned,showHint=false,models}) {
    return h('div',{className:'dsw-validation-plan'},h('div',null,h('strong',null,props.t(`v2.validationRounds.${policy.rounds}`)),h('span',null,props.t(policy.authorFirst?'v2.validationAuthorFirst':'v2.validationContinuity'))),h('div',null,h('strong',null,String(planned??count*(1+policy.rounds))),h('span',null,props.t('v2.validationPlannedCalls'))),showHint?h('p',null,props.t('v2.validationPreviewHint')):null,models?h('p',null,Object.entries(models).map(([key,m])=>`${props.t(key==='review'?'v2.validationRoundLabel':'v2.generationModel')}: ${m.model} · ${m.outputReserve} token`).join(' / ')):null)
  }
  function ValidationSettings({props,workspace,count,volume,number,onClose,onDeleted}) {
    const policy=workspace.snapshot?.validationPolicy??{rounds:1,authorFirst:false,autoRetry:0,chapterOutline:false,revision:0}
    const [draft,setDraft]=React.useState(()=>({...policy}))
    const [tab,setTab]=React.useState('validation'),[scope,setScope]=React.useState('work'),[format,setFormat]=React.useState('markdown'),[includeDrafts,setIncludeDrafts]=React.useState(false)
    const [range,setRange]=React.useState(()=>({from:String(number??1),to:String(number??1)}))
    const [exporting,setExporting]=React.useState(false),[exportResult,setExportResult]=React.useState(null),[exportError,setExportError]=React.useState(''),exportLock=React.useRef(false),mounted=React.useRef(true)
    const [deleteMode,setDeleteMode]=React.useState('latest'),[deleteCount,setDeleteCount]=React.useState('20'),[deletePreview,setDeletePreview]=React.useState(null),[deleteConfirmed,setDeleteConfirmed]=React.useState(false)
    const [deleting,setDeleting]=React.useState(false),[deleteError,setDeleteError]=React.useState(''),[deleteResult,setDeleteResult]=React.useState(null),deleteLock=React.useRef(false)
    React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[])
    const busy=workspace.busy||exporting||deleting
    const deleteNumber=Number(deleteCount),deleteInvalid=deleteMode==='latest'&&(!/^\d+$/.test(deleteCount)||!Number.isSafeInteger(deleteNumber)||deleteNumber<1)
    const tasksRunning=workspace.snapshot?.jobs?.some(j=>j.state==='running')||workspace.snapshot?.memoryStatus?.jobs?.some(j=>j.state==='running')||workspace.snapshot?.characterJobs?.some(j=>j.state==='running')
    const changeDelete=change=>{change();setDeletePreview(null);setDeleteConfirmed(false);setDeleteError('');setDeleteResult(null)}
    const from=Number(range.from),to=Number(range.to)
    const rangeError=scope==='range'&&(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<1||to<from)?props.t('v2.proseExportRangeInvalid'):''
    const volumeTitle=workspace.snapshot?.volumes?.find(item=>item.id===volume)?.title??volume
    const scopeSummary=scope==='range'?rangeError?props.t('v2.proseExportRangePrompt'):fill(props.t('v2.proseExportRangeSummary'),{from,to,count:to-from+1}):scope==='chapter'?fill(props.t('v2.proseExportChapterSummary'),{number}):props.t(`v2.proseExportScope.${scope}`)
    const changeExport=change=>{change();setExportResult(null);setExportError('')}
    function tabKey(event,value) {
      if(busy||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return
      event.preventDefault()
      const tabs=['validation','export','delete'],at=tabs.indexOf(value)
      const next=event.key==='Home'?tabs[0]:event.key==='End'?tabs.at(-1):tabs[(at+(event.key==='ArrowRight'?1:tabs.length-1))%tabs.length]
      setTab(next);event.currentTarget?.parentElement?.querySelector(`#dsw-prose-settings-tab-${next}`)?.focus()
    }
    async function exportBody() {
      if(exportLock.current||rangeError)return
      exportLock.current=true;setExporting(true);setExportResult(null);setExportError('')
      try {
        const result=await props.data.workflowWrite(props.root,{action:'export-prose-directory',scope,format,includeDrafts,volume,number,...(scope==='range'?{from,to}:{})})
        if(!mounted.current)return
        if(!result?.ok)throw Error(result?.reason||props.t('v2.proseExportFailed'))
        setExportResult(result)
      } catch(error) {if(mounted.current)setExportError(String(error.message??error))}
      finally {exportLock.current=false;if(mounted.current)setExporting(false)}
    }
    function localChapters() {
      const result=[]
      for(const v of workspace.snapshot?.volumes??[])for(let n=1;n<=v.chapterCount;n++)if(props.screenState?.get(`v2:${props.root}:prose:${v.id}:${n}`)?.text?.trim()||props.screenState?.get(`v2:${props.root}:bufferHistory:${v.id}:${n}`)?.length)result.push({volume:v.id,number:n})
      return result
    }
    async function deleteBody(confirm=false) {
      if(deleteLock.current||busy||tasksRunning||deleteInvalid||confirm&&(!deletePreview||!deleteConfirmed))return
      deleteLock.current=true;setDeleting(true);setDeleteError('')
      try {
        const bufferChapters=localChapters()
        if(confirm&&JSON.stringify(bufferChapters)!==deletePreview.localSignature)throw Error(props.t('v2.proseDeleteChanged'))
        const result=await props.data.workflowWrite(props.root,{action:confirm?'delete-prose':'preview-delete-prose',mode:deleteMode,...(deleteMode==='latest'?{count:deleteNumber}:{}),bufferChapters,...(confirm?{token:deletePreview.token}:{})})
        if(!result?.ok)throw Error(result?.reason||props.t('v2.operationFailed'))
        if(confirm){
          for(const c of result.deletedChapters??[]){
            const prefix=`v2:${props.root}:`,key=`${prefix}prose:${c.volume}:${c.number}`,before=props.screenState?.get(key)
            props.screenState?.set(key,{text:'',dirty:false,bufferEpoch:(before?.bufferEpoch??0)+1})
            props.screenState?.set(`${prefix}bufferHistory:${c.volume}:${c.number}`,[])
            props.screenState?.set(`${prefix}modelCommit:${c.volume}:${c.number}`,null)
            props.screenState?.set(`${prefix}position:${c.volume}:${c.number}`,0)
          }
          for(const c of result.jobChapters??[]){
            const key=`v2:${props.root}:prose:${c.volume}:${c.number}`,before=props.screenState?.get(key)
            if(before?.jobId){const {jobId,...buffer}=before;void jobId;props.screenState.set(key,{...buffer,version:c.version,bufferEpoch:(before.bufferEpoch??0)+1})}
          }
          for(const v of workspace.snapshot?.volumes??[]){
            props.screenState?.set(`v2:${props.root}:job:prose::${v.id}`,'')
            props.screenState?.set(`v2:${props.root}:prepared:prose:${v.id}:`,null)
            for(const phase of phases)props.screenState?.set(`v2:${props.root}:prepared:preparation:${['P0','P1'].includes(phase)?'global':v.id}:${phase}`,null)
          }
          onDeleted?.(result)
          if(mounted.current){setDeleteResult(result);setDeletePreview(null);setDeleteConfirmed(false)}
          await workspace.refresh();props.reloadProject?.()
        }else if(mounted.current){setDeletePreview({...result.preview,localSignature:JSON.stringify(bufferChapters)});setDeleteConfirmed(false)}
      } catch(error) {if(mounted.current){setDeleteError(String(error.message??error));setDeletePreview(null);setDeleteConfirmed(false)}}
      finally {deleteLock.current=false;if(mounted.current)setDeleting(false)}
    }
    const validation=h('section',{id:'dsw-prose-settings-validation',role:'tabpanel','aria-labelledby':'dsw-prose-settings-tab-validation',hidden:tab!=='validation',className:'dsw-prose-settings-panel'},
      h('div',{className:'dsw-prose-settings-intro'},h('h3',null,props.t('v2.validationRoundLabel')),h('p',null,props.t('v2.validationSettingsHint'))),
      h('div',{className:'dsw-prose-validation-layout'},
        h('fieldset',{className:'dsw-validation-options'},h('legend',null,props.t('v2.validationRoundLabel')),[0,1,2].map(rounds=>h('label',{key:rounds,className:'dsw-validation-option','data-selected':draft.rounds===rounds},
          h('input',{type:'radio',name:'prose-validation-rounds',value:rounds,checked:draft.rounds===rounds,onChange:()=>setDraft({...draft,rounds})}),h('span',null,h('strong',null,props.t(`v2.validationRounds.${rounds}`)),h('small',null,props.t(`v2.validationRoundHint.${rounds}`))),h('b',{'aria-hidden':true},String(rounds+1))))),
        h('div',{className:'dsw-prose-validation-controls'},
          h('label',{className:'dsw-validation-author'},h('input',{type:'checkbox',checked:draft.authorFirst,onChange:e=>setDraft({...draft,authorFirst:e.target.checked})}),h('span',null,h('strong',null,props.t('v2.validationAuthorFirst')),h('small',null,props.t('v2.validationAuthorHint')))),
          h('label',{className:'dsw-validation-author'},h('input',{type:'checkbox',checked:!!draft.chapterOutline,onChange:e=>setDraft({...draft,chapterOutline:e.target.checked})}),h('span',null,h('strong',null,props.t('v2.chapterOutline')),h('small',null,props.t('v2.chapterOutlineHint')))),
          field(props.t,'v2.autoRetry',h('select',{value:draft.autoRetry??0,onChange:e=>setDraft({...draft,autoRetry:e.target.value==='until-success'?'until-success':Number(e.target.value)})},[0,1,2,'until-success'].map(value=>h('option',{key:String(value),value},props.t(`v2.autoRetryOption.${value}`))))))),
        h(ValidationPlan,{props,policy:draft,count,planned:count*(1+draft.rounds+(draft.chapterOutline?1:0))}),
        h('p',{className:'dsw-muted'},props.t('v2.validationCountHint')),h(Status,{workspace}))
    const exportingPanel=h('section',{id:'dsw-prose-settings-export',role:'tabpanel','aria-labelledby':'dsw-prose-settings-tab-export',hidden:tab!=='export',className:'dsw-prose-settings-panel'},
      h('div',{className:'dsw-prose-settings-intro'},h('h3',null,props.t('v2.proseExportTitle')),h('p',null,props.t('v2.proseExportHint'))),
      h('fieldset',{className:'dsw-prose-export-section'},h('legend',null,props.t('v2.proseExportContent')),
        h('div',{className:'dsw-prose-export-fields'},field(props.t,'v2.proseExportScope',h('select',{value:scope,disabled:busy,onChange:e=>changeExport(()=>setScope(e.target.value))},['work','volume','chapter','range'].map(value=>h('option',{key:value,value},props.t(`v2.proseExportScope.${value}`))))),h('div',{className:'dsw-prose-export-volume'},h('span',null,props.t('v2.volume')),h('strong',null,scope==='work'?props.t('v2.proseExportAllVolumes'):volumeTitle))),
        scope==='range'?h('div',{className:'dsw-prose-export-range'},h('div',{className:'dsw-prose-export-fields'},['from','to'].map(key=>field(props.t,key==='from'?'v2.proseExportFrom':'v2.proseExportTo',h('input',{id:`dsw-prose-export-${key}`,type:'number',inputMode:'numeric',min:1,step:1,value:range[key],disabled:busy,'aria-invalid':!!rangeError,'aria-describedby':'dsw-prose-export-range-hint',onChange:e=>changeExport(()=>setRange({...range,[key]:e.target.value}))})))),h('p',{id:'dsw-prose-export-range-hint',className:rangeError?'dsw-prose-export-range-error':'dsw-muted',role:rangeError?'alert':undefined},rangeError||props.t('v2.proseExportRangeHint'))):null,
        h('div',{className:'dsw-prose-export-summary','aria-live':'polite'},h('span',null,props.t('v2.proseExportSelection')),h('strong',null,scopeSummary))),
      h('fieldset',{className:'dsw-prose-export-section'},h('legend',null,props.t('v2.proseExportFileOptions')),
        field(props.t,'v2.proseExportFormat',h('select',{value:format,disabled:busy,onChange:e=>changeExport(()=>setFormat(e.target.value))},h('option',{value:'markdown'},'Markdown (.md)'),h('option',{value:'text'},'TXT (.txt)'))),
        h('label',{className:'dsw-validation-author dsw-prose-export-drafts'},h('input',{type:'checkbox',checked:includeDrafts,disabled:busy,onChange:e=>changeExport(()=>setIncludeDrafts(e.target.checked))}),h('span',null,h('strong',null,props.t('v2.proseExportDrafts')),h('small',null,props.t('v2.proseExportDraftHint'))))),
      h('div',{className:'dsw-prose-export-destination'},h('svg',{viewBox:'0 0 24 24',width:28,height:28,fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:'M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 2h18'})),h('div',null,h('strong',null,props.t('v2.proseExportDestination')),h('p',null,props.t('v2.proseExportDestinationHint')))),
      exporting?h('p',{role:'status',className:'dsw-note'},props.t('v2.proseExportPicking')):null,
      exportError?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},exportError):null,
      exportResult?h('div',{role:'status',className:'dsw-prose-export-result'},h('strong',null,props.t(exportResult.cancelled?'v2.proseExportCancelled':'v2.proseExportDone')),!exportResult.cancelled?h(React.Fragment,null,h('p',null,`${exportResult.chapters} ${props.t('v2.chapters')} · ${exportResult.characters} ${props.t('v2.visibleCharacters')}`),h('code',null,exportResult.path)):null):null)
    const deletingPanel=h('section',{id:'dsw-prose-settings-delete',role:'tabpanel','aria-labelledby':'dsw-prose-settings-tab-delete',hidden:tab!=='delete',className:'dsw-prose-settings-panel'},
      h('div',{className:'dsw-prose-settings-intro'},h('h3',null,props.t('v2.proseDeleteTitle')),h('p',null,props.t('v2.proseDeleteHint'))),
      h('div',{className:'dsw-prose-export-fields'},field(props.t,'v2.proseDeleteScope',h('select',{value:deleteMode,disabled:busy,onChange:e=>changeDelete(()=>setDeleteMode(e.target.value))},['latest','all'].map(value=>h('option',{key:value,value},props.t(`v2.proseDeleteMode.${value}`))))),
        deleteMode==='latest'?field(props.t,'v2.proseDeleteCount',h('input',{type:'number',min:1,step:1,value:deleteCount,disabled:busy,'aria-invalid':deleteInvalid,'aria-describedby':deleteInvalid?'dsw-prose-delete-count-error':undefined,onChange:e=>changeDelete(()=>setDeleteCount(e.target.value))})):null),
      deleteInvalid?h('p',{id:'dsw-prose-delete-count-error',role:'alert',className:'dsw-note dsw-note-danger'},props.t('v2.proseDeleteCountInvalid')):null,
      tasksRunning?h('p',{role:'status',className:'dsw-note'},props.t('v2.proseDeleteRunning')):null,
      deletePreview?h('div',{className:'dsw-prose-delete-preview',role:'status'},h('strong',null,fill(props.t('v2.proseDeleteSummary'),deletePreview)),
        h('ul',null,deletePreview.ranges.map((r,i)=>h('li',{key:i},`${r.title} · ${fill(props.t('v2.proseDeleteRange'),r)}`))),
        h('p',null,props.t('v2.proseDeleteConsequence')),
        deletePreview.chapters||deletePreview.memoryCards||deletePreview.memoryJobs||deletePreview.chapterFacts?h('label',{className:'dsw-validation-author'},h('input',{type:'checkbox',checked:deleteConfirmed,disabled:busy,onChange:e=>setDeleteConfirmed(e.target.checked)}),h('span',null,props.t('v2.proseDeleteConfirm'))):h('p',null,props.t('v2.proseDeleteEmpty'))):null,
      deleteError?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},deleteError):null,
      deleteResult?h('div',{role:'status',className:'dsw-prose-export-result'},h('strong',null,props.t('v2.proseDeleteDone')),h('p',null,fill(props.t('v2.proseDeleteSummary'),deleteResult))):null)
    const body=h('div',{className:'dsw-validation-settings'},h('div',{role:'tablist','aria-label':props.t('v2.validationSettings'),className:'dsw-prose-settings-tabs'},['validation','export','delete'].map(value=>button(props.t(value==='validation'?'v2.proseSettingsValidation':value==='export'?'v2.proseExportTitle':'v2.proseDeleteTitle'),()=>setTab(value),busy,{key:value,role:'tab',id:`dsw-prose-settings-tab-${value}`,'aria-selected':tab===value,'aria-controls':`dsw-prose-settings-${value}`,tabIndex:tab===value?0:-1,onKeyDown:event=>tabKey(event,value),className:'dsw-button'}))),
      h('div',{className:'dsw-validation-settings-body'},validation,exportingPanel,deletingPanel),
      h('footer',{className:'dsw-v2-actions'},button(props.t('v2.cancel'),onClose,busy),tab==='validation'?button(props.t('v2.saveValidationSettings'),async()=>{const r=await workspace.write({action:'save-prose-validation',policy:{rounds:draft.rounds,authorFirst:draft.authorFirst,autoRetry:draft.autoRetry??0,chapterOutline:!!draft.chapterOutline},expectedRevision:policy.revision});if(r?.ok){workspace.clearPreview();onClose()}},busy,{className:'dsw-button dsw-button-primary'}):tab==='export'?button(props.t(exporting?'v2.proseExportPicking':'v2.proseExportChoose'),exportBody,busy||!!rangeError,{className:'dsw-button dsw-button-primary'}):button(props.t(deleting?'v2.proseDeleteWorking':deletePreview?'v2.proseDeleteExecute':'v2.proseDeletePreview'),()=>deleteBody(!!deletePreview),busy||tasksRunning||deleteInvalid||!!deletePreview&&!deleteConfirmed,{className:deletePreview?'dsw-button dsw-button-danger':'dsw-button dsw-button-primary'})))
    return Dialog?h(Dialog,{id:'dsw-prose-validation-dialog',title:props.t('v2.proseSettingsTitle'),t:props.t,closeIcon:true,closeDisabled:busy,onClose:()=>{if(!busy)onClose()}},body):h('section',{role:'dialog','aria-modal':true,'aria-label':props.t('v2.proseSettingsTitle')},body)
  }
  function ValidationProgress({props,job}) {
    const c=job.chapters.find(c=>c.state!=='completed'&&!c.adopted)??job.chapters.at(-1),calls=job.calls??{planned:job.chapters.length*(1+job.validationPolicy.rounds+(job.validationPolicy.chapterOutline?1:0)),recorded:0,unknown:0,failed:0,skipped:0}
    return h('section',{className:'dsw-validation-progress','aria-live':'polite'},h('div',null,h('strong',null,`${props.t('v2.chapter')} ${c?.number??''} · ${props.t(c?.executionState==='chapter-text-unavailable'?'v2.validationMissing':c?.executionState==='completed'?'v2.validationFinished':c?.executionState==='validation-1'?'v2.validationFirstRunning':c?.executionState==='validation-2'?'v2.validationSecondRunning':'v2.validationGenerating')}`),h('span',null,`${props.t(`v2.validationRounds.${job.validationPolicy.rounds}`)} · ${props.t(job.validationPolicy.authorFirst?'v2.validationAuthorFirst':'v2.validationContinuity')}`)),h('progress',{max:job.chapters.length,value:job.chapters.filter(c=>c.state==='completed'||c.adopted).length,'aria-label':props.t('v2.validationBatchProgress')}),h('dl',{className:'dsw-prose-call-metrics'},[['validationPlannedCalls',calls.planned],['validationRecorded',calls.recorded],['validationUnknown',calls.unknown],['validationFailed',calls.failed],['validationSkipped',calls.skipped]].map(([label,value])=>h('div',{key:label},h('dt',null,props.t(`v2.${label}`)),h('dd',null,String(value))))),job.legacyCalls?.totalUnknown?h('small',null,props.t('v2.validationLegacyUsage')):null)
  }
  function ValidationRecord({props,chapter,job}) {
    const t=props.t
    return h('details',{className:'dsw-validation-record'},h('summary',null,t('v2.validationRecords')),
      chapter.rejectedResponse?h('details',{open:true},h('summary',null,t('v2.providerRejection')),h('p',null,chapter.rejectedResponse.reason),h('pre',{className:'dsw-v2-stream'},chapter.rejectedResponse.text)):null,
      chapter.usedExisting?h('p',{role:'status'},t('v2.validationExistingFallback')):null,
      chapter.legacyReview?h('details',null,h('summary',null,t('v2.validationLegacyReport')),h('pre',{className:'dsw-v2-stream'},JSON.stringify(chapter.legacyReview,null,2))):null,
      h('div',{className:'dsw-validation-timeline'},[chapter.generation,...(chapter.validationRounds??[])].filter(Boolean).map((s,i)=>h('article',{key:s.id??i,'data-status':s.status},h('div',{className:'dsw-v2-section-head'},h('strong',null,h('span',{className:'dsw-prose-stage-index','aria-hidden':true},String(i+1).padStart(2,'0')),s.round?`${t('v2.validationRound')} ${s.round}`:t('v2.validationOriginal')),h('span',{className:'dsw-v2-tag'},t(`v2.validationStatus.${s.status}`))),
        h('small',null,`${s.inputVersion?.slice(0,8)??s.inputHash?.slice(0,8)??'—'} → ${s.version?.slice(0,8)??'—'}${s.after?` · ${s.before.actual} → ${s.after.actual} ${t('v2.visibleCharacters')}`:''}`),s.reason?h('p',null,s.reason):null,
        ['changes','remaining','decisions'].map(key=>s[key]?.length?h('div',{key},h('strong',null,t(`v2.validationReport.${key}`)),h('ul',null,s[key].map((text,index)=>h('li',{key:index},text)))):null),
        s.issues?.length?h('ul',null,s.issues.map((issue,index)=>h('li',{key:index},issue.message,issue.currentQuote?h('blockquote',null,issue.currentQuote):null))):null,
        s.text?h('details',null,h('summary',null,t('v2.validationVersionBody')),h('pre',{className:'dsw-v2-stream'},s.text)):null,
        ['MODEL_REFUSAL','CONTENT_FILTER'].includes(s.code)&&s.raw?h('details',null,h('summary',null,t('v2.providerRejection')),h('pre',{className:'dsw-v2-stream'},s.raw)):null,
        s.diagnostics?h('details',null,h('summary',null,t('v2.validationRequestDetails')),h(ResultAudit,{props,diagnostics:s.diagnostics,usage:s.usageNormalized,state:s.status==='running'?'running':'completed'})):null))),
      chapter.previousAttempts?.length?h('details',null,h('summary',null,t('v2.validationPreviousAttempts')),chapter.previousAttempts.map((a,i)=>h('article',{key:i},h('strong',null,`${i+1}`),h('pre',{className:'dsw-v2-stream'},a.generation?.text??a.generation?.raw??'')))):null,
      h('small',null,t('v2.validationQualityHint')))
  }
  function Prose(props) {
    const viewVolume=props.screenState?.get(`v2:${props.root}:volume:prose`)||props.volume||'volume-01'
    const initialNumber=Number(props.screenState?.get(`v2:${props.root}:chapter:${viewVolume}`))||1
    const workspace = useWorkspace(props, { kind: 'prose', number: initialNumber, initialVolume: viewVolume }), volume = workspace.volume
    const [number, setNumber] = useStored(props, `chapter:${volume}`, initialNumber), [count, setCount] = useStored(props, 'batchCount', 1),
      [start, setStart] = useStored(props, `batchStart:${volume}`, 1), [length, setLength] = useStored(props, 'targetLength', 2500),
      [instructions, setInstructions] = useStored(props, 'proseInstructions', ''), [query, setQuery] = useStored(props, 'proseSearch', '')
    const [validationOpen,setValidationOpen]=React.useState(false)
    const [focused,setFocused]=useStored(props,'proseFocus',false)
    const [characterIds,setCharacterIds]=useStored(props,`proseCharacters:${volume}`,[])
    const [storedDraft, setDraft] = useStored(props, `prose:${volume}:${number}`, null), [model, setModel] = React.useState({})
    const [hits, setHits] = React.useState([]),[compositionEpoch,setCompositionEpoch]=React.useState(0)
    const [operationReason,setOperationReason]=React.useState(''),[searchTruncated,setSearchTruncated]=React.useState(false)
    const searchTicket=React.useRef(0),rootRef=React.useRef(props.root);rootRef.current=props.root
    React.useEffect(()=>{searchTicket.current++;setHits([]);setSearchTruncated(false);setOperationReason('')},[props.root,query])
    async function operation(run) {
      const root=props.root;setOperationReason('')
      try{return await run()}catch(error){if(rootRef.current===root)setOperationReason(String(error.message??error));return null}
    }
    const bufferKey=`v2:${props.root}:prose:${volume}:${number}`
    // Resolve the selected chapter's buffer synchronously. useStored updates
    // React state in an effect after a key change; reading that interim state
    // could briefly show the prior chapter's blank/stale editor.
    const draft=props.screenState?props.screenState.get(bufferKey)??null:storedDraft
    const proseItems=workspace.snapshot?.prose??[]
    const current=React.useMemo(()=>proseItems.find(p=>p.volume===volume&&p.number===number),[proseItems,volume,number])
    const characterCards=workspace.snapshot?.characterCards??[]
    const relevantCharacters=React.useMemo(()=>characterCards.filter(card=>characterAvailableAt(card,volume,number)),[characterCards,volume,number])
    const relevantCharacterIds=React.useMemo(()=>relevantCharacters.map(card=>card.characterId).filter(Boolean),[relevantCharacters])
    const relevantCharacterKey=relevantCharacterIds.join('|')
    React.useEffect(()=>{if(workspace.snapshot)setCharacterIds(previous=>Array.isArray(previous)?previous.filter(id=>relevantCharacterIds.includes(id)):[])},[!!workspace.snapshot,relevantCharacterKey,volume,number])
    const text = draft?.text ?? current?.text ?? '',visibleCharacters=React.useMemo(()=>visibleCharacterCount(text),[text]),editor = React.useRef(null),composing=React.useRef(false)
    const scrollCaptureTimer=React.useRef(null),lastScrollCapture=React.useRef(0),pendingScroll=React.useRef(null)
    React.useEffect(()=>()=>clearTimeout(scrollCaptureTimer.current),[props.root])
    function captureEditorScroll(top) {
      const line=Math.max(0,Math.floor(top/(reading.fontSize*reading.lineHeight)))
      pendingScroll.current={top,line,text,root:props.root,volume,number}
      if(scrollCaptureTimer.current)return
      const wait=Math.max(0,120-(Date.now()-lastScrollCapture.current))
      scrollCaptureTimer.current=setTimeout(()=>{
        scrollCaptureTimer.current=null;const value=pendingScroll.current
        if(!value)return
        lastScrollCapture.current=Date.now()
        props.screenState?.set(`v2:${value.root}:position:${value.volume}:${value.number}`,value.top)
        props.capturePosition?.(`${value.volume}-chapter-${String(value.number).padStart(4,'0')}`,lineAt(value.text,value.line).slice(0,120),value.line,{root:value.root,volume:value.volume})
      },wait)
    }
    const snapshotReady = !!workspace.snapshot
    const catalogue = workspace.snapshot?.catalogue?.chapters ?? []
    const job = workspace.snapshot?.job, running = job?.state === 'running'
    const chooseChapter = value => {
      const chapter=Number(value)
      setNumber(chapter);setStart(chapter)
      const candidate=!job?.proseDeleted&&job?.chapters.find(p=>p.number===chapter&&p.text&&!p.adopted),key=`v2:${props.root}:prose:${volume}:${chapter}`
      if(candidate&&!props.screenState?.get(key)?.dirty)props.screenState?.set(key,{text:candidate.text,version:candidate.version,jobId:job.id})
    }
    const latestBuffer=React.useRef(null);latestBuffer.current={key:bufferKey,draft}
    const saves=React.useRef(new Set()),failedSaves=React.useRef(new Map())
    const update = value => {
      const next={ ...(latestBuffer.current.draft ?? { version: current?.version }), text: value, dirty:true }
      latestBuffer.current={key:bufferKey,draft:next};setDraft(next)
    }
    async function save(adopt) {
      if(saves.current.has(bufferKey))return
      saves.current.add(bufferKey)
      const submitted=latestBuffer.current.key===bufferKey?latestBuffer.current.draft:draft
      const submittedText=submitted?.text??current?.text??''
      const payload=submitted?.jobId
        ?{action:'edit-draft',jobId:submitted.jobId,number,text:submittedText,expectedVersion:submitted.version}
        :{action:'save-prose',number,text:submittedText,adopt,expectedVersion:submitted?.version??current?.version}
      try {
        let acknowledged=false
        await workspace.write(payload,{onResult:result=>{
          if(!result?.ok)return
          const saved=submitted?.jobId?result.job?.chapters.find(c=>c.number===number):result.prose
          if(!saved)return
          acknowledged=true;failedSaves.current.delete(bufferKey)
          // Acknowledgments update the submitted buffer even after navigation,
          // but must never replace text entered while the request was pending.
          const latest=props.screenState?.get(bufferKey)??(latestBuffer.current.key===bufferKey?latestBuffer.current.draft:submitted)
          if(latest?.modelCommit!==submitted?.modelCommit || latest?.bufferEpoch!==submitted?.bufferEpoch)return
          const changed=latest?.text!==undefined&&latest.text!==submittedText
          const next={...latest,...(submitted?.jobId?{jobId:submitted.jobId}:{}),text:changed?latest.text:saved.text,version:saved.version,dirty:changed}
          if(latestBuffer.current.key===bufferKey)latestBuffer.current={key:bufferKey,draft:next}
          setDraft(next)
        }})
        if(!acknowledged)failedSaves.current.set(bufferKey,submittedText)
      }finally{saves.current.delete(bufferKey)}
    }
    React.useEffect(()=>{
      if(!draft?.dirty||!text.trim()||running||workspace.busy||validationOpen||composing.current||failedSaves.current.get(bufferKey)===text)return undefined
      const timer=setTimeout(()=>{if(!composing.current)void save(false)},1500)
      return()=>clearTimeout(timer)
    },[props.root,draft?.dirty,draft?.version,text,number,volume,running,workspace.busy,validationOpen,compositionEpoch])
    React.useLayoutEffect(()=>{if(!editor.current)return;const point=props.reading?.position,stored=props.screenState?.get(`v2:${props.root}:position:${volume}:${number}`);let offset=stored??0
      if(stored===undefined&&point?.project===props.root&&point.branch===volume&&point.chapterId===`${volume}-chapter-${String(number).padStart(4,'0')}`){const line=point.anchor?text.indexOf(point.anchor)>=0?text.slice(0,text.indexOf(point.anchor)).split('\n').length-1:-1:-1;offset=Math.max(0,line>=0?line:point.offset)*(props.reading.fontSize*props.reading.lineHeight)}
      editor.current.scrollTop=offset
    },[number,volume,current?.version])
    const previewSignature=JSON.stringify([number,start,count,length,instructions,...previewModel(props,model,'prose'),workspace.snapshot?.validationPolicy?.revision??0,characterIds])
    usePreviewValidity(workspace,previewSignature)
    const reading=props.reading??{fontSize:18,lineHeight:1.8,width:720}
    const chapterTitle=React.useMemo(()=>catalogue.find(c=>c.number===number)?.title,[catalogue,number])
    const [fontFamily,setFontFamily]=useStored(props,'proseFont','serif')
    const nextVolume=workspace.snapshot?.volumes?.find(v=>Number(v.id.split('-')[1])===Number(volume.split('-')[1])+1)
    const overviewVolumes=workspace.snapshot?.workflowOverview?.volumes??[]
    const nextVolumeUnlocked=!!nextVolume&&(!overviewVolumes.length||overviewVolumes.some(v=>v.id===nextVolume.id&&v.unlocked===true))
    const generationPanel=h('footer',{className:'dsw-v2-batch dsw-prose-generation'},h('h3',null,props.t('v2.generateChapters')),
      h('p',{className:'dsw-prose-batch-summary'},`${props.t('v2.chapter')} ${start}${count>1?` -${start+count-1}`:''} · ${length} ${props.t('v2.proseWordUnit')}`),
      h('details',{className:'dsw-prose-batch-options',open:true},h('summary',null,props.t('v2.batchRange')),
        h('div',{className:'dsw-v2-fields'},
          field(props.t,'v2.startChapter',h('input',{type:'number',min:1,max:catalogue.length||2000,value:start,onChange:e=>setStart(Number(e.target.value))})),
          field(props.t,'v2.batchCount',h('input',{id:'dsw-v2-count',type:'number',min:1,max:100,value:count,onChange:e=>setCount(Number(e.target.value))})),
          field(props.t,'v2.targetLength',h('input',{type:'number',min:100,max:20000,value:length,onChange:e=>setLength(Number(e.target.value))})))),
      h(ValidationPlan,{props,policy:workspace.snapshot?.validationPolicy??{rounds:1,authorFirst:false},count}),
      button(workspace.busy ? props.t('v2.loading') : props.t('v2.previewBatch'),()=>{ if(workspace.busy)return; void workspace.prepare({action:'start',kind:'prose',characterIds,start,count,targetLength:length,instructions,...(count===1&&current?.adopted?{regenerate:true}:{}),...model},previewSignature) },workspace.busy||running||!workspace.snapshot?.workflowGate?.preparationComplete,{id:'dsw-v2-generate',className:'dsw-button dsw-button-primary','aria-busy':workspace.busy}),
      workspace.reason?h('p',{role:'alert',className:'dsw-note dsw-note-danger dsw-prose-generation-error'},workspace.reason):null,
      button(props.t('v2.nextVolume'),()=>{if(nextVolume&&nextVolumeUnlocked){props.screenState?.set(`v2:${props.root}:volume:preparation`,nextVolume.id);props.screenState?.set(`v2:${props.root}:phase`,'P2');props.setScreen?.('author')}},!nextVolumeUnlocked),
      h('small',null,props.t('v2.batchHint')))
    const validationButton=button(h('svg',{viewBox:'0 0 24 24',width:18,height:18,fill:'none',stroke:'currentColor',strokeWidth:1.6,strokeLinecap:'round',strokeLinejoin:'round','aria-hidden':true},h('path',{d:'M8.94 4.61 10.26 2.15h3.48l1.32 2.46 2.68-.8 2.45 2.45-.8 2.68 2.46 1.32v3.48l-2.46 1.32.8 2.68-2.45 2.45-2.68-.8-1.32 2.46h-3.48l-1.32-2.46-2.68.8-2.45-2.45.8-2.68-2.46-1.32v-3.48l2.46-1.32-.8-2.68 2.45-2.45Z'}),h('circle',{cx:12,cy:12,r:3.2})),()=>setValidationOpen(true),!workspace.snapshot?.validationPolicy,{className:'dsw-button dsw-validation-gear','aria-label':props.t('v2.validationSettings'),'aria-haspopup':'dialog',title:props.t('v2.validationSettings')})
    return h('div', { className: 'dsw-v2-prose','data-focus':focused },
      validationOpen?h(ValidationSettings,{key:`${props.root}:${volume}:${number}`,props,workspace,count,volume,number,onClose:()=>setValidationOpen(false),onDeleted:()=>{searchTicket.current++;setHits([]);setSearchTruncated(false);setOperationReason('')}}):null,
      h('header',{className:'dsw-v3-hero dsw-prose-masthead'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},props.t('v2.proseWorkspace')),h('h2',null,props.t('v2.proseStudio')),h('p',null,props.t('v2.proseStudioHint'))),h('div',{className:'dsw-prose-header-actions'},h('span',{className:'dsw-prose-plan-count'},h('strong',null,String(catalogue.length)),props.t('v2.chapterPlans')),button(h(React.Fragment,null,h('svg',{viewBox:'0 0 24 24',width:17,height:17,fill:'none',stroke:'currentColor',strokeWidth:1.7,'aria-hidden':true},h('path',{d:focused?'M4 9h5V4m11 5h-5V4M4 15h5v5m11-5h-5v5':'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5'})),props.t(focused?'v2.exitProseFocus':'v2.proseFocus')),()=>setFocused(!focused),false,{className:'dsw-button dsw-prose-focus-toggle','aria-label':props.t(focused?'v2.exitProseFocus':'v2.proseFocus'),'aria-pressed':focused}),validationButton)),
      h(Status, { workspace }),h(WorkflowGate,{props,workspace,prose:true}),
      operationReason?h('p',{role:'alert',className:'dsw-note dsw-note-danger'},operationReason):null,
      (workspace.snapshot?.transactions??[]).filter(t=>t.status!=='completed').map(t=>h('div',{key:t.id,role:'alert'},`${t.chapterId} · ${t.reason||t.status}`,button(props.t('v2.recover'),()=>workspace.write({action:'recover',transactionId:t.id}),workspace.busy))),
      h('div', { className: 'dsw-v2-actions dsw-prose-toolbar' }, h(Volume, { props, workspace }),
        h('div',{className:'dsw-prose-chapter-picker'},h(ScopePicker,{props,value:String(number),items:catalogue.map(c=>({id:String(c.number),title:`${c.number} · ${c.title}`})),onChange:chooseChapter,label:'v2.chapterDirectory'})),
        field(props.t, 'v2.searchProse', h('input', { type:'search',value: query,placeholder:props.t('v2.proseSearchHint'), onChange: e => setQuery(e.target.value) })),
        button(props.t('v2.search'), () => operation(async()=>{const ticket=++searchTicket.current;const r=await props.data.workflowRead(props.root,{search:query});if(ticket!==searchTicket.current)return;if(!r?.ok)throw Error(r?.reason||props.t('v2.operationFailed'));setHits(r.searchHits??[]);setSearchTruncated(!!r.searchTruncated)}), !query)),
      searchTruncated?h('p',{role:'status'},props.t('v2.searchTruncated')):null,
      hits.length ? h('div', { className: 'dsw-v2-actions' }, hits.map((hit, i) => button(`${props.t(`v2.searchKind.${hit.kind}`)} · ${hit.volume} / ${hit.number} · ${hit.version?.slice(0,8)} · ${hit.snippet}`,async()=>{
        workspace.setVolume(hit.volume);props.screenState?.set(`v2:${props.root}:chapter:${hit.volume}`,hit.number);props.screenState?.set(`v2:${props.root}:batchStart:${hit.volume}`,hit.number)
        if(hit.jobId)await operation(async()=>{const r=await props.data.workflowRead(props.root,{volume:hit.volume,jobId:hit.jobId});if(!r?.ok)throw Error(r?.reason||props.t('v2.operationFailed'));const c=r.job?.chapters.find(c=>c.number===hit.number),key=`v2:${props.root}:prose:${hit.volume}:${hit.number}`;if(c&&!r.job.proseDeleted&&!props.screenState?.get(key)?.dirty)props.screenState?.set(key,{text:c.text,version:c.version,jobId:hit.jobId})})
        editor.current?.focus()
      }, false, { key: i }))) : null,
      h('div', { className: 'dsw-v2-prose-grid' },
        h('nav', { className: 'dsw-v2-directory', 'aria-label': props.t('v2.chapterDirectory') },
          h('h3',null,props.t('v2.chapterDirectory')),
          !snapshotReady?h('div',{className:'dsw-directory-loading',role:'status'},props.t('v2.loading')):null,
          snapshotReady?catalogue.map(c => h(React.Fragment, { key: c.id }, (c.number - 1) % 15 === 0 ? h('h4', null, `${props.t('v2.unit')} ${Math.ceil(c.number / 15)}`) : null,
            button(h(React.Fragment,null,h('span',{className:'dsw-prose-chapter-number'},String(c.number).padStart(2,'0')),h('span',{className:'dsw-prose-chapter-name'},h('strong',null,c.title),h('small',null,props.t(workspace.snapshot?.prose?.some(p=>p.volume===volume&&p.number===c.number&&p.adopted)?'v2.adopted':job?.chapters.some(p=>p.number===c.number&&p.text)?'v2.draft':'v2.planned')))), () => chooseChapter(c.number), false,
              { 'data-chapter': c.number, title: c.title, 'aria-current': number === c.number ? 'page' : undefined }))):null,
          snapshotReady&&!catalogue.length?h('div',{className:'dsw-directory-empty'},h('p',null,props.t('v2.proseNoPlans')),button(props.t('v2.prepareVolume'),()=>{props.screenState?.set(`v2:${props.root}:volume:preparation`,volume);props.screenState?.set(`v2:${props.root}:phase`,'P6');props.setScreen?.('author')})):null),
        h('main', { className: 'dsw-v2-editor dsw-prose-document' },
          h('header',{className:'dsw-prose-document-head'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},`${props.t('v2.chapter')} ${number}`),h('h3', null, chapterTitle||props.t('v2.proseUntitled'))),h('span',{className:'dsw-v2-tag'},props.t(current?.adopted?'v2.adopted':'v2.draft'))),
          h('details',{className:'dsw-prose-reading-options'},h('summary',null,props.t('v2.readingSettings')),h('div',{className:'dsw-v2-fields'},
            field(props.t,'v2.fontSize',h('input',{type:'range',min:14,max:24,value:reading.fontSize,onChange:e=>props.setReading?.({...reading,fontSize:Number(e.target.value)})})),
            field(props.t,'v2.lineHeight',h('input',{type:'range',min:1.4,max:2.4,step:.1,value:reading.lineHeight,onChange:e=>props.setReading?.({...reading,lineHeight:Number(e.target.value)})})),
            field(props.t,'v2.fontFamily',h('select',{value:fontFamily,onChange:e=>setFontFamily(e.target.value)},h('option',{value:'serif'},props.t('v2.serif')),h('option',{value:'sans-serif'},props.t('v2.sans')))))),
          current?.responseRejected ? h('p', {className:'dsw-note dsw-note-danger',role:'alert'},current.rejection.reason) : current?.needsReview ? h('p', { role: 'status' }, props.t('v2.needsReviewHint')) : null,
          field(props.t, 'v2.proseText', h('textarea', { ref: editor, id: 'dsw-v2-prose-editor', className: 'dsw-v2-prose-text', value: text,placeholder:props.t('v2.prosePlaceholder'),
            style:{fontSize:`${reading.fontSize}px`,lineHeight:String(reading.lineHeight),fontFamily,maxWidth:`${reading.width}px`},
            onCompositionStart:()=>{composing.current=true},onCompositionEnd:e=>{composing.current=false;update(e.target.value);setCompositionEpoch(previous=>previous+1)},
            onChange: e => update(e.target.value), onScroll: e => captureEditorScroll(e.target.scrollTop),
            onKeyDown: e => { if ((e.ctrlKey || e.metaKey) && e.key === 's' && !e.isComposing) { e.preventDefault(); void save(false) } } })),
          h('div', { className: 'dsw-v2-actions dsw-prose-savebar' }, h('small', null, `${visibleCharacters} ${props.t('v2.visibleCharacters')}`),
            h('small',{role:'status'},props.t(draft?.dirty?'v2.unsaved':'v2.draftSaved')),
            button(props.t('v2.saveDraft'), () => save(false), workspace.busy || !text.trim()),
            button(props.t('v2.recheck'),()=>draft?.jobId?workspace.write({action:'recheck',jobId:draft.jobId,number}):workspace.write({action:'check-prose',number,targetLength:length,instructions,characterIds,expectedVersion:draft?.version??current?.version,...model}),workspace.busy||running||draft?.dirty||!text.trim(),{title:`${props.t('v2.validationManualCalls')} ${workspace.snapshot?.validationPolicy?.rounds??1}`}),
            button(props.t('v2.adoptProse'), () => save(true), workspace.busy || !text.trim() || !!draft?.jobId,{className:'dsw-button dsw-button-primary'})),
          h('details', null, h('summary', null, props.t('v2.versions')), [...(current?.history ?? []),...(workspace.snapshot?.bufferHistory??[]),...(props.screenState?.get(`v2:${props.root}:bufferHistory:${volume}:${number}`)??[]).filter(v=>!(workspace.snapshot?.bufferHistory??[]).some(h=>h.commitId===v.commitId))].map((v, i) => button(`${i + 1} · ${v.version?.slice(0, 8)??'—'}`, () => update(v.text), false, { key: i })))),
        h('aside', { className: 'dsw-v2-side dsw-prose-tools' },
          h('div',{className:'dsw-prose-tools-head'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},props.t('v2.writingAssistant')),h('h3',null,props.t('v2.writingControls')))),
          h('details',{className:'dsw-prose-models'},h('summary',null,props.t('v2.generationModel')),h(Models, { props, taskType:'prose', onChange: setModel })),
          h('details',{className:'dsw-prose-characters'},h('summary',null,props.t('v2.relevantCharacters')),h('p',{className:'dsw-muted'},props.t('v2.relevantCharactersHint')),relevantCharacters.map(c=>h('label',{key:c.id},h('input',{type:'checkbox',checked:characterIds.includes(c.characterId),onChange:e=>setCharacterIds(e.target.checked?[...new Set([...characterIds,c.characterId])]:characterIds.filter(id=>id!==c.characterId))}),c.title))),
          field(props.t, 'v2.instructions', h('textarea', { value: instructions,placeholder:props.t('v2.proseInstructionsHint'), onChange: e => setInstructions(e.target.value) })),
          generationPanel,
          h('details',{className:'dsw-prose-revision'},h('summary',null,props.t('v2.reviseChapter')),button(props.t('v2.modifySelection'), () => {
            const e = editor.current, selected = e ? text.slice(e.selectionStart, e.selectionEnd) : ''
            if (selected) void workspace.write({ action: 'start', kind: 'prose', characterIds, start: number, count: 1, regenerate: true, instructions,
              selection: { text, from: e.selectionStart, to: e.selectionEnd, sourceVersion: draft?.version ?? current?.version }, ...model })
          }, running || workspace.busy || !text.trim()),
          button(props.t('v2.rewriteChapter'), () => workspace.write({ action: 'start', kind: 'prose', characterIds, start: number, count: 1, regenerate: true,
            targetLength: length, instructions,rewriteText:text,sourceVersion:draft?.version??current?.version, ...model }), running || workspace.busy || !text.trim())),
        ),
      ),
      h(PreparedPreview,{props,workspace}),
      h('section',{className:'dsw-prose-results'},h(Job, { props, workspace, prose: true })),
      h('section',{className:'dsw-prose-followup'},h(UnitMemories,{props,workspace,model}),h(CharacterFacts,{props,workspace}),
        h('details',{className:'dsw-v3-preparation'},h('summary',null,props.t('v2.closeVolume')),h('p',{className:'dsw-muted'},props.t('v2.closeVolumeHint')),h('p',null,workspace.snapshot?.closures?.[volume]?`${props.t(workspace.snapshot.closures[volume].needsReview?'v2.needsReview':'v2.closedVolume')} · ${workspace.snapshot.closures[volume].through}`:props.t('v2.unclosedVolume')),button(props.t('v2.closeVolume'),()=>workspace.write({action:'character-close-volume',through:number}),workspace.busy||running||draft?.dirty||!current?.adopted))),
    )
  }

  function Dashboard(props) {
    const workspace=useWorkspace(props,{independent:true,libraryKey:'dashboard',watchAllJobs:true,overview:true}), snapshot=workspace.snapshot
    if(!props.root)return h(MainScreen,props)
    const t=props.t,rawVolumes=snapshot?.volumes??[],overview=new Map((snapshot?.workflowOverview?.volumes??[]).map(v=>[v.id,v])),volumes=rawVolumes.map(v=>({...v,disabled:overview.size?overview.get(v.id)?.unlocked===false:false})),cards=snapshot?.cards??[],jobs=snapshot?.jobs??[]
    const current=volumes.find(v=>v.id===workspace.volume)??volumes[0]
    const adoptedFor=volume=>new Set((snapshot?.adoptedProse??snapshot?.prose??[]).filter(p=>p.volume===volume.id&&p.adopted&&Number.isInteger(p.number)&&p.number>=1&&p.number<=volume.chapterCount).map(p=>p.number))
    const total=volumes.reduce((sum,v)=>sum+v.chapterCount,0),written=volumes.reduce((sum,v)=>sum+adoptedFor(v).size,0)
    const adopted=current?adoptedFor(current):new Set(),next=current?Array.from({length:current.chapterCount},(_,i)=>i+1).find(number=>!adopted.has(number)):undefined
    const pending=jobs.filter(j=>['failed','paused','interrupted'].includes(j.state)),recent=jobs.slice(-3).reverse()
    const characters=cards.filter(c=>c.type==='character'),world=cards.filter(c=>c.type==='world')
    const currentCards=cards.filter(c=>c.volume===current?.id),roles=currentCards.filter(c=>c.type==='character')
    const chapterPlans=new Set(currentCards.flatMap(c=>c.type==='chapter-collection'?(c.chapters??[]).filter(chapter=>chapter.content?.trim()).map(chapter=>chapter.number):c.type==='chapter'&&c.content?.trim()?[c.number]:[]))
    const title=props.binding?.title||props.root.split(/[\\/]/).filter(Boolean).at(-1)||t('v2.workOverview')
    function openPreparation(volume=current?.id){if(!volume)return;props.screenState?.set(`v2:${props.root}:volume:preparation`,volume);props.setVolume?.(volume);props.setScreen?.('author')}
    function openProse(){if(!current)return;const number=next??current.chapterCount;props.screenState?.set(`v2:${props.root}:volume:prose`,current.id);props.screenState?.set(`v2:${props.root}:chapter:${current.id}`,number);props.screenState?.set(`v2:${props.root}:batchStart:${current.id}`,number);props.setVolume?.(current.id);props.setScreen?.('prose')}
    function openCharacters(){if(!current)return;props.screenState?.set(`v2:${props.root}:charactersJump`,current.id);props.setScreen?.('characters')}
    function openJob(job){const kind=job.kind==='prose'?'prose':'preparation';props.screenState?.set(`v2:${props.root}:volume:${kind}`,job.volume);props.screenState?.set(`v2:${props.root}:job:${kind}:${kind==='preparation'?job.phase:''}:${kind==='preparation'&&PREPARATION_BLUEPRINTS[job.phase]?'global':job.volume}`,job.id);if(kind==='preparation')props.screenState?.set(`v2:${props.root}:phase`,job.phase);else{const number=job.firstChapter??job.chapters?.[0]?.number??1;props.screenState?.set(`v2:${props.root}:chapter:${job.volume}`,number);props.screenState?.set(`v2:${props.root}:batchStart:${job.volume}`,number)}props.setVolume?.(job.volume);props.setScreen?.(kind==='prose'?'prose':'author')}
    const metric=(value,label,note)=>h('article',{className:'dsw-home-metric',key:label},h('small',null,t(label)),h('strong',null,snapshot?String(value):'—'),h('span',null,note))
    const pct=current?Math.round(adopted.size/current.chapterCount*100):0
    return h('section',{className:'dsw-home'},
      h('header',{className:'dsw-v3-hero dsw-home-hero'},h('div',null,h('span',{className:'dsw-v3-eyebrow'},t('v2.homeStudio')),h('h2',null,title),h('p',null,t('v2.homeHint'))),button(t('v2.refreshOverview'),()=>workspace.refresh(),workspace.busy,{className:'dsw-button dsw-home-refresh'})),
      h(Status,{workspace}),
      h('div',{className:'dsw-home-metrics'},metric(written,'v2.adoptedChapters',`${t('v2.plannedChapters')} · ${snapshot?total:'—'}`),metric(characters.length,'v2.characterArchives',t('v2.byVolume')),metric(world.length,'v2.worldEntries',t('v2.worldEntryHint')),metric(pending.length,'v2.pendingTasks',t('v2.pendingTaskHint'))),
      h(ScopePicker,{props,value:current?.id??'',items:volumes,onChange:value=>{if(!volumes.find(v=>v.id===value)?.disabled)workspace.setVolume(value)},label:'v2.bookVolumes'}),
      h('div',{className:'dsw-v3-library dsw-home-library'},
        h('nav',{className:'dsw-v3-volumes dsw-home-volumes','aria-label':t('v2.bookVolumes')},h('h3',null,t('v2.bookVolumes')),volumes.map((v,index)=>h('button',{type:'button',className:'dsw-button',key:v.id,disabled:v.disabled,'aria-current':current?.id===v.id?'page':undefined,onClick:()=>{if(!v.disabled)workspace.setVolume(v.id)}},h('span',{className:'dsw-v3-volume-number'},String(index+1).padStart(2,'0')),h('span',null,v.title),h('small',null,`${adoptedFor(v).size}/${v.chapterCount}`))),!snapshot?h('p',{className:'dsw-muted'},t('v2.loading')):null),
        h('div',{className:'dsw-home-content'},
          current?h('section',{className:'dsw-v4-panel dsw-home-current'},h('div',{className:'dsw-v2-section-head'},h('div',null,h('small',{className:'dsw-v3-eyebrow'},t('v2.currentVolume')),h('h3',null,current.title)),h('span',{className:'dsw-v2-tag'},t(next===undefined?'v2.volumeWritten':adopted.size?'v2.writingInProgress':'v2.preparingVolume'))),
            h('div',{className:'dsw-home-progress-head'},h('p',null,h('strong',null,String(adopted.size)),` / ${current.chapterCount} · ${t('v2.adopted')}`),h('span',null,`${pct}%`)),h('progress',{className:'dsw-home-progress',max:current.chapterCount,value:adopted.size,'aria-label':`${current.title} · ${t('v2.adoptedChapters')}`}),
            h('div',{className:'dsw-home-next'},h('small',null,t(next===undefined?'v2.volumeWritten':'v2.nextWriting')),h('h4',null,next===undefined?t('v2.volumeWrittenHint'):`${t('v2.chapter')} ${next}`),h('p',null,t('v2.nextWritingHint'))),
            h('div',{className:'dsw-v2-tags'},h('span',{className:'dsw-v2-tag'},`${roles.length} · ${t('v2.volumeCharacters')}`),h('span',{className:'dsw-v2-tag'},`${chapterPlans.size} · ${t('v2.chapterPlans')}`)),
            h('div',{className:'dsw-v2-actions dsw-home-primary-actions'},button(t(next===undefined?'v2.viewVolumeProse':'v2.continueWriting'),openProse,workspace.busy,{className:'dsw-button dsw-button-primary'}),button(t('v2.prepareVolume'),()=>openPreparation(),workspace.busy),button(t('v2.viewVolumeCharacters'),openCharacters,workspace.busy))):snapshot?h('section',{className:'dsw-v2-empty'},t('v2.noVolumes'),button(t('v2.openSettings'),()=>props.setScreen?.('settings'))):null,
          h('div',{className:'dsw-home-bottom'},
            h('section',{className:'dsw-v4-panel'},h('div',{className:'dsw-v2-section-head'},h('h3',null,t('v2.recentTasks')),h('span',{className:'dsw-v2-tag'},String(recent.length))),recent.length?h('div',{className:'dsw-home-tasks'},recent.map(job=>h('article',{className:'dsw-home-task',key:job.id,'data-state':job.state},h('div',{className:'dsw-v2-section-head'},h('strong',null,job.kind==='preparation'?`${job.phase} · ${t(`v2.${job.phase}`)}`:t('v2.proseTask')),h('span',{className:'dsw-v2-tag'},t(`v2.state.${job.state}`))),h('small',{className:'dsw-muted'},volumes.find(v=>v.id===job.volume)?.title??job.volume),job.reason?h('p',null,job.reason):null,button(t('v2.viewTask'),()=>openJob(job),workspace.busy)))):h('p',{className:'dsw-muted'},t(snapshot?'v2.noRecentTasks':'v2.loading'))),
            h('section',{className:'dsw-v4-panel'},h('h3',null,t('v2.storyDesk')),h('p',{className:'dsw-muted'},t('v2.storyDeskHint')),h('div',{className:'dsw-home-shortcuts'},[['settings','v2.workSettings','v2.deskSettingsHint'],['worldbook','v2.worldEntries','v2.deskWorldHint'],['preferences','v2.machineSettings','v2.deskPreferencesHint']].map(([screen,label,hint])=>button(h(React.Fragment,null,h('strong',null,t(label)),h('small',null,t(hint)),h('span',{'aria-hidden':true},'↗')),()=>props.setScreen?.(screen),false,{key:screen,className:'dsw-button dsw-home-shortcut'}))))))),
      h('details',{className:'dsw-v4-panel dsw-home-management'},h('summary',null,t('v2.projectManagement')),h(MainScreen,props)))
  }
  return { Dashboard, Preparation, Settings, Characters, Worldbook, Prose, ComfySettings, ResultAudit }
}

