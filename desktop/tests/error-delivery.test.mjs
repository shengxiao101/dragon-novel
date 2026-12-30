import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {ModelRequestError} from '../packages/novel-domain/legacy/src/runtime/model-failure.js'
import {seedTwenty} from './helpers/seed-prose.mjs'
test('projectless model failures persist one notification ID shared with the reply',async t=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-projectless-error-')),events=[]
 const service=await createDesktopService({home,onEvent:event=>events.push(event),networkFetch:async()=>new Response('{}',{status:401})})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})})
 const model={id:'model-a',name:'mock',model:'mock'},provider={id:'vendor',name:'mock',baseUrl:'http://127.0.0.1:1/v1',apiKey:'test-only',models:[model]}
 assert.equal((await service.call('settings.save',{revision:0,provider,defaults:{global:model.id}})).ok,true)
 const ideation={requestId:randomUUID(),chapterCount:15,volumeCount:1,idea:'projectless private idea'}
 for(const [method,input] of [['library.ideate',ideation],['settings.probe',{requestId:randomUUID(),provider,model}]]){
  await assert.rejects(()=>service.call(method,input),error=>{
   const event=events.filter(event=>event.type==='app-error').at(-1)
   assert.equal(event.projectId,'');assert.equal(event.data.stage,method);assert.equal(event.data.id,error.errorId)
   return error.code==='AUTH'&&error.httpStatus===401
  })
 }
 const cancelled={...ideation,requestId:randomUUID()};await service.call('library.cancel-ideation',cancelled)
 assert.equal((await service.call('library.ideate',cancelled)).cancelled,true)
 const db=new DatabaseSync(join(home,'desktop.sqlite'),{readOnly:true})
 try{
  const rows=db.prepare('SELECT type,payload FROM events ORDER BY sequence').all()
  const errors=rows.filter(row=>row.type==='app-error').map(row=>JSON.parse(row.payload))
  assert.deepEqual(errors.map(({stage})=>stage),['library.ideate','settings.probe'])
  const reconnects=rows.filter(row=>row.type==='reconnect').map(row=>JSON.parse(row.payload))
  assert.deepEqual(reconnects.map(({requestId})=>requestId),errors.map(({requestId})=>requestId))
  assert.doesNotMatch(JSON.stringify(rows),/projectless private idea|test-only/)
 }finally{db.close()}
})

async function fixture(t,generate,{prepared=false}={}){
 const home=mkdtempSync(join(tmpdir(),'dragon-error-delivery-')),events=[],service=await createDesktopService({home,generate,onEvent:e=>events.push(e)})
 const work=await service.call('library.create',{title:'统一错误投递',chapterCount:30}),root=service.rootOf(work.id)
 if(prepared)seedTwenty({root})
 const repository=createWorkflowSqliteRepository(root);let serial=0
 t.after(async()=>{await service.close();repository.close();rmSync(home,{recursive:true,force:true})})
 return {service,events,command:input=>service.call('workflow.write',{projectId:work.id,requestId:`errors-${++serial}`,input}),async settle(id){for(let i=0;i<600;i++){const job=repository.read().jobs.find(j=>j.id===id);if(job?.state!=='running'&&service.activeCount()===0)return job;await new Promise(r=>setTimeout(r,10))}assert.fail('任务未结束')}}
}
for(const parseFailure of [false,true])test(`background preparation ${parseFailure?'parse':'connection'} failure emits one global error`,async t=>{
 const f=await fixture(t,async function*(){if(!parseFailure)throw new ModelRequestError({code:'AUTH',reason:'API Key无效'});yield {text:'无法解析为卡片',finish_reason:'stop'}})
 const result=await f.command({action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2})
 assert.equal(result.ok,true);assert.equal((await f.settle(result.job.id)).state,'failed')
 const errors=f.events.filter(e=>e.type==='app-error');assert.equal(errors.length,1);assert.equal(errors[0].data.title,'龙娘构思失败')
})
test('exhausted network reconnects do not trigger unlimited chapter retries',async t=>{
 let calls=0
 const f=await fixture(t,async function*(){calls++;throw new ModelRequestError({code:'TRANSPORT',reason:'网络连接失败',retryExhausted:true,reconnects:4,errorId:'one-request'})},{prepared:true})
 await f.command({action:'save-prose-validation',policy:{rounds:0,authorFirst:false,autoRetry:'until-success'},expectedRevision:0})
 const result=await f.command({action:'start',kind:'prose',volume:'volume-01',start:11,count:1,targetLength:2500,regenerate:true})
 assert.equal((await f.settle(result.job.id)).state,'paused');assert.equal(calls,1)
 const errors=f.events.filter(e=>e.type==='app-error');assert.equal(errors.length,1);assert.match(errors[0].data.summary,/重连4次/)
})
for(const code of ['AUTH','QUOTA'])test(`${code} stops immediately even with unlimited chapter retry enabled`,async t=>{
 let calls=0;const f=await fixture(t,async function*(){calls++;throw new ModelRequestError({code,reason:'需要修改设置'})},{prepared:true})
 await f.command({action:'save-prose-validation',policy:{rounds:0,authorFirst:false,autoRetry:'until-success'},expectedRevision:0})
 const result=await f.command({action:'start',kind:'prose',volume:'volume-01',start:11,count:1,targetLength:2500,regenerate:true})
 assert.equal((await f.settle(result.job.id)).state,'paused');assert.equal(calls,1);assert.equal(f.events.filter(e=>e.type==='app-error').length,1)
})
test('a failed recovery after a partial generation reports the final validation failure once',async t=>{
 const f=await fixture(t,async function*(input){
  if(input.kind==='prose-validation'){yield {text:'{"protocol":"prose-validation-v1","text":"未结束',finish_reason:'stop'};return}
  yield {text:'正文片段'}
  throw new ModelRequestError({code:'STREAM_INTERRUPTED',reason:'中途断线',retryExhausted:true,reconnects:4})
 },{prepared:true})
 await f.command({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:0},expectedRevision:0})
 const result=await f.command({action:'start',kind:'prose',volume:'volume-01',start:11,count:1,targetLength:2500,regenerate:true})
 assert.equal((await f.settle(result.job.id)).state,'paused')
 const errors=f.events.filter(e=>e.type==='app-error')
 assert.equal(errors.length,1)
 assert.equal(errors[0].data.title,'第11章校验失败')
 assert.match(errors[0].data.message,/JSON/)
})
test('a failed validation is notified even when usable prose completes the chapter',async t=>{
 const f=await fixture(t,async function*(input){if(input.kind==='prose-validation')throw new ModelRequestError({code:'AUTH',reason:'凭据无效',errorId:'validation-failure'});yield {text:input.kind==='unit-memory'?JSON.stringify({content:'最新十五章的正式记忆。'}):'重写后完整可用的正文。',finish_reason:'stop'}},{prepared:true})
 await f.command({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:0},expectedRevision:0})
 const result=await f.command({action:'start',kind:'prose',volume:'volume-01',start:11,count:1,targetLength:2500,regenerate:true})
 assert.equal((await f.settle(result.job.id)).state,'completed')
 const errors=f.events.filter(e=>e.type==='app-error'&&e.data.title.includes('校验'));assert.equal(errors.length,1);assert.equal(errors[0].data.id,'validation-failure')
})

test('real model connection failure reconnects four times before publishing one preparation error',async t=>{
 let calls=0;const bodies=[],events=[],secrets=new Map(),server=createServer(async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;bodies.push(body);calls++;if(calls===1){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{delta:{content:'{"cards":['}}]})}\n\n`);setTimeout(()=>res.destroy(),10)}else{res.writeHead(503);res.end('{"error":{"code":"overloaded_error"}}')}})
 await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close())
 const home=mkdtempSync(join(tmpdir(),'dragon-http-reconnect-')),credentials={resolve:name=>({value:secrets.get(name)??''}),describe:name=>({configured:secrets.has(name),writable:true}),set:(name,value)=>{secrets.set(name,value);return {ok:true}}}
 const service=await createDesktopService({home,credentials,onEvent:event=>events.push(event)})
 let repository; t.after(async()=>{await service.close();repository?.close();rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'真实重连验收',chapterCount:15}),settings=await service.call('settings.read')
 await service.call('settings.save',{revision:settings.revision,profile:{id:'local',name:'本地故障接口',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'mock',apiKey:'local-test',contextLimit:131072,outputReserve:8192,timeout:30,maxRetries:5},defaults:{global:'local'}})
 const result=await service.call('workflow.write',{projectId:work.id,requestId:'start',input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
 repository=createWorkflowSqliteRepository(service.rootOf(work.id))
 let job
 for(let i=0;i<600;i++){job=repository.read().jobs.find(j=>j.id===result.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,50))}
 assert.equal(job.state,'failed');assert.equal(calls,5);assert.equal(new Set(bodies).size,1)
 assert.deepEqual(events.filter(e=>e.type==='reconnect'&&e.data.state==='reconnecting').map(e=>e.data.attempt),[1,2,3,4])
 const errors=events.filter(e=>e.type==='app-error');assert.equal(errors.length,1);assert.equal(errors[0].data.httpStatus,503);assert.equal(errors[0].data.reconnects,4);assert.equal(errors[0].data.title,'龙娘构思失败')
 assert.equal(job.chapters[0].text,'','早前断流片段没有清除')
})
