import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {getProjectWorkflow} from '../packages/novel-domain/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'

const role=name=>({title:name,content:`${name}驻守海岸灯塔，寻找失散亲人。`,origin:'adapted',evidence:[],state:{name,identity:'海岸守望者',appearance:'银发紫眸',personality:'谨慎坚定',motivation:'寻找失踪亲人',currentCondition:'等待商船来信'}})
async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-auto-stage-')),generate=async function*(input){yield{text:JSON.stringify({discussion:'独立候选提案',cards:input.phase==='P2'?[role('沈舟'),role('林晚')]:[{type:'world',title:'北岬灯塔',key:'tower',content:'地点：北方海岸的蓝色引航灯塔。'},{type:'world',title:'潮汐港口',key:'port',content:'地点：商船停泊的南侧港湾与潮汐航道。'}],plots:[]}),finish_reason:'stop'}},service=await createDesktopService({home,generate})
 t.after(async()=>{await service.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'阶段自动解锁',chapterCount:15}),store=createWorkflowStore(service.rootOf(work.id)),call=(method,input={})=>service.call(method,{projectId:work.id,...input}),write=input=>call('workflow.write',{requestId:crypto.randomUUID(),input})
 for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'正式的全书创作基线。'})
 const gates=async()=> (await call('workspace.read',{query:{volume:'volume-01',phase:'P2',kind:'preparation'}})).workflowGate
 const start=async phase=>{const result=await write({action:'start',kind:'preparation',phase,volume:'volume-01'});for(let i=0;i<150;i++){const {job}=await call('workflow.inspect',{query:{jobId:result.job.id}});if(job.state!=='running'){assert.equal(job.state,'completed',job.reason);return job}await new Promise(r=>setTimeout(r,10))}throw Error('候选生成未完成')}
 return {store,call,write,gates,start}
}
test('saving one candidate unlocks P3/P4 without receipts, while pending candidates stay unadopted',async t=>{
 const f=await fixture(t);assert.equal((await f.gates()).phases.P3.navigationAllowed,false)
 const p2=await f.start('P2');assert.equal((await f.gates()).phases.P2.complete,false);assert.equal((await f.gates()).phases.P3.navigationAllowed,false)
 await f.write({action:'adopt-cards',jobId:p2.id,indices:[0]});let gates=await f.gates();assert.equal(gates.phases.P2.complete,true);assert.equal(gates.phases.P3.navigationAllowed,true);assert.equal(f.store.read().phaseCompletions?.['volume-01:P2'],undefined)
 const retained=(await f.call('workflow.inspect',{query:{jobId:p2.id}})).job.candidates.cards;assert.ok(retained[0].adoptedId);assert.ok(!retained[1].adoptedId&&!retained[1].discarded)
 const p3=await f.start('P3');assert.equal((await f.gates()).phases.P4.navigationAllowed,false);await f.write({action:'adopt-cards',jobId:p3.id,indices:[0]});gates=await f.gates();assert.equal(gates.phases.P3.complete,true);assert.equal(gates.phases.P4.navigationAllowed,true);assert.equal(f.store.read().phaseCompletions?.['volume-01:P3'],undefined)
 const world=f.store.cards({type:'world'})[0];await f.write({action:'save-card',volume:'volume-01',card:{...world,content:world.content+'新增灯塔守护规则。',expectedVersion:world.version}});assert.equal((await f.gates()).phases.P3.complete,true)
 const character=f.store.cards({type:'character'})[0];await f.write({action:'save-card',volume:'volume-01',card:{...character,expectedVersion:character.version,character:{...character.character,state:{...character.character.state,appearance:'银发束成马尾，佩戴铜铃。'}}}})
 gates=await f.gates();assert.equal(gates.phases.P2.complete,true);assert.equal(gates.phases.P3.complete,true);assert.equal(gates.phases.P4.navigationAllowed,true)
})
test('empty stages require explicit no-additions, and upstream changes do not revoke that author choice',async t=>{
 const f=await fixture(t);let gates=await f.gates();assert.equal(gates.phases.P2.complete,false)
 await f.write({action:'complete-phase',phase:'P2',volume:'volume-01',skip:true});gates=await f.gates();assert.equal(gates.phases.P2.complete,true);assert.equal(gates.phases.P3.navigationAllowed,true);assert.equal(gates.phases.P3.complete,false)
 await f.write({action:'complete-phase',phase:'P3',volume:'volume-01',skip:true});assert.equal((await f.gates()).phases.P4.navigationAllowed,true)
 const upstream=f.store.cards({type:'direction'})[0];f.store.saveCard({...upstream,content:'全书基线已经改变。',expectedVersion:upstream.version});assert.equal((await f.gates()).phases.P2.complete,true)
})
test('saved cards retain identity/validity/activity guards while review and coverage diagnostics stay advisory',async t=>{
 const f=await fixture(t),card=f.store.saveCard({type:'character',title:'沈舟',volume:'volume-01',character:{status:'confirmed',state:{name:'沈舟',identity:'海岸守望者'}}}),project=f.store.read(),before=structuredClone(project)
 const phase=(p=project,runtime={})=>getProjectWorkflow(p,runtime).volumes[0].phases
 assert.equal(phase().P2.complete,true);assert.deepEqual(f.store.read(),before)
 const oldReceipt={...project,phaseCompletions:{'volume-01:P2':{inputHash:'old',savedVersions:{[card.id]:'old'}}}};assert.equal(phase(oldReceipt).P2.complete,true)
 for(const patch of [{missing:true},{status:'draft'}]){const invalid={...project,cards:project.cards.map(c=>c.id===card.id?{...c,...patch}:c)};assert.equal(phase(invalid).P2.complete,false)}
 const reviewed={...project,cards:project.cards.map(c=>c.id===card.id?{...c,needsReview:true}:c)};assert.equal(phase(reviewed).P2.complete,true);assert.ok(phase(reviewed).P2.staleCardIds.includes(card.id))
 const duplicate={...project,cards:[...project.cards,card]};assert.equal(phase(duplicate).P2.complete,false)
 assert.equal(phase(project,{jobs:[{id:'running',kind:'preparation',phase:'P2',volume:'volume-01',state:'running'}]}).P2.complete,false)
 const incomplete={...project,cards:project.cards.map(c=>c.id===card.id?{...c,character:{...c.character,status:'candidate'}}:c)};assert.equal(phase(incomplete).P2.complete,true);assert.ok(phase(incomplete).P2.characterCoverage.issues.length)
})
