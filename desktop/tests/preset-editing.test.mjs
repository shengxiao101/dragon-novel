import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'

export const sample={temperature:.7,extension:{preserve:'{{unknown}}'},prompts:[{identifier:'main',name:'主提示',role:'system',content:'旧内容 {{user}}',custom:{preserve:true}},{identifier:'secondary',name:'补充提示',role:'user',content:'补充'}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'secondary',enabled:false}]},{character_id:77,order:[{identifier:'secondary',enabled:true}]}]}
async function fixture(t){const home=mkdtempSync(join(tmpdir(),'dragon-preset-')),service=await createDesktopService({home});t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})});const work=await service.call('library.create',{title:'预设编辑',chapterCount:15});return {service,projectId:work.id,read:(presetId,revision)=>service.call('presets.export',{presetId,revision}),versions:async id=>(await service.call('presets.list')).presets.find(p=>p.id===id).revisions}}
async function imported(f,data=sample){const text=JSON.stringify(data);return {...await f.service.call('presets.import',{projectId:f.projectId,name:'我的预设.json',text}),text}}

test('preset edit preserves identity, unknown fields, bindings, and immutable old revisions',async t=>{
  const f=await fixture(t),initial=await imported(f),before=await f.service.call('presets.list',{projectId:f.projectId})
  const read=await f.service.call('presets.read',{projectId:f.projectId,presetId:initial.id});assert.equal(read.revision,1);assert.equal(read.files,undefined)
  const data=JSON.parse(read.text);data.prompts[0].content='新的内容 {{user}}';data.temperature=.4
  const saved=await f.service.call('presets.save',{projectId:f.projectId,presetId:initial.id,expectedRevision:1,text:JSON.stringify(data)})
  assert.equal(saved.id,initial.id);assert.equal(saved.revision,2)
  assert.equal(await f.read(initial.id,1),initial.text)
  const latest=JSON.parse((await f.service.call('presets.read',{projectId:f.projectId,presetId:initial.id})).text)
  assert.deepEqual(latest,data);assert.deepEqual(latest.extension,sample.extension);assert.deepEqual(latest.prompt_order[1],sample.prompt_order[1])
  const after=await f.service.call('presets.list',{projectId:f.projectId});assert.equal(after.presets.length,1);assert.equal(after.presets[0].latestRevision,2);assert.deepEqual(after.bindings,before.bindings)
})

test('stale and concurrent preset saves cannot overwrite a newer edit',async t=>{
  const f=await fixture(t),preset=await imported(f),input={projectId:f.projectId,presetId:preset.id,expectedRevision:1}
  const results=await Promise.allSettled([f.service.call('presets.save',{...input,text:JSON.stringify({...sample,temperature:.1})}),f.service.call('presets.save',{...input,text:JSON.stringify({...sample,temperature:.2})})])
  assert.equal(results.filter(result=>result.status==='fulfilled').length,1)
  assert.equal(results.find(result=>result.status==='rejected').reason.code,'PRESET_STALE')
  assert.deepEqual(await f.versions(preset.id),[1,2]);assert.equal(JSON.parse(await f.read(preset.id)).temperature,.1)
})

test('invalid and oversized preset edits leave the original and bindings untouched',async t=>{
  const f=await fixture(t),preset=await imported(f),input={projectId:f.projectId,presetId:preset.id,expectedRevision:1}
  for(const text of ['{','[]','null','"text"',' '.repeat(2*1024*1024+1)])await assert.rejects(f.service.call('presets.save',{...input,text}),error=>error.code==='PRESET_EDIT_INVALID')
  assert.deepEqual(await f.versions(preset.id),[1]);assert.equal(await f.read(preset.id),preset.text)
  assert.equal((await f.service.call('presets.save',{...input,text:preset.text})).unchanged,true)
})

test('prompt-manager bundle edits preserve wrapper and other character order blocks',async t=>{
  const f=await fixture(t),bundle={version:1,type:'full',data:sample,extension:{unknown:true}},preset=await imported(f,bundle)
  const value=JSON.parse(preset.text);value.data.prompts[0].content='编辑后的包内容'
  await f.service.call('presets.save',{projectId:f.projectId,presetId:preset.id,expectedRevision:1,text:JSON.stringify(value)})
  assert.deepEqual(JSON.parse(await f.read(preset.id)),value)
  await assert.rejects(f.service.call('presets.save',{projectId:f.projectId,presetId:preset.id,expectedRevision:2,text:'{"data":null}'}),error=>error.code==='PRESET_EDIT_INVALID')
})
