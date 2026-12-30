import test from 'node:test'
import assert from 'node:assert/strict'
import {runProseChapter} from '../packages/novel-domain/legacy/src/host/prose-validation-pipeline.js'
import {scheduledModelStream} from '../packages/novel-domain/legacy/src/host/model-stream-scheduling.js'

const body='守望者沿航道调查来信，在灯塔旁找到了新的线索。'.repeat(30)
test('per-frame cumulative usage does not checkpoint every reasoning frame or starve host controls',async()=>{
 let pulse=false,persisted=0,produced=0,observedPulse=false
 const timer=setTimeout(()=>{pulse=true},0)
 const job={id:'pressure',volume:'volume-01',targetLength:100,validationPolicy:{rounds:0},chapters:[{number:14,text:'',state:'pending'}]}
 const result=await runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control:{stop:false},persist(){persisted++},generate:async function*(){
  for(let i=1;i<=3000;i++){produced=i;if(pulse)observedPulse=true;yield {text:'',usage:{prompt_tokens:200,completion_tokens:i}}}
  yield {text:body,finish_reason:'stop',usage:{prompt_tokens:200,completion_tokens:3001}}
 }})
 clearTimeout(timer)
 assert.equal(result,true);assert.equal(produced,3000);assert.equal(job.chapters[0].text,body);assert.equal(job.chapters[0].generation.usage.completion_tokens,3001)
 assert.ok(persisted<25,`Expected bounded checkpoints, received ${persisted}`)
 assert.equal(observedPulse,true,'Buffered stream starved timers/host controls until the entire stream finished')
})

test('a stop received during a buffered usage burst preserves received usage without publishing or validating',async()=>{
 const control={stop:false},token={cancelled:false};let produced=0
 const timer=setTimeout(()=>{control.stop=true;token.cancelled=true},0)
 const job={id:'stop-pressure',volume:'volume-01',targetLength:100,validationPolicy:{rounds:2},chapters:[{number:14,text:'',state:'pending'}]}
 let validationCalls=0
 const result=await runProseChapter({job,index:0,request:{task:{}},token,control,persist(){},generate:async function*(input){
  if(input.kind==='prose-validation')validationCalls++
  for(let i=1;i<=10000;i++){produced=i;yield {text:i===1?body:'',usage:{prompt_tokens:200,completion_tokens:i}}}
  yield {finish_reason:'stop'}
 }})
 clearTimeout(timer)
 assert.equal(result,false);assert.ok(produced<10000,'Stop was not handled until the full buffered burst drained');assert.equal(validationCalls,0);assert.equal(job.chapters[0].adopted,undefined)
 assert.equal(job.chapters[0].generation.status,'cancelled');assert.ok(job.chapters[0].generation.usage.completion_tokens>0)
})

test('coalescing preserves exact prose, usage-only final frames, finish reasons and lifecycle ordering',async()=>{
 const frames=[{diagnostics:{compilationId:'id'}},{requestDispatched:true},{text:'甲',usage:{prompt_tokens:12,completion_tokens:1}},{text:'乙',usage:{completion_tokens:2}},{text:'丙'},{finish_reason:'length'},{usage:{completion_tokens:3}}],result=[]
 async function* source(){yield* frames}
 for await(const chunk of scheduledModelStream(source()))result.push(chunk)
 assert.equal(result.map(c=>c.text??'').join(''),'甲乙丙');assert.deepEqual(result[0],frames[0]);assert.deepEqual(result[1],frames[1]);assert.equal(result.find(c=>c.finish_reason).finish_reason,'length')
 assert.equal(result.at(-1).usage.completion_tokens,3)
 const merged=result.reduce((value,c)=>({...value,...c.usage}),{});assert.deepEqual(merged,{prompt_tokens:12,completion_tokens:3})
})

test('pending text/usage is flushed on stream errors and reconnect reset never mixes old prose into the new answer',async()=>{
 const error=Object.assign(Error('connection ended'),{code:'STREAM_CLOSED'}),result=[]
 async function* failed(){yield {text:'已收到'};yield {text:'末尾',usage:{completion_tokens:7}};throw error}
 await assert.rejects(async()=>{for await(const chunk of scheduledModelStream(failed()))result.push(chunk)},e=>e===error)
 assert.equal(result.map(c=>c.text??'').join(''),'已收到末尾');assert.equal(result.at(-1).usage.completion_tokens,7)
 const reset={requestReset:true,attemptUsages:[{completion_tokens:7}],reconnect:{attempt:1}},received=[]
 async function* retried(){yield {text:'旧'};yield {text:'片段',usage:{completion_tokens:7}};yield reset;yield {text:'新'};yield {text:'正文',finish_reason:'stop',usage:{completion_tokens:10}}}
 for await(const chunk of scheduledModelStream(retried()))received.push(chunk)
 let prose='';for(const chunk of received){if(chunk.requestReset)prose='';prose+=chunk.text??''}
 assert.equal(prose,'新正文');assert.deepEqual(received.find(c=>c.requestReset),reset);assert.equal(received.at(-1).finish_reason,'stop')
})

test('dense usage frames during validation retain the exact validated body and final usage',async()=>{
 const job={id:'review-pressure',volume:'volume-01',targetLength:100,validationPolicy:{rounds:1},chapters:[{number:14,text:'',state:'pending'}]};let persisted=0
 const result=await runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control:{stop:false},persist(){persisted++},generate:async function*(input){
  if(input.kind!=='prose-validation'){yield {text:body,finish_reason:'stop'};return}
  const response=JSON.stringify({protocol:'prose-validation-v1',inputHash:input.validationInput.inputHash,changed:false,issues:[],changes:[],remaining:[],decisions:[],facts:[]})
  for(let i=1;i<=1500;i++)yield {text:'',usage:{prompt_tokens:300,completion_tokens:i}}
  for(const [i,text] of Array.from(response).entries())yield {text,usage:{prompt_tokens:300,completion_tokens:1501+i}}
  yield {finish_reason:'stop',usage:{prompt_tokens:300,completion_tokens:2000}}
 }})
 assert.equal(result,true);assert.equal(job.chapters[0].text,body);assert.equal(job.chapters[0].validationRounds[0].status,'unchanged');assert.equal(job.chapters[0].validationRounds[0].usage.completion_tokens,2000);assert.ok(persisted<30,`Too many checkpoints: ${persisted}`)
})

test('a received text tail is delivered on schedule even while the provider next event is stalled',async()=>{
 let release;const gate=new Promise(resolve=>{release=resolve})
 async function* source(){yield {text:'开头'};yield {text:'已经收到的尾部',usage:{completion_tokens:8}};await gate;yield {finish_reason:'stop'}}
 const iterator=scheduledModelStream(source());assert.equal((await iterator.next()).value.text,'开头')
 const next=iterator.next();let deadline
 try{
  const result=await Promise.race([next,new Promise(resolve=>{deadline=setTimeout(()=>resolve({stalled:true}),1400)})])
  assert.equal(result.stalled,undefined,'A received tail remained buffered until another provider event')
  assert.equal(result.value.text,'已经收到的尾部');assert.equal(result.value.usage.completion_tokens,8)
 }finally{clearTimeout(deadline);release();await next;await iterator.return()}
})

test('coalescing cannot erase a valid stream diagnostic with a later empty optional field',async()=>{
 const diagnostic={receivedEvents:2,termination:'in-progress'},chunks=[]
 async function* source(){yield {text:'开头'};yield {text:'中间',streamDiagnostics:diagnostic};yield {text:'结尾',streamDiagnostics:undefined};yield {finish_reason:'stop'}}
 for await(const chunk of scheduledModelStream(source()))chunks.push(chunk)
 assert.deepEqual(chunks.find(c=>c.streamDiagnostics)?.streamDiagnostics,diagnostic)
})

test('the first delivered prose frame is checkpointed even if the provider stalls before a second frame',async()=>{
 let enter,release;const entered=new Promise(r=>{enter=r}),gate=new Promise(r=>{release=r})
 const control={stop:false},job={id:'first-frame-idle',volume:'volume-01',targetLength:100,validationPolicy:{rounds:0},chapters:[{number:14,text:'',state:'pending'}]}
 const running=runProseChapter({job,index:0,request:{task:{}},token:{cancelled:false},control,persist(){},generate:async function*(){yield {text:body};enter();await gate;yield {finish_reason:'stop'}}})
 try{await entered;assert.equal(job.chapters[0].generation.raw,body,'The second buffering layer retained the only received frame without a checkpoint')}
 finally{release();await running}
})

test('closing a preview after diagnostics never advances into model dispatch',async()=>{
 let dispatched=0,closed=0,cancelled=0
 async function* source(){try{yield {diagnostics:{compilationId:'preview'}};dispatched++;yield {requestDispatched:true}}finally{closed++}}
 const iterator=scheduledModelStream(source(),{token:{cancel(){cancelled++}}})
 assert.equal((await iterator.next()).value.diagnostics.compilationId,'preview');await iterator.return()
 assert.equal(dispatched,0);assert.equal(closed,1);assert.equal(cancelled,0)
})

test('timed flushing keeps one source read in flight and abandonment cancels and closes it',async()=>{
 let reads=0,returns=0,cancelled=0,release
 const source={ [Symbol.asyncIterator](){return this},next(){reads++;if(reads===1)return Promise.resolve({value:{text:'首段'},done:false});if(reads===2)return Promise.resolve({value:{text:'尾段'},done:false});if(reads>3)throw Error('Overlapping source read');return new Promise(r=>{release=r})},return(){returns++;release?.({done:true});return Promise.resolve({done:true})} }
 const iterator=scheduledModelStream(source,{token:{cancel(){cancelled++}}})
 await iterator.next();const tail=await iterator.next();assert.equal(tail.value.text,'尾段');assert.equal(reads,3)
 await iterator.return();assert.equal(returns,1);assert.equal(cancelled,1);assert.equal(reads,3)
})
