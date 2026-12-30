import {PREPARATION_BLUEPRINTS} from '../../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {CREATION_ORIGIN_CARD_ID} from '../../packages/novel-domain/legacy/src/lib/creation-origin.js'

/** Global cards never follow the currently selected volume. Missing slots stay visible. */
export function globalOutlineGroups(cards=[]) {
  const origin=cards.find(c=>c.id===CREATION_ORIGIN_CARD_ID)
  return [{title:'创作起点',phase:null,items:[{title:'创作起点（作者意图）',card:origin}]},
    ...['P0','P1'].map(phase=>{
      const plan=PREPARATION_BLUEPRINTS[phase],available=cards.filter(c=>c.type===plan.type&&!c.volume),used=new Set()
      const items=plan.slots.map(slot=>{const card=available.find(c=>c.blueprintSlot===slot.id)||available.find(c=>c.title===slot.title);if(card)used.add(card.id);return {title:slot.title,card}})
      for(const card of available)if(!used.has(card.id))items.push({title:card.title,card})
      return {title:phase==='P0'?'创作方向':'全书主线',phase,items}
    })]
}
