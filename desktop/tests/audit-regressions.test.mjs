import {createCharacterService} from '../packages/novel-domain/legacy/src/host/character-service.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs'
import {join,dirname} from 'node:path'
import {tmpdir} from 'node:os'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository,migrateRuntimeToSqlite} from '../packages/project-store/index.mjs'
import {seedTwenty} from './helpers/seed-prose.mjs'
import {checkedModelStream,projectModelFailure} from '../packages/novel-domain/legacy/src/runtime/model-failure.js'
import {mergeUsageSnapshot} from '../packages/novel-contracts/usage-snapshot.mjs'
import {normalizeUsage} from '../packages/novel-domain/legacy/src/host/unified-context-budget.js'
import {canReconnect} from '../packages/provider-gateway/reconnect.mjs'
import {createHostPromptAdapter} from '../packages/dsh-adapter/index.mjs'
import {inspectPlanningContent,planningSectionTemplate} from '../packages/novel-contracts/planning-card-contract.mjs'
import {inspectPureCode} from '../tools/boundary-rules.mjs'
import {readWorldbookEdit,saveWorldbookEdit} from '../packages/workflow-runtime/worldbook-editing.mjs'
import {importWorldbook,saveWorldbook,loadWorldbook} from '../packages/novel-domain/legacy/src/compat/worldbook-import.js'
import {buildMacroEnvironment,compilePrompt,createPromptSnapshot} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {activate} from '../packages/prompt-compiler/src/compat/worldbook-activate.js'
import {createLocalDependencies} from '../packages/prompt-compiler/src/compat/local-macro-dependencies.js'
import {expandMacros} from '../packages/prompt-compiler/src/compat/preset-compile.js'
import {createWorkflowReviewer} from '../packages/novel-domain/legacy/src/host/workflow-v2-review.js'
import {createFetchTransports} from '../packages/provider-gateway/fetch-transports.mjs'
import {OpenAICompatibleAdapter} from '../packages/novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {GenerationRequest,CancellationToken} from '../packages/novel-domain/legacy/src/runtime/model-adapter.js'
import {withReconnect} from '../packages/provider-gateway/reconnect.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {worldbookEntries,patchWorldbookEntry,worldbookEntryValue} from '../apps/renderer/worldbook-editing.mjs'
import {safeText} from '../packages/app-errors/text.mjs'
import {createWorkflowGenerator} from '../packages/novel-domain/legacy/src/host/workflow-v2-model.js'
import {inspectPreparation} from '../packages/novel-domain/legacy/src/host/preparation-report.js'
import {fixedExternalEntry} from '../packages/prompt-compiler/src/host/unified-preset-layout.js'
const environment=buildMacroEnvironment({author:'Alice',time:'2026-10-23T00:00:00.000Z',randomSeed:42})
const revision=createRevision({sourceName:'test.json',rawText:JSON.stringify({temperature:0.7,prompts:[{identifier:'main',role:'system',content:'{{setvar::hero::Alicia}}hello'}],openai_max_tokens:2048})})
const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:1,unit:1,index:0}}
const profile={model:'test',protocol:'chat-completion',contextLimit:131072,outputReserve:8192,contextStrategyVersion:4,capabilities:{supported:['temperature','max_tokens'],aliases:{max_tokens:'max_completion_tokens'},bounds:{max_tokens:[1,1024]}}}
const input={kind:'prose',volume:'volume-01',number:1,mode:'generate',targetLength:2000}
const worldbook={books:[{bookId:'b',entries:{1:{uid:1,key:['light'],scanDepth:4,content:'test {{getvar::hero}}'}}}],context:{recentSegments:['light','2','3','4']},budget:{maxContext:10000}}

function temporary(t,close=()=>{}){
 const path=mkdtempSync(join(tmpdir(),'dragon-audit-check-'))
 t.after(async()=>{await close();assert.equal(dirname(realpathSync(path)),realpathSync(tmpdir()));rmSync(path,{recursive:true,force:true,maxRetries:4})})
 return path
}
const volume='volume-01',number=21
async function fixture(t){
 let repo,service
 const home=temporary(t,async()=>{await service?.close();repo?.close()}),calls=[]
 writeFileSync(join(home,'.instance.lock'),'')
 service=await createDesktopService({home,generate:async function*(input){
   calls.push({kind:input.kind,continuation:input.continuation})
   yield calls.length===1?{text:'片段。',finish_reason:'length'}:{text:'后续。',finish_reason:'stop'}
 }})
 const work=await service.call('library.create',{title:'临时复核',chapterCount:30}),projectId=work.id,root=service.rootOf(projectId)
 seedTwenty({root})
 repo=createWorkflowSqliteRepository(root)
 const write=input=>service.call('workflow.write',{projectId,requestId:crypto.randomUUID(),input})
 async function awaitJob(id){
   for(let i=0;i<1200;i++){
     if(!service.activeCount())return repo.read().jobs.find(j=>j.id===id)
     await new Promise(r=>setTimeout(r,25))
   }
   assert.fail('任务未结束')
 }
 return {write,repo,awaitJob,calls,root}
}
test('a pending worldbook commit cannot publish chapter 21, and volume closure survives serialization',async t=>{
 const {write,repo,root}=await fixture(t)
 const facts=repo.read().facts
 const characters=createCharacterService({getRuntimeStorage:()=>repo,getFacts:()=>facts,requireIdle(){},active:new Map()})
 characters.write(root,{action:'character-close-volume',volume,through:20})
 assert.equal(repo.readAux('character-runtime').closures[volume].through,20)
 const f=join(root,'.novel-workshop/worldbook-state.json'),b=JSON.parse(readFileSync(f,'utf8'))
 writeFileSync(f,JSON.stringify({...b,pending:{id:'another'}}))
 await assert.rejects(write({action:'save-prose',volume,number,text:'未提交稿',adopt:true}),/世界书/)
 const state=repo.read()
 assert.equal(state.prose.some(c=>c.number===number&&c.adopted),false)
 assert.equal(state.facts.length,20)
 assert.equal(state.transactions.at(-1).status,'prose-written')
})
for(const selection of [null,{text:'前段。旧文。尾段。',from:3,to:6}])test(selection?'continue only the selection, keeping both protected ends once':'resume preserves a manually completed draft',async t=>{
 const {write,repo,awaitJob,calls}=await fixture(t)
 await write({action:'save-prose-validation',expectedRevision:0,policy:{rounds:0,autoRetry:0,authorFirst:false}})
 const {job}=await write({action:'start',kind:'prose',volume,start:number,count:1,targetLength:200,...(selection?{selection}:{})})
 const c=(await awaitJob(job.id)).chapters[0]
 assert.equal(c.state,'chapter-text-unavailable')
 if(selection){
   await write({action:'continue-draft',jobId:job.id,number,expectedVersion:c.version})
   const final=await awaitJob(job.id)
   assert.equal(calls[1]?.continuation,'片段。')
   assert.equal(final.chapters[0].text,'前段。片段。后续。尾段。')
 }else{
   await write({action:'edit-draft',jobId:job.id,number,text:'手动完成。',complete:true,expectedVersion:c.version})
   await write({action:'resume',jobId:job.id})
   const final=await awaitJob(job.id)
   assert.equal(final.chapters[0].text,'手动完成。')
   assert.equal(calls.length,1)
 }
})
test('explicit interrupted migration preserves an independent snapshot',t=>{
 const root=temporary(t)
 const repo=createWorkflowSqliteRepository(root)
 repo.close()
 assert.throws(()=>migrateRuntimeToSqlite(root),{code:'SQLITE_RECOVERY_REQUIRED'})
 const recovery=migrateRuntimeToSqlite(root,{force:true})
 assert.ok(existsSync(recovery.backupPath+'.sqlite'))
 assert.equal(migrateRuntimeToSqlite(root).alreadyEnabled,true)
})
test('sparse derived worldbook entries are protected without blocking edits to neighbours',t=>{
 const root=temporary(t),book=importWorldbook({entries:{1:{uid:1,content:'海港',key:['海']}}},{sourceName:'test.json'})
 book.entries.push({uid:2,comment:'来源',content:'灯塔',key:['灯'],constant:false,disable:false,position:0,order:100,derived:{objectPath:'source.md'}})
 const saved=saveWorldbook(root,book),edit=readWorldbookEdit(root,saved.bookId)
 const save=text=>saveWorldbookEdit(root,{bookId:saved.bookId,expectedRevision:edit.revision,text})
 assert.throws(()=>save(edit.text.replace('灯塔','越权')),{code:'WORLDBOOK_DERIVED_READONLY'})
 save(edit.text.replace('海港','港湾'))
 assert.equal(loadWorldbook(root,saved.bookId).entries.find(e=>e.uid==2).derived.objectPath,'source.md')
})
test('long reasoning does not hide refusal, protocol errors do not reconnect, diagnostics survive interruption',async()=>{
 const capture=async chunks=>{for await(const chunk of checkedModelStream(chunks))void chunk}
 await assert.rejects(capture([{text:'<thi'},{text:'nk>'+'x'.repeat(25000)+'</th'},{text:'ink>我无法为你撰写这一章节，违反内容安全政策。'}]),{code:'CONTENT_FILTER'})
 assert.equal(canReconnect({status:403,message:'Your account has been terminated'}),false)
 assert.equal(projectModelFailure({status:400,message:'timeout must be <= 600'}).code,'BAD_REQUEST')
 const stream=async function*(){yield {text:'正文'};throw Object.assign(Error('terminated'),{streamDiagnostics:{received:2}})}
 await assert.rejects(capture(stream()),e=>e.code==='STREAM_INTERRUPTED'&&e.streamDiagnostics?.received===2)
})
test('mixed provider input counters preserve total and uncached buckets',()=>{
 const full={prompt_tokens:100,prompt_cache_hit_tokens:80}
 for(const split of [{inputTokens:20,cacheReadTokens:80},{input_tokens:20,cache_read_input_tokens:80}]){
   for(const usage of [mergeUsageSnapshot(full,split),mergeUsageSnapshot(split,full),mergeUsageSnapshot({}, {...full,...split})]){
     assert.equal(normalizeUsage(usage).promptTokens,100)
     assert.equal(normalizeUsage(usage).cache.hitTokens,80)
   }
 }
})
test('compiler honours macro state, worldbook depth and output aliases; rejects unsupported formats',async()=>{
 const result=compilePrompt(createPromptSnapshot(input,{sources}),{revision,environment,profile,worldbook})
 assert.equal(result.wire.max_completion_tokens,1024)
 assert.equal(result.wire.max_tokens,undefined)
 assert.equal(result.budget.outputReservation,1024)
 assert.ok(result.wire.messages.some(m=>m.content.includes('Alicia')))
 assert.ok(activate(worldbook).budgetDetail.used>0)
 assert.equal(activate({...worldbook,scan:{sources:{recentSegments:false}}}).entries.length,0)
 const bad=compilePrompt(createPromptSnapshot(input,{sources}),{revision:createRevision({sourceName:'bad.json',rawText:'{"unknown":1}'}),environment,profile,outputLimit:1024})
 assert.equal(bad.code,'FORMAT_NOT_RUNNABLE')
 const adapter=createHostPromptAdapter({collectSources:()=>sources,resolveConfiguration:()=>({revision,environment,profile,generalGenerationRules:'通用测试',skills:[]})})
 assert.equal((await adapter(input)).ok,true)
})
test('adapter applies output aliases and denied parameters without a whitelist',()=>{
 const request=new GenerationRequest({model:'test',messages:[{role:'user',content:'local'}],max_completion_tokens:1024})
 const build=capabilities=>new OpenAICompatibleAdapter({model:'test',baseUrl:'https://offline.invalid',apiKey:'test',capabilities}).buildPayload(request,true)
 for(const rules of [{supported:'*'},{unsupported:['repetition_penalty']},{}]){
   const body=build({...rules,aliases:{max_tokens:'max_output_tokens'}})
   assert.equal(body.max_output_tokens,1024)
   assert.equal(body.max_tokens,undefined)
   assert.equal(body.max_completion_tokens,undefined)
   assert.equal(body.repetition_penalty,rules.unsupported?undefined:1)
 }
 assert.equal(build(null).max_completion_tokens,1024)
 assert.throws(()=>build({unsupported:['max_tokens']}),/CAPABILITY_REQUIRED_UNSUPPORTED/)
 assert.throws(()=>build({supported:['temperature']}),/CAPABILITY_REQUIRED_UNSUPPORTED/)
})
test('P4 to P6 accept explicit empty decision sections',()=>{
 for(const phase of ['P4','P5','P6']){
   const text=planningSectionTemplate(phase).split('\n\n').map(h=>h+'\n'+(h.includes('待定')?'无。':'资料'.repeat(180))).join('\n\n')
   assert.ok(inspectPlanningContent(phase,text).fields.at(-1).valid)
 }
})
test('nested macros, literal braces and inherited property names',()=>{
 const render=text=>expandMacros(text,{...environment,localVariables:{},executeVariableWrites:true},createLocalDependencies()).text
 assert.equal(render('{{// todo { }}Hello'),'Hello')
 assert.equal(render('{{{user}}}'),'{Alice}')
 assert.equal(render('{{setvar::g::Hello\n{{trim}}\nWorld}}{{getvar::g}}'),'HelloWorld')
 assert.equal(render('{{outlet::constructor}}{{getvar::toString}}{{getglobalvar::constructor}}'),'')
 for(const code of ["import * as c from 'node:crypto'","crypto.randomUUID()","globalThis.setTimeout(fn)","globalThis.eval(x)"])assert.ok(inspectPureCode(code).failures.length)
})

test('same-volume return uses confirmed state without reactivating the character during absence',async t=>{
 const {root,repo}=await fixture(t),store=createWorkflowStore(root)
 const facts=repo.read().facts,getFacts=(_root,v,n)=>facts.filter(f=>f.volume===v&&f.number<n)
 const domain=createCharacterService({getRuntimeStorage:()=>repo,getFacts,requireIdle(){},active:new Map()})
 const card=store.getCard('keeper'),characterId=card.characterId
 domain.write(root,{action:'character-roster',characterId,exitAt:{volume,number:5}})
 const point={volume,number:10}
 domain.write(root,{action:'character-save',volume,revisionMode:'supplement',card:{...card,expectedVersion:card.version,character:{...card.character,effectiveFrom:point,state:{...card.character.state,currentCondition:'重返灯塔'}}}})
 domain.write(root,{action:'character-roster',characterId,returnAt:point})
 const read=n=>domain.stateAt(root,volume,n,getFacts(root,volume,n)).find(c=>c.characterId===characterId)
 assert.ok(read(4))
 assert.equal(read(8),undefined)
 assert.equal(read(10)?.state.currentCondition,'重返灯塔')
 assert.equal(read(10).needsReview,false)
})
test('interrupted review discards its partial JSON, finish and usage before continuing',async()=>{
 const review=createWorkflowReviewer(async function*(){
   yield {text:'{"facts": [',finish_reason:'length',usage:{prompt_tokens:100}}
   yield {requestReset:true}
   yield {text:'{"facts":[],"findings":[]}',finish_reason:'stop',usage:{completion_tokens:5}}
 })
 const out=await review({volume,number})
 assert.deepEqual(out.facts,[])
 assert.equal(out.usage.prompt_tokens,undefined)
})
test('protocol errors never retry and a pre-cancelled stream does not start',async()=>{
 let calls=0
 const network=async()=>{calls++;return new Response('data: '+ 'x'.repeat(40)+'\n\n',{headers:{'Content-Type':'text/event-stream'}})}
 const profile={baseUrl:'https://offline.invalid/beta/completions',apiKey:'test',model:'test',protocol:'text-completion',...createFetchTransports(network,{maxLineBytes:32})}
 const adapter=withReconnect(new OpenAICompatibleAdapter(profile),{wait:async()=>true})
 assert.equal(adapter.endpoint,profile.baseUrl)
 const request=new GenerationRequest({model:'test',messages:[{role:'user',content:'local'}],prompt:'local'})
 const run=async(adapter,cancellation)=>{for await(const frame of adapter.stream(request,{cancellation}))void frame}
 const token=new CancellationToken()
 token.cancel()
 await run(new OpenAICompatibleAdapter(profile),token)
 assert.equal(calls,0)
 await assert.rejects(run(adapter,new CancellationToken()),{code:'ADAPTER_INVALID_STREAM'})
 assert.equal(calls,1)
})
test('clearing default numeric options removes the override in both entry formats',()=>{
 for(const [format,entry] of [['world_json',{uid:0,depth:9,order:3,probability:21}],['character_book_v2',{id:0,enabled:true,insertion_order:3,extensions:{depth:9,probability:21}}]]){
   let doc={entries:[entry]}
   for(const [key,expected] of Object.entries({order:100,depth:4,probability:100})){
     doc=patchWorldbookEntry(doc,format,'0',key,undefined)
     assert.equal(worldbookEntryValue(worldbookEntries(doc,format).rows[0],key),expected)
   }
   assert.doesNotMatch(JSON.stringify(doc),/order|depth|probability/)
 }
})
test('authorization schemes are masked',()=>{
 for(const scheme of ['Basic','Token','Bearer'])assert.doesNotMatch(safeText('Authorization: '+scheme+' abc.def'),/abc\.def/)
})
test('an unpublished populated SQLite database cannot be replaced by an empty JSON fallback',t=>{
 const root=temporary(t),repo=createWorkflowSqliteRepository(root)
 try{
   const state=repo.read()
   state.revision++
   state.conversations={saved:'keep'}
   repo.write(state)
 }finally{repo.close()}
 assert.equal(migrateRuntimeToSqlite(root,{force:true}).marker.source,'recovered-sqlite')
 const after=createWorkflowSqliteRepository(root)
 try{assert.equal(after.read().conversations.saved,'keep')}finally{after.close()}
})


test('review: transport errors retry and generic provider codes respect HTTP status',async()=>{
 for(const code of ['TRANSPORT','EAI_AGAIN']){
   let attempts=0
   const adapter=new OpenAICompatibleAdapter({baseUrl:'https://example.test',apiKey:'mock',model:'test',sleeper:async()=>{},maxRetries:1,
    transport:async()=>{
      if(!attempts++)throw Object.assign(Error('offline'),{code})
      return [200,{},Buffer.from(JSON.stringify({choices:[{message:{content:'成功'},finish_reason:'stop'}]}))]
    }})
   await adapter.generate(new GenerationRequest({model:'test',messages:[{role:'user',content:'hello'}]}))
   assert.equal(attempts,2)
 }
 for(const [status,expected] of [[401,'AUTH'],[403,'PERMISSION'],[404,'NOT_FOUND'],[503,'SERVER']]){
   for(const code of ['PI_AI_ERROR','INVALID_REQUEST'])assert.equal(projectModelFailure({status,code,message:'invalid_request'}).code,expected)
 }
})
test('review: a clamped output alias survives frozen preview, request and actual body',async t=>{
 let service
 const root=temporary(t,()=>service.close())
 service=await createDesktopService({home:root})
 const work=await service.call('library.create',{title:'输出参数检查',chapterCount:15})
 const sent=[]
 const connection={...profile,id:'mock',baseUrl:'https://example.test/v1'}
 const adapter=new OpenAICompatibleAdapter({...connection,apiKey:'mock',transport:async(_url,_headers,body)=>{
   sent.push(JSON.parse(body))
   return [200,{},Buffer.from(JSON.stringify({choices:[{message:{content:'完成'},finish_reason:'stop'}]}))]
 }})
 const generate=createWorkflowGenerator({presetLibrary:service.presetLibrary,connections:{resolve:async()=>({ok:true,revision:1,profile:connection,adapter:{async *stream(req){
   assert.equal(req.max_tokens,1024)
   assert.equal(req.toPayload().max_completion_tokens,1024)
   await adapter.generate(req)
   yield {text:'完成',finish_reason:'stop'}
 }}})}})
 const request={...input,root:service.rootOf(work.id),generationTime:'2026-11-25T00:00:00.000Z',generationSeed:42}
 let preview,actual
 for await(const chunk of generate({...request,preview:true}))if(chunk.diagnostics)preview=chunk.diagnostics
 for await(const chunk of generate({...request,compilationId:preview.compilationId}))if(chunk.diagnostics)actual=chunk.diagnostics
 assert.equal(actual.reusedCompilation,true)
 assert.equal(actual.compilationId,preview.compilationId)
 assert.equal(sent.length,1)
 assert.equal(sent[0].max_completion_tokens,1024)
 assert.equal(sent[0].max_tokens,undefined)
})
test('review: missing P6 arrays yield fifteen missing chapters',()=>{
 for(const chapters of [null,undefined]){
   const data=JSON.stringify({cards:[{number:1,title:'第一单元',content:'摘要'.repeat(60),chapters}],plots:[]})
   const report=inspectPreparation(data,{phase:'P6',count:1,planningVersion:1,planningSchemaVersion:1})
   assert.equal(report.rows.filter(r=>r.code==='CHAPTER_MISSING'&&!r.valid).length,15)
 }
})
test('review: nested triple braces and spaced trim work with or without dependencies',()=>{
 for(const deps of [undefined,createLocalDependencies()]){
   const env={...environment,localVariables:{},executeVariableWrites:true}
   const output=expandMacros('{{setvar::x::{{{user}}}}}{{getvar::x}}\n{{ trim }}\n!{{setvar::y::hello\n{{ trim }}\nworld}}',env,deps)
   assert.equal(env.localVariables.x,'{Alice}')
   assert.equal(env.localVariables.y,'helloworld')
   assert.equal(output.text,'{Alice}!')
 }
})
test('review: worldbook outlets, isolated writes and disabled recursion',()=>{
 for(const name of ['BOT','GROUP','CHARIFNOTGROUP'])assert.equal(fixedExternalEntry({constant:true,content:'<'+name+'>'}),false)
 const entries=[
  {uid:1,constant:true,position:7,outletName:'slot',content:'ANCHOR'},
  {uid:2,constant:true,content:'{{setvar::place::port}}{{getvar::place}}::{{outlet::slot}}'},
  {uid:3,constant:true,delayUntilRecursion:1,content:'DELAY1'},
  {uid:4,constant:true,delayUntilRecursion:2,content:'DELAY2'}
 ]
 const wb={...worldbook,books:[{bookId:'b',entries}],settings:{world_info_recursive:false}}
 assert.deepEqual(activate(wb).entries.map(e=>e.uid).sort(),[1,2])
 const result=compilePrompt(createPromptSnapshot(input,{sources}),{revision,environment,profile,worldbook:wb})
 assert.ok(result.wire.messages.some(m=>m.content.includes('port::ANCHOR')))
 const duplicate={uid:5,constant:true,position:7,outletName:'other',content:'ANCHOR'}
 const withDuplicate=compilePrompt(createPromptSnapshot(input,{sources}),{revision,environment,profile,worldbook:{...wb,books:[{bookId:'b',entries:[...entries,duplicate]}]}})
 assert.deepEqual(withDuplicate.contextAudit.worldbookTrace.outletUsage,{used:['slot'],unused:['other']})
 assert.equal(environment.localVariables?.place,undefined)
})
test('review: cache write and read corrections with identical split input totals',()=>{
 for(const [input,read,write] of [['input_tokens','cache_read_input_tokens','cache_creation_input_tokens'],['inputTokens','cacheReadTokens','cacheWriteTokens']]){
  const first={[input]:10,[write]:100},second={[input]:10,[read]:100}
  assert.deepEqual(mergeUsageSnapshot(first,second),second)
  assert.deepEqual(mergeUsageSnapshot(second,first),first)
 }
})
test('review: a fragmented markdown fence cannot mask a refusal after long thinking',async()=>{
 const chunks=['`','``mar','kdown\r','\n<th','ink>','x'.repeat(25000),'</think>我无法为你撰写这一章节，违反内容安全政策。\n```']
 await assert.rejects(async()=>{for await(const chunk of checkedModelStream(chunks.map(text=>({text}))))void chunk},{code:'CONTENT_FILTER'})
})

test('resolve nested outlet values and writes before evaluating their next sibling',()=>{
 for(const deps of [undefined,createLocalDependencies()]){
  const env={...environment,localVariables:{},executeVariableWrites:true,outlets:{who:'{{user}}',init:'{{setvar::city::harbor}}',old:'<USER>'}}
  const render=text=>expandMacros(text,env,deps).text
  assert.equal(render('{{setvar::hero::{{outlet::who}}}}{{getvar::hero}}'),'Alice')
  assert.equal(render('{{outlet::init}}{{getvar::city}}'),'harbor')
  assert.equal(render('{{outlet::old}}'),'Alice')
  env.outlets.loop='{{outlet::loop}}'
  assert.throws(()=>render('{{outlet::loop}}'),{code:'INPUT_INVALID'})
  assert.equal(render('{{// {{outlet::init}} }}OK'),'OK')
 }
})

test('invalid provider bounds cannot produce a successful preview with an unsendable token limit',()=>{
 const lowerBound={...profile.capabilities,bounds:{max_tokens:{min:3000}}}
 const result=compilePrompt(createPromptSnapshot(input,{sources}),{revision,environment,profile:{...profile,capabilities:lowerBound}})
 assert.equal(result.wire.max_completion_tokens,3000)
 for(const bounds of [[1,0],[1,42.5],[200,100]]){
  const capabilities={...profile.capabilities,bounds:{max_tokens:bounds}}
  const result=compilePrompt(createPromptSnapshot(input,{sources}),{revision,environment,profile:{...profile,capabilities}})
  assert.equal(result.ok,false)
 }
})

test('prose validation checks the effective output limit before dispatch',async t=>{
 let service
 const root=temporary(t,()=>service.close())
 service=await createDesktopService({home:root})
 const work=await service.call('library.create',{title:'校验预算检查',chapterCount:15})
 let dispatched=false
 const connection={...profile,id:'mock',baseUrl:'https://example.test/v1'}
 const generate=createWorkflowGenerator({presetLibrary:service.presetLibrary,connections:{resolve:async()=>({ok:true,revision:1,profile:connection,adapter:{async *stream(){dispatched=true;yield {text:'unexpected',finish_reason:'stop'}}}})}})
 const request={...input,kind:'prose-validation',mode:'revise',root:service.rootOf(work.id),targetLength:2500,generationTime:'2026-11-25T00:00:00.000Z',generationSeed:42,validationInput:{text:'文'.repeat(2500),length:{actual:2500},inputHash:'a'.repeat(64),round:1}}
 await assert.rejects(async()=>{for await(const chunk of generate(request))void chunk},{code:'CONTEXT_BUDGET_EXCEEDED'})
 assert.equal(dispatched,false)
})
