import test from 'node:test'
import assert from 'node:assert/strict'
import {projectBlueprintCard as pureProjection} from '../packages/prompt-compiler/src/host/blueprint-projections.js'
import {projectBlueprintCard as domainProjection} from '../packages/novel-domain/legacy/src/host/blueprint-projections.js'
import {collectContextSources} from '../packages/prompt-compiler/src/host/unified-context-sources.js'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {saveCompiledRequest,compiledWire,loadCompiledRequest} from '../packages/novel-domain/legacy/src/host/compiled-workflow-request.js'

const sections=['卡片职责','全书基线','结构化登记','详细说明','开放决策']
test('global card projections retain complete multiline sections and nested headings, in both runtime and compiler',()=>{
 for(const nl of ['\n','\r\n']){
  const text=sections.map((name,i)=>`## ${name}${nl}### 小节${i}${nl}${nl}第一段${i}${nl}第二段_SENTINEL_${i}${nl}${nl}第三段_SENTINEL_${i}`).join(nl+nl)
  const card={blueprintSlot:'positioning',content:text}
  for(const project of [pureProjection,domainProjection]){
   const result=project(card);assert.equal(result.fullText,text)
   for(let i=0;i<4;i++){assert.ok(result.stableSummary.includes('第二段_SENTINEL_'+i));assert.ok(result.stableSummary.includes('第三段_SENTINEL_'+i))}
   assert.ok(result.stableSummary.includes('## 开放决策'),'开放决策保留独立原分区，不提升为已定基线')
   assert.ok(result.structuredIndex.keyPoints.includes('第二段_SENTINEL_2'))
  }
 }
})

test('literal headings inside fences and repeated empty sections do not erase global story rules',()=>{
 const text='## 全书基线\n正式基线。\n```markdown\n## 详细说明\n这是字面例子，不是新节。\n```\n后续基线_SENTINEL。\n## 详细说明\n第一条。\n第二条_SENTINEL。\n## 详细说明\n\n## 开放决策\n尚未决定。'
 for(const project of [pureProjection,domainProjection]){
  const result=project({content:text});assert.ok(result.stableSummary.includes('后续基线_SENTINEL。'));assert.ok(result.stableSummary.includes('第二条_SENTINEL。'))
 }
 for(const project of [pureProjection,domainProjection])assert.ok(project({content:'旧版无节标题的全书设定。'.repeat(250)+'末尾硬约束_SENTINEL。'}).stableSummary.endsWith('末尾硬约束_SENTINEL。'))
})

function fixture(){
 const cards=[{id:'baseline',type:'direction',scope:'global',blueprintSlot:'positioning',version:'baseline-v1',content:'## 全书基线\n主角是守望者。\n故事世界是雾海，不能改为校园。\n## 详细说明\n既定主线。\n终局约束_SENTINEL。'},
 {id:'volume',type:'volume-outline',volume:'volume-01',version:'volume-v1',content:'整卷主线及各单元的统筹。'}]
 for(let unit=1;unit<=8;unit++){
  cards.push({id:`unit-${unit}`,type:'unit',volume:'volume-01',number:unit,version:'v'+unit,content:`第${unit}单元的计划。`})
  cards.push({id:`collection-${unit}`,type:'chapter-collection',volume:'volume-01',number:unit,version:'c'+unit,content:`单元${unit}摘要`,chapters:Array.from({length:15},(_,i)=>({number:(unit-1)*15+i+1,title:'章节规划',content:`第${(unit-1)*15+i+1}章的正式规划_SENTINEL。`}))})
 }
 const prose=Array.from({length:12},(_,i)=>({id:`volume-01-chapter-${String(i+1).padStart(4,'0')}`,volume:'volume-01',number:i+1,title:`第${i+1}章`,adopted:true,version:'prose-'+i,text:`第${i+1}章完整正文_HEAD。\n`+'实际历史内容。'.repeat(300)+`第${i+1}章完整正文_TAIL。`}))
 return {project:{volumes:[{id:'volume-01',chapterCount:120}],cards},runtime:{prose,facts:[],jobs:[]}}
}

test('prose and validation use their current unit plans, retain volume outline and all twelve prior chapters',()=>{
 const snapshot=fixture()
 for(const kind of ['prose','prose-validation'])for(const [number,unit] of [[13,1],[16,2]]){
  const sources=collectContextSources({kind,volume:'volume-01',number},snapshot),ids=sources.volume.map(c=>c.id)
  assert.deepEqual(ids,['volume',`unit-${unit}`,`collection-${unit}`])
  assert.ok(sources.global[0].content.includes('终局约束_SENTINEL。'))
  assert.equal(sources.excluded.filter(c=>c.reason==='outside-current-unit-planning').length,14)
  if(number===13){assert.equal(sources.currentProse.length,12);for(const source of snapshot.runtime.prose)assert.equal(sources.currentProse.find(c=>c.id===source.id).content,source.text)}
 }
 // Preparation still has its own cross-unit input policy.
 const prep=collectContextSources({kind:'preparation',phase:'P6',volume:'volume-01',number:1},snapshot)
 assert.equal(prep.volume.filter(c=>c.type==='unit').length,8)
})

test('full chapter bodies and repaired global rules survive the actual compiled wire',()=>{
 const data=fixture(),input={kind:'prose',volume:'volume-01',number:13,mode:'generate'},snapshot=createPromptSnapshot(input,{sources:collectContextSources(input,data)})
 const revision=createRevision({sourceName:'offline.json',rawText:'{"prompts":[],"prompt_order":[]}'}),result=compilePrompt(snapshot,{revision,environment:buildMacroEnvironment({time:'2026-10-26T00:00:00.000Z',randomSeed:42}),profile:{promptLayoutVersion:2,model:'offline',protocol:'chat-completion',contextLimit:131072,outputReserve:8192},outputLimit:8192})
 assert.equal(result.ok,true);const wire=result.wire.messages.map(m=>m.content).join('\n')
 assert.ok(wire.includes('终局约束_SENTINEL。'));assert.ok(wire.includes('第13章的正式规划_SENTINEL。'));assert.ok(!wire.includes('第16章的正式规划_SENTINEL。'))
 for(const source of data.runtime.prose)assert.ok(wire.includes(source.text),source.id)
})

test('user-first chat presets expose complete book context in one leading system without changing preset roles',t=>{
 const data=fixture(),input={kind:'prose',volume:'volume-01',number:13,mode:'generate'},snapshot=createPromptSnapshot(input,{sources:collectContextSources(input,data)})
 const revision=createRevision({sourceName:'user-first.json',rawText:JSON.stringify({prompts:[{identifier:'main',role:'user',content:'USER_STYLE_SENTINEL'},{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'chatHistory',enabled:true}]}]})})
 const options={revision,environment:buildMacroEnvironment({time:'2026-10-26T00:00:00.000Z',randomSeed:42}),profile:{promptLayoutVersion:2,model:'offline',protocol:'chat-completion',contextLimit:131072,outputReserve:8192},outputLimit:8192},result=compilePrompt(snapshot,options)
 assert.equal(result.wire.messages[0].role,'system');assert.equal(result.wire.messages.filter(m=>m.role==='system').length,2)
 assert.ok(result.wire.messages.some(m=>m.role==='user'&&m.content==='USER_STYLE_SENTINEL'))
 // This models a relay that only exposes the first system message to its model.
 const firstSystem=result.wire.messages[0].content;assert.ok(firstSystem.includes('终局约束_SENTINEL。'));assert.ok(firstSystem.includes('第13章的正式规划_SENTINEL。'))
 for(const prose of data.runtime.prose)assert.ok(firstSystem.includes(prose.text),prose.id)
 assert.equal(result.contextAudit.blocks.length,11)
 const home=mkdtempSync(join(tmpdir(),'dragon-leading-system-'));t.after(()=>rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100}));const store=createWorkflowStore(home)
 const saved=saveCompiledRequest(store,{fingerprint:'fixture',wire:result.wire,diagnostics:{compiledContext:{blocks:result.contextAudit.blocks},worldbookTrace:result.contextAudit.worldbookTrace}})
 assert.equal(saved.record.wireMessageLayout,'cache-aware-leading-system-v2')
 assert.deepEqual(compiledWire(store,loadCompiledRequest(store,saved.id)),result.wire)
 const textResult=compilePrompt(snapshot,{...options,profile:{...options.profile,protocol:'text-completion'}})
 assert.equal(textResult.wire.messages[0].role,'user');assert.ok(textResult.wire.prompt.includes('USER_STYLE_SENTINEL'))
 for(const prose of data.runtime.prose)assert.ok(textResult.wire.prompt.includes(prose.text))
})
