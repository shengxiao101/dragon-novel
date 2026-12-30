import test from 'node:test'
import assert from 'node:assert/strict'
import {engineDeadline,createShutdownController} from '../apps/desktop/shutdown.mjs'
const never=()=>new Promise(()=>{})
function setup(options={}){
 const calls=[],controller=createShutdownController({activity:async()=>{calls.push('activity');return 0},close:async()=>calls.push('close'),choose:async options=>{calls.push(options.title);return {response:0}},hide:()=>calls.push('hide'),exit:force=>calls.push(force?'forced':'exited'),activityTimeout:10,closeTimeout:10,...options})
 return {calls,controller}
}
test('idle close drains the engine before exiting',async()=>{
 const {calls,controller}=setup();await controller.requestClose();assert.deepEqual(calls,['activity','close','exited'])
})
test('active tasks can stay in the background or return without shutdown',async()=>{
 for(const answer of [0,2]){const {calls,controller}=setup({activity:async()=>1,choose:async()=>({response:answer})});await controller.requestClose();assert.deepEqual(calls,answer===0?['hide']:[])}
})
test('an unresponsive activity query offers a native exit decision within a deadline',async()=>{
 let prompt;const {calls,controller}=setup({activity:never,choose:async options=>{prompt=options;return {response:1}}});await controller.requestClose()
 assert.equal(prompt.title,'创作引擎暂未响应');assert.equal(prompt.defaultId,0);assert.deepEqual(calls,['forced'])
})
test('declining force exit leaves the engine untouched and allows another close attempt',async()=>{
 let attempts=0;const {calls,controller}=setup({activity:()=>++attempts===1?never():0});await controller.requestClose();assert.deepEqual(calls,['创作引擎暂未响应']);await controller.requestClose();assert.deepEqual(calls,['创作引擎暂未响应','close','exited'])
})
test('multiple close events share a single prompt and do not terminate automatically',async()=>{
 let release;const {calls,controller}=setup({activity:never,choose:()=>new Promise(r=>{release=r})});const first=controller.requestClose(),second=controller.requestClose();assert.equal(first,second)
 await new Promise(r=>setTimeout(r,20));assert.deepEqual(calls,[]);release({response:1});await first;assert.deepEqual(calls,['forced'])
})
test('slow graceful shutdown can finish after choosing to keep waiting without a duplicate close',async()=>{
 let finish,closes=0,prompts=0;const gate=new Promise(r=>{finish=r}),{calls,controller}=setup({close:()=>{closes++;return gate},choose:async()=>{prompts++;finish();return {response:0}}});await controller.requestClose();assert.equal(closes,1);assert.equal(prompts,1);assert.deepEqual(calls,['activity','exited'])
})
test('a hung or failed engine shutdown requires explicit force-exit consent',async()=>{
 for(const close of [never,async()=>{throw Error('engine exited')}]){const {calls,controller}=setup({close,choose:async options=>{assert.equal(options.title,'正在等待创作引擎退出');return {response:1}}});await controller.requestClose();assert.deepEqual(calls,['activity','forced'])}
})
test('renderer unresponsiveness reaches the main-process exit flow without renderer IPC',async()=>{
 const {calls,controller}=setup({choose:async options=>{assert.equal(options.title,'龙娘代写暂未响应');return {response:1}}});await controller.rendererUnresponsive();assert.deepEqual(calls,['activity','close','exited'])
})
test('waiting for a renderer to recover does not cancel active work',async()=>{
 const {calls,controller}=setup();await controller.rendererUnresponsive();assert.deepEqual(calls,['龙娘代写暂未响应'])
})
test('engine deadlines preserve returned values and errors and reject hung calls',async()=>{
 assert.equal(await engineDeadline(Promise.resolve(7),20),7);const failure=Error('disconnected');await assert.rejects(engineDeadline(Promise.reject(failure),20),error=>error===failure);await assert.rejects(engineDeadline(never(),5),error=>error.code==='ENGINE_UNRESPONSIVE')
})
