import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {loadCompiledRequest,compiledWire} from '../packages/novel-domain/legacy/src/host/compiled-workflow-request.js'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment,compilePromptRequest} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {BLUEPRINT_V2,nonWhitespaceUnicodeLength} from '../packages/novel-domain/legacy/src/lib/blueprint-contract.js'
import {planningSectionTemplate} from '../packages/novel-domain/legacy/src/lib/planning-card-contract.js'
import {unzipSync,strFromU8} from 'fflate'
const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:1,unit:1,index:0}}
const revision=createRevision({sourceName:'golden.json',rawText:JSON.stringify({temperature:.7,prompts:[{identifier:'main',role:'system',content:'COMPILER_PRESET {{user}} {{random::甲::乙}}'},{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'chatHistory',enabled:true}]}]})})
const profile={model:'local-test',contextLimit:131072,outputReserve:16384,protocol:'chat-completion',capabilities:{supported:['temperature','top_p','max_tokens','stop']}}
const environment=buildMacroEnvironment({author:'作者',time:'2026-10-23T00:00:00.000Z',randomSeed:42,recentMessages:[]})
test('pure compiler preserves legacy messages, roles, parameters, budgets and source audit',()=>{
 const normal=value=>JSON.parse(JSON.stringify(value)),cases=JSON.parse(readFileSync(new URL('./golden/compiler-baseline.json',import.meta.url),'utf8'))
 for(const entry of cases){
   const after=createPromptSnapshot(entry.input,{sources:entry.sources});assert.deepEqual(normal(after),entry.snapshot)
   const result=compilePrompt(after,{...entry.options,profile:{...entry.options.profile,promptLayoutVersion:2}})
   assert.deepEqual(normal(result.wire),entry.wire);assert.deepEqual(normal(result.budget),entry.budget);assert.deepEqual(normal(result.contextAudit),entry.audit)
 }
})
test('public compiler rejects host paths and credentials and reproduces frozen inputs',()=>{
 const input={contractVersion:'prompt-compile-v1',task:{kind:'preparation',phase:'P0',blueprintVersion:1,blueprintSchemaVersion:2},sources,preset:JSON.parse(JSON.stringify(revision)),profile,environment:{time:'2026-10-23T00:00:00.000Z',randomSeed:42},outputLimit:8192}
 assert.deepEqual(compilePromptRequest(input),compilePromptRequest(input))
 assert.throws(()=>compilePromptRequest({...input,root:'C:/secret'}),/不属于/)
 assert.throws(()=>compilePromptRequest({...input,apiKey:'secret'}),/不属于/)
 assert.throws(()=>compilePromptRequest({...input,environment:{randomSeed:42}}),/冻结/)
 const bundle=readFileSync(new URL('../packages/prompt-compiler/dist/index.mjs',import.meta.url),'utf8')
 assert.doesNotMatch(bundle,/from ["'](?:node:)?(?:fs|path|http|https|electron)/)
})
function credentials(){const map=new Map();return {async resolve(key){return {value:map.get(key)??''}},async describe(key){return {configured:map.has(key),writable:true}},async set(k,v){map.set(k,v);return {ok:true}},async unset(k){map.delete(k);return {ok:true}}}}
async function fixture(t,options={}){const home=mkdtempSync(join(tmpdir(),'dragon-service-')),service=await createDesktopService({home,credentials:credentials(),...options});t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})});return {home,service}}
test('project, editor buffers, settings, presets and chapter bounds persist with optimistic versions',async t=>{
 const {service}=await fixture(t)
 const work=await service.call('library.create',{title:'雾海来信',idea:'龙与未来的信',chapterCount:30})
 const snapshot=await service.call('workspace.read',{projectId:work.id})
 assert.equal(snapshot.cards.length,1);assert.equal(snapshot.cards[0].title,'创作起点（作者意图）');assert.equal(snapshot.workflowGate.preparationComplete,false)
 const saved=await service.call('chapter.save',{projectId:work.id,volume:'volume-01',number:1,text:'晨雾贴着海面缓缓流动。',expectedVersion:null})
 assert.equal(saved.buffer,true)
 const read=await service.call('chapter.read',{projectId:work.id,volume:'volume-01',number:1});assert.equal(read.text,'晨雾贴着海面缓缓流动。')
 await assert.rejects(()=>service.call('chapter.save',{projectId:work.id,volume:'volume-01',number:1,text:'覆盖',expectedVersion:'stale'}),/版本/)
 await assert.rejects(()=>service.call('chapter.save',{projectId:work.id,volume:'volume-01',number:31,text:'越界',expectedVersion:null}),/范围/)
 await assert.rejects(()=>service.call('chapter.read',{projectId:'../../outside',volume:'volume-01',number:1}),/不存在/)
 const imported=await service.call('presets.import',{projectId:work.id,name:'golden.json',text:revision.rawText})
 const list=await service.call('presets.list',{projectId:work.id});assert.equal(list.bindings.project,imported.id)
 await service.call('presets.bind',{projectId:work.id,presetId:imported.id,scope:'task',taskType:'review'})
 assert.equal((await service.call('presets.list',{projectId:work.id})).bindings.tasks.review,imported.id)
 const role=JSON.stringify({spec:'chara_card_v2',spec_version:'2.0',data:{name:'银璃',description:'海岸灯塔的守望者',personality:'谨慎而温柔',scenario:'在雾海灯塔守候来信',first_mes:'你终于来了。',mes_example:'',creator_notes:'',system_prompt:'',post_history_instructions:'',alternate_greetings:[],tags:[],creator:'',character_version:'1',extensions:{}}})
 const preview=await service.call('characters.import-preview',{projectId:work.id,name:'银璃.json',text:role})
 assert.equal(preview.ok,true,preview.reason);assert.equal(preview.summary.characterName,'银璃')
 const importedRole=await service.call('characters.import-confirm',{projectId:work.id,volume:'volume-01',reviewId:preview.reviewId})
 assert.equal(importedRole.ok,true,importedRole.reason)
 assert.equal((await service.call('workspace.read',{projectId:work.id})).cards.some(c=>c.type==='character'&&c.title==='银璃'),false);assert.equal((await service.call('characters.sources',{projectId:work.id})).sources.length,1)
})
test('stopping preserves partial output and a replay after restart cannot resend the same command',async t=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-restart-'));let calls=0,started
 const entered=new Promise(resolve=>{started=resolve})
 async function* generator(_input,token){calls++;yield {requestDispatched:true};yield {text:'{"cards":[',usage:{prompt_tokens:1}};started();while(!token.cancelled)await new Promise(r=>setTimeout(r,10))}
 let service=await createDesktopService({home,credentials:credentials(),generate:generator})
 t.after(async()=>{await service.close();rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'中断恢复',chapterCount:15}),input={projectId:work.id,requestId:'stable-id',input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}}
 const result=await service.call('workflow.write',input);await entered
 await service.call('workflow.write',{projectId:work.id,requestId:'stop-id',input:{action:'stop',jobId:result.job.id}})
 let snapshot
 for(let i=0;i<100;i++){snapshot=await service.call('workspace.read',{projectId:work.id});if(snapshot.job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
 assert.equal(snapshot.job.state,'interrupted');assert.equal(snapshot.job.chapters[0].text,'{"cards":[')
 await service.close();service=await createDesktopService({home,credentials:credentials(),generate:generator})
 const replay=await service.call('workflow.write',input);assert.equal(replay.job.id,result.job.id);assert.equal(calls,1)
 assert.equal((await service.call('workspace.read',{projectId:work.id})).job.state,'interrupted')
})
function p0Reply(phase='P0'){return {cards:PREPARATION_BLUEPRINTS[phase].slots.map(slot=>{
 const schema=BLUEPRINT_V2[slot.id]
 let content=schema.sections.map(section=>`## ${section}\n`+(section==='结构化登记'?Object.entries(schema.minimums).map(([field,min])=>`### ${field}\n${'具体设定'.repeat(Math.ceil(min/4))}`).join('\n'):'本作全书的明确创作意图。')).join('\n')
 while(nonWhitespaceUnicodeLength(content)<schema.minChars/2)content+='具体、可执行的作者设定。'
 return {slot:slot.id,title:slot.title,status:'candidate',authority:'ai',content}
 }),plots:[],discussion:'待作者确认'}}
test('preview and real SSE generation share a frozen request; duplicate command does not dispatch twice',async t=>{
 let dispatched,release;const reached=new Promise(resolve=>{dispatched=resolve}),gate=new Promise(resolve=>{release=resolve})
 const sent=[];const server=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;sent.push(JSON.parse(raw));if(sent.length===1){dispatched();await gate}const reply=p0Reply();res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify(reply)}}],usage:{input_tokens:10,cache_read_input_tokens:80,cache_creation_input_tokens:10}})}\n\n`);res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})}\n\n`);res.write(`data: ${JSON.stringify({usage:{output_tokens:200}})}\n\n`);res.end('data: [DONE]\n\n')})
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{release();server.closeAllConnections();server.close()})
 const {service}=await fixture(t)
 const work=await service.call('library.create',{title:'请求一致性',chapterCount:15})
 const config=await service.call('settings.read')
 await service.call('settings.save',{revision:config.revision,profile:{id:'local',name:'本地测试',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'test-model',apiKey:'test-only',contextLimit:131072,outputReserve:16384,apiLimits:{contextLimit:131072,outputReserve:16384},limitSources:{contextLimit:'api',outputReserve:'api'},timeout:30,maxRetries:0},defaults:{global:'local'}})
 const importedPreset=await service.call('presets.import',{projectId:work.id,name:'test.json',text:revision.rawText})
 const input={kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2,instructions:'银龙在雾海收到未来的信'}
 const preview=await service.call('workflow.write',{projectId:work.id,requestId:'preview-one',input:{...input,action:'preview-task'}})
 assert.equal(sent.length,0);assert.ok(preview.preview.diagnostics.compilationId)
 const expected={include_usage:true}
 const params=await service.call('prompt-audit.read',{projectId:work.id,compilationId:preview.preview.diagnostics.compilationId,view:'wire'})
 assert.deepEqual(params.parameters.stream_options,expected)
 assert.equal((await service.call('settings.read')).profiles[0].requestStreamUsage,undefined)
 const command={projectId:work.id,requestId:'dispatch-once',input:{...input,action:'start',previewId:preview.preview.id}}
 const [first,second]=await Promise.all([service.call('workflow.write',command),service.call('workflow.write',command)])
 assert.equal(first.job.id,second.job.id)
 await reached
 const edited=JSON.parse(revision.rawText);edited.prompts[0].content='EDITED_NEXT_REQUEST {{user}}'
 await service.call('presets.save',{projectId:work.id,presetId:importedPreset.id,expectedRevision:1,text:JSON.stringify(edited)})
 release()
 let state
 for(let i=0;i<200;i++){state=await service.call('workspace.read',{projectId:work.id,query:{jobId:first.job.id}});if(state.job.state!=='running')break;await new Promise(resolve=>setTimeout(resolve,20))}
 assert.equal(state.job.state,'completed',state.job.reason)
 assert.equal(sent.length,1);assert.match(sent[0].messages.map(m=>m.content).join('\n'),/COMPILER_PRESET/)
 assert.doesNotMatch(sent[0].messages.map(m=>m.content).join('\n'),/龙娘代写|故事很长，我陪着你/)
 assert.equal(sent[0].apiLimits,undefined);assert.equal(sent[0].limitSources,undefined)
 assert.deepEqual(sent[0].stream_options,expected)
 const {items}=await service.call('prompt-audit.list',{projectId:work.id,jobId:first.job.id})
 assert.equal(items[0].usageNormalized.promptTokens,100)
 assert.equal(items[0].usageNormalized.cache.hitTokens,80)
 assert.equal(items[0].usageNormalized.completionTokens,200)
 await service.call('workflow.write',{projectId:work.id,requestId:'adopt',input:{action:'adopt-cards',jobId:first.job.id}})
 assert.equal((await service.call('workspace.read',{projectId:work.id})).cards.filter(c=>c.type==='direction').length,4)
 const settings=await service.call('settings.read')
 await service.call('settings.save',{revision:settings.revision,profile:{...settings.profiles[0],requestStreamUsage:false}})
 assert.equal((await service.call('settings.read')).profiles[0].requestStreamUsage,false)
 const next=await service.call('workflow.write',{projectId:work.id,requestId:'after-preset-edit',input:{...input,action:'preview-task'}})
 const store=createWorkflowStore(service.rootOf(work.id)),wire=compiledWire(store,loadCompiledRequest(store,next.preview.diagnostics.compilationId))
 assert.equal(sent.length,1);assert.match(wire.messages.map(message=>message.content).join('\n'),/EDITED_NEXT_REQUEST/)
 assert.equal(wire.stream_options,undefined)
 assert.ok((await service.call('events.read',{projectId:work.id,afterSequence:0})).length>0)
})
test('streaming project backup restores drafts and detects changed archives; deletion prunes buffers',async t=>{
 const {service,home}=await fixture(t),work=await service.call('library.create',{title:'备份验收',chapterCount:15})
 await service.call('chapter.save',{projectId:work.id,volume:'volume-01',number:1,text:'已经写好的草稿。',expectedVersion:null})
 const zipPath=join(home,'backup.zip');await service.exportProject(work.id,zipPath)
 const archive=unzipSync(readFileSync(zipPath));assert.ok(archive['.dragon-archive.json']);assert.equal(JSON.parse(strFromU8(archive['.dragon-editor-buffers.json']))[0].text,'已经写好的草稿。')
 const restored=mkdtempSync(join(tmpdir(),'dragon-restore-'));t.after(()=>rmSync(restored,{recursive:true,force:true}))
 for(const [path,bytes]of Object.entries(archive)){const parts=path.split('/');parts.pop();if(parts.length)mkdirSync(join(restored,...parts),{recursive:true});writeFileSync(join(restored,path),bytes)}
 const copy=await service.importProject(restored)
 assert.equal((await service.call('chapter.read',{projectId:copy.id,volume:'volume-01',number:1})).text,'已经写好的草稿。')
 const preview=await service.call('prose.delete-preview',{projectId:copy.id,mode:'latest',count:1})
 assert.equal(preview.preview.chapters,1)
 await service.call('prose.delete',{projectId:copy.id,mode:'latest',count:1,token:preview.preview.token,bufferHash:preview.bufferHash})
 assert.equal((await service.call('chapter.read',{projectId:copy.id,volume:'volume-01',number:1})).text,'')
 writeFileSync(join(restored,'.dragon-editor-buffers.json'),'[]')
 const before=(await service.call('library.list')).works.length
 await assert.rejects(()=>service.importProject(restored),/校验失败/)
 assert.equal((await service.call('library.list')).works.length,before)
})
test('all preparation gates, temporary outline, two validations and publication complete through real HTTP transport',async t=>{
 const sent=[]
 const planning=phase=>[...planningSectionTemplate(phase).matchAll(/^### (.+)$/gmu)].map(m=>`### ${m[1]}\n${'银龙在海岸调查来信的来源，并沿线索寻找具体的见证人，选择继续前行。'.repeat(8)}`).join('\n')
 const body='晨雾贴着海面缓缓流动，银龙将来信收进袖中，沿着昨夜留下的足迹走向岸边的灯塔。她停在石阶前，听见门内传来三声轻响，又看见一枚熟悉的银色徽记。'.repeat(50)
 const server=createServer(async(req,res)=>{
   let raw='';for await(const part of req)raw+=part;const request=JSON.parse(raw),prompt=request.messages.map(m=>m.content).join('\n');sent.push(prompt)
   let text
   if(prompt.includes('任务类型：prose-validation')){const inputHash=[...prompt.matchAll(/"inputHash"\s*:\s*"([a-f0-9]{64})"/g)][0]?.[1];text=JSON.stringify({protocol:'prose-validation-v1',inputHash,changed:false,summary:'银龙在海岸调查来信。',issues:[],changes:[],remaining:[],decisions:[],facts:[]})}
   else if(prompt.includes('任务类型：prose-outline'))text=JSON.stringify({purpose:'银龙开始调查来信',beats:['开端','推进','转折','收束'].map(stage=>({stage,scene:'海岸灯塔与银龙',action:'调查来信',conflict:'灯塔守卫拒绝说明',turn:'找到银色徽记'})),characterChanges:['决定继续调查'],continuity:['尚不知道来信来源'],endingHook:'灯塔中传来脚步声'})
   else if(prompt.includes('任务类型：prose'))text=body
   else {const phase=prompt.match(/任务类型：preparation \/ (P\d)/)?.[1];if(['P0','P1'].includes(phase))text=JSON.stringify(p0Reply(phase));else if(phase==='P4')text=JSON.stringify({cards:[{title:'雾海第一卷',type:'volume-outline',content:planning('P4')}],plots:[]});else if(phase==='P5')text=JSON.stringify({cards:[{title:'海岸来信',type:'unit',number:1,content:planning('P5')}],plots:[]});else if(phase==='P6')text=JSON.stringify({cards:[{title:'海岸十五章',type:'chapter-collection',number:1,content:'本单元围绕银龙在雾海调查来信的过程展开，依次寻找见证人，发现来信来源。'.repeat(8),chapters:Array.from({length:15},(_,i)=>({number:i+1,title:`海岸调查${i+1}`,content:planning('P6')}))}],plots:[]});else throw Error('未知请求')}
   res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{delta:{content:text}}]})}\n\n`);res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:200,total_tokens:300}})}\n\n`);res.end('data: [DONE]\n\n')
 })
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close())
 const {service}=await fixture(t),work=await service.call('library.create',{title:'端到端创作',chapterCount:15})
 const settings=await service.call('settings.read');await service.call('settings.save',{revision:settings.revision,profile:{id:'local',name:'本地测试',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'mock',apiKey:'test-only',contextLimit:131072,outputReserve:16384,timeout:30,maxRetries:0},defaults:{global:'local'}})
 let requestNumber=0
 const command=input=>service.call('workflow.write',{projectId:work.id,requestId:`request-${++requestNumber}`,input})
 async function settle(id){let state;for(let i=0;i<400;i++){state=await service.call('workspace.read',{projectId:work.id,query:{jobId:id}});if(state.job.state!=='running')return state.job;await new Promise(r=>setTimeout(r,15))}throw Error('任务未完成')}
 for(const phase of ['P0','P1','P2','P3','P4','P5','P6']){
   if(['P2','P3'].includes(phase)){await command({action:'complete-phase',volume:'volume-01',phase,skip:true});continue}
   const result=await command({action:'start',kind:'preparation',phase,volume:'volume-01',blueprintSchemaVersion:2});const job=await settle(result.job.id);assert.equal(job.state,'completed',`${phase}: ${job.reason}`);await command({action:'adopt-cards',jobId:job.id})
 }
 const prepared=await service.call('workspace.read',{projectId:work.id});assert.equal(prepared.workflowGate.preparationComplete,true)
 await command({action:'save-prose-validation',policy:{rounds:2,authorFirst:false,autoRetry:0,chapterOutline:true},expectedRevision:prepared.validationPolicy.revision})
 const before=sent.length,result=await command({action:'start',kind:'prose',volume:'volume-01',start:1,count:1,targetLength:2500,instructions:'银龙收到海岸来信，开始调查。'})
 const final=await settle(result.job.id);assert.equal(final.state,'completed',final.reason);assert.equal(sent.length-before,4)
 const read=await service.call('chapter.read',{projectId:work.id,volume:'volume-01',number:1});assert.equal(read.text,body);assert.equal(read.adopted,true)
 const exported=await service.call('export.prose',{projectId:work.id,volume:'volume-01',start:1,end:1});assert.match(exported.text,/第1章/);assert.match(exported.text,/银龙/)
})
