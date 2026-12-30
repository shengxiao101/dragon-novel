import {mkdtempSync,cpSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {performance} from 'node:perf_hooks'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'

// Optional large real-work fixture is copied only into a verified temporary
// directory. No secrets/settings are copied, and no real provider is contacted.
const source=process.argv[2];assert.ok(source,'Pass an existing work directory for isolated pressure verification')
const home=mkdtempSync(join(tmpdir(),'dragon-stream-pressure-')),id='00000000-0000-0000-0000-000000000001'
let service,statusDb,draining=false,readDuringBurst=false,readMs,readPromise,calls=0
const body='守望者沿航道追查来信，在灯塔旁找到了新的落款，并决定继续调查。'.repeat(20)
async function* generate(input){
 if(input.kind==='unit-memory'){yield {text:JSON.stringify({content:'守望者根据航道与落款继续调查来信。'}),finish_reason:'stop'};return}
 calls++;yield {requestDispatched:true}
 if(input.kind==='prose'){
  draining=true
  readPromise=new Promise((resolve,reject)=>setTimeout(async()=>{try{const started=performance.now();const result=await service.call('chapter.read',{projectId:id,volume:'volume-01',number:13});readMs=Math.round(performance.now()-started);readDuringBurst=draining;assert.ok(result.text.length>0);resolve()}catch(error){reject(error)}},0))
 }
 for(let i=1;i<=3000;i++)yield {text:'',usage:{prompt_tokens:200,completion_tokens:i}}
 const output=input.kind==='prose-validation'?JSON.stringify({protocol:'prose-validation-v1',inputHash:input.validationInput.inputHash,changed:false,issues:[],changes:[],remaining:[],decisions:[],facts:[]}):body
 for(const [i,text] of Array.from(output).entries())yield {text,usage:{prompt_tokens:200,completion_tokens:3001+i}}
 draining=false;yield {finish_reason:'stop',usage:{prompt_tokens:200,completion_tokens:5000}}
}
generate.tracksDispatch=true
try{
 mkdirSync(join(home,'works'));cpSync(source,join(home,'works',id),{recursive:true})
 writeFileSync(join(home,'library.json'),JSON.stringify({version:1,works:[{id,title:'隔离流式压力验收',chapterCount:120,volumeCount:8}]}))
 service=await createDesktopService({home,generate})
 const snapshot=await service.call('workflow.inspect',{projectId:id,query:{volume:'volume-01',kind:'prose',skipPointContext:true}})
 await service.call('workflow.write',{projectId:id,requestId:crypto.randomUUID(),input:{action:'save-prose-validation',expectedRevision:snapshot.validationPolicy.revision,policy:{rounds:1,autoRetry:0,chapterOutline:false,authorFirst:false}}})
 const started=performance.now(),result=await service.call('workflow.write',{projectId:id,requestId:crypto.randomUUID(),input:{action:'start',kind:'prose',volume:'volume-01',start:14,count:1,targetLength:100,regenerate:true}})
 statusDb=new DatabaseSync(join(home,'works',id,'.novel-workshop/workflow-v2/state.sqlite'),{readOnly:true})
 let job
 for(let i=0;i<600;i++){
  if(statusDb.prepare('SELECT state FROM jobs WHERE id=?').get(result.job.id)?.state!=='running')break
  await new Promise(r=>setTimeout(r,25))
 }
 job=(await service.call('workflow.inspect',{projectId:id,query:{jobId:result.job.id,skipPointContext:true}})).job
 await readPromise
 assert.equal(job.state,'completed');assert.equal(job.chapters[0].text===body,true);assert.equal(job.chapters[0].adopted,true)
 assert.equal(readDuringBurst,true,'Chapter navigation did not finish during the dense stream')
 const generation=job.chapters[0].generation,review=job.chapters[0].validationRounds[0]
 assert.equal(calls,2);assert.ok(generation.metrics.persistCount<25);assert.ok(review.metrics.persistCount<25);assert.equal(generation.usage.completion_tokens,5000);assert.equal(review.usage.completion_tokens,5000)
 const report={isolatedLargeWork:true,generationCheckpoints:generation.metrics.persistCount,reviewCheckpoints:review.metrics.persistCount,chapterReadMs:readMs,chapterReadDuringBurst:readDuringBurst,elapsedMs:Math.round(performance.now()-started),finalUsagePreserved:true,modelCalls:calls,realModelRequests:0,userWorkChanged:false}
 writeFileSync('test-results/stream-pressure-large-work.json',JSON.stringify(report,null,2));console.log(report)
}finally{
 statusDb?.close();await service?.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
