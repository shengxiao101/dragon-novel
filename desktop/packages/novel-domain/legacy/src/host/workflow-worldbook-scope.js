/** Resolve only explicitly selected identities; a cast list is not a POV choice. */
export function workflowWorldbookScope(input,cards) {
  const phase=input.contextProfile==='preparation'?input.contextPhase:input.kind==='preparation'?input.phase:null
  // Preparation tasks describe the volume before it starts. Their role scope
  // therefore uses chapter 1, just like the formal current-volume collector;
  // ordinary writing tasks use their actual chapter cursor.
  const point=phase?1:Number(input.number??input.chapter??1)
  const usable=card=>card?.type==='character'&&!card.missing&&!card.virtual&&!card.needsReview&&
    !['draft','needs-review'].includes(card.status??card.character?.status??'')&&
    (card.version||card.character?.state?.name||card.title)
  const volumeNumber=id=>Number(String(id??'').split('-')[1]??0)
  const effectivePoint=c=>c.character?.effectiveFrom??c.availableFrom??{volume:c.volume,number:1}
  const available=cards.filter(c=>{
    if(!usable(c)||c.volume!==input.volume)return false
    const effective=effectivePoint(c),currentVolume=volumeNumber(input.volume),effectiveVolume=volumeNumber(effective.volume??input.volume)
    return effectiveVolume<currentVolume||(effectiveVolume===currentVolume&&Number(effective.number??1)<=point)
  })
  const latest=new Map()
  for(const card of available) {
    const identity=card.characterId??card.id,previous=latest.get(identity)
    if(!previous||(card.character?.effectiveFrom?.number??1)>(previous.character?.effectiveFrom?.number??1))latest.set(identity,card)
  }
  const ids=Array.isArray(input.characterIds)?input.characterIds:input.characterId?[input.characterId]:[]
  const selected=[...latest.values()].filter(c=>ids.some(id=>id===c.characterId||id===c.id))
  const explicit=input.characterCardId?available.find(c=>input.characterCardId===c.id):
    input.characterId?latest.get(input.characterId)??available.find(c=>input.characterId===c.id):null
  const inheritanceSource=input.kind==='character-inherit'&&input.inheritanceFrom?cards.find(card=>card.id===input.inheritanceFrom.cardId&&card.version===input.inheritanceFrom.version&&
    card.characterId===input.characterId&&Number(card.volume?.split('-')[1])<Number(input.volume?.split('-')[1])):null
  const focus=inheritanceSource??explicit??(selected.length===1?selected[0]:null)
  const characterName=focus?.character?.state?.name??focus?.title??input.characterName??input.focusReference?.name
  const characterId=focus?.characterId
  // Historical names are binding keys only, never earlier-volume state or facts.
  // Ambiguous aliases cannot silently activate another identity's books.
  const names=characterId?[...new Set(cards.filter(c=>c.characterId===characterId&&
    (Number(c.volume?.split('-')[1])<Number(input.volume?.split('-')[1])||available.includes(c))).flatMap(c=>
    [c.character?.state?.name??c.title,...(c.character?.state?.aliases??[])]))].filter(name=>name&&name!==characterName&&
      !cards.some(c=>c.characterId&&c.characterId!==characterId&&[c.character?.state?.name??c.title,...(c.character?.state?.aliases??[])].includes(name))):[]
  const focusCharacter={name:characterName??'',description:focus?(focus.character?characterText(focus):focus.content??''):input.focusReference?.description??'',
    personality:focus?.character?.state?.personality??input.focusReference?.personality??''}
  return {characterId,characterName,characterNames:names,focusCharacter,
    sceneCharacters:input.sceneCharacters??(selected.length?selected.map(c=>c.character?.state?.name??c.title):input.focusReference?.name?[input.focusReference.name]:[])}
}
import {characterText} from './character-schema.js'
