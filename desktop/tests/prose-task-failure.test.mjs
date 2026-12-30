import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {responseRefusalCode} from '../packages/novel-contracts/model-response.mjs'
import {checkedModelStream,projectModelFailure} from '../packages/novel-domain/legacy/src/runtime/model-failure.js'
import {usableBody,acceptProseValidation,extractGeneratedProse} from '../packages/novel-domain/legacy/src/host/prose-validation-local.js'
import {runProseChapter} from '../packages/novel-domain/legacy/src/host/prose-validation-pipeline.js'
import {projectRefusedChapter,projectRefusedProse} from '../packages/novel-domain/legacy/src/host/prose-refusal-projection.js'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {createRevision} from '../packages/novel-domain/legacy/src/compat/preset-revision.js'
import {GenerationRequest} from '../packages/novel-domain/legacy/src/runtime/model-adapter.js'
import {OpenAICompatibleAdapter} from '../packages/novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {normalizeError} from '../packages/app-errors/index.mjs'
import {canRecompileFrozenRecord} from '../packages/novel-domain/legacy/src/host/compiler-compatibility.js'
import {canonicalJson} from '../packages/novel-domain/legacy/src/lib/json.js'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'
import {seedTwenty} from './helpers/seed-prose.mjs'
import {withReconnect} from '../packages/provider-gateway/reconnect.mjs'

const failure='好的，这是你需求的最终输出：\n\n【修订请求·第13章】\n\n无法执行本次revise任务，原因如下，请作者补充资料后重新提交：\n\n一、待修订原文缺失。请提供原文。'
const original='守望者沿旧航道调查来信，在码头找到了寄信人的落款。'

test('long failure notices and refusals after long reasoning cannot bypass prose checks',async()=>{
 const longFailure=failure+'\n'+('输入资料待补充。'.repeat(4000))
 assert.equal(responseRefusalCode(longFailure),'MODEL_INPUT_MISSING')
 assert.equal(usableBody(longFailure,'stop'),false)
 assert.equal(responseRefusalCode('<think>'+'检查资料。'.repeat(5000)+'</think>'+failure),'MODEL_INPUT_MISSING')
 async function* chunks(){for(let i=0;i<longFailure.length;i+=2000)yield {text:longFailure.slice(i,i+2000)};yield {finish_reason:'stop'}}
 await assert.rejects(async()=>{for await(const ignored of checkedModelStream(chunks())){}},e=>e.code==='MODEL_INPUT_MISSING')
 assert.equal(responseRefusalCode(original.repeat(2000)),false)
})

test('prewrite reasoning is stripped before prose publication, and reasoning alone is not prose',()=>{
 assert.equal(extractGeneratedProse('<prewrite>仅为写作准备。</prewrite>\n'+original),original)
 assert.equal(extractGeneratedProse('<prewrite>只有准备，没有正文。</prewrite>'),'')
 assert.equal(extractGeneratedProse('<prewrite>尚未结束的准备内容。'),'')
 assert.equal(extractGeneratedProse('```markdown\n<prewrite>仅为准备。</prewrite>\n'+original+'\n```'),original)
 assert.equal(usableBody('<think>只有分析。</think>','stop'),false)
 assert.equal(usableBody('<prewrite>只有准备。</prewrite>','stop'),false)
 assert.equal(usableBody('<think>分析。</think>'+original,'stop'),false,'缓存或校验正文不能夹带未清理的推理')
})

test('a validation JSON whose text contains only reasoning cannot replace a complete draft',()=>{
 for(const text of ['<prewrite>准备正文但没有返回。</prewrite>','<think>分析但没有返回正文。</think>','<think>分析。</think>'+original]){
  assert.throws(()=>acceptProseValidation(JSON.stringify({protocol:'prose-validation-v1',inputHash:'input',changed:true,text}),{text:original,inputHash:'input',complete:true,finish:'stop'}),/可用正文/)
 }
})

test('a continuation marker in the final fact cannot invalidate intact prose or invent a fact',()=>{
 const input={text:'片段',inputHash:'input',complete:false,finish:'stop'}
 const raw=JSON.stringify({protocol:'prose-validation-v1',inputHash:'input',changed:true,text:'完整的修订正文。',facts:[
  {entity:'甲',quote:'修订',certainty:'asserted'},{entity:'乙',quote:'正文',certainty:'hyp'}
 ]}).replace('"hyp"','"hyp"<<<AUTO_CONTINUE>>>"')
 const result=acceptProseValidation(raw,input)
 assert.equal(result.text,'完整的修订正文。')
 assert.deepEqual(result.review.facts.map(f=>f.entity),['甲'])
 assert.throws(()=>acceptProseValidation(raw,{...input,inputHash:'other'}))
 assert.throws(()=>acceptProseValidation(raw,{...input,finish:'length'}))
 assert.throws(()=>acceptProseValidation(raw.replace('完整','"<<<AUTO_CONTINUE>>>"'),input))
 assert.throws(()=>acceptProseValidation(raw.slice(0,-2),input))
})

test('duplicated opening marker requires an explicit answer boundary and never publishes analysis',()=>{
 const mark='<｜begin▁of▁thinking｜>', answer='海面上只剩下一盏灯。'
 const response=mark+'构思过程。'+mark+'好的，正文开始。\n\n'+answer
 assert.equal(extractGeneratedProse(response),answer)
 for(const raw of [mark+'仍在构思',mark+'第一层'+mark+'还没有写完',mark+'好的，正文开始。\n\n'+answer,response+mark+'更多思考',mark+'内容'+mark+'好的，正文开始。\n\n<think>未完'])
  assert.equal(extractGeneratedProse(raw),'')
 assert.equal(extractGeneratedProse('好的，这是你需求的最终输出：\n\n'+answer),answer)
 assert.equal(extractGeneratedProse('“好的，这是你需求的最终输出：”他说。'),'“好的，这是你需求的最终输出：”他说。')
 assert.equal(extractGeneratedProse('正文开始。'),'正文开始。')
})

test('a blank failed reconnect keeps a single fragment for validation but never publishes it as complete',async()=>{
 for(const code of ['MODEL_REQUEST_FAILED','STREAM_INTERRUPTED','PERMISSION','CONTENT_FILTER','cancelled','success']){
  const job={id:'test',kind:'prose',volume:'volume-01',targetLength:100,validationPolicy:{rounds:1},chapters:[{number:7,text:'',state:'pending'}]}
  const inputs=[]
  const completed=await runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control:{stop:false},persist(){},generate:async function*(input){
   if(input.kind==='prose-validation'){
    inputs.push(input.validationInput)
    yield {text:JSON.stringify({protocol:'prose-validation-v1',inputHash:input.validationInput.inputHash,changed:false}),finish_reason:'stop'}
    return
   }
   yield {text:'旧片段。'}
   yield {requestReset:true,reconnect:{attempt:1}}
   yield {text:'本次应保留的片段。'}
   yield {requestReset:true,reconnect:{attempt:2}}
   if(code==='success'){yield {text:'重新生成的新稿。',finish_reason:'stop'};return}
   if(code==='cancelled'){yield {finish_reason:'cancelled'};return}
   throw Object.assign(Error('模拟失败'),{code})
  }})
  assert.equal(completed,code==='success')
  const recover=['MODEL_REQUEST_FAILED','STREAM_INTERRUPTED'].includes(code)
  assert.equal(inputs.length,Number(recover||code==='success'),code)
  if(recover){
   assert.equal(inputs[0].text,'本次应保留的片段。')
   assert.equal(inputs[0].incomplete,true)
   assert.equal(job.chapters[0].generation.complete,false)
  }else if(code==='success')assert.equal(job.chapters[0].text,'重新生成的新稿。')
 }
})

test('validation cannot relabel an unchanged interrupted fragment as a complete chapter',()=>{
 const input={text:'没有下文的半句',inputHash:'fragment',complete:false,finish:'stop'}
 const report=text=>JSON.stringify({protocol:'prose-validation-v1',inputHash:input.inputHash,changed:true,text})
 for(const same of [input.text,input.text+'\n','好的，这是你需求的最终输出：\n'+input.text]){
  assert.throws(()=>acceptProseValidation(report(same),input),/片段/)
 }
 const repaired=input.text+'，终于有了下文。'
 assert.equal(acceptProseValidation(report(repaired),input).text,repaired)
})

test('invalid validation bodies preserve the exact generated draft and discard invalid facts',async()=>{
 for(const invalid of ['reasoning','refusal','malformed','hash']){
  const job={id:'validation-fallback-'+invalid,kind:'prose',volume:'volume-01',targetLength:100,validationPolicy:{rounds:1},chapters:[{number:13,text:'',state:'pending'}]}
  const completed=await runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control:{stop:false},persist(){},generate:async function*(input){
   let text=original
   if(input.kind==='prose-validation')text=invalid==='malformed'?'{"protocol":"prose-validation-v1","text":"未结束':JSON.stringify({protocol:'prose-validation-v1',inputHash:invalid==='hash'?'wrong':input.validationInput.inputHash,changed:true,text:invalid==='reasoning'?'<prewrite>只有准备。</prewrite>':invalid==='refusal'?failure:'另一段正文。',facts:[{entity:'守望者',field:'resources',value:'不可信的新资源'}]})
   yield {text,finish_reason:'stop'}
  }})
  assert.equal(completed,true,invalid);assert.equal(job.chapters[0].text,original,invalid)
  assert.equal(job.chapters[0].validationRounds[0].status,'failed',invalid)
  assert.deepEqual(job.chapters[0].review.facts,[],invalid)
 }
})

test('an explicit API refusal field is terminal even when content is nonempty, for generate and stream',async()=>{
 for(const mode of ['generate','stream'])for(const content of [original,null]){
  let calls=0
  const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:'https://example.invalid/v1',model:'offline',apiKey:'offline',transport:()=>{calls++;return [200,{},Buffer.from(JSON.stringify({choices:[{message:{content,refusal:'Cannot comply.'},finish_reason:'stop'}]}))]},streamTransport:async function*(){calls++;yield 'data: '+JSON.stringify({choices:[{delta:{content,refusal:'Cannot comply.'},finish_reason:'stop'}]});yield 'data: [DONE]'}}),{wait:async()=>{assert.fail('拒绝不应重连')}})
  const request=new GenerationRequest({model:'offline',messages:[{role:'user',content:'写正文'}]})
  await assert.rejects(async()=>{if(mode==='generate')await adapter.generate(request);else for await(const ignored of adapter.stream(request)){}},e=>e.code==='MODEL_REFUSAL')
  assert.equal(calls,1)
 }
})

test('null refusal metadata does not discard ordinary content or its usage',async()=>{
 const adapter=new OpenAICompatibleAdapter({baseUrl:'https://example.invalid/v1',model:'offline',apiKey:'offline',maxRetries:0,transport:()=>[200,{},Buffer.from(JSON.stringify({choices:[{message:{content:original,refusal:null},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:20}}))],streamTransport:async function*(){yield 'data: '+JSON.stringify({choices:[{delta:{content:original,refusal:''},finish_reason:'stop'}],usage:{prompt_tokens:10,completion_tokens:20}});yield 'data: [DONE]'}})
 const request=new GenerationRequest({model:'offline',messages:[{role:'user',content:'写正文'}]})
 assert.equal((await adapter.generate(request)).text,original)
 let result='',usage;for await(const chunk of adapter.stream(request)){result+=chunk.text;usage=chunk.usage??usage}assert.equal(result,original);assert.equal(usage.prompt_tokens,10)
})

test('content-filter termination is authoritative without prose, while stop and length stay unchanged',async()=>{
 for(const finish of ['content_filter','stop','length'])for(const mode of ['generate','stream']){
  const content=finish==='content_filter'?null:original
  const adapter=new OpenAICompatibleAdapter({baseUrl:'https://example.invalid/v1',model:'offline',apiKey:'offline',maxRetries:0,transport:()=>[200,{},Buffer.from(JSON.stringify({choices:[{message:content===null?null:{content},finish_reason:finish}]}))],streamTransport:async function*(){yield 'data: '+JSON.stringify({choices:[{delta:{content},finish_reason:finish}],usage:{prompt_tokens:10,completion_tokens:20}});yield 'data: [DONE]'}})
  const request=new GenerationRequest({model:'offline',messages:[{role:'user',content:'写正文'}]})
  const call=async()=>{if(mode==='generate')return adapter.generate(request);let last,text='',usage;for await(const part of adapter.stream(request)){text+=part.text;last=part.finish_reason??last;usage=part.usage??usage}return {text,finish_reason:last,usage}}
  if(finish==='content_filter')await assert.rejects(call,e=>e.code==='CONTENT_FILTER')
  else{const result=await call();assert.equal(result.text,original);assert.equal(result.finish_reason,finish)}
 }
})

test('reasoning-only generation pauses without validation or a published version',async()=>{
 const job={id:'reasoning-only',kind:'prose',volume:'volume-01',targetLength:100,validationPolicy:{rounds:1},chapters:[{number:13,text:'',state:'pending'}]},calls=[]
 const completed=await runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control:{stop:false},persist(){},generate:async function*(input){calls.push(input.kind??'prose');yield {text:'<prewrite>分析与准备。</prewrite>',finish_reason:'stop'}}})
 assert.equal(completed,false);assert.deepEqual(calls,['prose']);assert.equal(job.chapters[0].generated,false)
 assert.equal(job.chapters[0].selectedVersion,null);assert.equal(job.chapters[0].validationRounds.length,0)
})

test('resuming an old complete reasoning-only checkpoint does not validate or adopt it',async()=>{
 const text='<prewrite>旧版本误标完成的准备内容。</prewrite>',job={id:'old-reasoning',kind:'prose',volume:'volume-01',targetLength:100,validationPolicy:{rounds:1},chapters:[{number:13,text,generated:true,state:'completed',generation:{status:'completed',text,raw:text,complete:true},selectedVersion:{text,stage:'generation',complete:true}}]}
 const completed=await runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control:{stop:false},persist(){},generate:async function*(){assert.fail('无正文的旧检查点不能调用校验')}})
 assert.equal(completed,false);assert.equal(job.chapters[0].generated,false);assert.equal(job.chapters[0].text,'')
 assert.equal(job.chapters[0].generation.raw,text);assert.equal(job.chapters[0].validationRounds.length,0)
})

test('explicit missing-input notices are failures, while dialogue, JSON and ordinary prose remain prose',()=>{
 for(const text of [failure,'无法完成本次改写任务：原文未提供。','我无法修订本章，原因是缺少原文。',`<think>检查输入。</think>\n\`\`\`markdown\n${failure}\n\`\`\``]){
  assert.equal(responseRefusalCode(text),'MODEL_INPUT_MISSING',text)
  assert.equal(usableBody(text,'stop'),false)
 }
 for(const text of [original,'“无法执行本次任务，原文缺失。”守望者读完信上的这句话，走进档案室。','无法完成本次任务，守望者只能带着来信回到灯塔。','守望者发现原文缺失，于是决定寻找另一份记录。',JSON.stringify({text:failure}),'<think>无法执行本次任务，原文缺失。'])assert.equal(responseRefusalCode(text),false,text)
 assert.equal(responseRefusalCode('我无法为你撰写这一章节。'),'MODEL_REFUSAL')
 assert.equal(responseRefusalCode('我无法为你撰写这一章节，违反内容安全政策。'),'CONTENT_FILTER')
 assert.equal(projectModelFailure({message:failure}).code,'MODEL_INPUT_MISSING')
 assert.match(normalizeError({code:'MODEL_INPUT_MISSING',message:failure},{kind:'prose',number:13}).summary,/缺少修订原文或资料/)
})

test('unchanged frozen previews from the installed compiler can be recompiled without accepting edited inputs',()=>{
 const input={task:{number:13},sourceHash:'source',model:'offline'}
 for(const compilerRevision of ['dragon-compat-v2:f194c1672b18c291c5dbebaad73356719c6c36155ea8eb56772116140f9f4fb7','dragon-compat-v2:f18f3088b2a546637e95da7831adf24dd6d58bb9e5b04c316c1789b55544d6f2']){
  const record={fingerprint:sha256Text(canonicalJson({...input,compilerRevision}))}
  assert.equal(canRecompileFrozenRecord(record,input),true)
  assert.equal(canRecompileFrozenRecord(record,{...input,sourceHash:'edited'}),false)
 }
})

test('stream, validation and old checkpoint projections reject task notices without mutating original data',async()=>{
 async function* stream(){yield {text:failure.slice(0,45)};yield {text:failure.slice(45),finish_reason:'stop'}}
 await assert.rejects(async()=>{for await(const ignored of checkedModelStream(stream())){}},e=>e.code==='MODEL_INPUT_MISSING')
 const rejected={text:failure,adopted:true,generated:true,generation:{text:failure,status:'completed',complete:true}}
 const before=structuredClone(rejected)
 assert.equal(projectRefusedChapter(rejected).text,'');assert.equal(projectRefusedChapter(rejected).adopted,false)
 assert.equal(projectRefusedProse(rejected).responseRejected,true)
 assert.deepEqual(rejected,before)
 const raw=JSON.stringify({protocol:'prose-validation-v1',inputHash:'input',changed:true,text:failure})
 assert.throws(()=>acceptProseValidation(raw,{text:original,inputHash:'input',complete:true,finish:'stop'}),e=>e.code==='MODEL_INPUT_MISSING')
 assert.throws(()=>acceptProseValidation('{"protocol":"prose-validation-v1","text":"正文含有"未转义引号""}',{text:original,inputHash:'input',complete:true,finish:'stop'}),/JSON/)
})

test('rewrite and continuation contracts point to the actual request input, and transport retains every context message',()=>{
 const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:13,unit:1,index:0}}
 const revision=createRevision({sourceName:'user-first.json',rawText:JSON.stringify({prompts:[{identifier:'main',role:'user',content:'文风要求。'},{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'chatHistory',enabled:true}]}]})})
 const environment=buildMacroEnvironment({time:'2026-10-26T00:00:00.000Z',randomSeed:42})
 for(const mode of ['revise','continue']){
  const snapshot=createPromptSnapshot({kind:'prose',volume:'volume-01',number:13,mode,...(mode==='revise'?{rewriteSource:original}:{continuation:original})},{sources})
  const result=compilePrompt(snapshot,{revision,environment,profile:{model:'offline',protocol:'chat-completion',contextLimit:131072,outputReserve:8192},outputLimit:8192})
  const prompt=result.wire.messages.map(m=>m.content).join('\n')
  assert.ok(prompt.includes(original));assert.doesNotMatch(prompt,/依据⑨中的原文|紧接⑨中的已有片段/)
  assert.match(prompt,mode==='revise'?/依据本轮任务中的“本章待修订原文”/:/紧接本轮任务中的“本章已有片段”/)
  const adapter=new OpenAICompatibleAdapter({baseUrl:'https://example.invalid/v1',model:'offline',apiKey:'offline'})
  assert.deepEqual(adapter.buildPayload(new GenerationRequest(result.wire),true).messages,result.wire.messages.map(({role,content})=>({role,content})))
 }
})

test('chapter thirteen missing-input response falls back once then pauses, preserving prose without validation or later chapters',async t=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-rewrite-task-failure-')),calls=[],events=[]
 const service=await createDesktopService({home,onEvent:e=>events.push(e),generate:async function*(input){calls.push(input.kind);yield {text:failure,finish_reason:'stop'}}})
 let repository;t.after(async()=>{await service.close();repository?.close();rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})})
 const work=await service.call('library.create',{title:'第十三章修订失败保护',chapterCount:30}),root=service.rootOf(work.id)
 seedTwenty({root});repository=createWorkflowSqliteRepository(root)
 const before=repository.read(),source=before.prose.find(p=>p.number===13),rawBefore=readFileSync(join(root,source.sourcePath),'utf8')
 const write=input=>service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input})
 await write({action:'save-prose-validation',policy:{rounds:1,authorFirst:false,autoRetry:'until-success'},expectedRevision:0})
 const result=await write({action:'start',kind:'prose',volume:'volume-01',start:13,count:2,targetLength:100,regenerate:true})
 let job
 for(let i=0;i<600;i++){job=repository.read().jobs.find(j=>j.id===result.job.id);if(job.state!=='running'&&service.activeCount()===0)break;await new Promise(r=>setTimeout(r,10))}
 assert.equal(job.state,'paused',job.reason);assert.deepEqual(calls,['prose','prose']);assert.equal(job.chapters[0].regenerationFallback.used,true)
 assert.equal(job.chapters[0].generation.code,'MODEL_INPUT_MISSING');assert.equal(job.chapters[0].adopted,false)
 assert.equal(job.chapters[0].text,'');assert.equal(job.chapters[0].rejectedResponse.text,failure)
 assert.equal(job.chapters[0].validationRounds.length,0);assert.equal(job.chapters[1].state,'pending')
 assert.deepEqual(repository.read().prose,before.prose);assert.deepEqual(repository.read().facts,before.facts)
 assert.equal(readFileSync(join(root,source.sourcePath),'utf8'),rawBefore)
 assert.equal(events.filter(e=>e.type==='app-error'&&e.data.code==='MODEL_INPUT_MISSING').length,1)
})
