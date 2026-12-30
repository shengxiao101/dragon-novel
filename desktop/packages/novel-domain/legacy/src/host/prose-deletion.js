import {existsSync,readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {atomicWriteJson} from '../lib/fsx.js'
import {canonicalJson} from '../lib/json.js'
import {sha256Text} from '../lib/hashing.js'
import {chapterIdentity} from './workflow-v2-store.js'
import {characterTransactions} from './character-transactions.js'
import {WORLDBOOK_STATE_RELATIVE} from './worldbook-state.js'

const journalPath='.novel-workshop/workflow-v2/prose-deletion.json'
const projectPath='.novel-workshop/workflow-v2/project.json'
const fail=(code,message)=>Object.assign(Error(message),{code})
const compare=(a,b)=>Number(a.volume.split('-')[1])-Number(b.volume.split('-')[1])||a.number-b.number
const key=p=>chapterIdentity(p.volume,p.number)
const sourceIds=item=>[...(item.sourceChapterIds??[]),...Object.keys(item.sourceVersions??{})]
const textPresent=c=>[c.text,c.selectedVersion?.text,c.generation?.text,c.generation?.raw,...(c.history??[]).map(v=>v.text),...(c.previousAttempts??[]).map(v=>v.generation?.raw)].some(s=>typeof s==='string'&&s.trim())
const unitKey=p=>`${p.volume}:${Math.ceil(p.number/15)}`
function deletionWorld(world,state,ids,mode) {
  if(world?.unit!=='adopted_chapter_step')return null
  const next=structuredClone(world),records=world.adoptedRecords??[],removed=records.filter(c=>ids.has(c))
  if(!removed.length&&mode!=='all')return null
  const first=records.findIndex(c=>ids.has(c)),tail=records.slice(first)
  const base=state.transactions.find(t=>t.chapterId===records[first]&&!t.isRevision&&t.worldbookBase)?.worldbookBase
  if(mode==='all')Object.assign(next,{position:0,sticky:{},cooldown:{}})
  else if(base&&tail.every(c=>ids.has(c)))Object.assign(next,{position:base.position,sticky:base.sticky??{},cooldown:base.cooldown??{}})
  else {
    const deletedSteps=new Set(records.flatMap((c,i)=>ids.has(c)?[world.position-records.length+i]:[]))
    const shift=value=>value-[...deletedSteps].filter(p=>p<value).length
    for(const type of ['sticky','cooldown'])next[type]=Object.fromEntries(Object.entries(world[type]??{}).filter(([,v])=>!deletedSteps.has(v.start)).map(([k,v])=>[k,{...v,start:shift(v.start),end:shift(v.end)}]))
    next.position=Math.max(0,world.position-removed.length)
  }
  next.adoptedRecords=mode==='all'?[]:records.filter(c=>!ids.has(c))
  return next
}

/** One durable deletion intent bridges Markdown, the runtime repository and
 * auxiliary memory jobs. Readers finish an interrupted intent before discovery
 * can import a removed chapter again. The intent contains only identities,
 * hashes and the next worldbook clock, never a recovery copy of deleted prose.
 */
export function createProseDeletion({getStore,readRuntime,saveRuntime,readMemoryJobs,saveMemoryJobs,requireIdle}) {
  function file(root,path) {
    const absolute=getStore(root).path(path,'write')
    return existsSync(absolute)?readFileSync(absolute,'utf8'):null
  }
  const hash=raw=>raw===null?null:sha256Text(raw)
  function build(root,input,state) {
    if(!['all','latest'].includes(input.mode)||input.mode==='latest'&&(!Number.isSafeInteger(input.count)||input.count<1))throw fail('PROSE_DELETE_SCOPE_INVALID','请选择删除全部正文，或输入大于零的整数章数')
    const store=getStore(root),project=store.read(),memoryJobs=readMemoryJobs(root)
    if(state.jobs.some(j=>j.state==='running')||memoryJobs.jobs.some(j=>j.state==='running'))throw fail('PROSE_DELETE_RUNNING','作品有任务正在运行，请先等待完成或停止任务')
    if([...(state.transactions??[]),...(state.externalSubmissions??[])].some(t=>!['completed','aborted','rolled-back'].includes(t.status)))throw fail('PROSE_DELETE_PENDING_TRANSACTION','作品有未完成的正文采纳事务，请先恢复或撤回事务')
    const worldRaw=file(root,WORLDBOOK_STATE_RELATIVE),world=worldRaw===null?null:JSON.parse(worldRaw)
    if(world?.pending)throw fail('PROSE_DELETE_PENDING_TRANSACTION','世界书有未结算的正文效果，请先完成或撤回提交')
    const positions=new Map()
    const add=p=>{if(p&&/^volume-\d{2,3}$/.test(p.volume)&&Number.isSafeInteger(p.number)&&p.number>0)positions.set(key(p),{id:key(p),volume:p.volume,number:p.number})}
    if(input.bufferChapters!==undefined&&(!Array.isArray(input.bufferChapters)||input.bufferChapters.length>200000))throw fail('PROSE_DELETE_SCOPE_INVALID','本地草稿章节范围无效')
    for(const p of input.bufferChapters??[]){
      const volume=project.volumes.find(v=>v.id===p?.volume)
      if(!volume||!Number.isSafeInteger(p.number)||p.number<1||p.number>volume.chapterCount)throw fail('PROSE_DELETE_SCOPE_INVALID','本地草稿不在作品章节范围内')
      add(p)
    }
    for(const p of [...state.prose,...(state.drafts??[])])add(p)
    for(const j of state.jobs.filter(j=>j.kind==='prose'))for(const c of j.chapters??[])if(textPresent(c))add({...c,volume:j.volume})
    for(const c of state.bufferHistory??[])if(textPresent(c))add(c)
    const ordered=[...positions.values()].sort(compare),chapters=input.mode==='all'?ordered:ordered.slice(-input.count)
    const ids=new Set(chapters.map(c=>c.id)),units=new Set(chapters.map(unitKey))
    const affected=item=>sourceIds(item).some(id=>ids.has(id))||units.has(`${item.volume}:${item.number}`)
    const memoryLibrary=new Map()
    for(const card of [...project.cards,...(project.memories??[]),...(state.memories??[])])if(card.type==='unit-memory'&&!memoryLibrary.has(card.id))memoryLibrary.set(card.id,card)
    const memories=[...memoryLibrary.values()].filter(c=>input.mode==='all'||affected(c))
    const memoryIds=new Set(memories.map(c=>c.id))
    const memoryJobIds=memoryJobs.jobs.filter(j=>input.mode==='all'||affected(j)||memoryIds.has(j.cardId)).map(j=>j.id)
    const targets=new Map()
    const addFile=(path,category)=>{
      if(!path)return
      const safe=path.replaceAll('\\','/'),lower=safe.toLowerCase()
      const prefix=category==='prose'?'main/':category==='unit-memory'?'memory/unit-cards/':category==='memory-history'?'.novel-workshop/workflow-v2/unit-memory-history/':'memory/chapter-facts/'
      if(!lower.startsWith(prefix)||safe.split('/').some(part=>!part||part==='.'||part==='..'))throw fail('PROSE_DELETE_PATH_INVALID','正文或记忆原件不在允许的目录内，请先复核索引')
      const raw=file(root,safe),absolute=store.path(safe,'write'),identity=process.platform==='win32'?absolute.toLowerCase():absolute
      if(raw!==null)targets.set(identity,{path:safe,expectedHash:hash(raw),remove:true})
    }
    for(const p of state.prose.filter(p=>ids.has(key(p))))addFile(p.sourcePath,'prose')
    for(const f of state.facts.filter(f=>input.mode==='all'||ids.has(f.chapterId)))addFile(f.memoryPath,'memory')
    for(const c of chapters)addFile(`memory/chapter-facts/${c.id}.md`,'memory')
    for(const c of memories){addFile(c.sourcePath,'unit-memory');for(const version of c.previousMemoryVersions??[])addFile(version.sourcePath,'memory-history')}
    // A shared source is ambiguous. Never remove the file of an unrelated row.
    for(const p of [...state.prose,...(state.drafts??[])].filter(p=>!ids.has(key(p))))if(p.sourcePath){const a=store.path(p.sourcePath);if(targets.has(process.platform==='win32'?a.toLowerCase():a))throw fail('PROSE_DELETE_SHARED_SOURCE','待删除正文与其他章节共用原件，请先修复索引')}
    for(const c of [...project.cards,...memoryLibrary.values()].filter(c=>!memoryIds.has(c.id)))for(const source of [c.sourcePath,...(c.previousMemoryVersions??[]).map(v=>v.sourcePath)].filter(Boolean)){const a=store.path(source);if(targets.has(process.platform==='win32'?a.toLowerCase():a))throw fail('PROSE_DELETE_SHARED_SOURCE','待删除记忆与其他卡片共用原件，请先修复索引')}
    const plan={mode:input.mode,count:input.mode==='latest'?input.count:null,chapters,memoryCardIds:[...memoryIds],memoryJobIds,targets:[...targets.values()],revision:state.revision,
      projectHash:hash(file(root,projectPath)),memoryJobsHash:sha256Text(canonicalJson(memoryJobs)),worldHash:hash(worldRaw),worldNext:deletionWorld(world,state,ids,input.mode)}
    const token=sha256Text(canonicalJson(plan))
    const ranges=[]
    for(const c of chapters){const last=ranges.at(-1);if(last?.volume===c.volume&&last.to+1===c.number)last.to=c.number;else ranges.push({volume:c.volume,title:project.volumes.find(v=>v.id===c.volume)?.title??c.volume,from:c.number,to:c.number})}
    return {plan,preview:{token,chapters:chapters.length,memoryCards:memories.length,memoryJobs:memoryJobIds.length,chapterFacts:state.facts.filter(f=>input.mode==='all'||ids.has(f.chapterId)).length,ranges}}
  }
  function preview(root,input,state) {requireIdle(root);return {ok:true,preview:build(root,input,state).preview}}
  function prune(state,plan,id) {
    const ids=new Set(plan.chapters.map(c=>c.id)),units=new Set(plan.chapters.map(unitKey))
    const selected=p=>plan.mode==='all'||ids.has(key(p))
    state.prose=state.prose.filter(p=>!selected(p));state.drafts=(state.drafts??[]).filter(p=>!selected(p))
    state.facts=state.facts.filter(f=>plan.mode!=='all'&&!ids.has(f.chapterId))
    state.transactions=state.transactions.filter(t=>plan.mode!=='all'&&!ids.has(t.chapterId))
    state.externalSubmissions=(state.externalSubmissions??[]).filter(t=>plan.mode!=='all'&&!ids.has(t.chapterId))
    state.externalAdoptions=Object.fromEntries(Object.entries(state.externalAdoptions??{}).filter(([,v])=>plan.mode!=='all'&&!ids.has(v.chapterId)))
    state.bufferHistory=(state.bufferHistory??[]).filter(h=>!selected(h))
    state.memories=(state.memories??[]).filter(c=>plan.mode!=='all'&&!plan.memoryCardIds.includes(c.id)&&!sourceIds(c).some(id=>ids.has(id))&&!units.has(`${c.volume}:${c.number}`))
    state.memoryWarnings=Object.fromEntries(Object.entries(state.memoryWarnings??{}).filter(([k])=>plan.mode!=='all'&&!units.has(k)))
    // Frozen jobs contain complete history snapshots. Retain other chapters for
    // reading, but require a fresh task for further model work or adoption.
    state.jobs=state.jobs.flatMap(job=>{
      if(job.kind!=='prose')return [job]
      if(plan.mode==='all')return []
      const chapters=(job.chapters??[]).filter(c=>!selected({...c,volume:job.volume}))
      if(!chapters.length)return []
      const {sourceSnapshot,actualSnapshots,frozenEnvironments,previewCompilations,sourceSnapshotHash,...receipt}=job
      void sourceSnapshot;void actualSnapshots;void frozenEnvironments;void previewCompilations;void sourceSnapshotHash
      return [{...receipt,chapters,proseDeleted:true,state:job.state==='completed'?'completed':'interrupted',reason:'正文历史已删除；保留章节仅供查看，请新建创作任务继续'}]
    })
    // Older previews have no kind marker. Their frozen runtime can also contain
    // deleted prose, so invalidate all request previews after this operation.
    state.previews=[]
    state.lastProseDeletionId=id
  }
  function recover(root) {
    const raw=file(root,journalPath)
    if(raw===null)return
    const record=JSON.parse(raw)
    if(record.status==='completed')return
    requireIdle(root)
    const store=getStore(root),{plan,id}=record
    // Validate all originals before changing either repository. Recovery accepts
    // a missing target only after the file-removal journal has been created.
    for(const target of plan.targets)if(hash(file(root,target.path))!==target.expectedHash)throw fail('PROSE_DELETE_FILE_CHANGED',`删除恢复遇到原件变化：${target.path}；已停止清理，请复核变更`)
    if(hash(file(root,projectPath))!==plan.projectHash||hash(file(root,WORLDBOOK_STATE_RELATIVE))!==plan.worldHash)throw fail('PROSE_DELETE_FILE_CHANGED','删除恢复遇到作品索引或世界书变化，已停止清理，请复核变更')
    const state=readRuntime(root)
    if(state.lastProseDeletionId!==id&&state.revision!==plan.revision)throw fail('PROSE_DELETE_STALE','删除恢复期间运行状态已变化，请复核后继续清理')
    if(state.lastProseDeletionId!==id){prune(state,plan,id);saveRuntime(root,state)}
    const memoryJobs=readMemoryJobs(root)
    if(memoryJobs.lastProseDeletionId!==id&&sha256Text(canonicalJson(memoryJobs))!==plan.memoryJobsHash)throw fail('PROSE_DELETE_STALE','删除恢复期间记忆任务已变化，请复核后继续清理')
    if(memoryJobs.lastProseDeletionId!==id){memoryJobs.jobs=memoryJobs.jobs.filter(j=>!plan.memoryJobIds.includes(j.id));memoryJobs.lastProseDeletionId=id;saveMemoryJobs(root,memoryJobs)}
    const index=JSON.parse(file(root,projectPath));index.cards=index.cards.filter(c=>!plan.memoryCardIds.includes(c.id))
    if(index.memories)index.memories=index.memories.filter(c=>!plan.memoryCardIds.includes(c.id))
    const targets=[...plan.targets,{path:projectPath,text:JSON.stringify(index,null,2)+'\n',expectedHash:plan.projectHash}]
    if(plan.worldNext)targets.push({path:WORLDBOOK_STATE_RELATIVE,text:JSON.stringify(plan.worldNext,null,2)+'\n',expectedHash:plan.worldHash})
    targets.push({path:journalPath,remove:true,expectedHash:hash(raw)})
    characterTransactions(store.path).commit(targets)
  }
  function remove(root,input,state) {
    requireIdle(root)
    const built=build(root,input,state),{plan,preview}=built
    if(typeof input.token!=='string'||input.token!==preview.token)throw fail('PROSE_DELETE_STALE','正文、记忆或任务已变化，请重新预览删除范围')
    if(!preview.chapters&&!preview.memoryCards&&!preview.memoryJobs&&!preview.chapterFacts)throw fail('PROSE_DELETE_EMPTY','没有可删除的正文或相关记忆')
    const id=randomUUID()
    atomicWriteJson(getStore(root).path(journalPath,'write'),{id,plan,status:'pending'})
    recover(root)
    const result=readRuntime(root)
    return {ok:true,...preview,deletedChapters:plan.chapters,
      jobChapters:result.jobs.filter(j=>j.kind==='prose').flatMap(j=>j.chapters.map(c=>({volume:j.volume,number:c.number,version:(result.drafts??[]).find(p=>p.volume===j.volume&&p.number===c.number)?.version??result.prose.find(p=>p.volume===j.volume&&p.number===c.number)?.version,jobId:j.id})))}
  }
  return {preview,remove,recover}
}
