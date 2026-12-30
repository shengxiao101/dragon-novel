import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {saveCompiledRequest,compiledWire,loadCompiledRequest} from '../packages/novel-domain/legacy/src/host/compiled-workflow-request.js'
import {sessionMessageLayout,cacheAwareSystemLayout} from '../packages/novel-contracts/session-message-layout.mjs'

const sources={global:[{id:'book',title:'全书基线',version:'v1',content:'固定的全书基线。'.repeat(400)}],world:[],volume:[],memories:[],previousProse:[],currentProse:[{id:'chapter-1',title:'第1章',version:'v1',content:'上一章已发生的调查。'.repeat(400)}],excluded:[],warnings:[]}
function fixture(){
 const prompts=[{identifier:'main',role:'user',content:'FIXED_USER_STYLE'},{identifier:'rules',role:'system',content:'FIXED_SYSTEM_STYLE'},{identifier:'changing',role:'system',content:'DYNAMIC_VALUE={{getvar::changing}};TIME={{time}}'},{identifier:'who',role:'user',content:'DYNAMIC_USER={{user}}'},{identifier:'chatHistory',marker:true}]
 const revision=createRevision({sourceName:'dynamic.json',rawText:JSON.stringify({prompts,prompt_order:[{character_id:100001,order:prompts.map(p=>({identifier:p.identifier,enabled:true}))}]})})
 const context=createPromptSnapshot({kind:'prose',volume:'volume-01',number:2,mode:'generate'},{sources})
 const options={revision,profile:{promptLayoutVersion:2,protocol:'chat-completion',model:'offline',contextLimit:131072,outputReserve:8192},outputLimit:8192}
 const compile=(value,time='2026-10-28T00:00:00.000Z',extra={})=>compilePrompt(context,{...options,...extra,environment:buildMacroEnvironment({time,randomSeed:42,localVariables:{changing:value},author:{name:'作者'}})})
 return {compile,options,context,revision}
}

test('dynamic system preset stays after full history on the actual user-first wire, with a shared leading prefix',()=>{
 const {compile}=fixture(),a=compile('VALUE_A'),b=compile('VALUE_B','2026-10-28T00:01:00.000Z')
 assert.equal(a.ok,true);assert.equal(b.ok,true)
 for(const result of [a,b]){
  assert.equal(result.wire.messages[0].role,'system')
  assert.ok(result.wire.messages[0].content.includes(sources.currentProse[0].content))
  assert.ok(!result.wire.messages[0].content.includes('DYNAMIC_VALUE='))
  const tail=result.wire.messages.find(m=>m.content.includes('DYNAMIC_VALUE='));assert.equal(tail.role,'system')
  assert.ok(result.wire.messages.some(m=>m.role==='user'&&m.content==='FIXED_USER_STYLE'))
  const dynamic=result.contextAudit.blocks.find(b=>b.id==='dynamic-content');assert.ok(dynamic.messages.some(m=>m.content.includes('DYNAMIC_VALUE=')))
 }
 assert.equal(a.wire.messages[0].content,b.wire.messages[0].content)
 assert.deepEqual(a.wire.messages.slice(0,2),b.wire.messages.slice(0,2))
 assert.notDeepEqual(a.wire.messages,b.wire.messages)
 assert.equal(a.unified.worldbookTrace.sessionMessageLayout,'cache-aware-leading-system-v2')
})

test('v2 persistence reproduces the exact wire while old v1 records keep their old layout',t=>{
 const f=fixture(),result=f.compile('VALUE_A'),home=mkdtempSync(join(tmpdir(),'dragon-cache-prefix-'))
 t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100}))
 const store=createWorkflowStore(home)
 const diagnostics={compiledContext:{blocks:result.contextAudit.blocks},worldbookTrace:result.unified.worldbookTrace}
 const saved=saveCompiledRequest(store,{fingerprint:'v2',wire:result.wire,diagnostics})
 assert.equal(saved.record.wireMessageLayout,'cache-aware-leading-system-v2')
 assert.deepEqual(compiledWire(store,loadCompiledRequest(store,saved.id)),result.wire)
 const flattened=result.contextAudit.blocks.flatMap(b=>b.messages)
 const oldWire={...result.wire,messages:sessionMessageLayout(flattened)}
 const old=saveCompiledRequest(store,{fingerprint:'old',wire:oldWire,diagnostics:{...diagnostics,worldbookTrace:{sessionMessageLayout:'session-leading-system-v1'}}})
 assert.equal(old.record.wireMessageLayout,'session-leading-system-v1')
 assert.deepEqual(compiledWire(store,loadCompiledRequest(store,old.id)),oldWire)
 assert.ok(oldWire.messages[0].content.includes('DYNAMIC_VALUE='))
})

test('generation and validation share an identical leading context message instead of merging the changing output guard into it',()=>{
 const f=fixture(),generation=f.compile('VALUE_A')
 const context=createPromptSnapshot({kind:'prose-validation',volume:'volume-01',number:2,mode:'revise',validationInput:{text:'本次生成的完整正文。',inputHash:'a'.repeat(64),round:1}},{sources})
 const validation=compilePrompt(context,{...f.options,environment:buildMacroEnvironment({time:'2026-10-28T00:00:00.000Z',randomSeed:42,localVariables:{changing:'VALUE_A'},author:{name:'作者'}})})
 assert.deepEqual(validation.wire.messages[0],generation.wire.messages[0])
 assert.ok(!validation.wire.messages[0].content.includes('只输出一个完整 JSON 对象'))
 assert.ok(validation.wire.messages.slice(1).some(m=>m.role==='system'&&m.content.includes('只输出一个完整 JSON 对象')))
 assert.notDeepEqual(validation.wire.messages,generation.wire.messages)
})

test('role preservation and conservative duplicate-content handling do not drop or duplicate tail messages',()=>{
 const s={role:'system',content:'static'},u={role:'user',content:'style'},d={role:'system',content:'dynamic'},t={role:'user',content:'task'}
 const input=[u,s,d,t],result=cacheAwareSystemLayout(input,[structuredClone(d),t])
 assert.deepEqual(result,[s,u,d,t]);assert.deepEqual(input,[u,s,d,t])
 const duplicate=cacheAwareSystemLayout([u,s,{...d},d,t],[d,t])
 assert.equal(duplicate.filter(m=>m.content==='dynamic').length,2)
 assert.equal(duplicate[0].content,'static')
})

test('classification uses the first duplicate prompt source just as the preset renderer does',()=>{
 const {options,context}=fixture()
 const prompts=[{identifier:'main',role:'system',content:'DUPLICATE_DYNAMIC={{time}}'},{identifier:'main',role:'system',content:'fixed later duplicate'},{identifier:'chatHistory',marker:true}]
 const revision=createRevision({sourceName:'duplicates.json',rawText:JSON.stringify({prompts})})
 const result=compilePrompt(context,{...options,revision,environment:buildMacroEnvironment({time:'2026-10-28T00:00:00Z',randomSeed:42})})
 const fixed=result.contextAudit.blocks.find(b=>b.id==='preset'),dynamic=result.contextAudit.blocks.find(b=>b.id==='dynamic-content')
 assert.ok(!fixed.messages.some(m=>m.content.includes('DUPLICATE_DYNAMIC')))
 assert.ok(dynamic.messages.some(m=>m.content.includes('DUPLICATE_DYNAMIC')))
})

test('legacy name placeholders expanded by the renderer are classified as dynamic too',()=>{
 const {options,context}=fixture()
 const revision=createRevision({sourceName:'legacy-names.json',rawText:JSON.stringify({prompts:[{identifier:'main',role:'system',content:'LEGACY_NAME=<USER>'},{identifier:'chatHistory',marker:true}]})})
 const result=compilePrompt(context,{...options,revision,environment:buildMacroEnvironment({author:'当前作者',time:'2026-10-28T00:00:00Z',randomSeed:42})})
 const fixed=result.contextAudit.blocks.find(b=>b.id==='preset'),dynamic=result.contextAudit.blocks.find(b=>b.id==='dynamic-content')
 assert.ok(!fixed.messages.some(m=>m.content.includes('LEGACY_NAME=')))
 assert.ok(dynamic.messages.some(m=>m.content.includes('LEGACY_NAME=')))
 assert.ok(dynamic.messageSources.some(s=>s.macroNames.includes('user')))
})
