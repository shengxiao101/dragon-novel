import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'

const volume='volume-01'
async function interrupted(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-resumed-key-')),attempts=[]
 const networkFetch=async(url,options)=>{
  const auth=new Headers(options.headers).get('authorization')
  const {messages,model}=JSON.parse(options.body.toString())
  attempts.push({auth,url,messages,model})
  if(auth!=='Bearer updated-test-key')return new Response('{}',{status:401})
  return new Response('data: '+JSON.stringify({choices:[{delta:{content:'守塔人沿着港口查访失踪的航船。'.repeat(20)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
 }
 const service=await createDesktopService({home,networkFetch})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true,maxRetries:4})})
 const {id:projectId}=await service.call('library.create',{title:'中断恢复',chapterCount:30})
 seedTwenty({root:service.rootOf(projectId)})
 const write=input=>service.call('workflow.write',{projectId,input,requestId:crypto.randomUUID()})
 const profile={id:'test-model',name:'test',model:'model-before',baseUrl:'https://mock.invalid/v1',apiKey:'initial-test-key',contextLimit:131072,outputReserve:8192,timeout:60,maxRetries:0,protocol:'chat-completion'}
 const settings=await service.call('settings.save',{revision:0,profile,defaults:{global:profile.id},generalGenerationRules:'任务开始时的规则'})
 await write({action:'save-prose-validation',policy:{rounds:0,autoRetry:0,authorFirst:false},expectedRevision:0})
 const {job:{id:jobId}}=await write({action:'start',kind:'prose',volume,start:21,count:1,targetLength:100})
 async function settled(){
  for(let n=0;n<200;n++){
   const {job}=await service.call('workflow.inspect',{projectId,query:{jobId,skipPointContext:true}})
   if(job.state!=='running')return job
   await new Promise(r=>setTimeout(r,20))
  }
  throw Error('任务未结束')
 }
 const paused=await settled()
 assert.equal(paused.state,'paused',paused.reason)
 assert.equal(attempts.length,1)
 const update=change=>service.call('settings.save',{revision:settings.revision,profile:{...profile,...change},generalGenerationRules:'任务开始后的规则'})
 const resume=async()=>{await write({action:'resume',jobId});return settled()}
 return {attempts,update,resume}
}
test('resume after replacing an expired key uses the new key and keeps the frozen model and prompt',async t=>{
 const {attempts,update,resume}=await interrupted(t)
 await update({apiKey:'updated-test-key',model:'model-after'})
 const result=await resume()
 assert.deepEqual(attempts.map(a=>a.auth),['Bearer initial-test-key','Bearer updated-test-key'])
 assert.equal(result.state,'completed',result.reason)
 assert.equal(attempts[1].model,attempts[0].model)
 assert.deepEqual(attempts[1].messages,attempts[0].messages)
})
test('a resumed task never forwards the replacement provider key to the previous origin',async t=>{
 const {attempts,update,resume}=await interrupted(t)
 await update({apiKey:'updated-test-key',baseUrl:'https://different.invalid/v1'})
 const result=await resume()
 assert.equal(attempts.length,1)
 assert.notEqual(result.state,'completed')
})
test('clearing a provider key prevents dispatch on resume',async t=>{
 const {attempts,update,resume}=await interrupted(t)
 await update({clearKey:true,apiKey:''})
 const result=await resume()
 assert.equal(attempts.length,1)
 assert.notEqual(result.state,'completed')
})
