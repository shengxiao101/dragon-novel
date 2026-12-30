import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/index.mjs'

async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-fact-compat-')),calls=[],requests=[]
 const service=await createDesktopService({home,generate:async function*(input){calls.push(input.kind);requests.push(input);if(input.kind==='prose-validation')yield {text:JSON.stringify({protocol:'prose-validation-v1',inputHash:input.validationInput.inputHash,changed:false,issues:[],changes:[],remaining:[],decisions:[],facts:[]}),finish_reason:'stop'};else yield {text:'守望者沿旧航道前往码头，继续调查来信的来源。'.repeat(30),finish_reason:'stop'}}})
 let repository;t.after(async()=>{await service.close();repository?.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
 const work=await service.call('library.create',{title:'章节事实兼容',chapterCount:15}),root=service.rootOf(work.id),store=createWorkflowStore(root)
 for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'全书创作基线。'})
 const character=store.saveCard({id:'keeper',type:'character',volume:'volume-01',title:'守望者',character:{status:'confirmed',state:{name:'守望者',resources:['旧地图'],knowledge:['旧航道'],currentCondition:'守护灯塔'},asOf:{volume:'volume-01',number:0},effectiveFrom:{volume:'volume-01',number:1}}})
 const write=input=>service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input})
 await write({action:'complete-phase',volume:'volume-01',phase:'P3',skip:true})
 store.saveCard({type:'volume-outline',volume:'volume-01',title:'本卷航线调查',content:'本卷追查来信来源。'})
 store.saveCard({type:'unit',volume:'volume-01',number:1,title:'第一单元',content:'第一单元调查航线。'})
 store.saveChapterCollection({volume:'volume-01',number:1,title:'单元章节设定',unitSummary:'第一单元的调查安排。',content:'第一单元的调查安排。',chapters:Array.from({length:15},(_,i)=>({number:i+1,title:`第${i+1}章`,content:'本章调查来信的线索。'}))})
 await write({action:'save-prose',volume:'volume-01',number:1,text:'守望者在灯塔收到了航线来信和铜铃。',adopt:true,expectedVersion:null})
 repository=createWorkflowSqliteRepository(root)
 const setFacts=entries=>{const state=repository.read(),fact=state.facts[0];fact.fields=entries.map(entry=>({entity:'守望者',characterId:character.characterId,quote:fact.text,operation:'set',certainty:'asserted',confirmed:true,...entry}));state.revision++;repository.write(state);return structuredClone(fact.fields)}
 const states=()=>service.call('workflow.inspect',{projectId:work.id,query:{charactersOnly:true,volume:'volume-01',number:2}}).then(v=>v.characterStates.find(c=>c.characterId===character.characterId))
 return {service,work,repository,store,character,calls,requests,write,setFacts,states}
}

test('existing scalar list facts append without erasing known state; hypotheses remain history without blocking',async t=>{
 const f=await fixture(t),facts=f.setFacts([{field:'knowledge',value:'新航线情报'},{field:'resources',value:'新收到的铜铃'},{field:'currentCondition',value:'已抵达码头'},{field:'currentCondition',value:'猜测已经失踪',certainty:'hypothesis'},{field:'resources',value:'旧地图',operation:'remove',certainty:'negated'}])
 const projected=await f.states();assert.deepEqual(projected.conflicts,[]);assert.equal(projected.needsReview,false)
 assert.deepEqual(projected.state.knowledge,['旧航道','新航线情报']);assert.deepEqual(projected.state.resources,['旧地图','新收到的铜铃']);assert.equal(projected.state.currentCondition,'已抵达码头')
 assert.equal(projected.provenance.length,3);assert.deepEqual(f.repository.read().facts[0].fields,facts,'只读兼容不应改写已采纳的原始事实')
})

test('explicit array replacement and removal keep their meaning; malformed facts remain pending without blocking prose',async t=>{
 const f=await fixture(t);f.setFacts([{field:'resources',value:['新背包']},{field:'resources',operation:'add',value:'铜铃'},{field:'resources',operation:'remove',value:'新背包'},{field:'knowledge',value:['新航线']},{field:'currentCondition',value:'尚未确认的变化',confirmed:false},{field:'customFields',value:'不能自动覆盖作者自定义字段'}])
 const projected=await f.states();assert.deepEqual(projected.state.resources,['铜铃']);assert.deepEqual(projected.state.knowledge,['新航线']);assert.equal(projected.state.currentCondition,'守护灯塔');assert.equal(projected.conflicts.length,2)
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:2,count:1,targetLength:100})
 let job;for(let i=0;i<200;i++){job=f.repository.read().jobs.find(j=>j.id===started.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 assert.equal(job.state,'completed',job.reason);assert.equal(f.calls[0],'prose');assert.ok(f.calls.includes('prose-validation'));assert.ok(!f.requests[0].knownFacts.some(fact=>fact.includes('尚未确认的变化')))
})

test('chapter two generates and validates with retained chapter-one facts, without rewriting cards or earlier prose',async t=>{
 const f=await fixture(t),facts=f.setFacts([{field:'knowledge',value:'来信中的新航线'},{field:'resources',value:'新铜铃'},{field:'currentCondition',value:'可能是暗访者',certainty:'hypothesis'}]),before=f.repository.read().prose[0],card=f.store.getCard(f.character.id)
 await f.write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:0},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:2,count:1,targetLength:100})
 let job;for(let i=0;i<200;i++){job=f.repository.read().jobs.find(j=>j.id===started.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 assert.equal(job.state,'completed',job.reason);assert.deepEqual(f.calls,['prose','prose-validation']);assert.equal(f.repository.read().prose.find(p=>p.number===2).adopted,true)
 assert.deepEqual(f.repository.read().prose.find(p=>p.number===1),before);assert.deepEqual(f.repository.read().facts.find(p=>p.number===1).fields,facts);assert.equal(f.store.getCard(f.character.id).version,card.version)
})


function addPerson(f,name,aliases=[],number=1){return f.store.saveCard({type:'character',volume:'volume-01',title:name,character:{status:'confirmed',state:{name,aliases},asOf:{volume:'volume-01',number:number-1},effectiveFrom:{volume:'volume-01',number}}})}

test('missing relationship target resolves one known name or alias, preserves other relationships and raw facts',async t=>{
 const f=await fixture(t),target=addPerson(f,'林晚',['晚姑娘']),other=addPerson(f,'巡守'),card=f.store.getCard(f.character.id)
 f.store.saveCard({...card,expectedVersion:card.version,character:{...card.character,state:{...card.character.state,relationships:[{targetCharacterId:other.characterId,description:'原有巡守关系'}]}}})
 const facts=f.setFacts([{field:'relationships',value:'与林晚为来信调查中的临时同行'},{field:'关系',value:'与晚姑娘已建立相互信任的同行关系'}]),projected=await f.states()
 assert.deepEqual(projected.conflicts,[]);assert.deepEqual(projected.state.relationships,[{targetCharacterId:other.characterId,description:'原有巡守关系'},{targetCharacterId:target.characterId,description:'与晚姑娘已建立相互信任的同行关系'}]);assert.deepEqual(f.repository.read().facts[0].fields,facts)
})

test('relationship fallback does not guess ambiguous, self, future or invalid explicit targets, or infer removals',async t=>{
 const f=await fixture(t);addPerson(f,'林晚',['小林']);addPerson(f,'林舟',['小林']);addPerson(f,'后来者',[],3)
 for(const entry of [{value:'与小林为同行'},{value:'与林晚和林舟结伴调查'},{value:'与守望者为同行'},{value:'与后来者为同行'},{value:'与林晚为同行',targetCharacterId:'char-missing'},{value:'与林晚不再同行',operation:'remove'}]){
  f.setFacts([{field:'relationships',...entry}]);const projected=await f.states();assert.equal(projected.conflicts.length,1,JSON.stringify(entry));assert.deepEqual(projected.state.relationships,[])
 }
})

test('explicit known relationship targets remain authoritative and explicit removals keep their meaning',async t=>{
 const f=await fixture(t),target=addPerson(f,'林晚'),other=addPerson(f,'巡守')
 f.setFacts([{field:'relationships',targetCharacterId:other.characterId,value:'林晚的来信由巡守保管'},{field:'relationships',targetCharacterId:target.characterId,value:'同行调查'},{field:'relationships',targetCharacterId:target.characterId,operation:'remove',value:''}]);const projected=await f.states()
 assert.deepEqual(projected.conflicts,[]);assert.deepEqual(projected.state.relationships,[{targetCharacterId:other.characterId,description:'林晚的来信由巡守保管'}])
})

test('rewriting chapter thirteen succeeds with an earlier relationship missing its uniquely named target id',async t=>{
 const f=await fixture(t),target=addPerson(f,'林晚');await f.write({action:'complete-phase',volume:'volume-01',phase:'P3',skip:true})
 for(let number=2;number<=13;number++)await f.write({action:'save-prose',volume:'volume-01',number,text:`第${number}章已经采纳的灯塔调查正文。`,adopt:true,expectedVersion:null})
 const facts=f.setFacts([{field:'relationships',value:'与林晚为来信调查中的同行关系'}]),original=f.repository.read().prose.find(p=>p.number===13),card=f.store.getCard(target.id)
 await f.write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:0},expectedRevision:0})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-01',start:13,count:1,targetLength:100,regenerate:true})
 let job;for(let i=0;i<250;i++){job=f.repository.read().jobs.find(j=>j.id===started.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 assert.equal(job.state,'completed',job.reason);assert.deepEqual(f.calls,['prose','prose-validation']);assert.notEqual(f.repository.read().prose.find(p=>p.number===13).version,original.version);assert.equal(f.repository.read().prose.filter(p=>p.adopted).length,13);assert.deepEqual(f.repository.read().facts.find(p=>p.number===1).fields,facts);assert.equal(f.store.getCard(target.id).version,card.version)
})
