import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {parsePreparationCandidates} from '../packages/novel-domain/legacy/src/host/workflow-v2-candidates.js'
import {planPreparationImprovement} from '../packages/novel-domain/legacy/src/host/preparation-improvement.js'
import {buildTaskContract} from '../packages/novel-domain/legacy/src/host/unified-task-contract.js'
import {taskDescriptor,createPromptSnapshot} from '../packages/prompt-compiler/index.mjs'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository,createWorkflowStore} from '../packages/project-store/index.mjs'
const proposal=(i=1)=>({title:`守望者${i}`,content:`守望者${i}的独立人物资料`,origin:'adapted',evidence:[],state:{name:`守望者${i}`,identity:'灯塔守望者',appearance:'银发紫眸',personality:'谨慎坚定',motivation:'寻找失踪的亲人',currentCondition:'驻守海港灯塔'},plan:'未来调查来信',authorNotes:{notes:'作者待采纳的提案',secrets:''}})
const reply=amount=>JSON.stringify({discussion:amount?'按故事需要整理人物':'当前无需新增人物',cards:Array.from({length:amount},(_,i)=>proposal(i+1)),plots:[]})
const options={phase:'P2',mode:'adapt',count:5,characterGenerationVersion:1}
const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:1,unit:1,index:0}}
test('P2 accepts more or fewer roles than the reference, without requiring allowPartial or truncating cards',()=>{
 for(const amount of [0,2,5,6,21]){const parsed=parsePreparationCandidates(reply(amount),options);assert.equal(parsed.cards.length,amount);assert.equal(parsed.missingCount,0)}
 assert.equal(parsePreparationCandidates(reply(8),{...options,count:undefined}).cards.length,8)
 assert.equal(parsePreparationCandidates(reply(6),{...options,planningVersion:1}).cards.length,6)
 assert.deepEqual(planPreparationImprovement(reply(0),options).targets,[])
})
test('multi-role plots without an explicit owner stay batch-level until all roles are adopted',()=>{
 const plots=[{key:'shared',title:'海上迷雾',content:'迷雾笼罩灯塔。'}]
 const {cards}=parsePreparationCandidates(JSON.stringify({cards:[proposal(1),{...proposal(2),plotRefs:['shared']}],plots}),options)
 assert.deepEqual(cards[0].plotRefs,[])
 assert.equal(cards[1].plotRefs.length,1)
})
test('quantity flexibility preserves role structure, concrete profiles, source evidence and transport completeness',()=>{
 const bad=proposal();bad.state.abilities='必须是数组';assert.throws(()=>parsePreparationCandidates(JSON.stringify({cards:[bad]}),options),/abilities/)
 const empty=proposal();empty.state.motivation='待定';assert.throws(()=>parsePreparationCandidates(JSON.stringify({cards:[empty]}),options),/动机/)
 const extracted={...proposal(),origin:'extracted',evidence:['编造引文']};assert.throws(()=>parsePreparationCandidates(JSON.stringify({cards:[extracted]}),{...options,mode:'extract',sourceId:'source',sourceText:'真实来源文字'}),/来源证据/)
 assert.throws(()=>parsePreparationCandidates('{"cards":[',options),/JSON/)
 assert.throws(()=>parsePreparationCandidates(reply(151),options),/cards/)
})
test('fixed global and planning card counts remain strict',()=>{
 assert.throws(()=>parsePreparationCandidates(reply(2),{phase:'P0',blueprintVersion:1}),/固定 4/)
 assert.throws(()=>parsePreparationCandidates(JSON.stringify({cards:[{type:'unit',number:1,title:'单元一',content:'内容'}]}),{phase:'P5',count:2,planningVersion:1}),/固定 2/)
})
test('P2 compiler describes reference counts in words and removes the hard maxCards descriptor',()=>{
 for(const count of [undefined,5]){
  const input={kind:'preparation',phase:'P2',mode:'adapt',volume:'volume-01',...(count?{count}:{})},descriptor=taskDescriptor(input),snapshot=createPromptSnapshot({...input,task:descriptor},{sources}),text=buildTaskContract(input)
  assert.equal(descriptor.limits.maxCards,undefined);assert.equal(descriptor.output.count,count);assert.match(text,/按需生成/);assert.match(text,/plotRefs/);assert.match(JSON.stringify(snapshot),/plotRefs/);assert.doesNotMatch(text,/共生成5张|数量和长度限制：5项/)
  if(count)assert.match(text,/参考约5人/)
  assert.ok(snapshot)
 }
 const extraction=buildTaskContract({kind:'preparation',phase:'P2',mode:'extract',count:1});assert.match(extraction,/来源中实际存在/);assert.doesNotMatch(extraction,/参考约1人/)
 const fixed=taskDescriptor({kind:'preparation',phase:'P0',count:4});assert.equal(fixed.limits.maxCards,4)
})
async function fixture(t,generate){
 const home=mkdtempSync(join(tmpdir(),'dragon-quantity-'));let service=await createDesktopService({home,generate})
 t.after(async()=>{await service.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'按需角色验收',chapterCount:15}),root=service.rootOf(work.id),call=(method,input={})=>service.call(method,{projectId:work.id,...input}),write=input=>call('workflow.write',{requestId:crypto.randomUUID(),input}),preview=await call('characters.import-preview',{name:'角色.json',text:JSON.stringify({name:'守望者',description:'守望灯塔',personality:'谨慎',scenario:'海港',first_mes:'你好',mes_example:''})}),source=await call('characters.import-confirm',{reviewId:preview.reviewId})
 return {home,root,work,source,call,write,reopen:async change=>{await service.close();const repository=createWorkflowSqliteRepository(root);try{const state=repository.read();change(state);state.revision++;repository.write(state)}finally{repository.close()}service=await createDesktopService({home,generate})}}
}
async function idle(f,id){for(let i=0;i<150;i++){const value=await f.call('characters.import-state',{jobId:id,volume:'volume-01'});if(value.job.state!=='running')return value.job;await new Promise(r=>setTimeout(r,10))}throw Error('角色任务未结束')}
test('source adaptation has an optional hint, retains all roles and permits selecting only some for adoption',async t=>{
 const requests=[],f=await fixture(t,async function*(input){requests.push(input);yield{text:reply(6),finish_reason:'stop'}})
 const start=await f.write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',mode:'adapt',sourceId:f.source.sourceId,candidateCount:5}),job=await idle(f,start.job.id)
 assert.equal(job.state,'completed',job.reason);assert.equal(job.candidates.cards.length,6);assert.equal(job.candidates.missingCount,0);assert.equal(requests[0].count,5)
 await f.write({action:'adopt-cards',jobId:job.id,indices:[0,5],expectedCandidateVersions:{0:job.candidates.cards[0].editVersion,5:job.candidates.cards[5].editVersion}});assert.equal(createWorkflowStore(f.root).cards({type:'character'}).length,2)
 const automatic=await f.write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',mode:'adapt',sourceId:f.source.sourceId});const next=await idle(f,automatic.job.id);assert.equal(next.state,'completed');assert.equal(requests[1].count,undefined)
})
test('empty adaptation completes without advancing the P2 stage or triggering automatic supplements',async t=>{
 const f=await fixture(t,async function*(){yield{text:reply(0),finish_reason:'stop'}}),start=await f.write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',mode:'adapt',sourceId:f.source.sourceId,candidateCount:5}),job=await idle(f,start.job.id)
 assert.equal(job.state,'completed',job.reason);assert.equal(job.candidates.cards.length,0);assert.equal(job.candidates.missingCount,0)
 assert.equal(createWorkflowStore(f.root).cards({type:'character'}).length,0)
 await assert.rejects(f.write({action:'supplement',jobId:job.id}),/没有需要补齐/)
})
test('legacy over-count failure can restore retained candidates locally without any model request',async t=>{
 let calls=0;const f=await fixture(t,async function*(){calls++;yield{text:reply(6),finish_reason:'stop'}}),start=await f.write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',mode:'adapt',sourceId:f.source.sourceId,candidateCount:5});await idle(f,start.job.id)
 await f.reopen(state=>{const job=state.jobs.find(j=>j.id===start.job.id);job.state='failed';job.reason='准备候选无效：候选超过目标数量，请先审阅调整';job.candidates=null;job.chapters[0].generated=false;job.chapters[0].state='incomplete'})
 const report=await f.call('workflow.inspect',{query:{jobId:start.job.id,preparationReport:true}});assert.equal(report.canReparse,true);assert.equal(report.canImprove,false);assert.equal(report.counts.remaining,0)
 await f.write({action:'reparse-candidates',jobId:start.job.id,expectedVersion:report.version});const restored=await idle(f,start.job.id);assert.equal(restored.state,'completed');assert.equal(restored.candidates.cards.length,6);assert.equal(calls,1)
})
