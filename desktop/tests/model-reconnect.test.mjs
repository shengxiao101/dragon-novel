import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {withReconnect} from '../packages/provider-gateway/reconnect.mjs'
import {OpenAICompatibleAdapter} from '../packages/provider-gateway/index.mjs'
import {GenerationRequest,CancellationToken} from '../packages/provider-gateway/index.mjs'
import {checkedModelStream} from '../packages/novel-domain/legacy/src/runtime/model-failure.js'
import {collectStream} from '../packages/novel-domain/legacy/src/runtime/model-adapter.js'
const fast={wait:async()=>true,delays:[0,0,0,0]},request=new GenerationRequest({messages:[{role:'user',content:'固定提示词'}],model:'test',max_tokens:100})
async function collect(stream){let text='',resets=0;for await(const chunk of stream){if(chunk.requestReset){text='';resets++}text+=chunk.text??''}return {text,resets}}
const frame=(content,finish_reason=null)=>'data: '+JSON.stringify({choices:[{delta:{content},finish_reason}]})
function simulated(lines){
 const bodies=[]
 const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',model:'test',apiKey:'unused',
  async *streamTransport(url,headers,body){bodies.push(body.toString());yield* lines(bodies.length)}
 }),fast)
 return {adapter,bodies}
}
test('a gateway returning a complete JSON response to a stream request does not cause resubmission',async()=>{
 const response={id:'answer',choices:[{message:{content:'完整正文'},finish_reason:'stop'}],usage:{prompt_tokens:22,completion_tokens:4}}
 for(const lines of [[JSON.stringify(response)],JSON.stringify(response,null,2).split('\n'),['data: '+JSON.stringify(response),'data: [DONE]']]){
  const {adapter,bodies}=simulated(()=>lines)
  const answer=await collectStream(adapter.stream(request))
  assert.equal(answer.text,'完整正文')
  assert.equal(answer.usage.completion_tokens,4)
  assert.equal(bodies.length,1)
 }
})
test('a transport failure after explicit stop or length must not resubmit a finished model call',async()=>{
 for(const finish of ['stop','length']){
  let calls=0
  const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',model:'test',apiKey:'unused',
   async *streamTransport(){
    calls++
    yield frame('已接收的模型输出',finish)
    throw Object.assign(Error('socket reset'),{code:'ECONNRESET'})
   }
  }),fast)
  const chunks=[]
  for await(const chunk of checkedModelStream(adapter.stream(request)))chunks.push(chunk)
  assert.equal(calls,1)
  assert.equal(chunks.map(c=>c.text).join(''),'已接收的模型输出')
  assert.equal(chunks.at(-1).finish_reason,finish)
  assert.equal(chunks.some(c=>c.requestReset),false)
 }
})
test('stopping during reconnect backoff keeps the interrupted chapter available',async()=>{
 const cancellation=new CancellationToken()
 let calls=0
 const adapter=withReconnect({async *stream(){
  calls++
  yield {text:'仍应保留的片段'}
  throw Object.assign(Error('连接中断'),{code:'TRANSPORT'})
 }},{...fast,wait:async()=>{cancellation.cancel();return false}})
 const chunks=[]
 for await(const chunk of checkedModelStream(adapter.stream(request,{cancellation}),{cancellation}))chunks.push(chunk)
 assert.equal(chunks.at(-1).finish_reason,'cancelled')
 assert.equal(calls,1)
 assert.equal(chunks.some(c=>c.requestReset),false)
})
test('JSON quota and refusal responses are terminal even under HTTP 200',async()=>{
 for(const [response,code] of [
  [{error:{code:'insufficient_quota',message:'private'}},'QUOTA'],
  [{choices:[{message:{refusal:'private'},finish_reason:'stop'}]},'MODEL_REFUSAL']
 ]){
  const {adapter,bodies}=simulated(()=>[JSON.stringify(response)])
  await assert.rejects(collect(adapter.stream(request)),e=>e.code===code&&!e.message.includes('private'))
  assert.equal(bodies.length,1)
 }
})
test('a broken frame after prose reconnects with the original payload and replaces old output',async()=>{
 for(const broken of ['data: {"choices":[',Buffer.from([0xff]),'data: {"error":{"type":"internal_server_error"}}']){
  const {adapter,bodies}=simulated(n=>n===1?[frame('旧片段'),broken]:[frame('新正文','stop')])
  const result=await collectStream(checkedModelStream(adapter.stream(request)))
  assert.equal(result.text,'新正文')
  assert.equal(bodies.length,2)
  assert.equal(bodies[0],bodies[1])
 }
})
test('empty successful streams retry but never exceed the shared four reconnects',async()=>{
 const {adapter,bodies}=simulated(n=>n%2?['data: [DONE]']:[frame('  ','stop')])
 await assert.rejects(collect(adapter.stream(request)),{code:'EMPTY_RESPONSE',reconnects:4,retryExhausted:true})
 assert.equal(bodies.length,5)
})
test('malformed first frame, explicit refusals and quota failures are terminal',async()=>{
 for(const [lines,code] of [
  [['data: {'],'ADAPTER_INVALID_STREAM'],
  [[frame('旧片段'),'data: {"error":{"code":"insufficient_quota","message":"private"}}'],'QUOTA'],
  [[frame('旧片段'),'data: {"error":{"code":"content_filter"}}'],'CONTENT_FILTER'],
  [[frame('抱歉，我不能为你写这一章。'),'data: {'],'MODEL_REFUSAL']
 ]){
  const {adapter,bodies}=simulated(()=>lines)
  await assert.rejects(collect(checkedModelStream(adapter.stream(request))),e=>e.code===code&&!e.message.includes('private'))
  assert.equal(bodies.length,1)
 }
})
test('partial malformed streams are bounded, blank prompts never leave the adapter',async()=>{
 const {adapter,bodies}=simulated(()=>[frame('正文片段'),'data: {'])
 assert.throws(()=>new GenerationRequest({model:'test',messages:[{role:'user',content:' '}]}),{code:'INVALID_REQUEST'})
 assert.equal(bodies.length,0)
 await assert.rejects(collect(adapter.stream(request)),{code:'STREAM_INTERRUPTED',reconnects:4,retryExhausted:true})
 assert.equal(bodies.length,5)
})
test('empty SSE keepalives do not restart a valid answer; output limits do not trigger reconnects',async()=>{
 const {adapter,bodies}=simulated(()=>[frame('开头'),'data: ',frame('结尾','stop'),'data: [DONE]'])
 assert.deepEqual(await collect(adapter.stream(request)),{text:'开头结尾',resets:0})
 assert.equal(bodies.length,1)
 const capped=simulated(()=>[frame('','length'),'data: [DONE]'])
 await collect(capped.adapter.stream(request))
 assert.equal(capped.bodies.length,1)
})
test('four reconnects after first dispatch and one final failure',async()=>{let calls=0;const events=[],adapter=withReconnect({model:'test',async *stream(){calls++;throw Object.assign(Error('网络失败'),{code:'TRANSPORT'})}},{...fast,onProgress:e=>events.push(e)});await assert.rejects(()=>collect(adapter.stream(request)),e=>e.retryExhausted===true&&e.reconnects===4&&!!e.errorId);assert.equal(calls,5);assert.deepEqual(events.filter(e=>e.state==='reconnecting').map(e=>e.attempt),[1,2,3,4])})
test('a transport AbortError without a cancellation signal is retried and reported',async()=>{
  let calls=0
  const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:'http://127.0.0.1:1',model:'test',apiKey:'local-test',async *streamTransport(){calls++;throw new DOMException('Connection interrupted','AbortError')}}),fast)
  await assert.rejects(()=>collect(adapter.stream(request)),{code:'TRANSPORT',reconnects:4})
  assert.equal(calls,5)
})
test('an unclassified terminal adapter error cannot be retried again by the chapter layer',async()=>{let calls=0;const adapter=withReconnect({async *stream(){calls++;throw Error('未分类服务错误')}},fast);await assert.rejects(()=>collect(adapter.stream(request)),error=>error.retryTerminal===true&&error.reconnects===0);assert.equal(calls,1)})
for(const code of ['AUTH','PERMISSION','BAD_REQUEST','NOT_FOUND','QUOTA','ADAPTER_INVALID_STREAM'])test(`${code} is never retried`,async()=>{let calls=0;const adapter=withReconnect({async *stream(){calls++;throw Object.assign(Error('明确失败'),{code})}},fast);await assert.rejects(()=>collect(adapter.stream(request)));assert.equal(calls,1)})
test('partial streams reset text and refusal checking before another attempt',async()=>{let calls=0;const adapter=withReconnect({async *stream(){if(++calls===1){yield {text:'旧片段'};throw Object.assign(Error('连接中断'),{code:'TRANSPORT'})}yield {text:'完整新结果',finish_reason:'stop'}}},fast);assert.deepEqual(await collect(checkedModelStream(adapter.stream(request))),{text:'完整新结果',resets:1})})
test('stop during backoff ends without dispatching another request',async()=>{let calls=0;const cancellation=new CancellationToken(),adapter=withReconnect({async *stream(){calls++;throw Object.assign(Error('网络失败'),{code:'TRANSPORT'})}},{...fast,wait:async()=>{cancellation.cancel();return false}});const chunks=[];for await(const chunk of adapter.stream(request,{cancellation}))chunks.push(chunk);assert.equal(calls,1);assert.equal(chunks.at(-1).finish_reason,'cancelled')})
test('a truncated stream without finish marker reconnects rather than publishing completion',async()=>{let calls=0;const adapter=withReconnect({async *stream(){calls++;yield {text:calls===1?'半截':'完整',...(calls===1?{}:{finish_reason:'stop'})}}},fast);assert.equal((await collect(adapter.stream(request))).text,'完整');assert.equal(calls,2)})
for(const known of [true,false])test(`usage across reconnects preserves ${known?'known totals':'unknown earlier usage'}`,async()=>{let calls=0;const adapter=withReconnect({async *stream(){if(++calls===1){yield {text:'旧',...(known?{usage:{prompt_tokens:20,completion_tokens:2}}:{})};throw Object.assign(Error('断线'),{code:'TRANSPORT'})}yield {text:'新',finish_reason:'stop',usage:{prompt_tokens:10,completion_tokens:1}}}},fast);let usage;for await(const chunk of adapter.stream(request))if(chunk.usage)usage=chunk.usage;assert.equal(usage.promptTokens,known?30:null);assert.equal(usage.knownUsage.promptTokens,known?30:10);assert.equal(usage.missingUsageCount,known?0:1)})
test('real HTTP reconnects reuse identical payload; Retry-After is observed',async t=>{let calls=0;const bodies=[],waits=[],server=createServer(async(req,res)=>{let text='';for await(const part of req)text+=part;bodies.push(text);if(++calls<5){res.writeHead(503,{'Retry-After':'2'});res.end('{}');return}res.writeHead(200,{'Content-Type':'text/event-stream'});res.end(`data: ${JSON.stringify({choices:[{delta:{content:'成功'},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`)});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>server.close());const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model:'test',apiKey:'local-test',maxRetries:5}),{...fast,wait:async ms=>{waits.push(ms);return true}});assert.equal((await collect(adapter.stream(request))).text,'成功');assert.equal(calls,5);assert.equal(new Set(bodies).size,1);assert.deepEqual(waits,[2000,2000,2000,2000])})
const unknownEvent='data: '+JSON.stringify({error:{code:'unlisted',message:'opaque private detail'}})
const reasoningFrame='data: '+JSON.stringify({choices:[{delta:{reasoning_content:'private'}}]})
test('a relay can return a full message beside an empty delta after reasoning without another billable call',async()=>{
 for(const delta of [{},{content:null},{content:''},{reasoning_content:'private'}]){
  const answer='data: '+JSON.stringify({choices:[{delta,message:{content:'完整回答'},finish_reason:'stop'}]})
  for(const earlier of [[],[frame('完整回答')]]){
   const {adapter,bodies}=simulated(()=>[reasoningFrame,...earlier,answer,'data: [DONE]'])
   assert.deepEqual(await collect(adapter.stream(request)),{text:'完整回答',resets:0})
   assert.equal(bodies.length,1)
  }
 }
})
test('a slow empty retry on DeepSeek keeps every thinking and sampling setting at its original value',async()=>{
 let clock=0
 const bodies=[],model='deepseek-v4.1-flash-1214'
 const req=new GenerationRequest({model,messages:[{role:'user',content:'原有请求'}],max_tokens:65535,stream_options:{include_usage:true}})
 const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',model,apiKey:'unused',
  async *streamTransport(url,headers,body){
   bodies.push(body.toString())
   if(bodies.length===1){yield reasoningFrame;clock+=603000;yield unknownEvent}
   else yield frame('已完成','stop')
  }
 }),{...fast,now:()=>clock})
 const chunks=[]
 for await(const chunk of adapter.stream(req))chunks.push(chunk)
 assert.equal(bodies.length,2)
 assert.equal(bodies[0],bodies[1])
 for(const key of ['thinking','reasoning_effort','enable_thinking'])assert.ok(!Object.hasOwn(JSON.parse(bodies[0]),key))
 const retry=chunks.find(c=>c.requestReset).reconnect
 assert.equal(retry.elapsedMs,603000)
 assert.equal(retry.code,'EMPTY_RESPONSE')
})
test('reasoning without answer text is progress for reconnects, never a prose checkpoint',async()=>{
 for(const frames of [[reasoningFrame,unknownEvent],[frame(''),frame(''),unknownEvent],[reasoningFrame,'data: {']]){
  const {adapter,bodies}=simulated(n=>n===1?frames:[frame('校验结果','stop')])
  const chunks=[]
  for await(const chunk of checkedModelStream(adapter.stream(request)))chunks.push(chunk)
  assert.equal(bodies.length,2)
  assert.equal(new Set(bodies).size,1)
  assert.equal(chunks.filter(c=>c.requestReset).length,1)
  assert.equal(chunks.map(c=>c.text).join(''),'校验结果')
  assert.doesNotMatch(JSON.stringify(chunks),/private/)
 }
 const {adapter}=simulated(()=>[...Array(600).fill(reasoningFrame),frame('回答','stop')])
 const chunks=[]
 for await(const chunk of adapter.stream(request))chunks.push(chunk)
 assert.equal(chunks.length,2)
 assert.deepEqual(chunks[0],{reasoningStarted:true})
 assert.equal(chunks[1].text,'回答')
})
test('reasoning-only failures respect retry limit and explicit refusals',async()=>{
 const {adapter,bodies}=simulated(()=>[reasoningFrame,unknownEvent])
 await assert.rejects(collect(adapter.stream(request)),{code:'EMPTY_RESPONSE',reconnects:4,retryExhausted:true})
 assert.equal(bodies.length,5)
 for(const [frames,code] of [
  [[frame(''),unknownEvent],'MODEL_REQUEST_FAILED'],
  [[reasoningFrame,'data: {"error":{"code":401}}'],'AUTH'],
  [[reasoningFrame,'data: {"error":{"code":"insufficient_quota"}}'],'QUOTA'],
  [[reasoningFrame,frame('','content_filter')],'CONTENT_FILTER']
 ]){
  const attempt=simulated(()=>frames)
  await assert.rejects(collect(attempt.adapter.stream(request)),{code,reconnects:0})
  assert.equal(attempt.bodies.length,1)
 }
})
test('unknown SSE error after partial prose or validation resets only that request',async()=>{
 for(const [partial,complete] of [['半句正文','新正文'],['{"protocol":"prose-val','{"corrected":"新正文"}']]){
  const {adapter,bodies}=simulated(n=>n===1?[frame(partial),unknownEvent]:[frame(complete,'stop'),'data: [DONE]'])
  assert.deepEqual(await collect(checkedModelStream(adapter.stream(request))),{text:complete,resets:1})
  assert.equal(bodies.length,2)
  assert.equal(bodies[0],bodies[1])
 }
})
test('unclassified event mid-answer exhausts exactly four reconnects without leaking provider text',async()=>{
 const {adapter,bodies}=simulated(()=>[frame('半句'),unknownEvent])
 await assert.rejects(collect(checkedModelStream(adapter.stream(request))),e=>
   e.code==='STREAM_INTERRUPTED'&&e.reconnects===4&&e.retryExhausted&&!e.message.includes('private'))
 assert.equal(bodies.length,5)
})
test('SSE errors outside a partial answer and explicit client errors stay terminal',async()=>{
 for(const [lines,code] of [
  [[unknownEvent],'MODEL_REQUEST_FAILED'],
  [[frame('已结束','stop'),unknownEvent],'MODEL_REQUEST_FAILED'],
  [[frame('半句'),'data: {"error":{"status":"403","message":"private"}}'],'PERMISSION'],
  [[frame('半句'),'data: {"error":{"code":401}}'],'AUTH'],
  [[frame('半句'),'data: {"error":{"type":"invalid_request_error"}}'],'INVALID_REQUEST'],
  [[frame('半句'),'data: {"error":{"code":"context_length_exceeded"}}'],'CONTEXT_WINDOW_EXCEEDED'],
  [[frame('半句'),'data: {"error":{"code":"insufficient_quota"}}'],'QUOTA'],
  [[frame('半句'),'data: {"error":{"code":"content_filter"}}'],'CONTENT_FILTER']
 ]){
  const {adapter,bodies}=simulated(()=>lines)
  await assert.rejects(collect(checkedModelStream(adapter.stream(request))),{code,reconnects:0})
  assert.equal(bodies.length,1)
 }
})
