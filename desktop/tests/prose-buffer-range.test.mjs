import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'

const volume='volume-01'
async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-buffer-range-'))
 let requests=0
 const service=await createDesktopService({home,generate:async function*(){requests++;yield{text:'灯塔边的守卫发现了一封古怪的来信。'.repeat(40),finish_reason:'stop'}}})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true,maxRetries:5})})
 const {id:projectId}=await service.call('library.create',{title:'连续创作草稿测试',chapterCount:30})
 const root=service.rootOf(projectId)
 const call=(method,args)=>service.call(method,{projectId,volume,...args})
 const write=input=>call('workflow.write',{input,requestId:crypto.randomUUID()})
 const result=await call('chapter.save',{number:22,text:'这是作者亲自保存的第二十二章草稿。',expectedVersion:null})
 assert.equal(result.buffer,true)
 seedTwenty({root})
 const read=()=>call('chapter.read',{number:22})
 assert.equal((await read()).buffer,true)
 return {root,read,write,call,requests:()=>requests}
}
test('a later editor buffer survives starting a batch before it',async t=>{
 const f=await fixture(t)
 await assert.rejects(f.write({action:'start',kind:'prose',volume,start:21,count:2,targetLength:100}),/22.*草稿/)
 assert.equal(f.requests(),0)
 assert.equal((await f.read()).text,'这是作者亲自保存的第二十二章草稿。')
 const draft=await f.read()
 const saved=await f.call('chapter.save',{number:22,text:draft.text,expectedVersion:draft.version})
 assert.equal(saved.buffer,false)
 const started=await f.write({action:'start',kind:'prose',volume,start:21,count:2,targetLength:100})
 assert.deepEqual(started.job.chapters.map(c=>c.number),[21,22])
})
test('resume checks pending chapters only, and unrelated drafts do not block a new task',async t=>{
 const f=await fixture(t)
 const repo=createWorkflowSqliteRepository(f.root)
 try{
  const state=repo.read()
  state.jobs.unshift({id:'paused-batch',kind:'prose',state:'paused',volume,chapters:[{number:21,adopted:true},{number:22,state:'pending'}]})
  state.revision++
  repo.write(state)
 }finally{repo.close()}
 await assert.rejects(f.write({action:'resume',jobId:'paused-batch'}),/22.*草稿/)
 assert.equal(f.requests(),0)
 const started=await f.write({action:'start',kind:'prose',volume,start:21,count:1,targetLength:100})
 assert.equal(started.job.chapters[0].number,21)
 assert.equal((await f.read()).buffer,true)
})
