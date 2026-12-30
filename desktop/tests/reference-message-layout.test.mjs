import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readdirSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {saveCompiledRequest,compiledWire,loadCompiledRequest,loadCompiledContextBlock,loadLayoutContinuation} from '../packages/novel-domain/legacy/src/host/compiled-workflow-request.js'
import {readPromptLayoutSeries,rememberPromptLayoutSeries} from '../packages/novel-domain/legacy/src/host/prompt-layout-series.js'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {boundSystemPolicy} from '../packages/provider-gateway/system-policy.mjs'
import {comparePromptLayouts,cacheUsageGroups} from '../packages/workflow-runtime/cache-diagnostics.mjs'
import {createConnectionService} from '../packages/provider-gateway/index.mjs'
import {OpenAICompatibleAdapter} from '../packages/provider-gateway/index.mjs'
import {GenerationRequest} from '../packages/provider-gateway/index.mjs'
import {DatabaseSync} from 'node:sqlite'
import {createPromptAudit} from '../packages/workflow-runtime/prompt-audit.mjs'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowGenerator} from '../packages/novel-domain/legacy/src/host/workflow-v2-model.js'
import {seedTwenty} from './helpers/seed-prose.mjs'
import {collectContextSources as domainSources} from '../packages/novel-domain/legacy/src/host/unified-context-sources.js'
import {constantLocalMacroProof} from '../packages/prompt-compiler/src/host/constant-macro-proof.js'
import {estimateTokens} from '../packages/prompt-compiler/src/compat/preset-compile.js'
import {codePointLength} from '../packages/prompt-compiler/src/lib/text-length.js'
import {memoryProseGuide} from '../packages/prompt-compiler/src/host/context-reference-policy.js'
import {collectContextSources} from '../packages/prompt-compiler/src/host/unified-context-sources.js'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'

const profile={protocol:'chat-completion',model:'offline-model',contextLimit:262144,outputReserve:8192}
const sources=n=>({global:[{id:'book',title:'全书基线',version:1,content:'港城的规则与航海约束。'.repeat(300)}],world:[],volume:[],memories:[],previousProse:[],currentProse:Array.from({length:n},(_,i)=>({id:`volume-01-chapter-${i+1}`,volume:'volume-01',number:i+1,version:1,type:'prose',title:`第${i+1}章`,content:`已采纳的第${i+1}章，灯塔调查与新的发现。`.repeat(180)})),excluded:[],warnings:[]})
function compile({n=2,kind='prose',semantics='unknown',clock=false,time='2026-10-28T00:00:00.000Z',layoutState,protocol='chat-completion',placementStrategy='cache-first',customSources,dynamicSystemPlacement='model-policy',extraDynamic=[],worldbook,contextStrategyVersion=1,localVariables={},squash=false}={}){
 const prompts=[{identifier:'main',role:'user',content:'STATIC_USER_STYLE'},{identifier:'rule',role:'system',content:'STATIC_SYSTEM_RULE'},{identifier:'answer',role:'assistant',content:'STATIC_ASSISTANT_STYLE'},...(clock?[{identifier:'clock',role:'system',content:'DYNAMIC_TIME={{time}};{{setvar::hint::harbor}}{{getvar::hint}}'}]:[]),...extraDynamic,{identifier:'chatHistory',marker:true}]
 const revision=createRevision({sourceName:'offline.json',rawText:JSON.stringify({prompts,squash_system_messages:squash,prompt_order:[{character_id:100001,order:prompts.map(p=>({identifier:p.identifier,enabled:true}))}]})})
 const context=createPromptSnapshot({kind,volume:'volume-01',number:n+1,mode:kind==='prose'?'generate':'revise',...(kind==='prose-validation'?{validationInput:{text:'本次待校验的中性正文。',inputHash:'a'.repeat(64),round:1}}:{})},{sources:customSources??sources(n)})
 const result=compilePrompt(context,{revision,profile:{...profile,protocol,contextStrategyVersion,...(dynamicSystemPlacement==='default'?{}:{dynamicSystemPlacement}),systemPolicy:{semantics,evidence:semantics==='unknown'?'not-declared':'offline-test-declaration'}},outputLimit:8192,environment:buildMacroEnvironment({time,randomSeed:42,author:'作者',localVariables}),...(layoutState?{layoutState}:{}),placementStrategy,...(worldbook?{worldbook}:{})})
 assert.equal(result.ok,true);return result
}
function fixture(t){const root=mkdtempSync(join(tmpdir(),'dragon-layout-v3-'));t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100}));return {root,store:createWorkflowStore(root)}}
const input=result=>({fingerprint:'offline',wire:result.wire,layoutContinuation:result.contextAudit.layoutContinuation,diagnostics:{routeKey:'route',model:'offline-model',compiledContext:{blocks:result.contextAudit.blocks},worldbookTrace:result.contextAudit.worldbookTrace,promptAudit:result.contextAudit.promptAudit}})

test('author custom sections, preamble and open decisions survive source collection and actual wire',()=>{
 const slot=PREPARATION_BLUEPRINTS.P0.slots[0],body='作者前言：保持克制。\n## 全书基线\n港城调查。\n## 详细说明\n追查来信。\n## 自定义要求\n全书只用第三人称。\n## 开放决策\n港口名字尚未决定。'
 const card={id:'custom',type:PREPARATION_BLUEPRINTS.P0.type,blueprintSlot:slot.id,title:slot.title,scope:'global',version:'1',content:body}
 const src=collectContextSources({kind:'prose',volume:'volume-01',number:1},{project:{volumes:[{id:'volume-01',chapterCount:120}],cards:[card]},runtime:{prose:[]}})
 assert.equal(src.global[0].content,body)
 assert.ok(compile({n:0,customSources:src,dynamicSystemPlacement:'tail',contextStrategyVersion:2}).wire.messages.some(m=>m.content.includes(body)))
})
test('tiered tail keeps all prose, moves current unit plans after it, and sends a complete replacement system when declared',t=>{
 const {store}=fixture(t)
 const src=sources(3);src.volume=[{id:'role',version:1,type:'character',title:'角色基础',content:'守望者的基础身份。'},{id:'outline',version:1,type:'volume-outline',title:'卷纲',content:'调查来信。'},{id:'unit',version:1,type:'unit',title:'单元规划',content:'当前单元目标。'}]
 for(const semantics of ['unknown','cumulative','replace-in-history']){
  const result=compile({n:3,clock:true,semantics,customSources:src,dynamicSystemPlacement:'tail',contextStrategyVersion:2}),messages=result.wire.messages
  assert.equal(messages.filter(m=>m.content.startsWith('【正式正文')).length,3)
  assert.ok(messages.findIndex(m=>m.content.includes('当前单元目标。'))>messages.findLastIndex(m=>m.content.startsWith('【正式正文')))
  assert.ok(messages.findIndex(m=>m.content.includes('守望者的基础身份。'))<messages.findIndex(m=>m.content.startsWith('【正式正文')))
  const systems=messages.filter(m=>m.role==='system')
  assert.deepEqual(compiledWire(store,saveCompiledRequest(store,input(result)).record),result.wire)
  if(semantics==='replace-in-history'){
   assert.ok(!systems[0].content.includes('DYNAMIC_TIME='));assert.ok(systems.at(-1).content.includes('STATIC_SYSTEM_RULE'));assert.ok(systems.at(-1).content.includes('DYNAMIC_TIME='));assert.ok(systems.at(-1).content.includes('任务中已注册'))
   assert.equal(result.contextAudit.worldbookTrace.layoutReport.completeTailSystem,true)
   assert.equal(result.contextAudit.blocks.find(b=>b.id==='dynamic-content').fragments[0].wireIndices.length,1)
  }
 }
})
test('actual source windows remain exactly two previous units plus preceding current-unit chapters',()=>{
 const prose=Array.from({length:60},(_,i)=>({id:`p-${i+1}`,number:i+1,volume:'volume-01',version:`v-${i+1}`,adopted:true,text:`第${i+1}章已经采纳的正式事件。`}))
 const data={project:{volumes:[{id:'volume-01',chapterCount:60}],cards:[]},runtime:{prose}}
 for(const [number,start,end]of [[13,1,12],[16,1,15],[31,1,30],[45,1,44],[46,16,45]]){
  const src=collectContextSources({kind:'prose',volume:'volume-01',number},data),expected=prose.filter(p=>p.number>=start&&p.number<=end).map(p=>p.id)
  assert.deepEqual([...src.previousProse,...src.currentProse].map(p=>p.id),expected)
  const result=compile({n:number-1,customSources:src,dynamicSystemPlacement:'tail',contextStrategyVersion:2})
  assert.equal(result.wire.messages.filter(m=>m.content.startsWith('【正式正文')).length,expected.length)
 }
})
test('new block order keeps unit planning before memories and prose, with stable generation and validation prefixes',()=>{
 const data=sources(31)
 const previous=data.currentProse.slice(0,30)
 const unitPlan={id:'unit',version:1,type:'unit',title:'本单元规划',content:'确认本单元的航线。'}
 const chapterPlan={id:'collection',version:1,type:'chapter-collection',title:'章节规划',content:'先整理码头证据。'}
 const memory={id:'memory',volume:'volume-01',number:1,version:1,content:'本单元记忆总结。'}
 const fixtureFor=n=>({...sources(n),previousProse:previous,currentProse:sources(n).currentProse.slice(30),volume:[unitPlan,chapterPlan],memories:[memory]})
 const run=(n,kind='prose',version=3)=>compile({n,kind,clock:true,customSources:fixtureFor(n),dynamicSystemPlacement:'tail',contextStrategyVersion:version})
 const previousLayout=run(31,'prose',2)
 const generation=run(31),validation=run(31,'prose-validation'),next=run(32)
 const old=previousLayout.wire.messages,messages=generation.wire.messages
 const positions=prefix=>messages.findIndex(m=>m.content.startsWith(prefix))
 const layout=generation.contextAudit.worldbookTrace.layoutReport
 const firstBlock=id=>layout.messages.findIndex(m=>m.logicalBlockId===id)
 const ordered=['preset','global-settings','current-volume','completed-unit-memories','previous-two-unit-prose','current-unit-prose','dynamic-content','task'].map(firstBlock)
 assert.ok(ordered.every((index,i)=>index>=0&&(i===0||index>ordered[i-1])))
 assert.equal(positions('【章节规划】'),positions('【本单元规划】')+1)
 assert.ok(old.findIndex(m=>m.content.startsWith('【本单元规划】'))>old.findLastIndex(m=>m.content.startsWith('【正式正文')))
 assert.deepEqual(messages.map(m=>JSON.stringify(m)).sort(),old.map(m=>JSON.stringify(m)).sort())
 assert.deepEqual(messages.slice(0,-1),validation.wire.messages.slice(0,-1))
 const oldLastChapter=firstBlock('current-unit-prose')
 assert.deepEqual(messages.slice(0,oldLastChapter+1),next.wire.messages.slice(0,oldLastChapter+1))
 assert.equal(next.contextAudit.worldbookTrace.layoutReport.messages[oldLastChapter+1].logicalBlockId,'current-unit-prose')
})
test('memory guide requires complete version-matched coverage and verbatim equivalence; ordinary summaries are kept whole',()=>{
 const src=sources(30);src.previousProse=src.currentProse;src.currentProse=[]
 const chapters=src.previousProse.slice(0,15),memory={id:'memory',volume:'volume-01',number:1,version:'m1',content:chapters[0].content.slice(0,160),sourceChapterIds:chapters.map(c=>c.id),sourceVersions:Object.fromEntries(chapters.map(c=>[c.id,c.version]))}
 const projected=domainSources({kind:'prose',volume:'volume-01',number:31},{project:{volumes:[{id:'volume-01',chapterCount:60}],cards:[{...memory,type:'unit-memory',status:'formal',title:'记忆'}]},runtime:{prose:src.previousProse.map(c=>({...c,adopted:true,text:c.content}))}})
 assert.deepEqual(projected.memories[0].sourceVersions,memory.sourceVersions);assert.ok(memoryProseGuide(projected.memories[0],projected))
 assert.ok(memoryProseGuide(memory,src));assert.equal(memoryProseGuide({...memory,content:'跨章梳理出的新摘要。'.repeat(10)},src),null)
 assert.equal(memoryProseGuide({...memory,sourceVersions:{}},src),null);assert.equal(memoryProseGuide(memory,{...src,previousProse:src.previousProse.slice(1)}),null)
 src.memories=[memory];const result=compile({n:30,customSources:src,dynamicSystemPlacement:'tail',contextStrategyVersion:2})
 assert.equal(result.wire.messages.filter(m=>m.content.startsWith('【正式正文')).length,30)
 assert.equal(result.contextAudit.blocks.find(b=>b.id==='completed-unit-memories').fragments[0].reason,'memory-verbatim-covered-by-prose')
})
test('local constant proof never promotes external, nested, random, global or mutation dependencies',()=>{
 assert.equal(constantLocalMacroProof('{{setvar::length::2500}}{{getvar::length}}'),true)
 for(const text of ['{{getvar::length}}','{{setvar::x::{{time}}}}{{getvar::x}}','{{setvar::x::a}}{{addvar::x::b}}{{getvar::x}}','{{getglobalvar::x}}','{{random::a::b}}','{{setvar::x::a}}{{getvar::other}}'])assert.equal(constantLocalMacroProof(text),false)
 const result=compile({dynamicSystemPlacement:'tail',contextStrategyVersion:2,extraDynamic:[{identifier:'constant',role:'system',content:'FIXED_LIMIT={{setvar::length::2500}}{{getvar::length}}'},{identifier:'external',role:'system',content:'EXTERNAL={{getvar::external}}'}]})
 assert.ok(result.wire.messages[0].content.includes('FIXED_LIMIT=2500'));assert.ok(!result.wire.messages[0].content.includes('EXTERNAL='))
 assert.ok(result.contextAudit.blocks.find(b=>b.id==='preset').messageSources.some(s=>s.reason==='proven-local-literal-macro'))
})

test('v3 separates adopted chapters from system instructions and preserves the preceding whole-message prefix',()=>{
 const a=compile(),b=compile({n:3})
 assert.equal(a.wire.messages.filter(m=>m.role==='system').length,1)
 assert.deepEqual(a.wire.messages[0],b.wire.messages[0])
 assert.ok(!a.wire.messages[0].content.includes(sources(2).currentProse[0].content))
 const chapters=b.wire.messages.filter(m=>m.content.startsWith('【正式正文'))
 assert.equal(chapters.length,3);assert.ok(chapters.every(m=>m.role==='user'))
 assert.deepEqual(a.wire.messages.slice(0,-1),b.wire.messages.slice(0,-2))
 assert.deepEqual(b.wire.messages.filter(m=>m.content.startsWith('STATIC_')).map(m=>m.role),['user','assistant'])
 assert.ok(b.wire.messages.some(m=>m.content.includes(sources(3).global[0].content)))
 const review=compile({kind:'prose-validation'})
 assert.deepEqual(a.wire.messages.slice(0,-1),review.wire.messages.slice(0,-1))
 assert.notEqual(a.wire.messages.at(-1).content,review.wire.messages.at(-1).content)
})
test('dynamic system macros keep their semantics; unknown routes report the legitimate changed first system',()=>{
 const a=compile({clock:true}),b=compile({clock:true,time:'2026-10-28T00:01:00.000Z'})
 assert.ok(a.wire.messages[0].content.includes('DYNAMIC_TIME='));assert.ok(a.wire.messages[0].content.includes('harbor'))
 assert.notDeepEqual(a.wire.messages[0],b.wire.messages[0])
 const comparison=comparePromptLayouts(input(b).diagnostics,input(a).diagnostics)
 assert.equal(comparison.firstSystemChanged,true);assert.equal(comparison.sameMessages,0)
 const cumulative=compile({clock:true,semantics:'cumulative'})
 assert.ok(cumulative.wire.messages.filter(m=>m.role==='system').length>=3)
 assert.ok(cumulative.wire.messages.findIndex(m=>m.content.includes('DYNAMIC_TIME='))>cumulative.wire.messages.findIndex(m=>m.content.startsWith('【正式正文')))
})
test('cache priority always puts dynamic system after all stable references and before the task, without changing role or macro values',()=>{
 for(const semantics of ['unknown','single-leading','cumulative','replace-in-history']){
  const a=compile({clock:true,semantics,dynamicSystemPlacement:'default'}),b=compile({clock:true,semantics,dynamicSystemPlacement:'tail',time:'2026-10-28T00:01:00.000Z'})
  assert.deepEqual(a.wire.messages[0],b.wire.messages[0]);assert.ok(!a.wire.messages[0].content.includes('DYNAMIC_TIME='))
  const index=a.wire.messages.findIndex(m=>m.content.includes('DYNAMIC_TIME=')),dynamic=a.wire.messages[index]
  assert.equal(dynamic.role,'system');assert.ok(dynamic.content.includes('harbor'));assert.notEqual(dynamic.content,b.wire.messages[index].content)
  assert.equal(index,a.wire.messages.length-2);assert.deepEqual(a.wire.messages.slice(0,index),b.wire.messages.slice(0,index))
  assert.equal(a.contextAudit.worldbookTrace.layoutReport.dynamicSystemPlacement,'tail');assert.equal(a.contextAudit.layoutContinuation,null)
  const fragment=a.contextAudit.blocks.find(b=>b.id==='dynamic-content').fragments.find(f=>f.effectiveRole==='system')
  assert.deepEqual(fragment.wireIndices,[index]);assert.equal(fragment.originalRole,'system')
  assert.equal(comparePromptLayouts(input(b).diagnostics,input(a).diagnostics).firstSystemChanged,false)
 }
 const strict=compile({clock:true,dynamicSystemPlacement:'tail',placementStrategy:'strict'})
 assert.equal(strict.wire.messages.at(-2).role,'system');assert.ok(strict.wire.messages.at(-2).content.includes('DYNAMIC_TIME='))
 const generation=compile({clock:true,dynamicSystemPlacement:'tail'}),review=compile({clock:true,dynamicSystemPlacement:'tail',kind:'prose-validation'})
 assert.deepEqual(generation.wire.messages.slice(0,-1),review.wire.messages.slice(0,-1))
})
const presetRow=(identifier,content,role='system')=>({identifier,role,content})
const v4={dynamicSystemPlacement:'tail',contextStrategyVersion:4}
test('mixed-script length and fallback budget preserve code point semantics',()=>{
 for(const text of ['', '𠀀月光。AI🌙한글カナあい', '\ud800A\udc00', '夜色与风。'.repeat(10000)]){
  const chars=[...text]
  const cjk=chars.filter(c=>/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c)).length
  assert.equal(codePointLength(text),chars.length)
  assert.equal(estimateTokens(text),Math.ceil(cjk*0.8+(chars.length-cjk)/4))
 }
})
test('legacy name macros in constant world entries stay dynamic and identical strict entries retain both sources',()=>{
 const book=content=>({books:[{bookId:'book-1',name:'book',entries:[{uid:1,constant:true,position:0,role:0,content}]}]})
 const result=compile({...v4,worldbook:book('AUTHOR=<USER>')})
 assert.ok(result.contextAudit.blocks.find(b=>b.id==='dynamic-content').messages.some(m=>m.content.startsWith('AUTHOR=')))
 const content='SAME={{time}}'
 const strict=compile({...v4,extraDynamic:[presetRow('same',content)],placementStrategy:'strict',worldbook:book(content)})
 assert.equal(strict.wire.messages.filter(m=>m.content.startsWith('SAME=')).length,2)
})
test('v4 traces non-emitting local writes, including multiline literal placeholders, across entries',()=>{
 const extraDynamic=[
  presetRow('random','NOISE={{random::A::B}}'),
  presetRow('write','{{setvar::rule::Page {日期}\n{起点} → {终点}}}{{trim}}'),
  presetRow('use','RULE={{getvar::rule}}'),
  presetRow('user-note','AUTHOR={{user}}'),
 ]
 const result=compile({...v4,extraDynamic}),messages=result.wire.messages
 assert.match(messages[0].content,/RULE=Page \{日期\}\n\{起点\} → \{终点\}/)
 assert.equal(messages.filter(m=>m.content.includes('RULE=Page')).length,1)
 assert.ok(!messages.some(m=>m.content.includes('{{setvar')))
 const tail=result.contextAudit.blocks.find(b=>b.id==='dynamic-content')
 assert.deepEqual(tail.messageSources.map(s=>s.identifiers[0]),['user-note','random'])
 assert.deepEqual(tail.messages,messages.slice(-3,-1))
 assert.deepEqual(tail.fragments.map(f=>f.sourceRef),tail.messageSources.map(s=>s.id))
 const previous=compile({...v4,contextStrategyVersion:3,extraDynamic})
 // v3 also expands literal braces, but cannot prove cross-entry stability.
 assert.ok(!previous.wire.messages.some(m=>m.content.includes('{{setvar::rule')))
 assert.equal(previous.wire.messages.filter(m=>m.content.includes('RULE=Page {日期}\n{起点} → {终点}')).length,1)
 assert.ok(!previous.wire.messages[0].content.includes('RULE=Page'))
})
test('v4 keeps unbound, external, reassigned and computed values out of the system prefix',()=>{
 const extraDynamic=[
  presetRow('init','{{setvar::item::safe}}'),
  presetRow('before','BEFORE={{getvar::item}}'),
  presetRow('mutate','{{setvar::item::{{time}}}}'),
  presetRow('after','AFTER={{getvar::item}}'),
  presetRow('unbound','ABSENT={{getvar::unset}}'),
  presetRow('external','OUTSIDE={{getvar::theme}}'),
  presetRow('add','{{addvar::theme::!}}'),
  presetRow('computed','RESULT={{getvar::theme}}'),
 ]
 const run=time=>compile({...v4,extraDynamic,localVariables:{theme:'blue'},time}).wire.messages
 const first=run('2026-10-28T01:00:00.000Z'),second=run('2026-10-28T07:00:00.000Z')
 assert.deepEqual(first[0],second[0])
 assert.match(first[0].content,/BEFORE=safe/)
 assert.doesNotMatch(first[0].content,/AFTER=|ABSENT=|OUTSIDE=|RESULT=/)
 assert.notEqual(first.find(m=>m.content.startsWith('AFTER=')).content,second.find(m=>m.content.startsWith('AFTER=')).content)
 assert.ok(first.some(m=>m.content==='RESULT=blue!'))
})
test('v4 nested assignments finish before subsequent reads and overwrites',()=>{
 const extraDynamic=[
  presetRow('set-clock','{{setvar::x::{{time}}}}NOW={{getvar::x}}'),
  presetRow('next-clock','NEXT={{getvar::x}}'),
  presetRow('reset','{{setvar::x::{{time}}}}{{setvar::x::fixed}}'),
  presetRow('final','FINAL={{getvar::x}}'),
  presetRow('template','{{setvar::a::north}}{{setvar::b::{日期} {{getvar::a}}}}{{getvar::b}}'),
  presetRow('comment','{{// {{setvar::x::ignored}} }}AFTER={{getvar::x}}'),
 ]
 const run=time=>compile({...v4,extraDynamic,time}).wire.messages
 const a=run('2026-10-28T01:00:00.000Z'),b=run('2026-10-28T07:00:00.000Z')
 for(const messages of [a,b]){
  const now=messages.find(m=>m.content.startsWith('NOW=')).content.slice(4)
  assert.ok(now)
  assert.ok(messages.some(m=>m.content==='NEXT='+now))
  assert.ok(messages.some(m=>m.content==='FINAL=fixed'))
  assert.ok(messages.some(m=>m.content==='AFTER=fixed'))
  assert.match(messages[0].content,/\{日期\} north/)
 }
 assert.deepEqual(a[0],b[0])
 assert.notEqual(a.find(m=>m.content.startsWith('NOW=')).content,b.find(m=>m.content.startsWith('NOW=')).content)
})
test('v4 does not move a dynamic assignment behind a dependent message',()=>{
 for(const value of ['{{time}}','{{random::red::green}}']){
  const extraDynamic=[
   presetRow('begin','{{setvar::theme::'+value+'}}BEGIN={{getvar::theme}}'),
   presetRow('end','END={{getvar::theme}}'),
  ]
  const result=compile({...v4,extraDynamic})
  const tail=result.contextAudit.blocks.find(b=>b.id==='dynamic-content')
  assert.deepEqual(tail.messageSources.map(s=>s.identifiers[0]),['begin','end'])
  const [a,b]=result.wire.messages.slice(-3,-1)
  assert.match(a.content,/^BEGIN=.+/)
  assert.equal(b.content,a.content.replace('BEGIN=','END='))
 }
})
test('v4 preserves dialogue barriers, strict order and volatility of squashed system messages',()=>{
 const extraDynamic=[presetRow('a','A={{time}}'),presetRow('b','B={{user}}'),presetRow('c','C={{user}}','assistant'),presetRow('d','D={{user}}')]
 const run=options=>compile({...v4,extraDynamic,...options}).contextAudit.blocks.find(b=>b.id==='dynamic-content').messages
 assert.deepEqual(run({}).map(m=>m.content[0]),['B','A','C','D'])
 assert.deepEqual(run({placementStrategy:'strict'}).map(m=>m.content[0]),['A','B','C','D'])
 const merged=compile({...v4,squash:true,extraDynamic:[presetRow('fixed','STATIC'),presetRow('time','CLOCK={{time}}')]})
 assert.doesNotMatch(merged.wire.messages[0].content,/CLOCK=/)
 assert.ok(merged.wire.messages.some(m=>m.content.includes('STATIC\nCLOCK=')))
})

test('dynamic dialogue order, macro dependencies and strict worldbook entries all survive tail placement',()=>{
 const extraDynamic=[{identifier:'who',role:'user',content:'DYNAMIC_USER={{user}};{{getvar::hint}}'},{identifier:'voice',role:'assistant',content:'DYNAMIC_ASSISTANT={{time}}'}]
 const result=compile({clock:true,extraDynamic,dynamicSystemPlacement:'tail'})
 const dynamic=result.contextAudit.blocks.find(b=>b.id==='dynamic-content').messages
 assert.deepEqual(dynamic.map(m=>m.role),['system','user','assistant']);assert.ok(dynamic[1].content.includes('harbor'))
 assert.deepEqual(result.wire.messages.slice(-4,-1),dynamic)
 for(const placementStrategy of ['strict','cache-first']){
  const worldbook={books:[{bookId:'dynamic-book',name:'Dynamic book',entries:[{uid:1,constant:true,position:0,role:0,content:'DYNAMIC_BOOK_BEFORE={{time}}'},{uid:2,constant:true,position:4,depth:1,role:0,content:'DYNAMIC_BOOK_DEPTH={{time}}'}]}]}
  const compiled=compile({clock:true,worldbook,placementStrategy,dynamicSystemPlacement:'tail'})
  const messages=compiled.wire.messages,lastChapter=messages.findLastIndex(m=>m.content.startsWith('【正式正文'))
  for(const tag of ['DYNAMIC_BOOK_BEFORE=','DYNAMIC_BOOK_DEPTH=']){const matches=messages.map((m,i)=>({m,i})).filter(({m})=>m.content.includes(tag));assert.equal(matches.length,1);assert.ok(matches[0].i>lastChapter&&matches[0].i<messages.length-1)}
  if(placementStrategy==='strict')assert.ok(compiled.contextAudit.worldbookTrace.placementReport.differences.some(d=>d.reason==='author-cache-priority-overrides-dynamic-position'))
 }
})

test('cache-priority previews replay the exact dynamic tail with message-granular storage',t=>{
 const {store}=fixture(t),result=compile({clock:true,dynamicSystemPlacement:'tail'}),saved=saveCompiledRequest(store,input(result))
 assert.deepEqual(compiledWire(store,loadCompiledRequest(store,saved.id)),result.wire)
 const block=saved.record.diagnostics.compiledContext.blocks.find(b=>b.id==='dynamic-content')
 assert.equal(loadCompiledContextBlock(store,block).find(m=>m.content.includes('DYNAMIC_TIME=')).role,'system')
 assert.equal(saved.record.diagnostics.worldbookTrace.systemMessageCompatibility,'cache-priority-stable-system-dynamic-tail')
})
test('replacement-in-history retains complete effective instructions, explicit lineage and stable older messages',()=>{
 const a=compile({clock:true,semantics:'replace-in-history'})
 const b=compile({n:3,clock:true,semantics:'replace-in-history',time:'2026-10-28T00:01:00.000Z',layoutState:a.contextAudit.layoutContinuation})
 assert.deepEqual(a.wire.messages.slice(0,-1),b.wire.messages.slice(0,a.wire.messages.length-1))
 const latest=b.wire.messages.filter(m=>m.role==='system').at(-1)
 assert.ok(latest.content.includes('STATIC_SYSTEM_RULE'));assert.ok(latest.content.includes('DYNAMIC_TIME='));assert.ok(latest.content.includes('任务中已注册'))
 const c=compile({n:4,clock:true,semantics:'replace-in-history',time:'2026-10-28T00:02:00.000Z',layoutState:b.contextAudit.layoutContinuation})
 assert.deepEqual(b.wire.messages.slice(0,-1),c.wire.messages.slice(0,b.wire.messages.length-1))
 const changed=sources(4);changed.currentProse[0].content='第1章新的正式版本。'
 const reset=compile({n:4,customSources:changed,clock:true,semantics:'replace-in-history',layoutState:c.contextAudit.layoutContinuation})
 assert.equal(reset.contextAudit.worldbookTrace.layoutReport.rebaseReason,'source-prefix-or-policy-changed')
 assert.equal(reset.wire.messages.filter(m=>m.role==='system').length,1)
 const invalid=compile({semantics:'replace-in-history',layoutState:{...a.contextAudit.layoutContinuation,updates:[null]}})
 assert.equal(invalid.contextAudit.worldbookTrace.layoutReport.rebaseReason,'source-prefix-or-policy-changed')
 const strict=compile({placementStrategy:'strict',semantics:'replace-in-history'})
 assert.equal(strict.contextAudit.worldbookTrace.layoutReport.rebaseReason,'strict-placement-requires-complete-leading-system')
})
test('per-message objects reuse complete old chapters; preview replay and text-template chunks are exact',t=>{
 const {root,store}=fixture(t),a=compile(),saved=saveCompiledRequest(store,input(a))
 assert.equal(saved.record.schemaVersion,3)
 assert.deepEqual(compiledWire(store,loadCompiledRequest(store,saved.id)),a.wire)
 const folder=join(root,'.novel-workshop/workflow-v2/compiled-blocks'),before=new Map(readdirSync(folder).map(name=>[name,statSync(join(folder,name)).mtimeMs]))
 const b=compile({n:3}),next=saveCompiledRequest(store,input(b))
 for(const [name,at]of before)assert.equal(statSync(join(folder,name)).mtimeMs,at)
 assert.ok(readdirSync(folder).length-before.size<=3,'only the new chapter and task should need content objects')
 const oldBlock=saved.record.diagnostics.compiledContext.blocks.find(b=>b.id==='current-unit-prose'),newBlock=next.record.diagnostics.compiledContext.blocks.find(b=>b.id==='current-unit-prose')
 assert.deepEqual(newBlock.messageTextIds.slice(0,2),oldBlock.messageTextIds)
 assert.equal(loadCompiledContextBlock(store,newBlock).length,3)
 const text=compile({n:3,protocol:'text-completion'}),textSaved=saveCompiledRequest(store,input(text))
 assert.deepEqual(compiledWire(store,textSaved.record),text.wire)
 const tampered=structuredClone(next.record);tampered.wire.model='other';assert.throws(()=>compiledWire(store,tampered),/不一致/)
 const id=next.record.wireMessageIds[0];writeFileSync(join(folder,`${id}.json`),JSON.stringify({messages:[{role:'system',content:'changed'}]}))
 assert.throws(()=>compiledWire(store,next.record),/已变化/)
 // Per-save deduplication must not trust previously verified disk contents on
 // the next call. Every unique content block is visited exactly once per save.
 const paths=[];const counted={...store,path:(path,mode)=>{if(mode==='write'&&path.includes('/compiled-blocks/'))paths.push(path);return store.path(path,mode)}}
 const repaired=saveCompiledRequest(counted,input(b));assert.deepEqual(compiledWire(store,repaired.record),b.wire)
 assert.equal(paths.length,new Set(paths).size)
})
test('layout series only retain dispatched immutable artifacts; persisted snapshots contain no cumulative prompt body',t=>{
 const {store}=fixture(t),a=compile({clock:true,semantics:'replace-in-history'}),saved=saveCompiledRequest(store,input(a)),key='a'.repeat(64)
 assert.equal(readPromptLayoutSeries(store,key),null)
 assert.equal(rememberPromptLayoutSeries({...store,path:(path,mode)=>{if(path.endsWith('prompt-layout-series.json')&&mode==='write')throw Error('denied');return store.path(path,mode)}},key,saved.id),false)
 rememberPromptLayoutSeries(store,key,saved.id)
 assert.deepEqual(loadLayoutContinuation(store,saved.record),readPromptLayoutSeries(store,key))
 const state=loadLayoutContinuation(store,saved.record)
 assert.ok(!JSON.stringify(saved.record).includes('STATIC_SYSTEM_RULE'))
 const next=compile({n:3,clock:true,semantics:'replace-in-history',time:'2026-10-28T00:02:00.000Z',layoutState:state})
 assert.ok(next.wire.messages.filter(m=>m.role==='system').at(-1).content.includes('STATIC_SYSTEM_RULE'))
})
test('production freeze selects v3 for new batches, keeps v2 for old batches and sends the saved preview exactly',async t=>{
 const {root}=fixture(t),service=await createDesktopService({home:root})
 try{
 const work=await service.call('library.create',{title:'冻结版本隔离测试',chapterCount:30}),workRoot=service.rootOf(work.id);seedTwenty({root:workRoot})
 const sent=[],generate=createWorkflowGenerator({presetLibrary:service.presetLibrary,connections:{resolve:async()=>({ok:true,revision:1,profile:{...profile,id:'mock',baseUrl:'https://example.test/v1'},adapter:{async *stream(request){sent.push(request.messages);yield {text:'守望者继续调查灯塔。',finish_reason:'stop'}}}})}})
 const request={root:workRoot,kind:'prose',mode:'generate',volume:'volume-01',number:2,targetLength:2500,generationTime:'2026-10-28T00:00:00.000Z',generationSeed:42}
 const frozen=await generate.freeze(request);assert.equal(frozen.profile.promptLayoutVersion,3);assert.equal(frozen.profile.dynamicSystemPlacement,'tail');assert.equal(frozen.profile.contextStrategyVersion,4)
 for(const version of [4,3,'previous-strategy','legacy-v3',2]){
  const old=structuredClone(frozen);if(version===2)delete old.profile.promptLayoutVersion
  if(version===3)old.profile.contextStrategyVersion=3
  if(version==='previous-strategy')old.profile.contextStrategyVersion=2
  if(version==='legacy-v3'){delete old.profile.dynamicSystemPlacement;delete old.profile.contextStrategyVersion}
  let diagnostics;for await(const chunk of generate({...request,frozenEnvironment:old,preview:true})){if(chunk.diagnostics)diagnostics=chunk.diagnostics}
  const store=createWorkflowStore(workRoot),record=loadCompiledRequest(store,diagnostics.compilationId),wire=compiledWire(store,record)
  assert.equal(record.schemaVersion,version===2?1:3)
  if(version!==2)assert.equal(record.diagnostics.worldbookTrace.layoutReport.dynamicSystemPlacement,version==='legacy-v3'?'model-policy':'tail')
  if(version!==2)assert.equal(record.diagnostics.worldbookTrace.layoutReport.contextStrategyVersion,version==='legacy-v3'?1:version==='previous-strategy'?2:version)
  for await(const chunk of generate({...request,frozenEnvironment:old,compilationId:diagnostics.compilationId})){}
  assert.deepEqual(sent.at(-1),wire.messages)
  assert.ok(!wire.messages.some(m=>m.content.includes('第3章的已发生剧情')))
 }
 assert.equal(sent.length,5)
 }finally{await service.close()}
})
test('imported preset output limits must be positive integers in both previews and dispatched requests',async t=>{
 const {root}=fixture(t),service=await createDesktopService({home:root})
 try{
  const work=await service.call('library.create',{title:'预设输出预算',chapterCount:15}),workRoot=service.rootOf(work.id)
  const sent=[],generate=createWorkflowGenerator({presetLibrary:service.presetLibrary,connections:{resolve:async()=>({ok:true,revision:1,profile:{...profile,id:'mock',baseUrl:'https://example.test/v1'},adapter:{async *stream(request){sent.push(request.max_tokens);yield {text:'守望者继续调查灯塔。',finish_reason:'stop'}}}})}})
  const request={root:workRoot,kind:'prose',mode:'generate',volume:'volume-01',number:1,targetLength:2500,generationTime:'2026-11-25T00:00:00.000Z',generationSeed:42}
  for(const [value,expected] of [[-2,8192],[7.5,8192],[true,8192],[[128],8192],['6144',6144],[16384,8192]]){
   await service.call('presets.import',{projectId:work.id,bind:true,name:'预算测试.json',text:JSON.stringify({openai_max_tokens:value,prompts:[],prompt_order:[]})})
   let diagnostics
   for await(const chunk of generate({...request,preview:true})){if(chunk.diagnostics)diagnostics=chunk.diagnostics}
   const store=createWorkflowStore(workRoot),record=loadCompiledRequest(store,diagnostics.compilationId)
   assert.equal(compiledWire(store,record).max_tokens,expected,JSON.stringify(value))
   assert.equal(diagnostics.promptAudit.outputReserve,expected)
   for await(const chunk of generate({...request,compilationId:diagnostics.compilationId})){}
   assert.equal(sent.at(-1),expected)
   if(value===-2){
    const legacy=saveCompiledRequest(store,{fingerprint:record.fingerprint,wire:{...compiledWire(store,record),max_tokens:-2},diagnostics:{...record.diagnostics,compiledContext:{blocks:record.diagnostics.compiledContext.blocks.map(block=>({...block,messages:loadCompiledContextBlock(store,block)}))}}})
    for await(const chunk of generate({...request,compilationId:legacy.id})){}
    assert.equal(sent.at(-1),8192)
   }
  }
 }finally{await service.close()}
})
test('system capability declarations bind to exact routes and are saved without credential data',async t=>{
 const {root}=fixture(t),service=createConnectionService({home:root})
 const route={baseUrl:'https://example.test/v1',model:'model',protocol:'chat-completion'},systemPolicy={semantics:'replace-in-history',evidence:'vendor-document-v1',binding:{...route}}
 assert.equal(boundSystemPolicy({...route,systemPolicy}).semantics,'replace-in-history')
 for(const change of [{baseUrl:'https://other.test/v1'},{model:'renamed'},{protocol:'text-completion'}])assert.equal(boundSystemPolicy({...route,...change,systemPolicy}).semantics,'unknown')
 let result=await service.read();result=await service.save({revision:result.revision,profile:{id:'test',name:'test',...route,systemPolicy,apiKey:'test-only'},defaults:{global:'test'}})
 assert.equal(result.ok,true);assert.equal(result.profiles[0].systemPolicy.semantics,'replace-in-history')
 const resolved=await service.resolve({});assert.equal(resolved.profile.systemPolicy.semantics,'replace-in-history');assert.ok(!('apiKey'in resolved.profile))
 result=await service.save({revision:result.revision,profile:{...result.profiles[0],baseUrl:'https://other.test/v1',apiKey:'other-test-only'}})
 assert.equal(result.profiles[0].systemPolicy.semantics,'unknown');service.dispose()
})
test('cache statistics weight reported tokens, exclude unknown counters and separate cancelled requests',()=>{
 const row=(prompt,hit,status='completed')=>({routeKey:'same',model:'model',stage:'prose',dispatched:true,status,usageNormalized:{promptTokens:prompt,cache:{hitTokens:hit}}})
 const groups=cacheUsageGroups([row(100,0),row(900,900),row(300,null),row(100,50,'cancelled'),{...row(10,10),preview:true}])
 const group=groups.find(g=>!g.cancelled);assert.equal(group.hitRate,.9);assert.equal(group.known,2);assert.equal(group.unknown,1)
 assert.equal(groups.find(g=>g.cancelled).hitRate,.5)
})
test('v3 audit exposes fragment mapping and compares persisted messages without reconstructing all bodies',t=>{
 const {root,store}=fixture(t),a=compile(),b=compile({n:3}),old=saveCompiledRequest(store,input(a)),current=saveCompiledRequest(store,input(b))
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());const audit=createPromptAudit({journal:db,rootOf:()=>root})
 const summary=audit.summary({projectId:'test',compilationId:current.id})
 assert.equal(summary.layout.version,'instruction-reference-v3');assert.equal(summary.blocks.length,11)
 const block=summary.blocks.find(b=>b.id==='current-unit-prose');assert.equal(block.fragments.length,3);assert.ok(block.fragments.every(f=>f.effectiveRole==='user'&&f.wireIndices.length===1))
 const comparison=audit.compare({projectId:'test',compilationId:current.id,previousCompilationId:old.id})
 assert.equal(comparison.firstSystemChanged,false);assert.ok(comparison.sameMessages>=5);assert.equal(comparison.routeComparable,true)
 assert.equal(audit.page({projectId:'test',compilationId:current.id,view:'block',blockId:'current-unit-prose',message:2}).text,b.contextAudit.blocks.find(b=>b.id==='current-unit-prose').messages[2].content)
 const record=audit.begin('test',{kind:'prose',number:4});record.chunk({diagnostics:{compilationId:current.id,routeKey:'route',model:'offline-model'},requestDispatched:true});record.chunk({providerDiagnostics:{id:'response-test'},usage:{prompt_tokens:100,prompt_cache_hit_tokens:0},finish_reason:'stop'});record.end()
 const list=audit.list({projectId:'test'});assert.equal(list.cacheStats.groups[0].hitRate,0);assert.equal(list.items[0].rawUsage.prompt_cache_hit_tokens,0);assert.equal(list.items[0].providerDiagnostics.id,'response-test')
})
test('32–43 chapter metadata replay keeps a fixed first system and only appends the newly adopted chapter',()=>{
 let previous
 for(let number=32;number<=43;number++){
  const data=sources(number-1);data.previousProse=data.currentProse.slice(0,30);data.currentProse=data.currentProse.slice(30)
  const current=compile({n:number-1,customSources:data})
  assert.ok(current.wire.messages.filter(m=>m.content.startsWith('【正式正文')).length===number-1)
  if(previous){assert.deepEqual(previous.wire.messages[0],current.wire.messages[0]);assert.deepEqual(previous.wire.messages.slice(0,-1),current.wire.messages.slice(0,-2))}
  previous=current
 }
})
test('SSE response identifiers are allowlisted without request headers or text',async()=>{
 const adapter=new OpenAICompatibleAdapter({baseUrl:'https://example.test',apiKey:'secret',model:'model',streamTransport:async function*(){yield 'data: '+JSON.stringify({id:'resp-1',model:'actual-model',system_fingerprint:'fp-1',authorization:'private',choices:[{delta:{content:'OK'},finish_reason:'stop'}],usage:{prompt_tokens:100,prompt_cache_hit_tokens:0}})+'\n';yield 'data: [DONE]\n'}})
 const chunks=[];for await(const chunk of adapter.stream(new GenerationRequest({model:'model',messages:[{role:'user',content:'Reply OK'}],max_tokens:32})))chunks.push(chunk)
 assert.deepEqual(chunks.find(c=>c.providerDiagnostics)?.providerDiagnostics,{id:'resp-1',model:'actual-model',system_fingerprint:'fp-1'})
 assert.equal(chunks.find(c=>c.usage)?.usage.prompt_cache_hit_tokens,0)
 const noisy=new OpenAICompatibleAdapter({baseUrl:'https://example.test',apiKey:'secret',model:'model',streamTransport:async function*(){for(let i=0;i<2000;i++)yield 'data: '+JSON.stringify({id:`changing-${i}`,model:'model',choices:[{delta:{content:'线索'},finish_reason:i===1999?'stop':null}]})+'\n';yield 'data: [DONE]\n'}})
 let metadataEvents=0;for await(const chunk of noisy.stream(new GenerationRequest({model:'model',messages:[{role:'user',content:'Reply OK'}],max_tokens:32})))if(chunk.providerDiagnostics)metadataEvents++
 assert.equal(metadataEvents,8,'changing provider identifiers must not cause per-token journal writes')
})
