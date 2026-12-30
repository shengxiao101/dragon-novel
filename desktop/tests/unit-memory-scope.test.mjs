import test from 'node:test'
import assert from 'node:assert/strict'
import {collectContextSources} from '../packages/novel-domain/legacy/src/host/unified-context-sources.js'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment,compilePromptRequest} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'

function fixture(){
 const volumes=['volume-01','volume-02'].map(id=>({id,chapterCount:45})),prose=[],cards=[]
 for(const v of volumes){
  for(let number=1;number<=45;number++)prose.push({id:`${v.id}-chapter-${number}`,volume:v.id,number,text:`实际正文${number}`,adopted:true,version:`${v.id}-${number}`})
  for(let number=1;number<=3;number++){
   const chapters=prose.filter(p=>p.volume===v.id&&Math.ceil(p.number/15)===number)
   cards.push({id:`${v.id}-memory-${number}`,type:'unit-memory',volume:v.id,number,status:'formal',version:`memory-version-${v.id}-${number}`,title:'有效单元记忆',content:`MEMORY_${v.id}_${number}`,sourceChapterIds:chapters.map(p=>p.id),sourceVersions:Object.fromEntries(chapters.map(p=>[p.id,p.version]))})
  }
 }
 return {project:{volumes,cards},runtime:{prose,jobs:[],facts:[]}}
}
const ids=source=>source.memories.map(m=>m.id)

test('chapter and volume boundaries include only strictly preceding units, even when all future units are complete',()=>{
 const data=fixture()
 const cases=[['volume-01',1,[]],['volume-01',11,[]],['volume-01',15,[]],['volume-01',16,['volume-01-memory-1']],['volume-01',30,['volume-01-memory-1']],['volume-01',31,['volume-01-memory-1','volume-01-memory-2']],['volume-02',1,['volume-01-memory-1','volume-01-memory-2','volume-01-memory-3']],['volume-02',16,['volume-01-memory-1','volume-01-memory-2','volume-01-memory-3','volume-02-memory-1']]]
 for(const [volume,number,expected]of cases){
  const result=collectContextSources({kind:'prose',volume,number},data)
  assert.deepEqual(ids(result),expected,`${volume}:${number}`)
  const excluded=result.excluded.filter(e=>e.reason==='memory-not-before-target-unit')
  assert.equal(excluded.length,6-expected.length)
  assert.ok(!result.warnings.some(w=>w.unit===Math.ceil(number/15)&&w.volume===volume),'当前单元被排除不应报告记忆缺失')
 }
})

test('prose, temporary outline, review and validation share the same memory window',()=>{
 for(const kind of ['prose','prose-outline','review','prose-validation']){
  const result=collectContextSources({kind,volume:'volume-01',number:20},fixture())
  assert.deepEqual(ids(result),['volume-01-memory-1'],kind)
 }
})

test('memory generation excludes its own and future units; inheritance and preparation only see earlier volumes',()=>{
 const data=fixture()
 assert.deepEqual(ids(collectContextSources({kind:'unit-memory',volume:'volume-01',unit:2,number:30},data)),['volume-01-memory-1'])
 const previousVolume=['volume-01-memory-1','volume-01-memory-2','volume-01-memory-3']
 assert.deepEqual(ids(collectContextSources({kind:'character-inherit',contextProfile:'character',volume:'volume-02',number:1},data)),previousVolume)
 assert.deepEqual(ids(collectContextSources({kind:'preparation',phase:'P6',volume:'volume-02',number:2},data)),previousVolume)
})

test('previous-unit memories still require valid source chapters',()=>{
 const data=fixture();data.runtime.prose[0].needsReview=true
 const result=collectContextSources({kind:'prose',volume:'volume-01',number:31},data)
 assert.deepEqual(ids(result),['volume-01-memory-2'])
 assert.ok(result.excluded.some(e=>e.id==='volume-01-memory-1'&&e.reason==='invalid-unit-memory'))
})

const revision=createRevision({sourceName:'memory-scope.json',rawText:JSON.stringify({prompts:[{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'chatHistory',enabled:true}]}]})})
const profile={model:'test-model',contextLimit:131072,outputReserve:8192,protocol:'chat-completion',capabilities:{supported:['max_tokens']}}
const environment={time:'2026-10-23T00:00:00.000Z',randomSeed:42}
function frozenSources(){
 const data=fixture()
 return {global:[],world:[],volume:[],memories:data.project.cards,previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-02',chapter:31,unit:3,index:5}}
}

test('the pure compiler filters frozen sources using the task target, not a stale cursor',()=>{
 const sources=frozenSources(),before=structuredClone(sources)
 const early=createPromptSnapshot({kind:'prose',volume:'volume-01',number:11},{sources})
 assert.deepEqual(ids(early.sources),[])
 assert.equal(early.blocks.find(b=>b.id==='completed-unit-memories').content,'')
 const context=createPromptSnapshot({kind:'prose',volume:'volume-01',number:16},{sources})
 assert.deepEqual(ids(context.sources),['volume-01-memory-1'])
 const result=compilePrompt(context,{revision,environment:buildMacroEnvironment(environment),profile,outputLimit:4096})
 assert.equal(result.blocked,false)
 const wire=JSON.stringify(result.wire.messages)
 assert.match(wire,/MEMORY_volume-01_1/)
 for(const marker of ['MEMORY_volume-01_2','MEMORY_volume-01_3','MEMORY_volume-02_1'])assert.ok(!wire.includes(marker),marker)
 assert.deepEqual(sources,before,'编译不得改写调用方的冻结资料')
})

test('the public snapshot-in API and missing memory coordinates cannot bypass the scope rule',()=>{
 const sources=frozenSources();sources.memories.push({id:'unknown-position',version:'v',content:'UNKNOWN_MEMORY'})
 const request=compilePromptRequest({contractVersion:'prompt-compile-v1',task:{kind:'prose',target:{volume:'volume-01',chapter:16}},sources,preset:JSON.parse(JSON.stringify(revision)),profile,environment,outputLimit:4096})
 const wire=JSON.stringify(request.wire.messages)
 assert.match(wire,/MEMORY_volume-01_1/)
 assert.ok(!wire.includes('UNKNOWN_MEMORY'))
 assert.ok(!wire.includes('MEMORY_volume-01_2'))
 assert.equal(request.contextAudit.blocks.find(b=>b.id==='completed-unit-memories').sourceIds.length,1)
})
