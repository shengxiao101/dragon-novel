import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'

const volume='volume-01'
async function fixture(t,generate){
 const home=fs.mkdtempSync(join(tmpdir(),'dragon-perf-')),events=[],ticks=[]
 const service=await createDesktopService({home,generate,onEvent:event=>events.push(event)})
 t.after(async()=>{await service.close();fs.rmSync(home,{recursive:true,force:true,maxRetries:4})})
 const timer=t.mock.method(globalThis,'setInterval',callback=>{ticks.push(callback);return {unref(){}}})
 const {id:projectId}=await service.call('library.create',{title:'临时作品',chapterCount:30})
 timer.mock.restore()
 const root=service.rootOf(projectId)
 seedTwenty({root})
 const call=(name,input={})=>service.call(name,{projectId,...input})
 return {call,root,tick:ticks[0],events,home,projectId,service}
}
test('a completed command replays its durable receipt and tags its workspace update',async t=>{
 const {call,events}=await fixture(t)
 const requestId='one-save',input={action:'save-prose-validation',policy:{rounds:0,autoRetry:0,authorFirst:false},expectedRevision:0}
 const result=await call('workflow.write',{input,requestId})
 assert.ok(result.validationPolicy)
 const replay=await call('workflow.write',{input,requestId})
 assert.deepEqual(replay,{ok:true,outcome:'success'})
 const updates=events.filter(e=>e.type==='workspace')
 assert.equal(updates.length,1)
 assert.equal(updates[0].requestId,requestId)
 await assert.rejects(call('workflow.write',{input:{...input,expectedRevision:1},requestId}),/请求标识与原操作不一致/)
})
test('workspace skips archived task bodies and invalidates the summary after another connection commits',async t=>{
 const {call,root}=await fixture(t),repo=createWorkflowSqliteRepository(root)
 try{
  const state=repo.read()
  for(let i=1;i<=2;i++)state.jobs.push({id:'historic-'+i,kind:'prose',volume,state:'completed',reason:'初版',sourceSnapshot:{historyMarker:'large-original'},chapters:[{number:i,text:'旧稿'+i}]})
  state.revision++;repo.write(state)
  const show=(query={})=>call('workspace.read',{query:{kind:'prose',volume,...query}})
  const first=await show()
  const original=JSON.parse
  let parsed=0
  const spy=t.mock.method(JSON,'parse',(raw,...rest)=>{
   if(typeof raw==='string'&&raw.includes('large-original'))parsed++
   return original(raw,...rest)
  })
  let second
  try{
   await call('chapter.read',{volume,number:12})
   second=await show()
  }finally{spy.mock.restore()}
  assert.deepEqual(second.jobs,first.jobs)
  assert.equal(second.job.id,'historic-2')
  assert.equal(parsed,1)
  assert.equal((await show({jobId:'historic-1'})).job.chapters[0].text,'旧稿1')
  state.jobs.at(-2).reason='新版本'
  state.revision++;repo.write(state)
  assert.equal((await show()).jobs.find(j=>j.id==='historic-1').reason,'新版本')
  assert.equal((await show({search:'旧稿1'})).searchHits.length,1)
  const selectJob=rows=>rows.at(-1)
  repo.read({selectJob})
  const partial=repo.read({selectJob})
  assert.equal(partial.jobs.at(-2).sourceSnapshot,undefined)
  assert.throws(()=>repo.write({...partial,revision:partial.revision+1}),{code:'SQLITE_PARTIAL_STATE'})
  assert.equal(repo.read().jobs.at(-2).sourceSnapshot.historyMarker,'large-original')
 }finally{repo.close()}
})
test('manual adoption updates the bookshelf immediately, before navigating or polling',async t=>{
 const {call}=await fixture(t)
 await call('workspace.read',{query:{volume,kind:'prose'}})
 const result=await call('chapter.save',{volume,number:21,text:'船只驶离港口。',expectedVersion:null})
 assert.equal(result.buffer,false)
 assert.deepEqual((await call('library.list')).works[0].progress,{volume,number:21,count:21})
})
test('idle workspace reads do not echo a duplicate workspace on the next poll',async t=>{
 const {call,tick,events}=await fixture(t)
 await call('workspace.read',{query:{volume,kind:'prose'}})
 tick()
 assert.equal(events.filter(e=>e.type==='workspace').length,0)
})
test('chapter navigation skips unrelated cards and each workspace checks formal originals only once',async t=>{
 const {call}=await fixture(t)
 const reads=[],original=fs.readFileSync
 const mock=t.mock.method(fs,'readFileSync',(file,...args)=>{reads.push(String(file).replaceAll('\\','/'));return original(file,...args)})
 syncBuiltinESMExports()
 try{
  const chapter=await call('chapter.read',{volume,number:15})
  assert.match(chapter.text,/第15章/)
  const count=reads.filter(file=>file.includes('/story-bible/')).length
  reads.length=0
  await call('workspace.read',{query:{volume,kind:'prose'}})
  assert.deepEqual({cardsOnNavigation:count,proseOnRefresh:reads.filter(file=>file.includes('/main/')).length},{cardsOnNavigation:0,proseOnRefresh:20})
 }finally{mock.mock.restore();syncBuiltinESMExports()}
})
test('streaming skips periodic scans but publishes final state after the last chunk',async t=>{
 let release,started
 const open=new Promise(resolve=>{release=resolve}),ready=new Promise(resolve=>{started=resolve})
 async function* generate(){
  yield {text:'开篇。',progressCheckpoint:true}
  started()
  await open
  yield {text:'继续前行。'.repeat(100),finish_reason:'stop'}
 }
 const {call,service,tick,events}=await fixture(t,generate)
 const write=input=>call('workflow.write',{input,requestId:crypto.randomUUID()})
 await call('workspace.read',{query:{volume,kind:'prose'}})
 await write({action:'save-prose-validation',policy:{rounds:0,autoRetry:0,authorFirst:false},expectedRevision:0})
 try{
  await write({action:'start',kind:'prose',volume,start:21,count:1,targetLength:100})
  await ready
  tick()
  const original=fs.readFileSync,reads=[]
  const spy=t.mock.method(fs,'readFileSync',(path,...args)=>{reads.push(path);return original(path,...args)})
  syncBuiltinESMExports()
  try{tick();tick();assert.equal(reads.length,0)}
  finally{spy.mock.restore();syncBuiltinESMExports()}
 }finally{release()}
 for(let n=0;service.activeCount()&&n<150;n++)await new Promise(r=>setTimeout(r,20))
 tick()
 assert.equal(events.filter(e=>e.type==='workspace').at(-1)?.data.job?.state,'completed')
})
test('closing during a stream cancels immediately without scanning the library again',async t=>{
 let signal,started
 const ready=new Promise(resolve=>{started=resolve})
 async function* generate(input,token){
  signal=token
  yield {text:'未写完的内容。',progressCheckpoint:true}
  started()
  while(!token.cancelled)await new Promise(resolve=>setTimeout(resolve,10))
 }
 const {call,service,root}=await fixture(t,generate)
 const write=input=>call('workflow.write',{input,requestId:crypto.randomUUID()})
 await write({action:'save-prose-validation',policy:{rounds:0,autoRetry:0,authorFirst:false},expectedRevision:0})
 const {job}=await write({action:'start',kind:'prose',volume,start:21,count:1,targetLength:100})
 await ready
 const original=fs.readFileSync
 let scans=0
 const spy=t.mock.method(fs,'readFileSync',(file,...args)=>{
  if(!signal.cancelled && String(file).endsWith('library.json'))scans++
  return original(file,...args)
 })
 syncBuiltinESMExports()
 try{await service.close()}finally{spy.mock.restore();syncBuiltinESMExports()}
 assert.equal(scans,0)
 assert.ok(signal.cancelled)
 const db=createWorkflowSqliteRepository(root)
 try{
  const saved=db.read().jobs.find(j=>j.id===job.id)
  assert.equal(saved.state,'interrupted')
  assert.equal(saved.chapters[0].generation.raw,'未写完的内容。')
 }finally{db.close()}
})
test('stream checkpoints survive restart, reject stale writes and keep adopted chapters intact',async t=>{
 const {root,home,projectId,service}=await fixture(t)
 const repo=createWorkflowSqliteRepository(root),stale=createWorkflowSqliteRepository(root)
 try{
  const state=repo.read(),chapter={number:21,state:'running',generation:{status:'running',raw:''}}
  state.jobs.push({id:'stream',kind:'prose',volume,state:'running',validationPolicy:{rounds:1},chapters:[chapter]})
  state.revision++
  repo.write(state)
  assert.equal(repo.readShelfProgress(()=>true),null)
  const old=stale.read()
  chapter.generation.raw='已落盘的片段'
  const revision=repo.writeChapterProgress('stream',chapter,state.revision)
  assert.equal(revision,state.revision+1)
  assert.equal(stale.writeChapterProgress('stream',old.jobs.at(-1).chapters[0],old.revision),null)
  assert.throws(()=>stale.write({...old,revision}),{code:'SQLITE_REVISION_CONFLICT'})
  assert.throws(()=>repo.writeChapterProgress('stream',{...chapter,number:22},revision),{code:'SQLITE_REVISION_CONFLICT'})
  const next=repo.read()
  assert.equal(next.revision,revision)
  assert.deepEqual(next.prose,state.prose)
 }finally{stale.close();repo.close()}
 await service.close()
 const reopened=await createDesktopService({home})
 try{
  assert.equal((await reopened.call('library.list')).works[0].progress.count,20)
  const check=createWorkflowSqliteRepository(reopened.rootOf(projectId))
  try{
   const job=check.read().jobs.find(j=>j.id==='stream')
   assert.equal(job.state,'paused')
   assert.equal(job.chapters[0].generation.raw,'已落盘的片段')
   assert.equal(check.readShelfProgress(()=>true).length,20)
  }finally{check.close()}
 }finally{await reopened.close()}
})
