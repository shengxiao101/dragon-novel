import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute,dirname} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {unzipSync} from 'fflate'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createPromptAudit} from '../packages/workflow-runtime/prompt-audit.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {saveCompiledRequest,compiledDiagnostics,compiledWire,loadCompiledRequest} from '../packages/novel-domain/legacy/src/host/compiled-workflow-request.js'
import {CONTEXT_BLOCKS} from '../packages/prompt-compiler/src/host/unified-context-assembler.js'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
const large='原文😀\n'.repeat(15000),wireMessages=[{role:'system',content:'最终合并系统消息'},{role:'user',content:'实际请求的用户消息'}]
function artifact(root){const store=createWorkflowStore(root),blocks=CONTEXT_BLOCKS.map(([id,label],i)=>({id,label,stable:i<9,applicable:i!==4,characterCount:i===2?large.length:i===4?0:4,estimatedTokens:i===2?50000:4,contentHash:`hash:${id}`,sourceIds:i===2?['card-original']:[],sourceVersions:i===2?{'card-original':'version-at-dispatch'}:{},exclusionReasons:i===4?[{message:'本任务不适用'}]:[],messages:i===4?[]:[{role:i===10?'user':'system',content:i===2?large:`区块 ${id}`}]}));return saveCompiledRequest(store,{fingerprint:'frozen',wire:{model:'test-model',messages:wireMessages,temperature:.7,max_tokens:8192,apiKey:'DO-NOT-EXPOSE',thinking:{type:'disabled',api_key:'ALSO-PRIVATE'}},diagnostics:{model:'test-model',parameters:{temperature:.7,max_tokens:8192,apiKey:'PRIVATE'},preset:{revisionId:'frozen-preset-revision',sourceName:'测试预设',revisionNumber:3},compiledContext:{blocks},promptAudit:{estimatedInputTokens:100,outputReserve:8192},worldbookTrace:{activated:1}}})}
function removeOwned(home){const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
async function fixture(t){const home=mkdtempSync(join(tmpdir(),'dragon-audit-'));let calls=0;const generate=async function*(input){calls++;const saved=artifact(input.root);yield {diagnostics:compiledDiagnostics(saved.record,saved.id)};if(!input.preview){yield {requestDispatched:true};yield {text:JSON.stringify({cards:PREPARATION_BLUEPRINTS.P0.slots.map(s=>({slot:s.id,title:s.title,content:'全书创作基线'})),plots:[]}),finish_reason:'stop',usage:{prompt_tokens:100,completion_tokens:200}}}};generate.tracksDispatch=true;const service=await createDesktopService({home,generate}),work=await service.call('library.create',{title:'提示词审计',chapterCount:15});t.after(async()=>{await service.close();removeOwned(home)});return {home,service,root:service.rootOf(work.id),id:work.id,call:(method,input={})=>service.call(method,{projectId:work.id,...input}),calls:()=>calls}}
const write=(f,input)=>f.call('workflow.write',{requestId:crypto.randomUUID(),input})
test('summary exposes eleven ordered blocks without reading any block body or credentials',async t=>{
 const f=await fixture(t),saved=artifact(f.root),summary=await f.call('prompt-audit.read',{view:'summary',compilationId:saved.id})
 assert.deepEqual(summary.blocks.map(b=>b.id),CONTEXT_BLOCKS.map(b=>b[0]));assert.equal(summary.blocks[4].applicable,false);assert.equal(summary.preset.revision,3);assert.equal(summary.preset.id,'frozen-preset-revision')
 assert.ok(!JSON.stringify(summary).includes('原文😀'));assert.ok(!JSON.stringify(summary).includes('PRIVATE'));assert.equal(summary.parameters.max_tokens,8192)
 const blockFile=createWorkflowStore(f.root).path(`.novel-workshop/workflow-v2/compiled-blocks/${saved.record.diagnostics.compiledContext.blocks[2].textId}.json`);writeFileSync(blockFile,'broken')
 assert.equal((await f.call('prompt-audit.read',{view:'summary',compilationId:saved.id})).blocks.length,11)
 await assert.rejects(f.call('prompt-audit.read',{view:'block',compilationId:saved.id,blockId:'global-settings'}),/JSON|提示词原文/)
})
test('block pages preserve exact original text and never include a second merged copy',async t=>{
 const f=await fixture(t),saved=artifact(f.root);let offset=0,all='';do{const p=await f.call('prompt-audit.read',{view:'block',compilationId:saved.id,blockId:'global-settings',offset,limit:24000});assert.equal(p.content,undefined);assert.equal(p.messages[0].content,undefined);assert.equal(p.messages[0].role,'system');assert.ok(p.text.length<=24000);all+=p.text;offset=p.nextOffset}while(offset!==null)
 assert.equal(all,large);assert.equal(f.calls(),0)
 await assert.rejects(f.call('prompt-audit.read',{view:'block',compilationId:saved.id,blockId:'missing'}),/未记录/)
 await assert.rejects(f.call('prompt-audit.read',{view:'block',compilationId:'../../private',blockId:'task'}),/预览标识/)
})
test('final wire reconstructs the persisted message layout and preserves valid token parameters',async t=>{
 const f=await fixture(t),saved=artifact(f.root),wire=await f.call('prompt-audit.read',{view:'wire',compilationId:saved.id})
 assert.equal(wire.messages.length,2);assert.equal(wire.text,wireMessages[0].content);assert.equal(wire.parameters.max_tokens,8192);assert.equal(wire.parameters.apiKey,undefined);assert.equal(wire.parameters.thinking.api_key,undefined)
 assert.equal((await f.call('prompt-audit.read',{view:'wire',compilationId:saved.id,message:1})).text,wireMessages[1].content)
 assert.deepEqual(compiledWire(createWorkflowStore(f.root),loadCompiledRequest(createWorkflowStore(f.root),saved.id)).messages,wireMessages)
})
test('preview and task requests remain distinct, reads never call the model, and source changes mark previews stale',async t=>{
 const f=await fixture(t),store=createWorkflowStore(f.root);for(const slot of PREPARATION_BLUEPRINTS.P0.slots)store.saveCard({id:slot.id,title:slot.title,type:'direction',scope:'global',blueprintSlot:slot.id,content:'全书创作基线'})
 await write(f,{action:'save-prose-validation',expectedRevision:0,policy:{rounds:1,authorFirst:false,preparationAutoReview:false}})
 const input={kind:'preparation',phase:'P1',volume:'volume-01'},preview=(await write(f,{...input,action:'preview-task'})).preview
 const dir=await f.call('prompt-audit.list',{jobId:preview.jobId});assert.equal(dir.items.length,1);assert.equal(dir.items[0].status,'preview');assert.equal(dir.items[0].preview,true)
 assert.equal((await f.call('prompt-audit.preview',{previewId:preview.id})).stale,false)
 const id=dir.items[0].compilationId;await f.call('prompt-audit.read',{view:'summary',compilationId:id});await f.call('prompt-audit.read',{view:'block',compilationId:id,blockId:'task'});assert.equal(f.calls(),1)
 const source=store.getCard(PREPARATION_BLUEPRINTS.P0.slots[0].id);store.saveCard({...source,content:'修改全书创作基线',expectedVersion:source.version})
 assert.equal((await f.call('prompt-audit.preview',{previewId:preview.id})).stale,true)
 const fresh=(await write(f,{...input,action:'preview-task'})).preview,started=await write(f,{...input,action:'start',previewId:fresh.id})
 for(let i=0;i<100;i++){if((await f.call('workflow.inspect',{query:{jobId:started.job.id}})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 const rows=(await f.call('prompt-audit.list',{jobId:started.job.id})).items;assert.equal(rows.length,2);assert.ok(rows.some(r=>r.status==='completed'&&r.dispatched));assert.ok(rows.some(r=>r.preview));assert.equal((await f.call('prompt-audit.preview',{previewId:fresh.id})).consumed,true)
})
test('logical retries sharing a compiled id are retained and same-millisecond pagination loses no rows',async t=>{
 const root=mkdtempSync(join(tmpdir(),'dragon-audit-page-')),db=new DatabaseSync(':memory:');t.after(()=>{db.close();removeOwned(root)});const audit=createPromptAudit({journal:db,rootOf:()=>root})
 for(let i=0;i<5;i++){const r=audit.begin('project',{auditJobId:'job',kind:'prose',number:1});r.chunk({diagnostics:{compilationId:'same'},requestDispatched:true});r.chunk({finish_reason:'stop'});r.end()}
 for(const row of db.prepare('SELECT id,payload FROM prompt_audit').all()){const v=JSON.parse(row.payload);v.startedAt='2026-10-25T00:00:00.000Z';db.prepare('UPDATE prompt_audit SET started_at=?,payload=? WHERE id=?').run(v.startedAt,JSON.stringify(v),row.id)}
 let before,ids=[];do{const page=audit.list({projectId:'project',jobId:'job',limit:2,before});ids.push(...page.items.map(i=>i.id));before=page.next}while(before)
 assert.equal(ids.length,5);assert.equal(new Set(ids).size,5)
 const cancelled=audit.begin('project',{kind:'prose-outline',auditJobId:'job'});cancelled.end(Object.assign(Error('取消'),{code:'ABORT_ERR',name:'AbortError'}));assert.equal(audit.list({projectId:'project'}).items.find(r=>r.stage==='prose-outline').status,'cancelled')
})

test('legacy saved requests only expose a uniquely matched response within the correct stage',t=>{
 const root=mkdtempSync(join(tmpdir(),'dragon-audit-old-result-')),dir=join(root,'.novel-workshop/workflow-v2');mkdirSync(dir,{recursive:true})
 const state=new DatabaseSync(join(dir,'state.sqlite')),journal=new DatabaseSync(':memory:')
 t.after(()=>{state.close();journal.close();removeOwned(root)})
 state.exec('CREATE TABLE job_chapters(job_id TEXT,chapter_number INTEGER,payload TEXT)')
 const step=(compilationId,raw)=>({diagnostics:{compilationId},raw})
 state.prepare('INSERT INTO job_chapters VALUES(?,?,?)').run('job',1,JSON.stringify({
  generation:step('shared','新正文'),validationRounds:[{...step('shared','校验回包'),round:1}],
  previousAttempts:[{generation:step('shared','第一次的旧片段')}]
 }))
 const audit=createPromptAudit({journal,rootOf:()=>root})
 const request=(kind,compilationId,round)=>{
  const original=audit.begin('work',{kind,auditJobId:'job',number:1,validationInput:round?{round}:undefined})
  original.chunk({diagnostics:{compilationId},requestDispatched:true});original.end()
  const id=journal.prepare('SELECT id FROM prompt_audit ORDER BY rowid DESC LIMIT 1').get().id
  return ()=>audit.result({projectId:'work',auditId:id})
 }
 assert.throws(request('prose','shared'),/无法区分/)
 assert.throws(request('prose','missing'),/没有保留/)
 assert.equal(request('prose-validation','shared',1)().text,'校验回包')
})
test('request references survive work backup/import without copying new prompt bodies',async t=>{
 const f=await fixture(t),start=await write(f,{action:'start',kind:'preparation',phase:'P0',volume:'volume-01'});for(let i=0;i<100;i++){if((await f.call('workflow.inspect',{query:{jobId:start.job.id}})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 const zip=join(f.home,'backup.zip');await f.service.exportProject(f.id,zip);const bytes=unzipSync(readFileSync(zip)),restored=mkdtempSync(join(tmpdir(),'dragon-audit-restore-'));t.after(()=>removeOwned(restored))
 for(const [path,data]of Object.entries(bytes)){assert.ok(!path.split(/[\\/]/).includes('..'));const file=join(restored,path);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,data)}
 const imported=await f.service.importProject(restored),items=await f.service.call('prompt-audit.list',{projectId:imported.work?.id??imported.id,jobId:start.job.id});assert.equal(items.items.length,1);assert.ok(!JSON.stringify(items.items).includes('原文😀'))
})

test('backup restores the current bookshelf genre and remains compatible with older manifests',async t=>{
 const f=await fixture(t),work=await f.call('library.read')
 await f.call('library.update',{expectedVersion:work.version,title:work.title,idea:'更新后的简介',genre:'科幻'})
 const zip=join(f.home,'genre.zip');await f.service.exportProject(f.id,zip)
 const extracted=mkdtempSync(join(tmpdir(),'dragon-genre-backup-'));t.after(()=>removeOwned(extracted))
 for(const [path,data] of Object.entries(unzipSync(readFileSync(zip)))){const file=join(extracted,path);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,data)}
 const restored=await f.service.importProject(extracted)
 assert.equal(restored.genre,'科幻');assert.equal(restored.idea,'更新后的简介')
 const manifestPath=join(extracted,'.dragon-archive.json'),manifest=JSON.parse(readFileSync(manifestPath,'utf8'))
 delete manifest.workGenre;writeFileSync(manifestPath,JSON.stringify(manifest))
 const legacy=await f.service.importProject(extracted)
 assert.equal(legacy.genre,'导入作品');assert.equal(legacy.title,work.title)
})

test('directory imports retain readable task prompt references when the external desktop journal is absent',async t=>{
 const f=await fixture(t),start=await write(f,{action:'start',kind:'preparation',phase:'P0',volume:'volume-01'})
 for(let i=0;i<150;i++){if((await f.call('workflow.inspect',{query:{jobId:start.job.id}})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 const previous=(await f.call('prompt-audit.list',{jobId:start.job.id})).items;assert.equal(previous.length,1);await f.service.close()
 const home=mkdtempSync(join(tmpdir(),'dragon-audit-directory-')),service=await createDesktopService({home,generate:async function*(input){const saved=artifact(input.root);yield {diagnostics:compiledDiagnostics(saved.record,saved.id),requestDispatched:true};yield {text:JSON.stringify({cards:PREPARATION_BLUEPRINTS.P0.slots.map(s=>({slot:s.id,title:s.title,content:'全书创作基线'})),plots:[]}),finish_reason:'stop'}}});t.after(async()=>{await service.close();removeOwned(home)})
 const imported=await service.importProject(f.root),projectId=imported.id,rows=(await service.call('prompt-audit.list',{projectId,jobId:start.job.id})).items
 assert.equal(rows.length,1);assert.equal(rows[0].compilationId,previous[0].compilationId);assert.equal(rows[0].recovered,true)
 const summary=await service.call('prompt-audit.read',{projectId,view:'summary',compilationId:rows[0].compilationId});assert.equal(summary.blocks.length,11)
 assert.equal((await service.call('prompt-audit.read',{projectId,view:'wire',compilationId:rows[0].compilationId})).text,wireMessages[0].content)
 const repo=createWorkflowSqliteRepository(service.rootOf(projectId));try{const state=repo.read(),job=state.jobs.find(j=>j.id===start.job.id);job.state='failed';job.chapters[0].generated=false;job.chapters[0].state='incomplete';state.revision++;repo.write(state)}finally{repo.close()}
 await service.call('workflow.write',{projectId,requestId:crypto.randomUUID(),input:{action:'resume',jobId:start.job.id}})
 for(let i=0;i<150;i++){if((await service.call('workflow.inspect',{projectId,query:{jobId:start.job.id}})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 const later=(await service.call('prompt-audit.list',{projectId,jobId:start.job.id})).items;assert.equal(later.length,2);assert.equal(later.filter(r=>r.recovered).length,1);assert.equal(later.filter(r=>!r.recovered).length,1)
})

test('legacy projection retains separate rounds and attempts without chapter text and supports paging',t=>{
 const root=mkdtempSync(join(tmpdir(),'dragon-audit-legacy-')),dir=join(root,'.novel-workshop/workflow-v2');mkdirSync(dir,{recursive:true});const state=new DatabaseSync(join(dir,'state.sqlite')),journal=new DatabaseSync(':memory:');t.after(()=>{journal.close();removeOwned(root)})
 state.exec('CREATE TABLE jobs(id TEXT PRIMARY KEY,payload TEXT); CREATE TABLE job_chapters(job_id TEXT,payload TEXT)')
 const diagnostics={compilationId:'same'},generation={diagnostics,text:large,status:'completed'},rounds=[{diagnostics,round:1,text:large},{diagnostics,round:2,text:large}]
 state.prepare('INSERT INTO jobs VALUES(?,?)').run('job',JSON.stringify({kind:'prose',volume:'volume-01',state:'completed',startedAt:'2026-10-25T00:00:00Z'}))
 state.prepare('INSERT INTO job_chapters VALUES(?,?)').run('job',JSON.stringify({number:1,text:large,generation,validationRounds:rounds,outlineRequests:[{text:large}],previousAttempts:[{generation,validationRounds:rounds}]}));state.close()
 const audit=createPromptAudit({journal,rootOf:()=>root});let before,rows=[];do{const page=audit.list({projectId:'work',jobId:'job',limit:2,before});assert.ok(page.items.length<=2);rows.push(...page.items);before=page.next}while(before)
 assert.equal(rows.length,7);assert.equal(new Set(rows.map(r=>r.id)).size,7);assert.equal(rows.filter(r=>r.round===2).length,2);assert.ok(!JSON.stringify(rows).includes('原文😀'));assert.equal(rows.find(r=>r.stage==='prose-outline').compilationId,null)
 assert.throws(()=>audit.list({projectId:'work',before:'{}'}),/分页标识/)
})

test('importing a task without journal tracking keeps its checkpoint projection singular',async t=>{
 const f=await fixture(t),start=await write(f,{action:'start',kind:'preparation',phase:'P0',volume:'volume-01'})
 for(let i=0;i<150;i++){if((await f.call('workflow.inspect',{query:{jobId:start.job.id}})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 const repo=createWorkflowSqliteRepository(f.root);try{const state=repo.read();delete state.jobs.find(j=>j.id===start.job.id).auditTrackingVersion;state.revision++;repo.write(state)}finally{repo.close()}
 await f.service.close();const home=mkdtempSync(join(tmpdir(),'dragon-audit-untracked-')),service=await createDesktopService({home});t.after(async()=>{await service.close();removeOwned(home)})
 const imported=await service.importProject(f.root),rows=(await service.call('prompt-audit.list',{projectId:imported.id,jobId:start.job.id})).items;assert.equal(rows.length,1);assert.equal(rows[0].legacy,true);assert.equal(rows[0].recovered,undefined)
})

test('a restored work can be edited and imported as a directory without replaying consumed archive metadata',async t=>{
 const f=await fixture(t),start=await write(f,{action:'start',kind:'preparation',phase:'P0',volume:'volume-01'})
 for(let i=0;i<150;i++){if((await f.call('workflow.inspect',{query:{jobId:start.job.id}})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 const zip=join(f.home,'archive.zip');await f.service.exportProject(f.id,zip);const extracted=mkdtempSync(join(tmpdir(),'dragon-consumed-archive-'));t.after(()=>removeOwned(extracted))
 for(const [path,data]of Object.entries(unzipSync(readFileSync(zip)))){const file=join(extracted,path);mkdirSync(dirname(file),{recursive:true});writeFileSync(file,data)}
 const restored=await f.service.importProject(extracted),restoredRoot=f.service.rootOf(restored.id),store=createWorkflowStore(restoredRoot),card=store.getCard('work-creation-origin');store.saveCard({...card,content:'恢复后编辑过的作者意图。',expectedVersion:card.version})
 const home=mkdtempSync(join(tmpdir(),'dragon-reimport-')),service=await createDesktopService({home});t.after(async()=>{await service.close();removeOwned(home)})
 const imported=await service.importProject(restoredRoot);assert.match(createWorkflowStore(service.rootOf(imported.id)).getCard(card.id).content,/恢复后编辑/)
 for(const name of ['.dragon-archive.json','.dragon-editor-buffers.json','.dragon-prompt-audit.json']){assert.equal(existsSync(join(restoredRoot,name)),false);assert.equal(existsSync(join(extracted,name)),true)}
 const rows=(await service.call('prompt-audit.list',{projectId:imported.id,jobId:start.job.id})).items;assert.equal(rows.length,1);assert.equal(rows[0].recovered,true)
})
