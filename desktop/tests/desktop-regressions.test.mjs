import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,existsSync,readFileSync,writeFileSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {unzipSync} from 'fflate'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository,chapterIdentity,createWorkflowStore} from '../packages/project-store/index.mjs'
async function fixture(t,options={}){
 const home=mkdtempSync(join(tmpdir(),'dragon-regression-'))
 const service=await createDesktopService({home,...options})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'桌面回归',volumeCount:2,chapterCount:15})
 return {home,service,work}
}
test('write notifications preserve the subscribed volume and phase',async t=>{
 const events=[],{service,work}=await fixture(t,{onEvent:e=>events.push(e)})
 const query={volume:'volume-02',phase:'P1',kind:'preparation'}
 const snapshot=await service.call('workspace.read',{projectId:work.id,query})
 await service.call('workflow.write',{projectId:work.id,requestId:'settings',input:{action:'save-prose-validation',policy:{rounds:0,authorFirst:false},expectedRevision:snapshot.validationPolicy.revision}})
 const last=events.filter(e=>e.type==='workspace').at(-1).data
 assert.equal(last.workflowGate.id,'volume-02')
 assert.deepEqual(last.viewScope,query)
})
test('a backup contains the latest committed chapter while an older SQLite reader holds the WAL open',async t=>{
 const {home,service,work}=await fixture(t)
 const root=service.rootOf(work.id),path='.novel-workshop/workflow-v2/state.sqlite'
 const writer=createWorkflowSqliteRepository(root)
 const reader=new DatabaseSync(join(root,path),{readOnly:true})
 try{
  reader.exec('BEGIN')
  assert.equal(reader.prepare('SELECT COUNT(*) n FROM prose').get().n,0)
  const state=writer.read()
  state.prose=[{id:chapterIdentity('volume-01',1),volume:'volume-01',number:1,text:'最新正文。',version:'latest',adopted:true,sourcePath:'main/first.md'}]
  state.revision++;writer.write(state)
  assert.equal(reader.prepare('SELECT COUNT(*) n FROM prose').get().n,0)
  const destination=join(home,'latest.zip')
  await service.exportProject(work.id,destination)
  const archived=unzipSync(readFileSync(destination))
  const check=join(home,'restored.sqlite')
  writeFileSync(check,archived[path])
  const copy=new DatabaseSync(check,{readOnly:true})
  try{assert.equal(copy.prepare('SELECT version FROM prose WHERE chapter_number=1').get()?.version,'latest')}
  finally{copy.close()}
 }finally{reader.close();writer.close()}
})
test('backup refuses a request whose preparation preview is still pending',async t=>{
 let release,entered
 const started=new Promise(resolve=>{entered=resolve}),gate=new Promise(resolve=>{release=resolve})
 async function* generate(){entered();await gate;yield {diagnostics:{compilationId:'test-preview'}}}
 const {service,home,work}=await fixture(t,{generate})
 const request=service.call('workflow.write',{projectId:work.id,requestId:'preview',input:{action:'preview-task',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
 await started
 try{await assert.rejects(()=>service.exportProject(work.id,join(home,'pending.zip')),/任务|操作|备份/)}finally{release();await request}
})
test('backup refuses destinations within the project before creating output',async t=>{
 const {service,work}=await fixture(t)
 const destination=join(service.rootOf(work.id),'backup.zip')
 await assert.rejects(()=>service.exportProject(work.id,destination),/作品目录/)
 assert.equal(existsSync(destination),false)
})
test('closed services reject further calls and chapter reads validate their bounds',async t=>{
 const {service,work}=await fixture(t)
 for(const number of [0,16,1.5])await assert.rejects(()=>service.call('chapter.read',{projectId:work.id,volume:'volume-01',number}),/范围/)
 await assert.rejects(()=>service.call('chapter.read',{projectId:work.id,volume:'missing',number:1}),/范围/)
 await service.close()
 await assert.rejects(()=>service.call('library.list'),/关闭/)
})
test('backup output failures release maintenance and do not leave unhandled stream errors',async t=>{
 const {service,work,home}=await fixture(t)
 await assert.rejects(()=>service.exportProject(work.id,join(home,'missing','output.zip')),/ENOENT/)
 assert.equal((await service.call('workspace.read',{projectId:work.id})).metadata.id,work.id)
 assert.equal((await service.exportProject(work.id,join(home,'valid.zip'))).ok,true)
})
test('a short generation still publishes its final state after releasing activity',async t=>{
 const events=[]
 async function* generate(){yield {text:'返回格式错误，用于快速结束任务',finish_reason:'stop'}}
 const {service,work}=await fixture(t,{generate,onEvent:e=>events.push(e)})
 await service.call('workflow.write',{projectId:work.id,requestId:'quick',input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
 for(let n=0;n<80;n++){if(events.some(e=>e.type==='workspace'&&e.data.job?.state==='failed'))return;await new Promise(r=>setTimeout(r,25))}
 assert.fail('短任务完成后未推送最终状态')
})
test('excluding drafts exports the adopted version even when a runtime draft shadows it',async t=>{
 const {service,work}=await fixture(t),repository=createWorkflowSqliteRepository(service.rootOf(work.id))
 const id=chapterIdentity('volume-01',1)
 try{const state=repository.read();state.prose=[{id,volume:'volume-01',number:1,text:'已经采纳的正式正文。',version:'formal',adopted:true,sourcePath:'main/first.md'}];state.drafts=[{id,volume:'volume-01',number:1,text:'尚未采纳的修改草稿。',version:'draft',adopted:false}];state.revision++;repository.write(state)}finally{repository.close()}
 const input={projectId:work.id,volume:'volume-01',start:1,end:1}
 assert.match((await service.call('export.prose',input)).text,/已经采纳的正式正文/)
 assert.match((await service.call('export.prose',{...input,includeDrafts:true})).text,/尚未采纳的修改草稿/)
 await service.call('chapter.save',{projectId:work.id,volume:'volume-01',number:1,text:'编辑器中的已保存草稿。',expectedVersion:'draft'})
 assert.match((await service.call('export.prose',input)).text,/已经采纳的正式正文/)
 assert.match((await service.call('export.prose',{...input,includeDrafts:true})).text,/编辑器中的已保存草稿/)
})
test('exports saved chapter names from each volume and keeps chapter numbers for untitled prose',async t=>{
 const {service,work}=await fixture(t),root=service.rootOf(work.id),store=createWorkflowStore(root)
 const volume='volume-01',second='volume-02'
 store.saveChapterCollection({id:'first-volume-chapters',volume,number:1,title:'第一单元章节卡',content:'单元摘要',unitSummary:'单元摘要',chapters:Array.from({length:15},(_,i)=>({number:i+1,title:['灯塔来信','第02章：海港旧事'][i]??`第${i+1}章`,content:'设定内容。'}))})
 store.saveCard({id:'second-volume-first-chapter',type:'chapter',volume:second,number:1,title:'第01章风暴',content:'旧版规划卡。'})
 const repository=createWorkflowSqliteRepository(root)
 try{
  const state=repository.read();state.prose=[volume,second].flatMap(v=>[1,2].map(number=>({id:chapterIdentity(v,number),volume:v,number,text:`${v} 第${number}章原文。\n\n下一段。`,version:`${v}-${number}`,adopted:true,sourcePath:`main/${v}-${number}.md`})))
  state.revision++;repository.write(state)
 }finally{repository.close()}
 const input={projectId:work.id,start:1,end:2}
 const exported=await service.call('export.prose',input)
 const firstFile=await service.call('export.prose',{...input,volume})
 const secondFile=await service.call('export.prose',{...input,volume:second})
 assert.deepEqual(exported.text.match(/^### .+$/gm),['### 第1章 · 灯塔来信','### 第2章 · 海港旧事','### 第1章 · 风暴','### 第2章'])
 assert.notEqual(firstFile.name,secondFile.name)
 assert.ok(exported.text.includes('volume-01 第1章原文。\n\n下一段。'))
 await service.call('chapter.save',{projectId:work.id,volume,number:1,text:'已保存的编辑草稿。',expectedVersion:`${volume}-1`})
 const withDraft=await service.call('export.prose',{...input,volume,includeDrafts:true})
 assert.match(withDraft.text,/### 第1章 · 灯塔来信\n\n已保存的编辑草稿。/)
})
test('workspace lists omit large nested card fields while card reads retain the full document',async t=>{
 const {service,work}=await fixture(t),content='世界设定原文。'.repeat(10000)
 const store=createWorkflowStore(service.rootOf(work.id))
 const card=store.saveCard({id:'large-world',type:'world',scope:'global',title:'大型世界卡',content,customData:{source:content}})
 const collection=store.saveChapterCollection({id:'embedded-plans',volume:'volume-01',number:1,title:'十五章设定',content:'单元摘要',unitSummary:'单元摘要',chapters:Array.from({length:15},(_,i)=>({number:i+1,title:`第${i+1}章`,content:'章节设定原文。'.repeat(1000)}))})
 const view=await service.call('workspace.read',{projectId:work.id})
 assert.ok(JSON.stringify(view).length<20000)
 assert.equal(view.cards.find(c=>c.id===card.id).excerpt,content.slice(0,200))
 assert.equal((await service.call('card.read',{projectId:work.id,cardId:card.id})).content,content)
 assert.equal(view.cards.find(c=>c.id===collection.id).chapters,undefined)
 const detail=await service.call('card.read',{projectId:work.id,cardId:collection.id})
 assert.equal(detail.chapters.length,15);assert.equal(detail.chapters[0].content,'章节设定原文。'.repeat(1000))
})

test('workspace refresh and chapter navigation omit archived prose without removing durable history',async t=>{
 const {service,work}=await fixture(t),root=service.rootOf(work.id),repository=createWorkflowSqliteRepository(root)
 const id=chapterIdentity('volume-01',1),archive='ARCHIVED_PROSE_SENTINEL'.repeat(10000)
 try{
  const state=repository.read();state.prose=[{id,volume:'volume-01',number:1,text:'本章当前正文',version:'current',sourcePath:'main/chapter-1.md',adopted:true,history:[{text:archive,version:'old'}]}]
  state.transactions=[{id:'completed-write',chapterId:id,status:'completed',previousProse:{text:archive,version:'old'}}];state.revision++;repository.write(state)
  const view=await service.call('workspace.read',{projectId:work.id,query:{volume:'volume-01',kind:'prose'}}),chapter=await service.call('chapter.read',{projectId:work.id,volume:'volume-01',number:1})
  assert.equal('transactions'in view,false);assert.equal('history'in chapter,false);assert.equal(chapter.text,'本章当前正文');assert.ok(!JSON.stringify(view).includes('ARCHIVED_PROSE_SENTINEL'))
  const persisted=repository.read();assert.equal(persisted.prose[0].history[0].text,archive);assert.equal(persisted.transactions[0].previousProse.text,archive)
 }finally{repository.close()}
})
