import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,existsSync,mkdirSync,writeFileSync,readFileSync,readdirSync,unlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {loadWorldbook,saveWorldbook} from '../packages/novel-domain/legacy/src/compat/worldbook-import.js'
import {bindWorldbook} from '../packages/novel-domain/legacy/src/host/worldbook-binding.js'
import {assertOwnedDirectory} from '../packages/workflow-runtime/resource-deletion.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'
async function fixture(t){const home=mkdtempSync(join(tmpdir(),'dragon-card-delete-')),service=await createDesktopService({home});t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})});const work=await service.call('library.create',{title:'卡片管理',chapterCount:30});return {home,service,work,root:service.rootOf(work.id),call:(method,input={})=>service.call(method,{projectId:work.id,...input})}}
const command=(f,input)=>f.call('workflow.write',{requestId:crypto.randomUUID(),input})
test('preset and worldbook deletion removes all revisions and all scoped bindings, rejects stale revisions and unsafe paths',async t=>{
 const f=await fixture(t),preset=await f.call('presets.import',{name:'风格.json',text:'{"prompts":[]}'}),book=await f.call('worldbooks.import',{name:'世界.json',text:'{"entries":{"0":{"uid":0,"content":"城堡","key":["城堡"]}}}'})
 await f.call('presets.bind',{scope:'task',taskType:'review',presetId:preset.id});bindWorldbook(f.root,{scope:'volume',key:'volume-01',bookId:book.id});bindWorldbook(f.root,{scope:'character',key:'人物',bookId:book.id})
 await assert.rejects(f.call('presets.delete',{presetId:preset.id,expectedRevision:0}),/版本/)
 assert.equal((await f.call('presets.list')).presets.length,1)
 await f.call('presets.delete',{presetId:preset.id,expectedRevision:1});const presets=await f.call('presets.list');assert.equal(presets.presets.length,0);assert.equal(presets.bindings.project,'');assert.deepEqual(presets.bindings.tasks,{})
 await f.call('worldbooks.delete',{bookId:book.id,expectedRevision:1});const books=await f.call('worldbooks.list');assert.equal(books.books.length,0);assert.deepEqual(books.bindings,[])
 await assert.rejects(f.call('worldbooks.delete',{bookId:'../../..',expectedRevision:0}));assert.throws(()=>assertOwnedDirectory(f.root,f.home));assert.throws(()=>assertOwnedDirectory(f.root,f.root))
})
test('formal deletion checks descendants, removes their originals and derived projections, preserves unrelated cards and prose',async t=>{
 const f=await fixture(t),store=createWorkflowStore(f.root),parent=store.saveCard({type:'world',title:'大陆',content:'大陆设定'}),child=store.saveCard({type:'world',title:'城堡',parentId:parent.id,content:'城堡设定'}),other=store.saveCard({type:'world',title:'海港',content:'海港设定'})
 const book=await f.call('worldbooks.import',{name:'同步.json',text:'{"entries":{"0":{"uid":0,"content":"大陆","key":["大陆"]},"1":{"uid":1,"content":"手写词条","key":[]}}}'})
 const synced=loadWorldbook(f.root,book.id);synced.entries[0].derived={objectPath:parent.sourcePath};saveWorldbook(f.root,synced)
 const preview=await f.call('card.delete-preview',{cardId:parent.id});assert.equal(preview.cards.length,2)
 const edited=store.saveCard({...child,title:'霜月堡',expectedVersion:child.version})
 await assert.rejects(command(f,{action:'delete-card',cardId:parent.id,expectedVersion:parent.version,expectedVersions:preview.expectedVersions,allowDescendants:true,noBackup:true}),/变化|冲突/)
 assert.equal(loadWorldbook(f.root,book.id).entries.length,2);assert.ok(existsSync(store.path(parent.sourcePath)))
 const current=await f.call('card.delete-preview',{cardId:parent.id})
 const beforeRejection=loadWorldbook(f.root,book.id)
 await assert.rejects(command(f,{action:'delete-card',cardId:parent.id,expectedVersion:current.expectedVersions[parent.id],expectedVersions:current.expectedVersions,noBackup:true}),/子节点/)
 assert.deepEqual(loadWorldbook(f.root,book.id).entries.map(e=>e.content),['大陆','手写词条'])
 assert.equal(loadWorldbook(f.root,book.id).revision,beforeRejection.revision)
 assert.ok(store.getCard(parent.id));assert.ok(store.getCard(child.id))
 await command(f,{action:'delete-card',cardId:parent.id,expectedVersion:current.expectedVersions[parent.id],expectedVersions:current.expectedVersions,allowDescendants:true,noBackup:true})
 assert.equal(store.getCard(parent.id),null);assert.equal(store.getCard(edited.id),null);assert.ok(store.getCard(other.id));assert.equal(existsSync(store.path(parent.sourcePath)),false);assert.equal(existsSync(store.path('.novel-workshop/workflow-v2/deleted-cards')),false)
 const latest=loadWorldbook(f.root,book.id);assert.equal(latest.entries.length,1);assert.equal(latest.entries[0].content,'手写词条');const editable=await f.call('worldbooks.edit-read',{bookId:book.id});assert.ok(!editable.text.includes('objectPath'))
})
test('book metadata changes are optimistic; deleting an opened project closes SQLite and persists across restart',async t=>{
 const f=await fixture(t),read=await f.call('library.read');await f.call('workspace.read')
 await f.call('library.update',{title:'新名字',genre:'仙侠',idea:'简介',expectedVersion:read.version})
 await assert.rejects(f.call('library.delete',{expectedVersion:read.version}),/变化/);assert.ok(existsSync(f.root))
 const current=await f.call('library.read');assert.equal(current.title,'新名字');await f.call('library.delete',{expectedVersion:current.version})
 assert.equal(existsSync(f.root),false);assert.deepEqual((await f.service.call('library.list')).works,[])
 await f.service.close();const reopened=await createDesktopService({home:f.home});try{assert.deepEqual((await reopened.call('library.list')).works,[])}finally{await reopened.close()}
})
test('candidate actions preserve stable metadata and other candidates; adopted cards use the formal route',async t=>{
 const f=await fixture(t),repository=createWorkflowSqliteRepository(f.root),state=repository.read(),cards=[{type:'world',title:'城堡',content:'旧正文',key:'castle'},{type:'world',title:'海港',content:'不动此项',key:'port'}]
 state.jobs.push({id:'test-job',kind:'preparation',phase:'P3',volume:'volume-01',state:'completed',chapters:[{number:1,text:'原始模型回复',version:'raw'}],candidates:{cards,plots:[]}});repository.write({...state,revision:state.revision+1});repository.close()
 const first=await f.call('workflow.inspect',{query:{jobId:'test-job',candidateIndex:0}})
 await assert.rejects(f.call('workflow.inspect',{query:{jobId:'test-job',candidateIndex:'__proto__'}}),/序号/)
 await assert.rejects(command(f,{action:'edit-candidate',jobId:'test-job',index:'__proto__',expectedVersion:'irrelevant',card:{title:'不要写入',content:'不要写入'}}),/序号/)
 await command(f,{action:'edit-candidate',jobId:'test-job',index:0,expectedVersion:first.version,card:{...first,title:'霜月城',content:'新正文',key:'恶意改键',type:'direction'}})
 const edited=await f.call('workflow.inspect',{query:{jobId:'test-job',candidateIndex:0}});assert.equal(edited.title,'霜月城');assert.equal(edited.key,'castle');assert.equal(edited.type,'world')
 assert.equal((await f.call('workflow.inspect',{query:{jobId:'test-job',candidateIndex:1}})).content,'不动此项')
 await assert.rejects(command(f,{action:'delete-candidate',jobId:'test-job',index:0,expectedVersion:first.version}),/变化/)
 await command(f,{action:'delete-candidate',jobId:'test-job',index:0,expectedVersion:edited.version});await assert.rejects(f.call('workflow.inspect',{query:{jobId:'test-job',candidateIndex:0}}),/不存在/)
})
test('a card deletion interrupted before the last worldbook write recovers both projections on reopening',async t=>{
 const f=await fixture(t),store=createWorkflowStore(f.root)
 const card=store.saveCard({type:'world',title:'灯塔',content:'灯塔设定'})
 const books=[]
 for(const title of ['港口','海岛']){
  const {id}=await f.call('worldbooks.import',{name:title+'.json',text:JSON.stringify({entries:{0:{uid:0,content:'灯塔',key:['灯塔']},1:{uid:1,content:title,key:[title]}}})})
  const book=loadWorldbook(f.root,id)
  book.entries[0].derived={objectPath:card.sourcePath}
  saveWorldbook(f.root,book)
  books.push({id,title})
 }
 await command(f,{action:'delete-card',cardId:card.id,expectedVersion:card.version,noBackup:true})
 const dir=store.path('.novel-workshop/characters-v3/transactions')
 const transaction=readdirSync(dir).filter(name=>name.endsWith('.json')).map(name=>{
   const file=join(dir,name),record=JSON.parse(readFileSync(file,'utf8'))
   return {file,record}
 }).find(({record})=>record.targets.some(target=>target.path===card.sourcePath&&target.remove))
 // Replay the state after the card and first book were committed, but the
 // last normalized file and completion marker did not reach disk.
 const last=transaction.record.targets.at(-1)
 assert.match(last.path,/worldbooks\/[^/]+\/r003\.json$/)
 unlinkSync(store.path(last.path))
 writeFileSync(transaction.file,JSON.stringify({...transaction.record,status:'pending'}))
 const reopened=createWorkflowStore(f.root)
 assert.equal(reopened.getCard(card.id),null)
 for(const {id,title} of books){
   const current=loadWorldbook(f.root,id)
   assert.equal(current.revision,3)
   assert.deepEqual(current.entries.map(entry=>entry.content),[title])
   assert.equal(current.rawOriginal,loadWorldbook(f.root,id,2).rawOriginal)
 }
 assert.equal(JSON.parse(readFileSync(transaction.file,'utf8')).status,'completed')
})

test('memory deletion leaves all twenty prose chapters intact and does not recreate the memory on subsequent reads',async t=>{
 const f=await fixture(t);seedTwenty(f)
 const before=await f.call('workspace.read'),memory=await f.call('card.read',{cardId:'memory-1'});assert.equal(Object.keys(memory.expectedSourceVersions).length,15)
 const plan=await f.call('card.delete-preview',{cardId:'memory-1'});await command(f,{action:'delete-card',cardId:'memory-1',expectedVersion:plan.expectedVersions['memory-1'],expectedVersions:plan.expectedVersions,noBackup:true})
 for(let i=0;i<3;i++){const snapshot=await f.call('workspace.read');assert.equal(snapshot.cards.some(c=>c.id==='memory-1'),false);assert.equal(snapshot.prose.length,20);assert.deepEqual(snapshot.prose,before.prose);assert.equal(snapshot.memoryStatus.jobs.at(-1).state,'deleted')}
 const store=createWorkflowStore(f.root);assert.equal(existsSync(store.path(memory.sourcePath)),false)
})

test('editing a chapter-collection candidate updates its readable preview without accepting changed chapter numbers',async t=>{
 const f=await fixture(t),repository=createWorkflowSqliteRepository(f.root),state=repository.read(),chapters=Array.from({length:15},(_,i)=>({number:i+1,title:`章节${i+1}`,content:`旧计划${i+1}`}))
 state.jobs.push({id:'chapters-job',kind:'preparation',phase:'P6',volume:'volume-01',state:'completed',chapters:[{number:1,text:'原始回复',version:'raw'}],candidates:{cards:[{type:'chapter-collection',title:'单元章节',number:1,content:'旧摘要',unitSummary:'旧摘要',chapters}],plots:[]}});repository.write({...state,revision:state.revision+1});repository.close()
 const read=()=>f.call('workflow.inspect',{query:{jobId:'chapters-job',candidateIndex:0}}),original=await read(),edited=structuredClone(original);edited.chapters[10].content='第十一章的新计划'
 await command(f,{action:'edit-candidate',jobId:'chapters-job',index:0,expectedVersion:original.version,card:edited});const current=await read();assert.match(current.content,/第十一章的新计划/);assert.equal(current.chapters[9].content,'旧计划10')
 edited.chapters[10].number=999;await assert.rejects(command(f,{action:'edit-candidate',jobId:'chapters-job',index:0,expectedVersion:current.version,card:edited}),/章节号/)
})
