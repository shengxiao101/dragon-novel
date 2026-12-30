import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {createUnitMemoryService} from '../packages/novel-domain/legacy/src/host/unit-memory-service.js'
import {validateUnitMemory} from '../packages/novel-domain/legacy/src/host/volume-workflow-state.js'
import {scheduledModelStream} from '../packages/novel-domain/legacy/src/host/model-stream-scheduling.js'

function fixture(t,generate){
 const root=mkdtempSync(join(tmpdir(),'dragon-memory-queue-')),active=new Map(),cards=[],saved=[]
 let auxiliary={jobs:[]},serial=0,service
 const runtime={prose:Array.from({length:15},(_,i)=>({id:`chapter-${i+1}`,volume:'volume-01',number:i+1,text:`原第${i+1}章`,version:`old-${i+1}`,sourcePath:`main/${i+1}.md`,adopted:true})),transactions:[]}
 for(const p of runtime.prose){const path=join(root,p.sourcePath);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,p.text)}
 const store={path:path=>join(root,path),read:()=>({volumes:[{id:'volume-01',chapterCount:30}],cards}),cards:({type,volume}={})=>cards.filter(c=>(!type||c.type===type)&&(!volume||c.volume===volume)),saveCard:input=>{const card={...input,version:`memory-${++serial}`};cards.splice(0,cards.length,card);saved.push(structuredClone(card));return card}}
 const options={generate,getStore:()=>store,getRuntime:()=>runtime,active,acquireActivity:()=>()=>{},getRuntimeStorage:()=>({readAux:()=>structuredClone(auxiliary),writeAux:(_name,state)=>{auxiliary=structuredClone(state)}})}
 service=createUnitMemoryService(options)
 t.after(()=>{service.dispose();rmSync(root,{recursive:true,force:true})})
 return {root,active,cards,saved,runtime,get service(){return service},get jobs(){return auxiliary.jobs},change(number){const p=runtime.prose[number-1];p.text=`新第${number}章`;p.version=`new-${number}`;writeFileSync(join(root,p.sourcePath),p.text)},restart(){service.dispose();service=createUnitMemoryService(options);return service},setJobs(jobs){auxiliary={jobs}}}
}

test('the first scheduled memory text is durable before a stalled provider sends its finish',async t=>{
 let enter,release;const entered=new Promise(r=>{enter=r}),gate=new Promise(r=>{release=r}),raw=JSON.stringify({content:'已经收到的单元记忆。'})
 async function* source(){yield {diagnostics:{compilationId:'memory-first-progress'}};yield {text:raw};enter();await gate;yield {finish_reason:'stop'}}
 const f=fixture(t,(_input,token)=>scheduledModelStream(source(),{token}))
 f.service.enqueue(f.root,{volume:'volume-01',number:1})
 try{await entered;assert.equal(f.jobs[0].text,raw);assert.equal(f.jobs[0].state,'running');assert.equal(f.saved.length,0)}
 finally{release();await f.service.drain(f.root)}
 assert.equal(f.saved[0].content,'已经收到的单元记忆。')
})

test('unsent unit intents coalesce the latest versions and survive restart',async t=>{
 const calls=[]
 const f=fixture(t,async function*(input){calls.push(input.memorySource.map(p=>p.version));yield {text:JSON.stringify({content:'最新十五章的正式记忆。'}),finish_reason:'stop'}})
 f.active.set(`${f.root}:batch`,{})
 f.change(11);f.service.enqueue(f.root,{volume:'volume-01',number:1})
 f.change(12);f.service.enqueue(f.root,{volume:'volume-01',number:1})
 assert.equal(calls.length,0);assert.equal(f.jobs.length,1);assert.equal(f.jobs[0].sourceVersions['chapter-12'],'new-12')
 f.active.clear();f.restart().read(f.root);await f.service.drain(f.root)
 assert.equal(calls.length,1);assert.equal(f.saved.length,1)
 assert.equal(validateUnitMemory(f.cards[0],f.runtime.prose),true)
})

test('a result based on old chapter versions cannot replace the latest memory',async t=>{
 let enter,release,calls=0
 const started=new Promise(r=>{enter=r}),gate=new Promise(r=>{release=r})
 const f=fixture(t,async function*(input){const call=++calls;if(call===1){enter();await gate}yield {text:JSON.stringify({content:call===1?'过期记忆。':'新版本记忆。'}),finish_reason:'stop'}})
 f.service.enqueue(f.root,{volume:'volume-01',number:1});await started
 f.change(11);f.service.enqueue(f.root,{volume:'volume-01',number:1});release();await f.service.drain(f.root)
 assert.equal(calls,2);assert.equal(f.saved.length,1);assert.equal(f.cards[0].content,'新版本记忆。')
 assert.equal(f.cards[0].sourceVersions['chapter-11'],'new-11')
 assert.deepEqual(f.jobs.map(j=>j.state),['superseded','completed'])
})

test('a memory interrupted by process exit is requeued once when the work is opened',async t=>{
 let calls=0
 const f=fixture(t,async function*(){calls++;yield {text:JSON.stringify({content:'恢复后的正式记忆。'}),finish_reason:'stop'}})
 f.setJobs([{id:'crashed-memory',volume:'volume-01',number:1,state:'running',sourceVersions:Object.fromEntries(f.runtime.prose.map(p=>[p.id,p.version])),sourceChapterIds:f.runtime.prose.map(p=>p.id)}])
 f.restart().read(f.root);await f.service.drain(f.root);f.service.read(f.root);await f.service.drain(f.root)
 assert.equal(calls,1);assert.equal(validateUnitMemory(f.cards[0],f.runtime.prose),true)
 assert.deepEqual(f.jobs.map(j=>j.state),['interrupted','completed'])
})

test('failed memory generation does not retry on every page read and preserves invalidity',async t=>{
 let calls=0
 const f=fixture(t,async function*(){calls++;throw Error('模拟不可用')})
 f.service.enqueue(f.root,{volume:'volume-01',number:1});await f.service.drain(f.root)
 for(let n=0;n<3;n++){f.service.read(f.root);await f.service.drain(f.root)}
 assert.equal(calls,1);assert.equal(f.cards.length,0);assert.equal(f.jobs.at(-1).state,'failed')
})

test('application shutdown leaves unsent memory durable without dispatching it',async t=>{
 let calls=0
 const f=fixture(t,async function*(){calls++;yield {text:'{"content":"关闭期间不应发送"}',finish_reason:'stop'}})
 f.active.set(`${f.root}:batch`,{})
 f.service.enqueue(f.root,{volume:'volume-01',number:1})
 f.service.beginClose();f.active.clear()
 f.service.read(f.root);await f.service.drain(f.root)
 assert.equal(calls,0);assert.equal(f.jobs.at(-1).state,'pending')
 f.restart().read(f.root);await f.service.drain(f.root)
 assert.equal(calls,1);assert.equal(f.jobs.at(-1).state,'completed')
})

test('manually deleted memory stays absent across reads and restart; explicit retry or changed sources can rebuild it',async t=>{
 let calls=0
 const f=fixture(t,async function*(){calls++;yield {text:'{"content":"单元记忆。"}',finish_reason:'stop'}})
 f.service.enqueue(f.root,{volume:'volume-01',number:1});await f.service.drain(f.root)
 const removed=f.cards.pop();f.service.forget(f.root,removed)
 for(let i=0;i<3;i++){f.service.read(f.root);await f.service.drain(f.root)}
 f.restart().read(f.root);await f.service.drain(f.root);assert.equal(calls,1);assert.equal(f.cards.length,0)
 f.service.enqueue(f.root,{volume:'volume-01',number:1,retry:true});await f.service.drain(f.root);assert.equal(calls,2)
 f.service.forget(f.root,f.cards.pop());f.change(11);f.service.read(f.root);await f.service.drain(f.root);assert.equal(calls,3)
})
