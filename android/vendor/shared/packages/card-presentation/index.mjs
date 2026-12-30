const clip=(value,limit)=>value.length<=limit?value:`${value.slice(0,limit-1).replace(/[\uD800-\uDBFF]$/u,'').trimEnd()}…`
const compact=value=>typeof value==='string'?value.replace(/\s+/gu,' ').trim():''

/** Display-only projection. Never expose the character storage envelope,
 * author secrets or future plans as a card-face description. */
export function cardExcerpt(card,limit=200){
 if(card.type!=='character')return (card.content??'').slice(0,limit)
 const state=card.character?.state
 if(state&&typeof state==='object'){
  const parts=[['身份','identity'],['外貌','appearance'],['性格','personality'],['处境','currentCondition']].flatMap(([label,key])=>{const value=compact(state[key]);return value?[`${label}：${clip(value,60)}`]:[]})
  if(!parts.length&&compact(state.pastEvents))parts.push(`经历：${compact(state.pastEvents)}`)
  return parts.length?clip(parts.join('\n\n'),limit):'人物资料尚未完善，点击查看完整档案。'
 }
 // Structured cards normally arrive parsed from the store. If a partial
 // projection lacks that state, avoid displaying a fragment of its JSON.
 if(/<!--\s*novel-character-v3\s*-->/.test(card.content??''))return '角色资料，点击查看完整档案。'
 return (card.content??'').slice(0,limit)
}
