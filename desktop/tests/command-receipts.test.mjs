import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {BLUEPRINT_V2,nonWhitespaceUnicodeLength} from '../packages/novel-domain/legacy/src/lib/blueprint-contract.js'
const reply=()=>({cards:PREPARATION_BLUEPRINTS.P0.slots.map(slot=>{const schema=BLUEPRINT_V2[slot.id];let content=schema.sections.map(section=>`## ${section}\n`+(section==='结构化登记'?Object.entries(schema.minimums).map(([field,min])=>`### ${field}\n${'具体设定'.repeat(Math.ceil(min/4))}`).join('\n'):'本作全书的明确创作意图。')).join('\n');while(nonWhitespaceUnicodeLength(content)<schema.minChars/2)content+='具体、可执行的作者设定。';return {slot:slot.id,title:slot.title,status:'candidate',authority:'ai',content}}),plots:[]})
async function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'dragon-receipts-')),events=[],options={home,onEvent:e=>events.push(e),generate:async function*(){yield {text:JSON.stringify(reply()),finish_reason:'stop'}}}
  let service=await createDesktopService(options)
  const work=await service.call('library.create',{title:'操作回执验收',chapterCount:15}),projectId=work.id,repo=createWorkflowSqliteRepository(service.rootOf(projectId))
  const started=await service.call('workflow.write',{projectId,requestId:'start',input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
  let job;for(let i=0;i<200;i++){job=repo.read().jobs.find(j=>j.id===started.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}
  assert.equal(job.state,'completed',job.reason)
  t.after(async()=>{await service.close();repo.close();rmSync(home,{recursive:true,force:true})})
  return {get service(){return service},home,projectId,repo,job,events,command:(requestId,indices)=>service.call('workflow.write',{projectId,requestId,input:{action:'adopt-cards',jobId:job.id,indices}}),async restart(){await service.close();service=await createDesktopService(options)}}
}
test('repeat selection skips unchanged adopted cards; changed formal cards are rejected before another write',async t=>{
  const f=await fixture(t)
  await f.command('first',[1]);const before=f.repo.read().jobs.find(j=>j.id===f.job.id).candidates.cards[1].adoptedId
  const result=await f.command('second',[0,1]);assert.equal(result.ok,true);assert.equal(result.alreadyCompletedCount,1)
  const after=f.repo.read().jobs.find(j=>j.id===f.job.id);assert.equal(after.candidates.cards[1].adoptedId,before)
  const card=await f.service.call('card.read',{projectId:f.projectId,cardId:before})
  await f.service.call('workflow.write',{projectId:f.projectId,requestId:'edit',input:{action:'save-card',card:{...card,content:card.content+'\n作者修改',expectedVersion:card.version}}})
  await assert.rejects(()=>f.command('stale',[1,2]))
  assert.equal(f.repo.read().jobs.find(j=>j.id===f.job.id).candidates.cards[2].adoptedId,undefined)
})
test('an interrupted command reconciles durable adopted versions instead of writing them twice',async t=>{
  const f=await fixture(t);await f.command('saved-prefix',[0])
  const id=f.repo.read().jobs.find(j=>j.id===f.job.id).candidates.cards[0].adoptedId
  const before=await f.service.call('card.read',{projectId:f.projectId,cardId:id})
  const input={action:'adopt-cards',jobId:f.job.id,indices:[0,1]},signature=createHash('sha256').update(JSON.stringify(input)).digest('hex'),db=new DatabaseSync(join(f.home,'desktop.sqlite'))
  db.prepare('INSERT INTO commands(id,signature,status,created_at) VALUES(?,?,?,?)').run(`${f.projectId}:crashed`,signature,'pending',new Date().toISOString());db.close()
  await f.restart();const resumed=await f.command('crashed',[0,1]);assert.equal(resumed.ok,true);assert.equal(resumed.alreadyCompletedCount,1)
  assert.equal((await f.service.call('card.read',{projectId:f.projectId,cardId:id})).version,before.version)
})
test('a mid-operation domain failure returns committed progress, publishes state and replays across restart',async t=>{
  const f=await fixture(t),state=f.repo.read(),job=state.jobs.find(j=>j.id===f.job.id)
  // Simulate an item-specific storage validation failure after an earlier item committed.
  job.candidates.cards[1].availableFrom={volume:'invalid-volume',number:1};state.revision++;f.repo.write(state)
  f.events.length=0
  const result=await f.command('partial',[0,1]);assert.equal(result.outcome,'partial');assert.equal(result.progress.completedCount,1);assert.equal(result.progress.failedIndex,1)
  assert.ok(f.events.some(e=>e.type==='workspace'));assert.ok(result.error.id)
  assert.deepEqual(await f.command('partial',[0,1]),result)
  await f.restart();const replay=await f.command('partial',[0,1]);assert.equal(replay.outcome,'partial');assert.deepEqual(replay.progress,result.progress);assert.equal(replay.error.id,result.error.id)
  const latest=f.repo.read();delete latest.jobs.find(j=>j.id===f.job.id).candidates.cards[1].availableFrom;latest.revision++;f.repo.write(latest)
  const resumed=await f.command('remaining',[0,1]);assert.equal(resumed.ok,true);assert.equal(resumed.alreadyCompletedCount,1)
})
