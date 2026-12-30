import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository,chapterIdentity} from '../packages/project-store/index.mjs'

async function fixture(t,options={}){
 const home=mkdtempSync(join(tmpdir(),'dragon-lifecycle-')),service=await createDesktopService({home,...options})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'生命周期回归',chapterCount:15})
 return {home,service,work}
}
test('invalid workspace requests never leave a timer that can crash the engine',async t=>{
 const {service}=await fixture(t),timers=[],original=globalThis.setInterval
 globalThis.setInterval=(...args)=>{const timer=original(...args);timers.push(timer);return timer}
 try{await assert.rejects(()=>service.call('workspace.read',{projectId:'missing'}),/不存在/)}finally{globalThis.setInterval=original;for(const timer of timers)clearInterval(timer)}
 assert.equal(timers.length,0,'无效作品仍创建了后台定时器')
})
test('workspace subscriptions do not read or publish while a backup is running',async t=>{
 const ticks=[],events=[],original=globalThis.setInterval
 globalThis.setInterval=(callback,...args)=>{ticks.push(callback);return original(callback,...args)}
 let fixtureData
 try{fixtureData=await fixture(t,{onEvent:e=>events.push(e)})}finally{globalThis.setInterval=original}
 const {home,service,work}=fixtureData
 const backup=service.exportProject(work.id,join(home,'snapshot.zip'))
 try{ticks[0]();assert.equal(events.length,0,'备份期间后台仍读取并推送作品状态')}finally{await backup}
})
test('application close waits for a backup that is already writing',async t=>{
 const {home,service,work}=await fixture(t)
 const backup=service.exportProject(work.id,join(home,'closing.zip'))
 await Promise.all([backup,service.close()])
 assert.ok(readFileSync(join(home,'closing.zip')).length>0)
})
test('a pending preview is reported as active when deciding whether to quit',async t=>{
 let release,entered
 const started=new Promise(r=>{entered=r}),gate=new Promise(r=>{release=r})
 async function* generate(){entered();await gate;yield {diagnostics:{compilationId:'preview'}}}
 const {service,work}=await fixture(t,{generate})
 const request=service.call('workflow.write',{projectId:work.id,requestId:'preview',input:{action:'preview-task',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
 await started
 try{assert.ok(service.activeCount()>0,'准备中的预览被误报为空闲')}finally{release();await request}
})
test('one damaged project cannot prevent opening the rest of the library',async t=>{
 const {home,service,work}=await fixture(t),healthy=await service.call('library.create',{title:'完好作品',chapterCount:15})
 const marker=join(service.rootOf(work.id),'.novel-workshop/workflow-v2/storage.json')
 await service.close();writeFileSync(marker,'{damaged')
 const moduleUrl=new URL('../packages/workflow-runtime/service.mjs',import.meta.url).href
 const code=`import {createDesktopService} from ${JSON.stringify(moduleUrl)};let service;try{service=await createDesktopService({home:${JSON.stringify(home)}});const list=await service.call('library.list');const good=await service.call('workspace.read',{projectId:${JSON.stringify(healthy.id)}});let blocked=false;try{await service.call('workspace.read',{projectId:${JSON.stringify(work.id)}})}catch{blocked=true}console.log(JSON.stringify({unavailable:list.works.find(w=>w.id===${JSON.stringify(work.id)}).unavailable,healthy:good.metadata.id,blocked}));await service.close()}catch(error){console.error(error.message);process.exitCode=2}`
 const child=spawnSync(process.execPath,['--input-type=module','--eval',code],{encoding:'utf8',timeout:15000})
 assert.equal(child.status,0,child.stderr)
 assert.deepEqual(JSON.parse(child.stdout.trim()),{unavailable:true,healthy:healthy.id,blocked:true})
 assert.equal(readFileSync(marker,'utf8'),'{damaged','损坏原件不能被静默重建')
})
test('legacy refusal responses cannot be exported as chapter prose',async t=>{
 const {service,work}=await fixture(t),repository=createWorkflowSqliteRepository(service.rootOf(work.id))
 try{const state=repository.read();state.prose=[{id:chapterIdentity('volume-01',1),volume:'volume-01',number:1,text:'我无法为你撰写这一章节。',version:'legacy-refusal',adopted:true}];state.revision++;repository.write(state)}finally{repository.close()}
 for(const includeDrafts of [false,true])await assert.rejects(()=>service.call('export.prose',{projectId:work.id,volume:'volume-01',start:1,end:1,includeDrafts}),/没有.*正文|拒绝/)
})
test('a rejected workspace query cannot poison later successful write notifications',async t=>{
 const events=[],{service,work}=await fixture(t,{onEvent:e=>events.push(e)})
 const state=await service.call('workspace.read',{projectId:work.id,query:{volume:'volume-01'}})
 await assert.rejects(()=>service.call('workspace.read',{projectId:work.id,query:{volume:'missing-volume'}}))
 const result=await service.call('workflow.write',{projectId:work.id,requestId:'valid-write',input:{action:'save-prose-validation',policy:{rounds:0,authorFirst:false},expectedRevision:state.validationPolicy.revision}})
 assert.equal(result.ok,true)
 assert.equal(events.filter(e=>e.type==='workspace').at(-1).data.viewScope.volume,'volume-01')
})
test('a failed event consumer cannot turn a committed command into a failed operation',async t=>{
 const {service,work}=await fixture(t,{onEvent:()=>{throw Error('测试界面已断开')}})
 const state=await service.call('workspace.read',{projectId:work.id})
 const command={projectId:work.id,requestId:'committed',input:{action:'save-prose-validation',policy:{rounds:0,authorFirst:false},expectedRevision:state.validationPolicy.revision}}
 assert.equal((await service.call('workflow.write',command)).ok,true)
 assert.equal((await service.call('workflow.write',command)).ok,true)
 assert.equal((await service.call('workspace.read',{projectId:work.id})).validationPolicy.rounds,0)
})
test('critical credential saves finish before shutdown even if the task cancellation deadline passes',async t=>{
 let release,entered
 const gate=new Promise(r=>{release=r}),started=new Promise(r=>{entered=r})
 const credentials={async describe(){return {configured:true,writable:true}},async resolve(){return {value:'test-key'}},async set(){entered();await gate;return {ok:true}},async unset(){return {ok:true}}}
 const {service}=await fixture(t,{credentials})
 const pending=service.call('settings.save',{revision:0,profile:{id:'test',name:'测试',model:'test',apiKey:'test-key',baseUrl:'http://127.0.0.1:9/v1',contextLimit:32768,outputReserve:4096,timeout:30,maxRetries:0},defaults:{global:'test'}})
 await started
 const original=Date.now;let ticks=0,settled=false,closing
 Date.now=()=>original()+(ticks++?10000:0)
 try{closing=service.close();closing.then(()=>{settled=true});await new Promise(r=>setImmediate(r));assert.equal(settled,false,'密钥尚未提交时服务已经关闭，桌面进程会终止这次保存')}finally{Date.now=original;release();await Promise.all([pending,closing])}
})
