import {profilePhase,resolveContextProfile} from './unified-context-profile.js'

const volumeOrder=value=>/^volume-\d{2,3}$/.test(String(value))?Number(value.split('-')[1]):NaN
const positiveInteger=value=>Number.isInteger(Number(value))&&Number(value)>0?Number(value):NaN

/** Narrative coordinates, never completion time or the latest saved chapter. */
export function memoryTarget(input={},position={}){
 const phase=profilePhase(input,resolveContextProfile(input))
 const chapter=positiveInteger(input.number??input.chapter)
 return {volume:input.volume??position.volume,
  unit:phase?1:positiveInteger(input.kind==='unit-memory'?input.unit??(Number.isFinite(chapter)?Math.ceil(chapter/15):position.unit):Number.isFinite(chapter)?Math.ceil(chapter/15):input.unit??position.unit)}
}

export function memoryPrecedesTarget(memory,target){
 const sourceVolume=volumeOrder(memory.volume),targetVolume=volumeOrder(target.volume)
 const sourceUnit=positiveInteger(memory.number??memory.unit??memory.unit_number)
 return Number.isFinite(sourceVolume)&&Number.isFinite(targetVolume)&&Number.isFinite(sourceUnit)&&Number.isFinite(target.unit)&&
  (sourceVolume<targetVolume||sourceVolume===targetVolume&&sourceUnit<target.unit)
}

/** Guard already-resolved/frozen sources as well as normal storage reads. */
export function scopeUnitMemories(input,sources){
 const target=memoryTarget(input,sources.position),memories=[],excluded=[]
 for(const memory of sources.memories??[]){
  if(memoryPrecedesTarget(memory,target))memories.push(memory)
  else excluded.push({id:memory.id,volume:memory.volume,unit:Number(memory.number??memory.unit??memory.unit_number),blockId:'completed-unit-memories',reason:'memory-not-before-target-unit'})
 }
 return excluded.length?{...sources,memories,excluded:[...(sources.excluded??[]),...excluded]}:sources
}
