import test from 'node:test'
import assert from 'node:assert/strict'
import {normalizeError,isNormalOutcome,errorFromRecord} from '../packages/app-errors/index.mjs'
import {resultError} from '../packages/error-core/index.mjs'
import {commandOutcome} from '../packages/workflow-runtime/command-outcome.mjs'
import {inspectPureCode} from '../tools/boundary-rules.mjs'
import {compilePromptRequest,createPromptSnapshot,compilePrompt,buildMacroEnvironment} from '../packages/prompt-compiler/index.mjs'
import {readFileSync} from 'node:fs'
import {assertData} from '../packages/prompt-compiler/contract.mjs'
import {canRecompileFrozenRecord} from '../packages/novel-domain/legacy/src/host/compiler-compatibility.js'
import {canonicalJson} from '../packages/novel-domain/legacy/src/lib/json.js'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'

test('cancellation survives repeated IPC normalization; timeouts remain failures',()=>{
  for(const value of [Object.assign(Error('cancel'),{name:'AbortError',code:'ABORT_ERR'}),new DOMException('cancel','AbortError'),Object.assign(Error('cancel'),{name:'AbortError'})]){
    let record=normalizeError(value);const id=record.id,at=record.createdAt
    for(let i=0;i<4;i++){record=normalizeError(errorFromRecord(structuredClone(record)));assert.equal(record.code,'CANCELLED');assert.equal(record.id,id);assert.equal(record.createdAt,at);assert.equal(isNormalOutcome(record),true)}
  }
  assert.equal(isNormalOutcome({name:'AbortError',code:'TIMEOUT'}),false)
  assert.equal(isNormalOutcome({name:'TimeoutError',code:'ABORT_ERR'}),false)
  assert.equal(isNormalOutcome({name:'AbortError',code:'AUTH'}),false)
})
test('safe diagnostics preserve associations and progress without full bodies or credentials',()=>{
  const record=normalizeError({message:'失败',code:'TRANSPORT',createdAt:1,jobId:'job',compilationId:'compile',retryTerminal:true,streamDiagnostics:{receivedBytes:123,finishReason:'error',apiKey:'not-for-wire',raw:'PRIVATE BODY'},progress:{completedCount:1,savedIds:['card'],cards:[{content:'PRIVATE BODY'}]} })
  assert.equal(record.jobId,'job');assert.equal(record.compilationId,'compile');assert.equal(record.streamDiagnostics.receivedBytes,123);assert.equal(record.progress.completedCount,1)
  assert.doesNotMatch(JSON.stringify(record),/PRIVATE BODY|not-for-wire/)
  assert.equal(resultError({reason:'not configured',code:'MODEL_NOT_CONFIGURED'}).code,'MODEL_NOT_CONFIGURED')
})
test('partial command results retain safe committed progress and do not masquerade as failures or cancellations',()=>{
  const result=commandOutcome({ok:false,code:'WRITE_FAILED',reason:'已保存一张',cards:[{id:'card',content:'large text'}],failedIndex:1,newCount:1},{requestId:'request'})
  assert.equal(result.ok,true);assert.equal(result.outcome,'partial');assert.equal(result.error.code,'WRITE_FAILED');assert.deepEqual(result.progress.savedIds,['card']);assert.doesNotMatch(JSON.stringify(result),/large text/)
  assert.equal(commandOutcome({code:'ABORT_ERR'}).outcome,'cancelled')
  assert.throws(()=>commandOutcome({ok:false,code:'STALE_SOURCE',reason:'资料变化'}),{code:'STALE_SOURCE'})
})
test('strict facade forwards all registered layout and result options and rejects typos',()=>{
  const baseline=JSON.parse(readFileSync(new URL('./golden/compiler-baseline.json',import.meta.url),'utf8'))[0]
  const input={contractVersion:'prompt-compile-v1',task:baseline.input,sources:baseline.sources,preset:baseline.options.revision,profile:baseline.options.profile,environment:{time:'2026-10-23T00:00:00.000Z',randomSeed:42},outputLimit:8192,canonicalExclusions:[{bookId:'sample',uid:1}],previousBlockHashes:{},fixedBookIds:['sample']}
  const result=compilePromptRequest(input)
  assert.deepEqual(result.unified.worldbookTrace.canonicalExclusions,input.canonicalExclusions);assert.ok(result.contextAudit.promptAudit.firstChangedBlock)
  assert.throws(()=>compilePromptRequest({...input,previousBlockHash:{}}),/不属于/)
  assert.throws(()=>buildMacroEnvironment({randomSeed:42}),{code:'PROMPT_ENVIRONMENT_REQUIRED'})
  const snapshot=createPromptSnapshot(baseline.input,{sources:baseline.sources})
  assert.throws(()=>compilePrompt(snapshot,{...baseline.options,environment:{randomSeed:0}}),{code:'PROMPT_ENVIRONMENT_REQUIRED'})
  assert.throws(()=>compilePrompt(snapshot,{...baseline.options,unexpected:true}),/不属于/)
})
test('AST checker sees side effects, dynamic imports and implicit environment while ignoring comments',()=>{
  for(const text of ["fetch('https://a')",'Date.now()','Math.random()','new Date()','process.env.KEY','globalThis["fetch"]()',"require('fs')",'import(userInput)'])assert.ok(inspectPureCode(text).failures.length,text)
  assert.equal(inspectPureCode('// fetch() Date.now()\nconst x="Math.random()"').failures.length,0)
  assert.deepEqual(inspectPureCode("export {x} from './pure.mjs'").imports,['./pure.mjs'])
})
test('known baseline compiler records recompile only when every frozen input still matches',()=>{
  const input={compilerRevision:'new',context:'snapshot',configHash:'frozen-model-preset',generationSeed:42,generationTime:'2026-10-23T00:00:00.000Z',worldbookState:{position:11},validationPolicy:{rounds:2}}
  const old={...input,compilerRevision:'dragon-compat-v1:5a2755644a7136284c5ba22cc9fd3a36c08a07bfd9c2b9fbfcea384f6d87e99d'},record={fingerprint:sha256Text(canonicalJson(old))}
  assert.equal(canRecompileFrozenRecord(record,input),true)
  const v4={...input,compilerRevision:'dragon-compat-v2:dc9541b52f87988d16f8b6e6154bf33990ba4ca9491e39453f71b6c29cc1de5f'}
  const reviewed={fingerprint:sha256Text(canonicalJson({...input,compilerRevision:'dragon-compat-v2:914c55c6baf156e60057fb49860fca72f30c19050d11bc51b2326072c63d5198'}))}
  assert.equal(canRecompileFrozenRecord(reviewed,input),true)
  assert.equal(canRecompileFrozenRecord(reviewed,{...input,configHash:'changed'}),false)
  const lastRelease={...input,compilerRevision:'dragon-compat-v2:0e309736a768564084f8e1ff5be8126c397cf241b9c75cb2d8480d6874d32571'}
  const released={fingerprint:sha256Text(canonicalJson(lastRelease))}
  assert.equal(canRecompileFrozenRecord(released,input),true)
  assert.equal(canRecompileFrozenRecord(released,{...input,context:'changed'}),false)
  const previous={fingerprint:sha256Text(canonicalJson(v4))}
  assert.equal(canRecompileFrozenRecord(previous,input),true)
  assert.equal(canRecompileFrozenRecord(previous,{...input,generationSeed:99}),false)
  for(const changed of [{context:'changed'},{configHash:'changed'},{generationSeed:43},{generationTime:'2026-10-24T00:00:00.000Z'},{worldbookState:{position:12}}])assert.equal(canRecompileFrozenRecord(record,{...input,...changed}),false)
  assert.equal(canRecompileFrozenRecord({fingerprint:'unknown'},input),false)
})
test('host-field restrictions do not reject authored custom fields; large snapshots are bounded',()=>{
  const baseline=JSON.parse(readFileSync(new URL('./golden/compiler-baseline.json',import.meta.url),'utf8'))[0]
  const sources=structuredClone(baseline.sources);sources.global=[{id:'large',title:'资料',content:'故事。'.repeat(100000),version:'v1'}]
  const before=performance.now(),snapshot=createPromptSnapshot(baseline.input,{sources})
  assert.ok(snapshot.blocks.some(block=>block.content.includes('故事。')))
  sources.global[0].content='修改';assert.ok(snapshot.blocks.some(block=>block.content.includes('故事。')))
  console.log(`约0.9MB资料快照的校验、克隆与组装：${Math.round(performance.now()-before)}ms`)
  assertData({input:{dynamicPayload:{stateInput:{customFields:{root:'树根设定',apiKey:'作者字段名'}}}}})
  assert.throws(()=>assertData('x'.repeat(33*1024*1024)),/32 MiB/)
})
