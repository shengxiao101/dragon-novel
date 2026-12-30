import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mergeUsageSnapshot as merge} from '../packages/novel-contracts/usage-snapshot.mjs'
import {normalizeUsage,aggregateUsage} from '../packages/novel-domain/legacy/src/host/unified-context-budget.js'
import {collectStream,GenerationRequest} from '../packages/novel-domain/legacy/src/runtime/model-adapter.js'
import {OpenAICompatibleAdapter} from '../packages/novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {withReconnect} from '../packages/provider-gateway/reconnect.mjs'
import {scheduledModelStream} from '../packages/novel-domain/legacy/src/host/model-stream-scheduling.js'
import {createPromptAudit} from '../packages/workflow-runtime/prompt-audit.mjs'
const good={prompt_tokens:100,completion_tokens:2,total_tokens:102,prompt_cache_hit_tokens:80,prompt_cache_miss_tokens:20,prompt_tokens_details:{cached_tokens:80,other:7},cacheReadTokens:80}
const placeholder={prompt_tokens:0,completion_tokens:5,total_tokens:5,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:0,prompt_tokens_details:{cached_tokens:0},cacheReadTokens:0}
const counts=usage=>{const u=normalizeUsage(usage);return [u.promptTokens,u.completionTokens,u.totalTokens,u.cache.hitTokens,u.cache.missTokens]}
test('inclusive input after split buckets preserves a single denominator and corrected hits',()=>{
 for(const [input,read,write] of [['input_tokens','cache_read_input_tokens','cache_creation_input_tokens'],['inputTokens','cacheReadTokens','cacheWriteTokens']]){
  const before={[input]:10,[read]:80,[write]:10,output_tokens:3}
  for(const key of ['input_tokens','inputTokens','prompt_tokens','promptTokens']){
   const corrected=merge(before,{[key]:100,input_tokens_details:{cached_tokens:60}})
   assert.deepEqual(counts(corrected),[100,3,103,60,40])
   assert.deepEqual(counts(merge(corrected,{output_tokens:4})),[100,4,104,60,40])
   assert.deepEqual(counts(merge(before,{[key]:100})),[100,3,103,80,20])
  }
 }
})
test('zero input placeholder retains the input/cache tuple and advances output without summing frames',()=>{
 const before=structuredClone(good),next=structuredClone(placeholder),value=merge(good,placeholder)
 assert.deepEqual(counts(value),[100,5,105,80,20]);assert.equal(value.prompt_tokens_details.cached_tokens,80)
 assert.deepEqual(good,before);assert.deepEqual(placeholder,next)
 assert.deepEqual(counts(merge(value,placeholder)),[100,5,105,80,20])
})
test('zero input placeholders preserve output and provider totals, even across output aliases',()=>{
 const before={...good,completion_tokens:5,total_tokens:108}
 for(const frame of [{prompt_tokens:0},{prompt_tokens:0,completion_tokens:0,total_tokens:0},{prompt_tokens:0,output_tokens:5,total_tokens:5}]){
  assert.deepEqual(counts(merge(before,frame)),[100,5,108,80,20])
 }
 const updated=merge(good,{input_tokens:0,output_tokens:7,total_tokens:7})
 assert.deepEqual(counts(updated),[100,7,107,80,20])
 assert.equal(updated.completion_tokens,updated.output_tokens)
 assert.deepEqual(counts(merge(good,{prompt_tokens:100,completion_tokens:0,total_tokens:100})),[100,0,100,80,20])
})
test('positive-input zero hits and lower corrected counters remain authoritative',()=>{
 const zero=merge(good,{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0},prompt_cache_miss_tokens:100})
 assert.deepEqual(counts(zero),[100,2,102,0,100]);assert.equal(zero.cacheReadTokens,0)
 assert.equal(normalizeUsage(merge(good,{prompt_tokens:100,prompt_cache_hit_tokens:32})).cache.hitTokens,32)
})
test('partial updates discard stale totals and contradictory cache counters',()=>{
 const next=merge(good,{completion_tokens:9,prompt_cache_hit_tokens:0})
 assert.deepEqual(counts(next),[100,9,109,0,100])
 assert.deepEqual(counts(merge(good,{prompt_cache_miss_tokens:90})),[100,2,102,null,90])
 assert.deepEqual(counts(merge(good,{prompt_tokens:150})),[150,2,152,null,null])
 const split=merge({prompt_cache_hit_tokens:80},{prompt_cache_miss_tokens:20})
 assert.deepEqual(counts(merge(split,{prompt_tokens:100})),[100,null,null,80,20])
 assert.deepEqual(counts(merge({input_tokens:20,cache_read_input_tokens:80},{prompt_cache_miss_tokens:10})),[100,null,null,80,10])
 assert.deepEqual(counts(good),[100,2,102,80,20])
})
test('Gemini metadata is recognized on final SSE frames and nonstream responses; standard counters take precedence',async()=>{
 const request=new GenerationRequest({model:'offline',messages:[{role:'user',content:'local'}]})
 const metadata={promptTokenCount:100,cachedContentTokenCount:80,candidatesTokenCount:5,totalTokenCount:108,thoughtsTokenCount:3,secret:99}
 const adapter=new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',apiKey:'unused',model:'offline',streamTransport:async function*(){
  yield 'data: '+JSON.stringify({choices:[{delta:{content:'local'},finish_reason:'stop'}]})+'\n\n'
  yield 'data: '+JSON.stringify({usageMetadata:metadata})+'\n\n'
  yield 'data: [DONE]\n\n'
 }})
 const result=await collectStream(adapter.stream(request),{model:'offline'})
 assert.deepEqual(counts(result.usage),[100,5,108,80,20])
 assert.equal(result.text,'local')
 for(const [fields,expected] of [
  [{usageMetadata:metadata},[100,5,108,80,20]],
  [{usage_metadata:{prompt_token_count:100,cached_content_token_count:0,candidates_token_count:5}},[100,5,105,0,100]],
  [{usage:{...metadata,completion_tokens:8,prompt_tokens_details:{cached_tokens:0}}},[100,8,108,0,100]],
  [{usage:{prompt_tokens:100,completion_tokens:8},usageMetadata:{cachedContentTokenCount:50}},[100,8,108,50,50]],
  [{usage:{input_tokens:20,cache_read_input_tokens:80,output_tokens:8},usageMetadata:metadata},[100,8,108,80,20]],
  [{usage:{prompt_tokens:100,completion_tokens:8},usageMetadata:{cachedContentTokenCount:-1}},[100,8,108,null,null]],
 ]){
  const transport=async()=>[200,{},Buffer.from(JSON.stringify({choices:[{message:{content:'local'},finish_reason:'stop'}],...fields}))]
  const response=await new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',apiKey:'unused',model:'offline',transport}).generate(request)
  assert.deepEqual(counts(response.usage),expected)
  assert.doesNotMatch(JSON.stringify(response.usage),/secret/)
 }
})
test('missing input, partial nested details and a changed input do not invent or inherit cache hits',()=>{
 assert.equal(normalizeUsage(merge(undefined,{completion_tokens:5})).promptTokens,null)
 const partial=merge(good,{completion_tokens:5,prompt_tokens_details:{reasoning:9}})
 assert.equal(partial.prompt_tokens_details.cached_tokens,80);assert.equal(partial.prompt_tokens_details.reasoning,9)
 const changed=merge(good,{prompt_tokens:200,completion_tokens:3,total_tokens:203})
 assert.equal(normalizeUsage(changed).cache.hitTokens,null)
})
test('zero uncached input with a positive cache read is legitimate; aliases stay synchronized',()=>{
 const anthropic=merge({input_tokens:10,cache_read_input_tokens:80},{input_tokens:0,cache_read_input_tokens:100,output_tokens:5})
 assert.equal(anthropic.input_tokens,0);assert.equal(normalizeUsage(anthropic).promptTokens,100)
 const mixed=merge({promptTokens:100,prompt_tokens:100,cache:{hitTokens:80,missTokens:20}},{input_tokens:100,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:100})
 assert.equal(mixed.promptTokens,100);assert.equal(normalizeUsage(mixed).cache.hitTokens,0)
})
test('retry aggregate snapshots preserve unknown values rather than inheriting earlier attempt data',()=>{
 const aggregate=aggregateUsage([good,null])
 assert.deepEqual(merge(good,aggregate),aggregate);assert.equal(normalizeUsage(merge(good,aggregate)).promptTokens,null)
})
test('placeholder totals include disjoint cached input buckets without changing their uncached count',()=>{
 for(const [before,next] of [
  [{input_tokens:0,cache_read_input_tokens:80,cache_creation_input_tokens:20,output_tokens:2,total_tokens:102},{input_tokens:0,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:5,total_tokens:5}],
  [{inputTokens:0,cacheReadTokens:80,cacheWriteTokens:20,outputTokens:2,totalTokens:102},{inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:5,totalTokens:5}]
 ])assert.deepEqual(counts(merge(before,next)),[100,5,105,80,20])
})
test('real adapter, gateway and collector retain valid counters when the terminal frame reports zeros',async()=>{
 const frame=value=>Buffer.from('data: '+JSON.stringify(value)+'\n\n')
 const adapter=withReconnect(new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',apiKey:'unused',model:'offline',streamTransport:async function*(){
  yield frame({choices:[{delta:{content:'local'},finish_reason:null}],usage:good})
  yield frame({choices:[],usage:placeholder})
  yield frame({choices:[{delta:{},finish_reason:'stop'}]})
  yield Buffer.from('data: [DONE]\n\n')
 }}))
 const result=await collectStream(adapter.stream(new GenerationRequest({model:'offline',messages:[{role:'user',content:'local'}]})),{model:'offline'})
 assert.deepEqual(counts(result.usage),[100,5,105,80,20]);assert.equal(result.text,'local')
})
test('compatible usage frames retain independent cache buckets and sanitized details',async()=>{
 const frame=value=>`data: ${JSON.stringify(value)}\n\n`
 const adapter=new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',apiKey:'unused',model:'offline',streamTransport:async function*(){
  yield frame({choices:[{delta:{content:'local'},finish_reason:'stop'}],usage:{input_tokens:10,cache_read_input_tokens:80,cache_creation_input_tokens:10}})
  yield frame({usage:{output_tokens:5,input_tokens_details:{cached_tokens:80,foreign:'removed'},prompt_tokens:false,total_tokens:-2,secret:'removed'}})
  yield 'data: [DONE]\n\n'
 }})
 const request=new GenerationRequest({model:'offline',messages:[{role:'user',content:'local'}]})
 const response=await collectStream(adapter.stream(request),{model:'offline'})
 assert.deepEqual(counts(response.usage),[100,5,105,80,20])
 assert.deepEqual(response.usage.input_tokens_details,{cached_tokens:80})
 assert.doesNotMatch(JSON.stringify(response.usage),/removed|prompt_tokens|total_tokens/)
})

test('unknown provider counts are visible in audit without inventing cache hits',async()=>{
 const frame=value=>`data: ${JSON.stringify(value)}\n\n`
 const adapter=new OpenAICompatibleAdapter({baseUrl:'https://offline.invalid',apiKey:'unused',model:'offline',streamTransport:async function*(){
  yield frame({choices:[],usage:{}})
  yield frame({usage:{relayCachedTokens:123,nested:{customCache:0,session_token:7},apiKey:'secret',password:123,'arbitrary-text':'unexpected'}})
  yield frame({choices:[{delta:{content:'local'},finish_reason:'stop'}],usage:{nested:{more:10},badCount:-1}})
 }})
 const db=new DatabaseSync(':memory:'),audit=createPromptAudit({journal:db,rootOf:()=>'/unused'})
 try{
  const record=audit.begin('project',{kind:'prose'})
  record.chunk({requestDispatched:true})
  const request=new GenerationRequest({model:'offline',messages:[{role:'user',content:'local'}]})
  for await(const chunk of adapter.stream(request)){assert.equal(chunk.usage,undefined);record.chunk(chunk)}
  record.end()
  const row=JSON.parse(db.prepare('select payload from prompt_audit').get().payload)
  assert.deepEqual(row.providerUsage,{relayCachedTokens:123,nested:{customCache:0,more:10}})
  assert.equal(row.usageNormalized,undefined)
 }finally{db.close()}
})
test('stream usage option is explicit, sanitized and limited to streaming chat',()=>{
 const messages=[{role:'user',content:'local'}],model='offline'
 const requested=new GenerationRequest({model,messages,stream_options:{include_usage:true,other:'ignored'}})
 assert.deepEqual(requested.toPayload({stream:true}).stream_options,{include_usage:true})
 assert.equal(requested.toPayload().stream_options,undefined)
 assert.equal(new GenerationRequest({model,messages}).toPayload({stream:true}).stream_options,undefined)
 assert.equal(new GenerationRequest({model,prompt:'local',stream_options:{include_usage:true}}).toPayload({stream:true}).stream_options,undefined)
})
test('reconnect accounting isolates attempts and adds each completed attempt only once',async()=>{
 let calls=0
 const adapter=withReconnect({model:'mock',async *stream(){calls++;if(calls===1){yield {usage:good};throw Object.assign(Error('local'),{code:'TRANSPORT'})}
  yield {usage:{prompt_tokens:200,completion_tokens:3,total_tokens:203,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:200}}
  yield {usage:{...placeholder,completion_tokens:3,total_tokens:3},finish_reason:'stop'}
 }},{wait:async()=>true})
 let latest;for await(const chunk of adapter.stream({})){if(chunk.usage)latest=chunk.usage}
 assert.equal(calls,2);assert.deepEqual(counts(latest),[300,5,305,80,220]);assert.equal(latest.requestCount,2)
})
test('audit keeps each reconnect attempt separate and records the final aggregate',async()=>{
 const db=new DatabaseSync(':memory:'),audit=createPromptAudit({journal:db,rootOf:()=>'/unused'})
 let calls=0
 const adapter=withReconnect({model:'mock',async *stream(){
  const attempt=++calls
  yield {providerUsage:{attempt},usage:{prompt_tokens:attempt*10,prompt_cache_hit_tokens:0}}
  if(attempt<3)throw Object.assign(Error('local'),{code:'TRANSPORT'})
  yield {finish_reason:'stop'}
 }},{wait:async()=>true})
 try{
  const tracker=audit.begin('project',{kind:'prose'})
  tracker.chunk({requestDispatched:true})
  for await(const chunk of adapter.stream({}))tracker.chunk(chunk)
  tracker.end()
  const row=JSON.parse(db.prepare('select payload from prompt_audit').get().payload)
  assert.deepEqual(row.attemptUsages.map(attempt=>attempt.usage.promptTokens),[10,20])
  assert.deepEqual(row.attemptUsages.map(attempt=>attempt.providerUsage.attempt),[1,2])
  assert.equal(row.usageNormalized.promptTokens,60)
  assert.equal(row.usageNormalized.cache.hitTokens,0)
  assert.equal(row.providerUsage.attempt,3)
 }finally{db.close()}
})
test('scheduler coalescing and persisted audit agree on terminal usage',async()=>{
 const db=new DatabaseSync(':memory:'),audit=createPromptAudit({journal:db,rootOf:()=>'/unused'})
 try{
  const tracker=audit.begin('project',{kind:'prose',auditJobId:'job',number:1})
  const stream=(async function*(){yield {usage:good};yield {usage:good};yield {usage:placeholder};yield {usage:placeholder};yield {finish_reason:'stop'}})()
  let usage;for await(const chunk of scheduledModelStream(stream)){tracker.chunk(chunk);if(chunk.usage)usage=merge(usage,chunk.usage)}tracker.end()
  const record=JSON.parse(db.prepare('select payload from prompt_audit').get().payload)
  assert.deepEqual(counts(usage),[100,5,105,80,20]);assert.deepEqual(counts(record.rawUsage),counts(usage));assert.equal(record.usageNormalized.cache.hitTokens,80)
 }finally{db.close()}
})
