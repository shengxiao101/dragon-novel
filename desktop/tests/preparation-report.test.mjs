import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {inspectBlueprintBody,validateBlueprintBody,BLUEPRINT_V2} from '../packages/novel-contracts/blueprint-contract.mjs'
import {inspectPlanningContent,validatePlanningContent,planningSectionTemplate} from '../packages/novel-contracts/planning-card-contract.mjs'
import {planPreparationImprovement,mergePreparationImprovement,preparationImprovementProtection} from '../packages/novel-domain/legacy/src/host/preparation-improvement.js'
import {inspectPreparation,preparationReport} from '../packages/novel-domain/legacy/src/host/preparation-report.js'
import {sha256Text} from '../packages/novel-domain/legacy/src/lib/hashing.js'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {canRecompileFrozenRecord} from '../packages/novel-domain/legacy/src/host/compiler-compatibility.js'
import {canonicalJson} from '../packages/novel-domain/legacy/src/lib/json.js'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {seedTwenty} from './helpers/seed-prose.mjs'
const options={phase:'P1',count:1,blueprintVersion:1,blueprintSchemaVersion:2,polishTargets:[{slot:'mainline'}]}
const body=(slot,overrides={})=>BLUEPRINT_V2[slot].sections.map(section=>`## ${section}\n${section==='结构化登记'?Object.entries(BLUEPRINT_V2[slot].minimums).map(([name,min])=>`### ${name}\n${overrides[name]??'文'.repeat(min)}\n`).join('\n'):'全书设定说明。'}`).join('\n\n')
const card=(content,slot='mainline')=>({slot,title:'全书主线',content,status:'candidate',authority:'ai'})
const text=cards=>JSON.stringify({cards,plots:[]})
const versioned=text=>({text,version:sha256Text(text)})
test('inspection-only compiler upgrade accepts the verified previous fingerprint only with unchanged frozen inputs',()=>{
 const input={compilerRevision:'current',context:'frozen-context',configHash:'frozen-profile',contract:{id:'preparation'},seed:42},old='dragon-compat-v2:432507424cfa245637cfc12eed078aced8b17d686053ff0790526e5e74771453',record={fingerprint:sha256Text(canonicalJson({...input,compilerRevision:old}))}
 assert.equal(canRecompileFrozenRecord(record,input),true);assert.equal(canRecompileFrozenRecord(record,{...input,context:'changed'}),false);assert.equal(canRecompileFrozenRecord({fingerprint:sha256Text(canonicalJson({...input,compilerRevision:'unknown'}))},input),false)
})
test('complete inspection exposes all short fields behind a short-total failure and shares exact field ranges',()=>{
 const source=body('mainline',Object.fromEntries(Object.keys(BLUEPRINT_V2.mainline.minimums).map(name=>[name,'短']))),report=inspectBlueprintBody('mainline',source,{schemaVersion:2})
 assert.equal(report.issues[0].code,'TOTAL_SHORT');assert.ok(report.fields.every(f=>!f.valid));assert.equal(report.fields.length,Object.keys(BLUEPRINT_V2.mainline.minimums).length)
 const plan=planPreparationImprovement(text([card(source)]),options)
 assert.deepEqual(plan.plans[0].content.fields,report.fields)
 assert.throws(()=>validateBlueprintBody('mainline',source,{schemaVersion:2}),/卡内容不足/)
})
test('half minimum rounds up and counts Unicode punctuation without whitespace',()=>{
 const field=Object.keys(BLUEPRINT_V2.mainline.minimums)[0],minimum=Math.ceil(BLUEPRINT_V2.mainline.minimums[field]*.5)
 const report=inspectBlueprintBody('mainline',body('mainline',{[field]:'😀， \n'.repeat(minimum)}),{schemaVersion:2})
 assert.equal(report.fields.find(f=>f.name===field).actual,minimum*2);assert.equal(report.fields.find(f=>f.name===field).valid,true)
})
test('report distinguishes revealed pre-existing defects from regressions after a total supplement',()=>{
 const names=Object.keys(BLUEPRINT_V2.mainline.minimums),source=text([card(body('mainline',Object.fromEntries(names.map(n=>[n,'短']))))]),after=mergePreparationImprovement(source,text([{slot:'mainline',repairSupplement:'补'.repeat(4000)}]),options)
 const before=versioned(source),chapter={...versioned(after),history:[before],improvement:{sourceVersion:before.version,mergedVersion:sha256Text(after)}}
 const report=preparationReport({id:'job',state:'failed',chapters:[chapter]},options)
 assert.equal(report.counts.regressed,0);assert.equal(report.rows.find(r=>r.key==='slot:mainline:total').status,'fixed')
 assert.ok(report.rows.filter(r=>r.key.includes(':field:')).every(r=>r.status==='remaining'&&r.beforeValid===false))
 assert.equal(report.canImprove,true);assert.ok(!JSON.stringify(report).includes('补补补'))
})
test('three repair rounds keep every previously valid field byte-identical and reject shorter defective bodies',()=>{
 const names=Object.keys(BLUEPRINT_V2.mainline.minimums),a=names[0],b=names[1],initial=body('mainline',{[a]:'欠'.repeat(30),[b]:'欠'.repeat(40)}),source=text([card(initial)])
 const first=mergePreparationImprovement(source,text([{slot:'mainline',content:body('mainline',{[a]:'甲'.repeat(BLUEPRINT_V2.mainline.minimums[a]),[b]:'乙'.repeat(50)})}]),options)
 const protectedItems=preparationImprovementProtection(first,options)
 const second=mergePreparationImprovement(first,text([{slot:'mainline',content:body('mainline',{[a]:'坏',[b]:'乙'.repeat(60)})}]),{...options,protected:protectedItems})
 const third=mergePreparationImprovement(second,text([{slot:'mainline',content:body('mainline',{[a]:'坏',[b]:'短'})}]),{...options,protected:[...protectedItems,...preparationImprovementProtection(second,options)]})
 const ranges=value=>new Map(inspectBlueprintBody('mainline',JSON.parse(value).cards[0].content,{schemaVersion:2}).fields.map(f=>[f.name,JSON.parse(value).cards[0].content.slice(f.entries[0].bodyStart,f.entries[0].end)]))
 assert.equal(ranges(first).get(a),ranges(second).get(a));assert.equal(ranges(second).get(a),ranges(third).get(a));assert.equal(ranges(second).get(b),ranges(third).get(b))
 for(const name of names.slice(2))assert.equal(ranges(source).get(name),ranges(third).get(name))
})
test('report never diagnoses an incomplete streamed patch as the retained candidate',()=>{
 const baseline=versioned(text([card(body('mainline'))])),chapter={...versioned('{"cards":['),history:[baseline],improvement:{sourceVersion:baseline.version}}
 const report=preparationReport({id:'j',state:'running',chapters:[chapter]},options)
 assert.equal(report.version,baseline.version);assert.equal(report.repairing,true);assert.equal(report.canImprove,false);assert.equal(report.counts.remaining,0)
 const failed=preparationReport({id:'j',state:'failed',chapters:[chapter]},options);assert.equal(failed.repairing,false);assert.equal(failed.version,baseline.version)
})
test('unsafe JSON produces an explicit structure row for model recovery; old schemas stay readable',()=>{
 const report=inspectPreparation('{"cards":[',options);assert.equal(report.repairable,true);assert.equal(report.rows[0].code,'SOURCE_UNSAFE')
 assert.doesNotThrow(()=>validateBlueprintBody('mainline','旧卡',{schemaVersion:1}));assert.equal(inspectBlueprintBody('mainline','旧卡',{schemaVersion:1}).legacy,true)
})
test('partial improvements appear in changes before passing, without inventing a regression',()=>{
 const field=Object.keys(BLUEPRINT_V2.mainline.minimums)[0],source=text([card(body('mainline',{[field]:'短'}))]),after=mergePreparationImprovement(source,text([{slot:'mainline',content:body('mainline',{[field]:'改'.repeat(10)})}]),options),baseline=versioned(source)
 const report=preparationReport({id:'j',state:'failed',chapters:[{...versioned(after),history:[baseline],improvement:{sourceVersion:baseline.version,mergedVersion:sha256Text(after)}}]},options),row=report.rows.find(r=>r.field===field)
 assert.equal(row.status,'remaining');assert.equal(row.changed,true);assert.equal(row.beforeActual,1);assert.equal(row.actual,10)
})
test('global extra plots can be cleared without rewriting valid blueprint text',()=>{
 const source=JSON.stringify({cards:[card(body('mainline'))],plots:[{title:'多余情节',content:'不属于本阶段'}]}),plan=planPreparationImprovement(source,options)
 assert.ok(plan.targets.some(t=>t.target==='plots'))
 const after=JSON.parse(mergePreparationImprovement(source,JSON.stringify({cards:[],plots:[]}),options));assert.deepEqual(after.plots,[]);assert.equal(after.cards[0].content,JSON.parse(source).cards[0].content)
})
test('filling a missing fixed card is recorded as fixed rather than unchecked',()=>{
 const config={...options,polishTargets:undefined,count:5},source=text([card(body('mainline'))]),before=versioned(source),plan=planPreparationImprovement(source,config),missing=plan.missing.map(key=>key.slice(5)),after=mergePreparationImprovement(source,text(missing.map(slot=>card(body(slot),slot))),config)
 const report=preparationReport({id:'j',state:'completed',chapters:[{...versioned(after),history:[before],lastImprovement:{sourceVersion:before.version}}]},config)
 for(const slot of missing)assert.equal(report.rows.find(r=>r.key===`slot:${slot}:exists`).status,'fixed')
 assert.equal(report.counts.unchecked,0)
})
test('P6 field duplicates and missing chapters are all reported, with original parser acceptance retained',()=>{
 const content=planningSectionTemplate('P6').replaceAll(/### ([^\n]+)\n/g,(_,name)=>`### ${name}\n${name==='待定项'?'无':'具体设定'.repeat(4)}\n`)
 assert.doesNotThrow(()=>validatePlanningContent('P6',content,{chapterNumber:1}));assert.equal(inspectPlanningContent('P6',content,{chapterNumber:1}).issues.length,0)
 const duplicate=content+'\n### 章节作用\n重复内容',data=text([{title:'第一单元',number:1,content:'摘要'.repeat(60),chapters:[{number:1,title:'第一章',content:duplicate}]}]),config={phase:'P6',count:1,planningVersion:1,planningSchemaVersion:1}
 const report=inspectPreparation(data,config);assert.equal(report.rows.filter(r=>r.code==='CHAPTER_MISSING'&&!r.valid).length,14);assert.ok(report.rows.some(r=>r.code==='FIELD_DUPLICATE'))
})
test('P2 simultaneously diagnoses type, quality, plan, notes and evidence; repair only touches those paths',()=>{
 const good={title:'银璃',content:'灯塔守望者',origin:'extracted',evidence:['原文证据'],state:{name:'银璃',identity:'独立人物守望者',appearance:'银发紫眸',personality:'谨慎坚定',motivation:'寻找失踪父亲',currentCondition:'驻守灯塔',abilities:'坏数组',resources:'坏数组'},plan:[],authorNotes:[]},config={phase:'P2',count:1,characterGenerationVersion:1,characterImportVersion:1,mode:'extract',sourceId:'source',sourceText:'原文证据'}
 const source=text([good]),report=inspectPreparation(source,config),plan=planPreparationImprovement(source,config)
 for(const field of ['能力','资源','未来计划','作者备注'])assert.ok(report.rows.some(r=>r.field===field&&!r.valid),field)
 assert.deepEqual(new Set(plan.targets[0].stateFields),new Set(['abilities','resources']))
 const patch={repairTarget:plan.targets[0].target,state:{abilities:['守望'],resources:['灯塔'],appearance:'不许覆盖'},plan:'未来寻找亲人',authorNotes:{notes:'来源信息',secrets:''}}
 const merged=JSON.parse(mergePreparationImprovement(source,text([patch]),config)).cards[0]
 assert.equal(merged.state.appearance,good.state.appearance);assert.deepEqual(merged.state.abilities,['守望']);assert.equal(merged.plan,'未来寻找亲人')
 const regression=JSON.parse(mergePreparationImprovement(source,text([{...patch,state:{...patch.state,resources:'仍是坏数组'},authorNotes:null}]),config)).cards[0]
 assert.equal(regression.state.appearance,good.state.appearance)
})
test('a P6 chapter with only a missing title is an explicit repair target',()=>{
 const content=planningSectionTemplate('P6').replaceAll(/### ([^\n]+)\n/g,(_,name)=>`### ${name}\n${name==='待定项'?'无':'具体设定'.repeat(4)}\n`),config={phase:'P6',count:1,planningVersion:1,planningSchemaVersion:1},source=text([{title:'第一单元',number:1,content:'摘要'.repeat(60),chapters:Array.from({length:15},(_,i)=>({number:i+1,title:i===2?'':`第${i+1}章`,content}))}]),plan=planPreparationImprovement(source,config)
 assert.equal(plan.targets[0].chapters[0].number,3);assert.equal(plan.targets[0].chapters[0].title,true)
 const after=JSON.parse(mergePreparationImprovement(source,text([{number:1,chapters:[{number:3,title:'归航',content:'不得覆盖已完善正文'}]}]),config))
 assert.equal(after.cards[0].chapters[2].title,'归航');assert.equal(after.cards[0].chapters[2].content,content)
})
test('duplicate headings may be replaced by shorter but valid text, including the allowed empty-pending marker',()=>{
 const content=planningSectionTemplate('P6').replaceAll(/### ([^\n]+)\n/g,(_,name)=>`### ${name}\n${'具体设定'.repeat(8)}\n`),source=text([{title:'第一单元',number:1,content:'摘要'.repeat(60),chapters:Array.from({length:15},(_,i)=>({number:i+1,title:`第${i+1}章`,content:i===0?content+'\n### 章节作用\n重复\n### 待定项\n重复':content}))}]),config={phase:'P6',count:1,planningVersion:1,planningSchemaVersion:1}
 const after=JSON.parse(mergePreparationImprovement(source,text([{number:1,chapters:[{number:1,content:'### 章节作用\n新设定具体内容丰富合理\n### 待定项\n无'}]}]),config)).cards[0].chapters[0].content
 assert.doesNotThrow(()=>validatePlanningContent('P6',after,{chapterNumber:1}));assert.ok(after.trimEnd().endsWith('无'))
})
test('repair report persists across success and auto-repair uses the failed imported source without extra audit request',async t=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-report-')),calls=[],bad={title:'银璃',content:'灯塔守望者',origin:'extracted',evidence:['银璃守望灯塔'],state:{name:'银璃',appearance:'银发',abilities:'坏数组'}},service=await createDesktopService({home,generate:async function*(input){calls.push(input);yield {text:JSON.stringify({cards:[calls.length===1?bad:{repairTarget:'title:银璃',state:{abilities:['守望'],appearance:'不能覆盖'}}],plots:[]}),finish_reason:'stop'}}})
 t.after(async()=>{await service.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'复核验收',chapterCount:15}),call=(method,input={})=>service.call(method,{projectId:work.id,...input}),write=input=>call('workflow.write',{requestId:crypto.randomUUID(),input}),preview=await call('characters.import-preview',{name:'角色.json',text:JSON.stringify({name:'银璃',description:'银璃守望灯塔',personality:'谨慎',scenario:'灯塔',first_mes:'你好',mes_example:''})}),source=await call('characters.import-confirm',{reviewId:preview.reviewId})
 await write({action:'save-prose-validation',expectedRevision:0,policy:{rounds:1,authorFirst:false,preparationAutoReview:false}})
 const start=await write({action:'start',kind:'preparation',phase:'P2',volume:'volume-01',sourceId:source.sourceId,mode:'extract'})
 async function idle(){for(let i=0;i<150;i++){const state=await call('characters.import-state',{jobId:start.job.id,volume:'volume-01'});if(state.job.state!=='running')return state.job;await new Promise(r=>setTimeout(r,10))}throw Error('任务未完成')}
 let job=await idle();assert.equal(job.state,'failed')
 const report=await call('workflow.inspect',{query:{jobId:job.id,preparationReport:true}});assert.equal(report.canImprove,true);assert.equal(report.rows.find(r=>r.field==='能力').valid,false)
 report.rows.length=0;assert.ok((await call('workflow.inspect',{query:{jobId:job.id,preparationReport:true}})).rows.length>0)
 await write({action:'improve-candidates',jobId:job.id,expectedVersion:job.version});job=await idle();assert.equal(job.state,'completed',job.reason);assert.equal(calls.length,2);assert.equal(job.candidates.cards[0].characterState.appearance,'银发')
 const after=await call('workflow.inspect',{query:{jobId:job.id,preparationReport:true}});assert.equal(after.counts.remaining,0);assert.ok(after.counts.fixed>0);assert.equal(after.canImprove,false);assert.ok(after.baselineVersion)
})

async function autoReviewFixture(t,generate,{chapterCount=15}={}){
 const home=mkdtempSync(join(tmpdir(),'dragon-auto-review-')),service=await createDesktopService({home,generate})
 t.after(async()=>{await service.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'自动复核验收',chapterCount}),call=(method,input={})=>service.call(method,{projectId:work.id,...input}),write=input=>call('workflow.write',{requestId:crypto.randomUUID(),input})
 const start=async(phase='P0')=>(await write({action:'start',kind:'preparation',phase,volume:'volume-01',blueprintSchemaVersion:2})).job.id
 const settle=async id=>{for(let i=0;i<400;i++){const {job}=await call('workflow.inspect',{query:{jobId:id,skipPointContext:true}});if(job.state!=='running'&&service.activeCount()===0)return job;await new Promise(r=>setTimeout(r,10))}assert.fail('任务未结束')}
 return {call,write,start,settle,root:service.rootOf(work.id)}
}

const p0Slots=PREPARATION_BLUEPRINTS.P0.slots,p0Slot=p0Slots[0].id,[firstField,secondField]=Object.keys(BLUEPRINT_V2[p0Slot].minimums)
const fullField=(name,value)=>value.repeat(BLUEPRINT_V2[p0Slot].minimums[name])
const p0Candidate=(overrides={})=>text(p0Slots.map(slot=>({...card(body(slot.id,slot.id===p0Slot?overrides:{}),slot.id),title:slot.title})))
const p0Patch=overrides=>text([card(body(p0Slot,overrides),p0Slot)])

test('split P0 reply enters automatic review and preserves already valid cards',async t=>{
 const cards=JSON.parse(p0Candidate({[firstField]:'短'})).cards
 const initial=cards.map(item=>text([item])).join('')
 const calls=[],f=await autoReviewFixture(t,async function*(request){
  calls.push(request)
  yield {text:request.preparationImprovement?p0Patch({[firstField]:fullField(firstField,'甲')}):initial,finish_reason:'stop'}
 })
 const id=await f.start(),job=await f.settle(id)
 assert.equal(job.state,'completed',job.reason)
 assert.equal(job.preparationAutoReview.rounds,1)
 assert.equal(calls.length,2)
 assert.deepEqual(calls[1].preparationImprovement.targets.map(item=>item.target),[`slot:${p0Slot}`])
 assert.deepEqual(job.candidates.cards.slice(1).map(item=>item.content),cards.slice(1).map(item=>item.content))
})

test('split blueprint reply identifies disjoint card fields and leaves ambiguous packets to model recovery',()=>{
 const cards=JSON.parse(p0Candidate()).cards, options={phase:'P0',blueprintVersion:1,blueprintSchemaVersion:2,count:4}
 const fenced=cards.map(item=>'```json\n'+text([item])+'\n```').join('\n\n')
 const result=inspectPreparation(fenced,options)
 assert.equal(result.rows.find(row=>row.key==='source')?.valid,true)
 assert.equal(result.rows.find(row=>row.key==='acceptance')?.valid,false)
 assert.equal(result.repairable,true)
 for(const raw of [
  [cards[0],cards[1],cards[2],cards[0]].map(item=>text([item])).join(''),
  p0Candidate()+'\n'+p0Candidate(),
  text([cards[0]])+'\ninvalid segment\n'+text(cards.slice(1)),
 ])assert.equal(inspectPreparation(raw,options).rows[0].code,'SOURCE_UNSAFE')
})

test('duplicate titles on stable card slots can be fixed without rewriting their bodies',()=>{
 const cards=JSON.parse(p0Candidate()).cards,config={phase:'P0',blueprintVersion:1,blueprintSchemaVersion:2,count:4}
 const title=cards[1].title;cards[1].title=cards[0].title
 const before=JSON.stringify({cards,plots:[]}),plan=planPreparationImprovement(before,config)
 assert.deepEqual(plan.targets.map(target=>target.editable),[['title'],['title']])
 const after=JSON.parse(mergePreparationImprovement(before,text([{slot:cards[1].slot,title,content:'不要改写正文'}]),config))
 assert.equal(after.cards[1].title,title)
 assert.deepEqual(after.cards.map(card=>card.content),cards.map(card=>card.content))
})

test('an unsuccessful round does not lock titles still duplicated across candidates',async t=>{
 const cards=JSON.parse(p0Candidate()).cards,correctTitle=cards[1].title
 cards[1].title=cards[0].title
 const calls=[],f=await autoReviewFixture(t,async function*(request){
  calls.push(request.preparationImprovement)
  yield {text:[text(cards),text([]),text([{slot:cards[1].slot,title:correctTitle}])][calls.length-1],finish_reason:'stop'}
 })
 const job=await f.settle(await f.start())
 assert.equal(job.state,'completed',job.reason)
 assert.equal(job.preparationAutoReview.rounds,2)
 assert.deepEqual(calls[2].targets.map(target=>target.editable),[['title'],['title']])
 assert.equal(job.candidates.cards[1].title,correctTitle)
 assert.deepEqual(job.candidates.cards.map(card=>card.content),cards.map(card=>card.content))
})

for(const split of [true,false])test(`a cut-off ${split?'packet':'cards array'} cannot make a complete earlier card editable again`,async t=>{
 const cards=JSON.parse(p0Candidate()).cards
 const original=split?text([cards[0]])+'{"cards":[{"content":"截断片段':`{"cards":[${JSON.stringify(cards[0])},{"content":"截断片段`
 const replacement=cards.map((card,index)=>index?card:{...card,content:card.content.replaceAll('文','改')})
 const calls=[],f=await autoReviewFixture(t,async function*(request){
  calls.push(request.preparationImprovement)
  yield {text:request.preparationImprovement?text(replacement):original,finish_reason:request.preparationImprovement?'stop':'length'}
 })
 const job=await f.settle(await f.start())
 assert.equal(job.state,'completed',job.reason)
 assert.equal(job.preparationAutoReview.rounds,1)
 assert.deepEqual(calls[1].locked,[`slot:${cards[0].slot}`])
 assert.equal(job.candidates.cards[0].content,cards[0].content)
 assert.deepEqual(job.candidates.cards.slice(1).map(card=>card.content),cards.slice(1).map(card=>card.content))
})

test('automatic and manual review send the same recovery request for malformed candidates',async t=>{
 for(const automatic of [true,false])await t.test(automatic?'automatic':'manual',async t=>{
  const original='{"cards":[{"content":"初稿片段',calls=[]
  const f=await autoReviewFixture(t,async function*(request){
   calls.push(request.preparationImprovement)
   yield {text:[original,'仍然缺少结构',p0Candidate()][calls.length-1],finish_reason:calls.length===1?'length':'stop'}
  })
  await f.write({action:'save-prose-validation',expectedRevision:0,policy:{rounds:1,authorFirst:false,preparationAutoReview:automatic,preparationReviewMaxRounds:2}})
  const id=await f.start()
  let job=await f.settle(id)
  if(!automatic){
   assert.equal(job.state,'failed');assert.equal(calls.length,1)
   for(let round=1;round<=2;round++){
    const report=await f.call('workflow.inspect',{query:{jobId:id,preparationReport:true}});assert.equal(report.canImprove,true)
    await f.write({action:'improve-candidates',jobId:id,expectedVersion:job.chapters[0].version})
    job=await f.settle(id);assert.equal(calls.length,round+1)
   }
  }
  assert.equal(job.state,'completed',job.reason)
  assert.equal(job.preparationAutoReview.rounds,automatic?2:0)
  assert.equal(calls.length,3)
  for(const review of calls.slice(1)){assert.equal(review.recover,true);assert.equal(review.text,original);assert.deepEqual(review.targets,[])}
  assert.equal(job.candidates.cards.length,4)
 })
})

test('automatic review is on by default and stops immediately after two successful field repairs',async t=>{
 const calls=[],f=await autoReviewFixture(t,async function*(request){
  calls.push(request.preparationImprovement)
  const replies=[p0Candidate({[firstField]:'短',[secondField]:'短'}),p0Patch({[firstField]:fullField(firstField,'甲'),[secondField]:'短'}),p0Patch({[firstField]:'坏',[secondField]:fullField(secondField,'乙')})]
  yield {text:replies[calls.length-1],finish_reason:'stop'}
 })
 const {validationPolicy}=await f.call('workspace.read');assert.equal(validationPolicy.preparationAutoReview,true);assert.equal(validationPolicy.preparationReviewMaxRounds,3)
 const id=await f.start(),job=await f.settle(id)
 assert.equal(job.state,'completed',job.reason);assert.equal(job.preparationAutoReview.rounds,2);assert.equal(calls.length,3)
 assert.ok(calls[1].targets[0].fields.some(field=>field.name===firstField))
 assert.ok(!calls[2].targets[0].fields.some(field=>field.name===firstField))
 assert.ok(job.candidates.cards[0].content.includes(fullField(firstField,'甲')))
 assert.ok(job.candidates.cards[0].content.includes(fullField(secondField,'乙')))
 assert.equal(job.candidates.cards.some(candidate=>candidate.adoptedId),false)
 assert.equal((await f.call('workflow.inspect',{query:{jobId:id,preparationReport:true}})).counts.remaining,0)
})

test('automatic review honours the saved switch and maximum, preserving the source after malformed repair',async t=>{
 for(const enabled of [false,true])await t.test(String(enabled),async t=>{
  const calls=[],initial=p0Candidate({[firstField]:'短'}),f=await autoReviewFixture(t,async function*(request){calls.push(request);yield {text:request.preparationImprovement?'修复回复没有 JSON':initial,finish_reason:'stop'}})
  const policy={rounds:1,authorFirst:false,preparationAutoReview:enabled,preparationReviewMaxRounds:2}
  await assert.rejects(()=>f.write({action:'save-prose-validation',expectedRevision:0,policy:{...policy,preparationReviewMaxRounds:0}}),/正整数/)
  await f.write({action:'save-prose-validation',expectedRevision:0,policy})
  const job=await f.settle(await f.start());assert.equal(job.state,'failed');assert.equal(job.preparationAutoReview.rounds,enabled?2:0)
  assert.equal(calls.length,enabled?3:1);assert.equal(job.chapters[0].text,initial)
  if(enabled)assert.match(job.reason,/自动复核上限（2 轮）/)
 })
})

for(const malformed of [false,true])test(`P6 automatic review repairs a ${malformed?'malformed':'defective'} unit without revising its complete neighbour`,async t=>{
 const chapterBody=planningSectionTemplate('P6').replaceAll(/### ([^\n]+)\n/g,(_,name)=>`### ${name}\n${name==='待定项'?'无':'明确行动与结果'.repeat(5)}\n`)
 const unit=number=>({number,title:`新单元${number}`,content:'独立单元摘要。'.repeat(60),chapters:Array.from({length:15},(_,i)=>({number:(number-1)*15+i+1,title:number===1&&i===0?'':`原创标题${i+1}`,content:chapterBody}))})
 const calls=[],f=await autoReviewFixture(t,async function*(request){
  calls.push(request)
  if(malformed&&!request.preparationImprovement&&request.unit===1){yield {text:'{"cards":[',finish_reason:'length'};return}
  const repaired=unit(1);repaired.chapters[0].title='校正首章标题'
  const cards=request.preparationImprovement?malformed?[repaired]:[{number:1,chapters:[{number:1,title:'校正首章标题',content:'不能替换已通过的词条'}]}]:[unit(request.unit)]
  yield {text:text(cards),finish_reason:'stop'}
 },{chapterCount:30})
 seedTwenty({root:f.root})
 const job=await f.settle(await f.start('P6'));assert.equal(job.state,'completed',job.reason)
 assert.equal(calls.length,3);assert.deepEqual(calls.slice(0,2).map(request=>request.unit).sort(),[1,2])
 assert.deepEqual(calls[2].preparationImprovement.targets.map(target=>target.target),['unit:1'])
 assert.equal(job.candidates.cards[0].chapters[0].title,'校正首章标题');assert.equal(job.candidates.cards[0].chapters[0].content,chapterBody)
 assert.equal(job.candidates.cards[1].chapters[0].title,'原创标题1')
})

test('pausing during a review retains its completed repair and resume spends only the remaining round',async t=>{
 let enter,release
 const entered=new Promise(resolve=>{enter=resolve}),gate=new Promise(resolve=>{release=resolve}),calls=[]
 const f=await autoReviewFixture(t,async function*(request){
  calls.push(request)
  if(calls.length===2){enter();await gate}
  const replies=[p0Candidate({[firstField]:'短',[secondField]:'短'}),p0Patch({[firstField]:fullField(firstField,'甲'),[secondField]:'短'}),p0Patch({[firstField]:'错',[secondField]:fullField(secondField,'乙')})]
  yield {text:replies[calls.length-1],finish_reason:'stop'}
 })
 const jobId=await f.start()
 try{await entered;await f.write({action:'pause',jobId})}finally{release()}
 const paused=await f.settle(jobId);assert.equal(paused.state,'paused');assert.equal(paused.preparationAutoReview.rounds,1);assert.equal(calls.length,2)
 await f.write({action:'resume',jobId})
 const done=await f.settle(jobId);assert.equal(done.state,'completed',done.reason);assert.equal(done.preparationAutoReview.rounds,2);assert.equal(calls.length,3)
 assert.ok(done.candidates.cards[0].content.includes(fullField(firstField,'甲')))
})
