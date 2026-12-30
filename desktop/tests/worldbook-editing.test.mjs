import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {importWorldbook,saveWorldbook,loadWorldbook,listWorldbookRevisions,bookEntryKey} from '../packages/novel-domain/legacy/src/compat/worldbook-import.js'
import {upsertEntry} from '../packages/novel-domain/legacy/src/host/worldbook-editor.js'
import {worldbookEntries,worldbookEntryValue,patchWorldbookEntry} from '../apps/renderer/worldbook-editing.mjs'

const original={name:'测试世界',extensions:{keep:'书籍扩展'},entries:{'0':{uid:0,comment:'城堡',key:['城堡'],content:'城堡旧正文 {{user}}',disable:false,probability:100,order:100,custom:{keep:'原值'}},'5':{uid:5,comment:'海港',key:['/Port, City/i'],content:'不应改动的正文',disable:true}}}
async function fixture(t){const home=mkdtempSync(join(tmpdir(),'dragon-world-edit-')),service=await createDesktopService({home});t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})});const work=await service.call('library.create',{title:'世界书设置',chapterCount:15});return {service,projectId:work.id,root:service.rootOf(work.id)}}
async function imported(f,data=original,name='世界书.json'){return f.service.call('worldbooks.import',{projectId:f.projectId,name,text:JSON.stringify(data)})}

test('worldbook editor saves one stable book and preserves old revision, unrelated entries, fields and bindings',async t=>{
  const f=await fixture(t),book=await imported(f),input={projectId:f.projectId,bookId:book.id},before=await f.service.call('worldbooks.list',input)
  const read=await f.service.call('worldbooks.edit-read',input);assert.equal(read.revision,1);assert.equal(read.files,undefined);assert.equal(read.entries,undefined)
  const data=JSON.parse(read.text);data.entries[0].content='新的城堡正文 {{user}}';data.entries[0].probability=75
  const saved=await f.service.call('worldbooks.save',{...input,expectedRevision:1,text:JSON.stringify(data)})
  assert.equal(saved.revision,2);assert.equal(saved.bookId,book.id);assert.deepEqual(JSON.parse(loadWorldbook(f.root,book.id,1).rawOriginal),original)
  const latest=loadWorldbook(f.root,book.id);assert.equal(latest.entries[0].content,'新的城堡正文 {{user}}');assert.equal(latest.entries[0].probability,75);assert.deepEqual(JSON.parse(latest.rawOriginal),data)
  assert.deepEqual(JSON.parse(latest.rawOriginal).entries[5],original.entries[5]);assert.deepEqual(JSON.parse(latest.rawOriginal).extensions,original.extensions)
  const after=await f.service.call('worldbooks.list',input);assert.equal(after.books.length,1);assert.deepEqual(after.bindings,before.bindings)
})

test('character-book controls use native aliases and extensions without changing unknown data or wrapper',()=>{
  const document={spec:'chara_card_v2',data:{name:'人物',keep:'保留',character_book:{name:'设定',extensions:{keep:1},entries:[{id:8,comment:'角色世界',keys:['旧词'],secondary_keys:['辅助'],enabled:true,insertion_order:30,position:'before_char',content:'正文',extensions:{position:4,depth:6,keep:'扩展'}}]}}}
  let edited=document
  const format=importWorldbook(document,{sourceName:'character.json'}).sourceFormat
  const row=worldbookEntries(edited,format).rows[0];assert.equal(row.character,true);assert.equal(worldbookEntryValue(row,'position'),4)
  for(const [field,value] of [['disable',true],['key',['新词','/A,B/i']],['keysecondary',['第二词']],['order',12],['position',1],['depth',3],['probability',60],['caseSensitive',false]])edited=patchWorldbookEntry(edited,format,'0',field,value)
  const normalized=importWorldbook(edited,{sourceName:'character.json'}).entries[0]
  assert.equal(normalized.disable,true);assert.deepEqual(normalized.key,['新词','/A,B/i']);assert.deepEqual(normalized.keysecondary,['第二词']);assert.equal(normalized.order,12);assert.equal(normalized.position,1);assert.equal(normalized.depth,3);assert.equal(normalized.probability,60);assert.equal(normalized.caseSensitive,false)
  assert.equal(edited.data.keep,'保留');assert.equal(edited.data.character_book.entries[0].extensions.keep,'扩展');assert.equal(edited.data.character_book.entries[0].position,'before_char');assert.deepEqual(document.data.character_book.entries[0].keys,['旧词'])
})

test('invalid, stale and concurrent worldbook saves never create extra revisions or partially apply edits',async t=>{
  const f=await fixture(t),book=await imported(f),input={projectId:f.projectId,bookId:book.id,expectedRevision:1}
  for(const text of ['{','[]','null',' '.repeat(20*1024*1024+1),JSON.stringify({...original,entries:{...original.entries,0:{...original.entries[0],probability:110}}})])await assert.rejects(f.service.call('worldbooks.save',{...input,text}))
  assert.deepEqual(listWorldbookRevisions(f.root,book.id),[1])
  const results=await Promise.allSettled([f.service.call('worldbooks.save',{...input,text:JSON.stringify({...original,name:'第一份修改'})}),f.service.call('worldbooks.save',{...input,text:JSON.stringify({...original,name:'第二份修改'})})])
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1);assert.equal(results.find(result=>result.status==='rejected').reason.code,'WORLDBOOK_STALE');assert.deepEqual(listWorldbookRevisions(f.root,book.id),[1,2])
})

test('editing sees earlier normalized changes and preserves synchronized entries rather than restoring stale raw',async t=>{
  const f=await fixture(t),book=await imported(f),stored=loadWorldbook(f.root,book.id)
  const changed=upsertEntry(f.root,{bookId:book.id,expectedRevision:1,entry:{entryKey:stored.entries[0]._plugin.key,content:'通过旧入口修改的正文'}});assert.equal(changed.ok,true)
  let read=await f.service.call('worldbooks.edit-read',{projectId:f.projectId,bookId:book.id});assert.equal(JSON.parse(read.text).entries[0].content,'通过旧入口修改的正文')
  const current=loadWorldbook(f.root,book.id);current.entries[0].derived={sourceDigest:'source',objectPath:'cards/source',field:'content'};saveWorldbook(f.root,current)
  read=await f.service.call('worldbooks.edit-read',{projectId:f.projectId,bookId:book.id});assert.deepEqual(read.protectedEntryIds,['0'])
  const edited=JSON.parse(read.text);edited.entries[5].content='只更新手工词条'
  await f.service.call('worldbooks.save',{projectId:f.projectId,bookId:book.id,expectedRevision:read.revision,text:JSON.stringify(edited)})
  assert.equal(loadWorldbook(f.root,book.id).entries[0].derived.sourceDigest,'source')
  const forbidden=JSON.parse((await f.service.call('worldbooks.edit-read',{projectId:f.projectId,bookId:book.id})).text);forbidden.entries[0].content='不允许覆盖来源同步'
  await assert.rejects(f.service.call('worldbooks.save',{projectId:f.projectId,bookId:book.id,expectedRevision:read.revision+1,text:JSON.stringify(forbidden)}),error=>error.code==='WORLDBOOK_DERIVED_READONLY')
})

test('content-derived book identity remains stable after edits and empty-key object entries are addressed exactly',async t=>{
  const f=await fixture(t),raw=JSON.parse('{"entries":{"__proto__":{"uid":"__proto__","key":["触发"],"content":"原文"}}}')
  const book=saveWorldbook(f.root,importWorldbook(raw)),text=JSON.stringify(patchWorldbookEntry(raw,'world_json','__proto__','content','更新原文'))
  const saved=await f.service.call('worldbooks.save',{projectId:f.projectId,bookId:book.bookId,expectedRevision:1,text})
  const latest=loadWorldbook(f.root,saved.bookId);assert.equal(saved.bookId,book.bookId);assert.equal(latest.entries[0]._plugin.key,bookEntryKey(book.bookId,'__proto__'));assert.ok(latest.entryIndex[latest.entries[0]._plugin.key])
})
