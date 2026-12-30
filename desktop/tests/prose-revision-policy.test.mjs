import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository,chapterIdentity} from '../packages/project-store/index.mjs'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'
import {seedTwenty} from './helpers/seed-prose.mjs'

async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-revision-policy-'))
 const service=await createDesktopService({home,generate:async function*(){yield {text:'{"content":"最新正式正文的记忆。"}',finish_reason:'stop'}}})
 const work=await service.call('library.create',{title:'无需逐卷复核',volumeCount:2,chapterCount:30}),root=service.rootOf(work.id)
 const {store}=seedTwenty({root},{through:30}),repository=createWorkflowSqliteRepository(root)
 const state=repository.read(),source=state.prose.find(p=>p.number===11)
 const later={id:chapterIdentity('volume-02',1),volume:'volume-02',number:1,text:'第二卷仍由作者认可的正文。',adopted:true,sourcePath:'main/later-volume.md',dependencies:{[source.id]:source.version}}
 const raw='---\nstatus: committed\n---\n'+later.text
 later.version=sha256Text(later.text);later.fileHash=sha256Text(raw)
 mkdirSync(dirname(store.path(later.sourcePath,'write')),{recursive:true});writeFileSync(store.path(later.sourcePath),raw)
 state.prose.push(later);state.facts.push({chapterId:later.id,volume:later.volume,number:later.number,sourceHash:later.version,text:later.text,summary:later.text,fields:[]})
 state.jobs.push({id:'later-task',kind:'prose',volume:later.volume,state:'completed',validationPolicy:{rounds:0},chapters:[{...later,state:'completed'}]})
 state.revision++;repository.write(state)
 let serial=0
 const command=input=>service.call('workflow.write',{projectId:work.id,requestId:`policy-${++serial}`,input})
 async function settle(){for(let i=0;i<300;i++){if(service.activeCount()===0)return;await new Promise(r=>setTimeout(r,10))}assert.fail('记忆更新未结束')}
 t.after(async()=>{await service.close();repository.close();rmSync(home,{recursive:true,force:true})})
 return {service,work,store,repository,source,later,command,settle}
}

test('adopting a rewrite leaves later prose and tasks usable across volumes without a preparation review gate',async t=>{
 const f=await fixture(t),before=f.repository.read(),laterBefore=before.prose.find(p=>p.id===f.later.id),unaffectedMemory=f.store.getCard('memory-2')
 await f.command({action:'save-prose',volume:'volume-01',number:11,text:'第十一章局部调整后的正式正文。',expectedVersion:f.source.version,adopt:true})
 await f.settle()
 const state=f.repository.read()
 assert.ok(state.prose.filter(p=>p.number>11||p.volume==='volume-02').every(p=>!p.needsReview),'重写仍传播到后文')
 assert.deepEqual(state.prose.find(p=>p.id===f.later.id),laterBefore,'后卷正文被改动')
 const laterTask=state.jobs.find(j=>j.id==='later-task').chapters[0]
 assert.equal(laterTask.sourceStatus,undefined);assert.notEqual(laterTask.needsReview,true)
 assert.deepEqual(state.preparationImpacts??{},{},'仍要求逐阶段复核后卷')
 assert.equal(state.facts.find(p=>p.chapterId===f.later.id).sourceHash,f.later.version)
 assert.notEqual(f.store.getCard('memory-1').sourceVersions[f.source.id],f.source.version,'本单元记忆没有更新')
 assert.deepEqual(f.store.getCard('memory-2'),unaffectedMemory,'没有改动的后续单元记忆不应被重建')
})

test('retired automatic preparation impacts are archived once without clearing unrelated review flags',async t=>{
 const f=await fixture(t),state=f.repository.read()
 const impact={chapterId:f.source.id,version:'old-impact',sources:{[f.source.id]:{version:f.source.version,volume:f.source.volume,number:11}},targets:{},reviews:{}}
 state.preparationImpacts={'volume-02':impact};state.prose.find(p=>p.id===f.later.id).needsReview=true
 state.revision++;f.repository.write(state)
 for(let i=0;i<2;i++)await f.service.call('workspace.read',{projectId:f.work.id,query:{volume:'volume-02',skipPointContext:true}})
 const next=f.repository.read()
 assert.deepEqual(next.preparationImpacts??{},{})
 assert.equal(next.preparationImpactHistory.length,1)
 assert.equal(next.preparationImpactHistory[0].version,'old-impact')
 assert.equal(next.preparationImpactHistory[0].resolution,'automatic-prose-review-retired')
 assert.equal(next.prose.find(p=>p.id===f.later.id).needsReview,true,'未知来源的待复核标记被误删')
})

test('relaxed propagation still rejects an outdated editor version',async t=>{
 const f=await fixture(t)
 await f.command({action:'save-prose',volume:'volume-01',number:11,text:'作者最新正式正文。',expectedVersion:f.source.version,adopt:true});await f.settle()
 await assert.rejects(()=>f.command({action:'save-prose',volume:'volume-01',number:11,text:'迟到的旧版本覆盖。',expectedVersion:f.source.version,adopt:true}),/版本|变化/)
 assert.equal((await f.service.call('chapter.read',{projectId:f.work.id,volume:'volume-01',number:11})).text,'作者最新正式正文。')
})

test('editing a candidate leaves formal history and later tasks unchanged until adoption',async t=>{
 const f=await fixture(t),before=f.repository.read(),memory=f.store.getCard('memory-1')
 await f.command({action:'edit-draft',jobId:'old-batch',number:11,text:'尚未采纳的第十一章修改。',expectedVersion:f.source.version,complete:true})
 const next=f.repository.read()
 assert.deepEqual(next.prose,before.prose)
 assert.deepEqual(next.jobs.find(j=>j.id==='later-task'),before.jobs.find(j=>j.id==='later-task'))
 assert.deepEqual(f.store.getCard('memory-1'),memory)
 assert.deepEqual(next.preparationImpacts??{},{})
})
