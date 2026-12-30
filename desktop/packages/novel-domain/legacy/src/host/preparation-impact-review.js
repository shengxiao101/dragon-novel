import {getProjectWorkflow,phaseCards,preparationImpactBlocksVolume} from './volume-workflow-state.js'
import {canonicalJson} from '../lib/json.js'
import {sha256Text} from '../lib/hashing.js'

const phases=['P2','P3','P4','P5','P6']
const versionOf=value=>sha256Text(canonicalJson(value))
function scopeCards(project,volume,phase) {
  const cards=phaseCards(project,volume,phase)
  // P6 chapters are embedded in their collection card in the new model.
  // Expand legacy child cards only when an old collection still references them.
  if(phase!=='P6')return cards
  const childIds=new Set(cards.flatMap(card=>Array.isArray(card.chapters)&&card.chapters.length?[]:(card.chapterIds??[])))
  return [...cards,...project.cards.filter(card=>card.type==='chapter'&&card.volume===volume&&childIds.has(card.id))]
}
const targetsOf=(project,volume)=>Object.fromEntries(phases.flatMap(phase=>scopeCards(project,volume,phase).map(card=>[card.id,{phase,type:card.type,title:card.title}])).sort(([a],[b])=>a.localeCompare(b)))

/** Keep every revised source; repeated transaction recovery must not erase reviews. */
export function recordPreparationRevision(project,runtime,prose) {
  runtime.preparationImpacts??={}
  // Revising a chapter inside the volume being written must not lock that
  // same volume's prose screen. Its preparation cards remain the author's
  // chosen plan; later volumes still receive an impact because they depend on
  // the revised earlier-volume ending.
  for(const volume of project.volumes.filter(volume=>Number(volume.id.split('-')[1])>Number(prose.volume.split('-')[1]))) {
    const old=runtime.preparationImpacts[volume.id]
    const sources={...(old?.sources??(old?.chapterId?{[old.chapterId]:{version:old.version}}:{})),[prose.id]:{version:prose.version,volume:prose.volume,number:prose.number}}
    const targets={...(old?.targets??{}),...targetsOf(project,volume.id)}
    const version=versionOf({sources,targets})
    if(old?.version===version)continue
    runtime.preparationImpacts[volume.id]={chapterId:prose.id,version,at:new Date().toISOString(),sources,targets,reviews:{}}
  }
}

/** Derive review validity from actual card and prose versions, never a UI flag. */
export function preparationImpactReview(project,runtime,volume) {
  const impact=runtime.preparationImpacts?.[volume]
  // Ignore legacy impacts created by revising a chapter in this same volume.
  // The record may remain in runtime history, but it must not surface a
  // review gate for the volume that is currently being written.
  if(!impact||!preparationImpactBlocksVolume(runtime,volume))return null
  const sources=Object.entries(impact.sources??{[impact.chapterId]:{version:impact.version}}).sort(([a],[b])=>a.localeCompare(b)).map(([id,expected])=>{
    const source=runtime.prose?.find(prose=>prose.id===id)
    return {id,volume:source?.volume??expected.volume,number:source?.number??expected.number,version:source?.version??null,expectedVersion:expected.version,
      valid:!!source?.adopted&&!source.needsReview&&!source.sourceMissing&&source.version===expected.version}
  })
  const targets=impact.targets??targetsOf(project,volume)
  const gate=getProjectWorkflow(project,runtime).volumes.find(item=>item.id===volume)
  const required=phases.filter(phase=>Object.values(targets).some(target=>target.phase===phase))
  const stageReviews=required.map(phase=>{
    const cards=scopeCards(project,volume,phase).sort((a,b)=>a.id.localeCompare(b.id))
    const snapshot={impactVersion:impact.version,sources:sources.map(source=>[source.id,source.version,source.valid]),
      inputHash:gate?.phases[phase]?.inputHash??null,ready:gate?.phases[phase]?.complete===true,
      cards:cards.map(card=>[card.id,card.version??null,card.missing??false,card.status??null,card.needsReview??false,card.preparationDependencies??null])}
    const snapshotHash=versionOf(snapshot)
    const reviewed=impact.reviews?.[phase]?.snapshotHash===snapshotHash&&sources.every(source=>source.valid)
    return {phase,snapshotHash,reviewed,ready:snapshot.ready,blockingItems:{missing:gate?.phases[phase]?.missing??[],conflicts:gate?.phases[phase]?.conflicts??[],staleCardIds:gate?.phases[phase]?.staleCardIds??[]},cards:cards.map(card=>({id:card.id,title:card.title,type:card.type,version:card.version??null,missing:!!card.missing})),
      removed:Object.entries(targets).filter(([id,target])=>target.phase===phase&&!project.cards.some(card=>card.id===id)).map(([id,target])=>({id,title:target.title,type:target.type}))}
  })
  const snapshotHash=versionOf({impactVersion:impact.version,sources,stages:stageReviews.map(stage=>[stage.phase,stage.snapshotHash,stage.reviewed])})
  return {...impact,sources,stages:stageReviews,snapshotHash,canConfirm:sources.every(source=>source.valid)&&stageReviews.every(stage=>stage.ready&&stage.reviewed)}
}
