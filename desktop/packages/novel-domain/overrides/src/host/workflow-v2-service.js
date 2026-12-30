import {parseStructuredModelOutput} from './structured-model-output.js'
import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createWorkflowStore, chapterIdentity } from './workflow-v2-store.js'
import { atomicWriteJson } from '../lib/fsx.js'
import { sha256Text } from '../lib/hashing.js'
import { writeTextAtomic } from '../runtime/serialization.js'
import { CancellationToken } from '../runtime/model-adapter.js'
import { isProviderRejectionText, responseRefusalCode, assertNotModelRefusal, projectModelFailure, projectStreamFailure } from '../runtime/model-failure.js'
import {projectRefusedProse,projectRefusedChapter} from './prose-refusal-projection.js'
import { parsePreparationCandidates } from './workflow-v2-candidates.js'
import { normalizeWorkflowReview } from './workflow-v2-review.js'
import { listCommittedChapters, parseFrontmatter } from './project-service.js'
import { loadWorldbookState, saveWorldbookState } from './worldbook-state.js'
import { applyTimedEffectDiff } from '../compat/worldbook-activate.js'
import { canonicalJson } from '../lib/json.js'
import { createPortraitService } from './workflow-v2-portraits.js'
import { createCharacterService } from './character-service.js'
import {preparationImpactReview} from './preparation-impact-review.js'
import {inspectGenerationPrompt} from './candidate-service.js'
import {CompilationArtifactStore} from './compilation-artifact.js'
import { characterText, characterState, CHARACTER_FIELDS } from './character-schema.js'
import { characterTransactions } from './character-transactions.js'
import { PREPARATION_BLUEPRINTS } from '../lib/preparation-blueprints.js'
import { normalizeChapterCount, planningCount } from '../lib/preparation-structure.js'
import { duplicateEntry,entryContentSignature } from '../lib/preparation-incremental.js'
import { preparationVariant, repeatedPreparation, repeatedPlanningCards, savedPreparationPlans, VARIANT_PHASES } from './preparation-variants.js'
import { getProjectWorkflow, assertPreparationAllowed, assertProseAllowed, preparationDependencies, preparationInputHash, preparationCardStale, phaseCards, workflowError, unitMemoryLength } from './volume-workflow-state.js'
import {createUnitMemoryService} from './unit-memory-service.js'
import {collectContextSources} from './unified-context-sources.js'
import {normalizeUsage,aggregateUsage} from './unified-context-budget.js'
import {inspectCompiledRequest,loadCompiledRequest} from './compiled-workflow-request.js'
import {taskDescriptor,createPromptSnapshot} from './unified-prompt-builder.js'
import { readProsePolicy, saveProsePolicy } from './prose-validation-policy.js'
import { runProseChapter, proseCallStats } from './prose-validation-pipeline.js'
import {proseLength,validationResponseError,usableBody} from './prose-validation-local.js'
import {selectRewriteSource} from '../../../../novel-contracts/prose-rewrite.mjs'
import {canRegenerateWithoutSource,prepareRegenerationWithoutSource} from './prose-rewrite-policy.js'
import {scheduledModelStream} from './model-stream-scheduling.js'
import { normalizeCard as normalizeTavernCard } from '../story-bible/character-cards-decode.js'
import { createWorkflowSqliteRepository, sqliteStorageEnabled } from './workflow-v2-sqlite.js'
import {createWorkflowJsonRepository,markWorkflowImmutable} from './workflow-v2-json.js'
import {createProseDeletion} from './prose-deletion.js'
import {preparationReport,PREPARATION_REPORT_RULES} from './preparation-report.js'
import {planPreparationReview,mergePreparationImprovement,preparationImprovementProtection} from './preparation-improvement.js'

export const PREPARATION_PHASES = Object.freeze([
  { id: 'P0', title: '创作方向', type: 'direction', global: true },
  { id: 'P1', title: '故事构想与主线', type: 'story', global: true },
  { id: 'P2', title: '角色与关系', type: 'character' },
  { id: 'P3', title: '世界条目', type: 'world' },
  { id: 'P4', title: '本卷卷纲', type: 'volume-outline' },
  { id: 'P5', title: '单元规划', type: 'unit' },
  { id: 'P6', title: '单元章节卡', type: 'chapter-collection' },
])
const runtimePath = '.novel-workshop/workflow-v2/runtime.json'
const empty = () => ({ revision: 0, jobs: [], prose: [], drafts: [], facts: [], transactions: [], conversations: {} })
const PREPARATION_INPUT_POLICY='adopted-sources-only-v1'
const retiredDiscussionPreview=preview=>preview?.kind==='preparation'&&['P2','P3'].includes(preview.phase)&&preview.preparationInputPolicy!==PREPARATION_INPUT_POLICY
const conversationKey=(volume,phase)=>`${['P0','P1'].includes(phase)?'global':volume}:${phase}`
const preparationUsages=chapter=>[...(chapter.unitUsageAttempts?Object.values(chapter.unitUsageAttempts):[]),...(chapter.requestUsages??(!chapter.unitUsageAttempts&&chapter.usage?[chapter.usage]:[]))]
const intentKeys=['kind','phase','volume','start','count','candidateCount','instructions','targetLength','connectionId','presetId','mode','blueprintMode','blueprintSchemaVersion','sourceId','userMap','characterIds','validationPolicyRevision','selection','regenerate','sourceVersion','rewriteText','checkOnly','text']
const intentHash=input=>sha256Text(canonicalJson(Object.fromEntries(intentKeys.map(key=>[key,input[key]??null]))))
const prosePreviewInputs=job=>({generationSeed:job.generationSeed,worldbookBase:job.worldbookBase,
  targets:job.chapters.map(c=>({number:c.number,targetVersion:c.targetVersion,targetFileVersion:c.targetFileVersion,
    sourceHash:typeof c.sourceText==='string'?sha256Text(c.sourceText):null}))})
const preparationOptions = (job, count = job.candidateCount) => ({ phase: job.phase, count, polishTargets:job.polishTargets,unitNumbers:job.polishTargets?.map(c=>c.number).filter(Number.isInteger), blueprintVersion:job.blueprintVersion, blueprintSchemaVersion:job.blueprintSchemaVersion, planningVersion:job.planningVersion, planningSchemaVersion:job.planningSchemaVersion, characterGenerationVersion:job.characterGenerationVersion, characterImportVersion:job.characterImportVersion, incrementalVersion:job.incrementalVersion, existingCards:job.existingCards, characterIdentities:job.characterIdentities, mode: job.mode, sourceId: job.source?.id, sourceText: job.source?.text, allowPartial: true })
function preparationReplyBase(job, chapter) {
  let base = job.supplementBase ?? job.replyBase
  // Older successful supplements stored only the last reply in chapter.text.
  // Recover the retained prefix from the validated combined candidate list.
  if (!base && job.phase === 'P2' && job.candidates && chapter.history?.length) {
    const previous = parsePreparationCandidates(chapter.text, preparationOptions(job))
    const titles = new Set(previous.cards.map(c => c.title.toLocaleLowerCase()))
    const cards = job.candidates.cards.filter(c => !titles.has(c.title.toLocaleLowerCase()))
    if (cards.length) {
      const plots = new Set(previous.plots.map(p => p.title))
      const referenced = new Set(cards.flatMap(c => c.plotRefs ?? []))
      base = { cards, plots: job.candidates.plots.filter(p => referenced.has(p.id) || !plots.has(p.title)), discussion: '' }
    }
  }
  if (!base) return null
  // Adoption can happen after a supplement was generated. Keep its latest IDs.
  return { ...base, cards: base.cards.map(c => job.candidates?.cards.find(p => p.title.toLocaleLowerCase() === c.title.toLocaleLowerCase()) ?? c),
    plots: base.plots.map(p => job.candidates?.plots.find(c => c.id === p.id) ?? p) }
}
function editablePreparation(job, base) {
  const retainedCard = c => base?.cards.some(p => p.title === c.title && p.adoptedId === c.adoptedId)
  const retainedPlot = p => base?.plots.some(c => c.id === p.id && c.adoptedId === p.adoptedId)
  if (job.candidates?.cards.some(c => c.adoptedId && !retainedCard(c)) || job.candidates?.plots.some(p => p.adoptedId && !retainedPlot(p))) throw Error('已有候选已采纳，请在正式卡片编辑器修改')
}
function preparationResult(job, text, base = job.supplementBase) {
  const parsed = parsePreparationCandidates(text, preparationOptions(job, base ? job.candidateCount - base.cards.length : job.candidateCount))
  if (base) {
    if (parsed.cards.some(c => base.cards.some(p => p.title.toLocaleLowerCase() === c.title.toLocaleLowerCase()))) throw Error('补齐候选重复了已有角色，已有候选已保留')
    parsed.cards = [...base.cards, ...parsed.cards]; parsed.plots = [...base.plots, ...parsed.plots]
    parsed.missingCount = job.phase==='P2'?0:Math.max(0, job.candidateCount - parsed.cards.length)
  }
  return { parsed, base }
}
function retainPreparationResult(state, job, chapter, result) {
  job.candidates = result.parsed; job.candidateHash = chapter.version
  job.replyBase = result.base ?? null; job.supplementBase = null
  chapter.generated = true; chapter.state = 'completed'; chapter.review = null; chapter.provisionalFacts = null
  if(chapter.improvement)chapter.lastImprovement={sourceVersion:chapter.improvement.sourceVersion,mergedVersion:chapter.version}
  delete chapter.improvement
  const key = conversationKey(job.volume, job.phase); state.conversations[key] ??= []
  if (!state.conversations[key].some(entry => entry.jobId === job.id && entry.candidateHash === chapter.version)) state.conversations[key].push({ role: 'assistant', text: result.parsed.discussion, jobId: job.id, candidateHash: chapter.version, at: new Date().toISOString() })
}
function clearRepeatedUnits(chapter,numbers){
  const rejected=new Set(numbers)
  chapter.completedUnits=(chapter.completedUnits??[]).filter(c=>!rejected.has(c.number))
  for(const n of rejected)if(chapter.partialUnits)delete chapter.partialUnits[n]
  if(chapter.unitProgress)chapter.unitProgress={...chapter.unitProgress,completed:chapter.completedUnits.length,active:[]}
}
function restoreImprovementSource(chapter){
  if(!chapter?.improvement||chapter.improvement.mergedVersion===chapter.version)return
  const source=chapter.history?.findLast(item=>item.version===chapter.improvement.sourceVersion)
  if(!source?.text||sha256Text(source.text)!==chapter.improvement.sourceVersion||source.text===chapter.text)return
  if(chapter.text)chapter.history.push({text:chapter.text,version:chapter.version,state:'improvement-response'})
  chapter.text=source.text;chapter.version=source.version
}
function prepareImprovement(chapter,reason,{protected:protectedItems=[],automatic=false}={}){
  chapter.improvement={sourceVersion:chapter.version,reason,protected:protectedItems,...(automatic?{automatic:true}:{})}
  chapter.generated=false;chapter.state='pending';chapter.review=null;chapter.provisionalFacts=null;chapter.variantRetry=0
}
function scheduleAutomaticImprovement(job,chapter,reason){
  const policy=job.preparationAutoReview
  if(!policy?.enabled||policy.rounds>=policy.maxRounds||!chapter.text?.trim()||job.candidates?.cards?.some(card=>card.adoptedId||card.authorEdited)||job.candidates?.plots?.some(plot=>plot.adoptedId))return false
  const protectedItems=chapter.improvement?.protected??[]
  if(!planPreparationReview(chapter.text,{...preparationOptions(job),protected:protectedItems}))return false
  prepareImprovement(chapter,reason,{protected:protectedItems,automatic:true})
  delete job.previewCompilations
  return true
}
/** Durable jobs are owned by the host, independent of the mounted screen. */
export function createWorkflowService({ generate:sourceGenerate, files, syncWorldEntry, home, acquireActivity = () => () => {},assertEditorTargets=()=>{},onError=()=>{} } = {}) {
  // One scheduling boundary also covers derived memory and character jobs.
  // Preserve generator capabilities used by freezing/dispatch accounting.
  const generate=sourceGenerate?Object.assign((request,token)=>scheduledModelStream(sourceGenerate(request,token),{token}),{
    streamScheduled:true,tracksDispatch:sourceGenerate.tracksDispatch,
    ...(sourceGenerate.freeze?{freeze:sourceGenerate.freeze.bind(sourceGenerate)}:{})
  }):undefined
  const report=(root,error,context)=>{try{onError(root,error,context)}catch{}}
  let closing=false
  const active = new Map()
  const preparationReports=new Map()
  const portraits = home ? createPortraitService({ home, acquireActivity,onError:report }) : null
  const stores=new Map()
  const sqliteRepositories=new Map()
  const jsonRepositories=new Map()
  const jsonFor=root=>{if(!jsonRepositories.has(root))jsonRepositories.set(root,createWorkflowJsonRepository(root));return jsonRepositories.get(root)}
  // A workflow read is synchronous. Share its parsed runtime state with nested
  // projections, then discard it before the next request to avoid stale caches.
  let readStateScope=null
  const storeFor = root => {if(!stores.has(root)){if(stores.size>=32)stores.delete(stores.keys().next().value);stores.set(root,createWorkflowStore(root))}return stores.get(root)}
  const sqliteFor = root => {
    if (!sqliteStorageEnabled(root)) return null
    if (!sqliteRepositories.has(root)) sqliteRepositories.set(root, createWorkflowSqliteRepository(root))
    return sqliteRepositories.get(root)
  }
  function workflowRuntime(root,state) {
    const store=storeFor(root)
    return {...state,characterWorkflow:characters.workflowState(root),transactions:[...state.transactions,...(state.externalSubmissions??[]).filter(t=>!['completed','aborted','rolled-back'].includes(t.status))],
      prose:state.prose.map(p=>{
        const path=p.sourcePath&&store.path(p.sourcePath)
        return projectRefusedProse({...p,sourceMissing:!path||!existsSync(path)||sha256Text(readFileSync(path,'utf8'))!==p.fileHash})
      })}
  }
  const workflowOverview = (root,state=load(root)) => getProjectWorkflow(storeFor(root).read(),workflowRuntime(root,state))
  function assertWorkflow(root,input,state=load(root)) {
    const project=storeFor(root).read(),runtime=workflowRuntime(root,state)
    if(input.kind==='preparation'&&input.phase==='P2'&&(input.sourceId||input.source?.id)){
      const overview=getProjectWorkflow(project,runtime),target=overview.volumes.find(v=>v.id===input.volume)
      if(!overview.scaleReady||!target?.unlocked)throw workflowError('VOLUME_LOCKED','请先确认作品规模并解锁目标卷后转换角色')
      return target.phases.P2
    }
    return input.kind==='preparation'?assertPreparationAllowed(project,runtime,input):assertProseAllowed(project,runtime,input)
  }
  function workflowSnapshot(root,job,state=load(root),project=storeFor(root).read(),runtime=workflowRuntime(root,state)) {
    const v=getProjectWorkflow(project,runtime).volumes.find(v=>v.id===job.volume)
    const previous=project.volumes.filter(v=>Number(v.id.split('-')[1])<Number(job.volume.split('-')[1])).at(-1)
    return {scaleHash:sha256Text(canonicalJson(project.scale)),inputHash:preparationInputHash(project,job.volume,job.kind==='preparation'?job.phase:'P7'),
      previousVolume:previous?.id??null,previousProseHash:previous?sha256Text(canonicalJson(state.prose.filter(p=>p.volume===previous.id).map(p=>[p.id,p.version,p.needsReview??false]).sort())):null,
      allowed:job.kind==='preparation'?v?.phases[job.phase]?.allowed:v?.preparationComplete}
  }
  function checkWorkflowSnapshot(root,job,state=load(root)) {
    if(job.kind==='prose'&&job.validationPolicy){
      if(!job.sourceSnapshot?.project || !job.sourceSnapshot?.runtime)throw workflowError('SNAPSHOT_UNAVAILABLE','任务资料快照缺失，已保留正文；请新建任务恢复')
      return
    }
    const project=storeFor(root).read(),runtime=workflowRuntime(root,state)
    if(job.kind==='preparation')assertWorkflow(root,job,state)
    else assertProseAllowed(project,runtime,job)
    if(job.workflowSnapshot){const current=workflowSnapshot(root,job,state,project,runtime)
      if(['scaleHash','inputHash','previousProseHash'].some(k=>current[k]!==job.workflowSnapshot[k]))throw workflowError('STALE_SOURCE','前置资料已变化，请复核后使用当前设定恢复')
    }
  }
  const refreshVariant=(root,state,job)=>{
    if(job.kind!=='preparation'||job.candidates?.cards.some(c=>c.adoptedId)||job.candidates?.plots?.some(p=>p.adoptedId))return
    job.variant=preparationVariant({...state,jobs:state.jobs.filter(j=>j.id!==job.id)},storeFor(root),job.phase,job.volume,job.blueprintMode)
  }
  function checkedPolishCards(root,job){
    if(job.blueprintMode!=='polish'||!VARIANT_PHASES.includes(job.phase))return undefined
    const cards=savedPreparationPlans(storeFor(root),job.phase,job.volume)
    if(!cards.length)throw Error('请先保存本阶段卡片，再润色已保存卡片')
    if(cards.some(c=>c.version!==job.baseline[c.id])||job.polishTargets?.some(t=>!cards.some(c=>c.id===t.id)))throw Error('待润色的已保存卡片已变化，请复核后使用当前设定恢复')
    return cards
  }
  function characterGenerationSnapshot(input){
    const project=storeFor(input.root).read(),state=load(input.root),runtime=workflowRuntime(input.root,state)
    assertPreparationAllowed(project,runtime,{phase:'P2',volume:input.volume})
    if(input.kind==='portrait-prompt' && input.characterCardId) {
      const card=project.cards.find(item=>item.id===input.characterCardId && item.volume===input.volume && item.type==='character')
      return sha256Text(canonicalJson({id:input.characterCardId,version:card?.version??null,missing:!!card?.missing}))
    }
    const sources=collectContextSources(input,{project,runtime})
    return sha256Text(canonicalJson({scale:project.scale,sources:[...sources.global,...sources.world,...sources.volume,...sources.memories,...sources.previousProse,...sources.currentProse].map(c=>[c.id,c.version]),
      inheritanceFrom:input.inheritanceFrom?project.cards.filter(c=>c.id===input.inheritanceFrom.cardId).map(c=>[c.id,c.version]):null,
      facts:factsAt(input.root,input.volume,input.number??1).map(f=>[f.chapterId,f.sourceHash,f.memoryHash,f.needsReview??false])}))
  }
  const characterGenerate=generate?async function*(request,token){
    const snapshot=characterGenerationSnapshot(request)
    for await(const chunk of generate(request,token))yield chunk
    if(snapshot!==characterGenerationSnapshot(request))throw workflowError('STALE_SOURCE','角色生成期间资料已变化，结果原文已保留，请重新复核')
  }:undefined
  const characters = createCharacterService({ getFacts:factsAt, generate:characterGenerate, requireIdle, active, acquireActivity, getStore:storeFor, getRuntimeStorage:sqliteFor, getPortraitSettings:root=>portraits?.read(root,{comfy:true})?.config,onError:report })
  function retireAutomaticPreparationImpacts(root,state){
    const impacts=Object.entries(state.preparationImpacts??{})
    if(!impacts.length)return state
    // These records were generated exclusively by earlier prose revisions.
    // Retain their history, but stop requiring an author to re-confirm P2–P6.
    state.preparationImpactHistory??=[]
    const resolvedAt=new Date().toISOString()
    for(const [volume,impact] of impacts)state.preparationImpactHistory.push({...impact,volume,resolvedAt,resolution:'automatic-prose-review-retired'})
    state.preparationImpacts={}
    save(root,state)
    return state
  }
  const hydrateSources=(root,state)=>{
    for(const job of state.jobs??[])if(job.source?.reference&&!Object.hasOwn(job.source,'text')){
      const source=job.source
      Object.defineProperty(source,'text',{enumerable:false,get(){const material=files.readPromptSource(root,source.id,source.hash);if(sha256Text(material.text)!==source.textHash)throw workflowError('CHARACTER_SOURCE_STALE','冻结的角色来源已变化，请重新导入');return material.text}})
    }
    return state
  }
  const load = (root,selectJob) => {
    if(readStateScope?.root===root)return readStateScope.state
    storeFor(root).recover()
    proseDeletion.recover(root)
    const sqlite = sqliteFor(root)
    if (sqlite) {
      return hydrateSources(root,retireAutomaticPreparationImpacts(root,sqlite.read({selectJob})))
    }
    const store=storeFor(root);store.recover()
    const state=jsonFor(root).read(empty())
    let changed=false
    // Existing failed rounds retain their raw response and usage. Upgrade only
    // the old catch-all explanation; never resend or promote a failed check.
    for(const job of jsonFor(root).isSplit(state)?[]:state.jobs)for(const chapter of job.chapters??[])for(const step of chapter.validationRounds??[]){
      if(step.status!=='failed'||step.reason!=='响应未完整结束，本轮回退')continue
      const failure=validationResponseError(step.raw,step.finish,step.streamDiagnostics)
      if(failure){step.reason=failure.message;step.code=failure.code;changed=true}
    }
    // Reclassify legacy gateway refusals without deleting their original response.
    for (const job of jsonFor(root).isSplit(state)?[]:state.jobs) if (job.state === 'failed') {
      const chapter = job.chapters?.find(c => isProviderRejectionText(c.text))
      if (chapter && (!chapter.responseRejected || job.error?.code !== 'CONTENT_FILTER')) {
        chapter.responseRejected = true
        job.error = projectModelFailure({code:'CONTENT_FILTER'})
        job.reason = job.error.reason
        changed = true
      }
      if (job.error?.code === 'TRANSPORT') {
        const partial = job.chapters?.find(c => !c.generated && c.text?.length && c.finishReason !== 'stop')
        if (partial) {
          job.error = projectStreamFailure({code:'TRANSPORT'}, {receivedCharacters:partial.text.length})
          job.reason = job.error.reason
          changed = true
        }
      }
      if(job.error?.code==='PI_AI_ERROR'){
        const partial=job.chapters?.find(c=>!c.generated&&c.text?.length&&c.finishReason!=='stop')
        if(partial&&job.error.receivedCharacters!==partial.text.length){
          job.error={...job.error,...projectStreamFailure({code:'PI_AI_ERROR'},{receivedCharacters:partial.text.length})}
          job.reason=job.error.reason;changed=true
        }
      }
    }
    for(const entry of listCommittedChapters(root)) {
      const sourcePath=`main/${entry.fileName}`
      if(state.legacyUnassignedProse?.includes(sourcePath))continue
      if(state.prose.some(p=>p.sourcePath===sourcePath)||[...state.transactions,...(state.externalSubmissions??[])].some(t=>t.prose?.sourcePath===sourcePath&&!['completed','aborted','rolled-back'].includes(t.status)))continue
      const raw=readFileSync(store.path(sourcePath),'utf8'), fm=parseFrontmatter(raw)
      const number=Number(fm.chapter)||entry.number||entry.declaredNumber, volume=entry.volume||'volume-01'
      if(!Number.isInteger(number)||number<1||!/^volume-\d{2}$/.test(volume)||fm.status==='draft')continue
      const id=chapterIdentity(volume,number)
      if(state.prose.some(c=>c.id===id)||state.transactions.some(t=>t.chapterId===id&&t.status!=='completed'))continue
      const prefix=/^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(raw)?.[0]??'', text=raw.slice(prefix.length), version=sha256Text(text)
      const prose={id,volume,number,text,version,sourcePath,frontmatter:prefix,fileHash:sha256Text(raw),adopted:true,origin:'legacy',history:[]}
      state.prose.push(prose);state.facts.push({chapterId:id,volume,number,text,summary:text.slice(-1600),sourceHash:version,fields:[],evidence:{sourcePath,hash:prose.fileHash},extraction:'source-text'});changed=true
    }
    if(changed)save(root,state)
    return hydrateSources(root,retireAutomaticPreparationImpacts(root,state))
  }
  const unitMemories=createUnitMemoryService({generate,getStore:storeFor,getRuntime:root=>workflowRuntime(root,load(root)),getRuntimeStorage:sqliteFor,active,acquireActivity,onError:report})
  const proseDeletion=createProseDeletion({getStore:storeFor,readRuntime:root=>sqliteFor(root)?.read()??jsonFor(root).read(empty()),saveRuntime:save,
    readMemoryJobs:unitMemories.snapshot,saveMemoryJobs:unitMemories.replace,requireIdle})
  // Jobs retain only stable upstream identities.  Formal card bodies are
  // always re-read by the unified prompt collector from the authoritative
  // project store, so a workflow cannot create a second prompt source.
  const planningDescriptor = card => ({id:card.id,version:card.version,number:card.number,title:card.title,type:card.type})
  const planningDescriptors = cards => cards.map(planningDescriptor)
  const taskForRequest = (request, overrides={}) => {
    const phase=request.phase
    const cardType={P0:'direction',P1:'story',P2:'character',P3:'world',P4:'volume-outline',P5:'unit',P6:'chapter-collection'}[phase]
    return taskDescriptor({kind:request.kind,phase,volume:request.volume,
      unit:overrides.unit??request.unit,number:request.kind==='prose'?request.number:undefined,
      mode:request.mode,blueprintMode:request.blueprintMode,instructions:request.instructions,outputCardType:cardType,
      count:overrides.count??request.count,chaptersPerCard:phase==='P6'?15:undefined,targetLength:request.targetLength,
      blueprintVersion:request.blueprintVersion,blueprintSchemaVersion:request.blueprintSchemaVersion,planningVersion:request.planningVersion,planningSchemaVersion:request.planningSchemaVersion,incrementalVersion:request.incrementalVersion,
      unitNumbers:overrides.unitNumbers??request.unitNumbers,workStructure:request.workStructure,
      variant:request.variant,variantRetry:request.variantRetry,contractId:request.contractId})
  }
  function unitChapterRequest(request,job,unit) {
    // The worker selects a unit, but it does not select or copy that unit's
    // formal sources.  Keep the job's complete descriptor snapshot for stale
    // version checks; the unified prompt collector re-reads all P4/P5 cards
    // from the authoritative project store for every request.
    const unitNumbers=[unit]
    return {...request,count:1,unitNumbers,unit,task:taskForRequest(request,{count:1,unit,unitNumbers}),polishCards:request.polishCards?.filter(c=>c.number===unit),
      upstreamCards:request.upstreamCards??planningDescriptors(checkedPlanningSources(request.root,job)),
      generationSeed:Number.parseInt(sha256Text(`${job.generationSeed??job.id}:${unit}`).slice(0,8),16),frozenConfig:job.frozenConfigs?.[request.taskType],
      compilationId:!request.variantRetry?job.previewCompilations?.[`unit:${unit}`]:undefined}
  }
  async function* generateUnitChapters(request, token, control, id, index) {
    const initialState=load(request.root),initial=jobOf(initialState,id),checkpoint=initial.chapters[index]
    if(!checkpoint.unitUsageAttempts&&checkpoint.unitUsage)checkpoint.unitUsageAttempts=Object.fromEntries(Object.entries(checkpoint.unitUsage).map(([unit,usage])=>[`${unit}:legacy`,usage]))
    const cached=checkpoint.completedUnits??[],copied=repeatedPlanningCards(initial,cached)
    // Old failed tasks may still cache copied units as complete. Recheck those
    // checkpoints before deciding which units can be skipped on the first resume.
    if(copied.length||repeatedPreparation(initial,cached)){
      clearRepeatedUnits(checkpoint,(copied.length?copied:cached).map(c=>c.number));save(request.root,initialState)
    }
    const completed=checkpoint.completedUnits??[]
    const pending=(request.unitNumbers??Array.from({length:request.count},(_,i)=>i+1)).filter(n=>!completed.some(c=>c.number===n))
    const concurrency=Math.min(initial.unitConcurrency===2?2:1,pending.length),running=new Set()
    let cursor=0,failed=false
    const persist=(unit,text,finish,diagnostics,usage,card)=>{
      const state=load(request.root),job=jobOf(state,id),chapter=job.chapters[index]
      if(diagnostics?.configHash){job.frozenConfigs??={};const frozen=job.frozenConfigs[request.taskType];if(frozen&&frozen!==diagnostics.configHash)throw Error('本批模型、预设或世界书配置已变化；已完成单元与片段已保留');job.frozenConfigs[request.taskType]??=diagnostics.configHash}
      if(diagnostics){chapter.diagnostics=diagnostics;chapter.unitDiagnostics??={};chapter.unitDiagnostics[unit]=diagnostics}
      chapter.partialUnits??={}
      if(card){chapter.completedUnits=[...(chapter.completedUnits??[]).filter(c=>c.number!==unit),{...card,content:card.unitSummary}].sort((a,b)=>a.number-b.number);delete chapter.partialUnits[unit]}
      else chapter.partialUnits[unit]={text,finishReason:finish}
      if(usage){
        chapter.unitUsage??={};chapter.unitUsage[unit]=mergeUsageSnapshot(chapter.unitUsage[unit],usage)
        chapter.unitUsageAttempts??={};const attemptKey=`${unit}:${chapter.unitAttempts?.[unit]??1}`
        chapter.unitUsageAttempts[attemptKey]=mergeUsageSnapshot(chapter.unitUsageAttempts[attemptKey],usage)
        chapter.usageNormalized=aggregateUsage(preparationUsages(chapter),diagnostics?.connectionId??chapter.diagnostics?.connectionId??null)
        chapter.usage={prompt_tokens:chapter.usageNormalized.promptTokens,completion_tokens:chapter.usageNormalized.completionTokens,total_tokens:chapter.usageNormalized.totalTokens}
      }
      chapter.unitProgress={completed:chapter.completedUnits?.length??0,total:request.count,active:[...running].sort((a,b)=>a-b)}
      chapter.text=JSON.stringify({cards:chapter.completedUnits??[],...(Object.keys(chapter.partialUnits).length?{partialUnits:chapter.partialUnits}:{}),plots:[]},null,2)
      chapter.version=sha256Text(chapter.text);chapter.finishReason=finish;save(request.root,state)
    }
    const worker=async()=>{
      while(cursor<pending.length&&!failed&&!control.stop&&!control.pause){
        const unit=pending[cursor++];running.add(unit)
        const attemptState=load(request.root),attemptChapter=jobOf(attemptState,id).chapters[index]
        attemptChapter.unitAttempts??={};attemptChapter.unitAttempts[unit]=(attemptChapter.unitAttempts[unit]??0)+1
        attemptChapter.unitUsageAttempts??={};attemptChapter.unitUsageAttempts[`${unit}:${attemptChapter.unitAttempts[unit]}`]=null
        attemptChapter.usageNormalized=aggregateUsage(preparationUsages(attemptChapter));save(request.root,attemptState)
        let text='',finish='',lastCheckpoint=0
        try{
          const job=jobOf(load(request.root),id)
          checkedPlanningSources(request.root,job)
          checkedPlanningCast(request.root,job)
          const unitRequest=unitChapterRequest(request,job,unit)
          for await(const chunk of generate(unitRequest,token)){
            if(chunk.requestReset){text='';finish=''}
            text+=chunk.text??'';finish=chunk.finish_reason??finish
            if(chunk.progressCheckpoint||chunk.diagnostics||chunk.usage||chunk.finish_reason||Date.now()-lastCheckpoint>=250){persist(unit,text,finish,chunk.diagnostics,chunk.usage);lastCheckpoint=Date.now()}
            if(control.stop)break
          }
          if(control.stop){persist(unit,text,finish);return}
          let card
          try{
            if(!text.trim()||finish!=='stop')throw Error('本单元未完整生成，已完成的单元与当前片段已保留；恢复后只重试未完成单元')
            card=parsePreparationCandidates(text,{...preparationOptions(job,1),unitNumbers:[unit]}).cards[0]
          }
          catch(error){if(!text.trim()||!['stop','length'].includes(finish)||!job.preparationAutoReview?.enabled||job.preparationAutoReview.rounds>=job.preparationAutoReview.maxRounds)throw error}
          running.delete(unit);persist(unit,text,finish,null,null,card)
        }catch(error){failed=true;running.delete(unit);persist(unit,text,finish);throw error}finally{running.delete(unit)}
      }
    }
    const results=await Promise.allSettled(Array.from({length:concurrency},worker))
    const settledState=load(request.root),settledChapter=jobOf(settledState,id).chapters[index]
    if(settledChapter.unitProgress){settledChapter.unitProgress.active=[];save(request.root,settledState)}
    const error=results.find(r=>r.status==='rejected');if(error)throw error.reason
    if(control.stop||control.pause)return
    const chapter=jobOf(load(request.root),id).chapters[index]
    const partialUnits=Object.keys(chapter.partialUnits??{}).length?chapter.partialUnits:undefined
    yield {text:'',finish_reason:'stop',completedUnitText:JSON.stringify({discussion:partialUnits?'部分单元章节卡需要复核。':'所有单元章节卡已完成，请复核后采纳。',cards:chapter.completedUnits??[],partialUnits,plots:[]})}
  }
  function compactConsumedPreviews(state) {
    const sent=new Map(state.jobs.map(job=>[job.id,job]))
    state.previews=(state.previews??[]).map(preview=>{
      const job=sent.get(preview.jobId)
      if(preview.consumed||!job||['sourceSnapshot','actualSnapshots','frozenEnvironments'].some(key=>preview[key]!==undefined&&job[key]===undefined))return preview
      const receipt=Object.fromEntries(Object.keys(preview).filter(key=>!['sourceSnapshot','actualSnapshots','frozenEnvironments'].includes(key)).map(key=>[key,preview[key]]))
      return {...receipt,consumed:true}
    })
  }
  function save(root, state) {
    compactConsumedPreviews(state)
    const next={...state,revision:state.revision+1}
    const sqlite = sqliteFor(root)
    if (sqlite) sqlite.write(next)
    else jsonFor(root).write(next)
    state.revision=next.revision
    readStateScope = null
  }
  function jobOf(state, id) { const job = state.jobs.find(j => j.id === id); if (!job) throw Error('任务不存在'); return job }
  function planningSources(root, phase, volume, count) {
    const type=phase==='P5'?'volume-outline':'unit'
    const cards=storeFor(root).cards({type,volume}).filter(c=>c.volume===volume&&!c.missing)
    if(phase==='P5'){
      if(cards.length!==1||!cards[0].content.trim())throw Error('请先在 P4 采纳或保存当前卷的完整卷纲卡，再生成 P5 单元卡')
      return cards
    }
    const ordered=Array.from({length:count},(_,i)=>cards.filter(c=>c.number===i+1))
    if(ordered.some(matches=>matches.length!==1||!matches[0].content.trim()))throw Error(`请先在 P5 采纳或保存当前卷完整的 ${count} 张单元卡，再生成 P6 单元章节卡`)
    return ordered.map(matches=>matches[0])
  }
  function checkedPlanningSources(root,job) {
    if(!job.upstreamCards)return []
    const cards=planningSources(root,job.phase,job.volume,(job.workStructure?planningCount(job.phase,job.workStructure.chapterCount):undefined)??job.candidateCount)
    if(cards.length!==job.upstreamCards.length||cards.some(c=>!job.upstreamCards.some(old=>old.id===c.id&&old.version===c.version)))throw Error('上游规划卡已变化，请复核后使用当前设定恢复，或重新生成候选')
    return cards
  }
  const planningCastVersion=(root,volume)=>sha256Text(canonicalJson([...characters.castFor(root,volume).excluded].sort()))
  function checkedPlanningCast(root,job) {
    if(job.castVersion&&job.castVersion!==planningCastVersion(root,job.volume))throw Error('本卷登场名单已变化，请复核后使用当前设定恢复，重新生成候选')
  }
  function incrementalEntries(root,state,phase,volume,excludeJob) {
    return [
      ...storeFor(root).cards({type:phase==='P2'?'character':'world'}).filter(c=>!c.missing&&(phase==='P3'||c.volume===volume))
    ].map(c=>{const role=c.character?.state??c.characterState??c.state;return {id:c.id,title:c.title,...(role?{state:{name:role.name,aliases:role.aliases}}:{}),...(phase==='P3'?{contentSignature:entryContentSignature(c.content)}:{}),content:(role?.identity??c.content??'').slice(0,500)}})
  }
  function upgradeExclusions(root,job) {
    if(job.incrementalVersion!==1||job.exclusionVersion===2)return false
    const savedIds=new Set(incrementalEntries(root,null,job.phase,job.volume).map(c=>c.id))
    job.existingCards=(job.existingCards??[]).filter(c=>c.id&&savedIds.has(c.id))
    job.exclusionVersion=2
    return true
  }
  function requireIdle(root) {
    if ([...active.keys()].some(k => k.startsWith(`${root}:`))) throw Error('当前作品已有运行任务')
  }
  function requireRecovered(state,volume,number) {
    if([...state.transactions,...(state.externalSubmissions??[])].some(t=>!['completed','aborted','rolled-back'].includes(t.status)&&(Number(t.prose.volume.split('-')[1])<Number(volume.split('-')[1])||t.prose.volume===volume&&t.prose.number<number)))throw Error('前文章节事实或世界书效果尚未完成，请先恢复采纳事务再继续生成')
  }
  function factsAt(root, volume, number) {
    const state = load(root), order = Number(volume.split('-')[1])
    const before = p => Number(p.volume.split('-')[1]) < order || p.volume === volume && p.number < number
    const facts = state.facts.filter(before).filter(f => {
      if([...state.transactions,...(state.externalSubmissions??[])].some(t=>t.chapterId===f.chapterId&&!['completed','aborted','rolled-back'].includes(t.status)))return false
      if(f.memoryPath&&(!existsSync(storeFor(root).path(f.memoryPath))||sha256Text(readFileSync(storeFor(root).path(f.memoryPath),'utf8'))!==f.memoryHash))return false
      const p = state.prose.find(p => p.id === f.chapterId)
      return p?.adopted && !responseRefusalCode(p.text) && p.version === f.sourceHash && existsSync(storeFor(root).path(p.sourcePath)) &&
        sha256Text(readFileSync(storeFor(root).path(p.sourcePath), 'utf8')) === p.fileHash
    }).map(f=>({...f,needsReview:!!state.prose.find(p=>p.id===f.chapterId)?.needsReview}))
    facts.sort((a,b)=>Number(a.volume.split('-')[1])-Number(b.volume.split('-')[1])||a.number-b.number)
    return facts
  }
  const confirmedField = field => field.decision!=='excluded' && field.confirmed!==false && !['hypothesis','negated'].includes(field.certainty)
  function unresolvedCharacterFactIds(root,volume,number,facts) {
    return new Set(characters.stateAt(root,volume,number,facts).flatMap(state=>state.conflicts.map(field=>field.factId).filter(Boolean)))
  }
  const factHasCharacterConflict=(fact,ids)=>(fact.fields??[]).some((_,index)=>ids.has(`${fact.chapterId}:${index}`))
  function validateProseCharacterSelection(root,volume,ids) {
    if(ids!=null&&(!Array.isArray(ids)||ids.some(id=>typeof id!=='string')))throw Error('请选择有效人物标识')
    const cast=characters.castFor(root,volume)
    if(ids?.some(id=>cast.excluded.includes(id)))throw Error('所选人物未列入本卷登场名单，请先调整本卷人物安排')
    // State projections, inherited volume profiles and stale exit evidence are
    // advisory authoring data, not prerequisites for a prose request. Their
    // own pages retain diagnostics; ambiguous facts are still excluded from
    // the confirmed state. Do not reread every character dependency here.
  }
  function withReadProjection(root, callback) {
    const previous=readStateScope, state=load(root)
    readStateScope={root,state}
    try { return storeFor(root).withReadSnapshot(()=>callback(state)) }
    finally { readStateScope=previous }
  }
  function context(root, volume, number, options={}) {
    return withReadProjection(root,state=>{
    const order = Number(volume.split('-')[1]), facts = factsAt(root,volume,number)
    const plans = storeFor(root).cards({ volume }).filter(c => c.type!=='character' && (c.type !== 'chapter' || c.number === number) &&
      (!options.preparationPhase||!['direction','story','volume-outline','unit','chapter-collection','chapter'].includes(c.type)||['direction','story','volume-outline','unit','chapter-collection','chapter'].indexOf(c.type)<['direction','story','volume-outline','unit','chapter-collection','chapter'].indexOf(PREPARATION_PHASES.find(p=>p.id===options.preparationPhase)?.type))&&
      (options.preparation||!['unit','chapter-collection'].includes(c.type)||c.number===Math.ceil(number/15))&&
      (c.type!=='plot-material'||c.status==='planned'||c.status==='background')&&
      !(c.type === 'world' && c.volume && Number(c.volume.split('-')[1]) > order) &&
      (!c.availableFrom||Number(c.availableFrom.volume.split('-')[1])<order||c.availableFrom.volume===volume&&c.availableFrom.number<=number))
    const unresolvedFactIds=unresolvedCharacterFactIds(root,volume,number,facts)
    const snapshot = {}
    for (const fact of facts) if(!state.prose.find(p=>p.id===fact.chapterId)?.needsReview)for (const [index,field] of (fact.fields ?? []).entries()) if(confirmedField(field)&&!unresolvedFactIds.has(`${fact.chapterId}:${index}`)) snapshot[`${field.characterId||field.entity}:${field.field}:${field.targetCharacterId||''}`] = { ...field, chapterId: fact.chapterId }
    const recent = facts.slice(-8)
    const withLegacyText=(value,render)=>Object.defineProperty(value,'text',{enumerable:true,get:()=>{
      let creation=''
      const seedPath=storeFor(root).path('.novel-workshop/creation.json')
      if(existsSync(seedPath))try{const seed=JSON.parse(readFileSync(seedPath,'utf8'));creation=`创作起点（作者意图）：${JSON.stringify({title:String(seed.title??'').slice(0,80),idea:String(seed.idea??'').slice(0,20000)})}\n`}catch{}
      return creation+render()
    }})
    if(options.globalPreparation){
      const globalPlans=plans.filter(c=>c.scope==='global'&&!c.volume)
      return withLegacyText({facts:[],plans:globalPlans,snapshot:{},characterStates:[]},()=>`全书准备资料（创作意图与背景，尚未发生的规划不能作为正文历史）：\n${globalPlans.map(c=>`【${c.blueprintSlot??c.type} · ${c.title}】\n${c.content}`).join('\n')}`)
    }
    const characterStates=characters.stateAt(root,volume,number,facts)
    const embeddedCollection=plans.find(c=>c.type==='chapter-collection'&&c.number===Math.ceil(number/15))
    const embeddedChapter=embeddedCollection?.chapters?.find(chapter=>chapter.number===number)
    const chapterPlan=embeddedChapter
      ? `${embeddedChapter.title}\n${embeddedChapter.content}`
      : plans.find(c=>c.type==='chapter'&&c.number===number)?.content??''
    const plannedCharacters=characterStates.filter(c=>chapterPlan.includes(c.title)||chapterPlan.includes(c.characterId))
    const ids=options.characterIds?.length?options.characterIds:plannedCharacters.length?[...new Set(plannedCharacters.flatMap(c=>[c.characterId,...c.state.relationships.map(r=>r.targetCharacterId).filter(Boolean)]))]:null
    const usedCharacters=ids?characterStates.filter(c=>ids.includes(c.characterId)):characterStates
    const planned=plans.filter(c=>c.type!=='character')
    const excluded=characters.castFor(root,volume).excluded,absentNames=[...new Set(storeFor(root).cards({type:'character'}).filter(c=>excluded.includes(c.characterId)).map(c=>c.title))]
    const castInstructions=absentNames.length?`本卷登场安排：${JSON.stringify(absentNames)} 本卷不登场；历史事实中的提及只作过往背景，当前卷的正文和规划不安排他们出场，P2 不重新提案这些人物。\n`:''
    return withLegacyText({ facts, plans, snapshot, characterStates:usedCharacters },()=>`${castInstructions}准备资料（意图、背景与未来规划，不是已发生事件）：\n${planned.map(c => `【${c.title}】\n${c.content}`).join('\n')}\n目标章有效人物状态：\n${usedCharacters.map(c=>characterText(c,{planning:!!options.preparation})).join('\n')}\n实际状态快照（截至本章之前，每项附来源）：${JSON.stringify(snapshot)}\n近期已采纳正文事实（只到本章之前）：\n${recent.map((f,i) => `【${f.chapterId}${f.needsReview ? '，前文修订后待复核，不作为已确认状态' : ''}】\n${i >= recent.length-2 ? f.text : f.summary}`).join('\n')}`)
    })
  }
  const pollViews=new Map()
  function pollIdentity(root,input) {
    const {pollVersion,lightweight,...scope}=input
    const key=canonicalJson({root,scope})
    const paths=[runtimePath,'.novel-workshop/workflow-v2/project.json','.novel-workshop/worldbook-state.json','.novel-workshop/creation.json','.novel-workshop/workflow-v2/portraits.json',
      '.novel-workshop/workflow-v2/unit-memory-jobs.json','.novel-workshop/characters-v3/runtime.json',
      '.novel-workshop/workflow-v2/prose-validation.json','.novel-workshop/workflow-v2/prose-deletion.json','.novel-workshop/workflow-v2/state.sqlite',
      '.novel-workshop/workflow-v2/state.sqlite-wal','.novel-workshop/workflow-v2/storage.json']
    const version=sha256Text(JSON.stringify(paths.map(path=>{const file=storeFor(root).path(path);if(!existsSync(file))return null;const s=statSync(file);return [s.size,s.mtimeMs,s.ctimeMs]})))
    return {key,version,previous:pollViews.get(key)}
  }
  function pollResult(result,poll,input) {
    if(!poll)return result
    const fields=Object.fromEntries(Object.entries(result).map(([key,value])=>[key,sha256Text(JSON.stringify(value)??'null')]))
    const patch=input.pollVersion&&poll.previous?.version===input.pollVersion
    const response=patch?Object.fromEntries(Object.entries(result).filter(([key])=>key==='ok'||fields[key]!==poll.previous.fields[key])):result
    if(pollViews.size>=16&&!pollViews.has(poll.key))pollViews.delete(pollViews.keys().next().value)
    pollViews.set(poll.key,{version:poll.version,fields})
    return {...response,pollVersion:poll.version,...(patch?{patch:true}:{})}
  }
  function read(root, input = {}) {
    if(input.auditPreviewId){
      const state=load(root),preview=(state.previews??[]).find(p=>p.id===input.auditPreviewId)
      if(!preview)return {available:false,stale:true,reason:'这份预览已清理，请重新预览'}
      const consumed=state.jobs.some(j=>j.id===preview.jobId),current=workflowSnapshot(root,preview,state)
      const policyChanged=retiredDiscussionPreview(preview),stale=policyChanged||['scaleHash','inputHash','previousProseHash'].some(k=>current[k]!==preview.workflowSnapshot?.[k])
      return {available:true,consumed,stale,reason:consumed?'预览已用于任务，可查看对应任务请求':policyChanged?'准备提示词规则已更新，请重新预览以排除旧候选讨论':stale?'依赖资料已变化，请重新预览':'预览资料检查通过；发送前仍会核对模型、预设及请求版本'}
    }
    if(input.preparationReport){
      const job=jobOf(load(root),input.jobId)
      if(job.kind!=='preparation')throw Error('此任务不是准备候选任务')
      const chapter=job.chapters[0],repair=chapter?.improvement??chapter?.lastImprovement
      const key=canonicalJson([root,job.id,chapter?.version,repair?.sourceVersion,repair?.mergedVersion,job.state,job.candidates?.cards?.map(c=>[c.adoptedId,c.authorEdited]),job.candidates?.plots?.map(p=>p.adoptedId),PREPARATION_REPORT_RULES])
      if(!preparationReports.has(key)){
        const value=preparationReport(job,preparationOptions(job))
        if(preparationReports.size>=16)preparationReports.delete(preparationReports.keys().next().value)
        preparationReports.set(key,value)
      }
      return structuredClone(preparationReports.get(key))
    }
    if(typeof input.compiledRequestId==='string'&&input.compiledRequestId.startsWith('runtime-preview:'))return new CompilationArtifactStore(root).inspect(input.compiledRequestId.slice(16),input.blockId)
    if(typeof input.compiledRequestId==='string'&&input.compiledRequestId.startsWith('runtime:'))return inspectGenerationPrompt(root,input.compiledRequestId.slice(8),input.blockId)
    if(input.compiledRequestId)return inspectCompiledRequest(storeFor(root),input.compiledRequestId,input.blockId)
    if (input.comfy || input.portraitCardId) { if (!portraits) throw Error('ComfyUI 服务未配置'); return portraits.read(root,input) }
    if (input.charactersOnly) return { ok:true, ...characters.read(root,input) }
    if(input.memorySources)return {sourceVersions:Object.fromEntries(unitMemories.sources(root,input.volume,input.number).map(p=>[p.id,p.version]))}
    if(input.deleteCardPreview)return storeFor(root).previewDeleteCard({cardId:input.deleteCardPreview})
    if(input.candidateIndex!==undefined){if(!Number.isInteger(input.candidateIndex)||input.candidateIndex<0)throw Error('候选序号无效');const job=jobOf(load(root),input.jobId),card=job.candidates?.cards[input.candidateIndex];if(!card||card.discarded)throw Error('候选已不存在');return {...card,version:sha256Text(canonicalJson(card))}}
    if(input.characterImportState){
      const state=load(root),jobs=state.jobs.filter(j=>j.kind==='preparation'&&j.phase==='P2'&&j.source&&j.volume===input.volume)
      for(const job of jobs)if(job.state==='running'&&!active.has(`${root}:${job.id}`)){job.state='interrupted';job.reason='上次转换已中断，可继续重试';save(root,state)}
      const selected=input.jobId?jobs.find(j=>j.id===input.jobId):jobs.at(-1)
      return {jobs:jobs.map(j=>({id:j.id,sourceId:j.source.id,state:j.state,mode:j.mode,startedAt:j.startedAt})),job:selected?{id:selected.id,state:selected.state,sourceId:selected.source.id,mode:selected.mode,candidateCount:selected.candidateCount,reason:selected.reason,version:selected.chapters[0]?.version,hasRetainedResult:!!selected.chapters[0]?.text?.trim(),repairing:!!selected.chapters[0]?.improvement,candidates:selected.candidates?{...selected.candidates,cards:selected.candidates.cards.map(c=>({...c,editVersion:sha256Text(canonicalJson(c))}))}:null,receivedCharacters:selected.chapters[0]?.text?.length??0,preview:selected.chapters[0]?.text?.slice(-2000)??''}:null}
    }
    const poll=input.lightweight?pollIdentity(root,input):null
    if(poll&&input.pollVersion===poll.version&&poll.previous?.version===poll.version&&!portraits?.jobs(root)?.some(job=>job.state==='running'))return {ok:true,unchanged:true,pollVersion:poll.version}
    const selectCurrent = jobs => input.jobId ? jobOf({jobs},input.jobId) : jobs.findLast(j =>
      (!input.kind || j.kind === input.kind) && (!input.excludeCharacterImports||!j.source) &&
      (!input.phase || j.phase === input.phase) && (PREPARATION_BLUEPRINTS[input.phase]||!input.volume || j.volume === input.volume))
    // A search or a recovered task needs all originals. Ordinary desktop
    // navigation needs the selected job plus the task list.
    const orphan = job => job.state === 'running' && !active.has(`${root}:${job.id}`)
    const selectJob = input.overview && input.skipPointContext && !input.search && !poll
      ? jobs => jobs.some(orphan) ? null : selectCurrent(jobs) : undefined
    const state = load(root,selectJob), store = storeFor(root), previousReadStateScope=readStateScope
    readStateScope={root,state}
    try {
    for (const job of state.jobs) if (orphan(job)) {
      if(job.validationPolicy){void executeProse(root,job.id,job.sessionId??'')}
      else {job.state = 'interrupted'; job.reason = '宿主重新启动，请恢复任务'; save(root, state)}
    }
    const result=store.withReadSnapshot(() => {
    const current = selectCurrent(state.jobs)
    const prose = [...state.prose.filter(p => !(state.drafts ?? []).some(d => d.id === p.id)), ...(state.drafts ?? [])].map(projectRefusedProse)
    const query=typeof input.search==='string'?input.search.trim().slice(0,512):'', searchHits=[]
    const previousVolume=input.volume?`volume-${String(Number(input.volume.split('-')[1])-1).padStart(2,'0')}`:null
    const actualAtPoint=input.volume&&!input.skipPointContext?context(root,input.volume,Number(input.number)||store.catalogue(input.volume).chapters.length+1):null
    const previousEnding=actualAtPoint?.facts.filter(f=>f.volume===previousVolume).at(-1)
    if(query)for(const item of [...state.prose.map(p=>({...p,searchKind:'adopted'})),...(state.drafts??[]).map(p=>({...p,searchKind:'draft'})),...state.jobs.filter(j=>j.kind==='prose').flatMap(j=>j.chapters.filter(c=>c.text).map(c=>({...c,volume:j.volume,jobId:j.id,searchKind:'candidate'})))]){
      const at=item.text.indexOf(query);if(at<0)continue
      searchHits.push({volume:item.volume,number:item.number,jobId:item.jobId,version:item.version,kind:item.searchKind,snippet:item.text.slice(Math.max(0,at-40),at+query.length+80)})
      if(searchHits.length>=100)break
    }
    const project=store.read(),runtime=workflowRuntime(root,state),overview=getProjectWorkflow(project,runtime)
    const totalUsage=current?aggregateUsage(current.validationPolicy ? current.chapters.flatMap(c=>[c.generation,...(c.outlineRequests??[]),...(c.validationRounds??[]),...(c.previousAttempts??[]).flatMap(a=>[a.generation,...(a.outlineRequests??[]),...(a.validationRounds??[])])].filter(s=>s&&s.dispatched!==false&&!['imported','skipped'].includes(s.status)).map(s=>s.usage??null)) : current.chapters.flatMap(c=>[...preparationUsages(c),...(c.reviewRequestUsages??(c.review?.usage?[c.review.usage]:[]))])):null
    const {sourceSnapshot: hiddenSources,actualSnapshots:hiddenActual,frozenEnvironments:hiddenEnvironments,...visibleJob}=current??{}
    if(current?.kind==='prose')visibleJob.chapters=current.chapters.map(original=>{
      const c=projectRefusedChapter(original)
      return {...c,generation:c.generation?{...c.generation,usageNormalized:aggregateUsage([c.generation.usage??null])}:undefined,validationRounds:c.validationRounds?.map(s=>({...s,
      // Correct old JSON-format labels in the selected job's read projection.
      // Do not rewrite archived checkpoints or load all historical jobs.
      ...(s.code!=='CANCELLED'&&s.finish!=='cancelled'&&(responseRefusalCode(s.raw)||responseRefusalCode(s.text)||s.complete&&responseRefusalCode(original.text))?{...projectModelFailure({code:responseRefusalCode(s.raw)||responseRefusalCode(s.text)||responseRefusalCode(original.text)}),status:'failed',complete:false,text:undefined}:{}),
      usageNormalized:aggregateUsage([s.usage??null])}))}
    })
    if(current?.kind==='preparation'&&current.chapters?.[0]?.improvement){
      const c=current.chapters[0],repair=c.improvement
      if(repair.mergedVersion!==c.version){
        const source=c.history?.findLast(item=>item.version===repair.sourceVersion&&item.state!=='improvement-response')
        if(source)visibleJob.chapters=current.chapters.map((item,i)=>i===0?{...item,text:source.text,previewVersion:source.version}:item)
      }
    }
    const rejected=visibleJob.chapters?.find(c=>c.responseRejected&&c.rejectedResponse)
    if(rejected&&current.state==='completed'){visibleJob.state='paused';visibleJob.reason=rejected.rejectedResponse.reason}
    return { ok: true, ...project, workflowOverview:overview, workflowGate:overview.volumes.find(v=>v.id===input.volume)??null, memoryStatus:unitMemories.read(root,{runtime,project}), ...characters.read(root,input), portraits: portraits?.read(root) ?? {}, portraitJobs: portraits?.jobs(root) ?? [], phases: PREPARATION_PHASES, catalogue: input.volume ? store.catalogue(input.volume) : null,
      compiledContext:current?.chapters[0]?.diagnostics?.compiledContext??null,promptAudit:current?.chapters[0]?.diagnostics?.promptAudit??null,usage:totalUsage,
      validationPolicy:readProsePolicy(store),
      job: current?{...visibleJob,...(current.validationPolicy?{calls:proseCallStats(visibleJob)}:{}),usageNormalized:totalUsage,...(current.castVersion&&current.castVersion!==planningCastVersion(root,current.volume)?{castNeedsReview:true}:{})}:null, jobs: state.jobs.map(({ id, state, kind, volume, phase, reason, chapters, candidates, pendingCandidateCount }) => ({ id, state:current?.id===id?visibleJob.state:state, kind, volume, phase,...(kind==='preparation'?{pendingCandidateCount:pendingCandidateCount??(candidates?.cards??[]).filter(c=>!c.adoptedId&&!c.discarded).length}:{}),...(input.overview?{reason:String(reason??'').slice(0,600),firstChapter:chapters?.[0]?.number,lastChapter:chapters?.at(-1)?.number}:{}) })),
      prose, facts: state.facts, transactions: state.transactions,
      bufferHistory:(state.bufferHistory??[]).filter(h=>(!input.volume||h.volume===input.volume)&&(!(input.historyNumber??input.number)||(input.historyNumber??input.number)===h.number)),
      ...(input.overview?{adoptedProse:state.prose.filter(p=>p.adopted&&!responseRefusalCode(p.text)).map(({volume,number,adopted,version})=>({volume,number,adopted,version}))}:{}),
      stateAtPoint:actualAtPoint?.snapshot??{},
      previousVolumeEnding:previousEnding?{chapterId:previousEnding.chapterId,summary:previousEnding.summary,sourceHash:previousEnding.sourceHash,needsReview:!!state.prose.find(p=>p.id===previousEnding.chapterId)?.needsReview}:null,
      preparationImpact:input.volume?preparationImpactReview(project,runtime,input.volume):null,
      searchHits,searchTruncated:searchHits.length>=100,
      conversation: input.phase ? state.conversations[conversationKey(input.volume,input.phase)] ?? [] : [] }
    })
    return pollResult(result,poll,input)
    } finally { readStateScope=previousReadStateScope }
  }
  function inputsAt(root,job,index) {
    const actual=context(root,job.volume,job.chapters[index].number,{preparation:job.kind!=='prose',characterIds:job.characterIds})
    const adoptedDrafts=job.chapters.slice(0,index).filter(c=>c.state==='completed'&&c.adopted)
    const adoptedFacts=actual.facts
    const adoptedSnapshot={}
    for(const fact of adoptedFacts)for(const field of (fact.fields??[]).filter(confirmedField))if(!fact.needsReview)adoptedSnapshot[`${field.characterId||field.entity}:${field.field}:${field.targetCharacterId||''}`]={entity:field.entity,characterId:field.characterId,field:field.field,value:field.value,quote:field.quote,operation:field.operation??'set',targetCharacterId:field.targetCharacterId,certainty:field.certainty??'asserted'}
    const adoptedCharacters=characters.stateAt(root,job.volume,job.chapters[index].number,adoptedFacts).map(c=>({characterId:c.characterId,state:c.state}))
    const state=load(root),target=(state.drafts??[]).find(p=>p.volume===job.volume&&p.number===job.chapters[index].number)??state.prose.find(p=>p.volume===job.volume&&p.number===job.chapters[index].number)
    return {targetVersion:target?.version??null,stateDependency:sha256Text(canonicalJson({snapshot:adoptedSnapshot,characters:adoptedCharacters})),dependencies:Object.fromEntries([...actual.facts.map(f=>[f.chapterId,f.sourceHash]),...adoptedDrafts.map(c=>[chapterIdentity(job.volume,c.number),c.version])]),
      planDependencies:Object.fromEntries(actual.plans.map(c=>[c.id,c.version])),unreviewed:actual.facts.some(f=>f.needsReview)}
  }
  function inputsChanged(root,job,index,allowUnreviewed=false) {
    const chapter=job.chapters[index],latest=inputsAt(root,job,index)
    return (chapter.dependencies&&canonicalJson(chapter.dependencies)!==canonicalJson(latest.dependencies))||
      (chapter.stateDependency&&chapter.stateDependency!==latest.stateDependency)||
      (chapter.planDependencies&&canonicalJson(chapter.planDependencies)!==canonicalJson(latest.planDependencies))||
      (!chapter.adopted&&Object.hasOwn(chapter,'targetVersion')&&chapter.targetVersion!==latest.targetVersion)||(!allowUnreviewed&&latest.unreviewed)
  }
  function completeTransaction(root,state,transaction) {
    assertNotModelRefusal(transaction.prose?.text)
    if(transaction.status==='completed')return{ok:true,prose:transaction.prose,alreadyCompleted:true,memory:'chapter-facts-updated',worldbookEffects:transaction.worldbookResult??'none'}
    const prose=transaction.prose, store=storeFor(root), absolute=store.path(prose.sourcePath,'write')
    if(transaction.status==='pending') {
      const current=existsSync(absolute)?sha256Text(readFileSync(absolute,'utf8')):null
      if(current!==transaction.previousFileHash&&current!==transaction.fileHash)throw Error('恢复失败：正文文件已变化，禁止覆盖')
      if(current!==transaction.fileHash)writeTextAtomic(absolute,transaction.raw)
      prose.fileHash=transaction.fileHash;transaction.status='prose-written';save(root,state)
    }
    if(!existsSync(absolute)||sha256Text(readFileSync(absolute,'utf8'))!==prose.fileHash)throw Error('恢复失败：正文文件版本冲突')
    if(transaction.memoryRaw) {
      const target=store.path(transaction.fact.memoryPath,'write'), current=existsSync(target)?sha256Text(readFileSync(target,'utf8')):null
      if(current!==transaction.previousMemoryHash&&current!==transaction.fact.memoryHash)throw Error('正文已写入，章节事实文件已变化；请复核双方内容后恢复')
      if(current!==transaction.fact.memoryHash)writeTextAtomic(target,transaction.memoryRaw)
    }
    const loaded=loadWorldbookState(root,{unit:'adopted_chapter_step'})
    if(loaded.pending)throw Error('正文已写入，世界书存在其他未结算效果；解决后恢复本章采纳')
    if(!(loaded.state.adoptedRecords??[]).includes(prose.id)&&!transaction.isRevision) {
      const actual=worldState(root)
      if(transaction.worldbookBase&&worldHash(actual)!==worldHash(transaction.worldbookBase)&&!repairLegacyWorldbookBase(root,state,transaction,actual))throw Error('正文已写入，世界书时效状态已变化；请复核后恢复采纳')
      applyTimedEffectDiff(actual,transaction.worldbookDiff);actual.position++
      actual.adoptedRecords=[...(loaded.state.adoptedRecords??[]),prose.id];saveWorldbookState(root,actual)
      transaction.worldbookResult='committed'
    }else transaction.worldbookResult=transaction.isRevision?'revision-kept-clock':'already-committed'
    state.prose=state.prose.filter(p=>p.id!==prose.id);state.prose.push(prose)
    state.drafts=(state.drafts??[]).filter(p=>p.id!==prose.id)
    state.facts=state.facts.filter(f=>f.chapterId!==prose.id)
    state.facts.push(transaction.fact??{chapterId:prose.id,volume:prose.volume,number:prose.number,sourceHash:prose.version,text:prose.text,summary:prose.text.slice(-1600),fields:[],evidence:{sourcePath:prose.sourcePath,hash:prose.fileHash},extraction:'source-text'})
    // The author keeps later adopted prose. Only derived memories become
    // invalid through their recorded source versions; no downstream review gate.
    const recoveredReason=transaction.reason
    transaction.status='completed';transaction.reason='';save(root,state)
    for(const job of state.jobs)if(job.kind==='prose'&&job.volume===prose.volume){
      const c=job.chapters.find(c=>c.number===prose.number&&c.version===prose.version)
      if(!c)continue
      c.adopted=true;c.publishedVersion=prose.version
      if(recoveredReason&&job.reason===recoveredReason){job.reason='';delete job.error}
      if(job.state==='paused'&&job.chapters.every(c=>c.state==='completed'||c.adopted))job.state='completed'
    }
    save(root,state)
    // Every revision of a complete unit may require a replacement memory, not only chapter 15.
    const number=Math.ceil(prose.number/15)
    try {unitMemories.enqueue(root,{volume:prose.volume,number,connectionId:transaction.memoryConnectionId,presetId:transaction.memoryPresetId,sessionId:transaction.sessionId})}catch(error){
      if(!['MEMORY_SOURCE_INCOMPLETE','MEMORY_SOURCE_MISSING','MEMORY_SOURCE_STALE'].includes(error.code)){
        state.memoryWarnings??={};state.memoryWarnings[`${prose.volume}:${number}`]={reason:error.message,code:error.code??'MEMORY_ENQUEUE_FAILED'};save(root,state)
      }
    }
    return {ok:true,prose,memory:'chapter-facts-updated',worldbookEffects:transaction.worldbookResult,transactionId:transaction.id}
  }
  function worldHash(state){return sha256Text(canonicalJson({unit:state.unit,position:state.position,sticky:state.sticky,cooldown:state.cooldown}))}
  function worldState(root){const loaded=loadWorldbookState(root,{unit:'adopted_chapter_step'});if(loaded.state.unit!=='adopted_chapter_step'){
    if(loaded.state.position||Object.keys(loaded.state.sticky).length||Object.keys(loaded.state.cooldown).length)throw Error('世界书时效单位与小说章节不同，请先在世界书屏处理时效状态')
    loaded.state.unit='adopted_chapter_step'
  }return structuredClone(loaded.state)}
  function provisionalWorldbook(root,job,prior) {
    const provisional=structuredClone(job.worldbookBase??worldState(root))
    // The base already includes formal chapters. Rewriting them neither ticks
    // the durable clock nor replays their effects, so prediction must agree.
    // Keep the creation-time identities separate from refreshed prose snapshots.
    const counted=new Set([...(provisional.adoptedRecords??[]),...(job.worldbookAdoptedChapterIds??[])])
    const versions=Object.fromEntries([...(job.sourceSnapshot?.runtime.prose??[]).map(p=>[p.id,p.version]),...prior.filter(c=>c.adopted).map(c=>[chapterIdentity(job.volume,c.number),c.version])])
    for(const c of prior){
      if(!c.adopted)continue
      const id=chapterIdentity(job.volume,c.number)
      if(counted.has(id)||c.targetFileVersion)continue
      counted.add(id)
      if(!c.needsReview&&c.effectSourceHash===c.version&&Object.entries(c.dependencies??{}).every(([id,version])=>versions[id]===version))applyTimedEffectDiff(provisional,c.diagnostics?.worldbook?.timedEffectDiff)
      provisional.position++
    }
    return provisional
  }
  function repairLegacyWorldbookBase(root,state,transaction,actual) {
    // Only repair the provable old revision-counting bug. Real worldbook edits
    // and timing effects still require review; never just accept the live clock.
    const job=state.jobs.findLast(j=>j.kind==='prose'&&j.volume===transaction.prose.volume&&j.chapters.some(c=>c.number===transaction.prose.number&&c.version===transaction.prose.version&&c.worldbookBase&&worldHash(c.worldbookBase)===worldHash(transaction.worldbookBase)))
    if(!job?.worldbookBase)return false
    const index=job.chapters.findIndex(c=>c.number===transaction.prose.number)
    const corrected=provisionalWorldbook(root,job,[...(job.branchBase??[]),...job.chapters.slice(0,index)])
    const base=transaction.worldbookBase,chapter=job.chapters[index]
    const inert=s=>s&&!Object.keys(s.sticky??{}).length&&!Object.keys(s.cooldown??{}).length
    if(!inert(base)||!inert(corrected)||transaction.worldbookDiff?.ops?.length||chapter.diagnostics?.worldbook?.timedEffectDiff?.ops?.length)return false
    if(base.position<=corrected.position||worldHash({...base,position:corrected.position})!==worldHash(corrected)||worldHash(corrected)!==worldHash(actual))return false
    transaction.worldbookBaseCorrection={reason:'legacy-revision-clock-offset',previous:structuredClone(base),at:new Date().toISOString()}
    transaction.worldbookBase=corrected;chapter.worldbookBase=structuredClone(corrected)
    return true
  }
  function refreshProseHistory(root,job,index) {
    if(!job.sourceSnapshot)return
    if(sha256Text(canonicalJson(job.sourceSnapshot))!==job.sourceSnapshotHash)throw workflowError('SNAPSHOT_UNAVAILABLE','冻结资料快照缺失或损坏，已保留检查点，不能混用新的资料')
    const refreshed=workflowRuntime(root,load(root))
    // Planning cards stay frozen for the batch, but unit-memory cards are
    // derived history. They can be created/replaced asynchronously after a
    // chapter is adopted; keep the frozen plan while refreshing only this
    // history projection so later chapters receive the newly valid whole-book
    // memory cards without requiring a new job.
    const liveProject=storeFor(root).read(),frozenProject=job.sourceSnapshot.project
    const liveMemories=(liveProject.cards??[]).filter(card=>card.type==='unit-memory')
    const frozenNonMemories=(frozenProject?.cards??[]).filter(card=>card.type!=='unit-memory')
    const project=frozenProject?{...frozenProject,cards:[...frozenNonMemories,...liveMemories]}:frozenProject
    job.sourceSnapshot=markWorkflowImmutable({...job.sourceSnapshot,project,runtime:{...job.sourceSnapshot.runtime,prose:refreshed.prose,facts:refreshed.facts,jobs:[]}})
    job.sourceSnapshotHash=sha256Text(canonicalJson(job.sourceSnapshot))
    // Future chapter inputs are prepared once, at dispatch, from the frozen
    // project and the newly committed history. Completed evidence is retained.
    job.actualSnapshots=job.chapters.map((item,at)=>at<=index?job.actualSnapshots[at]:null)
  }
  function publishProse(root, input, origin = 'manual') {
    assertNotModelRefusal(input.text)
    const store = storeFor(root), state = load(root), id = chapterIdentity(input.volume, Number(input.number))
    const canonical = state.prose.find(p => p.id === id)
    // Author repairs of existing formal text remain available while new writing is locked.
    if(!(origin!=='manual'&&input.validationPolicy)&&(origin!=='manual'||!canonical?.adopted))assertWorkflow(root,{kind:'prose',volume:input.volume},state)
    if (!store.catalogue(input.volume).chapters.some(c => c.number === input.number)) throw Error('章节不在当前卷')
    if (typeof input.text !== 'string' || !input.text.trim()) throw Error('正文不能为空')
    const previous = (state.drafts ?? []).find(p => p.id === id) ?? canonical
    if(!previous&&input.expectedVersion!=null)throw Error('正文已删除或版本已变化，请重新读取后保存')
    if (previous && previous.version !== input.expectedVersion) throw Error('正文版本冲突，请重新读取')
    if(state.transactions.some(t=>t.chapterId===id&&t.status!=='completed'))throw Error('此章有未完成采纳，请先恢复事务')
    if(state.externalSubmissions?.some(t=>t.chapterId===id&&!['completed','aborted','rolled-back'].includes(t.status)))throw Error('此章有未完成的旧正文提交，请先在提交结果中恢复事务')
    const text = input.text, version = sha256Text(text), sourcePath = canonical?.sourcePath??`main/${String(input.number).padStart(4, '0')}-${input.volume}.md`
    const absolute = store.path(sourcePath, 'write')
    if (canonical?.fileHash && (!existsSync(absolute) || sha256Text(readFileSync(absolute, 'utf8')) !== canonical.fileHash)) throw Error('正文文件版本已变化或已缺失，请重新导入')
    if (!canonical && existsSync(absolute)) throw Error('已存在正文文件，禁止覆盖')
    const prose = { id, volume: input.volume, number: input.number, text, version, sourcePath, origin, frontmatter:canonical?.frontmatter,
      adopted: input.adopt === true, dependencies:origin === 'ai' ? input.dependencies : undefined, history: [...(previous?.history ?? []), ...(previous ? [{ text: previous.text, version: previous.version, adopted: previous.adopted }] : [])] }
    if (!prose.adopted) {
      state.drafts = [...(state.drafts ?? []).filter(p => p.id !== id), prose]
      save(root, state); return { ok: true, prose, memory: 'not-adopted', worldbookEffects: 'none' }
    }
    const raw = `${canonical?.frontmatter??`---\nid: ${id}\nchapter_id: ${id}\nvolume: ${input.volume}\nchapter: ${input.number}\nstatus: committed\n---\n`}${text}`
    const retainedFact=canonical?.version===version?state.facts.find(fact=>fact.chapterId===id&&fact.sourceHash===version):null
    const extraction = input.review?.sourceHash === version ? normalizeWorkflowReview(input.review, text).facts : retainedFact?.fields??[]
    const fact={chapterId:id,volume:prose.volume,number:prose.number,sourceHash:version,text,summary:input.review?.sourceHash===version?input.review.summary??text.slice(-1600):retainedFact?.summary??text.slice(-1600),fields:extraction,evidence:{sourcePath,hash:sha256Text(raw)},extraction:extraction.length?'quoted-model-facts':'source-text'}
    fact.memoryPath=`memory/chapter-facts/${id}.md`
    const memoryRaw=`---\nchapter_id: ${id}\nsource_hash: ${version}\nsource_path: ${sourcePath}\n---\n# 第${input.number}章实际记录\n\n${fact.summary}\n\n## 带正文证据的状态\n\n\`\`\`json\n${JSON.stringify(extraction,null,2)}\n\`\`\`\n`
    fact.memoryHash=sha256Text(memoryRaw)
    const transaction = { id: randomUUID(), chapterId: id, status: 'pending', version, prose, raw, fact,memoryRaw,previousMemoryHash:state.facts.find(f=>f.chapterId===id)?.memoryHash??null, worldbookDiff:input.worldbookDiff,worldbookBase:input.worldbookBase,isRevision:!!canonical?.adopted,previousVersion:canonical?.version,fileHash:sha256Text(raw),previousFileHash:canonical?.fileHash??null, startedAt: new Date().toISOString(),memoryConnectionId:input.connectionId,memoryPresetId:input.presetId,sessionId:input.sessionId }
    state.transactions.push(transaction); save(root, state)
    try {
      return completeTransaction(root,state,transaction)
    } catch (error) {
      const clean=load(root),pending=clean.transactions.find(tx=>tx.id===transaction.id)
      if(pending&&pending.status!=='completed'){pending.reason=error.message;save(root,clean)}
      throw error
    }
  }
  function continuationText(job,text){
    if(!job.selection)return text
    const {text:original,from,to}=job.selection,before=original.slice(0,from),after=original.slice(to)
    if(!text.startsWith(before)||!text.endsWith(after)||text.length<before.length+after.length)throw Error('选段外正文已变化，请重新选择改写范围')
    return text.slice(before.length,text.length-after.length)
  }
  function buildGenerationRequest(root,job,index,sessionId,state=load(root)) {
    const chapter=job.chapters[index]
        const actual = context(root, job.volume, chapter.number,{preparation:job.kind!=='prose',globalPreparation:job.blueprintVersion===1,characterIds:job.characterIds,preparationPhase:job.kind==='preparation'&&VARIANT_PHASES.includes(job.phase)?job.phase:undefined})
        checkedPlanningCast(root,job)
        const upstreamCards=checkedPlanningSources(root,job)
        if (actual.plans.some(p => job.baseline[p.id] !== p.version&&(job.baseline[p.id]!==undefined||p.version))) throw Error('准备卡片已变化。正文和片段已保留，请复核后用当前设定恢复')
        // Only adopted history is a source for later generation. Completed
        // drafts remain recoverable UI state, but their prose/facts must not
        // become implicit context before the author explicitly adopts them.
        const completedDrafts=job.chapters.slice(0,index).filter(c=>c.state==='completed'&&!c.adopted)
        if(job.kind==='prose'&&!chapter.generated)validateProseCharacterSelection(root,job.volume,job.characterIds)
        const request = { root, auditJobId:job.id, sessionId, volume: job.volume, number: chapter.number, contractId: job.kind === 'prose' ? 'prose-v1' : 'preparation-v1', generationSeed: job.generationSeed??Number.parseInt(sha256Text(job.id).slice(0, 8), 16), generationTime: job.generationTime??job.startedAt, taskType: job.kind === 'prose' ? 'prose' : 'setting',
          kind: job.kind, phase: job.phase, blueprintVersion:job.blueprintVersion,blueprintSchemaVersion:job.blueprintSchemaVersion,blueprintMode:job.blueprintMode,planningVersion:job.planningVersion,planningSchemaVersion:job.planningSchemaVersion,workStructure:job.workStructure, instructions: job.instructions, targetLength: job.targetLength,continuation:chapter.continuation,
          connectionId: job.connectionId, presetId: job.presetId, characterIds:job.characterIds,
          // The unified prompt builder owns blocks ①–⑨. Unadopted drafts are
          // deliberately excluded; only an explicit adoption commits them
          // to formal history and facts.
          contextVersion:3,previousBlockHashes:job.previousBlockHashes,
          source:job.source?{id:job.source.id,name:job.source.name,kind:'character',hash:job.source.hash,text:job.source.text}:undefined,variant:job.variant?{attempt:job.variant.attempt,phase:job.phase}:undefined,variantRetry:chapter.variantRetry??0,
          userMap: job.userMap, count: job.supplementBase?job.candidateCount-job.supplementBase.cards.length:job.candidateCount, mode: job.mode, selection: chapter.autoRevisionCount ? undefined : job.selection,
          rewriteSource:chapter.sourceText,revisionFindings:chapter.revisionFindings,revisionNotes:chapter.revisionInstructions,castExclusions:characters.castFor(root,job.volume).excluded }
        // Preserve the former diagnostic view for injected/custom generators.
        // Keep it non-enumerable so the production generator's boundary spread
        // cannot mistake it for a caller-supplied complete prompt.
        Object.defineProperty(request,'context',{enumerable:false,configurable:true,get:()=>actual.text})
        if(job.workStructure){
          const current=storeFor(root).read().volumes
          if(current.length!==job.workStructure.volumeCount||current.find(v=>v.id===job.volume)?.chapterCount!==job.workStructure.chapterCount)throw Error('作品篇幅已变化，请重新创建准备任务')
        }
        request.upstreamCards=planningDescriptors(upstreamCards)
        request.polishCards=checkedPolishCards(root,job)
        if(job.polishTargets){request.polishTargets=job.polishTargets;if(['P5','P6'].includes(job.phase))request.unitNumbers=job.polishTargets.map(c=>c.number)}
        request.incrementalVersion=job.incrementalVersion
        request.existingCards=job.existingCards
        request.characterIdentities=job.characterIdentities
        request.characterGenerationVersion=job.characterGenerationVersion
        if(chapter.improvement){
          const source = chapter.version===chapter.improvement.sourceVersion ? chapter : chapter.history?.findLast(item=>item.version===chapter.improvement.sourceVersion)
          if(!source?.text||sha256Text(source.text)!==chapter.improvement.sourceVersion)throw Error('待改进的原始候选不可用，请刷新后重新选择')
          request.preparationImprovement={text:source.text,sourceVersion:chapter.improvement.sourceVersion,reason:chapter.improvement.reason}
          const plan=planPreparationReview(source.text,{...preparationOptions(job),protected:chapter.improvement.protected})
          if(!plan)throw Error('没有可复核的候选缺陷')
          if(plan.recover)request.preparationImprovement.recover=true
          request.preparationImprovement.targets=plan.targets
          request.preparationImprovement.locked=plan.locked
          request.preparationImprovement.protected=chapter.improvement.protected??[]
          // Repairs preserve the existing design, instead of requesting a variant.
          request.variant=undefined;request.variantRetry=0
        }
        // Conversations are an activity log, not accepted story material.
        // Explicit repair, supplement and polish inputs above retain their
        // designated targets; unrelated proposals must not re-enter block ⑪.
        request.task=taskForRequest(request,{unitNumbers:request.unitNumbers??(['P5','P6'].includes(job.phase)?Array.from({length:request.count},(_,i)=>i+1):undefined)})
        request.frozenConfig=job.frozenConfigs?.[request.taskType]
        const unresolvedFactIds=unresolvedCharacterFactIds(root,job.volume,chapter.number,actual.facts)
        request.confirmedFacts=actual.facts.filter(f=>!f.needsReview&&!factHasCharacterConflict(f,unresolvedFactIds)).slice(-8).map(f=>f.summary)
        request.knownFacts=actual.facts.filter(f=>!f.needsReview).flatMap(f=>(f.fields??[]).map((field,index)=>({field,id:`${f.chapterId}:${index}`}))).filter(item=>confirmedField(item.field)&&!unresolvedFactIds.has(item.id)).map(({field:v})=>`${v.entity}:${v.field}:${v.value}`)
        if(job.kind==='prose') {
          const provisional=provisionalWorldbook(root,job,job.chapters.slice(0,index).filter(c=>c.state==='completed'))
          request.worldbookState=provisional;chapter.worldbookBase=provisional
        }
    return {request,actual,completedDrafts}
  }
  function freezeProseSources(root, job, state) {
    job.sourceSnapshot = markWorkflowImmutable(structuredClone({project:storeFor(root).read(),runtime:{prose:workflowRuntime(root,state).prose,facts:state.facts,jobs:[]}}))
    job.sourceSnapshotHash=sha256Text(canonicalJson(job.sourceSnapshot))
    job.actualSnapshots=job.chapters.map(()=>null)
  }
  async function freezeProseModels(root,job,sessionId){
    const frozen={}
    const request=proseRequest(root,job,0,sessionId)
    if(!job.checkOnly)frozen.prose=await generate.freeze(request)
    if(job.validationPolicy.rounds)frozen.review=await generate.freeze({...request,kind:'prose-validation',taskType:'review',mode:'revise',contractId:'prose-validation-v1',prosePresetSnapshot:frozen.prose?{binding:frozen.prose.binding,revision:frozen.prose.revision}:undefined,task:taskDescriptor({kind:'prose-validation',volume:job.volume,number:job.chapters[0].number,mode:'revise',instructions:job.instructions,targetLength:job.targetLength,contractId:'prose-validation-v1'})})
    job.frozenEnvironments=markWorkflowImmutable(frozen)
    job.frozenEnvironmentsHash=sha256Text(canonicalJson(frozen))
  }
  function frozenChapterSources(root,job,number) {
    const {project,runtime}=job.sourceSnapshot,order=Number(job.volume.split('-')[1])
    const facts=runtime.facts.filter(f=>Number(f.volume.split('-')[1])<order||f.volume===job.volume&&f.number<number)
      .filter(f=>runtime.prose.some(p=>p.id===f.chapterId&&p.adopted&&p.version===f.sourceHash&&!p.sourceMissing&&!responseRefusalCode(p.text)))
      .filter(f=>!f.memoryPath||existsSync(storeFor(root).path(f.memoryPath))&&sha256Text(readFileSync(storeFor(root).path(f.memoryPath),'utf8'))===f.memoryHash)
      .map(f=>({...f,needsReview:!!runtime.prose.find(p=>p.id===f.chapterId)?.needsReview}))
      .sort((a,b)=>Number(a.volume.split('-')[1])-Number(b.volume.split('-')[1])||a.number-b.number)
    const plans=project.cards.filter(c=>!c.missing&&c.type!=='character'&&(c.scope==='global'||c.volume===job.volume||c.volumes?.includes(job.volume))&&
      (c.type!=='chapter'||c.number===number)&&(!['unit','chapter-collection'].includes(c.type)||c.number===Math.ceil(number/15))&&
      (c.type!=='plot-material'||c.status==='planned'||c.status==='background')&&
      !(c.type==='world'&&c.volume&&Number(c.volume.split('-')[1])>order)&&
      (!c.availableFrom||Number(c.availableFrom.volume.split('-')[1])<order||c.availableFrom.volume===job.volume&&c.availableFrom.number<=number))
    return markWorkflowImmutable({facts,plans})
  }
  function proseRequest(root,job,index,sessionId) {
    if(!job.sourceSnapshot || sha256Text(canonicalJson(job.sourceSnapshot))!==job.sourceSnapshotHash)throw workflowError('SNAPSHOT_UNAVAILABLE','冻结资料快照缺失或损坏，已保留检查点，不能混用新的资料')
    if(job.frozenEnvironmentsHash&&sha256Text(canonicalJson(job.frozenEnvironments))!==job.frozenEnvironmentsHash)throw workflowError('SNAPSHOT_UNAVAILABLE','冻结模型或预设快照损坏，请保留任务记录并新建任务')
    const chapter=job.chapters[index],prior=[...(job.branchBase??[]),...job.chapters.slice(0,index)]
    const rewrite=chapter.regenerationFallback?.used?{mode:'generate',source:undefined}:selectRewriteSource(chapter.sourceText,job.targetLength)
    if(prior.some(c=>c.state!=='completed'&&!c.adopted||responseRefusalCode(c.text)))throw workflowError('CHAPTER_TEXT_UNAVAILABLE','前章尚无完整正文，禁止跨章生成')
    const snapshot=job.actualSnapshots[index]??(job.actualSnapshots[index]=frozenChapterSources(root,job,chapter.number))
    const actual={...snapshot,facts:snapshot.facts.filter(f=>!job.sourceSnapshot.runtime.prose.some(p=>p.id===f.chapterId&&responseRefusalCode(p.text)))}
    const adoptedPrior=prior.filter(c=>c.adopted===true)
    chapter.dependencies=Object.fromEntries([...actual.facts.map(f=>[f.chapterId,f.sourceHash]),...adoptedPrior.map(c=>[chapterIdentity(job.volume,c.number),c.version])])
    chapter.planDependencies=Object.fromEntries(actual.plans.map(c=>[c.id,c.version]))
    const provisional=provisionalWorldbook(root,job,adoptedPrior)
    chapter.worldbookBase=provisional
    const request={root,auditJobId:job.id,sessionId,kind:'prose',contractId:'prose-v1',taskType:'prose',volume:job.volume,number:chapter.number,
      instructions:job.instructions,targetLength:job.targetLength,characterIds:job.characterIds,connectionId:job.connectionId,presetId:job.presetId,
      mode:job.selection?'revise':chapter.continuation?'continue':rewrite.mode,selection:job.selection,continuation:chapter.continuation,rewriteSource:job.selection||chapter.continuation?undefined:rewrite.source,
      rewriteFallback:chapter.regenerationFallback?.used||undefined,
      validationPolicy:job.validationPolicy,validationTaskId:job.id,sourceSnapshot:job.sourceSnapshot,frozenEnvironment:job.frozenEnvironments?.prose,
      worldbookState:provisional,
      generationSeed:job.generationSeed??Number.parseInt(sha256Text(job.id).slice(0,8),16),generationTime:job.generationTime??job.startedAt,
      compilationId:!chapter.continuation&&!job.validationPolicy.chapterOutline?job.previewCompilations?.[chapter.number]:undefined}
    request.task=taskDescriptor(request)
    const unresolvedFactIds=unresolvedCharacterFactIds(root,job.volume,chapter.number,actual.facts)
    request.confirmedFacts=actual.facts.filter(f=>!f.needsReview&&!factHasCharacterConflict(f,unresolvedFactIds)).map(f=>f.summary)
    request.knownFacts=actual.facts.filter(f=>!f.needsReview).flatMap(f=>(f.fields??[]).map((field,index)=>({field,id:`${f.chapterId}:${index}`}))).filter(item=>confirmedField(item.field)&&!unresolvedFactIds.has(item.id)).map(({field:f})=>`${f.characterId??f.entity}:${f.field}:${f.value}`)
    const sources=collectContextSources(request,job.sourceSnapshot)
    request.evidenceSources=[...sources.global,...sources.world,...sources.volume,...sources.memories,...sources.previousProse,...sources.currentProse]
    Object.defineProperty(request,'context',{enumerable:false,get:()=>createPromptSnapshot(request,job.sourceSnapshot).messages.map(m=>m.content).join('\n\n')})
    return request
  }
  function proseOutlineRequest(request) {
    const outline={...request,kind:'prose-outline',taskType:'prose',contractId:'prose-outline-v1',compilationId:undefined,auditResultId:undefined,ephemeralPrompt:true,
      mode:'generate',continuation:undefined,rewriteSource:undefined,selection:undefined,
      instructions:`${request.instructions||'依据已保存资料创作'}\n\n请为本章生成章纲。`}
    outline.task=taskDescriptor(outline)
    return outline
  }
  function parseProseOutline(raw) {
    let value
    try { value=parseStructuredModelOutput(raw,{label:'章纲',matchesResult:item=>Array.isArray(item?.beats)}) } catch { throw Error('章纲响应不是有效 JSON，本章未发送正文请求') }
    const text=value&&typeof value==='object'&&!Array.isArray(value)
    const nonempty=part=>typeof part==='string'&&part.trim().length>0
    const valid=text&&nonempty(value.purpose)&&nonempty(value.endingHook)&&Array.isArray(value.beats)&&value.beats.length===4&&
      value.beats.every((beat,index)=>beat&&beat.stage===['开端','推进','转折','收束'][index]&&['scene','action','conflict','turn'].every(key=>nonempty(beat[key])))&&
      Array.isArray(value.characterChanges)&&value.characterChanges.length>0&&value.characterChanges.every(nonempty)&&
      Array.isArray(value.continuity)&&value.continuity.length>0&&value.continuity.every(nonempty)
    if(!valid)throw Error('章纲字段不完整或结构不符合要求，本章未发送正文请求')
    return value
  }
  async function* generateProseWithOutline(request,token,outlineCache) {
    if(request.kind!=='prose'||!request.validationPolicy?.chapterOutline){yield* generate(request,token);return}
    let outline=request.rewriteFallback?outlineCache?.get(request.number):undefined
    if(!outline){
      let raw='',finish,dispatched=false,usage
      try {
        for await(const chunk of generate(proseOutlineRequest(request),token)) {
          if(chunk.requestReset){raw='';finish=undefined;usage=undefined}
          if(token?.cancelled)throw Error('章纲请求已取消')
          if(chunk.requestDispatched)dispatched=true
          if(chunk.usage)usage=mergeUsageSnapshot(usage,chunk.usage)
          raw+=chunk.text??'';finish=chunk.finish_reason??finish
        }
      } catch(error) {
        yield {outlineRequest:{status:dispatched?'unknown':'failed',dispatched,usage,reason:String(error.message??error).slice(0,500)}}
        error.code??='PROSE_OUTLINE_FAILED'
        throw error
      }
      if(finish&&finish!=='stop') {
        yield {outlineRequest:{status:'failed',dispatched,usage,reason:`章纲请求未正常结束（${finish}）`}}
        const error=Error(`章纲请求未正常结束（${finish}），本章未发送正文请求`);error.code='PROSE_OUTLINE_FAILED';throw error
      }
      try {outline=parseProseOutline(raw)} catch(error) {
        yield {outlineRequest:{status:'failed',dispatched,usage,reason:error.message}}
        error.code='PROSE_OUTLINE_FAILED';throw error
      }
      yield {outlineRequest:{status:'completed',dispatched,usage}}
      outlineCache?.set(request.number,outline)
    }
    const outlineText=JSON.stringify(outline)
    const withOutline={...request,instructions:`${request.instructions||'依据已保存资料创作'}\n\n【本轮创作要求：临时章纲】\n${outlineText}\n只将其作为本章执行规划；不得把规划描述成已经发生的事实。`,ephemeralPrompt:true}
    withOutline.task=taskDescriptor(withOutline)
    yield* generate(withOutline,token)
  }
  async function executeProse(root,id,sessionId) {
    const key=`${root}:${id}`,token=new CancellationToken(),control={token,pause:false,stop:false}
    // Temporary chapter outlines live only in this execution. A missing-source
    // fallback reuses the same outline, so it adds one prose request, not two.
    const outlineCache=new Map()
    const executeGenerate=async function*(request,cancellation){yield* generateProseWithOutline(request,cancellation,outlineCache)}
    executeGenerate.tracksDispatch=!!generate?.tracksDispatch
    executeGenerate.streamScheduled=!!generate?.streamScheduled
    active.set(key,control);let release=()=>{}
    try {
      release=acquireActivity(root,'workflow-v2',id)
      let job=jobOf(load(root),id)
      for(let index=0;index<job.chapters.length;index++){
        if(control.stop||control.pause)break
        const chapter=job.chapters[index]
        // An adopted chapter normally needs no further work, but a host crash
        // can leave its generation or validation checkpoint in `running` /
        // `returned`.  Those checkpoints must be reconciled so the unknown
        // request is recorded and the job can finish deterministically.
        const hasUnresolvedCheckpoint=['running','returned'].some(status =>
          chapter.generation?.status===status || (chapter.validationRounds??[]).some(round=>round.status===status))
        // A generated chapter is persisted as `completed` just before the
        // formal adoption transaction runs.  If the host stops in that
        // window, the chapter is complete but still not adopted; resuming
        // must re-enter the pipeline so the existing checkpoint can be
        // published.  Check-only jobs intentionally remain author-controlled.
        if(!responseRefusalCode(chapter.text)&&((chapter.adopted&&!hasUnresolvedCheckpoint)||job.checkOnly&&chapter.state==='completed'&&!hasUnresolvedCheckpoint)){
          // Recovery can commit a chapter outside this execution loop. Bring
          // later inputs up to date before skipping its finished checkpoint.
          if(chapter.adopted)refreshProseHistory(root,job,index)
          continue
        }
        requireRecovered(load(root),job.volume,job.chapters[index].number)
        if(!job.checkOnly&&(index===0||Math.ceil(job.chapters[index-1].number/15)!==Math.ceil(chapter.number/15))){
          await unitMemories.flushBefore(root,{volume:job.volume,chapter:chapter.number,ownerKey:key,token,connectionId:job.connectionId,presetId:job.presetId,sessionId})
          if(control.stop||control.pause)break
          refreshProseHistory(root,job,index-1)
        }
        // A normal (non-preview) batch may finish a derived unit-memory job
        // between two chapter requests. Refresh the runtime history and only
        // the derived memory-card projection before compiling the next request;
        // frozen planning cards and the preview/send contract remain intact.
        if(!job.previewCompilations?.[job.chapters[index].number])refreshProseHistory(root,job,index-1)
        const request=proseRequest(root,job,index,sessionId)
        let persistedRevision
        const persist=({chapterOnly=false}={})=>{
          if(chapterOnly && persistedRevision!==undefined){
            const next=sqliteFor(root)?.writeChapterProgress(id,job.chapters[index],persistedRevision)
            if(next!=null){
              persistedRevision=next
              readStateScope=null
              return
            }
          }
          const state=load(root),at=state.jobs.findIndex(j=>j.id===id)
          if(at<0)throw Error('任务已移除')
          state.jobs[at]=job
          save(root,state)
          persistedRevision=state.revision
        }
        const runAttempt=async attemptRequest=>{
          let completed=await runProseChapter({job,index,generate:executeGenerate,token,control,request:attemptRequest,persist})
          if(!completed&&canRegenerateWithoutSource(job,chapter,attemptRequest,control)){
            prepareRegenerationWithoutSource(job,chapter);persist()
            const fallbackRequest=proseRequest(root,job,index,sessionId)
            completed=await runProseChapter({job,index,generate:executeGenerate,token,control,request:fallbackRequest,persist})
          }
          return completed
        }
        let completed=await runAttempt(request)
        // A preview compilation is an optimization and must never make the
        // author recover a batch manually. If the immutable request record is
        // rejected as stale before dispatch, no model call has happened; drop
        // only that compilation and retry the same chapter once with the
        // frozen task snapshot. This covers internal refreshes (for example a
        // derived worldbook revision) that can change a fingerprint between
        // preview and send while preserving the normal stale-preview guard for
        // an actual user change.
        if(!completed && !control.stop && !control.pause && !token.cancelled && request.compilationId && job.chapters[index].generation?.code==='PREVIEW_STALE' && job.chapters[index].generation.dispatched===false){
          const failedGeneration=job.chapters[index].generation
          job.chapters[index].previousAttempts=[...(job.chapters[index].previousAttempts??[]),{generation:failedGeneration,validationRounds:[]}]
          delete job.chapters[index].generation
          delete job.chapters[index].validationRounds
          delete job.chapters[index].selectedVersion
          job.chapters[index].text='';job.chapters[index].version=sha256Text('');job.chapters[index].generated=false;job.chapters[index].state='pending'
          job.chapters[index].executionState='generating';job.reason='';delete job.error
          delete job.previewCompilations[request.number]
          persist()
          const retryRequest=proseRequest(root,job,index,sessionId)
          completed=await runAttempt(retryRequest)
        }
        const maxRetries=job.validationPolicy.autoRetry
        let retries=0
        while(!completed&&!control.stop&&!control.pause&&!token.cancelled&&
          (maxRetries==='until-success'||retries<maxRetries)&&
          job.chapters[index].generation?.status==='failed'&&
          !job.chapters[index].generation.retryExhausted&&!job.chapters[index].generation.retryTerminal&&!['AUTH','PERMISSION','BAD_REQUEST','INVALID_REQUEST','NOT_FOUND','QUOTA','MODEL_NOT_CONFIGURED','CONTEXT_WINDOW_EXCEEDED','CONTEXT_BUDGET_EXCEEDED','ADAPTER_INVALID_STREAM','ADAPTER_INVALID_RESPONSE','MODEL_REFUSAL','MODEL_INPUT_MISSING','CONTENT_FILTER','PREVIEW_STALE','PROSE_OUTLINE_FAILED'].includes(job.chapters[index].generation.code)) {
          if(maxRetries==='until-success'){
            const delay=Math.min(30000,1000*2**Math.min(retries,5))
            for(let elapsed=0;elapsed<delay&&!token.cancelled&&!control.stop&&!control.pause;elapsed+=100)await new Promise(resolve=>setTimeout(resolve,100))
            if(token.cancelled||control.stop||control.pause)break
          }
          const failed=job.chapters[index]
          job.chapters[index].previousAttempts=[...(failed.previousAttempts??[]),{generation:failed.generation,validationRounds:failed.validationRounds??[],outlineRequests:failed.outlineRequests??[]}]
          const continuation=failed.continuation
          delete failed.generation;delete failed.validationRounds;delete failed.selectedVersion
          delete failed.outlineRequests
          failed.text='';failed.version=sha256Text('');failed.generated=false;failed.state='pending';failed.executionState='generating'
          failed.continuation=continuation
          delete failed.responseRejected;delete failed.rejectedResponse;delete failed.review;delete failed.provisionalFacts
          job.reason='';delete job.error;delete job.missingChapter
          retries++;job.attempt=(job.attempt??0)+1;persist()
          const retryRequest=proseRequest(root,job,index,sessionId)
          completed=await runAttempt(retryRequest)
        }
        if(!completed){
          if(!control.stop&&!control.pause){
            const current=job.chapters[index]
            // A partial draft may fail again during validation. The last
            // failed repair, not just the earlier stream, explains the pause.
            const validation=current.validationRounds?.findLast(step=>step.status==='failed')
            const step=validation??current.generation
            report(root,{...step,message:step?.reason??job.reason},{kind:validation?'prose-validation':'prose',number:chapter.number})
          }
          break
        }
        for(const step of chapter.validationRounds??[])if(step.status==='failed')report(root,{...step,errorId:step.errorId??step.id,message:step.reason},{kind:'prose-validation',number:chapter.number})
        const finalChapter=job.chapters[index]
        const wasAdopted=finalChapter.adopted===true
        // A check-only task evaluates an existing draft/formal chapter. It must
        // leave adoption to the author (and must not create a duplicate history
        // entry or replay world-book effects). Fresh generation/rewrite tasks,
        // however, publish their checked final text immediately.
        if(!job.checkOnly&&!wasAdopted){
          const latest=load(root),existing=(latest.drafts??[]).find(p=>p.volume===job.volume&&p.number===finalChapter.number)??latest.prose.find(p=>p.volume===job.volume&&p.number===finalChapter.number)
          const formal=latest.prose.find(p=>p.volume===job.volume&&p.number===finalChapter.number)
          if((existing?.version??null)!==(finalChapter.publishedVersion??finalChapter.targetVersion??null)||(formal?.version??null)!==(finalChapter.publishedVersion??(Object.hasOwn(finalChapter,'targetFileVersion')?finalChapter.targetFileVersion:finalChapter.targetVersion??null)))throw Error('目标正文版本在任务创建后已变化，请基于当前正文新建修订任务；候选已保留')
          const adopted=publishProse(root,{volume:job.volume,number:finalChapter.number,text:finalChapter.text,adopt:true,
            expectedVersion:existing?.version??null,dependencies:finalChapter.dependencies,review:finalChapter.review,
            validationPolicy:job.validationPolicy,worldbookDiff:finalChapter.effectSourceHash===finalChapter.version?finalChapter.diagnostics?.worldbook?.timedEffectDiff:undefined,
            worldbookBase:finalChapter.worldbookBase,connectionId:job.connectionId,presetId:job.presetId,sessionId},'ai')
          finalChapter.adopted=true;finalChapter.publishedVersion=adopted.prose.version
          // The next chapter in a sequential batch now sees this committed text,
          // facts, memory and world-book state as ordinary adopted history.
          refreshProseHistory(root,job,index)
        }
        persist()
      }
      const latest=load(root);latest.jobs[latest.jobs.findIndex(j=>j.id===id)]=job
      job.state=control.stop?'interrupted':job.chapters.every(c=>c.state==='completed'||c.adopted)?'completed':'paused'
      if(job.state==='completed')job.reason=''
      save(root,latest)
    } catch(error){const state=load(root),job=jobOf(state,id);job.state=control.stop?'interrupted':'paused';job.reason=error.message;job.error={code:error.code??'PROSE_EXECUTION_FAILED'};save(root,state);if(!control.stop&&!['MEMORY_UPDATE_REQUIRED','CANCELLED'].includes(error.code))report(root,error,{kind:'prose',number:job.chapters.find(c=>!c.adopted)?.number})}
    finally{active.delete(key);release();void unitMemories.drain(root)}
  }
  async function execute(root, id, sessionId) {
    if(jobOf(load(root),id).kind==='prose')return executeProse(root,id,sessionId)
    const key = `${root}:${id}`, token = new CancellationToken(), control = { token, pause: false, stop: false }
    active.set(key, control)
    let release = () => {}
    try {
      release = acquireActivity(root, 'workflow-v2', id)
      let state = load(root), job = jobOf(state, id)
      if(upgradeExclusions(root,job))save(root,state)
      for (let index = 0; index < job.chapters.length; index++) {
        state = load(root); job = jobOf(state, id)
        checkWorkflowSnapshot(root,job,state)
        let chapter = job.chapters[index]
        if (chapter.state === 'completed' || chapter.adopted) continue
        if (control.pause || control.stop) break
        if(job.kind==='prose')requireRecovered(state,job.volume,chapter.number)
        if(job.kind==='preparation'){
          refreshVariant(root,state,job)
          if(job.incrementalVersion===1)job.existingCards=incrementalEntries(root,state,job.phase,job.volume,job.id)
          save(root,state)
        }
        const {request,actual,completedDrafts}=buildGenerationRequest(root,job,index,sessionId,state)
        request.compilationId=!request.preparationImprovement&&!chapter.variantRetry&&!chapter.autoRevisionCount&&!chapter.continuation?job.previewCompilations?.[job.phase==='P6'?'batch':chapter.number]:undefined
        let finish=''
        const inputs=inputsAt(root,job,index)
        chapter.dependencies=inputs.dependencies;chapter.planDependencies=inputs.planDependencies;chapter.stateDependency=inputs.stateDependency
        if(chapter.generated)chapter.targetVersion=inputs.targetVersion
        if(!chapter.generated&&chapter.improvement?.automatic)job.preparationAutoReview.rounds++
        save(root,state)
        if (!chapter.generated) {
        if (job.kind !== 'prose') job.replyBase = null
        chapter.history = [...(chapter.history ?? []), ...(chapter.text||chapter.streamDiagnostics ? [{ text: chapter.text, version: chapter.version, state: chapter.state,...(chapter.streamDiagnostics?{streamDiagnostics:chapter.streamDiagnostics}:{}) }] : [])]
        chapter.text = chapter.continuation??''; chapter.state = 'running';chapter.usage={};chapter.finishReason='';delete chapter.responseRejected
        delete chapter.streamDiagnostics
        const unitBatch=job.planningVersion===1&&job.phase==='P6'&&!request.preparationImprovement
        if(!unitBatch){chapter.requestUsages??=[];chapter.requestUsages.push(null)}
        save(root, state)
        if (!generate) throw Error('尚未接入模型生成')
        let buffered='',lastCheckpoint=0
        const flush=()=>{if(!buffered)return;state=load(root);job=jobOf(state,id);chapter=job.chapters[index];chapter.text+=buffered;buffered='';chapter.version=sha256Text(chapter.text);save(root,state);lastCheckpoint=Date.now()}
        try {for await (const chunk of (unitBatch?generateUnitChapters(request,token,control,id,index):generate(request, token))) {
          if(chunk.requestReset){state=load(root);job=jobOf(state,id);chapter=job.chapters[index];buffered='';finish='';chapter.text='';chapter.usage=undefined;chapter.version=sha256Text('');save(root,state)}
          buffered+=chunk.text??''
          if(chunk.finish_reason)finish=chunk.finish_reason
          if(!control.stop&&Date.now()-lastCheckpoint<100&&!chunk.progressCheckpoint&&!chunk.diagnostics&&!chunk.finish_reason&&!chunk.usage&&!chunk.streamDiagnostics)continue
          flush()
          state = load(root); job = jobOf(state, id); chapter = job.chapters[index]
          if(chunk.completedUnitText){chapter.text=chunk.completedUnitText;chapter.version=sha256Text(chapter.text)}
          if (chunk.diagnostics) {chapter.diagnostics = chunk.diagnostics;if(chunk.diagnostics.configHash){job.frozenConfigs??={};job.frozenConfigs[request.taskType]??=chunk.diagnostics.configHash}}
          if(chunk.streamDiagnostics)chapter.streamDiagnostics=chunk.streamDiagnostics
          if (chunk.finish_reason) finish = chunk.finish_reason
          if(chunk.usage&&typeof chunk.usage==='object'&&!Array.isArray(chunk.usage)){
            chapter.usage=mergeUsageSnapshot(chapter.usage,chunk.usage)
            if(unitBatch)chapter.usageNormalized=aggregateUsage(preparationUsages(chapter),chapter.diagnostics?.connectionId??null)
            else {
              chapter.requestUsages[chapter.requestUsages.length-1]=chapter.usage
              chapter.usageNormalized=aggregateUsage(preparationUsages(chapter),chapter.diagnostics?.connectionId??null)
            }
          }
          chapter.finishReason=finish
          save(root, state)
          if(control.stop)break
        }}finally{flush()}
        state = load(root); job = jobOf(state, id); chapter = job.chapters[index]
        if (control.stop) { restoreImprovementSource(chapter);chapter.state = 'interrupted';save(root,state);break }
        try {checkWorkflowSnapshot(root,job,state)}catch(error){
          if(job.kind==='prose'&&finish==='stop'&&chapter.text.trim()){
            chapter.generated=true;chapter.state='completed';chapter.needsReview=true;save(root,state)
          }
          throw error
        }
        if(control.pause&&unitBatch){restoreImprovementSource(chapter);chapter.state='incomplete';save(root,state);break}
        try {
          if (!chapter.text.trim() || finish !== 'stop') throw Error(finish === 'length' ? '达到模型输出上限，片段已保留；请续写或重新生成' : '未收到完整结束标记，片段已保留')
          if(request.preparationImprovement){
            const repairOptions={...preparationOptions(job),protected:request.preparationImprovement.protected,recover:request.preparationImprovement.recover}
            const merged=mergePreparationImprovement(request.preparationImprovement.text,chapter.text,repairOptions)
            if(merged!==chapter.text){
              chapter.history=[...(chapter.history??[]),{text:chapter.text,version:chapter.version,state:'improvement-response'}]
              chapter.text=merged;chapter.version=sha256Text(merged)
            }
            chapter.improvement.protected=[...new Set([...(chapter.improvement.protected??[]),...preparationImprovementProtection(merged,preparationOptions(job))])]
            chapter.improvement.mergedVersion=chapter.version
          }
        }catch(error){
          if(chapter.improvement?.automatic){
            restoreImprovementSource(chapter)
            if(scheduleAutomaticImprovement(job,chapter,error.message)){save(root,state);index--;continue}
          }
          if(job.kind==='preparation'&&!request.preparationImprovement&&finish==='length'&&!control.pause&&scheduleAutomaticImprovement(job,chapter,error.message)){save(root,state);index--;continue}
          throw error
        }
        if (request.selection) {
          const selection = job.selection
          chapter.text = selection.text.slice(0, selection.from) + chapter.text + selection.text.slice(selection.to)
          chapter.version = sha256Text(chapter.text)
        }
        chapter.effectSourceHash=chapter.version
        chapter.continuation=undefined
        chapter.generated = true; chapter.state = 'review-pending'; save(root, state)
        }
        chapter.state = 'completed'; chapter.review = null; chapter.provisionalFacts = null
        chapter.needsReview=!!inputsChanged(root,job,index)
        if (job.kind !== 'prose') {
          try {
            const result=preparationResult(job,chapter.text)
            const repetition=request.preparationImprovement?'':repeatedPreparation(job,result.parsed.cards)
            if(repetition){const error=Error(repetition);error.code='REPEATED_PREPARATION';if(job.phase==='P6'&&job.planningVersion===1){const copied=repeatedPlanningCards(job,result.parsed.cards);error.repeatedUnits=(copied.length?copied:result.parsed.cards).map(c=>c.number)}throw error}
            retainPreparationResult(state,job,chapter,result)
          } catch (error) {
            // A full unit reply can be structurally valid but rejected as a copy.
            // It must not remain a completed checkpoint, including after the last retry.
            // chapter.text retains the rejected aggregate for recovery and inspection.
            if(error.code==='REPEATED_PREPARATION'&&error.repeatedUnits?.length){
              clearRepeatedUnits(chapter,error.repeatedUnits)
            }
            if(error.code==='REPEATED_PREPARATION'&&!chapter.variantRetry){
              chapter.variantRetry=1;chapter.history=[...(chapter.history??[]),{text:chapter.text,version:chapter.version}]
              chapter.generated=false;chapter.state='pending';chapter.review=null
              if(!error.repeatedUnits?.length){delete chapter.completedUnits;delete chapter.partialUnits;delete chapter.unitProgress}
              save(root,state);index--;continue
            }
            if((!request.preparationImprovement||chapter.improvement?.automatic)&&scheduleAutomaticImprovement(job,chapter,error.message)){save(root,state);index--;continue}
            // A rejected preparation response needs a fresh generation on resume.
            // Prose with a failed review keeps generated=true so only its review is retried.
            chapter.generated = false; chapter.state = 'incomplete'
            chapter.review = null; chapter.provisionalFacts = null
            save(root, state)
            throw Error(`准备候选无效，原结果已保留；恢复任务将重新生成：${error.message}`)
          }
        }
        save(root, state)
        if (control.pause) break
      }
      state = load(root); job = jobOf(state, id)
      job.state = control.stop ? 'interrupted' : control.pause ? 'paused' : job.chapters.every(c => c.state === 'completed' || c.adopted) ? 'completed' : 'paused'
      save(root, state)
    } catch (error) {
      const state = load(root), job = jobOf(state, id);for(const chapter of job.chapters)restoreImprovementSource(chapter);job.state = control.stop ? 'interrupted' : 'failed'; job.reason = error.message
      const auto=job.preparationAutoReview
      if(!control.stop&&auto?.enabled&&auto.rounds>0&&auto.rounds>=auto.maxRounds)job.reason=`已达到自动复核上限（${auto.maxRounds} 轮），候选已保留。${error.message}`
      job.error={...error.diagnostic,code:error.code??'GENERATION_FAILED',blockingItems:error.blockingItems??[]}
      const chapter = job.chapters.find(c => c.state === 'running'); if (chapter) {chapter.state = 'incomplete';if(error.streamDiagnostics){chapter.streamDiagnostics=error.streamDiagnostics;chapter.finishReason=error.streamDiagnostics.finishKind==='error'?'error':chapter.finishReason}}
      save(root, state)
      if(!control.stop)report(root,error,{kind:job.kind,phase:job.phase,number:chapter?.number})
    } finally { active.delete(key); release();void unitMemories.drain(root) }
  }
  function launch(root, job, sessionId) { void execute(root, job.id, sessionId); return { ok: true, job } }
  async function start(root, input, sessionId, branchBase) {
    requireIdle(root)
    const store = storeFor(root), kind = input.kind ?? 'prose'
    let state = load(root)
    const {preparationAutoReview,preparationReviewMaxRounds,...prosePolicy}=readProsePolicy(store)
    const validationPolicy=kind==='prose'?prosePolicy:undefined
    if(validationPolicy)input={...input,validationPolicyRevision:validationPolicy.revision}
    if(kind==='preparation'&&input.phase==='P2'&&(input.candidateCount===null||input.candidateCount==='')){input={...input};delete input.candidateCount}
    const preview=input.previewId?(state.previews??[]).find(p=>p.id===input.previewId):null
    if(input.previewId&&(!preview||preview.sessionId!==sessionId||preview.intentHash!==intentHash(input)))throw workflowError('PREVIEW_STALE','预览目标或作者要求已变化，请重新预览')
    if(preview?.consumed)throw workflowError('PREVIEW_ALREADY_SENT','此预览已经发送，请查看现有任务')
    if(retiredDiscussionPreview(preview))throw workflowError('PREVIEW_STALE','准备提示词规则已更新，请重新预览以排除旧候选讨论；请求未发送')
    if(!['prose','preparation'].includes(kind))throw Error('生成任务类型无效')
    if (kind !== 'prose' && !PREPARATION_PHASES.some(p => p.id === input.phase)) throw Error('请选择P0–P6准备阶段')
    assertWorkflow(root,{...input,kind},state)
    const blueprint=kind==='preparation'?PREPARATION_BLUEPRINTS[input.phase]:null
    if(kind==='preparation'&&input.phase==='P2'&&input.mode==='extract'&&!input.sourceId)throw Error('仅提取人物需要选择角色来源；创作新人物请使用生成或改编模式')
    if(blueprint&&input.blueprintMode!=='polish'&&input.candidateCount!==undefined&&input.candidateCount!==blueprint.slots.length)throw Error(`${input.phase} 固定生成 ${blueprint.slots.length} 张卡牌`)
    if(blueprint&&input.sourceId)throw Error('角色来源请在 P2 导入；P0/P1 使用作者想法与全书设定')
    const independent=kind==='preparation'&&VARIANT_PHASES.includes(input.phase)
    if(independent&&input.blueprintMode!==undefined&&!['generate','polish'].includes(input.blueprintMode))throw Error('卡牌生成方式无效')
    const polishCards=independent&&input.blueprintMode==='polish'?savedPreparationPlans(store,input.phase,input.volume):undefined
    if(polishCards&&!polishCards.length)throw Error('请先保存本阶段卡片，再润色已保存卡片')
    const polishTargets=polishCards?.map(c=>({id:c.id,slot:c.blueprintSlot??blueprint?.slots.find(s=>s.title===c.title)?.id,number:c.number}))
    if(blueprint&&polishTargets?.some(t=>!t.slot))throw Error('已保存卡片缺少固定用途，请先在卡片编辑器完善用途')
    if(polishTargets&&new Set(polishTargets.map(t=>t.slot??t.number??'outline')).size!==polishTargets.length)throw Error('已保存卡片的用途或编号重复，请先整理再润色')
    if(input.candidateCount!==undefined&&(!Number.isInteger(input.candidateCount)||input.candidateCount<1||input.candidateCount>150))throw Error('候选参考数量须为1–150的整数，留空则按需生成')
    store.catalogue(input.volume)
    const volumes=store.read().volumes,chapterCount=volumes.find(v=>v.id===input.volume).chapterCount
    const fixedCount=kind==='preparation'?planningCount(input.phase,chapterCount):undefined
    if(fixedCount!==undefined&&!polishCards&&input.candidateCount!==undefined&&input.candidateCount!==fixedCount)throw Error(`${input.phase} 固定生成 ${fixedCount} 张卡牌`)
    if(kind==='preparation'&&['P5','P6'].includes(input.phase)&&chapterCount%15)throw Error('请先在P0将每卷章数调整为15的倍数')
    const upstreamCards=kind==='preparation'&&['P5','P6'].includes(input.phase)?planningDescriptors(planningSources(root,input.phase,input.volume,fixedCount)):undefined
    const incremental=kind==='preparation'&&['P2','P3'].includes(input.phase)&&!input.sourceId
    const existingCards=incremental?incrementalEntries(root,state,input.phase,input.volume):undefined
    let source
    if (input.sourceId) {
      const material=files?.readPromptSource?files.readPromptSource(root,input.sourceId):files?.read(root,input.sourceId)
      if(!material||material.kind!=='character')throw Error('请选择已导入的角色卡来源')
      source=files?.readPromptSource?{id:material.id,name:material.name,kind:'character',hash:material.hash,textHash:sha256Text(material.text),reference:true}:material
    }
    const count = kind === 'prose' ? Number(input.count ?? 1) : 1, start = Number(input.start ?? 1)
    if (!Number.isInteger(count) || count < 1 || count > 100 || !Number.isInteger(start) || start < 1) throw Error('一次生成须为1–100章，起章为正整数')
    if (kind === 'prose') {
      for(const text of [input.checkOnly?input.text:undefined,input.selection?.text])assertNotModelRefusal(text)
      requireRecovered(state,input.volume,start)
      const gap=state.jobs.find(j=>j.kind==='prose'&&j.volume===input.volume&&j.missingChapter<start&&!state.prose.some(p=>p.volume===input.volume&&p.number===j.missingChapter&&p.adopted))
      if(gap)throw workflowError('CHAPTER_TEXT_UNAVAILABLE',`第${gap.missingChapter}章没有完整正文，请先恢复该章，不能跳过后继续生成`)
      if(!input.checkOnly)validateProseCharacterSelection(root,input.volume,input.characterIds)
      const total = store.catalogue(input.volume).chapters.length
      if (start + count - 1 > total) throw Error('当前批次不能跨卷，请调整章数')
      if(!input.previewOnly)assertEditorTargets(root,input.volume,Array.from({length:count},(_,i)=>start+i))
      // Existing adopted chapters may be regenerated in the same workflow.
      // Their formal versions are guarded by the frozen targetVersion and are
      // retained by publishProse() as history when the new result is adopted.
      // Do not reject a batch merely because it contains formal chapters.
      if (input.selection && (count !== 1 || typeof input.selection.text !== 'string' || !Number.isInteger(input.selection.from) || !Number.isInteger(input.selection.to) ||
        input.selection.from < 0 || input.selection.to <= input.selection.from || input.selection.to > input.selection.text.length)) throw Error('请选择有效的正文段落')
      const sourceVersion=input.selection?.sourceVersion??input.sourceVersion
      if(sourceVersion&&![(state.drafts??[]).find(p=>p.volume===input.volume&&p.number===start),state.prose.find(p=>p.volume===input.volume&&p.number===start),...state.jobs.filter(j=>j.kind==='prose'&&j.volume===input.volume).flatMap(j=>j.chapters.filter(c=>c.number===start))].some(c=>c?.version===sourceVersion))throw Error('修订来源正文版本已变化，请先保存或重新读取')
    }
    if(validationPolicy&&!generate&&(!input.checkOnly||validationPolicy.rounds>0))throw Error('尚未接入正文生成模型')
    const jobId=preview?.jobId??randomUUID()
    const generationSeed=Number.isInteger(input.generationSeed)
      ? input.generationSeed
      : Number.parseInt(sha256Text(`${jobId}:generation-seed`).slice(0,8),16)
    const job = { id: jobId, auditTrackingVersion:1, kind, volume: input.volume, phase: input.phase, state: 'running', startedAt: preview?.startedAt??new Date().toISOString(),
      // Freeze the macro seed at task creation. Retries, validation rounds and
      // preview/send reuse this value instead of deriving a new random result
      // from a newly created request.
      generationSeed,
      instructions: String(input.instructions ?? ''), targetLength: Number(input.targetLength) || 2500,
      connectionId: input.connectionId, presetId: input.presetId, source, userMap: input.userMap,...(source?.reference?{characterImportVersion:1}:{}),
      candidateCount: polishCards?.length??blueprint?.slots.length??fixedCount??input.candidateCount, mode: input.mode,...(polishTargets?{polishTargets}:{}),
      ...(kind==='preparation'&&['P2','P4','P5','P6'].includes(input.phase)?{castVersion:planningCastVersion(root,input.volume)}:{}),
      ...(kind==='preparation'&&input.phase==='P2'?{characterGenerationVersion:1,characterIdentities:characters.identities(root)}:{}),
      ...(upstreamCards?{upstreamCards}:{}),...(incremental?{incrementalVersion:1,exclusionVersion:2,existingCards}:{}),
      ...(kind==='preparation'?{workStructure:{volumeCount:volumes.length,chapterCount},...(['P3','P4','P5','P6'].includes(input.phase)?{planningVersion:1,...(['P4','P5','P6'].includes(input.phase)?{planningSchemaVersion:1}:{})}:{})}:{}),
      ...(kind==='preparation'?{variant:preparationVariant(state,store,input.phase,input.volume,input.blueprintMode),preparationAutoReview:{enabled:preparationAutoReview,maxRounds:preparationReviewMaxRounds,rounds:0},...(input.phase==='P6'?{unitConcurrency:2}:{})}:{}),
      ...(blueprint?{blueprintVersion:1,blueprintSchemaVersion:Number(input.blueprintSchemaVersion??1)}:{}),...(independent?{blueprintMode:input.blueprintMode??'generate'}:{}),
      characterIds:input.characterIds,
      ...(validationPolicy?{validationPolicy,checkOnly:!!input.checkOnly,sessionId,...(branchBase?.length?{branchBase:structuredClone(branchBase)}:{})}:{}),
      selection: input.selection,
      worldbookBase:kind==='prose'?worldState(root):undefined,
      ...(kind==='prose'?{worldbookAdoptedChapterIds:state.prose.filter(p=>p.adopted).map(p=>p.id)}:{}),
      baseline: Object.fromEntries(store.read().cards.map(c => [c.id, c.version])),
      chapters: Array.from({ length: count }, (_, i) => {
        const current=(state.drafts??[]).find(p=>p.volume===input.volume&&p.number===start+i)??state.prose.find(p=>p.volume===input.volume&&p.number===start+i)
        return {number:start+i,text:input.checkOnly?input.text:'',sourceText:input.regenerate?input.selection?.text??(i===0?input.rewriteText:undefined)??current?.text:undefined,targetVersion:current?.version??null,targetFileVersion:state.prose.find(p=>p.volume===input.volume&&p.number===start+i)?.version??null,version:sha256Text(input.checkOnly?input.text:''),generated:!!input.checkOnly,state:input.checkOnly?'review-pending':'pending'}
      }) }
    if(preview&&kind==='prose'){
      if(!preview.proseInputs)throw workflowError('PREVIEW_STALE','预览缺少正文版本快照，请重新预览')
      if(canonicalJson(preview.proseInputs)!==canonicalJson(prosePreviewInputs(job)))throw workflowError('PREVIEW_STALE','目标正文或世界书时效状态已变化，请重新预览；请求未发送')
    }
    hydrateSources(root,{jobs:[job]});job.workflowSnapshot=workflowSnapshot(root,job,state)
    if(validationPolicy){
      if(preview){job.sourceSnapshot=preview.sourceSnapshot;job.sourceSnapshotHash=preview.sourceSnapshotHash;job.actualSnapshots=preview.actualSnapshots;job.frozenEnvironments=preview.frozenEnvironments;job.frozenEnvironmentsHash=preview.frozenEnvironmentsHash}
      else freezeProseSources(root,job,state)
      if(generate?.freeze&&!job.frozenEnvironments){
        const preparingKey=`${root}:preparing`;active.set(preparingKey,{stop:false,token:new CancellationToken()})
        try{await freezeProseModels(root,job,sessionId)}finally{active.delete(preparingKey)}
      }
    }
    const previousTask=state.jobs.findLast(j=>j.kind===kind&&j.phase===job.phase&&(['P0','P1'].includes(job.phase)||j.volume===job.volume))
    const previousBlocks=previousTask?.chapters[0]?.diagnostics?.compiledContext?.blocks
    if(previousBlocks)job.previousBlockHashes=Object.fromEntries(previousBlocks.map(block=>[block.id,block.contentHash]))
    if(input.previewOnly){
      if(!generate)throw Error('尚未接入模型预览')
      const request=kind==='prose'?proseRequest(root,job,0,sessionId):buildGenerationRequest(root,job,0,sessionId,state).request
      const audits=[],compilations={}
      const targets=job.phase==='P6'?(request.unitNumbers??Array.from({length:request.count},(_,i)=>i+1)):[job.chapters[0].number]
      for(const number of targets){
        const task=job.phase==='P6'?unitChapterRequest(request,job,number):request
        let diagnostics
        for await(const chunk of generate({...task,preview:true},new CancellationToken()))if(chunk.diagnostics)diagnostics=chunk.diagnostics
        if(!diagnostics?.compilationId)throw workflowError('PREVIEW_UNAVAILABLE','模型入口未提供可复用的编译产物')
        compilations[job.phase==='P6'?`unit:${number}`:number]=diagnostics.compilationId
        audits.push({number,diagnostics})
      }
        const prepared={id:randomUUID(),jobId:job.id,sessionId,startedAt:job.startedAt,intentHash:intentHash(input),workflowSnapshot:job.workflowSnapshot,compilations,preparationInputPolicy:PREPARATION_INPUT_POLICY,
        ...(kind==='prose'?{proseInputs:prosePreviewInputs(job)}:{}),
        ...(validationPolicy?{validationPolicy,validationModels:Object.fromEntries(Object.entries(job.frozenEnvironments??{}).map(([key,env])=>[key,{model:env.profile.model,outputReserve:env.profile.outputReserve}])),plannedRequests:job.chapters.length*(1+validationPolicy.rounds+(validationPolicy.chapterOutline?1:0)),sourceSnapshot:job.sourceSnapshot,sourceSnapshotHash:job.sourceSnapshotHash,actualSnapshots:job.actualSnapshots,frozenEnvironments:job.frozenEnvironments,frozenEnvironmentsHash:job.frozenEnvironmentsHash}:{}),
        kind:job.kind,volume:job.volume,phase:job.phase,diagnostics:audits[0].diagnostics,requests:audits,targetCount:job.kind==='prose'?job.chapters.length:job.candidateCount,
        instructions:job.instructions,targetLength:job.targetLength,mode:job.blueprintMode??job.mode??'generate',blocked:audits.some(a=>a.diagnostics.blocked)}
      state=load(root)
      state.previews=[...(state.previews??[]).filter(p=>!(p.volume===job.volume&&p.phase===job.phase&&p.kind===job.kind&&p.sessionId===sessionId)).slice(-9),prepared]
      save(root,state);const {sourceSnapshot:privateSources,actualSnapshots:privateActual,frozenEnvironments:privateModels,...publicPreview}=prepared;return {ok:true,preview:publicPreview}
    }
    if(preview){
      if(preview.blocked)throw workflowError('CONTEXT_BUDGET_EXCEEDED','预览中的必要资料超过模型预算，请调整模型或资料后重新预览')
      if(canonicalJson(preview.workflowSnapshot)!==canonicalJson(job.workflowSnapshot))throw workflowError('PREVIEW_STALE','前置资料已变化，请重新预览')
      if(state.jobs.some(j=>j.id===preview.jobId))throw workflowError('PREVIEW_ALREADY_SENT','此预览已经发送，请查看现有任务')
      job.previewCompilations=preview.compilations;job.previewId=preview.id
      if(kind==='preparation'&&/^[a-f0-9]{64}$/u.test(preview.diagnostics?.configHash??''))job.frozenConfigs={setting:preview.diagnostics.configHash}
    }
    state=load(root)
    if(state.jobs.some(j=>j.id===job.id))throw workflowError('PREVIEW_ALREADY_SENT','此预览已经发送，请查看现有任务')
    state.jobs.push(job)
    compactConsumedPreviews(state)
    if(kind!=='prose'){const key=conversationKey(job.volume,job.phase);state.conversations[key]??=[];state.conversations[key].push({role:'user',text:job.instructions,jobId:job.id,at:new Date().toISOString()})}
    save(root, state); return launch(root, job, sessionId)
  }
  /** Project an imported Tavern card into the normal prompt-facing character-card lifecycle. */
  function importCharacterSource(root, { sourceId, volume } = {}) {
    if (!files?.read) throw Error('角色来源读取服务不可用')
    if (typeof sourceId !== 'string' || !sourceId || typeof volume !== 'string' || !volume) throw Error('导入角色缺少来源或目标卷')
    const store = storeFor(root), project = store.read(), target = project.volumes.find(item => item.id === volume)
    if (!target) throw Error('目标卷不存在')
    const source = files.read(root, sourceId)
    if (!source || source.kind !== 'character') throw Error('请选择已导入的角色卡来源')
    const tavern = normalizeTavernCard(JSON.parse(String(source.text ?? '')), { source_file: source.name })
    if (!tavern.name.trim()) throw Error('角色卡缺少角色姓名')
    const existing = store.cards({ type: 'character' }).find(card => card.sourceId === sourceId && card.volume === volume)
    if (existing) return { ok: true, card: existing, alreadyImported: true }
    const characterId = `char-${sourceId.slice(0, 32)}`
    const state = characterState({
      name: tavern.name, aliases: tavern.nickname ? [tavern.nickname] : [],
      identity: tavern.description, appearance: '', personality: tavern.personality, motivation: '',
      abilities: [], resources: [], relationships: [], pastEvents: tavern.scenario,
      currentCondition: '', knowledge: [],
      customFields: { sourceFormat: 'tavern-character-card', firstMessage: tavern.first_mes,
        alternateGreetings: JSON.stringify(tavern.alternate_greetings), exampleDialogue: tavern.mes_example,
        tags: JSON.stringify(tavern.tags) },
    }, tavern.name)
    const effectiveFrom = { volume, number: 1 }
    const card = characters.write(root, { action: 'character-save', volume, importedSource: true, card: {
      type: 'character', title: tavern.name, characterId, sourceId, sourceTitle: source.name,
      evidence: [{ sourceId, quote: tavern.description || tavern.name }],
      character: { schemaVersion: 3, characterId, volumeCardId: `card-${sourceId.slice(0, 32)}-${volume}`,
        volumeId: volume, snapshotKind: 'volume-start', effectiveFrom, asOf: { volume, number: 0 },
        status: 'confirmed', state, plan: '', authorNotes: { secrets: '', notes: '由角色卡导入；原始卡片保存在来源资料中。' },
        dependencies: {}, provenance: [{ kind: 'tavern-import', sourceId, quote: tavern.description || tavern.name }], presence: 'active' },
    }}, '')
    // Imports are allowed as soon as a project has a volume, including P0.
    // If an import happens while a prose job is running, its frozen request is
    // still safe to finish, but completed/unadopted chapters must be marked stale.
    const runtime = load(root)
    for (const job of runtime.jobs.filter(item => item.kind === 'prose')) {
      for (let index = 0; index < job.chapters.length; index++) {
        const chapter = job.chapters[index]
        if (!chapter.adopted && chapter.state === 'completed'
          && inputsChanged(root, job, index, !!chapter.review?.decision)) {
          if (job.validationPolicy) chapter.sourceStatus = 'changed-after-snapshot'
          else chapter.needsReview = true
        }
      }
    }
    save(root, runtime)
    return { ok: true, card: card.card }
  }

  function write(root, input, sessionId = '') {
    if(closing&&!['stop','pause'].includes(input.action))throw Error('应用服务正在关闭')
    if(input.action==='save-card'&&input.card?.type==='character'&&input.card.character)return write(root,{...input,action:'character-save',volume:input.card.volume},sessionId)
    if (['comfy-save','comfy-test','portrait-start','portrait-stop','portrait-inherit'].includes(input.action)) { if (!portraits) throw Error('ComfyUI 服务未配置'); return portraits.write(root,input) }
    const store = storeFor(root)
    if(input.action==='preview-delete-prose')return proseDeletion.preview(root,input,load(root))
    if(input.action==='delete-prose')return proseDeletion.remove(root,input,load(root))
    if (input.action === 'discard-candidates' && !input.jobId) {
      const state = load(root)
      const jobs = state.jobs.filter(job => job.kind === 'preparation' && job.volume === input.volume && job.phase === input.phase && job.candidates)
      if (!jobs.length) throw Error('没有可放弃的候选')
      let count = 0
      for (const job of jobs) for (const candidate of job.candidates.cards ?? []) if (!candidate.adoptedId && !candidate.discarded) { candidate.discarded = true; count++ }
      if (!count) throw Error('没有可放弃的候选')
      save(root, state)
      return { ok: true, discarded: count }
    }
    if (input.action === 'import-character-source') return importCharacterSource(root, input)
    if(input.action==='save-prose-validation')return {ok:true,validationPolicy:saveProsePolicy(store,input.policy,input.expectedRevision)}
    if(input.action==='preserve-prose-buffer'){
      const state=load(root),job=jobOf(state,input.jobId),chapter=job.chapters.find(c=>c.number===input.number)
      if(!chapter||typeof input.text!=='string')throw Error('正文缓冲目标无效')
      state.bufferHistory??=[]
      if(!state.bufferHistory.some(h=>h.commitId===input.commitId))state.bufferHistory.push({jobId:job.id,volume:job.volume,number:chapter.number,text:input.text,version:input.version,commitId:input.commitId,at:new Date().toISOString()})
      save(root,state);return{ok:true}
    }
    if(input.action==='generate-unit-memory') {
      requireIdle(root)
      return unitMemories.enqueue(root,{...input,retry:true,sessionId})
    }
    if(input.action==='save-unit-memory') {
      requireIdle(root)
      const chapters=unitMemories.sources(root,input.volume,input.number),existing=store.cards({type:'unit-memory',volume:input.volume}).find(c=>c.number===input.number)
      if((existing?.version??null)!==(input.expectedVersion??null))throw workflowError('MEMORY_VERSION_CONFLICT','单元记忆版本已变化')
      const sourceVersions=Object.fromEntries(chapters.map(p=>[p.id,p.version]))
      if(canonicalJson(input.expectedSourceVersions??null)!==canonicalJson(sourceVersions))throw workflowError('MEMORY_SOURCE_STALE','正文来源已变化，请重新读取15章来源后再保存记忆')
      if(typeof input.content!=='string'||!input.content.trim())throw workflowError('MEMORY_FORMAT_INVALID','记忆内容必须是非空文字')
      if(unitMemoryLength(input)>1000)throw workflowError('MEMORY_TOO_LONG','单元记忆连同卷号、单元号和分隔符不能超过1000个Unicode字符')
      const card=store.saveCard({...existing,id:existing?.id??`${input.volume}-unit-${String(input.number).padStart(2,'0')}-memory`,type:'unit-memory',volume:input.volume,number:input.number,
        title:`第${input.number}单元记忆`,content:input.content,status:'formal',sourceChapterIds:chapters.map(p=>p.id),sourceVersions,
        createdAt:existing?.createdAt??new Date().toISOString(),updatedAt:new Date().toISOString(),expectedVersion:existing?.version})
      return {ok:true,card}
    }
    if(input.action==='complete-phase') {
      requireIdle(root)
      const state=load(root),project=store.read()
      if(!['P2','P3'].includes(input.phase))throw workflowError('PHASE_INVALID','只有角色和世界阶段需要显式确认完成')
      if(!workflowOverview(root,state).volumes.find(v=>v.id===input.volume)?.phases[input.phase]?.completionAllowed)
        throw workflowError('PHASE_LOCKED','请先保存并完成前一准备阶段')
      assertWorkflow(root,{kind:'preparation',volume:input.volume,phase:input.phase},state)
      if(input.phase==='P2'){
        const gate=workflowOverview(root,state).volumes.find(v=>v.id===input.volume)?.phases.P2
        const duplicates=gate?.conflicts.filter(item=>item.code==='CHARACTER_CARD_DUPLICATE')??[]
        if(duplicates.length)throw workflowError('CHARACTERS_INCOMPLETE','本卷存在重复人物身份，请先整理角色卡',duplicates)
      }
      const cards=phaseCards(project,input.volume,input.phase)
      const saved=cards.filter(c=>!c.missing&&c.content.trim()&&c.version&&c.status!=='draft')
      if(!saved.length&&input.skip!==true)throw workflowError('NO_SAVED_CARDS','请先保存卡片；无需新增资料时可显式跳过本阶段')
      store.completePhase({volume:input.volume,phase:input.phase,receipt:{savedIds:saved.map(c=>c.id),skipped:input.skip===true&&!saved.length,
        savedVersions:Object.fromEntries(saved.map(c=>[c.id,c.version])),
        inputHash:preparationInputHash(project,input.volume,input.phase),completedAt:new Date().toISOString()}})
      // Re-read the durable state after writing the receipt. Passing the
      // pre-write runtime here can make the response still show P3 as pending
      // until a later refresh, which leaves P4 looking locked after a
      // successful click.
      return {ok:true,workflowOverview:workflowOverview(root)}
    }
    if(input.action==='review-phase') {
      requireIdle(root)
      const state=load(root),project=store.read()
      assertWorkflow(root,{kind:'preparation',phase:input.phase,volume:input.volume},state)
      if(preparationInputHash(project,input.volume,input.phase)!==input.expectedInputHash)throw workflowError('STALE_SOURCE','上游资料已变化，请重新查看后确认')
      const cards=phaseCards(project,input.volume,input.phase).filter(c=>!c.missing&&!c.virtual&&c.version&&c.content?.trim()&&c.status!=='draft')
      const versions=Object.fromEntries(cards.map(c=>[c.id,c.version]))
      if(!cards.length||canonicalJson(versions)!==canonicalJson(input.expectedVersions??{}))throw workflowError('STALE_SOURCE','待复核卡片已变化，请重新查看后确认')
      const updates=cards.filter(c=>preparationCardStale(project,c)).map(card=>{
        const originVolume=card.type==='world'?card.preparationVolume??input.volume:input.volume
        return {id:card.id,preparationVolume:originVolume,preparationDependencies:preparationDependencies(project,originVolume,input.phase)}
      })
      store.reviewPreparationCards({updates,expectedVersions:versions,volume:input.volume,phase:input.phase,expectedInputHash:input.expectedInputHash})
      // Acknowledging source relevance does not adopt pending candidates or complete P2/P3.
      return {ok:true,workflowOverview:workflowOverview(root,state)}
    }
    if(input.action==='character-confirm-facts') {
      const state=load(root),fact=state.facts.find(f=>f.chapterId===input.chapterId),prose=state.prose.find(p=>p.id===input.chapterId)
      if(!fact||!prose||fact.sourceHash!==input.expectedSourceHash||prose.version!==fact.sourceHash||input.expectedMemoryHash!==fact.memoryHash)throw Error('正文事实版本已变化，请重新读取')
      if(!factsAt(root,fact.volume,fact.number+1).some(f=>f.chapterId===fact.chapterId))throw Error('正文或事实原件已变化，请先恢复或复核')
      if(!Array.isArray(input.decisions)||input.decisions.length!==(fact.fields??[]).length)throw Error('请逐项确认事实归属')
      const identities=characters.identities(root)
      const fields=fact.fields.map((field,i)=>{
        const decision=input.decisions[i]
        if(!decision||!['include','exclude'].includes(decision.decision))throw Error('事实确认操作无效')
        if(decision.decision==='exclude')return {...field,decision:'excluded',confirmed:false}
        if(!identities.some(c=>c.id===decision.characterId))throw Error('请选择明确的人物身份，未知对象可以排除并保留原记录')
        const stateField=decision.field??field.field
        if(!CHARACTER_FIELDS.includes(stateField))throw Error('请选择可更新的角色字段，其他事实可保留原记录并排除')
        const operation=decision.operation??field.operation??'set'
        if(!['set','add','remove'].includes(operation))throw Error('变化操作无效')
        const targetCharacterId=decision.targetCharacterId??field.targetCharacterId
        if(stateField==='relationships'&&!identities.some(c=>c.id===targetCharacterId))throw Error('关系变化需要明确关系对象')
        let value=field.value
        if(['aliases','abilities','resources','knowledge'].includes(stateField)&&operation==='set'&&!Array.isArray(value))value=String(value).split(/\r?\n/).filter(Boolean)
        return {...field,characterId:decision.characterId,field:stateField,operation,value,targetCharacterId,confirmed:true,decision:undefined}
      })
      fact.fields=fields
      fact.memoryPath??=`memory/chapter-facts/${fact.chapterId}.md`
      const raw=`---\nchapter_id: ${fact.chapterId}\nsource_hash: ${fact.sourceHash}\n---\n# 已确认人物变化\n\n${fact.summary}\n\n\`\`\`json\n${JSON.stringify(fields,null,2)}\n\`\`\`\n`
      fact.memoryHash=sha256Text(raw)
      // Confirming a fact changes its state projection, not the formal prose.
      // Keep downstream chapters readable; the next request uses current facts.
      characterTransactions(store.path).commit([{path:fact.memoryPath,text:raw}])
      save(root,state)
      return {ok:true,fact}
    }
    if (input.action?.startsWith('character-')) {
      if(['character-prepare','character-generate','character-portrait-prompt'].includes(input.action))assertWorkflow(root,{kind:'preparation',phase:'P2',volume:input.volume})
      if(input.action==='character-prepare')input={...input,workflowSnapshot:workflowSnapshot(root,{kind:'preparation',phase:'P2',volume:input.volume})}
      if(input.action==='character-apply'){
        const job=characters.read(root,{charactersOnly:true}).characterJobs.find(j=>j.id===input.characterJobId)
        if(!job)throw workflowError('CHARACTER_JOB_NOT_FOUND','角色继承候选不存在')
        if(input.volume&&input.volume!==job.volume)throw workflowError('CHARACTER_SCOPE_CHANGED','候选不属于当前选择的卷，请切换到候选原卷')
        if(!job.adoptedId)checkWorkflowSnapshot(root,{...job,kind:'preparation',phase:'P2'})
        input={...input,volume:job.volume,preparationDependencies:preparationDependencies(store.read(),job.volume,'P2')}
      }
      if(input.action==='character-save'){
        const project=store.read(),existing=project.cards.find(c=>c.id===input.card?.id)
        const allowed=getProjectWorkflow(project,workflowRuntime(root,load(root))).volumes.find(v=>v.id===input.volume)?.phases.P2?.allowed
        // Character cards are author-owned setup data. They must be creatable
        // and importable as soon as the project exists (including before P0 is
        // completed), while phase gates still protect generation and phase
        // completion. Existing cards keep their normal dependency metadata.
        input={...input,card:{...input.card,...(allowed?{preparationVolume:input.volume,preparationDependencies:preparationDependencies(project,input.volume,'P2')}:
          {preparationVolume:existing?.preparationVolume,preparationDependencies:existing?.preparationDependencies})}}
      }
      const result=characters.write(root,input,sessionId)
      if(result.card||result.cast||input.action==='character-roster'){
        // Editing setup is not evidence that every already-written chapter is
        // invalid. Preserve formal prose/facts and only flag pending candidates.
        const state=load(root)
        for(const job of state.jobs.filter(j=>j.kind==='prose'))for(let i=0;i<job.chapters.length;i++)if(!job.chapters[i].adopted&&job.chapters[i].state==='completed'&&inputsChanged(root,job,i,!!job.chapters[i].review?.decision)){if(job.validationPolicy)job.chapters[i].sourceStatus='changed-after-snapshot';else job.chapters[i].needsReview=true}
        save(root,state)
      }
      return result
    }
    if(input.action==='delete-card') {
      requireIdle(root)
      const plan=store.previewDeleteCard(input)
      if((plan.expectedVersions[input.cardId]??null)!==(input.expectedVersion??null)||input.expectedVersions&&canonicalJson(plan.expectedVersions)!==canonicalJson(input.expectedVersions)||plan.cards.length>1&&!input.expectedVersions)throw Error('卡片或下属卡片已变化，请重新确认删除')
      const deleted=store.deleteCard(input),state=load(root),ids=new Set(deleted.deletedIds)
      for(const card of plan.cards)if(card.type==='unit-memory')unitMemories.forget(root,card)
      for(const job of state.jobs)for(const candidate of job.candidates?.cards??[])if(ids.has(candidate.adoptedId))candidate.discarded=true

      for(const job of state.jobs.filter(j=>j.kind==='prose'))for(let i=0;i<job.chapters.length;i++)if(!job.chapters[i].adopted&&job.chapters[i].state==='completed'&&inputsChanged(root,job,i,!!job.chapters[i].review?.decision)){if(job.validationPolicy)job.chapters[i].sourceStatus='changed-after-snapshot';else job.chapters[i].needsReview=true}
      save(root,state)
      return {ok:true,...deleted}
    }
    if (input.action === 'save-card') {
      if(input.card?.type==='unit-memory')throw workflowError('MEMORY_SAVE_REQUIRED','单元记忆需要核对正文来源，请使用专用保存操作')
      // New workflow writes never create standalone chapter cards. Legacy
      // chapter files remain readable through catalogue() and the compatibility
      // CLI, but the generic UI/model save endpoint must use an embedded
      // chapter-collection card instead.
      if(input.card?.type==='chapter')throw workflowError('LEGACY_CHAPTER_WRITE_DISABLED','新版流程不再保存独立章节卡；请编辑对应的单元章节集合卡')
      if(input.card?.type==='chapter-collection'&&!Array.isArray(input.card.chapters))throw workflowError('CHAPTER_COLLECTION_REQUIRED','请在单元章节卡内提供完整15章设定，不能通过旧章节ID创建集合')
      const cardPhase=Object.entries({P0:'direction',P1:'story',P2:'character',P3:'world',P4:'volume-outline',P5:'unit',P6:'chapter-collection'}).find(([,type])=>type===input.card?.type)?.[0]
      if(cardPhase){const phase=cardPhase==='P6chapter'?'P6':cardPhase
        const volume=['P0','P1'].includes(phase)?'volume-01':input.card.volume??input.volume??'volume-01'
        const project=store.read(),existing=input.card.id?project.cards.find(c=>c.id===input.card.id):null
        if(!existing&&['P0','P1'].includes(phase)&&!input.card.blueprintSlot)throw workflowError('BLUEPRINT_SLOT_REQUIRED','新增全书卡片需要选择固定用途')
        const allowed=getProjectWorkflow(project,workflowRuntime(root,load(root))).volumes.find(v=>v.id===volume)?.phases[phase]?.allowed
        if(!existing)assertWorkflow(root,{kind:'preparation',phase,volume})
        input={...input,card:{...input.card,...(allowed?{preparationVolume:volume,preparationDependencies:preparationDependencies(project,volume,phase)}:
          {preparationVolume:existing?.preparationVolume,preparationDependencies:existing?.preparationDependencies}),
          ...(phase==='P3'&&!input.card.id&&!input.card.availableFrom?{availableFrom:{volume,number:1}}:{}),
        }}
      }
      const card = input.card?.type==='character'&&input.card.character?characters.write(root,{...input,action:'character-save',volume:input.card.volume},sessionId).card:store.saveCard(input.card)
      const state=load(root)
      for(const job of state.jobs.filter(j=>j.kind==='prose'))for(let i=0;i<job.chapters.length;i++)if(!job.chapters[i].adopted&&job.chapters[i].state==='completed'&&inputsChanged(root,job,i,!!job.chapters[i].review?.decision)){if(job.validationPolicy)job.chapters[i].sourceStatus='changed-after-snapshot';else job.chapters[i].needsReview=true}
      save(root,state)
      const worldbook = card.type === 'world' && input.syncWorldbook === true && syncWorldEntry ? syncWorldEntry(root, card) : null
      return { ok: worldbook?.ok !== false, card, worldbook, reason: worldbook?.ok === false ? `设定卡已保存，世界书同步失败：${worldbook.reason}` : '' }
    }
    if(input.action==='sync-world') {
      const card=store.getCard(input.cardId)
      if(card?.type!=='world'||card.version!==input.expectedVersion)throw Error('世界卡版本已变化，请刷新后同步')
      if(!syncWorldEntry)throw Error('世界书同步服务不可用')
      const worldbook=syncWorldEntry(root,card),state=load(root)
      for(const job of state.jobs)for(const candidate of job.candidates?.cards??[])if(candidate.adoptedId===card.id)candidate.worldbookResult=worldbook
      save(root,state);return{ok:worldbook.ok,worldbook,reason:worldbook.reason??''}
    }
    if (input.action === 'configure' || input.action === 'confirm-scale') {
      requireIdle(root)
      const state=load(root)
      const texts=[...state.prose,...(state.drafts??[])]
      const targets=state.jobs.filter(j=>j.kind==='prose').flatMap(j=>j.chapters.filter(c=>!c.adopted).map(c=>({...c,volume:j.volume})))
      if(input.volumeCount!==undefined&&[...texts,...targets].some(p=>Number(p.volume.split('-')[1])>Number(input.volumeCount)))throw Error('已有正文、草稿或任务的卷不能隐藏')
      const limit=input.allChapterCount??input.chapterCount
      if(limit!==undefined&&[...texts,...targets].some(p=>(input.allChapterCount!==undefined||p.volume===input.volume)&&p.number>normalizeChapterCount(limit)))throw Error('已有正文、草稿或任务的章节不能隐藏')
      for(const item of input.volumes??[])if([...texts,...targets].some(p=>p.volume===item.id&&p.number>normalizeChapterCount(item.chapterCount)))throw Error('已有正文、草稿或任务的章节不能隐藏')
      return { ok: true, ...(input.action==='confirm-scale'?store.confirmScale(input):store.configure(input)) }
    }
    if (input.action === 'units') return { ok: true, ...store.ensureUnits(input.volume) }
    if(input.action==='confirm-preparation') {
      requireIdle(root)
      const state=load(root),impact=preparationImpactReview(store.read(),workflowRuntime(root,state),input.volume)
      if(!impact||impact.version!==input.expectedImpactVersion||input.expectedReviewHash&&input.expectedReviewHash!==impact.snapshotHash)throw workflowError('STALE_SOURCE','前文影响记录或准备资料已变化，请刷新后核对')
      if(!impact.canConfirm)throw workflowError('PREPARATION_REVIEW_INCOMPLETE','请逐阶段核对本卷受影响资料后再完成复核',impact.stages.filter(stage=>!stage.reviewed).map(stage=>({phase:stage.phase,cardIds:stage.cards.map(card=>card.id)})))
      state.preparationImpactHistory??=[]
      state.preparationImpactHistory.push({volume:input.volume,...state.preparationImpacts[input.volume],confirmedAt:new Date().toISOString()})
      delete state.preparationImpacts[input.volume];save(root,state);return{ok:true,workflowOverview:workflowOverview(root,state)}
    }
    if(input.action==='review-impact-phase'){
      requireIdle(root)
      const state=load(root),impact=preparationImpactReview(store.read(),workflowRuntime(root,state),input.volume),stage=impact?.stages.find(stage=>stage.phase===input.phase)
      if(!impact||impact.version!==input.expectedImpactVersion||!stage||stage.snapshotHash!==input.expectedSnapshotHash)throw workflowError('STALE_SOURCE','受影响资料或修订来源已变化，请刷新后重新核对')
      if(impact.sources.some(source=>!source.valid))throw workflowError('IMPACT_SOURCE_INVALID','修订正文缺失、已变化或尚待核对，请先修复正文',impact.sources.filter(source=>!source.valid))
      if(stage.cards.some(card=>card.missing||!card.version))throw workflowError('IMPACT_CARD_MISSING','受影响卡片原件缺失，请先恢复或明确删除后再复核',stage.cards.filter(card=>card.missing||!card.version))
      if(!stage.ready)throw workflowError('IMPACT_STAGE_NOT_READY','请先保存并完成该阶段的资料复核，再确认修订影响',[{phase:stage.phase,...stage.blockingItems}])
      state.preparationImpacts[input.volume].reviews??={}
      state.preparationImpacts[input.volume].reviews[input.phase]={snapshotHash:stage.snapshotHash,reviewedAt:new Date().toISOString()}
      save(root,state);return{ok:true,preparationImpact:preparationImpactReview(store.read(),workflowRuntime(root,state),input.volume)}
    }
    if (input.action === 'start') return start(root, input, sessionId)
    if(input.action==='preview-task')return start(root,{...input,previewOnly:true},sessionId)
    if (input.action === 'save-prose') return publishProse(root, input)
    if(input.action==='check-prose') {
      const state=load(root), current=(state.drafts??[]).find(p=>p.volume===input.volume&&p.number===input.number)??state.prose.find(p=>p.volume===input.volume&&p.number===input.number)
      if(!current||current.version!==input.expectedVersion)throw Error('正文版本已变化，请先保存并重新读取')
      return start(root,{...input,kind:'prose',start:input.number,count:1,regenerate:true,checkOnly:true,text:current.text},sessionId)
    }
    if(input.action==='recover') {
      requireIdle(root)
      const state=load(root), transaction=state.transactions.find(t=>t.id===input.transactionId)
      if(!transaction)throw Error('采纳事务不存在')
      return completeTransaction(root,state,transaction)
    }
    const state = load(root), job = jobOf(state, input.jobId)
    if(job.proseDeleted)throw workflowError('PROSE_HISTORY_DELETED','此任务的正文历史已删除，保留章节仅供查看，请新建创作任务继续')
    if(upgradeExclusions(root,job))save(root,state)
    if(input.action==='improve-candidates'){
      requireIdle(root)
      const chapter=job.chapters[0]
      if(job.kind!=='preparation'||job.state!=='failed'||!chapter?.text?.trim())throw Error('仅可复核有保留结果的失败准备任务')
      if(chapter.version!==input.expectedVersion||sha256Text(chapter.text)!==chapter.version)throw Error('准备候选版本冲突，请刷新后重试')
      if(job.candidates?.cards?.some(card=>card.adoptedId)||job.candidates?.plots?.some(plot=>plot.adoptedId))throw Error('已有候选已采纳，请在正式卡片编辑器修改')
      if(job.candidates?.cards?.some(card=>card.authorEdited))throw Error('候选已有手动修改，请在候选编辑器继续完善，避免旧生成结果覆盖修改')
      assertWorkflow(root,job,state);checkWorkflowSnapshot(root,job,state)
      checkedPlanningCast(root,job);checkedPlanningSources(root,job);checkedPolishCards(root,job)
      const previousProtected=chapter.improvement?.protected??[]
      if(!planPreparationReview(chapter.text,{...preparationOptions(job),protected:previousProtected}))throw Error('没有检测到可复核的候选缺陷，请查看报告')
      prepareImprovement(chapter,job.reason||'检查并修复候选结构、字段及字数要求',{protected:previousProtected})
      delete job.previewCompilations
      job.state='running';job.reason='';delete job.error
      save(root,state);return Promise.resolve(launch(root,job,sessionId))
    }
    if (input.action === 'resume') {
      // A paused batch can be clicked while its background memory rebuild is
      // finishing. Serialize the retry behind it instead of rejecting the user.
      const activities=[...active.keys()].filter(key=>key.startsWith(`${root}:`))
      if(job.kind==='prose'&&activities.length&&activities.every(key=>key.startsWith(`${root}:unit-memory:`)))return unitMemories.drain(root).then(()=>write(root,input,sessionId))
      requireIdle(root)
      for(const chapter of job.chapters){
        if(!input.refreshContext&&['paused','interrupted'].includes(job.state)&&chapter.improvement?.automatic&&job.preparationAutoReview.rounds<job.preparationAutoReview.maxRounds){restoreImprovementSource(chapter);continue}
        delete chapter.improvement
      }
      if(job.kind==='prose'){
        assertEditorTargets(root,job.volume,job.chapters.filter(c=>!c.adopted).map(c=>c.number))
        if(!job.validationPolicy){
          job.validationPolicy=readProsePolicy(store);freezeProseSources(root,job,state);job.migratedAt=new Date().toISOString()
          job.legacyCalls={recorded:job.chapters.reduce((n,c)=>n+(c.requestUsages?.length??0)+(c.reviewRequestUsages?.length??0),0),totalUnknown:true}
          for(const c of job.chapters){c.needsReview=false;if(c.review){c.legacyReview=structuredClone(c.review);c.review.status='advisory'}if(c.generated&&usableBody(c.text,'stop')){c.state='completed';c.selectedVersion={text:c.text,version:c.version,stage:'legacy',complete:true}}}
          job.plannedRequests=job.chapters.filter(c=>c.state!=='completed'&&!c.adopted).length*(1+job.validationPolicy.rounds+(job.validationPolicy.chapterOutline?1:0))
        }
        checkWorkflowSnapshot(root,job,state)
        const missing=job.chapters.find(c=>!c.adopted&&!(c.selectedVersion?.complete&&usableBody(c.selectedVersion.text,'stop'))&&(c.state==='chapter-text-unavailable'||c.generation&&!c.generation.complete&&['failed','skipped','cancelled','unknown','running','returned'].includes(c.generation.status)))
        if(input.continueFragment&&(!missing||input.number!=null&&missing.number!==input.number))throw Error('请先处理当前未完成的章节')
        if(missing){
          if(input.continueFragment){assertNotModelRefusal(missing.text);if(missing.responseRejected)throw workflowError('MODEL_REFUSAL','拒绝回复不能作为正文片段继续补全，请重新生成或手动修复正文')}
          missing.previousAttempts=[...(missing.previousAttempts??[]),{generation:missing.generation,validationRounds:missing.validationRounds,outlineRequests:missing.outlineRequests??[]}]
          delete missing.outlineRequests
          missing.continuation=input.continueFragment?continuationText(job,missing.text):undefined
          missing.generation=undefined;missing.validationRounds=[];missing.selectedVersion=null;missing.generated=false;missing.state='pending'
          delete missing.responseRejected;delete missing.rejectedResponse
          delete job.previewCompilations;job.attempt=(job.attempt??0)+1
        }
        return (async()=>{
          if(generate?.freeze&&!job.frozenEnvironments){
            const preparingKey=`${root}:preparing`;active.set(preparingKey,{stop:false,token:new CancellationToken()})
            try{await freezeProseModels(root,job,sessionId)}finally{active.delete(preparingKey)}
          }
          job.state='running';job.reason='';delete job.error;const latest=load(root);latest.jobs[latest.jobs.findIndex(j=>j.id===job.id)]=job;save(root,latest);return launch(root,job,sessionId)
        })()
      }
      assertWorkflow(root,job,state)
      if(input.refreshContext)job.workflowSnapshot=workflowSnapshot(root,job,state)
      else checkWorkflowSnapshot(root,job,state)
      if(input.refreshContext&&job.polishTargets){
        if(job.candidates?.cards.some(c=>c.adoptedId))throw Error('已有润色候选采纳，请新建润色任务')
        const cards=savedPreparationPlans(store,job.phase,job.volume)
        if(!cards.length||cards.length!==job.polishTargets.length||job.polishTargets.some(t=>!cards.some(c=>c.id===t.id)))throw Error('待润色卡片的数量或身份已变化，请新建润色任务')
      }
      if(input.refreshContext&&job.castVersion&&job.castVersion!==planningCastVersion(root,job.volume)) {
        if(job.candidates?.cards.some(c=>c.adoptedId)||job.candidates?.plots?.some(p=>p.adoptedId))throw Error('本任务已有候选采纳，请新建准备任务并复核新的登场安排')
        job.castVersion=planningCastVersion(root,job.volume)
        for(const chapter of job.chapters){chapter.state='pending';chapter.generated=false;chapter.review=null;chapter.provisionalFacts=null}
      }
      if(job.kind==='preparation'&&job.phase==='P2')job.characterGenerationVersion=1
      if(input.refreshContext&&job.upstreamCards){
        if(job.candidates?.cards.some(c=>c.adoptedId)||job.candidates?.plots?.some(p=>p.adoptedId))throw Error('本任务已有候选采纳，请新建准备任务并复核新的上游规划；已保存卡片和候选保持原样')
        const sources=planningSources(root,job.phase,job.volume,job.candidateCount)
        job.upstreamCards=planningDescriptors(sources)
        for(const chapter of job.chapters){chapter.state='pending';chapter.generated=false;chapter.review=null;chapter.provisionalFacts=null}
      }
      if(!input.refreshContext&&job.kind==='preparation'&&job.error?.code==='PREVIEW_STALE'&&job.previewCompilations){
        const hashes=new Set(Object.values(job.previewCompilations).map(id=>loadCompiledRequest(store,id).diagnostics?.configHash))
        if(hashes.size!==1||![...hashes].every(hash=>/^[a-f0-9]{64}$/u.test(hash??'')))throw Error('无法核对原预览的模型配置，请复核后使用当前设定恢复')
        const hash=[...hashes][0]
        if(job.frozenConfigs?.setting&&job.frozenConfigs.setting!==hash)throw Error('任务与原预览的模型配置不一致，请复核后使用当前设定恢复')
        job.frozenConfigs={...job.frozenConfigs,setting:hash}
        // Retry recompiles locally under the original model/preset constraint;
        // the rejected artifact is never replayed, and source guards still run.
        delete job.previewCompilations
      }
      // Older preparation failures incorrectly kept the prose review checkpoint.
      if (job.kind !== 'prose' && job.state === 'failed') for (const chapter of job.chapters) {
        if (chapter.generated && chapter.state === 'review-pending') { chapter.generated = false; chapter.state = 'incomplete' }
      }
      if (input.refreshContext) { delete job.previewCompilations;job.baseline = Object.fromEntries(store.read().cards.map(c => [c.id, c.version])); job.frozenConfigs={};for(const c of job.chapters){delete c.completedUnits;delete c.unitProgress;delete c.partialUnits;delete c.unitUsage}job.contextRefreshes = (job.contextRefreshes ?? 0) + 1 }
      if(input.refreshContext&&job.incrementalVersion===1)job.existingCards=incrementalEntries(root,state,job.phase,job.volume,job.id)
      job.state = 'running'; job.reason = ''; delete job.error; save(root, state); return Promise.resolve(launch(root, job, sessionId))
    }
    if (input.action === 'pause' || input.action === 'stop') {
      const control = active.get(`${root}:${job.id}`)
      if (control) { control.pause = true; if (input.action === 'stop') { control.stop = true; control.token.cancel() } }
      return { ok: true, job }
    }
    if (job.state === 'running') throw Error('请等待当前章节结束后再编辑或采纳')
    if(input.action==='edit-candidate'||input.action==='delete-candidate'){
      requireIdle(root)
      if(!Number.isInteger(input.index)||input.index<0)throw Error('候选序号无效')
      const card=job.candidates?.cards[input.index]
      if(job.kind!=='preparation'||!card||card.discarded||card.adoptedId)throw Error('候选已变化，请在正式卡片中操作')
      if(sha256Text(canonicalJson(card))!==input.expectedVersion)throw Error('候选已变化，请重新打开后操作')
      if(input.action==='delete-candidate')card.discarded=true
      else {
        const value=input.card
        if(!value||typeof value.title!=='string'||!value.title.trim()||typeof value.content!=='string'||card.type!=='chapter-collection'&&!value.content.trim()||Buffer.byteLength(JSON.stringify(value))>4*1024*1024)throw Error('候选名称和正文不能为空或超过4 MiB')
        const patch={title:value.title.trim(),content:value.content}
        if(card.type==='character'&&value.character?.state){patch.characterState=characterState(value.character.state,value.title,value.content);if(patch.characterState.name!==patch.title)throw Error('角色姓名与候选标题不一致');if(job.characterImportVersion===1&&patch.characterState.relationships.some(r=>r.targetCharacterId&&!characters.identities(root).some(i=>i.id===r.targetCharacterId)))throw Error('人物关系引用了项目中不存在的身份');patch.content=CHARACTER_FIELDS.map(key=>[key,patch.characterState[key]]).filter(([,v])=>typeof v==='string'?v.trim():Object.keys(v??{}).length).map(([key,value])=>`## ${key}\n${typeof value==='string'?value:canonicalJson(value)}`).join('\n\n')}
        if(card.type==='chapter-collection'){
          if(!Array.isArray(value.chapters)||value.chapters.length!==15||value.chapters.some((c,i)=>!c||c.number!==card.chapters?.[i]?.number||!c.title?.trim()||!c.content?.trim()))throw Error('单元章节卡必须保留原有15章和章节号')
          patch.chapters=value.chapters.map(({number,title,content})=>({number,title,content}));patch.unitSummary=value.unitSummary??card.unitSummary;patch.content=[patch.unitSummary??'',...patch.chapters.map(c=>`## 第${c.number}章 ${c.title}\n${c.content}`)].join('\n\n')
        }
        if(card.type==='character'){patch.characterPlan=String(value.character?.plan??card.characterPlan??'');const notes=value.character?.authorNotes??card.characterAuthorNotes??{};patch.characterAuthorNotes={notes:String(notes.notes??''),secrets:String(notes.secrets??'')}}
        if(patch.characterPlan?.length>60000||Object.values(patch.characterAuthorNotes??{}).some(v=>v.length>60000))throw Error('角色计划或作者备注过长')
        Object.assign(card,patch,{authorEdited:true})
      }
      save(root,state);return {ok:true,job}
    }
    if(input.action==='discard-candidates') {
      if(job.kind!=='preparation'||!job.candidates)throw Error('没有可放弃的候选')
      for(const candidate of job.candidates.cards)if(!candidate.adoptedId)candidate.discarded=true
      save(root,state);return {ok:true,job}
    }
    if (input.action === 'reparse-candidates') {
      requireIdle(root)
      if(job.candidates?.cards?.some(card=>card.authorEdited))throw Error('候选已有手动修改，请在候选编辑器继续完善')
      const chapter = job.chapters[0]
      if (job.kind !== 'preparation' || job.state !== 'failed' || !chapter || chapter.version !== input.expectedVersion || sha256Text(chapter.text) !== chapter.version) throw Error('准备候选版本冲突，请刷新后重试')
      if (chapter.finishReason !== 'stop') throw Error('模型回复未完整结束，请补齐候选后保存或重新生成')
      const base = preparationReplyBase(job, chapter); editablePreparation(job, base)
      refreshVariant(root,state,job)
      if(job.incrementalVersion===1)job.existingCards=incrementalEntries(root,state,job.phase,job.volume,job.id)
      const result=preparationResult(job,chapter.text,base),repetition=repeatedPreparation(job,result.parsed.cards)
      if(repetition)throw Error(repetition)
      retainPreparationResult(state, job, chapter, result)
      job.state = 'completed'; job.reason = ''; delete job.error
      save(root, state); return { ok: true, job }
    }
    if(input.action==='adopt-suggestion') {
      const chapter=job.chapters.find(c=>c.number===input.number), suggestion=chapter?.review?.suggestions?.[input.index]
      if(!suggestion||chapter.review.sourceHash!==chapter.version)throw Error('设定建议所依据的正文版本已变化，请重新检查')
      if(suggestion.adoptedId)throw Error('建议已采纳，请在专业卡片屏继续编辑')
      const existing=input.existingId?store.getCard(input.existingId):null
      if(input.existingId&&existing?.type!==suggestion.type)throw Error('关联对象类型不匹配')
      if(!existing&&store.cards().some(c=>c.type===suggestion.type&&c.title===suggestion.title&&(suggestion.type!=='character'||c.volume===job.volume)))throw Error('已有同名卡片，请选择关联后追加补充')
      const scope=existing?.scope??(suggestion.type==='world'?'global':'volume')
      let card
      if(suggestion.type==='character') {
        if(existing&&existing.version!==input.expectedVersion)throw Error('关联角色版本已变化，请重新读取')
        const target=existing?.characterId?store.cards({type:'character',volume:job.volume}).find(c=>c.characterId===existing.characterId):existing
        if(target&&target.id!==existing?.id)throw Error('此人物在本卷已有卡片，请选择本卷卡片后补充')
        const nextNumber=Math.max(chapter.number+1,...state.prose.filter(p=>p.volume===job.volume&&p.adopted).map(p=>p.number+1))
        if(!target&&nextNumber>store.catalogue(job.volume).chapters.length)throw Error('本卷已结束，请在下一卷新增角色卡')
        const value=target?.character??{state:characterState({name:existing?.title??suggestion.title}),status:'draft',effectiveFrom:{volume:job.volume,number:nextNumber},asOf:{volume:job.volume,number:nextNumber-1},authorNotes:{},provenance:[]}
        card=characters.write(root,{action:'character-save',volume:job.volume,requestId:`suggestion:${job.id}:${chapter.number}:${input.index}`,card:{...target,characterId:existing?.characterId,evidence:[...(target?.evidence??existing?.evidence??[]),{chapterId:chapterIdentity(job.volume,chapter.number),sourceHash:chapter.version,quote:suggestion.quote}],title:value.state.name,content:target?.content??'',expectedVersion:target?.version,character:{...value,authorNotes:{...value.authorNotes,notes:`${value.authorNotes?.notes||''}\n\n正文建议（待作者完善完整资料）：\n${suggestion.content}`},provenance:[...value.provenance,{kind:'prose-suggestion',chapterId:chapterIdentity(job.volume,chapter.number),sourceHash:chapter.version,quote:suggestion.quote}]}}},sessionId).card
      } else card=store.saveCard({...existing,...suggestion,title:existing?.title??suggestion.title,
        content:existing?`${existing.content}\n\n### 正文建议补充\n${suggestion.content}`:suggestion.content,
        volume:existing?existing.volume:job.volume,scope,
        volumes:[...new Set([...(existing?.volumes??[]),...(scope==='global'?[]:[existing?.volume,job.volume].filter(Boolean))])],
        expectedVersion:input.expectedVersion,evidence:[...(existing?.evidence??[]),{chapterId:chapterIdentity(job.volume,chapter.number),sourceHash:chapter.version,quote:suggestion.quote}]})
      suggestion.adoptedId=card.id;save(root,state)
      const worldbook=card.type==='world'&&input.syncWorldbook===true&&syncWorldEntry?syncWorldEntry(root,card):null
      return{ok:worldbook?.ok!==false,card,worldbook,reason:worldbook?.reason??''}
    }
    if(input.action==='adopt-plot') {
      checkedPlanningCast(root,job)
      const plot=job.candidates?.plots?.[input.index]
      if(!plot||!['background','material','planned'].includes(input.status))throw Error('请选择有效情节及分类')
      const existing=plot.adoptedId?store.getCard(plot.adoptedId):null
      const card=store.saveCard({...plot,...existing,id:plot.adoptedId??plot.id,type:'plot-material',volume:job.volume,scope:'volume',status:input.status,expectedVersion:input.expectedVersion})
      plot.adoptedId=card.id;plot.status=input.status;job.baseline[card.id]=card.version;save(root,state);return{ok:true,card}
    }
    if(input.action==='supplement') {
      requireIdle(root)
      if(job.phase!=='P2'||job.mode!=='adapt'||!job.candidates?.missingCount)throw Error('没有需要补齐的角色候选')
      delete job.previewCompilations;job.supplementBase=job.candidates;const chapter=job.chapters[0];chapter.generated=false;chapter.state='pending';chapter.review=null
      job.state='running';job.reason='';save(root,state);return Promise.resolve(launch(root,job,sessionId))
    }
    if(input.action==='continue-draft') {
      requireIdle(root)
      const chapter=job.chapters.find(c=>c.number===input.number)
      assertNotModelRefusal(chapter?.text)
      if(job.kind!=='prose'||!chapter?.text.trim()||chapter.generated||chapter.adopted)throw Error('仅未完成正文片段可以续写')
      if(input.expectedVersion&&chapter.version!==input.expectedVersion)throw Error('片段版本已变化，请刷新后续写')
      if(job.validationPolicy)return write(root,{...input,action:'resume',continueFragment:true},sessionId)
      chapter.continuation=chapter.text;chapter.state='pending';chapter.review=null;chapter.provisionalFacts=null
      job.state='running';job.reason='';save(root,state);return Promise.resolve(launch(root,job,sessionId))
    }
    if(input.action==='recheck') {
      requireIdle(root)
      const chapter=job.chapters.find(c=>c.number===input.number)
      if(!chapter?.text.trim()||!chapter.generated)throw Error('请先补完草稿并标记完成')
      if(job.kind==='prose')return start(root,{kind:'prose',volume:job.volume,start:chapter.number,count:1,regenerate:true,checkOnly:true,text:chapter.text,instructions:job.instructions,targetLength:job.targetLength,connectionId:job.connectionId,presetId:job.presetId},sessionId,job.chapters.filter(c=>c.number<chapter.number&&!c.adopted&&c.state==='completed'))
      chapter.state='review-pending';chapter.review=null;chapter.needsReview=false;chapter.adopted=false
      job.state='running';save(root,state);return Promise.resolve(launch(root,job,sessionId))
    }
    if (input.action === 'review-decision') {
      const chapter = job.chapters.find(c => c.number === input.number)
      if (!chapter || chapter.version !== input.expectedVersion) throw Error('检查所对应的正文版本已变化')
      if (!['intentional', 'false-positive', 'reviewed'].includes(input.decision)) throw Error('请选择有效的复核结论')
      chapter.review = { ...(chapter.review ?? {}), decision: input.decision, status: 'author-reviewed', sourceHash: chapter.version }
      const inputs=inputsAt(root,job,job.chapters.indexOf(chapter));chapter.dependencies=inputs.dependencies;chapter.planDependencies=inputs.planDependencies;chapter.targetVersion=inputs.targetVersion;chapter.stateDependency=inputs.stateDependency
      chapter.needsReview = false; save(root, state); return { ok: true, job }
    }
    if (input.action === 'edit-draft') {
      if(active.has(`${root}:preparing`))throw Error('任务正在固定模型配置，请稍后保存候选；编辑缓冲会保留')
      const chapter = job.chapters.find(c => c.number === input.number)
      if (!chapter || chapter.version !== input.expectedVersion) throw Error('草稿版本冲突')
      if(job.kind==='prose')assertNotModelRefusal(input.text)
      let preparation
      if (job.kind !== 'prose') {
        const base = preparationReplyBase(job, chapter); editablePreparation(job, base)
        preparation = preparationResult(job, String(input.text), base)
      }
      chapter.history = [...(chapter.history ?? []), { text: chapter.text, version: chapter.version }]
      chapter.text = String(input.text); chapter.version = sha256Text(chapter.text); chapter.review = { status: 'stale' }; chapter.provisionalFacts = null
      if(job.kind==='prose'){delete chapter.responseRejected;delete chapter.rejectedResponse}
      if(job.validationPolicy){chapter.length=proseLength(chapter.text,job.targetLength,!!job.selection);if(chapter.generated)chapter.selectedVersion={text:chapter.text,version:chapter.version,stage:'manual',complete:true}}
      chapter.adopted=false
      if(input.complete){
        if(!chapter.text.trim())throw Error('正文不能为空')
        if(!job.validationPolicy&&!chapter.generated&&job.selection&&!chapter.autoRevisionCount){
          const selection=job.selection
          chapter.text=selection.text.slice(0,selection.from)+chapter.text+selection.text.slice(selection.to)
          chapter.version=sha256Text(chapter.text)
        }
        chapter.generated=true;chapter.state='completed'
        if(job.validationPolicy){chapter.selectedVersion={text:chapter.text,version:chapter.version,stage:'manual',complete:true};if(job.missingChapter===chapter.number)delete job.missingChapter}
      }
      if (preparation) { retainPreparationResult(state, job, chapter, preparation); job.state = 'completed'; job.reason = ''; delete job.error }
      save(root, state); return { ok: true, job }
    }
    if (input.action === 'adopt-cards') {
      checkWorkflowSnapshot(root,job,state)
      if (job.kind === 'prose' || !job.candidates || job.chapters[0].version !== job.candidateHash) throw Error('准备候选不可采纳，请先保存有效候选')
      let indices = [...(input.indices ?? job.candidates.cards.flatMap((card,i)=>card.discarded?[]:[i]))]
      if (!Array.isArray(indices) || !indices.length || indices.some(i => !Number.isInteger(i) || !job.candidates.cards[i])) throw Error('请选择有效候选卡片')
      if (new Set(indices).size !== indices.length) throw Error('候选选择不能重复')
      let alreadyCompletedCount=0
      indices=indices.filter(index=>{
        const candidate=job.candidates.cards[index]
        if(candidate.discarded)throw workflowError('CANDIDATE_DISCARDED','所选候选已放弃，请重新选择')
        if(!candidate.adoptedId){if((job.characterImportVersion===1||input.expectedCandidateVersions)&&input.expectedCandidateVersions?.[index]!==sha256Text(canonicalJson(candidate)))throw Error('候选已变化，请刷新候选后再采纳');return true}
        const current=store.getCard(candidate.adoptedId),version=candidate.adoptedVersion??job.baseline[candidate.adoptedId]
        if(!current||!version||current.version!==version)throw workflowError('STALE_TARGET','已采纳卡片发生变化，请查看正式卡片后重新选择')
        alreadyCompletedCount++;return false
      })
      if(!indices.length)return {ok:true,alreadyCompletedCount,cards:[],newCount:0,updatedCount:0}

      const characterMergeFields=new Set([...CHARACTER_FIELDS,'plan','authorNotes','authorNotes.notes','authorNotes.secrets'])
      // Validate the whole selection before the first durable character write.
      if(job.characterImportVersion===1){
        const cards=store.cards({type:'character'}),names=new Set(),links=new Set(),states=new Map()
        const limit=store.read().volumes.find(v=>v.id===job.volume)?.chapterCount??0
        for(const index of indices){
          const candidate=job.candidates.cards[index],title=candidate.title
          if(cards.some(c=>c.creationRequestId===`${job.id}:${index}`))continue
          const number=input.effectiveFroms?.[index],link=input.matches?.[index]
          if(number!==undefined&&(!Number.isInteger(number)||number<1||number>limit))throw Error(`请核对“${title}”的生效章`)
          if(!link){
            if(names.has(title)||cards.some(c=>c.title===title||c.sourceId===job.source.id&&c.sourceTitle===title))throw Error(`角色“${title}”已存在，请关联已有角色或修改姓名`)
            names.add(title)
            continue
          }
          const matched=cards.find(c=>c.id===link)
          if(!matched?.characterId)throw Error(`“${title}”关联的角色已变化，请重新选择`)
          if(links.has(matched.characterId))throw Error('多个候选关联了同一角色，请分别核对后采纳')
          links.add(matched.characterId)
          const current=cards.find(c=>c.volume===job.volume&&c.characterId===matched.characterId)
          if(!current)continue
          const fields=input.mergeFields?.[index]
          if(!Array.isArray(fields)||!fields.length||fields.some(key=>!characterMergeFields.has(key)))throw Error(`请为“${title}”选择需要合并的字段`)
          if(input.expectedVersions?.[current.id]!==current.version)throw Error('导入对照的角色版本已变化，请重新读取')
          if(indices.length>1&&number>current.character.effectiveFrom.number){
            if(!states.has(number))states.set(number,characters.stateAt(root,job.volume,number,factsAt(root,job.volume,number)))
            const actual=states.get(number).find(c=>c.characterId===current.characterId)
            if(!actual||actual.conflicts.length||actual.needsReview)throw Error(`“${title}”增补前的实际状态尚未确认，请先复核变化`)
          }
        }
      }
      if(job.blueprintMode==='polish')checkedPolishCards(root,job)
      const phase = PREPARATION_PHASES.find(p => p.id === job.phase), published = [];let newCount=0,updatedCount=0
      if(job.workStructure){const volumes=store.read().volumes;if(volumes.length!==job.workStructure.volumeCount||volumes.find(v=>v.id===job.volume)?.chapterCount!==job.workStructure.chapterCount)throw Error('作品篇幅已变化，请重新生成候选')}
      const blueprint=job.blueprintVersion===1?PREPARATION_BLUEPRINTS[job.phase]:null
      checkedPlanningSources(root,job)
      checkedPlanningCast(root,job)
      const blueprintMatches={}
      if(blueprint){
        const existingCards=store.read().cards,used=new Set()
        for(const index of indices){
          const candidate=job.candidates.cards[index]
          const canonical=blueprint.slots.find(s=>s.id===candidate.blueprintSlot)
          if(!canonical)throw Error('基础卡牌用途无效，请重新解析候选')
          const targets=input.matches?.[index]?[store.getCard(input.matches[index])]:existingCards.filter(c=>c.type===phase.type&&c.scope==='global'&&!c.volume&&(c.blueprintSlot===candidate.blueprintSlot||!c.blueprintSlot&&(c.title===canonical.title||c.title===candidate.title)))
          if(targets.length>1)throw Error('此用途匹配多张旧卡，请明确选择更新目标')
          const existing=targets[0]
          if(input.matches?.[index]&&!existing)throw Error('关联的旧卡已不存在，请刷新')
          if(existing&&(existing.type!==phase.type||existing.scope!=='global'||existing.volume||existing.blueprintSlot&&existing.blueprintSlot!==candidate.blueprintSlot))throw Error('更新目标必须属于本阶段同用途的全书卡牌')
          if(existing){
            if(used.has(existing.id))throw Error('同一张旧卡不能关联多个用途')
            if(existing.version!==job.baseline[existing.id]||input.expectedVersions&&input.expectedVersions[existing.id]!==existing.version)throw Error('基础卡牌版本已变化，请重新生成或复核后恢复')
            used.add(existing.id)
          }
          blueprintMatches[index]=existing??null
        }
      }
      const depth = index => { let c = job.candidates.cards[index], depth = 0; while (c?.parent) { c = job.candidates.cards.find(p => p.key === c.parent); if (!c) break; depth++ } return depth }
      indices.sort((a, b) => depth(a) - depth(b))
      const keyMap = { ...(job.keyMap ?? {}) }
      for (const candidate of job.candidates.cards) if (candidate.key) keyMap[candidate.key] ??= `card-${randomUUID()}`
      job.keyMap = keyMap; save(root, state)
      let failedIndex, failedTitle
      try {
        for (const index of indices) {
          const candidate = job.candidates.cards[index]
          if(candidate.discarded)throw Error('此候选已放弃，请重新生成')
          candidate.preparationDependencies=preparationDependencies(store.read(),job.volume,job.phase)
          candidate.preparationVolume=job.volume
          if(job.phase==='P3')candidate.availableFrom??={volume:job.volume,number:1}
          failedIndex = index; failedTitle = `候选“${candidate.title}”`
          if (candidate.adoptedId) throw Error('候选已采纳，请在卡片编辑器继续修改')
          // A committed character creation may precede its runtime checkpoint.
          // Replay our own request before treating the saved name as a duplicate.
          const completedCreate=candidate.type==='character'?store.cards({type:'character'}).find(c=>c.creationRequestId===`${job.id}:${index}`):null
          if(completedCreate){candidate.adoptedId=completedCreate.id;candidate.adoptedVersion=completedCreate.version;published.push(completedCreate);newCount++;save(root,state);continue}
          if(job.incrementalVersion===1){
            const duplicate=duplicateEntry(candidate,store.cards({type:candidate.type}).filter(c=>!c.missing&&(job.phase==='P3'||c.volume===job.volume)))
            if(duplicate)throw Error(`“${candidate.title}”已存在于当前卡片库，请编辑已有卡片；新增生成不会覆盖它`)
            if(input.matches?.[index])throw Error('增量生成只新增卡片，请在已有卡片弹窗中编辑或补充')
          }
          const matching=store.read().cards.find(c=>c.type===candidate.type&&(c.title===candidate.title||job.source&&c.sourceId===job.source.id&&c.sourceTitle===candidate.title))
          if(job.source&&matching&&!input.matches?.[index])throw Error(`角色“${candidate.title}”已存在，请选择关联补充；不会重复创建或覆盖作者修改`)
          let existing = input.matches?.[index]?store.getCard(input.matches[index]):store.read().cards.find(c => c.type === candidate.type &&
            (phase.global || c.type === 'world' ? c.title === candidate.title :
              c.volume === job.volume && (['chapter', 'unit','chapter-collection'].includes(c.type) ? c.number === candidate.number : c.type === candidate.type)))
          if(blueprint)existing=blueprintMatches[index]
          if(job.polishTargets){
            const target=job.polishTargets.find(t=>blueprint?t.slot===candidate.blueprintSlot:['P5','P6'].includes(job.phase)?t.number===candidate.number:true)
            if(!target||input.matches?.[index]&&input.matches[index]!==target.id)throw Error('润色候选只能更新原来的已保存卡片')
            existing=store.getCard(target.id)
            if(!existing||existing.version!==job.baseline[target.id])throw Error('待润色卡片已变化，请刷新并重新润色')
          }
          if(candidate.type==='character') {
            if(!input.matches?.[index]&&matching)throw Error(`角色“${candidate.title}”已有身份，请明确关联人物，避免同名覆盖`)
            const matched=input.matches?.[index]?store.getCard(input.matches[index]):null
            if(matched&&!matched.characterId)throw Error('请先迁移旧角色身份再关联')
            const characterId=matched?.characterId
            existing=characterId?store.cards({type:'character',volume:job.volume}).find(c=>c.characterId===characterId):null
            const last=Math.max(0,...factsAt(root,job.volume,store.catalogue(job.volume).chapters.length+1).filter(f=>f.volume===job.volume).map(f=>f.number))
            const requested=job.source?input.effectiveFroms?.[index]:undefined
            const effectiveFrom={volume:job.volume,number:requested??last+1}
            if(!Number.isInteger(effectiveFrom.number)||effectiveFrom.number<1||effectiveFrom.number>(store.read().volumes.find(v=>v.id===job.volume)?.chapterCount??0))throw Error('请选择当前卷范围内的角色生效章')
            const candidateState=candidate.characterState??characterState({},candidate.title,candidate.content)
            let targetState=candidateState
            if(existing){
              const selected=input.mergeFields?.[index]
              if(!Array.isArray(selected)||!selected.length||selected.some(k=>!characterMergeFields.has(k)))throw Error('该人物本卷已有角色卡，请比较并选择需要补充的字段；不会自动覆盖')
              targetState={...existing.character.state};for(const field of selected)if(CHARACTER_FIELDS.includes(field))targetState[field]=candidateState[field]
              if(input.expectedVersions?.[existing.id]!==existing.version)throw Error('导入对照的角色版本已变化，请重新读取')
            }
            const requestId=`${job.id}:${index}`
            const result=characters.write(root,{action:'character-save',requestId,revisionMode:existing&&effectiveFrom.number>existing.character.effectiveFrom.number?'supplement':existing?'historical':undefined,volume:job.volume,card:{...(existing??{}),id:existing?.id,type:'character',title:targetState.name,content:'',characterId,sourceId:candidate.sourceId,sourceTitle:candidate.title,evidence:candidate.evidence,expectedVersion:existing?.version,
              ...(job.source?{preparationVolume:existing?.preparationVolume,preparationDependencies:existing?.preparationDependencies}:{preparationVolume:job.volume,preparationDependencies:candidate.preparationDependencies}),
              character:{...(existing?.character??{}),state:targetState,status:'confirmed',effectiveFrom,asOf:{volume:job.volume,number:effectiveFrom.number-1},plan:!existing||input.mergeFields?.[index]?.includes('plan')?candidate.characterPlan??'':existing.character.plan,authorNotes:!existing?candidate.characterAuthorNotes??{notes:'',secrets:''}:Object.fromEntries(['notes','secrets'].map(key=>[key,input.mergeFields?.[index]?.some(field=>field==='authorNotes'||field===`authorNotes.${key}`)?candidate.characterAuthorNotes?.[key]??'':existing.character.authorNotes[key]])),provenance:[...(existing?.character?.provenance??[]),{kind:job.source?'import':'author-generated',sourceId:job.source?.id,evidence:candidate.evidence,...(candidate.authorEdited?{authorEdited:true}:{})}]}}},sessionId)
            const card=result.card;if(existing)updatedCount++;else newCount++;candidate.adoptedId=card.id;candidate.adoptedVersion=card.version;job.baseline[card.id]=card.version;published.push(card);save(root,state);continue
          }
          if(!blueprint&&input.matches?.[index]&&existing?.type!=='character')throw Error('关联目标必须是当前项目角色')
          if(job.planningVersion===1&&job.phase==='P6'){
            const card=store.saveChapterCollection({...existing,...candidate,id:existing?.id,volume:job.volume,scope:'volume',expectedVersion:existing?job.baseline[existing.id]:undefined},job.baseline)
            if(existing)updatedCount++;else newCount++
            candidate.adoptedId=card.id;candidate.adoptedVersion=card.version;published.push(card)
            // P6 is an embedded collection model. Adoption updates only the
            // collection card; it must not create, mutate, or re-link legacy
            // chapter children or the P5 unit card.
            job.baseline[card.id]=card.version
            save(root,state);continue
          }
          const card = store.saveCard({ ...(existing ?? {}), ...candidate,
            id: existing?.id ?? (candidate.key ? keyMap[candidate.key] : undefined),
            expectedVersion: existing ? job.baseline[existing.id] : undefined,
            content:job.source&&existing?`${existing.content}\n\n### 来源补充\n${candidate.content}`:candidate.content, sourceTitle:job.source?candidate.title:existing?.sourceTitle,
            parentId: keyMap[candidate.parent] ?? candidate.parent ?? null, parent: undefined, key: undefined,
            scope: phase.global || candidate.type === 'world' ? 'global' : 'volume', volume: phase.global ? undefined : existing?.volume ?? job.volume,
            volumes: [...new Set([...(existing?.volumes ?? []), ...(phase.global ? [] : [job.volume])])] })
          if(existing)updatedCount++;else newCount++
          candidate.adoptedId = card.id;candidate.adoptedVersion=card.version;job.baseline[card.id]=card.version;if(candidate.key)job.keyMap[candidate.key]=card.id; published.push(card); save(root, state)
          if (card.type === 'world' && input.syncWorldbook === true && syncWorldEntry) {
            const entry = syncWorldEntry(root, card)
            candidate.worldbookResult = entry; save(root, state)
            if (!entry.ok) return { ok: false, cards: published, newCount, updatedCount, failedIndex, reason: `已采纳${published.length}张；${failedTitle}世界书同步失败：${entry.reason}`, worldbookEffects: 'partial' }
          }
        }
        // Selecting every visible character is still a partial adoption if the
        // parser removed off-stage or duplicate entries from the model response.
        const partialBatch=job.candidates.excludedCards?.length || job.candidates.duplicateCards?.length ||
          job.candidates.cards.some(c=>!c.adoptedId)
        const acceptedPlots=job.phase==='P2'&&partialBatch
          ?new Set(job.candidates.cards.flatMap(c=>c.adoptedId?c.plotRefs??[]:[])):null
        for (const plot of job.candidates.plots) if (!plot.adoptedId&&(!acceptedPlots||acceptedPlots.has(plot.id))) {
          failedIndex = undefined; failedTitle = `情节材料“${plot.title}”`
          const card = store.saveCard({ ...plot, type: 'plot-material', volume: job.volume, scope: 'volume' })
          plot.adoptedId = card.id; save(root, state)
        }
      } catch (error) {
        // A saved prefix must reach the client so it can reload durable progress.
        if (!published.length) throw error
        return { ok: false, cards: published, newCount, updatedCount, failedIndex,
          reason: `已采纳${published.length}张；${failedTitle}失败：${error.message}`,
          worldbookEffects: phase.id === 'P3' && input.syncWorldbook === true ? 'partial' : 'none' }
      }
      job.workflowSnapshot=workflowSnapshot(root,job,state);save(root,state)
      return { ok: true, cards: published, newCount,updatedCount, alreadyCompletedCount, worldbookEffects: phase.id === 'P3' && input.syncWorldbook === true ? 'updated' : 'none' }
    }
    if (input.action === 'adopt') {
      for(const chapter of job.chapters.filter(c=>input.numbers?input.numbers.includes(c.number):c.number<=Number(input.through)))assertNotModelRefusal(chapter.text)
      checkWorkflowSnapshot(root,job,state)
      const remaining = job.chapters.filter(c => !c.adopted), through = Number(input.through)
      const selected = input.numbers ?? remaining.filter(c => c.number <= through).map(c => c.number)
      const requested=input.numbers??job.chapters.filter(c=>c.number<=through).map(c=>c.number)
      if(requested.length&&requested.every(number=>job.chapters.some(c=>c.number===number&&c.adopted))){
        // Automatic publication and a repeated client request may meet here.
        // Return the same formal versions without replaying memory or effects.
        const adopted=requested.map(number=>state.prose.find(p=>p.volume===job.volume&&p.number===number))
        for(const prose of adopted)assertNotModelRefusal(prose?.text)
        if(adopted.some((p,i)=>!p||p.version!==job.chapters.find(c=>c.number===requested[i]).version||!existsSync(store.path(p.sourcePath))||sha256Text(readFileSync(store.path(p.sourcePath),'utf8'))!==p.fileHash))return{ok:false,adopted:[],reason:'已采纳正文文件版本已变化或已缺失，请重新读取'}
        return{ok:true,adopted,alreadyAdopted:true,memory:'chapter-facts-updated',worldbookEffects:'already-committed'}
      }
      if (!selected.length || selected.some((n, i) => n !== remaining[i]?.number)) throw Error('只能采纳连续前缀')
      const adopted = []
      for (const number of selected) {
        const chapter = job.chapters.find(c => c.number === number)
        let result
        try {
          if (chapter.state !== 'completed') throw Error('未完成章节不能采纳')
          const current = load(root).prose.find(p => p.volume === job.volume && p.number === number)
          if(job.validationPolicy&&(current?.version??null)!==(chapter.publishedVersion??(Object.hasOwn(chapter,'targetFileVersion')?chapter.targetFileVersion:chapter.targetVersion??null)))throw Error('目标正式正文版本在任务创建后已变化，请基于当前正文新建修订任务；候选已保留')
          if (current && !input.expectedVersions?.[number]) throw Error('已有正文，采纳修订需要当前版本')
          if(!job.validationPolicy&&chapter.review?.status==='needs-author')throw Error('请先处理连续性检查')
          const liveJob=jobOf(load(root),job.id),live=liveJob.chapters.find(c=>c.number===number)
          if(!job.validationPolicy&&(live.needsReview||inputsChanged(root,liveJob,liveJob.chapters.indexOf(live),!!live.review?.decision))){
            const latest=load(root);jobOf(latest,job.id).chapters.find(c=>c.number===number).needsReview=true;save(root,latest)
            throw Error('正文所依据的前文、目标正文或准备资料已变化，请重新复核或记录作者结论')
          }
          result = publishProse(root, { volume: job.volume, number, text: chapter.text, adopt: true, dependencies:chapter.dependencies, review: chapter.review,validationPolicy:job.validationPolicy,worldbookDiff:chapter.effectSourceHash===chapter.version?chapter.diagnostics?.worldbook?.timedEffectDiff:undefined,worldbookBase:chapter.worldbookBase, expectedVersion: input.expectedVersions?.[number],connectionId:job.connectionId,presetId:job.presetId,sessionId }, 'ai')
        }
        catch(error){return{ok:false,adopted,reason:`已采纳${adopted.length}章；第${number}章失败：${error.message}`,memory:adopted.length?'partial':'not-adopted',worldbookEffects:adopted.length?'partial':'none'}}
        adopted.push(result.prose)
        const latest = load(root); jobOf(latest, job.id).chapters.find(c => c.number === number).adopted = true; save(root, latest)
      }
      return { ok: true, adopted, memory: 'chapter-facts-updated', worldbookEffects: 'committed' }
    }
    throw Error('未知工作流操作')
  }
  function dispose() { closing=true;portraits?.dispose();unitMemories.dispose();characters.dispose(); for (const control of active.values()) { control.stop = true; control.token.cancel() } for (const repository of sqliteRepositories.values()) repository.close(); sqliteRepositories.clear();jsonRepositories.clear();pollViews.clear() }
  function readContextSnapshot(root){return withReadProjection(root,state=>({project:storeFor(root).read(),runtime:workflowRuntime(root,state)}))}
  function stageExternalSubmission(root,record) {
    for(const file of record.files??[])if(file.kind==='prose')assertNotModelRefusal(file.content?.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,''))
    const guard=record.workflowGuard
    if(!guard)throw workflowError('SUBMISSION_WORKFLOW_REQUIRED','旧正文提交缺少卷级校验')
    const state=load(root),file=record.files.find(f=>f.kind==='prose')
    state.externalSubmissions??=[]
    const existing=state.externalSubmissions.find(t=>t.id===record.id)
    if(existing&&existing.fileHash!==file.after)throw workflowError('SUBMISSION_TARGET_CONFLICT','提交记录身份对应不同的正文内容')
    if(!existing||['aborted','rolled-back'].includes(existing.status)){
      const id=chapterIdentity(guard.target.volume,guard.target.number),previous=state.prose.find(p=>p.id===id),fact=state.facts.find(f=>f.chapterId===id)
      const compact=value=>value?Object.fromEntries(Object.entries(value).filter(([key])=>!['text','summary','history'].includes(key))):null
      const replacement={id:record.id,chapterId:id,previousProse:compact(previous),previousFact:compact(fact),
        prose:{volume:guard.target.volume,number:guard.target.number,sourcePath:file.path},fileHash:file.after,status:'pending'}
      if(existing)Object.assign(existing,replacement);else state.externalSubmissions.push(replacement)
      save(root,state)
    }
  }
  function quarantineExternalSubmission(root,record) {
    const state=load(root)
    state.legacyUnassignedProse??=[]
    for(const file of record.files.filter(f=>f.kind==='prose')){
      if(!state.legacyUnassignedProse.includes(file.path))state.legacyUnassignedProse.push(file.path)
      for(const prose of state.prose.filter(p=>p.sourcePath===file.path))prose.needsReview=true
    }
    save(root,state)
  }
  function settleExternalSubmission(root,record,{completed=false,written=false,reason='',sessionId='',connectionId,presetId}={}) {
    const store=storeFor(root),state=load(root),guard=record.workflowGuard,file=record.files.find(f=>f.kind==='prose')
    if(!guard||!file)throw workflowError('SUBMISSION_WORKFLOW_REQUIRED','旧正文提交缺少卷级校验')
    const receipt=state.externalSubmissions?.find(t=>t.id===record.id)
    if(!completed){if(receipt){receipt.status=written?'prose-written':'aborted';receipt.reason=reason;save(root,state)}return {ok:true,pending:written}}
    const absolute=store.path(file.path)
    if(!existsSync(absolute)||sha256Text(readFileSync(absolute,'utf8'))!==file.after)throw workflowError('STALE_TARGET','已提交正文在登记前发生变化，原件已保留')
    const raw=readFileSync(absolute,'utf8'),prefix=/^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(raw)?.[0]??'',text=raw.slice(prefix.length),version=sha256Text(text)
    assertNotModelRefusal(text)
    const {volume,number}=guard.target,id=chapterIdentity(volume,number),previous=state.prose.find(p=>p.id===id)
    state.externalAdoptions??={}
    if(state.externalAdoptions[record.id]?.version===version){if(receipt&&receipt.status!=='completed'){receipt.status='completed';save(root,state)}return {ok:true,alreadyCompleted:true}}
    const sourceVersions=collectContextSources({root,kind:'prose',volume,number},{project:store.read(),runtime:workflowRuntime(root,state)})
    const relevant=['global-settings','work-world','current-volume','completed-unit-memories','previous-two-unit-prose','current-unit-prose']
    // Compare the same source sets without treating the just-written target as history.
    const lists=[sourceVersions.global,sourceVersions.world,sourceVersions.volume,sourceVersions.memories,sourceVersions.previousProse,sourceVersions.currentProse]
    const current=relevant.map((key,i)=>[key,Object.fromEntries(lists[i].map(c=>[c.id,c.version??null]))])
    const needsReview=canonicalJson(current)!==canonicalJson(guard.sources)
    const oldText=file.beforeContent==null?null:file.beforeContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'')
    const revised=guard.targetBeforeVersion!=null&&guard.targetBeforeVersion!==version
    const history=[...(previous?.history??[]),...(revised&&oldText!=null?[{text:oldText,version:guard.targetBeforeVersion,adopted:true}]:[])]
    const prose={...previous,id,volume,number,sourcePath:file.path,text,version,fileHash:file.after,frontmatter:prefix,origin:'legacy-submission',adopted:true,needsReview,history,externalSubmissionId:record.id}
    state.prose=state.prose.filter(p=>p.id!==id);state.prose.push(prose)
    state.facts=state.facts.filter(f=>f.chapterId!==id);state.facts.push({chapterId:id,volume,number,text,sourceHash:version,summary:text.slice(-1600),fields:[],extraction:'source-text',needsReview,evidence:{sourcePath:file.path,hash:file.after}})
    if(receipt){receipt.status='completed';receipt.reason=''}
    state.externalAdoptions[record.id]={chapterId:id,version,at:new Date().toISOString()};save(root,state)
    const unit=Math.ceil(number/15)
    try{unitMemories.enqueue(root,{volume,number:unit,sessionId,connectionId,presetId})}catch(error){if(!['MEMORY_SOURCE_INCOMPLETE','MEMORY_SOURCE_MISSING','MEMORY_SOURCE_STALE'].includes(error.code))throw error}
    return {ok:true,prose,needsReview}
  }
  function reconcileExternalRollback(root,record) {
    const state=load(root),receipt=state.externalSubmissions?.find(t=>t.id===record.id),guard=record.workflowGuard
    if(!guard||receipt?.status==='rolled-back')return {ok:true,alreadyReconciled:true}
    const file=record.files.find(f=>f.kind==='prose'),store=storeFor(root),path=store.path(file.path)
    const raw=existsSync(path)?readFileSync(path,'utf8'):null
    if((raw==null?null:sha256Text(raw))!==file.before)return {ok:false,code:'STALE_TARGET',reason:'正文存在作者修改，未调整其索引'}
    const {volume,number}=guard.target,id=chapterIdentity(volume,number),current=state.prose.find(p=>p.id===id)
    state.prose=state.prose.filter(p=>p.id!==id);state.facts=state.facts.filter(f=>f.chapterId!==id)
    if(raw!=null){
      const prefix=/^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(raw)?.[0]??'',text=raw.slice(prefix.length),version=sha256Text(text),history=current?.history??[]
      state.prose.push({...receipt?.previousProse,id,volume,number,sourcePath:file.path,text,version,fileHash:file.before,frontmatter:prefix,
        adopted:true,history:history.at(-1)?.version===version?history.slice(0,-1):history,origin:receipt?.previousProse?.origin??'legacy'})
      state.facts.push({...receipt?.previousFact,chapterId:id,volume,number,text,sourceHash:version,summary:text.slice(-1600),fields:receipt?.previousFact?.fields??[],evidence:{sourcePath:file.path,hash:file.before}})
    }
    if(receipt)receipt.status='rolled-back'
    if(state.externalAdoptions)delete state.externalAdoptions[record.id]
    save(root,state)
    try{unitMemories.enqueue(root,{volume,number:Math.ceil(number/15)})}catch(error){if(!['MEMORY_SOURCE_INCOMPLETE','MEMORY_SOURCE_MISSING','MEMORY_SOURCE_STALE'].includes(error.code))throw error}
    return {ok:true}
  }
  return { read, write, context, dispose, beginClose(){
      closing=true
      portraits?.dispose()
      unitMemories.beginClose()
      for(const control of active.values()){
        control.stop=true
        control.pause=true
        control.token.cancel()
      }
    }, readContextSnapshot,
    volumeInfo(root,id){return storeFor(root).volumeInfo(id)},
    readProseRange(root,options){
      const repository=sqliteFor(root)
      if(!repository)throw Error('无法读取作品数据库，请重新打开作品')
      return repository.readProseRange(options)
    },
    readExportSnapshot(root) { const state=load(root);return {project:storeFor(root).read(),drafts:state.drafts??[],jobs:state.jobs} },
    releaseProject(root){requireIdle(root);unitMemories.forgetRoot(root);sqliteRepositories.get(root)?.close();sqliteRepositories.delete(root);jsonRepositories.delete(root);stores.delete(root)},
    restoreProject(root){unitMemories.restoreRoot(root)},
    stageExternalSubmission,settleExternalSubmission,quarantineExternalSubmission,reconcileExternalRollback,
    isBusy: root => [...active.keys()].some(k => k.startsWith(`${root}:`)) }
}

