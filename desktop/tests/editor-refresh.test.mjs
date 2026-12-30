import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository,chapterIdentity} from '../packages/project-store/index.mjs'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'

async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-editor-refresh-')),service=await createDesktopService({home})
 const work=await service.call('library.create',{title:'自动读取最新版',chapterCount:15}),input={projectId:work.id,volume:'volume-01',number:1}
 const repository=createWorkflowSqliteRepository(service.rootOf(work.id)),db=new DatabaseSync(join(home,'desktop.sqlite'))
 t.after(async()=>{await service.close();repository.close();db.close();rmSync(home,{recursive:true,force:true})})
 return {service,input,repository,db,async read(){return service.call('chapter.read',input)},async save(text,expectedVersion,extra={}){return service.call('chapter.save',{...input,text,expectedVersion,...extra})},changeFormal(){const state=repository.read(),text='模型已采纳的最新版。',raw='---\nstatus: committed\n---\n'+text,sourcePath='main/latest.md';mkdirSync(join(service.rootOf(work.id),'main'),{recursive:true});writeFileSync(join(service.rootOf(work.id),sourcePath),raw);state.prose=[{id:chapterIdentity('volume-01',1),volume:'volume-01',number:1,text,version:'latest-formal',adopted:true,sourcePath,fileHash:sha256Text(raw)}];state.revision++;repository.write(state)}}
}

test('an editor save conflict returns the latest chapter without overwriting or copying either version',async t=>{
 const f=await fixture(t)
 await f.save('第一版草稿。',null);const first=await f.read()
 await f.save('另一窗口的最新草稿。',first.version);const latest=await f.read()
 const result=await f.save('迟到的旧编辑。',first.version,{reloadOnConflict:true})
 assert.equal(result.reloaded,true);assert.equal(result.chapter.text,latest.text);assert.equal(result.chapter.version,latest.version)
 assert.equal((await f.read()).text,'另一窗口的最新草稿。')
 const buffers=f.db.prepare('SELECT text FROM editor_buffers').all()
 assert.deepEqual(buffers.map(b=>b.text),['另一窗口的最新草稿。'])
 assert.equal(f.db.prepare('SELECT count(*) AS count FROM commands').get().count,0,'冲突文本不应写入命令历史')
})

for(const entry of ['chapter.read','workspace.read'])test(`${entry} discards an obsolete saved buffer when formal prose has changed`,async t=>{
 const f=await fixture(t)
 await f.save('基于旧原文的编辑缓冲。',null);f.changeFormal()
 const response=await f.service.call(entry,entry==='chapter.read'?f.input:{projectId:f.input.projectId,query:{volume:'volume-01',skipPointContext:true}})
 assert.equal(entry==='chapter.read'?response.version:response.prose.find(p=>p.number===1).version,'latest-formal')
 assert.equal(f.db.prepare('SELECT count(*) AS count FROM editor_buffers').get().count,0,'失效缓冲仍留在频繁读取路径')
 assert.equal((await f.read()).text,'模型已采纳的最新版。')
 assert.deepEqual(f.repository.read().bufferHistory??[],[],'不应建立恢复副本')
})

test('a conflicted save against a newly adopted formal chapter automatically reloads and the next save works',async t=>{
 const f=await fixture(t)
 await f.save('待淘汰的编辑缓冲。',null);const old=await f.read();f.changeFormal()
 const result=await f.save('过期页面的内容。',old.version,{reloadOnConflict:true})
 assert.equal(result.reloaded,true);assert.equal(result.chapter.text,'模型已采纳的最新版。')
 const next=await f.save('基于最新版的新编辑。',result.chapter.version)
 assert.equal(next.reloaded,undefined);assert.equal((await f.read()).text,'基于最新版的新编辑。')
})

test('a stale save after deletion reloads the empty chapter without resurrecting text',async t=>{
 const f=await fixture(t)
 await f.save('即将删除的正文。',null);const old=await f.read()
 const preview=await f.service.call('prose.delete-preview',{projectId:f.input.projectId,mode:'latest',count:1})
 await f.service.call('prose.delete',{projectId:f.input.projectId,mode:'latest',count:1,token:preview.preview.token,bufferHash:preview.bufferHash})
 const result=await f.save('删除前旧页面中的文字。',old.version,{deletionVersion:old.deletionVersion,reloadOnConflict:true})
 assert.equal(result.reloaded,true);assert.equal(result.chapter.text,'');assert.ok(result.chapter.deletionVersion)
 assert.equal(f.db.prepare('SELECT count(*) AS count FROM editor_buffers').get().count,0)
})

test('export never prefers a stale desktop buffer over newly adopted prose before a page refresh',async t=>{
 const f=await fixture(t);await f.save('OLD_BUFFER：过时的草稿。',null);f.changeFormal()
 f.db.prepare('INSERT OR REPLACE INTO editor_buffers(project_id,volume,number,text,version,base_version) VALUES(?,?,?,?,?,?)').run(f.input.projectId,f.input.volume,1,'OLD_BUFFER：过时的草稿。','old-buffer',null)
 const exported=await f.service.call('export.prose',{...f.input,start:1,end:1,includeDrafts:true});assert.match(exported.text,/模型已采纳的最新版/);assert.doesNotMatch(exported.text,/OLD_BUFFER/)
 assert.equal(f.db.prepare('SELECT count(*) AS count FROM editor_buffers').get().count,0);assert.deepEqual(f.repository.read().bufferHistory??[],[])
})

test('export follows the editor source version when a saved domain draft shadows formal prose',async t=>{
 const f=await fixture(t);f.changeFormal();const state=f.repository.read();state.drafts=[{id:chapterIdentity(f.input.volume,1),volume:f.input.volume,number:1,text:'保留的领域草稿。',version:'domain-draft'}];state.revision++;f.repository.write(state)
 f.db.prepare('INSERT OR REPLACE INTO editor_buffers(project_id,volume,number,text,version,base_version) VALUES(?,?,?,?,?,?)').run(f.input.projectId,f.input.volume,1,'VALID_BUFFER：基于当前草稿的新编辑。','valid-buffer','domain-draft')
 const formal=await f.service.call('export.prose',{...f.input,start:1,end:1,includeDrafts:false});assert.match(formal.text,/模型已采纳的最新版/)
 const draft=await f.service.call('export.prose',{...f.input,start:1,end:1,includeDrafts:true});assert.match(draft.text,/VALID_BUFFER/);assert.doesNotMatch(draft.text,/保留的领域草稿/);assert.equal(f.db.prepare('SELECT count(*) AS count FROM editor_buffers').get().count,1)
 f.db.prepare('UPDATE editor_buffers SET base_version=? WHERE project_id=?').run('latest-formal',f.input.projectId)
 const refreshed=await f.service.call('export.prose',{...f.input,start:1,end:1,includeDrafts:true});assert.match(refreshed.text,/保留的领域草稿/);assert.doesNotMatch(refreshed.text,/VALID_BUFFER/);assert.equal(f.db.prepare('SELECT count(*) AS count FROM editor_buffers').get().count,0)
})
