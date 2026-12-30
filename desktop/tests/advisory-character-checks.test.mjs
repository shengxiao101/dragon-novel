import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'
import {createWorkflowService} from '../packages/novel-domain/index.mjs'
import {getProjectWorkflow as pureWorkflow} from '../packages/prompt-compiler/src/host/volume-workflow-state.js'
import {getProjectWorkflow as domainWorkflow} from '../packages/novel-domain/legacy/src/host/volume-workflow-state.js'
import {collectContextSources} from '../packages/prompt-compiler/src/host/unified-context-sources.js'

async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-advisory-')),calls=[]
 const service=await createDesktopService({home,generate:async function*(input){calls.push(input.kind);yield {text:'守望者循着来信中的地址，踏上新的航线，继续调查灯塔的往事。'.repeat(8),finish_reason:'stop'}}})
 let repository;t.after(async()=>{await service.close();repository?.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
 const work=await service.call('library.create',{title:'角色状态提示验收',volumeCount:2,chapterCount:30}),root=service.rootOf(work.id)
 const {store,character}=seedTwenty({root},{through:30});repository=createWorkflowSqliteRepository(root)
 const state=repository.read();state.jobs=[];state.revision++;repository.write(state)
 const write=input=>service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input})
 return {home,root,service,work,store,character,repository,write,calls}
}

test('P2/P3 dependency warnings do not relock later phases; ambiguous duplicate character identity still blocks',async t=>{
 const f=await fixture(t),card=f.store.getCard(f.character.id)
 const project=f.store.read(),runtime=f.repository.read()
 const stale={...card,needsReview:true,status:'needs-review'},world={id:'world',type:'world',volume:'volume-01',version:'w1',title:'世界规则',content:'作者保存的规则。',needsReview:true,status:'needs-review'}
 const updated={...project,cards:[...project.cards.filter(c=>c.id!==card.id),stale,world]}
 for(const workflow of [pureWorkflow,domainWorkflow]){
  const first=workflow(updated,runtime).volumes[0]
  assert.equal(first.phases.P2.complete,true,'P2:'+JSON.stringify(first.phases.P2));assert.equal(first.phases.P3.complete,true,'P3:'+JSON.stringify(first.phases.P3));assert.equal(first.phases.P4.allowed,true,'P4:'+JSON.stringify(first.phases.P4))
  assert.ok(!first.blockingItems.some(i=>i.code==='CHARACTERS_INCOMPLETE'))
  const duplicate={...stale,id:'duplicate',needsReview:false,status:'confirmed'}
  const ambiguous=workflow({...updated,cards:[...updated.cards,duplicate]},runtime).volumes[0]
  assert.equal(ambiguous.phases.P2.complete,false)
  assert.ok(ambiguous.phases.P2.conflicts.some(c=>c.code==='CHARACTER_CARD_DUPLICATE'))
  const staleExit={characterWorkflow:{roster:{[card.characterId]:{exitAt:{volume:'volume-01',number:0},exitNeedsReview:true}}}}
  const stillAmbiguous=workflow({...updated,cards:[...updated.cards,duplicate]},{...runtime,...staleExit}).volumes[0]
  assert.equal(stillAmbiguous.phases.P2.complete,false)
 }
 const sources=collectContextSources({kind:'prose',volume:'volume-01',number:2},{project:updated,runtime})
 assert.ok(sources.volume.some(c=>c.id===card.id));assert.ok(sources.world.some(c=>c.id==='world'))
})

test('a later volume can proceed without copying every earlier character or confirming stale exit evidence',async t=>{
 const f=await fixture(t),{repository,store}=f
 repository.writeAux('character-runtime',{jobs:[],casts:{},closures:{},migrations:[],roster:{[f.character.characterId]:{exitAt:{volume:'volume-01',number:29},exitSourceHash:'old-source'}}})
 await f.write({action:'complete-phase',phase:'P2',volume:'volume-02',skip:true})
 await f.write({action:'complete-phase',phase:'P3',volume:'volume-02',skip:true})
 store.saveCard({type:'volume-outline',volume:'volume-02',title:'第二卷规划',content:'继续调查航线。'})
 for(let unit=1;unit<=2;unit++){
  store.saveCard({type:'unit',volume:'volume-02',number:unit,title:'调查单元',content:'逐步追查来信。'})
  store.saveChapterCollection({volume:'volume-02',number:unit,title:'单元章节',unitSummary:'航线调查',content:'航线调查',chapters:Array.from({length:15},(_,i)=>({number:(unit-1)*15+i+1,title:'新的线索',content:'继续追查。'}))})
 }
 const read=await f.service.call('workspace.read',{projectId:f.work.id,query:{volume:'volume-02',kind:'prose'}})
 assert.equal(read.workflowGate.preparationComplete,true)
 const overview=domainWorkflow(store.read(),{...repository.read(),characterWorkflow:{roster:{[f.character.characterId]:{exitAt:{volume:'volume-01',number:29},exitNeedsReview:true}}}})
 assert.ok(overview.volumes[1].phases.P2.characterCoverage.issues.length)
 await f.write({action:'save-prose-validation',expectedRevision:0,policy:{rounds:0,autoRetry:0,authorFirst:false}})
 const started=await f.write({action:'start',kind:'prose',volume:'volume-02',start:1,count:1,targetLength:100})
 let job;for(let i=0;i<250;i++){job=repository.read().jobs.find(j=>j.id===started.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 assert.equal(job.state,'completed',job.reason);assert.deepEqual(f.calls,['prose'])
 assert.equal(repository.read().prose.find(c=>c.volume==='volume-02'&&c.number===1).adopted,true)
})

test('changing a saved character or cast keeps formal prose and facts usable without mass review flags',async t=>{
 const f=await fixture(t),before=f.repository.read(),card=f.store.getCard(f.character.id)
 await f.write({action:'character-save',volume:'volume-01',revisionMode:'historical',card:{...card,expectedVersion:card.version,character:{...card.character,state:{...card.character.state,currentCondition:'准备追查下一封来信'}}}})
 await f.write({action:'character-cast',volume:'volume-01',excluded:[f.character.characterId]})
 const after=f.repository.read()
 assert.deepEqual(after.prose,before.prose);assert.deepEqual(after.facts,before.facts)
 await assert.rejects(f.write({action:'character-save',volume:'volume-01',revisionMode:'historical',card:{...card,expectedVersion:card.version}}),/版本|变化/)
})


test('confirming a character fact updates that fact without marking later formal chapters as invalid',async t=>{
 const f=await fixture(t),before=f.repository.read(),fact=before.facts.find(c=>c.number===5),workflow=createWorkflowService({home:f.home})
 try{
  const input={action:'character-confirm-facts',chapterId:fact.chapterId,expectedSourceHash:fact.sourceHash,expectedMemoryHash:fact.memoryHash,decisions:fact.fields.map(field=>({decision:'include',characterId:f.character.characterId,field:field.field,operation:'add'}))}
  const result=workflow.write(f.root,input)
  assert.equal(result.ok,true);assert.deepEqual(f.repository.read().prose,before.prose)
  assert.notEqual(f.repository.read().facts.find(c=>c.number===5).memoryHash,fact.memoryHash)
  assert.throws(()=>workflow.write(f.root,input),/版本|变化/)
 }finally{workflow.dispose()}
})
