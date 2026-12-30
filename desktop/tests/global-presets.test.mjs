import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,mkdirSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {unzipSync} from 'fflate'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'

const text=content=>JSON.stringify({prompts:[{identifier:'main',role:'system',content}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true}]}]})
async function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'dragon-global-'))
  let service=await createDesktopService({home})
  t.after(async()=>{await service.close();rmSync(home,{force:true,recursive:true,maxRetries:4})})
  const book=async title=>(await service.call('library.create',{title,chapterCount:15})).id
  const a=await book('甲'),b=await book('乙')
  const call=(method,args)=>service.call('presets.'+method,args)
  const list=projectId=>call('list',{projectId})
  const bind=(projectId,presetId,revision,taskType)=>call('bind',{projectId,presetId,revision,scope:taskType?'task':'project',taskType})
  return {home,a,b,call,list,bind,get service(){return service},restart:async()=>{await service.close();service=await createDesktopService({home})}}
}
test('global import, independent slots, follow, pin, copy and persistence across restart',async t=>{
 const f=await fixture(t),{a,b,call,list,bind}=f
 const {id}=await call('import',{name:'风格.json',text:text('one')})
 assert.equal((await list(a)).presets[0].id,id)
 assert.equal((await list(b)).bindings.project,'')
 await bind(a,id);await bind(a,id,1,'setting');await bind(b,id,1,'prose')
 await call('save',{presetId:id,expectedRevision:1,text:text('two')})
 await f.restart()
 const first=await list(a),second=await list(b)
 assert.equal(first.presets[0].projects.length,2)
 assert.equal(first.effective.setting.revision,1)
 assert.equal(first.effective.prose.revision,2)
 assert.equal(second.effective.project.presetId,'')
 assert.equal(second.effective.review.inheritedFrom,'prose')
 assert.equal(second.effective.review.revision,1)
 assert.equal((await call('import',{name:'风格.json',text:text('two')})).id,id)
 await assert.rejects(bind(b,id,9),/版本/)
 await assert.rejects(bind(a,id,null,'xxx'),/用途/)
 const copy=await call('copy',{presetId:id,revision:1})
 assert.notEqual(copy.id,id)
 assert.equal(await call('export',{presetId:copy.id}),text('one'))
 await call('save',{presetId:copy.id,expectedRevision:1,text:text('copy')})
 assert.equal(await call('export',{presetId:id}),text('two'))
 await bind(b,copy.id);assert.equal((await list(b)).effective.review.presetId,copy.id)
 await bind(b,'');await bind(b,id,null,'prose')
 assert.equal((await list(b)).effective.review.revision,2)
 const sameName=await call('import',{name:'风格.json',text:text('different')})
 assert.notEqual(sameName.id,id);assert.notEqual(sameName.sourceName,'风格.json')
 assert.ok(!existsSync(join(f.service.rootOf(a),'.novel-workshop','presets')))
})
test('global deletion checks affected projects and clears all slots, deleting a book leaves the preset',async t=>{
 const {a,b,service,call,bind,list}=await fixture(t)
 const {id}=await call('import',{projectId:a,name:'风格',text:text('one')})
 await bind(b,id,1,'review')
 await assert.rejects(call('delete',{presetId:id,expectedRevision:1,expectedProjects:[a]}),/绑定/)
 const work=await service.call('library.read',{projectId:a})
 await service.call('library.delete',{projectId:a,expectedVersion:work.version})
 assert.deepEqual((await list(b)).presets[0].projects.map(p=>p.id),[b])
 await bind(b,id);await call('delete',{presetId:id,expectedRevision:1,expectedProjects:[b]})
 const after=await list(b)
 assert.equal(after.presets.length,0);assert.deepEqual(after.bindings,{project:'',tasks:{},pins:{}})
})
test('backup includes only selected revisions; restore deduplicates and never advances an existing global preset',async t=>{
 const {home,a,service,call,bind,list}=await fixture(t)
 const {id}=await call('import',{projectId:a,name:'风格.json',text:text('one')})
 await call('import',{name:'其他',text:text('unrelated')})
 await call('save',{presetId:id,expectedRevision:1,text:text('two')})
 await call('save',{presetId:id,expectedRevision:2,text:text('three')})
 await bind(a,id,1,'setting');await bind(a,id,1,'prose')
 const archive=join(home,'book.zip')
 await service.exportProject(a,archive)
 const files=unzipSync(readFileSync(archive))
 const data=JSON.parse(Buffer.from(files['.dragon-presets.json']))
 assert.deepEqual(data.records.map(r=>r.revision).sort(),[1,3])
 assert.equal(data.slots.length,3)
 const dir=mkdtempSync(join(tmpdir(),'dragon-restore-preset-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 for(const [name,bytes]of Object.entries(files)){mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),bytes)}
 await call('save',{presetId:id,expectedRevision:3,text:text('four')})
 const restored=await service.importProject(dir),copy=await list(restored.id)
 assert.equal(copy.presets.length,2);assert.equal(copy.effective.project.revision,3)
 assert.equal(copy.effective.setting.revision,1);assert.equal((await list(a)).effective.project.revision,4)
 const other=await fixture(t)
 const book=await other.service.importProject(dir)
 const state=await other.list(book.id)
 assert.equal(state.presets.length,1);assert.equal(state.effective.project.mode,'latest')
 assert.deepEqual(state.presets[0].revisions,[1,3])
 assert.equal(await other.call('export',{presetId:state.bindings.project}),text('three'))
 await other.service.importProject(dir)
 assert.equal((await other.list()).presets.length,1)
})
test('all four valid maximum-size presets survive backup including JSON escaping and metadata',async t=>{
 const {home,a,service,call,bind}=await fixture(t)
 const scopes=['project','setting','prose','review']
 for(const scope of scopes){
   const source=text(scope)
   const raw=source.padEnd(2*1024*1024,'\t')
   const {id}=await call('import',{name:scope+'.json',text:raw})
   await bind(a,id,undefined,scope==='project'?undefined:scope)
 }
 const archive=join(home,'large.zip'),dir=join(home,'unpacked')
 await service.exportProject(a,archive)
 const files=unzipSync(readFileSync(archive))
 assert.ok(files['.dragon-presets.json'].length>16*1024*1024)
 for(const [name,bytes]of Object.entries(files)){mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),bytes)}
 const other=await fixture(t)
 const book=await other.service.importProject(dir)
 const {effective}=await other.list(book.id)
 for(const scope of scopes){
   const raw=await other.call('export',{presetId:effective[scope].presetId})
   assert.ok(raw===text(scope).padEnd(2*1024*1024,'\t'))
 }
})
test('real desktop workflow previews use the selected global revision and keep works isolated',async t=>{
 const {a,b,service,call,bind}=await fixture(t)
 const settings=await service.call('settings.read')
 await service.call('settings.save',{revision:settings.revision,profile:{id:'mock',name:'测试',model:'offline',protocol:'chat-completion',baseUrl:'http://127.0.0.1:1/v1',apiKey:'test-only',contextLimit:131072,outputReserve:16384,timeout:30},defaults:{setting:'mock'}})
 const {id}=await call('import',{projectId:a,name:'风格.json',text:text('PRESET_FIRST')})
 await bind(b,id,1,'setting')
 await call('save',{presetId:id,expectedRevision:1,text:text('PRESET_SECOND')})
 for(const [projectId,revision] of [[a,2],[b,1]]){
  const result=await service.call('workflow.write',{projectId,requestId:crypto.randomUUID(),input:{action:'preview-task',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2,instructions:'星夜'}})
  const {diagnostics}=result.preview
  assert.equal(diagnostics.presetBinding.presetId,id)
  assert.equal(diagnostics.presetBinding.revision,revision)
  const wire=await service.call('prompt-audit.read',{projectId,compilationId:diagnostics.compilationId,view:'wire'})
  assert.ok(wire.text.includes(revision===1?'PRESET_FIRST':'PRESET_SECOND'))
  assert.ok(!wire.text.includes(revision===1?'PRESET_SECOND':'PRESET_FIRST'))
 }
})
test('a restored copy with identical text keeps a separate identity and editable history',async t=>{
 const f=await fixture(t),other=await fixture(t)
 const original=await f.call('import',{projectId:f.a,name:'原件',text:text('shared')})
 const copy=await f.call('copy',{presetId:original.id,name:'副本'})
 await f.bind(f.a,copy.id,null,'setting')
 const zip=join(f.home,'identity.zip'),dir=join(f.home,'extracted')
 await f.service.exportProject(f.a,zip)
 for(const [name,bytes] of Object.entries(unzipSync(readFileSync(zip)))){
  mkdirSync(dirname(join(dir,name)),{recursive:true});writeFileSync(join(dir,name),bytes)
 }
 const book=await other.service.importProject(dir)
 const {presets,bindings}=await other.list(book.id)
 assert.equal(presets.length,2)
 assert.notEqual(bindings.project,bindings.tasks.setting)
 await other.call('save',{presetId:bindings.project,expectedRevision:1,text:text('changed')})
 assert.equal(await other.call('export',{presetId:bindings.tasks.setting}),text('shared'))
})
