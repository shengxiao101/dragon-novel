import {mergeUsageSnapshot} from '../novel-contracts/usage-snapshot.mjs'
import {BoundedCache} from '../app-utils/bounded-cache.mjs'
import {DatabaseSync} from 'node:sqlite'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {isNormalOutcome} from '../app-errors/index.mjs'
import {createWorkflowStore} from '../project-store/index.mjs'
import {loadCompiledRequest,loadCompiledBlock,loadCompiledContextBlock,compiledDiagnostics,compiledWire} from '../novel-domain/legacy/src/host/compiled-workflow-request.js'
import {comparePromptLayouts,cacheUsageGroups,commonPrefixCharacters as prefixCharacters} from './cache-diagnostics.mjs'
import {readGenerationRecord,inspectGenerationPrompt} from '../novel-domain/legacy/src/host/candidate-service.js'
import {CompilationArtifactStore} from '../novel-domain/legacy/src/host/compilation-artifact.js'
import {restoreJsonTexts} from '../novel-domain/legacy/src/lib/content-addressed-json.js'
import {normalizeUsage} from '../novel-domain/legacy/src/host/unified-context-budget.js'

const fail=(code,message)=>Object.assign(Error(message),{code})
const bounded=(n,fallback,max)=>Number.isInteger(n)&&n>=0?Math.min(n,max):fallback
const text=v=>typeof v==='string'?v:JSON.stringify(v??'',null,2)
const blockSummary=b=>Object.fromEntries(['id','label','role','applicable','stable','characterCount','estimatedTokens','sourceIds','sourceVersions','exclusionReasons','contentHash','hasContent','fragments'].filter(k=>b[k]!==undefined).map(k=>[k,b[k]]))
// Parameters are an explicit allowlist. Credential-like arbitrary provider fields
// cannot leak through this read API; prompt text is intentionally left exact.
const parameterKeys=['model','temperature','top_p','top_k','max_tokens','max_completion_tokens','max_output_tokens','frequency_penalty','presence_penalty','repetition_penalty','seed','stop','stream','stream_options','reasoning_effort','thinking','response_format','system','messages','prompt','tools','tool_choice','metadata']
const safeParameter=value=>Array.isArray(value)?value.map(safeParameter):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).filter(([key])=>!/^(?:api_?key|authorization|headers|credential|password|secret|base_?url|endpoint)$/i.test(key)).map(([key,v])=>[key,safeParameter(v)])):value
const parameterView=wire=>Object.fromEntries(parameterKeys.filter(k=>wire[k]!==undefined&&!['system','messages','prompt','metadata'].includes(k)).map(k=>[k,safeParameter(wire[k])]))
const usageSummary=raw=>{if(!raw)return null;const {rawUsage,...usage}=normalizeUsage(raw);return usage}
export function createPromptAudit({journal,rootOf}){
 journal.exec('CREATE TABLE IF NOT EXISTS prompt_audit (id TEXT PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT,started_at TEXT NOT NULL,payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS prompt_audit_job ON prompt_audit(project_id,job_id,started_at);')
 // A process restart cannot establish how a request ended.
 for(const row of journal.prepare("SELECT id,payload FROM prompt_audit WHERE json_extract(payload,'$.status') IN ('running','compiled','started')").all()){const value=JSON.parse(row.payload);if(['running','compiled','started'].includes(value.status)){value.status='unknown';journal.prepare('UPDATE prompt_audit SET payload=? WHERE id=?').run(JSON.stringify(value),row.id)}}
 const caches=new BoundedCache({maxEntries:16,maxBytes:16*1024*1024,maxItemBytes:8*1024*1024,sizeOf:value=>(value.messages??[]).reduce((n,m)=>n+text(m.content).length*2,0)})
 const cache=(key,read)=>{if(caches.has(key))return caches.get(key);const value=read();caches.set(key,value);return value}


 function artifact(projectId,id){
  const root=rootOf(projectId)
  if(typeof id!=='string')throw fail('PROMPT_AUDIT_UNAVAILABLE','这次调用未保留提示词原文')
  if(id.startsWith('runtime-preview:')){
   const store=new CompilationArtifactStore(root),raw=JSON.parse(readFileSync(store.pathOf(id.slice(16)),'utf8')),value=restoreJsonTexts(root,raw,{includeText:()=>false})
   return {root,legacy:true,diagnostics:value.compiled?.finalPromptDiagnostics??{},blocks:value.compiled?.finalPromptDiagnostics?.compiledContext?.blocks??value.compiled?.finalPromptDiagnostics?.compiledContext??[],readBlock:blockId=>{const result=store.inspect(id.slice(16),blockId);if(!result.ok)throw fail(result.code,result.reason);return result.compiledContext.blocks[0]?.messages??[{role:result.compiledContext.blocks[0]?.role??'system',content:result.compiledContext.blocks[0]?.content??''}]}}
  }
  if(id.startsWith('runtime:')){
   const value=readGenerationRecord(root,id.slice(8),{includeText:()=>false});if(!value)throw fail('PROMPT_AUDIT_UNAVAILABLE','历史编译产物不存在或不可读取')
   return {root,legacy:true,diagnostics:value.prompt_diagnostics??{},blocks:value.prompt_diagnostics?.compiledContext?.blocks??value.prompt_diagnostics?.compiledContext??[],readBlock:blockId=>{const result=inspectGenerationPrompt(root,id.slice(8),blockId);if(!result.ok)throw fail(result.code,result.reason);const b=result.compiledContext.blocks[0];return b.messages??[{role:b.role??'system',content:b.content??''}]}}
  }
  const store=createWorkflowStore(root),record=loadCompiledRequest(store,id)
  return {root,store,record,diagnostics:compiledDiagnostics(record,id),blocks:record.diagnostics?.compiledContext?.blocks??[],readBlock:blockId=>{const b=record.diagnostics.compiledContext.blocks.find(b=>b.id===blockId);if(!b)throw fail('PROMPT_AUDIT_BLOCK_MISSING','这份产物未记录该区块');return loadCompiledContextBlock(store,b)}}
 }
 function summary(input){
  const a=artifact(input.projectId,input.compilationId),d=a.diagnostics
  return {compilationId:input.compilationId,legacy:!!a.legacy,wireAvailable:!a.legacy,blocks:a.blocks.map(blockSummary),model:d.model??null,layout:d.worldbookTrace?.layoutReport,protocol:d.protocol,routeKey:d.routeKey,preset:d.preset?{id:d.preset.presetId??d.preset.id??d.presetBinding?.presetId??d.preset.revisionId,revision:d.preset.revisionNumber??d.preset.revision,sourceName:d.preset.sourceName}:null,presetBinding:d.presetBinding??null,parameters:parameterView(d.parameters??{}),taskContract:d.taskContract,snapshotHash:d.snapshotHash,configHash:d.configHash,blocked:!!d.blocked,budget:d.budget,promptAudit:d.promptAudit,worldbookBindings:d.worldbookBindings?.map(b=>({id:b.id,name:b.name,revision:b.revision,scopes:b.scopes})),worldbook:{activated:d.worldbookTrace?.activated,excluded:d.worldbookTrace?.excluded,placementStrategy:d.worldbookTrace?.placementStrategy}}
 }
 function compare(input){
  const current=artifact(input.projectId,input.compilationId),previous=artifact(input.projectId,input.previousCompilationId)
  const result=comparePromptLayouts(current.diagnostics,previous.diagnostics)
  if(!result.available)return result
  const i=result.firstChangedIndex
  // Read only the first differing wire message; earlier messages use immutable
  // hashes. Text is used locally for an explicitly labelled character count.
  let commonPrefixCharacters=0
  if(i!==null&&current.record?.schemaVersion===3&&previous.record?.schemaVersion===3){
    const a=current.record.wireMessageIds[i],b=previous.record.wireMessageIds[i]
    if(a&&b)commonPrefixCharacters=prefixCharacters(loadCompiledBlock(current.store,a)[0]?.content??'',loadCompiledBlock(previous.store,b)[0]?.content??'')
  }
  return {...result,commonPrefixCharacters,parametersChanged:JSON.stringify(parameterView(current.record?.wire??{}))!==JSON.stringify(parameterView(previous.record?.wire??{}))}
 }
 function page(input){
  const a=artifact(input.projectId,input.compilationId),view=input.view??'block',offset=bounded(input.offset,0,100000000),limit=bounded(input.limit,24000,64000)
  if(!limit)throw fail('PROMPT_AUDIT_RANGE','读取长度必须大于零')
  let value,parameters
  if(view==='block'){
   if(!a.blocks.some(b=>b.id===input.blockId))throw fail('PROMPT_AUDIT_BLOCK_MISSING','这份产物未记录该区块')
   value=cache(JSON.stringify([a.root,input.compilationId,input.blockId]),()=>({messages:a.readBlock(input.blockId)}))
  }else if(view==='wire'){
   if(a.legacy)throw fail('PROMPT_AUDIT_UNAVAILABLE','这份历史记录未保留可重建的最终请求')
   value=cache(JSON.stringify([a.root,input.compilationId,'wire']),()=>{const w=compiledWire(a.store,a.record);return {messages:w.prompt!==undefined?[{role:'prompt',content:w.prompt}]:[...(w.system!==undefined?[{role:'system',content:w.system}]:[]),...(w.messages??[])],parameters:parameterView(w)}});parameters=value.parameters
  }else if(view==='diagnostics'){
   const raw=JSON.stringify(summary(input),null,2);return {text:raw.slice(offset,offset+limit),offset,nextOffset:offset+limit<raw.length?offset+limit:null,total:raw.length}
  }else throw fail('PROMPT_AUDIT_VIEW','不支持的审计视图')
  const index=bounded(input.message,0,1000000),message=value.messages[index];if(!message&&value.messages.length)throw fail('PROMPT_AUDIT_RANGE','消息序号超出范围')
  const body=message?text(message.content):''
  return {message:index,messages:value.messages.map((m,i)=>({index:i,role:m.role??'unknown',name:m.name,characters:text(m.content).length})),role:message?.role??'system',text:body.slice(offset,offset+limit),offset,nextOffset:offset+limit<body.length?offset+limit:null,total:body.length,...(parameters?{parameters}:{})}
 }
 function result(input){
  const audit=journal.prepare('SELECT payload FROM prompt_audit WHERE id=? AND project_id=?').get(input.auditId,input.projectId)
  if(!audit)throw fail('PROMPT_AUDIT_RESULT_UNAVAILABLE','找不到这条请求记录')
  const row=JSON.parse(audit.payload)
  if(row.preview||row.dispatched===false||!['prose','prose-validation'].includes(row.stage)||!row.jobId||!Number.isInteger(row.number))throw fail('PROMPT_AUDIT_RESULT_UNAVAILABLE','这条记录没有关联到可读取的任务结果')
  const file=join(rootOf(input.projectId),'.novel-workshop/workflow-v2/state.sqlite')
  if(!existsSync(file))throw fail('PROMPT_AUDIT_RESULT_UNAVAILABLE','任务结果文件不存在')
  const db=new DatabaseSync(file,{readOnly:true});let chapter
  try{const value=db.prepare('SELECT payload FROM job_chapters WHERE job_id=? AND chapter_number=?').get(row.jobId,row.number);chapter=value?JSON.parse(value.payload):null}
  finally{db.close()}
  if(!chapter)throw fail('PROMPT_AUDIT_RESULT_UNAVAILABLE','任务中已没有对应章节记录')
  const steps=[]
  const collect=(source,attempt)=>{
   if(!source)return
   if(source.generation)steps.push({step:source.generation,stage:'prose',attempt})
   for(const item of source.validationRounds??[])steps.push({step:item,stage:'prose-validation',attempt})
  }
  collect(chapter,0);(chapter.previousAttempts??[]).forEach((attempt,index)=>collect(attempt,index+1))
  const candidates=steps.filter(({step,stage})=>stage===row.stage&&(stage!=='prose-validation'||step.round===row.round)&&
   (row.auditResultId?step.auditResultId===row.auditResultId:row.compilationId&&(step.diagnostics?.compilationId??step.compilationId)===row.compilationId))
  if(candidates.length!==1)throw fail('PROMPT_AUDIT_RESULT_UNAVAILABLE',candidates.length?'历史记录无法区分多次请求的返回':'该请求没有保留模型返回内容')
  const [selected]=candidates
  const step=selected.step,body=typeof step.raw==='string'&&step.raw?step.raw:typeof step.text==='string'?step.text:''
  const offset=bounded(input.offset,0,100000000),limit=bounded(input.limit,24000,64000)
  if(!limit)throw fail('PROMPT_AUDIT_RANGE','读取长度必须大于零')
  return {text:body.slice(offset,offset+limit),offset,nextOffset:offset+limit<body.length?offset+limit:null,total:body.length,
   status:step.status??'unknown',reason:step.reason??null,code:step.code??null,finish:step.finish??null,attempt:selected.attempt}
 }
 function list(input,importRoot){
  const root=importRoot??rootOf(input.projectId),limit=bounded(input.limit,40,100)
  if(!limit)throw fail('PROMPT_AUDIT_RANGE','请求页大小必须大于零')
  let cursor={at:'9999',id:'~'};if(input.before){try{cursor=JSON.parse(input.before);if(!cursor||typeof cursor.at!=='string'||typeof cursor.id!=='string')throw Error()}catch{throw fail('PROMPT_AUDIT_RANGE','请求分页标识无效')}}
  const rows=journal.prepare('SELECT payload FROM prompt_audit WHERE project_id=? AND (? IS NULL OR job_id=?) AND (started_at<? OR (started_at=? AND id<?)) ORDER BY started_at DESC,id DESC LIMIT ?').all(input.projectId,input.jobId??null,input.jobId??null,cursor.at,cursor.at,cursor.id,limit+1),items=rows.slice(0,limit).map(r=>JSON.parse(r.payload))

  // Legacy records are projected only from the selected job. Never hydrate the
  // complete runtime, its snapshots, or immutable prompt bodies for a directory.
  const file=join(root,'.novel-workshop/workflow-v2/state.sqlite')
  if(input.jobId&&existsSync(file)){const db=new DatabaseSync(file,{readOnly:true});try{
   const job=db.prepare("SELECT json_object('id',id,'kind',json_extract(payload,'$.kind'),'phase',json_extract(payload,'$.phase'),'volume',json_extract(payload,'$.volume'),'state',json_extract(payload,'$.state'),'startedAt',json_extract(payload,'$.startedAt'),'auditTrackingVersion',json_extract(payload,'$.auditTrackingVersion')) AS payload FROM jobs WHERE id=?").get(input.jobId),j=job?JSON.parse(job.payload):null
   const indexed=journal.prepare('SELECT 1 FROM prompt_audit WHERE project_id=? AND job_id=? LIMIT 1').get(input.projectId,input.jobId)
   if(j&&(j.auditTrackingVersion!==1||!indexed)){
    // SQLite projects only references and counters: chapter prose, reasoning,
    // frozen snapshots and previous-attempt bodies never cross this boundary.
    const requests=db.prepare(`WITH c AS (SELECT payload FROM job_chapters WHERE job_id=?), requests AS (
     SELECT json_extract(payload,'$.number') AS number,'main' AS tag,'preparation' AS stage,NULL AS unit,NULL AS round,payload AS value FROM c WHERE ?='preparation' AND json_extract(payload,'$.unitDiagnostics') IS NULL
     UNION ALL SELECT json_extract(c.payload,'$.number'),'unit:'||u.key,'preparation',u.key,NULL,json_object('diagnostics',json(u.value)) FROM c,json_each(c.payload,'$.unitDiagnostics') u WHERE ?='preparation'
     UNION ALL SELECT json_extract(payload,'$.number'),'generation','prose',NULL,NULL,json_extract(payload,'$.generation') FROM c WHERE ?!='preparation'
     UNION ALL SELECT json_extract(c.payload,'$.number'),'validation:'||v.key,'prose-validation',NULL,json_extract(v.value,'$.round'),v.value FROM c,json_each(c.payload,'$.validationRounds') v
     UNION ALL SELECT json_extract(c.payload,'$.number'),'outline:'||v.key,'prose-outline',NULL,NULL,v.value FROM c,json_each(c.payload,'$.outlineRequests') v
     UNION ALL SELECT json_extract(c.payload,'$.number'),'attempt:'||a.key||':generation','prose',NULL,NULL,json_extract(a.value,'$.generation') FROM c,json_each(c.payload,'$.previousAttempts') a
     UNION ALL SELECT json_extract(c.payload,'$.number'),'attempt:'||a.key||':validation:'||v.key,'prose-validation',NULL,json_extract(v.value,'$.round'),v.value FROM c,json_each(c.payload,'$.previousAttempts') a,json_each(a.value,'$.validationRounds') v
    ) SELECT number,tag,stage,unit,round,json_extract(value,'$.diagnostics.compilationId') AS compilationId,json_extract(value,'$.auditResultId') AS auditResultId,json_extract(value,'$.status') AS status,json_extract(value,'$.startedAt') AS startedAt,json_extract(value,'$.dispatched') AS dispatched,coalesce(json_extract(value,'$.usageNormalized'),json_extract(value,'$.usage')) AS usage,json_extract(value,'$.diagnostics.model') AS model,json_extract(value,'$.diagnostics.protocol') AS protocol,json_extract(value,'$.diagnostics.routeKey') AS routeKey FROM requests WHERE value IS NOT NULL`).all(input.jobId,j.kind,j.kind,j.kind)
    for(const s of requests){if(!s.compilationId&&s.stage==='preparation')continue;items.push({id:`legacy:${s.number}:${s.tag}`,jobId:j.id,volume:j.volume,phase:j.phase,number:s.number,unit:s.unit,round:s.round,stage:s.stage,status:s.status??j.state,compilationId:s.compilationId,auditResultId:s.auditResultId,startedAt:s.startedAt??j.startedAt,dispatched:s.dispatched==null?undefined:!!s.dispatched,model:s.model,protocol:s.protocol,routeKey:s.routeKey,usageNormalized:usageSummary(s.usage?JSON.parse(s.usage):null),legacy:true})}
   }
  }finally{db.close()}}
  const ordered=items.filter(r=>String(r.startedAt??'')<cursor.at||String(r.startedAt??'')===cursor.at&&r.id<cursor.id).sort((a,b)=>String(b.startedAt??'').localeCompare(String(a.startedAt??''))||(b.id>a.id?1:b.id<a.id?-1:0)),page=ordered.slice(0,limit),last=page.at(-1)
  const observed=journal.prepare('SELECT payload FROM prompt_audit WHERE project_id=? ORDER BY started_at DESC LIMIT 500').all(input.projectId).map(r=>JSON.parse(r.payload))
  return {cacheStats:{sampleLimit:500,groups:cacheUsageGroups(observed)},items:page,next:(ordered.length>limit||rows.length>limit)&&last?JSON.stringify({at:last.startedAt??'',id:last.id}):null}
 }
 // Directory imports copy task checkpoints and immutable artifacts, but the
 // desktop-wide journal lives outside that directory. Preserve the references
 // we can prove from checkpoints before a resumed call adds its own index row.
 // This runs only as part of an explicit import, never during audit reads.
 function restoreProject(projectId,root){
  const file=join(root,'.novel-workshop/workflow-v2/state.sqlite');if(!existsSync(file))return
  const db=new DatabaseSync(file,{readOnly:true});let jobs;try{jobs=db.prepare("SELECT id FROM jobs WHERE json_extract(payload,'$.auditTrackingVersion')=1").all()}finally{db.close()}
  for(const job of jobs){
   if(journal.prepare('SELECT 1 FROM prompt_audit WHERE project_id=? AND job_id=? LIMIT 1').get(projectId,job.id))continue
   const refs=[];let before
   do{const page=list({projectId,jobId:job.id,limit:100,before},root);refs.push(...page.items);before=page.next}while(before)
   for(const ref of refs){const row={...ref,id:randomUUID(),projectId,recovered:true,startedAt:ref.startedAt??''};journal.prepare('INSERT INTO prompt_audit(id,project_id,job_id,started_at,payload) VALUES(?,?,?,?,?)').run(row.id,projectId,job.id,row.startedAt,JSON.stringify(row))}
  }
 }
 function begin(projectId,input){
  const row={id:randomUUID(),projectId,jobId:input.auditJobId??input.validationTaskId??null,volume:input.volume,phase:input.phase,number:input.number,unit:input.unit,round:input.validationInput?.round,stage:input.preparationImprovement?'improvement':input.kind,auditResultId:input.auditResultId,preview:!!input.preview,status:'running',dispatched:false,startedAt:new Date().toISOString()}
  const save=()=>journal.prepare('INSERT INTO prompt_audit(id,project_id,job_id,started_at,payload) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(row.id,projectId,row.jobId,row.startedAt,JSON.stringify(row));save()
  let rawUsage={}
  return {
   chunk(chunk){
    let changed=false
    if(chunk.diagnostics){
     const {compilationId,model,routeKey,protocol,blocked}=chunk.diagnostics
     Object.assign(row,{compilationId,model,routeKey,protocol,blocked:!!blocked,status:'compiled'})
     changed=true
    }
    if(chunk.requestDispatched){row.dispatched=true;row.status='started';changed=true}
    if(chunk.requestReset){
     // Reset events carry totals across attempts. Archive only the attempt that just ended.
     const endedUsage=chunk.attemptUsages?usageSummary(chunk.attemptUsages.at(-1)):row.usageNormalized??null
     row.attemptUsages??=[]
     row.attemptUsages.push({usage:endedUsage,provider:row.providerDiagnostics??null,providerUsage:row.providerUsage,
       elapsedMs:chunk.reconnect?.elapsedMs,code:chunk.reconnect?.code,reasoningObserved:row.reasoningObserved})
     delete row.reasoningObserved
     rawUsage={}
     Object.assign(row,{usageNormalized:null,rawUsage:null,providerDiagnostics:null,providerUsage:undefined,finish:undefined})
     changed=true
    }
    if(chunk.reasoningStarted){row.reasoningObserved=true;changed=true}
    if(chunk.providerDiagnostics){row.providerDiagnostics={...row.providerDiagnostics,...chunk.providerDiagnostics};changed=true}
    if(chunk.providerUsage)row.providerUsage=chunk.providerUsage
    if(chunk.streamUsageFallback){row.streamUsageFallback=true;changed=true}
    if(chunk.usage){
     rawUsage=mergeUsageSnapshot(rawUsage,chunk.usage)
     row.usageNormalized=usageSummary(rawUsage)
     row.rawUsage=safeParameter(rawUsage)
    }
    if(chunk.reconnect){row.reconnects=chunk.reconnect.attempt??row.reconnects;changed=true}
    if(chunk.finish_reason)row.finish=chunk.finish_reason
    if(changed)save()
   },
   end(error){
    row.status=error?(isNormalOutcome(error)?'cancelled':'failed'):row.preview?'preview':row.finish==='stop'?'completed':row.dispatched?'incomplete':'compiled'
    row.code=error?.code
    row.finishedAt=new Date().toISOString()
    save()
   }
  }
 }
 return {summary,page,result,list,compare,begin,restoreProject,clear(){caches.clear()}}
}
