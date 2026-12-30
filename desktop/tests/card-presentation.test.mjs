import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,relative,isAbsolute} from 'node:path'
import {cardExcerpt} from '../packages/card-presentation/index.mjs'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'

test('card faces use bounded readable character fields, hide storage and planning metadata, and retain legacy prose',()=>{
 const card={type:'character',content:'<!-- novel-character-v3 -->\n```json\n{"schemaVersion":3}\n```',character:{state:{identity:'海岸守望者',appearance:'银发紫眸',personality:'谨慎坚定',currentCondition:'在灯塔等候来信'},plan:'FUTURE_PLAN',authorNotes:{secrets:'AUTHOR_SECRET'}}},before=structuredClone(card),summary=cardExcerpt(card)
 for(const field of ['身份：海岸守望者','外貌：银发紫眸','性格：谨慎坚定','处境：在灯塔等候来信'])assert.ok(summary.includes(field))
 assert.doesNotMatch(summary,/schemaVersion|novel-character|FUTURE_PLAN|AUTHOR_SECRET|```/);assert.deepEqual(card,before)
 const long=cardExcerpt({...card,character:{state:{identity:'😀身份 '.repeat(5000),appearance:'紫眸'.repeat(1000),personality:'谨慎'.repeat(1000),currentCondition:'海岸'.repeat(1000)}}});assert.ok(long.length<=200);assert.equal(long.isWellFormed(),true)
 assert.match(cardExcerpt({type:'character',character:{state:{name:'沈舟'}}}),/尚未完善/)
 assert.equal(cardExcerpt({type:'character',content:'旧版人物介绍。'}),'旧版人物介绍。')
 assert.equal(cardExcerpt({type:'character',character:{state:{pastEvents:'旧版人物经历。'}}}),'经历：旧版人物经历。')
 assert.doesNotMatch(cardExcerpt({type:'character',content:card.content}),/schemaVersion|novel-character|```/)
 assert.equal(cardExcerpt({type:'world',content:'# 地点\n\n北岬灯塔。'}),'# 地点\n\n北岬灯塔。')
})
test('workspace projections show readable saved character faces without changing stored cards, versions or full editor data',async t=>{
 const home=mkdtempSync(join(tmpdir(),'dragon-card-face-')),service=await createDesktopService({home});t.after(async()=>{await service.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})})
 const work=await service.call('library.create',{title:'角色卡面验收',chapterCount:15}),store=createWorkflowStore(service.rootOf(work.id)),card=store.saveCard({type:'character',title:'沈舟',volume:'volume-01',character:{status:'confirmed',state:{name:'沈舟',identity:'灯塔守望者',appearance:'银发紫眸',personality:'谨慎坚定',currentCondition:'等待商船来信'},plan:'FUTURE_PLAN',authorNotes:{notes:'AUTHOR_NOTE',secrets:'AUTHOR_SECRET'}}}),original=store.getCard(card.id),world=store.saveCard({type:'world',title:'北岬',content:'北方海岸地点。'})
 assert.match(original.content,/schemaVersion/)
 for(const query of [{volume:'volume-01',phase:'P2',kind:'preparation'},{volume:'volume-01'}]){
  const view=await service.call('workspace.read',{projectId:work.id,query}),face=view.cards.find(c=>c.id===card.id)
  assert.match(face.excerpt,/身份：灯塔守望者/);assert.match(face.excerpt,/银发紫眸/);assert.doesNotMatch(face.excerpt,/schemaVersion|characterId|volumeCardId|AUTHOR_|FUTURE_/);assert.ok(face.excerpt.length<=200);assert.equal(face.version,original.version);assert.equal(face.character,undefined);assert.equal(face.content,undefined);assert.equal(view.cards.find(c=>c.id===world.id).excerpt,'北方海岸地点。')
 }
 assert.deepEqual(store.getCard(card.id),original)
 const full=await service.call('card.read',{projectId:work.id,cardId:card.id});assert.equal(full.character.state.identity,'灯塔守望者');assert.equal(full.character.plan,'FUTURE_PLAN');assert.equal(full.character.authorNotes.secrets,'AUTHOR_SECRET');assert.equal(full.version,original.version)
})
