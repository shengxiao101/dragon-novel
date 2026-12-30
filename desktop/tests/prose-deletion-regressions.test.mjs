import {seedTwenty} from './helpers/seed-prose.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository,chapterIdentity} from '../packages/project-store/index.mjs'
import {createWorkflowService} from '../packages/novel-domain/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'
import {createPromptSnapshot} from '../packages/novel-domain/legacy/src/host/unified-prompt-builder.js'

async function fixture(t,options={}){
 const home=mkdtempSync(join(tmpdir(),'dragon-deletion-'))
 let service=await createDesktopService({home,generate:options.generate??async function*(request){yield {text:'重新开始的第十一章正文。',finish_reason:'stop'}}})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'删章续写回归',chapterCount:30}),root=service.rootOf(work.id)
 return {home,work,root,get service(){return service},async restart(){await service.close();service=await createDesktopService({home});return service}}
}

test('deleting a book clears only its chapter deletion metadata',async t=>{
 const f=await fixture(t)
 const other=await f.service.call('library.create',{title:'其他作品',chapterCount:15})
 for(const projectId of [f.work.id,other.id]){
  await f.service.call('chapter.save',{projectId,volume:'volume-01',number:1,text:'待删除章节',expectedVersion:null})
  const input={projectId,mode:'latest',count:1}
  const {preview,bufferHash}=await f.service.call('prose.delete-preview',input)
  await f.service.call('prose.delete',{...input,token:preview.token,bufferHash})
 }
 const projectId=f.work.id,{version}=await f.service.call('library.read',{projectId})
 await f.service.call('library.delete',{projectId,expectedVersion:version})
 const db=new DatabaseSync(join(f.home,'desktop.sqlite'),{readOnly:true})
 try{
  for(const table of ['deleted_chapters','prose_deletion_versions']){
   assert.deepEqual(db.prepare('SELECT project_id FROM '+table).all().map(r=>r.project_id),[other.id])
  }
 }finally{db.close()}
})
test('the generic workflow deletion route also clears desktop editor buffers',async t=>{
 const f=await fixture(t),projectId=f.work.id
 await f.service.call('chapter.save',{projectId,volume:'volume-01',number:11,text:'删除后不能重新出现的草稿',expectedVersion:null})
 const before=await f.service.call('workflow.write',{projectId,requestId:'preview-delete',input:{action:'preview-delete-prose',mode:'latest',count:1}})
 await f.service.call('workflow.write',{projectId,requestId:'delete',input:{action:'delete-prose',mode:'latest',count:1,token:before.preview.token,bufferHash:before.bufferHash}})
 assert.equal((await f.service.call('chapter.read',{projectId,volume:'volume-01',number:11})).text,'')
 await f.restart()
 assert.equal((await f.service.call('chapter.read',{projectId,volume:'volume-01',number:11})).text,'')
})

test('deletion epochs reject an editor save read before a chapter was deleted',async t=>{
 const f=await fixture(t),input={projectId:f.work.id,volume:'volume-01',number:11}
 const stale=await f.service.call('chapter.read',input)
 await f.service.call('chapter.save',{...input,text:'曾经保存的草稿',expectedVersion:null})
 const preview=await f.service.call('prose.delete-preview',{projectId:f.work.id,mode:'latest',count:1})
 await f.service.call('prose.delete',{projectId:f.work.id,mode:'latest',count:1,token:preview.preview.token,bufferHash:preview.bufferHash})
 await assert.rejects(()=>f.service.call('chapter.save',{...input,text:'迟到的旧页面编辑',expectedVersion:stale.version,deletionVersion:stale.deletionVersion??null}),/删除|重新读取/)
 await assert.rejects(()=>f.service.call('workflow.write',{projectId:f.work.id,requestId:'stale-direct-save',input:{action:'save-prose',volume:input.volume,number:11,text:'绕过编辑接口的旧稿',expectedVersion:null}}),/删除|重新读取/)
 const fresh=await f.service.call('chapter.read',input)
 assert.ok(fresh.deletionVersion)
 await f.service.call('chapter.save',{...input,text:'删除后新写的草稿',expectedVersion:fresh.version,deletionVersion:fresh.deletionVersion})
 assert.equal((await f.service.call('chapter.read',input)).text,'删除后新写的草稿')
})

test('a committed domain deletion finishes removing desktop buffers after interruption and restart',async t=>{
 const f=await fixture(t),input={projectId:f.work.id,volume:'volume-01',number:11}
 await f.service.call('chapter.save',{...input,text:'崩溃也不能复活的旧草稿',expectedVersion:null})
 const preview=await f.service.call('prose.delete-preview',{projectId:f.work.id,mode:'latest',count:1})
 const db=new DatabaseSync(join(f.home,'desktop.sqlite'))
 db.exec("CREATE TRIGGER interrupt_delete BEFORE DELETE ON editor_buffers BEGIN SELECT RAISE(ABORT,'模拟桌面草稿清理中断'); END;")
 await assert.rejects(()=>f.service.call('prose.delete',{projectId:f.work.id,mode:'latest',count:1,token:preview.preview.token,bufferHash:preview.bufferHash}),/模拟桌面草稿清理中断/)
 assert.equal(db.prepare('SELECT count(*) AS count FROM prose_deletion_intents').get().count,1)
 assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM prose_deletion_intents').all()),/崩溃也不能复活/)
 db.exec('DROP TRIGGER interrupt_delete');db.close()
 await f.restart()
 const read=await f.service.call('chapter.read',input)
 assert.equal(read.text,'');assert.ok(read.deletionVersion)
 await assert.rejects(()=>f.service.call('export.prose',{projectId:f.work.id,includeDrafts:true}),/没有正文/)
 const check=new DatabaseSync(join(f.home,'desktop.sqlite'))
 try{assert.equal(check.prepare('SELECT count(*) AS count FROM prose_deletion_intents').get().count,0)}finally{check.close()}
})

test('an intent interrupted before domain dispatch preserves the existing desktop draft',async t=>{
 const f=await fixture(t),input={projectId:f.work.id,volume:'volume-01',number:11}
 await f.service.call('chapter.save',{...input,text:'删除尚未执行，必须保留',expectedVersion:null})
 const read=await f.service.call('chapter.read',input),db=new DatabaseSync(join(f.home,'desktop.sqlite'))
 db.prepare('INSERT INTO prose_deletion_intents(project_id,id,previous_id,targets) VALUES(?,?,?,?)').run(f.work.id,'not-dispatched',null,JSON.stringify([{volume:'volume-01',number:11,bufferVersion:read.version}]))
 db.close();await f.restart()
 assert.equal((await f.service.call('chapter.read',input)).text,'删除尚未执行，必须保留')
 assert.equal((await f.service.call('chapter.read',input)).deletionVersion,null)
})


test('deleting chapters 11–20 removes their facts and memory, restores the world clock and permits fresh chapter 11',async t=>{
 const f=await fixture(t),{store,character}=seedTwenty(f),projectId=f.work.id
 const originalCard=readFileSync(store.path(character.sourcePath),'utf8')
 const preview=await f.service.call('prose.delete-preview',{projectId,mode:'latest',count:10})
 assert.deepEqual(preview.preview.ranges.map(r=>[r.from,r.to]),[[11,20]])
 await f.service.call('prose.delete',{projectId,mode:'latest',count:10,token:preview.preview.token,bufferHash:preview.bufferHash})
 assert.equal(readFileSync(store.path(character.sourcePath),'utf8'),originalCard)
 assert.equal(store.getCard('memory-1'),null)
 const world=JSON.parse(readFileSync(store.path('.novel-workshop/worldbook-state.json'),'utf8'))
 assert.equal(world.position,10);assert.equal(world.adoptedRecords.length,10);assert.deepEqual(world.sticky,{retained:{start:8,end:12}})
 const repository=createWorkflowSqliteRepository(f.root)
 try{const state=repository.read();assert.equal(state.prose.length,10);assert.equal(state.facts.length,10);assert.equal(state.jobs[0].sourceSnapshot,undefined);assert.equal(state.jobs[0].proseDeleted,true);assert.deepEqual(repository.readAux('unit-memory-jobs').jobs,[])}finally{repository.close()}
 const workflow=createWorkflowService()
 try{
 const context=workflow.context(f.root,'volume-01',11)
 assert.ok(context.characterStates.find(c=>c.characterId===character.characterId).state.resources.includes('保留的钥匙'))
 assert.ok(!context.characterStates.find(c=>c.characterId===character.characterId).state.resources.includes('应被遗忘的勋章'))
 assert.throws(()=>workflow.write(f.root,{action:'resume',jobId:'old-batch'}),e=>e.code==='PROSE_HISTORY_DELETED')
 }finally{workflow.dispose()}
 const view=await f.service.call('workspace.read',{projectId,query:{kind:'prose',volume:'volume-01'}})
 await f.service.call('workflow.write',{projectId,requestId:'no-review',input:{action:'save-prose-validation',policy:{rounds:0,authorFirst:false},expectedRevision:view.validationPolicy.revision}})
 const started=await f.service.call('workflow.write',{projectId,requestId:'new-eleven',input:{action:'start',kind:'prose',volume:'volume-01',start:11,count:1,targetLength:2500}})
 for(let i=0;i<100;i++){const snapshot=await f.service.call('workflow.inspect',{projectId,query:{jobId:started.job.id,volume:'volume-01',skipPointContext:true}});if(snapshot.job.state!=='running'){assert.equal(snapshot.job.state,'completed',snapshot.job.reason);break}await new Promise(r=>setTimeout(r,20))}
 assert.equal((await f.service.call('chapter.read',{projectId,volume:'volume-01',number:11})).text,'重新开始的第十一章正文。')
 assert.equal(existsSync(store.path(`main/${chapterIdentity('volume-01',20)}.md`)),false)
})

test('rewriting chapter 11 without deletion excludes its completed unit memory from generation and validation',async t=>{
 const requests=[]
 async function* generate(input){
  if(input.kind==='unit-memory'){yield {text:JSON.stringify({content:'根据最新十五章重建的记忆。'}),finish_reason:'stop'};return}
  const snapshot=createPromptSnapshot(input,input.sourceSnapshot)
  requests.push({kind:input.kind,memories:snapshot.sources.memories,prose:snapshot.sources.currentProse.map(p=>p.number)})
  if(input.kind==='prose-validation')yield {text:JSON.stringify({protocol:'prose-validation-v1',inputHash:input.validationInput.inputHash,changed:false,issues:[],changes:[],remaining:[],decisions:[],facts:[]}),finish_reason:'stop'}
  else yield {text:'第十一章重新调查来信的正文。',finish_reason:'stop'}
 }
 const f=await fixture(t,{generate}),{store}=seedTwenty(f),projectId=f.work.id
 assert.equal(store.getCard('memory-1').status,'formal','开始重写前，旧单元记忆确实已完成')
 const view=await f.service.call('workspace.read',{projectId,query:{kind:'prose',volume:'volume-01'}})
 await f.service.call('workflow.write',{projectId,requestId:'rewrite-policy',input:{action:'save-prose-validation',policy:{rounds:1,authorFirst:false},expectedRevision:view.validationPolicy.revision}})
 const start=await f.service.call('workflow.write',{projectId,requestId:'rewrite-eleven',input:{action:'start',kind:'prose',volume:'volume-01',start:11,count:1,targetLength:2500,regenerate:true}})
 let final
 for(let i=0;i<100;i++){final=(await f.service.call('workflow.inspect',{projectId,query:{jobId:start.job.id,volume:'volume-01',skipPointContext:true}})).job;if(final.state!=='running')break;await new Promise(r=>setTimeout(r,20))}
 assert.equal(final.state,'completed',final.reason)
 assert.deepEqual(requests.map(r=>r.kind),['prose','prose-validation'])
 for(const request of requests){assert.deepEqual(request.memories,[]);assert.deepEqual(request.prose,[1,2,3,4,5,6,7,8,9,10])}
 assert.ok(store.getCard('memory-1'),'限定拼接范围不应删除记忆原件')
 const repository=createWorkflowSqliteRepository(f.root)
 try{const state=repository.read();assert.equal(state.prose.length,20);assert.notEqual(state.prose.find(p=>p.number===12).needsReview,true)}finally{repository.close()}
})
