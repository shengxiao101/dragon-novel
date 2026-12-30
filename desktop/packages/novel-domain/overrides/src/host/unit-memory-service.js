import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
import {existsSync,readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {atomicWriteJson} from '../lib/fsx.js'
import {canonicalJson} from '../lib/json.js'
import {CancellationToken} from '../runtime/model-adapter.js'
import {indexUniqueChapters,validateUnitMemory,workflowError,unitMemoryLength} from './volume-workflow-state.js'
import {aggregateUsage} from './unified-context-budget.js'
import {parseStructuredModelOutput} from './structured-model-output.js'
import {taskDescriptor} from './unified-prompt-builder.js'
import {responseRefusalCode,assertNotModelRefusal} from '../runtime/model-failure.js'
import {orderedUnits} from './unified-context-sources.js'
import {memoryPrecedesTarget} from './unit-memory-scope.js'

export {UNIT_MEMORY_CONTRACT} from './task-contract-registry.js'
const numberLabel=n=>String(n).padStart(2,'0')
const jobPath='.novel-workshop/workflow-v2/unit-memory-jobs.json'

/** Unit memories are durable jobs; they never roll back adopted chapters. */
export function createUnitMemoryService({generate,getStore,getRuntime,active,acquireActivity,getRuntimeStorage=()=>null,onError=()=>{}}) {
  let disposed=false,closing=false
  const removedRoots=new Set()
  const drains=new Map()
  const load=root=>{
    const storage=getRuntimeStorage(root)
    if (storage?.readAux) return storage.readAux('unit-memory-jobs',{jobs:[]}) ?? {jobs:[]}
    return existsSync(getStore(root).path(jobPath))?JSON.parse(readFileSync(getStore(root).path(jobPath),'utf8')):{jobs:[]}
  }
  const save=(root,state)=>{
    const storage=getRuntimeStorage(root)
    if (storage?.writeAux) { storage.writeAux('unit-memory-jobs',state); return }
    atomicWriteJson(getStore(root).path(jobPath,'write'),state)
  }
  const busy=(root,ownerKey)=>[...active.keys()].some(key=>key.startsWith(`${root}:`)&&key!==ownerKey)
  function sources(root,volume,number,snapshot={}) {
    const store=getStore(root),project=snapshot.project??store.read(),config=project.volumes.find(v=>v.id===volume)
    if(!config||!Number.isInteger(number)||number<1||number*15>config.chapterCount)throw workflowError('MEMORY_SCOPE_INVALID','单元不在当前卷范围内')
    const state=snapshot.runtime??getRuntime(root),chapters=[]
    const adopted=(snapshot.adopted??indexUniqueChapters(state.prose.filter(p=>p.adopted))).get(volume)
    for(let i=0;i<15;i++) {
      const p=adopted?.get((number-1)*15+i+1)
      if(!p||p.needsReview||responseRefusalCode(p.text)||state.transactions.some(t=>t.chapterId===p.id&&t.status!=='completed'))throw workflowError('MEMORY_SOURCE_INCOMPLETE','本单元15章尚未全部正式采纳或有待复核正文')
      // The workspace projection just verified the file and its hash.
      // Standalone jobs still resolve the original immediately before use.
      if(!snapshot.runtime || p.sourceMissing!==false){
        const file=store.path(p.sourcePath)
        if(!existsSync(file))throw workflowError('MEMORY_SOURCE_MISSING','单元正文原件缺失')
      }
      // Caller's runtime projection verifies the file hash as well as its indexed version.
      if(p.sourceMissing)throw workflowError('MEMORY_SOURCE_STALE','单元正文原件已变化')
      chapters.push(p)
    }
    return chapters
  }
  function enqueue(root,{volume,number,connectionId,presetId,sessionId='',retry=false,defer=false}={}) {
    if(removedRoots.has(root))return {ok:true,deleted:true}
    if(disposed)throw Error('单元记忆服务已关闭')
    const chapters=sources(root,volume,number),store=getStore(root)
    const sourceVersions=Object.fromEntries(chapters.map(p=>[p.id,p.version])),state=load(root)
    const card=store.cards({type:'unit-memory',volume}).find(c=>c.number===number)
    if(validateUnitMemory(card??{},getRuntime(root).prose))return {ok:true,card,alreadyComplete:true}
    const existing=state.jobs.findLast(j=>j.volume===volume&&j.number===number)
    if(existing?.state==='deleted'&&!retry&&canonicalJson(existing.sourceVersions)===canonicalJson(sourceVersions))return {ok:true,deleted:true}
    if(existing&&['pending','running'].includes(existing.state)&&canonicalJson(existing.sourceVersions)===canonicalJson(sourceVersions)){if(!defer)void drain(root);return {ok:true,memoryJob:existing}}
    if(existing?.state==='failed'&&!retry&&canonicalJson(existing.sourceVersions)===canonicalJson(sourceVersions))return {ok:false,memoryJob:existing,reason:existing.reason}
    // Multiple adoptions within a batch update one unsent intent per unit.
    const pending=state.jobs.findLast(j=>j.volume===volume&&j.number===number&&j.state==='pending')
    const job={id:pending?.id??randomUUID(),volume,number,state:'pending',sourceVersions,sourceChapterIds:chapters.map(p=>p.id),
      connectionId,presetId,sessionId,startedAt:new Date().toISOString(),text:'',attempt:0,expectedMemoryVersion:card?.version??null}
    if(pending)Object.assign(pending,job);else state.jobs.push(job)
    save(root,state);if(!defer)void drain(root)
    return {ok:true,memoryJob:job}
  }
  async function run(root,job,{ownerKey,token:parentToken}={}) {
    const key=`${root}:unit-memory:${job.id}`,token=parentToken??new CancellationToken()
    active.set(key,{token,pause:false,stop:false})
    let release=()=>{}
    const checkpoint=patch=>{if(disposed)return;const latest=load(root),current=latest.jobs.find(j=>j.id===job.id);if(!current)return;Object.assign(current,patch);save(root,latest);Object.assign(job,patch)}
    try {
      // At a unit boundary the prose job keeps its lease. The memory request
      // runs serially inside that lease, never alongside another model call.
      if(!ownerKey)release=acquireActivity(root,'unit-memory',job.id)
      const chapters=sources(root,job.volume,job.number)
      if(canonicalJson(job.sourceVersions)!==canonicalJson(Object.fromEntries(chapters.map(p=>[p.id,p.version]))))throw workflowError('MEMORY_SOURCE_STALE','记忆来源已变化，请重新生成')
      checkpoint({state:'running'})
      if(!generate)throw Error('尚未接入单元记忆生成模型')
      let content
      for(let attempt=0;attempt<3;attempt++) {
        checkpoint({attempt:attempt+1,text:'',requestUsages:[...(job.requestUsages??[]),null]})
        let text='',finish='',lastSaved=0
        const instruction=''
        for await(const chunk of generate({root,auditJobId:job.id,volume:job.volume,number:job.number*15,unit:job.number,kind:'unit-memory',contextProfile:'memory',contractId:'unit-memory-v1',taskType:'setting',connectionId:job.connectionId,presetId:job.presetId,
          sessionId:job.sessionId,generationTime:job.startedAt,generationSeed:0,frozenConfig:job.configHash,contextVersion:3,memorySource:chapters,
          dynamicPayload:attempt?{retryContent:content}:undefined,
          task:taskDescriptor({kind:'unit-memory',volume:job.volume,unit:job.number,number:job.number*15,mode:'generate',instructions:instruction,targetLength:1000,contractId:'unit-memory-v1'}),
          instructions:instruction},token)) {
          if(chunk.requestReset){text='';finish='';checkpoint({text:'',finishReason:'',reconnects:chunk.reconnect?.attempt})}
          text+=chunk.text??'';finish=chunk.finish_reason??finish
          const patch={text,finishReason:finish}
          if(chunk.diagnostics){patch.diagnostics=chunk.diagnostics;patch.configHash=job.configHash??chunk.diagnostics.configHash}
          if(chunk.usage){
            const requestUsages=[...job.requestUsages];requestUsages[attempt]=mergeUsageSnapshot(requestUsages[attempt],chunk.usage)
            patch.usage=requestUsages[attempt];patch.requestUsages=requestUsages;patch.usageNormalized=aggregateUsage(requestUsages,job.diagnostics?.connectionId??null)
          }
          if(chunk.progressCheckpoint||Date.now()-lastSaved>250||chunk.diagnostics||chunk.usage||chunk.finish_reason){checkpoint(patch);lastSaved=Date.now()}
        }
        checkpoint({text,finishReason:finish})
        if(token.cancelled||finish!=='stop')throw Error('单元记忆未完整生成，片段已保留')
        const parsed=parseStructuredModelOutput(text,{label:'单元记忆',matchesResult:value=>value?.content!==undefined})
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||Object.keys(parsed).some(key=>key!=='content')||typeof parsed.content!=='string'||!parsed.content.trim())throw workflowError('MEMORY_FORMAT_INVALID','单元记忆内容为空或格式无效，原回复已保留')
        content=parsed.content.trim()
        assertNotModelRefusal(content)
        checkpoint({draftContent:content,contentLength:unitMemoryLength({...job,content})})
        if(unitMemoryLength({...job,content})<=1000)break
      }
      if(disposed||token.cancelled)throw Error('单元记忆生成已中断')
      if(unitMemoryLength({...job,content})>1000)throw workflowError('MEMORY_TOO_LONG','压缩两次后仍超过1000字，已保留草稿，请编辑或重试')
      const current=sources(root,job.volume,job.number)
      if(canonicalJson(job.sourceVersions)!==canonicalJson(Object.fromEntries(current.map(p=>[p.id,p.version]))))throw workflowError('MEMORY_SOURCE_STALE','正文在生成期间已变化，记忆草稿已保留')
      const store=getStore(root),existing=store.cards({type:'unit-memory',volume:job.volume}).find(c=>c.number===job.number)
      if((existing?.version??null)!==job.expectedMemoryVersion)throw workflowError('MEMORY_VERSION_CONFLICT','单元记忆已被修改，生成草稿已保留')
      const card=store.saveCard({...existing,id:existing?.id??`${job.volume}-unit-${numberLabel(job.number)}-memory`,type:'unit-memory',volume:job.volume,number:job.number,
        title:`第${job.number}单元记忆`,content,status:'formal',sourceChapterIds:job.sourceChapterIds,sourceVersions:job.sourceVersions,createdAt:existing?.createdAt??job.startedAt,
        updatedAt:new Date().toISOString(),expectedVersion:existing?.version})
      checkpoint({state:'completed',cardId:card.id,contentLength:unitMemoryLength(card),completedAt:new Date().toISOString(),reason:''})
    }catch(error){
      const superseded=error.code==='MEMORY_SOURCE_STALE'
      checkpoint({state:token.cancelled?'interrupted':superseded?'superseded':'failed',reason:error.message,code:error.code??'MEMORY_GENERATION_FAILED'})
      if(!token.cancelled&&!superseded)try{onError(root,error,{kind:'unit-memory',number:job.number})}catch{}
      if(superseded&&!disposed&&!token.cancelled)try{enqueue(root,{...job,retry:true,defer:true})}catch{/* Wait for valid formal sources before retrying. */}
    }
    finally{active.delete(key);release()}
  }
  function drain(root,options={}) {
    if(disposed||closing||removedRoots.has(root))return drains.get(root)??Promise.resolve()
    if(drains.has(root))return drains.get(root)
    if(busy(root,options.ownerKey))return Promise.resolve()
    if(!load(root).jobs.some(j=>j.state==='pending'&&(!options.before||memoryPrecedesTarget(j,options.before))))return Promise.resolve()
    const operation=(async()=>{
      while(!disposed&&!closing&&!removedRoots.has(root)&&!options.token?.cancelled&&!busy(root,options.ownerKey)){
        const job=load(root).jobs.find(j=>j.state==='pending'&&(!options.before||memoryPrecedesTarget(j,options.before)))
        if(!job)break
        await run(root,job,options)
      }
    })().finally(()=>drains.delete(root))
    drains.set(root,operation)
    // Background callers deliberately do not await; retain the durable intent
    // if storage fails, rather than leaking an unhandled rejection.
    operation.catch(()=>{})
    return operation
  }
  async function flushBefore(root,{volume,chapter,ownerKey,token,...configuration}) {
    const project=getStore(root).read(),units=orderedUnits(project.volumes),unit=Math.ceil(chapter/15)
    const index=units.findIndex(u=>u.volume===volume&&u.number===unit),previous=units[index-1]
    if(index<0)throw workflowError('MEMORY_SCOPE_INVALID','目标单元不存在')
    if(!previous)return
    enqueue(root,{...configuration,volume:previous.volume,number:previous.number,retry:true,defer:true})
    await drain(root,{ownerKey,token,before:{volume,unit}})
    if(disposed||token?.cancelled)throw workflowError('CANCELLED','跨单元记忆更新已中断')
    const card=getStore(root).cards({type:'unit-memory',volume:previous.volume}).find(c=>c.number===previous.number)
    if(!validateUnitMemory(card??{},getRuntime(root).prose)){
      const latest=load(root).jobs.findLast(j=>j.volume===previous.volume&&j.number===previous.number)
      throw workflowError('MEMORY_UPDATE_REQUIRED',`进入下一单元前须完成第${previous.number}单元记忆更新：${latest?.reason||'记忆尚未更新，请从中断处重试'}`)
    }
  }
  function read(root,snapshot={}) {
    const state=load(root)
    let recovered=false
    for(const job of state.jobs)if(job.state==='running'&&!active.has(`${root}:unit-memory:${job.id}`)){job.state='interrupted';job.reason='宿主重新启动，将按最新正式正文重建记忆';recovered=true}
    if(recovered)save(root,state)
    const runtime=snapshot.runtime??getRuntime(root),project=snapshot.project??getStore(root).read(),completeUnits=[]
    const chapterIndex=indexUniqueChapters(runtime.prose)
    const adopted=indexUniqueChapters(runtime.prose.filter(p=>p.adopted))
    for(const volume of project.volumes)for(let number=1;number*15<=volume.chapterCount;number++) {
      if(!adopted.get(volume.id)?.get(number*15))continue
      try {
        const chapters=sources(root,volume.id,number,{project,runtime,adopted})
        const sourceVersions=Object.fromEntries(chapters.map(p=>[p.id,p.version]))
        completeUnits.push({volume:volume.id,number,sourceVersions})
        const latest=state.jobs.findLast(j=>j.volume===volume.id&&j.number===number)
        if(latest?.state==='deleted'&&canonicalJson(latest.sourceVersions)===canonicalJson(sourceVersions))continue
        const card=project.cards.find(c=>c.type==='unit-memory'&&c.volume===volume.id&&c.number===number)
        if(!validateUnitMemory(card??{},runtime.prose,chapterIndex)&&(!latest||latest.state==='interrupted'||canonicalJson(latest.sourceVersions)!==canonicalJson(sourceVersions)||!['pending','running','failed'].includes(latest.state)))enqueue(root,{volume:volume.id,number,connectionId:latest?.connectionId,presetId:latest?.presetId,sessionId:latest?.sessionId,retry:latest?.state==='interrupted',defer:true})
      } catch(error) {if(!error.code?.startsWith('MEMORY_'))throw error}
    }
    const latest=load(root)
    if(latest.jobs.some(j=>j.state==='pending'))void drain(root)
    return {jobs:latest.jobs,completeUnits,cards:project.cards.filter(c=>c.type==='unit-memory').map(c=>{const valid=validateUnitMemory(c,runtime.prose,chapterIndex);return {...c,valid,status:valid?'formal':'needs-review'}})}
  }
  function dispose(){disposed=true;for(const [key,control] of active)if(key.includes(':unit-memory:'))control.token.cancel()}
  function forget(root,card){
    const state=load(root)
    for(const job of state.jobs)if(job.volume===card.volume&&job.number===card.number&&['pending','running'].includes(job.state))job.state='deleted'
    let sourceVersions=card.sourceVersions??{}
    try{sourceVersions=Object.fromEntries(sources(root,card.volume,card.number).map(p=>[p.id,p.version]))}catch(error){if(!error.code?.startsWith('MEMORY_'))throw error}
    state.jobs.push({id:randomUUID(),volume:card.volume,number:card.number,state:'deleted',sourceVersions,text:'',attempt:0})
    save(root,state)
  }
  return {read,enqueue,drain,flushBefore,sources,dispose,forget,forgetRoot(root){removedRoots.add(root)},restoreRoot(root){removedRoots.delete(root)},beginClose(){closing=true},snapshot:load,replace:save}
}
