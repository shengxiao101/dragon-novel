import {readFileSync} from 'node:fs'
import {basename} from 'node:path'
import {createWorkflowService} from '../host/workflow-v2-service.js'
import {assertProseAllowed,workflowError} from '../host/volume-workflow-state.js'
import {createPromptSnapshot,compilePrompt,taskDescriptor} from '../host/unified-prompt-builder.js'
import {builtinWorkflowRevision} from '../host/workflow-v2-model.js'
import {workflowWorldbookScope} from '../host/workflow-worldbook-scope.js'
import {resolveBoundBooks} from '../host/worldbook-binding.js'
import {loadWorldbookSettings} from '../host/worldbook-settings.js'
import {loadWorldbookState,worldbookStateFingerprint} from '../host/worldbook-state.js'
import {refreshDerivedEntries} from '../host/worldbook-editor.js'
import {resolveBookReferences} from '../compat/worldbook-import.js'
import {createRevision} from '../compat/preset-revision.js'
import {buildMacroEnvironment} from '../compat/preset-compile.js'
import {placeActivatedEntries} from '../host/compilation-service.js'
import {characterFilterSnapshotDescriptor} from '../host/character-identity.js'
import {resolveGenerationCharacterIdentity} from '../host/generation-worldbook.js'
import {resolvePresetLogitBias} from '../host/preset-editor.js'
import {defaultPresetsDir,findPresetFile} from './preset-adapter.js'
import {GenerationRequest} from './model-adapter.js'
import {requestPovIds} from './chapter-design.js'
import {validateContextRequest} from './contracts.js'
import {Tokenizer} from './tokenizer.js'
import {formatTextPrompt,validateTextTemplate} from './text-completion.js'
import {sha256Text} from '../lib/hashing.js'
import {canonicalJson} from '../lib/json.js'
import {connectionInputBudget} from '../host/unified-context-budget.js'

export const RUNTIME_CONTEXT_REVISION='unified-runtime-volume-5'

function sourceAuditMetadata(contextAudit){
  if(!contextAudit.sources)return contextAudit
  const lists=new Set(['global','world','volume','memories','previousProse','currentProse','branchProse'])
  return {...contextAudit,sources:Object.fromEntries(Object.entries(contextAudit.sources).map(([key,value])=>[key,lists.has(key)&&Array.isArray(value)?value.map(source=>{
    const {content,...metadata}=source
    return {...metadata,characterCount:[...String(content??'')].length,contentHash:sha256Text(String(content??''))}
  }):value]))}
}

/** Source observation has no macro expansion or world-book activation. */
function collectDraftScope(root,options={}) {
  validateContextRequest(options.request)
  const service=createWorkflowService()
  let snapshot
  try{snapshot=service.readContextSnapshot(root)}finally{service.dispose()}
  const {project,runtime}=snapshot,request=options.request??{},design=options.chapterDesign??{}
  const volume=request.volume??project.volumes[0]?.id,number=request.chapter??design.chapter
  const input={root,kind:'prose',volume,number,mode:options.mode??'generate',targetLength:design.target_length??2500,
    instructions:[request.objective??'',options.instructions??''].filter(Boolean).join('\n\n'),
    dynamicPayload:{chapterDesign:design,...(options.revisionRequest?{revisionRequest:options.revisionRequest}:{})},
    characterId:design.character_id,characterName:design.character_name,characterKey:design.character_key,
    characterIds:[...requestPovIds(request),...(Array.isArray(request.cast)?request.cast:[]).map(c=>typeof c==='string'?c:c?.id).filter(Boolean)],
    taskBooks:design.worldbooks,continuation:options.continuation,rewriteSource:options.rewriteSource,
    contractId:'prose-v1',
    branchProse:options.branchProse??[]}
  input.task=taskDescriptor({kind:'prose',volume,number,mode:input.mode,instructions:input.instructions,
    targetLength:input.targetLength,contractId:'prose-v1'})
  const context=compilePrompt(createPromptSnapshot(input,{...snapshot,
    generalGenerationRules:typeof options.connectionSnapshot?.generalGenerationRules==='string'?options.connectionSnapshot.generalGenerationRules:undefined,
    skills:Array.isArray(options.connectionSnapshot?.skills)?options.connectionSnapshot.skills:undefined}))
  // `compileUnifiedRequest` enriches block source metadata with activated
  // world-book entries. The observation descriptor is a frozen source
  // identity and must not share those mutable maps, or a preview would record
  // one set of dependencies while the send-time observation sees another.
  const descriptor={compilerRevision:RUNTIME_CONTEXT_REVISION,volume,chapter:number,contextHash:context.snapshotHash,
    scale:structuredClone(project.scale??null),dependencies:context.blocks.map(b=>[b.id,structuredClone(b.sourceVersions??{}),b.contentHash]),
    target:runtime.prose.find(p=>p.volume===volume&&p.number===number)?((p)=>({id:p.id,version:p.version,sourcePath:p.sourcePath,fileHash:p.fileHash,sourceMissing:p.sourceMissing??false}))(runtime.prose.find(p=>p.volume===volume&&p.number===number)):null}
  return {project,runtime,input,context,descriptor,roleScope:workflowWorldbookScope(input,project.cards)}
}

export function observeUnifiedDraft(root,options={}) {
  const scope=collectDraftScope(root,options)
  assertProseAllowed(scope.project,scope.runtime,{volume:scope.input.volume})
  return scope
}

/** Strict compatibility shares authoritative sources; only message placement differs. */
export function strictPacketFromScope(scope,request={}) {
  const sources=scope.context.sources,texts=list=>list.map(c=>({id:c.id,text:c.content,kind:c.type??'note'}))
  return {version:1,chapter:scope.input.number,volume:scope.input.volume,contract:{pov:request.pov??[],objective:request.objective??'',location:request.location??null},
    canon:texts([...sources.global,...sources.world,...sources.volume]),truth:[],current_state:texts(sources.memories),knowledge:{knows:[],does_not_know:[]},active_threads:[],
    recent_continuity:texts([...sources.previousProse,...sources.currentProse]),recent_prose:[...sources.previousProse,...sources.currentProse].map(p=>p.content),
    retrieved_context:[],constraints:[scope.context.blocks.find(b=>b.id==='preset').content],budget:{allocated:0,used:0,truncated:false},contextWarnings:sources.warnings}
}

function configuration(root,options,scope,{refresh=true}={}) {
  const {input,project,roleScope}=scope,design=options.chapterDesign??{},presetName=design.preset
  const requested=typeof presetName==='string'&&!!presetName.trim()
  const file=requested?findPresetFile(options.presetsDir??defaultPresetsDir(root),presetName):null
  if(requested&&!file)throw workflowError('PRESET_REQUIRED_UNAVAILABLE','指定预设不可用，请重新选择')
  const raw=file?readFileSync(file,'utf8').replace(/^\uFEFF/,''):null
  const revision=file?createRevision({sourceName:basename(file),rawText:raw}):builtinWorkflowRevision()
  const source=raw?JSON.parse(raw):{}
  if(options.protocol!=='text-completion'&&(source.story_string!==undefined||source.input_sequence!==undefined))throw workflowError('ADAPTER_PROTOCOL_UNSUPPORTED','所选文本模板需要文本补全协议')
  let template=validateTextTemplate(options.textTemplate??{})
  if(options.protocol==='text-completion'&&(source.story_string!==undefined||source.input_sequence!==undefined)) {
    if(source.enabled===false)throw workflowError('TEXT_TEMPLATE_DISABLED','选定文本模板已禁用')
    template=validateTextTemplate(Object.fromEntries(Object.entries(source).filter(([key])=>!['name','enabled'].includes(key))))
  }
  const binding=resolveBoundBooks({root,volume:input.volume,characterId:roleScope.characterId,
    characterName:roleScope.characterName,characterNames:roleScope.characterNames,taskBooks:input.taskBooks})
  if(binding.missing.length)throw workflowError('WORLD_BOOK_REQUIRED_UNAVAILABLE','绑定世界书已不存在')
  const references=binding.books.map(book=>{
    if(!refresh)return book
    const refreshed=refreshDerivedEntries(root,book.bookId)
    if(!refreshed.ok||refreshed.failures.length)throw workflowError('WORLD_BOOK_DERIVED_REFRESH_FAILED','派生世界书刷新失败')
    return {...book,revision:refreshed.revision}
  })
  const resolved=resolveBookReferences(root,references)
  if(resolved.failures.length)throw workflowError('WORLD_BOOK_REQUIRED_UNAVAILABLE',resolved.failures.map(f=>f.reason).join('；'))
  const exclusions=[]
  const books=resolved.books.map(book=>({...book,entries:book.entries.filter(entry=>{
    const card=project.cards.find(c=>c.type==='world'&&c.sourcePath===entry.derived?.objectPath)
    if(card)exclusions.push({bookId:book.bookId,uid:entry.uid,cardId:card.id,reason:'canonical-work-entry-in-block-3'})
    return !card
  })}))
  // Novel generation advances the world-book clock per adopted chapter.  The
  // default loader is intentionally Tavern-compatible (`chat_message`), so a
  // caller that omits the explicit unit would compile against a different
  // state than the send/adoption path and every frozen result would look stale.
  const settings=loadWorldbookSettings(root).settings,state=options.worldbookState??loadWorldbookState(root,{unit:'adopted_chapter_step'}).state
  return {revision,template,books,binding,settings,state,exclusions,presetEnabled:requested,
    preset:{file:file??'',name:presetName??'',digest:raw?sha256Text(raw):'',biasDigest:''},
    worldbook:resolved.books.length?{books:resolved.books.map(b=>({bookId:b.bookId,rawHash:b.rawHash})),settings}:null}
}

function snapshotInputsFor(root,options,scope,config) {
  if(config.presetEnabled&&options.presetBinding?.presetId&&options.capabilities?.supported?.includes('logit_bias')){
    const bias=resolvePresetLogitBias(root,{id:options.presetBinding.presetId,revision:options.presetBinding.revision})
    if(!bias.ok)throw workflowError(bias.code,bias.reason)
    config.preset.biasDigest=bias.digest
  }
  return {request:options.request,chapterDesign:options.chapterDesign,promptMode:options.promptMode??'cache-first',budgetTokens:connectionInputBudget(options,options.connectionSnapshot),
    model:options.model,tokenizer:options.tokenizer,protocol:options.protocol??'chat-completion',textTemplate:validateTextTemplate(options.textTemplate??{}),
    ...(options.connectionSnapshot?{connectionSnapshot:options.connectionSnapshot}:{}),preset:config.presetEnabled?config.preset:null,worldbook:config.worldbook,
    characterFilter:characterFilterSnapshotDescriptor(resolveGenerationCharacterIdentity({root,chapterDesign:options.chapterDesign,characterVolume:scope.input.volume})),
    unifiedSources:scope.descriptor,worldbookState:worldbookStateFingerprint(config.state)}
}

export function observeUnifiedDraftInputs(root,options={}) {
  const scope=observeUnifiedDraft(root,options)
  return snapshotInputsFor(root,options,scope,configuration(root,options,scope,{refresh:false}))
}

export function compileUnifiedDraftRequest(root,options={}) {
  const scope=collectDraftScope(root,options),config=configuration(root,options,scope)
  // Keep the normal production lock for requests that have no earlier source
  // error.  This preserves the existing contract while allowing world-book
  // diagnostics to remain actionable when both conditions are present.
  assertProseAllowed(scope.project,scope.runtime,{volume:scope.input.volume})
  const connection=options.connectionSnapshot??{},declaredReserve=options.outputLimit??connection.outputReserve??2500
  const presetReserve=Number(config.revision.normalized?.openai_max_tokens)
  const reserve=Number.isFinite(presetReserve)&&presetReserve>0?Math.min(declaredReserve,presetReserve):declaredReserve
  if(!Number.isInteger(reserve)||reserve<1)throw workflowError('OUTPUT_LIMIT_INVALID','输出预留必须是正整数')
  const requestedBudget=connectionInputBudget(options,options.connectionSnapshot)
  const declaredLimit=connection.contextLimit??options.capabilities?.contextLimit
  const contextLimit=Number.isFinite(declaredLimit)?declaredLimit:requestedBudget>0?requestedBudget+reserve:null
  if(!Number.isFinite(contextLimit)||contextLimit<=reserve)throw workflowError('CONTEXT_LIMIT_REQUIRED','请配置模型上下文容量或明确请求预算')
  const profile={model:options.model,contextLimit,outputReserve:reserve,capabilities:options.capabilities,
    // Session API applies the leading-system layout immediately before dispatch.
    // Compile it here as well so preview artifacts freeze the exact message list
    // that the session adapter will send, instead of freezing a pre-layout list.
    ...(options.connectionSnapshot?.source ? {source: options.connectionSnapshot.source} : {}),
    protocol:options.protocol??'chat-completion',textTemplate:config.template,presetEnabled:config.presetEnabled}
  const {input,context,roleScope}=scope
  // Author requirements are rendered once in block ⑩. Do not mirror them
  // through Tavern's scenario/history macros, otherwise the request has two
  // task channels and the stable prefix changes unexpectedly.
  const environment=buildMacroEnvironment({author:'作者',persona:{name:'作者',description:'小说作者'},focusCharacter:roleScope.focusCharacter,
    scene:'',recentMessages:[],randomSeed:options.generationSeed??0,time:options.generationTime??new Date().toISOString()})
  const placementStrategy=options.promptMode==='strict'?'strict':'cache-first'
  const taskContract=context.taskContract
  const compiled=compilePrompt(context,{revision:config.revision,environment,profile,outputLimit:reserve,
    fixedBookIds:new Set(config.binding.sources.filter(s=>s.scopes.includes('project')).map(s=>s.bookId)),canonicalExclusions:config.exclusions,placementStrategy,
    worldbook:{root,books:config.books,state:config.state,settings:config.settings,budget:{maxContext:contextLimit},context:{
      chapterTask:input.instructions,recentSegments:[...context.sources.previousProse,...context.sources.currentProse].map(p=>p.content),
      confirmedFacts:context.sources.memories.map(c=>c.content),sceneCharacters:roleScope.sceneCharacters,characterName:roleScope.characterName,
      characterKey:input.characterKey,pov:options.chapterDesign?.pov,volumeId:input.volume}}})
  if(!compiled.ok)throw workflowError(compiled.code,compiled.reason)
  const {wire,contextAudit}=compiled,counter=options.tokenizer instanceof Tokenizer?options.tokenizer:new Tokenizer(options.tokenizer)
  const count=wire.prompt!=null?counter.countTextInfo(wire.prompt,options.model):counter.countMessagesInfo(wire.messages,options.model)
  const budget=requestedBudget>0?Math.min(requestedBudget,contextLimit-reserve):contextLimit-reserve
  const blocked=count.tokens>budget
  Object.assign(contextAudit.promptAudit,{estimatedInputTokens:count.tokens,estimatedTotal:count.tokens+reserve,outputReserve:reserve,
    inputBudget:budget,remainingBudget:budget-count.tokens,withinLimit:!blocked,blocked,
    estimator:count.backend,exact:count.exact,warning:count.warning})
  if(blocked&&!options.retainOverBudget)throw workflowError('FINAL_PROMPT_OVER_BUDGET','完整必要资料超过上下文预算；请求未发送',[{estimatedTokens:count.tokens,inputBudget:budget}])
  let bias=null
  if(config.presetEnabled&&options.presetBinding?.presetId&&options.capabilities?.supported?.includes('logit_bias')) {
    bias=resolvePresetLogitBias(root,{id:options.presetBinding.presetId,revision:options.presetBinding.revision})
    if(!bias.ok)throw workflowError(bias.code,bias.reason)
    if(Object.keys(bias.logitBias).length)wire.logit_bias=bias.logitBias
    config.preset.biasDigest=bias.digest
  }
  const hash=sha256Text(canonicalJson(wire.prompt!=null?{model:wire.model,prompt:wire.prompt}:{model:wire.model,messages:wire.messages}))
  const envelope={messages:wire.messages,request_id:`REQ-${options.recordId??''}`,prompt_hash:hash,budget:{allocated:budget,used:count.tokens}}
  const entries=compiled.compiled.worldbook.entries??[],placed=placeActivatedEntries(entries)
  const worldbook={...compiled.compiled.worldbook,...placed,enabled:config.books.length>0,reason:'',binding:config.binding,
    characterFilter:null,report:{activationSettings:config.settings,stateFingerprint:worldbookStateFingerprint(config.state),
      timedEffectDiff:compiled.compiled.worldbook.timedEffectDiff,effectsStaged:false,outletUsage:contextAudit.worldbookTrace?.outletUsage}}
  const packet={version:3,chapter:input.number,volume:input.volume,taskContract:{id:taskContract.id,version:taskContract.version,kind:taskContract.kind},contract:{pov:options.request?.pov??[],objective:options.request?.objective??'',location:options.request?.location??null},
    // Compatibility projection for callers that still inspect packet.budget;
    // the authoritative budget remains contextAudit.promptAudit.
    budget:{allocated:budget,used:count.tokens,truncated:blocked},
    unifiedContext:{snapshotHash:contextAudit.snapshotHash,blocks:contextAudit.blocks},truncated:blocked}
  const metadata={request_id:envelope.request_id,protocol:profile.protocol,...(profile.protocol==='text-completion'?{textTemplate:config.template}:{})}
  const snapshotInputs=snapshotInputsFor(root,options,scope,config)
  return {packet,envelope,promptBundle:{report:{prompt_hash:hash,budget:envelope.budget,unifiedContext:sourceAuditMetadata(contextAudit)}},worldbook,presetEnabled:config.presetEnabled,
    presetResolution:{enabled:config.presetEnabled,preset_file:config.preset.file,preset_name:config.preset.name,digest:config.preset.digest,sampling:Object.fromEntries(Object.entries(wire).filter(([key])=>!['messages','prompt','model'].includes(key)))},presetPlan:null,
    generationRequest:new GenerationRequest({...wire,metadata}),generationMetadata:metadata,effectiveBudget:budget,snapshotInputs,
    messageTrace:wire.messages.map((m,index)=>({index,role:m.role,source:'unified-context',stability:'source',contentHash:sha256Text(m.content),estimatedTokens:counter.countTextInfo(m.content,options.model).tokens})),
    finalPromptDiagnostics:{promptMode:placementStrategy,placementReport:contextAudit.worldbookTrace?.placementReport??null,promptHash:hash,estimatedTokens:count.tokens,budgetTokens:budget,withinBudget:!blocked,messageCount:wire.messages.length,taskContract:{id:taskContract.id,version:taskContract.version,kind:taskContract.kind},
      tokenizer:{backend:count.backend,exact:count.exact,fallback:count.fallback,warning:count.warning},promptAudit:contextAudit.promptAudit,compiledContext:contextAudit.blocks},
    unifiedSources:scope.descriptor}
}
