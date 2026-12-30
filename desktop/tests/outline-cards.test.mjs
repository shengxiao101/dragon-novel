import test from 'node:test'
import assert from 'node:assert/strict'
import {globalOutlineGroups} from '../apps/renderer/outline-cards.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {creationOriginCard} from '../packages/novel-domain/legacy/src/lib/creation-origin.js'

test('outline keeps all ten global slots independent of the selected volume',()=>{
 const cards=[creationOriginCard({title:'书名',idea:'灵感'}),...Object.values(PREPARATION_BLUEPRINTS).flatMap(plan=>plan.slots.map(slot=>({id:slot.id,type:plan.type,scope:'global',blueprintSlot:slot.id,title:slot.title}))),{id:'other-volume',type:'direction',volume:'volume-02',title:'本卷资料'}]
 const groups=globalOutlineGroups(cards),items=groups.flatMap(group=>group.items)
 assert.equal(items.length,10);assert.ok(items.every(item=>item.card));assert.equal(items[0].card.id,'work-creation-origin')
 assert.ok(!items.some(item=>item.card.id==='other-volume'))
 cards[1].title='作者重命名的定位卡';assert.equal(globalOutlineGroups(cards)[1].items[0].card.id,'positioning')
})

test('missing global cards get placeholders; old title-matched and custom cards remain reachable',()=>{
 const cards=[{id:'old',type:'direction',title:'作品定位卡'},{id:'custom',type:'story',title:'旧版合并主线卡'}]
 const groups=globalOutlineGroups(cards)
 assert.equal(groups[1].items[0].card.id,'old');assert.equal(groups[2].items.at(-1).card.id,'custom')
 assert.equal(globalOutlineGroups().flatMap(group=>group.items).length,10)
 assert.equal(groups[0].items[0].card,undefined)
})
