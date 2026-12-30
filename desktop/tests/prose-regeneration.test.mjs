import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {selectRewriteSource} from '../packages/novel-contracts/prose-rewrite.mjs'
import {canRegenerateWithoutSource} from '../packages/novel-domain/legacy/src/host/prose-rewrite-policy.js'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {proseCallStats} from '../packages/novel-domain/legacy/src/host/prose-validation-pipeline.js'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {seedTwenty} from './helpers/seed-prose.mjs'

const missing='无法完成本次改写任务：原文未提供。请补充原文。'
const complete='守望者根据来信追查旧航道，终于在码头找到了寄信人的落款。'.repeat(30)

test('empty, numeric placeholders and failure notices regenerate; short real fragments remain references',()=>{
 for(const source of [undefined,'','\n  ','\n1\n','１２３','……','第13章','## 第十三章','TODO','暂无正文',missing,'<prewrite>仅有准备。</prewrite>','{"error":"失败"}'])assert.deepEqual(selectRewriteSource(source),{kind:'none',mode:'generate',source:undefined})
 for(const source of ['雨。','门忽然开了。','  守望者决定先寻找失踪的寄信人。\n'])assert.deepEqual(selectRewriteSource(source,2500),{kind:'fragment',mode:'revise',source})
 assert.equal(selectRewriteSource(complete,100).kind,'complete')
 assert.equal(selectRewriteSource('<think>分析。</think>正文片段。').source,'正文片段。')
})

test('compiled regeneration and fragment requests state the right task, and fallback adds no old source',()=>{
 const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:13,unit:1,index:0}}
 const revision=createRevision({sourceName:'offline.json',rawText:'{"prompts":[],"prompt_order":[]}'}),options={revision,environment:buildMacroEnvironment({time:'2026-10-26T00:00:00.000Z',randomSeed:42}),profile:{model:'offline',protocol:'chat-completion',contextLimit:131072,outputReserve:8192},outputLimit:8192}
 for(const source of ['1','短片段：守望者走向码头。',complete]){
  const rewrite=selectRewriteSource(source,100),snapshot=createPromptSnapshot({kind:'prose',volume:'volume-01',number:13,targetLength:100,mode:rewrite.mode,rewriteSource:rewrite.source},{sources}),result=compilePrompt(snapshot,options),task=result.wire.messages.map(m=>m.content).join('\n')
  if(rewrite.kind==='none'){assert.match(task,/没有旧稿也可创作/);assert.doesNotMatch(task,/本章待修订原文（只作/)}
  else if(rewrite.kind==='fragment')assert.match(task,/保留核心情节.*补全并重写完整章节/)
  else assert.match(task,/定向修订，返回完整修订正文/)
 }
 const fallback=compilePrompt(createPromptSnapshot({kind:'prose',volume:'volume-01',number:13,mode:'generate',rewriteFallback:true},{sources}),options)
 assert.match(JSON.stringify(fallback.wire.messages),/本轮已切换为依规划重新创作/)
})

test('fallback is limited to missing-input generation and respects cancellation, selection, outline failure and used state',()=>{
 const chapter={generation:{status:'failed',code:'MODEL_INPUT_MISSING'}},request={mode:'revise'},control={token:{cancelled:false}}
 assert.equal(canRegenerateWithoutSource({},chapter,request,control),true)
 for(const code of ['MODEL_REFUSAL','CONTENT_FILTER','AUTH','TRANSPORT','PROSE_OUTLINE_FAILED'])assert.equal(canRegenerateWithoutSource({}, {generation:{status:'failed',code}},request,control),false)
 for(const job of [{checkOnly:true},{selection:{text:'选段'}}])assert.equal(canRegenerateWithoutSource(job,chapter,request,control),false)
 assert.equal(canRegenerateWithoutSource({},chapter,{mode:'continue'},control),false)
 for(const state of [{stop:true},{pause:true},{token:{cancelled:true}}])assert.equal(canRegenerateWithoutSource({},chapter,request,state),false)
 assert.equal(canRegenerateWithoutSource({}, {...chapter,regenerationFallback:{used:true}},request,control),false)
 assert.equal(canRegenerateWithoutSource({}, {...chapter,outlineRequests:[{status:'failed'}]},request,control),false)
})

async function fixture(t,body){
 const home=mkdtempSync(join(tmpdir(),'dragon-prose-regeneration-')),calls=[],events=[]
 const generate=async function*(input){calls.push({kind:input.kind,number:input.number,mode:input.mode,source:input.rewriteSource,fallback:input.rewriteFallback,instructions:input.instructions,snapshot:input.sourceSnapshot});yield {requestDispatched:true};const result=body(input,calls);yield {...(typeof result==='string'?{text:result,finish_reason:'stop'}:result),usage:{prompt_tokens:10,completion_tokens:20}}}
 generate.tracksDispatch=true
 const service=await createDesktopService({home,onEvent:e=>events.push(e),generate})
 let repository;t.after(async()=>{await service.close();repository?.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
 const work=await service.call('library.create',{title:'无原文自动重写',chapterCount:30}),root=service.rootOf(work.id);seedTwenty({root});repository=createWorkflowSqliteRepository(root)
 const write=input=>service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input})
 const settle=async id=>{for(let i=0;i<600;i++){const job=repository.read().jobs.find(j=>j.id===id);if(job.state!=='running'&&service.activeCount()===0)return job;await new Promise(r=>setTimeout(r,10))}assert.fail('任务未结束')}
 return {service,work,repository,calls,events,write,settle}
}
const review=input=>JSON.stringify({protocol:'prose-validation-v1',inputHash:input.validationInput.inputHash,changed:false,issues:[],changes:[],remaining:[],decisions:[],facts:[]})
const memory='{"content":"依据最新正式正文整理后的单元记忆。"}'

test('a mixed batch writes an empty chapter and revises only the later existing chapter from its own text',async t=>{
 const original='第二十二章的灯塔熄灭，渔船依靠港口的灯火回航。'.repeat(8)
 const f=await fixture(t,input=>'新稿写下了第'+input.number+'章的故事。'.repeat(32))
 const volume='volume-01'
 await f.write({action:'save-prose-validation',policy:{rounds:0,autoRetry:0,authorFirst:false},expectedRevision:0})
 await f.service.call('chapter.save',{projectId:f.work.id,volume,number:22,text:original,expectedVersion:null})
 const started=await f.write({action:'start',kind:'prose',volume,start:21,count:2,targetLength:100,regenerate:true})
 const job=await f.settle(started.job.id)
 assert.equal(job.state,'completed',job.reason)
 assert.deepEqual(f.calls.map(c=>[c.number,c.mode,c.source]),[[21,'generate',undefined],[22,'revise',original]])
})

test('an automatic retry retains the failed validation response and audits both attempts even with an identical compilation',async t=>{
 const fragment='守望者推开码头的大门，',invalid='校验响应格式错误。',compilationId='same-generation-compilation',validationId='same-validation-compilation'
 const f=await fixture(t,(input,calls)=>{
  const first=calls.filter(c=>c.kind===input.kind).length===1
  return input.kind==='unit-memory'?memory:input.kind==='prose-validation'
   ?{text:first?invalid:review(input),finish_reason:'stop',diagnostics:{compilationId:validationId}}
   :{text:first?fragment:complete,finish_reason:first?'length':'stop',diagnostics:{compilationId}}
 })
 await f.write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:1},expectedRevision:0})
 const {job:{id}}=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 const job=await f.settle(id),projectId=f.work.id
 assert.equal(job.state,'completed',job.reason)
 assert.equal(f.calls.filter(c=>c.kind!=='unit-memory').length,4)
 const rows=(await f.service.call('prompt-audit.list',{projectId,jobId:id})).items
 const result=row=>f.service.call('prompt-audit.read',{projectId,auditId:row.id,view:'result'})
 const generation=rows.filter(row=>row.stage==='prose')
 assert.equal(generation.length,2)
 const bodies=await Promise.all(generation.map(result))
 assert.deepEqual(new Set(bodies.map(body=>body.text)),new Set([fragment,complete]))
 assert.equal((await result(generation.find(row=>row.finish==='length'))).text,fragment)
 assert.equal(job.chapters[0].previousAttempts[0].validationRounds[0]?.raw,invalid)
 assert.equal(proseCallStats(job).recorded,4)
 const validations=await Promise.all(rows.filter(row=>row.stage==='prose-validation').map(result))
 assert.equal(validations.length,2)
 assert.deepEqual(new Set(validations.map(body=>body.status)),new Set(['failed','unchanged']))
 assert.equal(validations.find(body=>body.status==='failed').text,invalid)
})

test('a dispatched but invalid outline does not count as a prose request',async t=>{
 const f=await fixture(t,input=>{assert.equal(input.kind,'prose-outline');return '章纲格式无效。'})
 await f.write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,chapterOutline:true},expectedRevision:0})
 const {job:{id}}=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 const job=await f.settle(id)
 assert.equal(job.state,'paused')
 assert.equal(f.calls.length,1)
 assert.equal(job.chapters[0].generation.dispatched,false)
 assert.equal(proseCallStats(job).recorded,1)
})

test('a placeholder generates directly, and a sequential rewrite uses each later chapter own source',async t=>{
 const f=await fixture(t,input=>input.kind==='unit-memory'?memory:complete),before=f.repository.read()
 await f.write({action:'save-prose-validation',policy:{rounds:0,authorFirst:false},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:2,targetLength:100,regenerate:true,rewriteText:'1'})
 assert.equal((await f.settle(started.job.id)).state,'completed')
 const calls=f.calls.filter(c=>c.kind==='prose');assert.equal(calls.length,2);assert.equal(calls[0].mode,'generate');assert.equal(calls[0].source,undefined)
 assert.equal(calls[1].mode,'revise');assert.equal(calls[1].source,before.prose.find(p=>p.number===14).text)
})

test('missing-source fallback succeeds with the same frozen snapshot and runs normal validation once',async t=>{
 const f=await fixture(t,(input,calls)=>input.kind==='unit-memory'?memory:input.kind==='prose-validation'?review(input):calls.filter(c=>c.kind==='prose').length===1?missing:complete),before=f.repository.read()
 await f.write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:0},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 const job=await f.settle(started.job.id),calls=f.calls.filter(c=>c.kind!=='unit-memory')
 assert.equal(job.state,'completed',job.reason);assert.deepEqual(calls.map(c=>c.kind),['prose','prose','prose-validation'])
 assert.equal(calls[0].mode,'revise');assert.equal(calls[1].mode,'generate');assert.equal(calls[1].source,undefined);assert.equal(calls[1].fallback,true)
 assert.deepEqual(calls[0].snapshot,calls[1].snapshot);assert.equal(job.chapters[0].previousAttempts[0].generation.raw,missing)
 assert.equal(proseCallStats(job).recorded,3);assert.equal(f.events.filter(e=>e.type==='app-error').length,0)
 const next=f.repository.read();assert.equal(next.prose.find(p=>p.number===13).text,complete);assert.deepEqual(next.prose.filter(p=>p.number!==13),before.prose.filter(p=>p.number!==13))
})

test('a failed fallback is not repeated by unlimited retries or by resuming the same job',async t=>{
 const f=await fixture(t,()=>missing),before=f.repository.read()
 await f.write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:'until-success'},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 let job=await f.settle(started.job.id);assert.equal(job.state,'paused');assert.equal(f.calls.length,2);assert.equal(job.chapters[0].regenerationFallback.used,true)
 await f.write({action:'resume',jobId:job.id});job=await f.settle(job.id)
 assert.equal(job.state,'paused');assert.equal(f.calls.length,3);assert.equal(f.calls[2].mode,'generate');assert.equal(job.chapters[0].validationRounds.length,0)
 assert.deepEqual(f.repository.read().prose,before.prose);assert.deepEqual(f.repository.read().facts,before.facts)
})

test('fallback reuses an ephemeral chapter outline and adds only one prose request',async t=>{
 const marker='OUTLINE_MEMORY_ONLY_SENTINEL',outline={purpose:marker,beats:['开端','推进','转折','收束'].map(stage=>({stage,scene:'码头',action:'调查',conflict:'线索受阻',turn:'发现落款'})),characterChanges:['获得线索'],continuity:['承接前文'],endingHook:'追查来信'}
 const f=await fixture(t,(input,calls)=>input.kind==='unit-memory'?memory:input.kind==='prose-outline'?JSON.stringify(outline):input.kind==='prose-validation'?review(input):calls.filter(c=>c.kind==='prose').length===1?missing:complete)
 await f.write({action:'save-prose-validation',policy:{rounds:2,authorFirst:false,autoRetry:0,chapterOutline:true},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 const job=await f.settle(started.job.id),calls=f.calls.filter(c=>c.kind!=='unit-memory')
 assert.equal(job.state,'completed',job.reason);assert.deepEqual(calls.map(c=>c.kind),['prose-outline','prose','prose','prose-validation','prose-validation'])
 assert.ok(calls.filter(c=>c.kind==='prose').every(c=>c.instructions.includes(marker)));assert.doesNotMatch(JSON.stringify(job),new RegExp(marker))
 assert.equal(proseCallStats(job).recorded,5)
})

test('continuing an interrupted rewrite keeps its fragment and does not reattach the old original or regenerate',async t=>{
 const fragment='守望者推开码头的大门，',suffix='看到了寄信人留下的落款。'
 const f=await fixture(t,(input,calls)=>input.kind==='unit-memory'?memory:calls.filter(c=>c.kind==='prose').length===1?{text:fragment,finish_reason:'length'}:suffix)
 await f.write({action:'save-prose-validation',policy:{rounds:0,authorFirst:false},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 const paused=await f.settle(started.job.id);assert.equal(paused.state,'paused')
 await f.write({action:'resume',jobId:paused.id,continueFragment:true});const job=await f.settle(paused.id)
 const calls=f.calls.filter(c=>c.kind==='prose');assert.equal(calls.length,2);assert.equal(calls[1].mode,'continue');assert.equal(calls[1].source,undefined)
 assert.equal(job.state,'completed');assert.equal(job.chapters[0].text,fragment+suffix);assert.equal(job.chapters[0].regenerationFallback,undefined)
})
