import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {createPromptSnapshot} from '../packages/novel-domain/legacy/src/host/unified-prompt-builder.js'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {canonicalJson} from '../packages/novel-domain/legacy/src/lib/json.js'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'

const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:1,unit:1,index:0}}
const role=name=>({title:name,content:`${name}驻守海岸灯塔，正在寻找失散的亲人。`,origin:'adapted',evidence:[],state:{name,identity:'海岸灯塔守望者',appearance:'银发紫眸，佩戴铜铃',personality:'谨慎坚定，遇事先行观察',motivation:'寻找失踪亲人并守住灯塔',currentCondition:'在灯塔等待商船来信'}})
const world=name=>({type:'world',title:name,key:name,content:`地点：${name}坐落在北岬海岸，夜间发出蓝色引航光，周围的礁石使潮汐通道复杂。`.repeat(5)})
test('host adapter retires implicit preparation history without erasing explicitly selected repair, polish or source data',()=>{
 for(const phase of ['P2','P3']){
  const input={kind:'preparation',phase,volume:'volume-01',instructions:'CURRENT_AUTHOR_NOTE'},base=createPromptSnapshot(input,{sources}),old=createPromptSnapshot({...input,preparationHistory:[{role:'user',text:'OLD_AUTHOR_NOTE'},{role:'assistant',text:'UNADOPTED_CANDIDATE_SECRET'}]},{sources})
  assert.deepEqual(old,base);assert.ok(!JSON.stringify(old).includes('UNADOPTED_CANDIDATE_SECRET'))
 }
 const repair=createPromptSnapshot({kind:'preparation',phase:'P2',volume:'volume-01',preparationHistory:[{text:'UNRELATED_PROPOSAL'}],preparationImprovement:{text:'EXPLICIT_REPAIR_TARGET',reason:'字段不足'},polishCards:[{id:'formal',version:'v1',content:'EXPLICIT_POLISH_TARGET'}],source:{id:'imported',text:'EXPLICIT_IMPORTED_SOURCE'}},{sources})
 for(const marker of ['EXPLICIT_REPAIR_TARGET','EXPLICIT_POLISH_TARGET','EXPLICIT_IMPORTED_SOURCE'])assert.ok(JSON.stringify(repair).includes(marker))
 assert.ok(!JSON.stringify(repair).includes('UNRELATED_PROPOSAL'))
})

async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-candidate-context-')),requests=[]
 let reply={discussion:'模型说明',cards:[role('沈舟')],plots:[]}
 const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;requests.push(JSON.parse(raw));res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(reply)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const service=await createDesktopService({home}),work=await service.call('library.create',{title:'候选隔离验收',chapterCount:15}),root=service.rootOf(work.id),store=createWorkflowStore(root),call=(method,input={})=>service.call(method,{projectId:work.id,...input}),write=input=>call('workflow.write',{requestId:crypto.randomUUID(),input})
 t.after(async()=>{await service.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})})
 for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'正式采纳的全书创作基线。'})
 const settings=await service.call('settings.read');await service.call('settings.save',{revision:settings.revision,profile:{id:'local',name:'本地测试',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'local-test',protocol:'chat-completion',contextLimit:131072,outputReserve:8192,timeout:30,apiKey:'isolated-test'},defaults:{setting:'local'}})
 const readState=()=>{const repo=createWorkflowSqliteRepository(root);try{return repo.read()}finally{repo.close()}}
 const settle=async id=>{for(let i=0;i<250;i++){const {job}=await call('workflow.inspect',{query:{jobId:id}});if(job.state!=='running')return job;await new Promise(r=>setTimeout(r,10))}throw Error('任务没有结束')}
 return {service,work,root,store,requests,call,write,readState,settle,reply:value=>{reply=value}}
}
test('actual P2/P3 requests exclude old unadopted, deleted and discarded proposals while formal cards remain available',async t=>{
 const f=await fixture(t)
 f.reply({discussion:'UNADOPTED_DISCUSSION_SECRET_1：旧提案乙不应成为下一批的既有设定。',cards:[role('已采纳甲'),role('旧提案乙')],plots:[]})
 const first=await f.write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',instructions:'OLD_AUTHOR_NOTE'}),one=await f.settle(first.job.id);assert.equal(one.state,'completed',one.reason)
 await f.write({action:'adopt-cards',jobId:one.id,indices:[0],expectedCandidateVersions:{0:sha256Text(canonicalJson(one.candidates.cards[0]))}})
 await f.write({action:'delete-candidate',jobId:one.id,index:1,expectedVersion:sha256Text(canonicalJson(one.candidates.cards[1]))})
 f.reply({discussion:'UNADOPTED_DISCUSSION_SECRET_2',cards:[role('未采纳丙')],plots:[]})
 const second=await f.write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',instructions:'CURRENT_AUTHOR_NOTE'}),two=await f.settle(second.job.id);assert.equal(two.state,'completed',two.reason)
 const secondWire=JSON.stringify(f.requests[1]);assert.match(secondWire,/CURRENT_AUTHOR_NOTE/);assert.match(secondWire,/已采纳甲/);assert.doesNotMatch(secondWire,/UNADOPTED_DISCUSSION_SECRET_1|OLD_AUTHOR_NOTE|旧提案乙/)
 await f.write({action:'discard-candidates',jobId:two.id});await f.write({action:'complete-phase',phase:'P2',volume:'volume-01'})
 f.reply({discussion:'WORLD_DISCUSSION_SECRET：此灯塔仅为候选。',cards:[world('未采纳旧灯塔')],plots:[]})
 const third=await f.write({action:'start',kind:'preparation',phase:'P3',volume:'volume-01'}),three=await f.settle(third.job.id);assert.equal(three.state,'completed',three.reason);await f.write({action:'discard-candidates',jobId:three.id})
 f.reply({discussion:'世界新方案',cards:[world('正式待选港口')],plots:[]})
 const fourth=await f.write({action:'start',kind:'preparation',phase:'P3',volume:'volume-01'}),four=await f.settle(fourth.job.id);assert.equal(four.state,'completed',four.reason)
 assert.doesNotMatch(JSON.stringify(f.requests[2]),/UNADOPTED_DISCUSSION_SECRET|未采纳丙|旧提案乙/)
 assert.doesNotMatch(JSON.stringify(f.requests[3]),/WORLD_DISCUSSION_SECRET|未采纳旧灯塔|UNADOPTED_DISCUSSION_SECRET/)
 const logs=JSON.stringify(f.readState().conversations);assert.match(logs,/UNADOPTED_DISCUSSION_SECRET_1/);assert.match(logs,/WORLD_DISCUSSION_SECRET/);assert.equal(f.requests.length,4)
})
test('pre-upgrade P2 preview is rejected before creating a job or sending, and a refreshed preview sends its clean frozen request',async t=>{
 const f=await fixture(t),input={kind:'preparation',phase:'P2',volume:'volume-01'},old=(await f.write({...input,action:'preview-task'})).preview
 const repo=createWorkflowSqliteRepository(f.root);try{const state=repo.read();delete state.previews.find(p=>p.id===old.id).preparationInputPolicy;state.revision++;repo.write(state)}finally{repo.close()}
 const check=await f.call('prompt-audit.preview',{previewId:old.id});assert.equal(check.stale,true);assert.match(check.reason,/排除旧候选讨论/)
 await assert.rejects(f.write({...input,action:'start',previewId:old.id}),/重新预览/);assert.equal(f.requests.length,0);assert.equal(f.readState().jobs.length,0)
 const fresh=(await f.write({...input,action:'preview-task',instructions:'CURRENT_AUTHOR_NOTE'})).preview;assert.equal((await f.call('prompt-audit.preview',{previewId:fresh.id})).stale,false)
 const start=await f.write({...input,action:'start',instructions:'CURRENT_AUTHOR_NOTE',previewId:fresh.id}),job=await f.settle(start.job.id);assert.equal(job.state,'completed',job.reason);assert.equal(f.requests.length,1)
 const rows=(await f.call('prompt-audit.list',{jobId:job.id})).items;assert.equal(rows.length,2);assert.equal(new Set(rows.map(r=>r.compilationId)).size,1);assert.match(JSON.stringify(f.requests[0]),/CURRENT_AUTHOR_NOTE/)
})
