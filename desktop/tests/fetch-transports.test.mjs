import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {createFetchTransports} from '../packages/provider-gateway/fetch-transports.mjs'
import {createConnectionService} from '../packages/provider-gateway/index.mjs'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {runProseChapter} from '../packages/novel-domain/legacy/src/host/prose-validation-pipeline.js'
import {OpenAICompatibleAdapter} from '../packages/novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {GenerationRequest,CancellationToken} from '../packages/novel-domain/legacy/src/runtime/model-adapter.js'
import {streamLines} from '../packages/provider-gateway/stream-lines.mjs'

const stream=createFetchTransports(fetch).streamTransport
async function server(t,handler){const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});return `http://127.0.0.1:${server.address().port}`}
async function collect(iter){const parts=[];for await(const part of iter)parts.push(part);return parts}

test('fetch transport preserves SSE bytes across chunk and Unicode boundaries, including final line',async()=>{
  const bytes=Buffer.from('data: 你好\r\n\nlast'),calls=[]
  const network=async(...args)=>{calls.push(args);return new Response(new ReadableStream({start(controller){for(const byte of bytes)controller.enqueue(Uint8Array.of(byte));controller.close()}}))}
  const transport=createFetchTransports(network)
  const lines=await collect(transport.streamTransport('https://relay.example/v1',{},'{}',1))
  assert.deepEqual(lines.map(line=>line.toString()),['data: 你好\r\n','\n','last'])
  assert.equal(calls[0][1].redirect,'error');assert.equal(calls[0][1].credentials,'omit')
})

test('a long one-byte-fragmented line preserves bytes with linear concatenation work',async()=>{
 const bytes=Buffer.from('data: '+ '灯塔线索'.repeat(10000)),original=Buffer.concat;let copied=0
 Buffer.concat=(parts,length)=>{copied+=length??parts.reduce((n,p)=>n+p.length,0);return original(parts,length)}
 let lines
 try{lines=await collect(streamLines((async function*(){for(const byte of bytes)yield Uint8Array.of(byte)})()))}finally{Buffer.concat=original}
 assert.deepEqual(lines,[bytes]);assert.ok(copied<=bytes.length*3,`copied ${copied} bytes for ${bytes.length} input bytes`)
})

test('non-streaming adapter retains status, headers and body for upstream errors',async()=>{
  const transport=createFetchTransports(async()=>new Response('{"error":"bad key"}',{status:401,headers:{'retry-after':'7'}}))
  const [status,headers,body]=await transport.transport('https://relay.example',{},'{}',1)
  assert.equal(status,401);assert.equal(headers['retry-after'],'7');assert.equal(body.toString(),'{"error":"bad key"}')
})

test('fragmented SSE lines have a bounded size and close their response on overflow',async()=>{
 let closed=false,sent=0
 const network=async()=>new Response(new ReadableStream({pull(controller){if(sent++<10)controller.enqueue(new Uint8Array(16));else controller.close()},cancel(){closed=true}}))
 const transport=createFetchTransports(network,{maxLineBytes:64})
 await assert.rejects(collect(transport.streamTransport('https://relay.example',{},'{}',1)),error=>error.message==='ADAPTER_INVALID_STREAM')
 assert.equal(closed,true)
})

test('non-streaming bodies are bounded without losing HTTP error status',async()=>{
 const transport=createFetchTransports(async()=>new Response('x'.repeat(128)),{maxResponseBytes:64})
 await assert.rejects(transport.transport('https://relay.example',{},'{}',1),error=>error.code==='ADAPTER_INVALID_RESPONSE')
 const failed=createFetchTransports(async()=>new Response('x'.repeat(128),{status:401}),{maxResponseBytes:64})
 const [status,,body]=await failed.transport('https://relay.example',{},'{}',1);assert.equal(status,401);assert.ok(body.length<=64)
})

test('streaming HTTP failures preserve auth, quota and retry-after semantics',async()=>{
  for(const [status,body,code] of [[401,'{}',undefined],[429,'{"error":{"code":"insufficient_quota"}}','QUOTA'],[503,'{}',undefined]]){
    const transport=createFetchTransports(async()=>new Response(body,{status,headers:{'retry-after':'3'}}))
    await assert.rejects(collect(transport.streamTransport('https://relay.example',{},'{}',1)),error=>error.httpStatus===status&&error.code===code&&error.retryAfter==='3')
  }
})

test('both stream transports retry only a clear rejection of the usage flag',async t=>{
  const rejected={error:{code:'unsupported_parameter',param:'stream_options.include_usage',message:'flag not available'}}
  const done='data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  for(const transport of [{},createFetchTransports(fetch)]){
    const posts=[]
    const url=await server(t,async(req,res)=>{
      let raw=''
      for await(const part of req)raw+=part
      const body=JSON.parse(raw);posts.push(body)
      if(body.model==='bad'){res.writeHead(400).end(JSON.stringify({error:{param:'model',message:'model not available'}}));return}
      if(body.model==='fails'){res.writeHead(422).end(JSON.stringify({error:{message:'Unknown field: include_usage'}}));return}
      if(body.stream_options){res.writeHead(400).end(JSON.stringify(rejected));return}
      res.writeHead(200).end(done)
    })
    const adapter=new OpenAICompatibleAdapter({baseUrl:url,apiKey:'fake',model:'test',...transport})
    const request=model=>new GenerationRequest({model,messages:[{role:'user',content:'local'}],stream_options:{include_usage:true}})
    const chunks=await collect(adapter.stream(request('test')))
    assert.ok(chunks.some(chunk=>chunk.streamUsageFallback))
    assert.equal(chunks.map(chunk=>chunk.text??'').join(''),'OK')
    assert.equal(posts.length,2)
    const {stream_options,...withoutFlag}=posts[0]
    assert.deepEqual(stream_options,{include_usage:true})
    assert.deepEqual(posts[1],withoutFlag)
    await assert.rejects(collect(adapter.stream(request('bad'))),error=>error.httpStatus===400)
    assert.equal(posts.length,3)
    await assert.rejects(collect(adapter.stream(request('fails'))),error=>error.httpStatus===422)
    assert.equal(posts.length,5)
    const cancellation=new CancellationToken()
    const cancelling=adapter.stream(request('test'),{cancellation})
    assert.equal((await cancelling.next()).value.streamUsageFallback,true)
    cancellation.cancel()
    assert.equal((await cancelling.next()).value.finish_reason,'cancelled')
    await cancelling.return()
    assert.equal(posts.length,6)
  }
})

test('idle timeout remains a timeout; slow continuous generation resets the deadline',async t=>{
  const url=await server(t,(req,res)=>{res.writeHead(200);res.write('a\n');const interval=setInterval(()=>res.write('b\n'),50);setTimeout(()=>{clearInterval(interval);res.end('c\n')},280);res.on('close',()=>clearInterval(interval))})
  const lines=await collect(stream(url,{},'{}',.15));assert.equal(lines.at(-1).toString(),'c\n')
  const stalled=await server(t,(req,res)=>{res.writeHead(200);res.write('a\n')})
  await assert.rejects(collect(stream(stalled,{},'{}',.1)),error=>error.name==='TimeoutError'&&error.code==='ETIMEDOUT')
})

test('continuous reasoning extends the idle deadline without publishing analysis or resending the request',async t=>{
  let calls=0
  const url=await server(t,(req,res)=>{
    calls++
    res.writeHead(200,{'content-type':'text/event-stream'})
    const interval=setInterval(()=>res.write('data: {"choices":[{"delta":{"reasoning_content":"private"}}]}\n\n'),50)
    const timer=setTimeout(()=>{
      clearInterval(interval)
      res.end('data: {"choices":[{"delta":{},"message":{"content":"完整正文"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    },750)
    res.on('close',()=>{clearInterval(interval);clearTimeout(timer)})
  })
  const adapter=new OpenAICompatibleAdapter({baseUrl:url,model:'local',apiKey:'local-only',timeout:.3,...createFetchTransports(fetch)})
  const parts=await collect(adapter.stream(new GenerationRequest({model:'local',messages:[{role:'user',content:'模拟正文'}]})))
  assert.equal(calls,1)
  assert.equal(parts.filter(c=>c.reasoningStarted).length,1)
  assert.equal(parts.map(c=>c.text).join(''),'完整正文')
  assert.doesNotMatch(JSON.stringify(parts),/private/)
})

test('cancellation aborts a stalled body immediately and early consumer return closes the request',async t=>{
  let closed;const ended=new Promise(resolve=>{closed=resolve})
  const url=await server(t,(req,res)=>{res.writeHead(200);res.write('data: a\n');res.on('close',closed)})
  const controller=new AbortController(),iterator=stream(url,{},'{}',30,{signal:controller.signal})
  await iterator.next();const next=iterator.next();controller.abort()
  await assert.rejects(next,error=>error.name==='AbortError');await ended
  const other=stream(url,{},'{}',30);await other.next();await other.return()
})

test('fetch transport rejects redirects without sending credentials to another server',async t=>{
  let leaked=0
  const target=await server(t,(req,res)=>{leaked++;res.end('should not be called')})
  const redirect=await server(t,(req,res)=>{res.writeHead(307,{location:target});res.end()})
  await assert.rejects(collect(stream(redirect,{Authorization:'Bearer fake'},'{}',1)),error=>error.code==='TRANSPORT');assert.equal(leaked,0)
})

test('gateway uses the injected host network for model catalog and model probe',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dragon-network-')),calls=[]
  const networkFetch=async(url,init)=>{calls.push({url,method:init.method,body:init.body?JSON.parse(init.body):null});return url.endsWith('/models')?new Response('{"data":[{"id":"test"}]}'):new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')}
  const service=createConnectionService({home,credentials:{},networkFetch});t.after(()=>{service.dispose();rmSync(home,{recursive:true,force:true})})
  const provider={id:'draft',name:'草稿',baseUrl:'https://unreachable.invalid/v1',apiKey:'fake'}
  assert.deepEqual((await service.models({requestId:randomUUID(),provider})).models,['test'])
  assert.equal((await service.probe({requestId:randomUUID(),provider,model:{id:'test',name:'test',model:'test',contextLimit:131072,outputReserve:8192,timeout:30,maxRetries:0}})).ok,true)
  assert.deepEqual(calls.map(call=>call.method),['GET','POST'])
  assert.equal(Object.hasOwn(calls[1].body,'repetition_penalty'),false)
})

test('stalled HTTP prose flushes its received tail and stop closes the pending read without validation', {timeout:8000},async t=>{
 let ended,received,calls=0,validations=0
 const closed=new Promise(r=>{ended=r}),checkpoint=new Promise(r=>{received=r})
 const text='守望者走向灯塔，发现门边的新线索。'
 const url=await server(t,(req,res)=>{calls++;res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: '+JSON.stringify({choices:[{delta:{content:text.slice(0,4)}}]})+'\n\n');res.write('data: '+JSON.stringify({choices:[{delta:{content:text.slice(4)}}],usage:{completion_tokens:7}})+'\n\n');res.on('close',ended)})
 const cancellation=new CancellationToken(),control={stop:false},job={id:'stalled-http',volume:'volume-01',targetLength:100,validationPolicy:{rounds:1},chapters:[{number:14,text:'',state:'pending'}]}
 const adapter=new OpenAICompatibleAdapter({baseUrl:url,model:'local-test',apiKey:'local-test-only',timeout:30,maxRetries:0,...createFetchTransports(fetch)})
 const running=runProseChapter({job,index:0,token:cancellation,control,request:{task:{}},persist(){if(job.chapters[0].generation?.raw===text)received()},generate:async function*(input){if(input.kind==='prose-validation')validations++;yield* adapter.stream(new GenerationRequest({model:'local-test',messages:[{role:'user',content:'本地测试'}]}),{cancellation})}})
 try{await checkpoint;assert.equal(job.chapters[0].generation.status,'running');assert.equal(job.chapters[0].generation.usage.completion_tokens,7)}
 finally{control.stop=true;cancellation.cancel()}
 assert.equal(await running,false);await closed;assert.equal(calls,1);assert.equal(validations,0);assert.equal(job.chapters[0].generation.status,'cancelled');assert.equal(job.chapters[0].generation.raw,text)
})
