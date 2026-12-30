import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {collectContextSources} from '../packages/novel-domain/legacy/src/host/unified-context-sources.js'
import {validateUnitMemory} from '../packages/novel-domain/legacy/src/host/volume-workflow-state.js'
import {seedTwenty} from './helpers/seed-prose.mjs'

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms))
async function fixture(t,{through=20,failChapter=0,retries=0,failMemory=false,beforeMemory}={}){
 const home=mkdtempSync(join(tmpdir(),'dragon-memory-batch-')),events=[],memoryInputs=[]
 let failing=!!failChapter,memoryFailing=failMemory
 async function* generate(input){
  if(input.kind==='unit-memory'){
   events.push(`memory:${input.unit}`)
   memoryInputs.push({unit:input.unit,chapters:input.memorySource.map(p=>({number:p.number,text:p.text,version:p.version}))})
   await beforeMemory?.(memoryInputs.length)
   if(memoryFailing)throw Error('模拟记忆请求失败')
   yield {text:JSON.stringify({content:`最新第${input.unit}单元记忆：${input.memorySource.map(p=>p.text).join('；')}`}),finish_reason:'stop'}
   return
  }
  assert.equal(input.kind,'prose')
  const sources=collectContextSources(input,input.sourceSnapshot)
  events.push(`prose:${input.number}`)
  if(input.number===16)assert.ok(sources.memories.some(m=>m.number===1&&m.content.includes('新第11章')),'第16章没有收到已更新的第一单元记忆')
  if(failing&&input.number===failChapter){failing=false;throw Error('模拟正文请求失败')}
  yield {text:`新第${input.number}章：守望者根据最新线索继续调查。`,finish_reason:'stop'}
 }
 let service=await createDesktopService({home,generate})
 const work=await service.call('library.create',{title:'重写与记忆合并',chapterCount:30}),root=service.rootOf(work.id),{store}=seedTwenty({root},{through})
 let repository=createWorkflowSqliteRepository(root),serial=0
 const state=()=>repository.read()
 const command=input=>service.call('workflow.write',{projectId:work.id,requestId:`memory-batch-${++serial}`,input})
 async function settle(id){
  for(let i=0;i<1000;i++){
   const current=state().jobs.find(j=>j.id===id)
   if(current?.state!=='running'&&service.activeCount()===0)return current
   await wait(10)
  }
  assert.fail('工作流或记忆队列没有结束')
 }
 t.after(async()=>{await service.close();repository.close();rmSync(home,{recursive:true,force:true})})
 await command({action:'save-prose-validation',policy:{rounds:0,authorFirst:false,autoRetry:retries},expectedRevision:0})
 return {events,memoryInputs,store,state,command,settle,root,work,get service(){return service},setMemoryFailure(value){memoryFailing=value},
  async start(count){const result=await command({action:'start',kind:'prose',volume:'volume-01',start:11,count,targetLength:2500,regenerate:true});return result.job.id},
  async restart(){await service.close();repository.close();service=await createDesktopService({home,generate});repository=createWorkflowSqliteRepository(root);await service.call('workspace.read',{projectId:work.id,query:{volume:'volume-01',skipPointContext:true}})}
 }
}

test('rewriting chapters 11–12 coalesces one memory rebuild after both adoptions',async t=>{
 const f=await fixture(t),id=await f.start(2),job=await f.settle(id)
 assert.equal(job.state,'completed',job.reason)
 assert.deepEqual(f.events,['prose:11','prose:12','memory:1'])
 const source=f.memoryInputs[0].chapters
 assert.match(source.find(p=>p.number===11).text,/新第11章/);assert.match(source.find(p=>p.number===12).text,/新第12章/)
 assert.match(source.find(p=>p.number===14).text,/已发生剧情/)
 assert.equal(validateUnitMemory(f.store.getCard('memory-1'),f.state().prose),true)
 assert.ok(f.state().prose.filter(p=>p.number>=12).every(p=>!p.needsReview),'同卷重写仍将后文一律置为待复核')
})

for(const through of [20,30])test(`rewriting 11–16 updates memory before chapter 16; ${through} existing chapters`,async t=>{
 const f=await fixture(t,{through}),id=await f.start(6),job=await f.settle(id)
 assert.equal(job.state,'completed',job.reason)
 const expected=[11,12,13,14,15].map(n=>`prose:${n}`).concat('memory:1','prose:16',through===30?['memory:2']:[])
 assert.deepEqual(f.events,expected)
 assert.equal(f.memoryInputs.length,through===30?2:1)
 if(through===30){assert.match(f.memoryInputs[1].chapters[0].text,/新第16章/);assert.equal(validateUnitMemory(f.store.getCard('memory-2'),f.state().prose),true)}
})

test('a failed chapter 14 pauses, rebuilds from adopted 11–13, and resume starts at 14',async t=>{
 const f=await fixture(t,{failChapter:14}),id=await f.start(6),paused=await f.settle(id)
 assert.equal(paused.state,'paused',paused.reason)
 assert.deepEqual(f.events,['prose:11','prose:12','prose:13','prose:14','memory:1'])
 assert.match(f.state().prose.find(p=>p.number===14).text,/第14章的已发生剧情/)
 assert.match(f.memoryInputs[0].chapters.find(p=>p.number===13).text,/新第13章/)
 assert.match(f.memoryInputs[0].chapters.find(p=>p.number===14).text,/第14章的已发生剧情/)
 await f.command({action:'resume',jobId:id});const completed=await f.settle(id)
 assert.equal(completed.state,'completed',completed.reason)
 assert.deepEqual(f.events.slice(5),['prose:14','prose:15','memory:1','prose:16'])
 assert.equal(f.events.filter(e=>e==='prose:11').length,1)
 assert.equal(validateUnitMemory(f.store.getCard('memory-1'),f.state().prose),true)
})

test('resume clicked during background memory waits, then continues at the failed chapter',async t=>{
 let release,entered
 const gate=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r})
 const f=await fixture(t,{failChapter:14,beforeMemory:async n=>{if(n===1){entered();await gate}}}),id=await f.start(6)
 await started
 try{
  assert.equal(f.state().jobs.find(j=>j.id===id).state,'paused')
  const resumed=f.command({action:'resume',jobId:id})
  await wait(20)
  assert.equal(f.events.filter(e=>e==='prose:14').length,1,'记忆结束前重试已发出正文请求')
  release();await resumed
  assert.equal((await f.settle(id)).state,'completed')
  assert.deepEqual(f.events,['prose:11','prose:12','prose:13','prose:14','memory:1','prose:14','prose:15','memory:1','prose:16'])
 }finally{release()}
})

test('closing while a resume waits for memory never starts another chapter',async t=>{
 let release,entered
 const gate=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r})
 const f=await fixture(t,{failChapter:14,beforeMemory:async()=>{entered();await gate}}),id=await f.start(6)
 await started
 try{
  const resumed=f.command({action:'resume',jobId:id}),rejected=assert.rejects(resumed,/正在关闭/)
  const closing=f.service.close()
  release();await Promise.all([closing,rejected])
  assert.equal(f.events.filter(e=>e==='prose:14').length,1)
 }finally{release()}
})

test('automatic retries do not create an intermediate memory per failed attempt',async t=>{
 const f=await fixture(t,{failChapter:14,retries:1}),id=await f.start(6),job=await f.settle(id)
 assert.equal(job.state,'completed',job.reason)
 assert.deepEqual(f.events,['prose:11','prose:12','prose:13','prose:14','prose:14','prose:15','memory:1','prose:16'])
})

test('a failed boundary memory pauses before chapter 16; resume retries memory without rewriting adopted chapters',async t=>{
 const f=await fixture(t,{failMemory:true}),id=await f.start(6),paused=await f.settle(id)
 assert.equal(paused.state,'paused');assert.match(paused.reason,/记忆更新/)
 assert.ok(!f.events.includes('prose:16'))
 f.setMemoryFailure(false);await f.command({action:'resume',jobId:id});const completed=await f.settle(id)
 assert.equal(completed.state,'completed',completed.reason)
 assert.equal(f.events.filter(e=>e==='prose:11').length,1)
 assert.deepEqual(f.events.slice(-2),['memory:1','prose:16'])
})

test('a failed background memory stays invalid and can be retried after restarting the application',async t=>{
 const f=await fixture(t,{failMemory:true}),id=await f.start(2)
 assert.equal((await f.settle(id)).state,'completed')
 assert.equal(validateUnitMemory(f.store.getCard('memory-1'),f.state().prose),false)
 f.setMemoryFailure(false);await f.restart()
 await f.command({action:'generate-unit-memory',volume:'volume-01',number:1});await f.settle(id)
 assert.equal(validateUnitMemory(f.store.getCard('memory-1'),f.state().prose),true)
})
