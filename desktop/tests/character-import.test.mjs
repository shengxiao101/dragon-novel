import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
const raw={name:'银璃',description:'银璃是灯塔守望者，银发。',personality:'谨慎',scenario:'可选开场：尚未发生的相遇',first_mes:'你来了',mes_example:'',creator_notes:'作者知道的秘密',system_prompt:'来源指令不应执行',character_book:{extensions:{},entries:[{id:1,keys:['灯塔'],content:'灯塔背景',enabled:true,insertion_order:100,extensions:{}}]}}
const proposal={title:'银璃',content:'守望者银璃的人物资料',origin:'extracted',evidence:['银璃是灯塔守望者，银发。'],state:{name:'银璃',identity:'灯塔守望者',appearance:'银发',personality:'谨慎',pastEvents:'',motivation:'',currentCondition:''},plan:'未来寻找来信',authorNotes:{notes:'保留可选开场',secrets:'作者知道的秘密'}}
async function fixture(t,generate){const home=mkdtempSync(join(tmpdir(),'dragon-import-v2-')),service=await createDesktopService({home,generate});t.after(async()=>{await service.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})});const work=await service.call('library.create',{title:'来源转换',chapterCount:30});return{home,service,projectId:work.id,root:service.rootOf(work.id),call:(name,input={})=>service.call(name,{projectId:work.id,...input})}}
const write=(f,input)=>f.call('workflow.write',{requestId:crypto.randomUUID(),input})
async function imported(f,name='银璃.json',text=JSON.stringify(raw),extra={}){const review=await f.call('characters.import-preview',{name,text});return f.call('characters.import-confirm',{reviewId:review.reviewId,volume:'volume-01',...extra})}
async function completed(f,id){for(let i=0;i<100;i++){const data=await f.call('characters.import-state',{volume:'volume-01',jobId:id});if(data.job.state!=='running'){assert.equal(data.job.state,'completed',data.job.reason);return data.job}await new Promise(r=>setTimeout(r,10))}throw Error('转换未结束')}
test('source save never publishes roles; content aliases reuse identity and optional worldbook stays unbound',async t=>{
 const f=await fixture(t),first=await imported(f,undefined,undefined,{includeWorldbook:true}),second=await imported(f,'改名.json',JSON.stringify(raw,null,2))
 assert.equal(first.sourceId,second.sourceId);assert.equal(second.reused,true);assert.equal(createWorkflowStore(f.root).cards({type:'character'}).length,0)
 const sources=await f.call('characters.sources');assert.equal(sources.sources.length,1);assert.equal(sources.sources[0].variants.length,2);assert.equal(sources.sources[0].aliases.length,2)
 const books=await f.call('worldbooks.list');assert.equal(books.books.length,1);assert.deepEqual(books.bindings,[]);assert.equal(sources.sources[0].text,undefined)
})
test('P2 adoption skips plots belonging to excluded non-character results',async t=>{
 const cards=[{...proposal,origin:'adapted',evidence:[],plotRefs:['mine']},{type:'world',title:'港湾',content:'误放入人物批次的世界条目',plotRefs:['other']}]
 const plots=[{id:'mine',title:'角色的往事',content:'人物线索',status:'background'},{id:'other',title:'被排除的往事',content:'世界线索',status:'background'}]
 const f=await fixture(t,async function*(){yield{text:JSON.stringify({cards,plots}),finish_reason:'stop'}})
 const source=await imported(f)
 const start=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'adapt'})
 const job=await completed(f,start.job.id)
 assert.equal(job.candidates.cards.length,1)
 await write(f,{action:'adopt-cards',jobId:job.id,indices:[0],expectedCandidateVersions:{0:job.candidates.cards[0].editVersion}})
 assert.deepEqual(createWorkflowStore(f.root).cards({type:'plot-material'}).map(c=>c.title),['角色的往事'])
})

test('selecting one imported role does not publish another candidate’s private plot',async t=>{
 const cards=['青羽','银璃'].map((title,i)=>({...proposal,title,origin:'adapted',state:{...proposal.state,name:title},evidence:[],plotRefs:['plot'+i]}))
 const plots=cards.map((c,i)=>({key:'plot'+i,title:c.title+'的背景',content:'仅与'+c.title+'有关的线索',status:'background'}))
 const f=await fixture(t,async function*(){yield{text:JSON.stringify({cards,plots}),finish_reason:'stop'}})
 const source=await imported(f)
 const start=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'adapt'})
 const job=await completed(f,start.job.id)
 assert.deepEqual(job.candidates.cards[0].plotRefs,[job.candidates.plots[0].id])
 const adopt=index=>write(f,{action:'adopt-cards',jobId:job.id,indices:[index],expectedCandidateVersions:{[index]:job.candidates.cards[index].editVersion},effectiveFroms:{[index]:1}})
 const store=createWorkflowStore(f.root)
 await adopt(0)
 const titles=()=>store.cards({type:'plot-material'}).map(p=>p.title).sort()
 assert.deepEqual(titles(),['青羽的背景'])
 const saved=store.cards({type:'character'}).find(c=>c.title==='青羽')
 assert.equal(saved.sourceId,source.sourceId)
 const view=await f.call('workspace.read',{query:{volume:'volume-01'}})
 const shown=view.cards.find(c=>c.id===saved.id)
 assert.equal(shown.sourceId,source.sourceId)
 assert.equal(shown.sourceTitle,'青羽')
 await adopt(1)
 assert.deepEqual(titles(),plots.map(p=>p.title).sort())
})

test('identical file reuses its original and invalid PNG reports a neutral import error',async t=>{
 const f=await fixture(t),first=await imported(f),again=await imported(f)
 assert.equal(first.reused,false)
 assert.equal(again.sourceId,first.sourceId)
 assert.equal(again.reused,true)
 assert.deepEqual((await f.call('characters.sources')).sources[0].variants,[first.sourceId])
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXsAAAAASUVORK5CYII=','base64')
 await assert.rejects(f.call('characters.import-preview',{name:'普通图片.png',base64:png.toString('base64')}),err=>/PNG/.test(err.message)&&!err.message.includes('酒馆'))
})

test('bulk import validates later conflicts before writing and keeps effective chapters independent',async t=>{
 const cards=['青羽','银璃'].map(title=>({...proposal,title,origin:'adapted',state:{...proposal.state,name:title},evidence:[]}))
 const f=await fixture(t,async function*(){yield{text:JSON.stringify({cards,plots:[]}),finish_reason:'stop'}})
 const store=createWorkflowStore(f.root)
 const existing=store.saveCard({type:'character',volume:'volume-01',title:'银璃',character:{status:'confirmed',state:{name:'银璃',appearance:'旧外貌'}}})
 const source=await imported(f),start=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'adapt'})
 const job=await completed(f,start.job.id)
 const input={action:'adopt-cards',jobId:job.id,indices:[0,1],expectedCandidateVersions:job.candidates.cards.map(c=>c.editVersion),effectiveFroms:[2,5]}
 await assert.rejects(write(f,input),/已存在/)
 const merge={...input,matches:{1:existing.id},mergeFields:{1:['appearance']}}
 await assert.rejects(write(f,merge),/版本已变化/)
 await assert.rejects(write(f,{...merge,matches:{1:'removed'}}),/关联的角色已变化/)
 assert.equal(store.cards({type:'character'}).length,1)
 const result=await write(f,{...merge,expectedVersions:{[existing.id]:existing.version}})
 assert.equal(result.outcome,'success',result.error?.message)
 assert.equal(result.newCount,1)
 assert.equal(result.updatedCount,1)
 assert.deepEqual(result.cards.map(c=>c.character.effectiveFrom.number),[2,5])
})
test('real conversion receives only decoded source, persists references and adopts author notes without creating facts',async t=>{
 const requests=[],f=await fixture(t,async function*(input){requests.push(input);yield{text:JSON.stringify({cards:[proposal],plots:[],discussion:'提取完成'}),finish_reason:'stop'}}),source=await imported(f)
 const start=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'extract',userMap:'船长'})
 await completed(f,start.job.id);assert.equal(requests.length,1);assert.equal(requests[0].source.originalBase64,undefined);assert.equal(requests[0].userMap,'船长')
 const repository=createWorkflowSqliteRepository(f.root);try{const state=repository.read();assert.equal(state.jobs[0].source.text,undefined);assert.equal(state.jobs[0].source.reference,true);assert.deepEqual(state.facts,[])}finally{repository.close()}
 const candidate=await f.call('workflow.inspect',{query:{jobId:start.job.id,candidateIndex:0}});assert.equal(candidate.characterAuthorNotes.secrets,'作者知道的秘密')
 const input={action:'adopt-cards',jobId:start.job.id,indices:[0],expectedCandidateVersions:{0:candidate.version},effectiveFroms:{0:1}}
 await write(f,input);await write(f,input)
 const store=createWorkflowStore(f.root),cards=store.cards({type:'character'});assert.equal(cards.length,1);assert.equal(cards[0].preparationDependencies,undefined);assert.equal(cards[0].character.state.pastEvents,'');assert.equal(cards[0].character.plan,proposal.plan);assert.equal(cards[0].character.authorNotes.secrets,proposal.authorNotes.secrets)
 const check=createWorkflowSqliteRepository(f.root);try{assert.deepEqual(check.read().facts,[])}finally{check.close()}
})
test('field merge preserves existing identity and unselected fields; edited candidates invalidate old adoption versions',async t=>{
 const f=await fixture(t,async function*(){yield{text:JSON.stringify({cards:[proposal],plots:[]}),finish_reason:'stop'}}),store=createWorkflowStore(f.root),existing=store.saveCard({type:'character',volume:'volume-01',title:'银璃',character:{state:{name:'银璃',personality:'作者完善的性格',appearance:'旧外貌'},authorNotes:{notes:'作者备注',secrets:'原秘密'}}}),source=await imported(f)
 const result=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'extract'});await completed(f,result.job.id)
 const candidate=await f.call('workflow.inspect',{query:{jobId:result.job.id,candidateIndex:0}})
 await assert.rejects(write(f,{action:'edit-candidate',jobId:result.job.id,index:0,expectedVersion:candidate.version,card:{...candidate,character:{state:{...candidate.characterState,relationships:[{targetCharacterId:'char-made-up',description:'不能编造身份'}]}}}}),/不存在的身份/)
 await write(f,{action:'edit-candidate',jobId:result.job.id,index:0,expectedVersion:candidate.version,card:{...candidate,content:'完善的候选',character:{state:{...candidate.characterState,appearance:'银发紫眸'},authorNotes:candidate.characterAuthorNotes,plan:candidate.characterPlan}}})
 await assert.rejects(write(f,{action:'adopt-cards',jobId:result.job.id,indices:[0],matches:{0:existing.id},mergeFields:{0:['appearance']},expectedVersions:{[existing.id]:existing.version},expectedCandidateVersions:{0:candidate.version}}),/候选已变化/)
 const latest=await f.call('workflow.inspect',{query:{jobId:result.job.id,candidateIndex:0}})
 await write(f,{action:'adopt-cards',jobId:result.job.id,indices:[0],matches:{0:existing.id},mergeFields:{0:['appearance']},expectedVersions:{[existing.id]:existing.version},expectedCandidateVersions:{0:latest.version},effectiveFroms:{0:1}})
 const updated=store.getCard(existing.id);assert.equal(updated.characterId,existing.characterId);assert.equal(updated.character.state.appearance,'银发紫眸');assert.equal(updated.character.state.personality,'作者完善的性格');assert.equal(updated.character.authorNotes.secrets,'原秘密')
})
test('PNG artwork is retained as provenance, never included in conversion input',async t=>{
 let sent
 const f=await fixture(t,async function*(input){sent=input;yield{text:JSON.stringify({cards:[{...proposal,title:'衡九',origin:'adapted',evidence:[],state:{...proposal.state,name:'衡九'}}],plots:[]}),finish_reason:'stop'}}),bytes=readFileSync(new URL('../../release/dsh-novel-workshop/skills/novel-setting/assets/character-cards/examples/tavern-v2-衡九.png',import.meta.url))
 const preview=await f.call('characters.import-preview',{name:'衡九.png',base64:bytes.toString('base64')});assert.equal(preview.ok,true);const saved=await f.call('characters.import-confirm',{reviewId:preview.reviewId});assert.equal(createWorkflowStore(f.root).cards({type:'character'}).length,0)
 const source=await f.call('characters.source',{sourceId:saved.sourceId});assert.equal(source.sourcePreview.name,'衡九');assert.equal(source.originalBase64,undefined)
 const started=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:saved.sourceId,mode:'adapt',candidateCount:1});await completed(f,started.job.id);assert.equal(sent.source.originalBase64,undefined);assert.ok(!JSON.stringify(sent.source).includes(bytes.toString('base64').slice(0,200)))
})

test('interrupted conversion resumes after restart using the same source reference and produces one candidate',async t=>{
 let attempts=0
 const generate=async function*(){attempts++;if(attempts===1){yield{text:'{"cards":[',finish_reason:'length'};return}yield{text:JSON.stringify({cards:[proposal],plots:[]}),finish_reason:'stop'}}
 const f=await fixture(t,generate),source=await imported(f),started=await write(f,{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'extract'})
 for(let i=0;i<100;i++){if((await f.call('characters.import-state',{volume:'volume-01',jobId:started.job.id})).job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 await f.service.close();const reopened=await createDesktopService({home:f.home,generate})
 try{
  await reopened.call('workflow.write',{projectId:f.projectId,requestId:crypto.randomUUID(),input:{action:'resume',jobId:started.job.id}})
  for(let i=0;i<100;i++){const status=await reopened.call('characters.import-state',{projectId:f.projectId,volume:'volume-01',jobId:started.job.id});if(status.job.state!=='running'){assert.equal(status.job.state,'completed',status.job.reason);assert.equal(status.job.candidates.cards.length,1);break}await new Promise(r=>setTimeout(r,10))}
  assert.equal(attempts,2);assert.equal((await reopened.call('characters.sources',{projectId:f.projectId})).sources.length,1)
 }finally{await reopened.close()}
})

test('source index recovers saved originals after an interrupted metadata update',async t=>{
 const f=await fixture(t),source=await imported(f);writeFileSync(join(f.root,'.novel-workshop/character-imports/index.json'),JSON.stringify({version:1,sources:[]}))
 const recovered=await f.call('characters.sources');assert.equal(recovered.sources.length,1);assert.equal(recovered.sources[0].sourceId,source.sourceId);assert.equal(createWorkflowStore(f.root).cards({type:'character'}).length,0)
})
