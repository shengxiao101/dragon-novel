import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createWorkflowStore } from './workflow-v2-store.js'
import { CHARACTER_FIELDS, characterState, modelCharacterStateInput, characterHash, beforePoint, volumeOrder, validatePoint, normalizeCharacterCard, characterPresentAt, characterLifecycleNeedsReviewAt } from './character-schema.js'
import { atomicWriteJson } from '../lib/fsx.js'
import { CancellationToken } from '../runtime/model-adapter.js'
import { sha256Text } from '../lib/hashing.js'
import { characterTransactions } from './character-transactions.js'
import { portraitPromptRequest, parsePortraitPrompt, portraitNeedsDetail } from './portrait-prompt.js'
import { parseStructuredModelOutput } from './structured-model-output.js'
import {aggregateUsage} from './unified-context-budget.js'
import {collectContextSources} from './unified-context-sources.js'
import {parseInheritedState} from './character-inheritance.js'
import {taskDescriptor} from './unified-prompt-builder.js'

const runtimePath = '.novel-workshop/characters-v3/runtime.json'
const aliases = { 姓名:'name',别名:'aliases',身份:'identity',外貌:'appearance',性格:'personality',动机:'motivation',能力:'abilities',资源:'resources',装备:'resources',关系:'relationships',经历:'pastEvents',状态:'currentCondition',伤势:'currentCondition',已知信息:'knowledge' }
const fieldKey = value => Object.hasOwn(aliases,value) ? aliases[value] : value
const factVersion = f => characterHash({sourceHash:f.sourceHash,memoryHash:f.memoryHash,fields:f.fields??[]})
const arrayFields = new Set(['aliases','abilities','resources','knowledge'])
export function createCharacterService({ getFacts, generate, requireIdle, active, acquireActivity, getStore=createWorkflowStore, getPortraitSettings=()=>({}), getRuntimeStorage=()=>null,onError=()=>{} }) {
  const storeFor = getStore
  let disposed=false
  function load(root) {
    const store=storeFor(root);store.recover()
    const storage=getRuntimeStorage(root)
    if (storage?.readAux) {
      const persisted=storage.readAux('character-runtime', null)
      if (persisted && typeof persisted==='object') {
        persisted.roster ??= {}; persisted.casts ??= {}; persisted.jobs ??= []; if(!persisted.closures||typeof persisted.closures!=='object'||Array.isArray(persisted.closures))persisted.closures={}; persisted.migrations ??= []
        return persisted
      }
    }
    const path = store.path(runtimePath)
    const state = existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : { jobs:[], closures:{}, migrations:[], roster:{} }
    if(!state.closures||typeof state.closures!=='object'||Array.isArray(state.closures))state.closures={}
    state.roster ??= {}
    state.casts ??= {}
    return state
  }
  function save(root, state) {
    const storage=getRuntimeStorage(root)
    if (storage?.writeAux) { storage.writeAux('character-runtime', state); return }
    atomicWriteJson(storeFor(root).path(runtimePath,'write'),state)
  }
  function castFor(root,volume,state=load(root),cards=storeFor(root).cards({type:'character'})) {
    const stored=state.casts[volume],current=stored??{excluded:[]}
    return {excluded:stored?.excluded??cards.filter(c=>c.volume===volume&&c.character?.presence==='offstage').map(c=>c.characterId),version:characterHash(current)}
  }
  function reviewedRoster(root, roster=load(root).roster) {
    const sources=new Map()
    const review=period=>{
      if(!period?.exitAt)return period
      const {volume,number}=period.exitAt,key=`${volume}:${number}`
      if(!sources.has(key))sources.set(key,getFacts(root,volume,number+1).find(f=>f.volume===volume&&f.number===number))
      const source=sources.get(key)
      return {...period,exitNeedsReview:!period.exitSourceHash||!source||source.needsReview||source.sourceHash!==period.exitSourceHash}
    }
    return Object.fromEntries(Object.entries(roster).map(([id,period])=>[id,{...review(period),...(period.absences?{absences:period.absences.map(review)}:{})}]))
  }
  function history(root, card) {
    const store = storeFor(root)
    return (card.snapshots ?? []).map(id => {
      const path = store.path(`.novel-workshop/characters-v3/snapshots/${id}.json`)
      if(!existsSync(path))throw Error(`角色历史快照缺失：${id}；请恢复原件`)
      const value=JSON.parse(readFileSync(path,'utf8'))
      if(characterHash(value)!==id)throw Error(`角色历史快照已变化：${id}；请恢复原件`)
      return {...value,snapshotId:id}
    }).filter(Boolean)
  }
  function identities(root, suppliedCards) {
    const map = new Map()
    for (const card of suppliedCards??storeFor(root).cards({type:'character'})) if (card.characterId) {
      const previous = map.get(card.characterId) ?? { id:card.characterId, name:card.title, aliases:[], cards:[] }
      previous.name = card.title; previous.aliases = [...new Set([...previous.aliases, ...(card.character?.state.aliases ?? [])])]
      previous.cards.push({id:card.id,volume:card.volume,title:card.title}); map.set(card.characterId,previous)
    }
    return [...map.values()]
  }
  function resolveFacts(root, facts, at, suppliedCards) {
    const cards = suppliedCards??storeFor(root).cards({type:'character'})
    return facts.flatMap(f => (f.fields ?? []).map((field,index) => {
      let characterId = field.characterId || null
      if (!characterId) {
        const matches = cards.filter(c => c.characterId && (!at || volumeOrder(c.volume) <= volumeOrder(at.volume)) &&
          (c.title === field.entity || c.character?.state.aliases.includes(field.entity)))
        const ids = [...new Set(matches.map(c=>c.characterId))]
        if (ids.length === 1) characterId = ids[0]
      }
      if(characterId&&!cards.some(c=>c.characterId===characterId))characterId=null
      const key=fieldKey(field.field)
      let targetCharacterId=field.targetCharacterId, invalidTarget=false
      if(key==='relationships') {
        if(targetCharacterId)invalidTarget=!cards.some(c=>!c.missing&&c.characterId===targetCharacterId)
        // Retained reviews sometimes name the other person but omit its ID.
        // Link a set only when that text identifies exactly one confirmed,
        // already available person. Do not retarget explicit IDs, infer a
        // removal, or link through the actor's own name or a future card.
        else if(characterId&&(field.operation??'set')==='set'&&typeof field.value==='string') {
          const matches=cards.filter(c=>!c.missing&&c.characterId&&c.characterId!==characterId&&c.character?.status==='confirmed'&&
            (!at||volumeOrder(c.volume)<=volumeOrder(at.volume))&&beforePoint(c.character.effectiveFrom,{volume:f.volume,number:f.number+1})&&
            [c.title,...(c.character.state.aliases??[])].some(name=>typeof name==='string'&&name.trim()&&field.value.includes(name)))
          const ids=[...new Set(matches.map(c=>c.characterId))]
          if(ids.length===1)targetCharacterId=ids[0]
        }
      }
      return { ...field, characterId, ...(key==='relationships'?{targetCharacterId}:{}), field:key, chapterId:f.chapterId, sourceHash:f.sourceHash, volume:f.volume, number:f.number,
        factId:`${f.chapterId}:${index}`, pending:!characterId || !CHARACTER_FIELDS.includes(key) || f.needsReview || field.confirmed === false || invalidTarget }
    }).filter(field=>field.decision!=='excluded'))
  }
  function applyChanges(state, changes, provenance) {
    const conflicts = []
    for (const change of changes) {
      // Review facts also contain ordinary plot events with free-form fields.
      // Keep those records in chapter history without interpreting them as a
      // character update or an unresolved state conflict. Classify on read so
      // legacy facts work without rewriting or auto-confirming author data.
      if (!CHARACTER_FIELDS.includes(change.field)) continue
      // A hypothesis/negation is history, not a proposed actual state update.
      // Match the prompt fact filter instead of blocking the next chapter on it.
      if (['hypothesis','negated'].includes(change.certainty)) continue
      if (change.pending) { conflicts.push(change);continue }
      const key = change.field
      let operation = change.operation || 'set'
      if (arrayFields.has(key)) {
        // Some reviewers return a single acquired item as `set: "text"`.
        // Read those retained facts as one addition; replacing the whole list
        // would erase previously known information or possessions. An explicit
        // array set (including []) still means replace, as the contract states.
        if (operation === 'set' && typeof change.value === 'string' && change.value.trim()) operation = 'add'
        if (!['add','remove','set'].includes(operation)) {conflicts.push(change);continue}
        if (operation === 'set' && !Array.isArray(change.value)) {conflicts.push(change);continue}
        const values = Array.isArray(change.value) ? change.value.map(String) : [String(change.value)]
        state[key] = operation === 'set' ? values : operation === 'remove' ? state[key].filter(v=>!values.includes(v)) : [...new Set([...state[key],...values])]
      } else if (key === 'relationships') {
        if (!change.targetCharacterId || !['set','remove'].includes(operation)) {conflicts.push(change);continue}
        state.relationships = state.relationships.filter(r=>r.targetCharacterId!==change.targetCharacterId)
        if (operation !== 'remove') state.relationships.push({targetCharacterId:change.targetCharacterId,description:String(change.value)})
      } else if (key === 'customFields') { conflicts.push(change);continue }
      else if (operation !== 'set' || typeof change.value !== 'string') { conflicts.push(change);continue }
      else state[key] = change.value
      provenance.push({field:key,chapterId:change.chapterId,sourceHash:change.sourceHash,quote:change.quote,factId:change.factId})
    }
    return conflicts
  }
  function dependencies(root, value, cache={cards:null,facts:new Map()}) {
    const problems = []
    if(value.dependencies?.historySources){
      cache.inheritance??=new Map()
      if(!cache.inheritance.has(value.effectiveFrom.volume))cache.inheritance.set(value.effectiveFrom.volume,inheritanceMaterial(root,value.effectiveFrom.volume))
      if(characterHash(cache.inheritance.get(value.effectiveFrom.volume).versions)!==characterHash(value.dependencies.historySources))problems.push({kind:'inheritance-history'})
    }
    if(typeof value.dependencies?.rosterPresence==='boolean') {
      cache.roster??=reviewedRoster(root)
      const lifecycle=cache.roster[value.characterId]
      // The return card was necessarily prepared before the matching roster entry.
      const returning=[lifecycle,...(lifecycle?.absences??[])].some(event=>event?.returnAt?.volume===value.effectiveFrom.volume&&event.returnAt.number===value.effectiveFrom.number)
      if(characterLifecycleNeedsReviewAt(lifecycle,value.effectiveFrom)||!returning&&value.dependencies.rosterPresence!==characterPresentAt(lifecycle,value.effectiveFrom))problems.push({kind:'roster',id:value.characterId})
    }
    cache.cards??=storeFor(root).cards({type:'character'})
    for (const [id,version] of Object.entries(value.dependencies?.cards ?? {})) if (cache.cards.find(c=>c.id===id)?.version !== version) problems.push({kind:'card',id})
    const key=`${value.effectiveFrom.volume}:${value.effectiveFrom.number}`
    if(!cache.facts.has(key))cache.facts.set(key,getFacts(root,value.effectiveFrom.volume,value.effectiveFrom.number))
    const facts = cache.facts.get(key)
    // Earlier supplements kept provenance but did not record complete dependencies.
    for(const source of value.provenance??[])if(source.factId&&source.chapterId&&source.sourceHash&&!value.dependencies?.facts?.[source.chapterId]&&!facts.some(f=>f.chapterId===source.chapterId&&f.sourceHash===source.sourceHash&&!f.needsReview))problems.push({kind:'fact',id:source.chapterId})
    if (value.dependencies?.factSetVersion && value.dependencies.factSetVersion !== characterHash(facts.filter(f=>!f.needsReview).map(f=>[f.chapterId,factVersion(f)]))) problems.push({kind:'fact-set'})
    for (const [id,version] of Object.entries(value.dependencies?.facts ?? {})) if (!facts.some(f=>f.chapterId===id&&factVersion(f)===version&&!f.needsReview)) problems.push({kind:'fact',id})
    const currentFacts = resolveFacts(root,facts,value.effectiveFrom,cache.cards).filter(f=>f.characterId===value.characterId && beforePoint(value.asOf,f) && beforePoint(f,value.effectiveFrom))
    // Facts arriving after the snapshot's source set also require review.
    if (value.dependencies?.factSetVersion && currentFacts.some(f=>!value.dependencies?.facts?.[f.chapterId])) problems.push({kind:'new-facts'})
    return problems
  }
  function decorate(root, card, cache) {
    if (!card.character) return {...card,legacyCharacter:true,needsReview:true}
    const issues = dependencies(root,card.character,cache)
    return {...card,needsReview:issues.length>0,dependencyIssues:issues}
  }
  function snapshotAt(root,card,point) {
    const descriptors=card.snapshotDescriptors??[]
    const selected=descriptors.filter(v=>v.status==='confirmed'&&v.effectiveFrom.number<=point.number).sort((a,b)=>a.effectiveFrom.number-b.effectiveFrom.number).at(-1)
    const path=selected?storeFor(root).path(`.novel-workshop/characters-v3/snapshots/${selected.id}.json`):null
    if(path&&!existsSync(path))throw Error('角色历史快照缺失，请恢复原件')
    const archived=path?JSON.parse(readFileSync(path,'utf8')):null
    if(archived&&characterHash(archived)!==selected.id)throw Error('角色历史快照已变化，请恢复原件')
    const versions=descriptors.length===(card.snapshots??[]).length?[archived,card.character].filter(Boolean):[...history(root,card),card.character].filter(Boolean)
    return versions.filter(v=>v.status==='confirmed'&&(beforePoint(v.effectiveFrom,point)||v.effectiveFrom.volume===point.volume&&v.effectiveFrom.number===point.number))
      .sort((a,b)=>a.effectiveFrom.number-b.effectiveFrom.number).at(-1)
  }
  function stateAt(root, volume, number, facts, snapshotNumber=number, supplementId) {
    const cards=storeFor(root).cards({type:'character'}),cache={cards,facts:new Map()}
    const point = {volume,number}, result = [], allChanges = resolveFacts(root,facts,point,cards)
    const roster=reviewedRoster(root);cache.roster=roster
    const excluded=castFor(root,volume,load(root),cards).excluded
    for (const card of cards.filter(c=>c.volume===volume&&!excluded.includes(c.characterId))) {
      if (!card.character) continue
      const lifecycle=roster[card.characterId]
      if(card.id!==supplementId&&!characterPresentAt(lifecycle,point))continue
      const base = snapshotAt(root,card,{volume,number:snapshotNumber})
      if (!base) continue
      const state = structuredClone(base.state), provenance = [...base.provenance]
      const changes = allChanges.filter(f=>(f.characterId===base.characterId || !f.characterId&&(f.entity===base.state.name||base.state.aliases.includes(f.entity))) && beforePoint(base.asOf,f) && beforePoint(f,point))
      const conflicts = applyChanges(state,changes,provenance)
      result.push({cardId:card.id,characterId:base.characterId,title:state.name,state,provenance,conflicts,
        needsReview:dependencies(root,base,cache).length>0,character:{...base,state,provenance}})
    }
    return result
  }
  function inheritanceMaterial(root,volume) {
    const collected=collectContextSources({root,volume,number:1,kind:'character-inherit',contextProfile:'character'})
    const sources=[...collected.memories,...collected.previousProse]
    return {sources,versions:Object.fromEntries(sources.map(source=>[source.id,source.version])),warnings:collected.warnings}
  }
  function prepare(root, input, sessionId) {
    requireIdle(root)
    const store = storeFor(root), cards = store.cards({type:'character'}), state = load(root), roster=reviewedRoster(root,state.roster), order = volumeOrder(input.volume)
    store.catalogue(input.volume)
    const previous = store.read().volumes.find(v=>volumeOrder(v.id)===order-1)
    const closure = previous ? state.closures[previous.id] : null
    if (previous && (!closure || closure.needsReview)) throw Error('请先确认前卷实际结束章和卷末结算，再生成正式的本卷候选')
    if (closure && closure.version !== closureHash(root,previous.id,closure.through)) throw Error('前卷结算依据已变化，请重新结算')
    const excluded=castFor(root,input.volume,state,cards).excluded
    const ids = input.characterIds ?? [...new Set(cards.filter(c=>c.characterId&&volumeOrder(c.volume)<order&&!excluded.includes(c.characterId)).map(c=>c.characterId))]
    if (!Array.isArray(ids) || !ids.length) throw Error('请选择需要继承的人物；第一卷或新人物请使用新增角色')
    const facts = getFacts(root,input.volume,1), allChanges = resolveFacts(root,facts,{volume:input.volume,number:1})
    const material=inheritanceMaterial(root,input.volume),created = [], queued=[]
    for (const characterId of [...new Set(ids)]) {
      if(excluded.includes(characterId))throw Error('人物未列入本卷登场名单，请先保存登场安排再准备卷卡')
      const presence = roster[characterId],targetPoint={volume:input.volume,number:1}
      if(characterLifecycleNeedsReviewAt(presence,targetPoint))throw Error('人物实际退场依据已变化，请复核并重新确认出入记录')
      const already = cards.find(c=>c.characterId===characterId&&c.volume===input.volume)
      if (already && !input.rebuild) {created.push(already);continue}
      if(!characterPresentAt(presence,targetPoint)&&!input.includeExited)continue
      const prior = cards.filter(c=>c.characterId===characterId&&c.character&&volumeOrder(c.volume)<order).sort((a,b)=>volumeOrder(a.volume)-volumeOrder(b.volume)).at(-1)
      if(!prior)throw Error('前卷人物资料尚未确认或需要复核')
      const sourceClosure=state.closures[prior.volume]
      if(sourceClosure&&sourceClosure.version!==closureHash(root,prior.volume,sourceClosure.through))throw Error('来源卷结算依据已变化，请重新结算')
      const sourceThrough=sourceClosure?.through??Math.max(0,...facts.filter(f=>f.volume===prior.volume).map(f=>f.number))
      const baseline=snapshotAt(root,prior,{volume:prior.volume,number:Math.max(1,sourceThrough)})
      if(!baseline||dependencies(root,baseline).length)throw Error('前卷实际结束前的人物资料尚未确认或需要复核')
      const value = structuredClone(baseline), provenance = [...value.provenance]
      const changes = allChanges.filter(f=>(f.characterId===characterId||!f.characterId&&(f.entity===baseline.state.name||baseline.state.aliases.includes(f.entity)))&&beforePoint(baseline.asOf,f))
      const conflicts = applyChanges(value.state,changes,provenance)
      const candidateDependencies = {cards:{[prior.id]:prior.version},facts:Object.fromEntries(facts.filter(f=>!f.needsReview).map(f=>[f.chapterId,factVersion(f)])),factSetVersion:characterHash(facts.filter(f=>!f.needsReview).map(f=>[f.chapterId,factVersion(f)])),rosterPresence:characterPresentAt(presence,targetPoint),historySources:material.versions}
      Object.assign(value,{volumeId:input.volume,volumeCardId:already?.id,asOf:{volume:previous.id,number:closure.through},effectiveFrom:targetPoint,snapshotKind:'volume-start',status:'candidate',presence:already?.character?.presence??'active',plan:already?.character?.plan || '',authorNotes:already?.character?.authorNotes??{secrets:'',notes:''},dependencies:candidateDependencies,provenance})
      // Rebuild retains hand edits as a comparison candidate, never overwrites the existing card.
      const candidate = {id:`candidate-${randomUUID()}`,characterId,volume:input.volume,value,conflicts,existingCardId:already?.id,expectedVersion:already?.version,previousState:already?.character?.state,
        warnings:material.warnings.map(warning=>warning.message),evidence:[],inference:typeof generate==='function'?'pending':'manual-review'}
      if(typeof generate!=='function')candidate.warnings.push('未调用AI核对正文；此候选只应用显式人物事实，请核对完整卷初状态后确认。')
      for(const job of state.jobs)if(job.kind==='inherit'&&job.volume===input.volume&&job.candidate?.characterId===characterId&&!job.adoptedId&&['completed','failed','interrupted','pending'].includes(job.state))job.state='superseded'
      const job={id:candidate.id,kind:'inherit',volume:input.volume,state:typeof generate==='function'?'pending':'completed',candidate,workflowSnapshot:input.workflowSnapshot,
        cardId:prior.id,sourceVersion:prior.version,characterId,identities:identities(root,cards).map(c=>({id:c.id,name:c.name,aliases:c.aliases})),stateInput:value.state,effectiveFrom:targetPoint,
        instructions:String(input.instructions??'').slice(0,20000),connectionId:input.connectionId,presetId:input.presetId,raw:''}
      state.jobs.push(job)
      if(job.state==='pending')queued.push(job)
      created.push(candidate)
    }
    save(root,state)
    if(queued.length)void (async()=>{for(const job of queued){if(disposed)return;if(load(root).jobs.find(current=>current.id===job.id)?.state==='pending')await runAI(root,job,sessionId)}})()
    return {ok:true,candidates:created,characterJobs:queued}
  }
  function closureHash(root,volume,through) {
    // An ending becomes stale if more prose is adopted after it was closed.
    // With no later prose this retains the previous hash, including old closures.
    const facts = getFacts(root,volume,Math.max(through,storeFor(root).catalogue(volume).chapters.length)+1).filter(f=>f.volume===volume)
    return characterHash(facts.map(f=>[f.chapterId,f.sourceHash,f.memoryHash,f.needsReview]))
  }
  function read(root,input={}) {
    const state = load(root)
    for (const job of state.jobs) if (job.state==='running'&&!active.has(`${root}:character:${job.id}`)||job.state==='pending'&&![...active.keys()].some(key=>key.startsWith(`${root}:character:`))) {job.state='interrupted';job.reason='宿主重启，候选资料已保留，请重试';save(root,state)}
    if(input.portraitPromptCardId){
      const job=state.jobs.filter(j=>j.kind==='portrait-prompt'&&j.cardId===input.portraitPromptCardId).at(-1)
      return {promptJob:job?{id:job.id,refining:!!job.firstDraft && job.state==='running',startedAt:job.startedAt,state:job.state,reason:job.reason,expectedVersion:job.expectedVersion,candidate:job.candidate}:null}
    }
    const store = storeFor(root),sourceCards=store.cards({type:'character'}),roster=reviewedRoster(root,state.roster),cache={cards:sourceCards,facts:new Map(),roster}, cards = sourceCards.map(c=>decorate(root,c,cache))
    const closures = Object.fromEntries(Object.entries(state.closures).map(([volume,c])=>[volume,{...c,needsReview:c.version!==closureHash(root,volume,c.through)}]))
    const jobs = state.jobs.filter(j=>!input.volume||j.volume===input.volume)
    return {identities:identities(root,cards),characterCards:cards,characterJobs:jobs,closures,roster,casts:Object.fromEntries(store.read().volumes.map(v=>[v.id,castFor(root,v.id,state,sourceCards)])),
      characterStates:input.volume?stateAt(root,input.volume,Number(input.number)||1,getFacts(root,input.volume,Number(input.number)||1)):[],
      ...(input.characterCardId?{characterHistory:history(root,store.getCard(input.characterCardId)??{})}:{}),
      migrations:state.migrations,
      migration:cards.filter(c=>c.legacyCharacter).map(c=>({id:c.id,title:c.title,volume:c.volume,volumes:c.volumes,sourcePath:c.sourcePath,version:c.version}))}
  }
  function workflowState(root) {
    const state=load(root),store=storeFor(root),sourceCards=store.cards({type:'character'}),roster=reviewedRoster(root,state.roster)
    const cache={cards:sourceCards,facts:new Map(),roster}
    return {roster,casts:Object.fromEntries(store.read().volumes.map(v=>[v.id,castFor(root,v.id,state,sourceCards)])),jobs:state.jobs.map(job=>({id:job.id,kind:job.kind,volume:job.volume,state:job.state})),
      characterCards:sourceCards.map(card=>({id:card.id,needsReview:decorate(root,card,cache).needsReview}))}
  }
  async function runAI(root,job,sessionId) {
    const key = `${root}:character:${job.id}`, token = new CancellationToken(), control = { token }
    let release=()=>{}
    active.set(key,control)
    try {
      release=acquireActivity(root,'character-v3',job.id)
      job.generationTime??=job.startedAt??new Date().toISOString();job.generationSeed??=Number.parseInt(sha256Text(job.id).slice(0,8),16)
      {const state=load(root),current=state.jobs.find(item=>item.id===job.id);Object.assign(current,{generationTime:job.generationTime,generationSeed:job.generationSeed});save(root,state)}
      if(job.kind==='inherit'){
        const state=load(root),current=state.jobs.find(current=>current.id===job.id)
        current.state='running';save(root,state)
        if(dependencies(root,current.candidate.value).length)throw Error('角色继承来源已变化，请重新准备')
      }
      const selected = job.fields?.length ? job.fields : CHARACTER_FIELDS
      const request = { root,auditJobId:job.id,volume:job.volume,number:job.effectiveFrom.number,kind:'character-form',contextProfile:'character',contractId:'character-form-v1',taskType:'setting',phase:'P2',sessionId,
        generationTime:job.generationTime,generationSeed:job.generationSeed,connectionId:job.connectionId,presetId:job.presetId,characterIdentities:job.identities,characterCardId:job.cardId,
        characterName:job.stateInput.name,
        dynamicPayload:{...Object.fromEntries(Object.entries(job.dynamicPayload??{}).filter(([key])=>!['projectMaterial','identities','inheritanceBaseline'].includes(key))),stateInput:job.stateInput,selectedFields:selected},
        contextVersion:3,
        instructions:job.instructions??'' }
      request.task=taskDescriptor({kind:'character-form',phase:'P2',volume:job.volume,number:job.effectiveFrom.number,
        mode:job.mode,instructions:request.instructions,targetLength:2500,contractId:'character-form-v1'})
      if(job.kind==='portrait-prompt')Object.assign(request,{kind:'portrait-prompt',phase:undefined,contextProfile:'portrait',contractId:'portrait-prompt-v1',dynamicPayload:undefined},portraitPromptRequest(job))
      if(job.kind==='portrait-prompt')request.task=taskDescriptor({kind:'portrait-prompt',volume:job.volume,number:job.effectiveFrom.number,
        mode:job.mode,instructions:request.instructions,contractId:'portrait-prompt-v1'})
      let material
      if(job.kind==='inherit'){
        material=inheritanceMaterial(root,job.volume)
        Object.assign(request,{kind:'character-inherit',phase:undefined,contractId:'character-inherit-v1',characterCardId:undefined,characterId:job.characterId,contextProfile:'character',contextPhase:undefined,
          inheritanceFrom:{cardId:job.cardId,version:job.sourceVersion},inheritanceBaseline:{characterId:job.characterId,sourceVolume:job.candidate.value.asOf.volume,state:job.stateInput},
          inheritanceEvidenceSources:material.sources.map(source=>({id:source.id,title:source.title,version:source.version})),
          instructions:job.instructions??'',dynamicPayload:{selectedFields:selected,inheritanceWarnings:material.warnings}})
        request.task=taskDescriptor({kind:'character-inherit',volume:job.volume,number:job.effectiveFrom.number,
          mode:job.mode,instructions:request.instructions,targetLength:2500,contractId:'character-inherit-v1'})
      }
      if (typeof generate !== 'function') throw Error('语言模型服务不可用')
      const receive = async (input, firstUsage) => {
        let text='',finish=''
        for await (const chunk of generate(input,token)) {
          if(chunk.requestReset){text='';finish=''}
          text += chunk.text || '';finish = chunk.finish_reason || finish
          const state = load(root), current = state.jobs.find(j=>j.id===job.id)
          current.raw=text
          if(chunk.diagnostics)current.diagnostics=chunk.diagnostics
          if(chunk.streamDiagnostics)current.streamDiagnostics=chunk.streamDiagnostics
          if(chunk.usage){
            current.usage=mergeUsageSnapshot(current.usage,chunk.usage)
            current.usageNormalized=aggregateUsage([firstUsage,current.usage].filter(Boolean),current.diagnostics?.connectionId??null)
          }
          save(root,state)
          if(control.stop)break
        }
        if(control.stop)return
        if (finish!=='stop') throw Error('表单生成未完整结束，原结果已保留')
        return parseStructuredModelOutput(text, job.kind==='portrait-prompt'
          ? {label:'立绘提示词',matchesResult:value=>value?.positive!==undefined}
          : {label:'角色表单',matchesResult:value=>value?.state!==undefined})
      }
      const parsed = await receive(request)
      let state=load(root),current=state.jobs.find(j=>j.id===job.id)
      if (control.stop) {current.state='interrupted';save(root,state);return}
      if(job.kind==='portrait-prompt') {
        let candidate=parsePortraitPrompt(parsed,job)
        if(portraitNeedsDetail(candidate,job)){
          // A single text revision shares the job and cancellation token. It cannot enqueue an image.
          current.firstDraft={candidate,usage:current.usage,compilationId:current.diagnostics?.compilationId}
          delete current.usage
          current.raw=''
          save(root,state)
          let improved
          try {
            const revision=await receive({
              ...request,
              portraitSettings:{...request.portraitSettings,refineDraft:true},
              dynamicPayload:{...request.dynamicPayload,positive:candidate.positive}
            },current.firstDraft.usage)
            if(!control.stop)improved=parsePortraitPrompt(revision,job)
          } catch(error) {
            if(control.stop || error.code==='STALE_SOURCE' || (job.cardId && storeFor(root).getCard(job.cardId)?.version!==job.expectedVersion))throw error
            // Preserve the usable first draft without hiding a failed second request.
            try{onError(root,error,{kind:'character',operation:'立绘细节补全',id:'portrait-detail:'+job.id})}catch{}
          }
          state=load(root)
          current=state.jobs.find(j=>j.id===job.id)
          if(control.stop){current.state='interrupted';save(root,state);return}
          if(improved && (!portraitNeedsDetail(improved,job) || improved.positive.length>=candidate.positive.length))candidate=improved
          if(portraitNeedsDetail(candidate,job)){
            const warning=improved?'画面描述仍较简略，可补充构图或光影要求后润色。':'细节补全失败，已保留首轮提示词。'
            candidate.warnings=[warning,...candidate.warnings].slice(0,20)
          }
        }
        current.candidate={...candidate,baseHash:job.baseHash};current.state='completed';save(root,state);return
      }
      if(job.kind==='inherit'){
        if(dependencies(root,current.candidate.value).length)throw Error('角色继承期间来源已变化，原结果已保留，请重新准备')
        const result=parseInheritedState(parsed,job.stateInput,material.sources,job.identities)
        current.candidate={...current.candidate,value:{...current.candidate.value,state:result.state,provenance:[...current.candidate.value.provenance,...result.evidence.map(item=>({...item,kind:'inheritance-evidence'}))]},evidence:result.evidence,
          warnings:[...new Set([...current.candidate.warnings,...result.warnings])],inference:'completed'}
        current.state='completed';save(root,state);return
      }
      if (!parsed?.state || typeof parsed.state!=='object' || Array.isArray(parsed.state) || Object.keys(parsed.state).some(k=>!selected.includes(k))) throw Error('AI 修改了未选字段或返回格式无效')
      const merged = characterState({...job.stateInput,...modelCharacterStateInput(parsed.state,{identities:job.identities??identities(root)})},job.stateInput.name,'',true)
      const knownIds=(job.identities??identities(root)).map(c=>c.id)
      if(parsed.state.relationships&&merged.relationships.some(r=>r.targetCharacterId&&!knownIds.includes(r.targetCharacterId)))throw Error('AI 返回了不存在的人物关系标识，请在候选原文中复核')
      current.candidate = {state:merged,fields:Object.keys(parsed.state),baseHash:job.baseHash};current.state='completed';save(root,state)
    } catch(error) {
      const state=load(root),current=state.jobs.find(j=>j.id===job.id);current.state=control.stop?'interrupted':'failed';current.reason=error.message;current.code=error.code??'CHARACTER_GENERATION_FAILED';if(error.streamDiagnostics)current.streamDiagnostics=error.streamDiagnostics;save(root,state);if(!control.stop)try{onError(root,error,{kind:'character',...(job.kind==='portrait-prompt'?{operation:'立绘提示词生成'}:{}),number:job.effectiveFrom?.number})}catch{}
    } finally { active.delete(key);release() }
  }
  function write(root,input,sessionId) {
    const store = storeFor(root), state = load(root)
    if(input.action==='character-cast') {
      requireIdle(root);store.catalogue(input.volume)
      const current=state.casts[input.volume]??{excluded:[]},known=identities(root).map(c=>c.id)
      if(input.expectedVersion!==undefined&&input.expectedVersion!==characterHash(current))throw Error('本卷登场名单已变化，请刷新后重新选择')
      if(!Array.isArray(input.excluded)||input.excluded.some(id=>typeof id!=='string'||!known.includes(id)))throw Error('请选择有效的本卷人物')
      const cast={excluded:[...new Set(input.excluded)]}
      state.casts[input.volume]=cast;save(root,state)
      return {ok:true,cast:{...cast,version:characterHash(cast)}}
    }
    if (input.action==='character-save') {
      if (!input.card?.id && input.requestId) {
        const repeat=store.cards({type:'character'}).find(c=>c.creationRequestId===input.requestId)
        const hash=characterHash({volume:input.volume,character:input.card?.character,characterId:input.card?.characterId})
        if(repeat){if(repeat.creationRequestHash!==hash)throw Error('此创建请求已完成，请刷新并编辑已创建卡片');return {ok:true,card:repeat,alreadyCompleted:true}}
      }
      const existing = input.card?.id ? store.getCard(input.card.id) : null
      if (!input.card?.character) throw Error('请提交完整角色表单')
      let cardInput={...input.card,type:'character',volume:input.volume}
      if(existing?.character&&input.revisionMode==='supplement') {
        const point=validatePoint(cardInput.character.effectiveFrom,store.read().volumes)
        if(point.volume!==input.volume)throw Error('卷卡生效点必须位于所属卷')
        const facts=getFacts(root,input.volume,point.number)
        const actual=stateAt(root,input.volume,point.number,facts,point.number,existing.id).find(c=>c.characterId===existing.characterId)
        if(!actual||actual.conflicts.length||actual.needsReview)throw Error('增补前的实际状态尚未确认，请先复核变化')
        const full=structuredClone(actual.state)
        for(const key of CHARACTER_FIELDS)if(characterHash(existing.character.state[key])!==characterHash(cardInput.character.state[key]))full[key]=cardInput.character.state[key]
        const confirmedFacts=facts.filter(f=>!f.needsReview)
        const dependencies={...actual.character.dependencies,facts:Object.fromEntries(confirmedFacts.map(f=>[f.chapterId,factVersion(f)])),factSetVersion:characterHash(confirmedFacts.map(f=>[f.chapterId,factVersion(f)])),rosterPresence:characterPresentAt(reviewedRoster(root)[existing.characterId],point)}
        cardInput={...cardInput,character:{...cardInput.character,state:full,asOf:{volume:input.volume,number:point.number-1},dependencies,provenance:actual.provenance}}
      }
      const normalized = normalizeCharacterCard(cardInput,existing,store.read().volumes)
      const value = normalized.character
      if (value.status==='confirmed') {
        if (dependencies(root,value).length) throw Error('角色依据已变化，请重新生成候选或复核来源')
        if (input.unresolved?.length) throw Error('请先处理待确认的状态冲突')
      }
      if (existing?.character?.status==='confirmed' && characterHash(existing.character.state)!==characterHash(value.state)) {
        const written=getFacts(root,existing.volume,store.catalogue(existing.volume).chapters.length+1).some(f=>f.volume===existing.volume)
        if (written && !['supplement','historical'].includes(input.revisionMode)) throw Error('本卷已有正文，请选择从某章生效或追溯修订')
        if (input.revisionMode==='supplement' && value.effectiveFrom.number<=existing.character.effectiveFrom.number) throw Error('增补生效章须晚于原基准')
      }
      const card=store.saveCard({...normalized,...(!input.card.id&&input.requestId?{creationRequestId:input.requestId,creationRequestHash:characterHash({volume:input.volume,character:input.card.character,characterId:input.card.characterId})}:{})})
      return {ok:true,card}
    }
    if (input.action==='character-prepare') return prepare(root,input,sessionId)
    if(input.action==='character-discard'){
      const job=state.jobs.find(job=>job.id===input.characterJobId)
      if(job?.kind!=='inherit'||job.state!=='completed'||job.adoptedId)throw Error('只能放弃尚未保存的继承候选')
      job.candidate.discarded=true;job.state='discarded';save(root,state);return {ok:true}
    }
    if (input.action==='character-apply') {
      const job=state.jobs.find(j=>j.id===input.characterJobId)
      if (job?.kind!=='inherit'||job.state!=='completed'||!job.candidate) throw Error('继承候选不存在')
      if (job.adoptedId) return {ok:true,card:store.getCard(job.adoptedId),alreadyCompleted:true}
      requireIdle(root)
      if(castFor(root,job.volume,state).excluded.includes(job.candidate.characterId))throw Error('候选人物已不在本卷登场名单，请重新选择人物后准备卷卡')
      if(typeof job.candidate.value.dependencies?.rosterPresence!=='boolean')throw Error('旧继承候选没有记录人物出入依据，请重新生成后复核')
      if (job.candidate.conflicts.length && !input.confirmUnknown) throw Error('状态中存在待确认变化，请复核后明确保留未知或原值')
      if(job.candidate.warnings?.length&&!input.confirmUnknown)throw Error('角色继承存在依据缺口，请核对候选并明确确认后再保存')
      const value=job.candidate.value
      if(dependencies(root,value).length) throw Error('候选来源已变化，请重新生成')
      const card=store.saveCard({id:job.candidate.existingCardId,type:'character',volume:job.volume,title:value.state.name,content:'',character:{...value,status:'confirmed'},characterId:value.characterId,expectedVersion:job.candidate.expectedVersion,
        preparationVolume:job.volume,preparationDependencies:input.preparationDependencies})
      job.adoptedId=card.id;save(root,state);return {ok:true,card}
    }
    if (input.action==='character-portrait-prompt') {
      requireIdle(root);store.catalogue(input.volume)
      if(!['generate','polish'].includes(input.mode??'generate'))throw Error('立绘提示词操作无效')
      const card=input.cardId?store.getCard(input.cardId):null
      if(input.cardId&&(card?.type!=='character'||card.volume!==input.volume||card.version!==input.expectedVersion))throw Error('角色版本已变化，请重新读取')
      const stateInput=characterState(card?.character?.state??input.state,'','',true)
      if(!stateInput.name.trim())throw Error('请先填写角色姓名，再生成立绘提示词')
      const effectiveFrom=validatePoint(card?.character?.effectiveFrom??input.effectiveFrom??{volume:input.volume,number:1},store.read().volumes)
      if(effectiveFrom.volume!==input.volume)throw Error('立绘提示词目标卷不一致')
      for(const [key,max] of [['positive',12000],['negative',8000],['instructions',20000]])if(input[key]!==undefined&&(typeof input[key]!=='string'||input[key].length>max))throw Error('立绘提示词或要求类型/长度无效')
      if(input.mode==='polish'&&!input.positive?.trim())throw Error('请先填写正向提示词，再润色')
      const settings=getPortraitSettings(root)??{}
      const job={id:randomUUID(),kind:'portrait-prompt',startedAt:new Date().toISOString(),volume:input.volume,cardId:input.cardId,expectedVersion:input.expectedVersion,state:'running',mode:input.mode??'generate',stateInput,baseHash:characterHash(stateInput),effectiveFrom,
        positive:input.positive??'',negative:input.negative??settings.negative??'',instructions:input.instructions??'',connectionId:input.connectionId,presetId:input.presetId,
        renderSettings:{promptStyle:settings.resolvedStyle??'tags',...(settings.workflow ? settings.workflowSize??{} : {width:settings.width??768,height:settings.height??1024}),customWorkflow:!!settings.workflow,supportsNegative:settings.supportsNegative??true},raw:''}
      state.jobs.push(job);save(root,state);void runAI(root,job,sessionId);return {ok:true,characterJob:job}
    }
    if (input.action==='character-generate') {
      requireIdle(root);store.catalogue(input.volume)
      const fields=input.fields??[]
      if(!Array.isArray(fields)||fields.some(k=>!CHARACTER_FIELDS.includes(k))||!['generate','complete','polish'].includes(input.mode??'generate'))throw Error('AI 表单操作无效')
      const stateInput=characterState(input.state,'','',true)
      const effectiveFrom=validatePoint(input.effectiveFrom??{volume:input.volume,number:1},store.read().volumes)
      if(effectiveFrom.volume!==input.volume)throw Error('表单目标卷不一致')
      const card=input.cardId?store.getCard(input.cardId):null
      if(input.cardId&&(!card||card.volume!==input.volume||card.version!==input.expectedVersion))throw Error('角色版本已变化')
      const job={id:randomUUID(),kind:'form',volume:input.volume,cardId:input.cardId,expectedVersion:input.expectedVersion,state:'running',mode:input.mode??'generate',fields,stateInput,baseHash:characterHash(stateInput),
        instructions:String(input.instructions??'').slice(0,20000),effectiveFrom,connectionId:input.connectionId,presetId:input.presetId,
        identities:identities(root).map(c=>({id:c.id,name:c.name,aliases:c.aliases})),
        dynamicPayload:{
          identities:identities(root).map(c=>({id:c.id,name:c.name,aliases:c.aliases})),
          confirmedFacts:getFacts(root,input.volume,effectiveFrom.number).filter(f=>!f.needsReview).slice(-8).map(f=>f.summary)
        },raw:''}
      state.jobs.push(job);save(root,state);void runAI(root,job,sessionId);return {ok:true,characterJob:job}
    }
    if (input.action==='character-stop') {const control=active.get(`${root}:character:${input.characterJobId}`);if(control){control.stop=true;control.token.cancel()}else{const job=state.jobs.find(job=>job.id===input.characterJobId);if(job?.state==='pending'){job.state='interrupted';save(root,state)}}return {ok:true}}
    if (input.action==='character-roster') {
      if(!identities(root).some(c=>c.id===input.characterId))throw Error('人物不存在')
      const previous=state.roster[input.characterId]
      const exitAt=input.exitAt?validatePoint(input.exitAt,store.read().volumes):null
      const source=exitAt?getFacts(root,exitAt.volume,exitAt.number+1).find(f=>f.volume===exitAt.volume&&f.number===exitAt.number&&!f.needsReview):null
      if(exitAt&&!source)throw Error('实际退场需要该章已确认正文；未来退场请保留在计划中')
      if(input.returnAt){
        const returnAt=validatePoint(input.returnAt,store.read().volumes)
        if(!previous?.exitAt||!beforePoint(previous.exitAt,returnAt))throw Error('返场须晚于实际退场点')
        if(!store.cards({type:'character',volume:returnAt.volume}).some(c=>c.characterId===input.characterId&&c.character?.effectiveFrom.number===returnAt.number))throw Error('请先创建对应生效章的返场角色卡')
        state.roster[input.characterId]={...previous,returnAt}
      } else if(exitAt) {
        const samePoint=(a,b)=>a?.volume===b.volume&&a.number===b.number
        // Retrying an exit must not clear its return or a subsequent episode.
        if([...(previous?.absences??[]),previous].some(period=>samePoint(period?.exitAt,exitAt))) {
          const refresh=period=>samePoint(period?.exitAt,exitAt)?{...period,exitSourceHash:source.sourceHash}:period
          state.roster[input.characterId]={...refresh(previous),...(previous.absences?{absences:previous.absences.map(refresh)}:{})}
          save(root,state);return {ok:true}
        }
        const absences=[...(previous?.absences??[])]
        const startsNewEpisode=previous?.returnAt&&!beforePoint(exitAt,previous.returnAt)
        if(startsNewEpisode)absences.push({exitAt:previous.exitAt,exitSourceHash:previous.exitSourceHash,returnAt:previous.returnAt})
        if(absences.length&&beforePoint(exitAt,absences.at(-1).returnAt))throw Error('退场点不能覆盖已保存的较早返场区间；请先复核人物出入记录')
        state.roster[input.characterId]={exitAt,exitSourceHash:source.sourceHash,...(absences.length?{absences}:{}),...(!startsNewEpisode&&previous?.returnAt?{returnAt:previous.returnAt}:{})}
      } else state.roster[input.characterId]={exitAt:null}
      save(root,state);return {ok:true}
    }
    if (input.action==='character-close-volume') {
      store.catalogue(input.volume)
      validatePoint({volume:input.volume,number:input.through},store.read().volumes)
      const facts=getFacts(root,input.volume,input.through+1).filter(f=>f.volume===input.volume)
      if(!facts.length||facts.at(-1).number!==input.through||facts.some(f=>f.needsReview))throw Error('结束章没有已确认正文，或前文需要复核')
      const allFacts=getFacts(root,input.volume,store.catalogue(input.volume).chapters.length+1).filter(f=>f.volume===input.volume)
      if(allFacts.some(f=>f.number>input.through))throw Error('结束点之后已有确认正文，请先处理')
      state.closures[input.volume]={through:input.through,version:closureHash(root,input.volume,input.through),at:new Date().toISOString()};save(root,state)
      return {ok:true,closure:state.closures[input.volume],states:stateAt(root,input.volume,input.through+1,facts,input.through)}
    }
    if (input.action==='character-migrate-preview') return {ok:true,preview:read(root,input).migration.map(c=>({...c,proposedCharacterId:`char-legacy-${sha256Text(c.id).slice(0,16)}`,warning:'关联卷的历史状态无法凭旧卡确定，需要作者复核'}))}
    if (input.action==='character-migrate') {
      if(!Array.isArray(input.mappings)||!input.mappings.length)throw Error('请先预览并确认迁移映射')
      const planHash=characterHash(input.mappings.map(m=>[m.cardId,m.characterId,m.volume]))
      let migration=state.migrations.find(m=>m.planHash===planHash&&m.status!=='reverted')
      if(!migration){migration={id:randomUUID(),planHash,status:'pending',at:new Date().toISOString(),cards:[],originalIds:input.mappings.map(m=>m.cardId)};state.migrations.push(migration);save(root,state)}
      const results=[]
      for(const mapping of input.mappings){
        const card=store.getCard(mapping.cardId)
        if(!card||card.type!=='character')throw Error('旧角色卡不存在')
        if(!card.character&&card.version!==mapping.expectedVersion)throw Error('迁移原件已变化，请重新预览')
        const characterId=mapping.characterId??`char-legacy-${sha256Text(card.id).slice(0,16)}`
        const backup=`.novel-workshop/characters-v3/migration-originals/${sha256Text(card.sourcePath)}.json`
        if(!existsSync(store.path(backup)))atomicWriteJson(store.path(backup,'write'),{card,raw:readFileSync(store.path(card.sourcePath),'utf8')})
        const original=JSON.parse(readFileSync(store.path(backup),'utf8')).card
        const volume=card.volume??mapping.volume??input.volume
        if(card.character&&card.characterId!==characterId)throw Error('已迁移的身份与映射不同，请重新预览')
        const migrated=card.character?card:store.saveCard({...card,volume,characterId,volumes:[volume],expectedVersion:card.version,status:'draft'})
        results.push(migrated)
        migration.cards=[...new Set([...migration.cards,migrated.id])];save(root,state)
        for(const targetVolume of original.volumes??[])if(targetVolume!==volume){
          let linked=store.cards({type:'character',volume:targetVolume}).find(c=>c.characterId===characterId)
          const created=!linked
          if(!linked)linked=store.saveCard({id:`card-migrated-${sha256Text(`${characterId}:${targetVolume}`).slice(0,20)}`,type:'character',characterId,volume:targetVolume,title:card.title,content:'',status:'draft',character:{...migrated.character,volumeCardId:undefined,volumeId:targetVolume,effectiveFrom:{volume:targetVolume,number:1},asOf:{volume:targetVolume,number:0},status:'draft',state:characterState({name:card.title}),provenance:[{kind:'migration-unknown',sourceCardId:card.id}]}})
          const recoveredCreation=linked.id===`card-migrated-${sha256Text(`${characterId}:${targetVolume}`).slice(0,20)}`&&linked.character?.provenance.some(p=>p.kind==='migration-unknown'&&p.sourceCardId===card.id)
          results.push(linked);if(created||recoveredCreation)migration.cards=[...new Set([...migration.cards,linked.id])];save(root,state)
        }
      }
      migration.status='completed';save(root,state);return {ok:true,cards:results,migrationId:migration.id}
    }
    if(input.action==='character-migration-restore-preview'||input.action==='character-migration-restore'){
      const migration=state.migrations.find(m=>m.id===input.migrationId&&m.status!=='reverted')
      if(!migration)throw Error('可恢复的迁移不存在')
      const cards=migration.cards.map(id=>store.getCard(id)).filter(Boolean)
      const version=characterHash(cards.map(c=>[c.id,c.version]))
      if(input.action.endsWith('preview'))return {ok:true,preview:{migrationId:migration.id,version,cards:cards.map(c=>({id:c.id,title:c.title,volume:c.volume}))}}
      if(input.expectedVersion!==version)throw Error('恢复预览后资料已变化，请重新预览；作者修改已保留')
      const indexPath='.novel-workshop/workflow-v2/project.json',index=JSON.parse(readFileSync(store.path(indexPath),'utf8'))
      const archivePath=`.novel-workshop/characters-v3/migration-restores/${randomUUID()}.json`
      const targets=[{path:archivePath,text:JSON.stringify({migration,cards:cards.map(c=>({card:c,raw:existsSync(store.path(c.sourcePath))?readFileSync(store.path(c.sourcePath),'utf8'):null}))},null,2)+'\n'}]
      for(const card of cards){
        if(migration.originalIds.includes(card.id)){
          const backup=JSON.parse(readFileSync(store.path(`.novel-workshop/characters-v3/migration-originals/${sha256Text(card.sourcePath)}.json`),'utf8'))
          targets.push({path:card.sourcePath,text:backup.raw});index.cards=index.cards.filter(c=>c.id!==card.id);index.cards.push(JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(backup.card).filter(([key])=>!['content','version','missing'].includes(key))))))
        }else {targets.push({path:card.sourcePath,remove:true});index.cards=index.cards.filter(c=>c.id!==card.id)}
      }
      migration.status='reverted';migration.archivePath=archivePath
      targets.push({path:indexPath,text:JSON.stringify(index,null,2)+'\n'},{path:runtimePath,text:JSON.stringify(state,null,2)+'\n'})
      characterTransactions(store.path).commit(targets)
      if(getRuntimeStorage(root)?.writeAux)save(root,state)
      return {ok:true,archivePath}
    }
    throw Error('人物操作不存在')
  }
  function dispose(){disposed=true;for(const [key,control] of active)if(key.includes(':character:')){control.stop=true;control.token.cancel()}}
  return { read, write, stateAt, resolveFacts, decorate, identities, history, castFor, workflowState, dispose }
}
