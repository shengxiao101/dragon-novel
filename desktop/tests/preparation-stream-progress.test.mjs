import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'

test('preparation preserves its first scheduled text before the provider sends another event',async()=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-preparation-progress-'));let service,enter,release,jobId,work
 const entered=new Promise(r=>{enter=r}),gate=new Promise(r=>{release=r}),text='已接收但尚未结束的设定候选片段。'
 async function* generate(){yield {diagnostics:{compilationId:'local-progress'}};yield {text};enter();await gate;yield {finish_reason:'stop'}}
 try{
  service=await createDesktopService({home,generate});work=await service.call('library.create',{title:'设定流进度验收',chapterCount:15})
  const result=await service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}});jobId=result.job.id
  await entered;const inspected=await service.call('workflow.inspect',{projectId:work.id,query:{jobId,skipPointContext:true}})
  assert.equal(inspected.job.chapters[0].text,text);assert.equal(inspected.job.state,'running')
 }finally{
  if(jobId)await service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input:{action:'stop',jobId}})
  release();await service?.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
 }
})

test('P6 preserves its first scheduled unit fragment while the provider is stalled',async()=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-p6-progress-'));let service,enter,release,jobId,work
 const realNow=Date.now
 const entered=new Promise(r=>{enter=r}),gate=new Promise(r=>{release=r}),text='已接收的单元章节片段，尚未完成。'
 async function* generate(){yield {diagnostics:{compilationId:'local-p6-progress'}};yield {text};enter();await gate;yield {finish_reason:'stop'}}
 try{
  service=await createDesktopService({home,generate});work=await service.call('library.create',{title:'单元卡流进度验收',chapterCount:30});seedTwenty({root:service.rootOf(work.id)})
  const frozenNow=realNow();Date.now=()=>frozenNow
  const result=await service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input:{action:'start',kind:'preparation',phase:'P6',volume:'volume-01'}});jobId=result.job.id
  await entered;const inspected=await service.call('workflow.inspect',{projectId:work.id,query:{jobId,skipPointContext:true}})
  assert.equal(inspected.job.chapters[0].partialUnits?.[1]?.text,text);assert.equal(inspected.job.state,'running')
 }finally{
  Date.now=realNow
  if(jobId)await service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input:{action:'stop',jobId}})
  release();await service?.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
 }
})
