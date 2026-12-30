import {planningCardExclusion} from '../../../../novel-contracts/context-planning-scope.mjs'
import {readWorkflowJson} from './workflow-v2-json.js'
import {existsSync,readFileSync} from 'node:fs'
import {createWorkflowStore} from './workflow-v2-store.js'
import {PREPARATION_BLUEPRINTS,blueprintForType} from '../lib/preparation-blueprints.js'
import {WORKFLOW_PHASES,validateUnitMemory,workflowError} from './volume-workflow-state.js'
import {sha256Text} from '../lib/hashing.js'
import {responseRefusalCode} from '../runtime/model-failure.js'
import {CREATION_ORIGIN_CARD_ID} from '../lib/creation-origin.js'
import {characterText} from './character-schema.js'
import {profilePhase, profileUsesMemoryWindow, profileUsesProseWindow, resolveContextProfile} from './unified-context-profile.js'
import { projectBlueprintCard } from './blueprint-projections.js'
import {memoryPrecedesTarget} from './unit-memory-scope.js'

export function orderedUnits(volumes) {
  return [...volumes].sort((a,b)=>Number(a.id.split('-')[1])-Number(b.id.split('-')[1])).flatMap(v=>
    Array.from({length:Math.ceil(v.chapterCount/15)},(_,i)=>({volume:v.id,number:i+1,start:i*15+1,end:Math.min((i+1)*15,v.chapterCount)})))
}
const cardReady=c=>!c.missing&&!c.virtual&&!!c.version&&!!c.content?.trim()&&c.status!=='draft'&&(['character','world'].includes(c.type)||!c.needsReview&&c.status!=='needs-review')
const stableCardOrder=(a,b)=>a.type.localeCompare(b.type)||Number(a.number??0)-Number(b.number??0)||a.id.localeCompare(b.id)
const entry=(c,{compact=false}={})=>{
  const projection=c.blueprintSlot?projectBlueprintCard(c):null
  return {id:c.id,version:c.version,title:c.title,content:c.type==='character'?characterText(c):compact&&projection?projection.stableSummary:c.content,type:c.type,volume:c.volume,number:c.number,
    ...(projection?projection:{}),...(c.characterId?{characterId:c.characterId}:{})}
}
const memoryEntry=c=>({...entry({...c,number:Number(c.number??c.unit??c.unit_number)}),sourceChapterIds:c.sourceChapterIds??c.source_chapter_ids,sourceVersions:c.sourceVersions??c.source_versions})

/** This collector is shared by every textual task; scope comes from the task, not UI state. */
export function collectContextSources(input,{project,runtime}={}) {
  const profile=resolveContextProfile(input)
  if(profile==='projectless')return {global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],warnings:[],
    excluded:[],position:{volume:null,chapter:null,unit:null,index:-1},sourceSnapshot:{projectScale:null}}
  const store=project?null:createWorkflowStore(input.root)
  project??=store.read()
  if(input.kind==='portrait-prompt' && input.characterReference?.state)runtime={prose:[],jobs:[]}
  if(!runtime){const file=store.path('.novel-workshop/workflow-v2/runtime.json');runtime=readWorkflowJson(input.root,{prose:[],jobs:[]})}
  const rejectedProse=(runtime.prose??[]).filter(p=>p.adopted&&responseRefusalCode(p.text))
  const prose=(runtime.prose??[]).filter(p=>p.adopted&&p.text?.trim()&&!p.needsReview&&!p.sourceMissing&&!responseRefusalCode(p.text)&&(!store||p.sourcePath&&existsSync(store.path(p.sourcePath))&&sha256Text(readFileSync(store.path(p.sourcePath),'utf8'))===p.fileHash))
  const kind=input.kind??'prose',phase=profilePhase(input,profile)
  const compactGlobal = profile !== 'preparation' && profile !== 'authoring'
  if(phase&&!WORKFLOW_PHASES.includes(phase)||input.contextProfile==='preparation'&&!phase)throw workflowError('CONTEXT_PROFILE_INVALID','准备资料范围必须指定P0–P6阶段')
  const volume=input.volume??project.volumes[0]?.id
  // Preparation describes a volume before it begins, independent of a selected
  // chapter or the P6 worker's unit number. Task targeting remains in block ⑪.
  const memoryUnit=kind==='unit-memory'?Number(input.unit??Math.ceil(Number(input.number??15)/15)):null
  // A memory task is scoped to the first chapter of its target unit. The
  // request may carry the last chapter number for legacy callers, so derive
  // the coordinate from the explicit unit instead of trusting `number`.
  const number=phase?1:kind==='unit-memory'?(memoryUnit-1)*15+1:Number(input.number??input.chapter??1),unit=phase?1:memoryUnit??Number(input.unit??input.unitNumbers?.[0]??Math.ceil(number/15))
  const selectedVolume=project.volumes.find(v=>v.id===volume)
  if(!selectedVolume)throw workflowError('VOLUME_NOT_FOUND','上下文目标卷不存在')
  if(!Number.isInteger(number)||number<1||number>selectedVolume.chapterCount||!Number.isInteger(unit)||unit!==Math.ceil(number/15))throw workflowError('CONTEXT_TARGET_INVALID','上下文目标章和单元必须在本卷范围内且相互一致')
  const units=orderedUnits(project.volumes),index=units.findIndex(u=>u.volume===volume&&u.number===unit)
  const current=units[index]
  const before=p=>Number(p.volume.split('-')[1])<Number(volume.split('-')[1])||p.volume===volume&&p.number<number
  // Only adopted, source-valid prose participates in formal context. A
  // rejected candidate or an unadopted branch must first be committed through
  // the normal adoption flow before it can affect memories, history, or facts.
  const effectiveProse=prose
  const result={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],branchProse:[],warnings:[],excluded:[]}
  // The frozen visual reference is already part of the task. Do not duplicate it
  // with narrative plans, other characters or the character's full story record.
  if (kind==='portrait-prompt' && input.characterReference?.state)
    return {...result,profile,position:{volume,chapter:number,unit,index},sourceSnapshot:{projectScale:project.scale??null}}
  for(const p of rejectedProse)result.excluded.push({id:p.id,volume:p.volume,number:p.number,reason:'model-refusal',blockId:'current-unit-prose'})
  // Formal memory cards are normally indexed in project.cards.  A few
  // migrated/split runtimes expose them through a dedicated memories list;
  // merge that projection by identity so the prompt boundary does not depend
  // on which storage reader supplied the snapshot.
  const memoryCandidates=[...(Array.isArray(project.cards)?project.cards:[]),
    ...(Array.isArray(project.memories)?project.memories:[]),
    ...(Array.isArray(runtime.memories)?runtime.memories:[])].filter(c=>c?.type==='unit-memory')
  const memoryById=new Map()
  for(const card of memoryCandidates)if(typeof card.id==='string'&&!memoryById.has(card.id))memoryById.set(card.id,card)
  const memoryCards=[...memoryById.values()]
  const cards=(Array.isArray(project.cards)?project.cards:[]).filter(cardReady)
  // Independent authoring generation is a request for fresh candidates. The
  // current phase's accepted target cards are outputs of that same phase and
  // therefore must not be fed back as if they were upstream reference
  // material. Keep cards from earlier phases available so later phases can
  // still build on confirmed decisions.
  // The active phase's accepted cards are supplied through its explicit task
  // contract when polishing. They must not also enter the shared reference
  // context, which would duplicate the target and make its role ambiguous.
  const independentPreparation=input.kind==='preparation'
  const independentAuthoring=input.kind==='authoring'&&input.mode==='generate'
  // P0/P1 define the whole book. Volume-specific plans and current character
  // snapshots belong to later, volume-scoped preparation and must not leak
  // into these global planning prompts just because the UI has a volume selected.
  const globalPreparation=independentPreparation&&['P0','P1'].includes(phase)
  const currentAuthoringSlots=(independentPreparation||independentAuthoring)&&typeof phase==='string'
    ? new Set((PREPARATION_BLUEPRINTS[input.phase]?.slots??[]).map(slot=>slot.id))
    : new Set()
  const idCounts=new Map()
  for(const c of project.cards)idCounts.set(c.id,(idCounts.get(c.id)??0)+1)
  for(const c of cards){
    if(c.type==='unit-memory'||c.type==='chapter')continue
    const blockId=['direction','story','setting'].includes(c.type)&&c.scope==='global'?'global-settings':c.type==='world'?'work-world':'current-volume'
    if(idCounts.get(c.id)!==1){result.excluded.push({id:c.id,reason:'ambiguous-card-identity',blockId});continue}
    if(globalPreparation&&(c.volume||c.scope==='volume'||c.type==='character')){result.excluded.push({id:c.id,reason:'global-preparation-excludes-volume-state',blockId});continue}
    const isCurrentPreparationTarget=independentPreparation&&(
      phase==='P4'&&c.volume===volume&&['volume-outline','unit','chapter-collection'].includes(c.type)||
      // P5 creates the complete set of unit plans in one phase request, so no
      // unit plan (including later units) is an input to that request.
      phase==='P5'&&c.volume===volume&&['unit','chapter-collection'].includes(c.type)||
      phase==='P6'&&c.type==='chapter-collection'&&c.volume===volume&&Number(c.number)===unit
    )
    if(isCurrentPreparationTarget){result.excluded.push({id:c.id,reason:'independent-preparation-target',blockId});continue}
    if(currentAuthoringSlots.size>0&&currentAuthoringSlots.has(c.blueprintSlot)){
      result.excluded.push({id:c.id,reason:'independent-authoring-target',blockId})
      continue
    }
    const blueprint=blueprintForType(c.type)
    if(blueprint&&!blueprint.slots.some(s=>s.id===c.blueprintSlot)){
      result.excluded.push({id:c.id,reason:'unassigned-purpose',blockId});continue
    }
    // A saved character card is usable context as soon as it belongs to the
    // target volume.  This also covers Tavern imports: after conversion they
    // are ordinary project character cards and must follow the same policy.
    // Character cards have their own effective point. Using only the generic
    // card field would make a role introduced in chapter 8 appear in chapter
    // 1 on both the creation and正文 screens.
    const availableFrom=c.type==='character'
      ? (c.character?.effectiveFrom??c.availableFrom??{volume:c.volume,number:1})
      : (c.availableFrom??(c.type==='world'&&c.volume?{volume:c.volume,number:1}:null))
    if(availableFrom&&(Number(availableFrom.volume.split('-')[1])>Number(volume.split('-')[1])||availableFrom.volume===volume&&availableFrom.number>number)){result.excluded.push({id:c.id,reason:'not-yet-effective',blockId});continue}
    const planningExclusion=planningCardExclusion(c,{profile,volume,unit})
    if(planningExclusion){result.excluded.push({id:c.id,reason:planningExclusion,blockId});continue}
    if(['direction','story','setting'].includes(c.type)&&c.scope==='global'&&!c.volume)result.global.push(entry(c,{compact:compactGlobal}))
    else if(c.type==='world')result.world.push(entry(c))
    else if(c.volume===volume&&c.type==='character'){
      if(profile==='character'||profile==='portrait') {
        const targetId=input.characterCardId??input.characterId
        if(targetId&&(c.id!==targetId&&c.characterId!==targetId)) continue
      }
      result.volume.push(entry(c))
    }
    else if(c.volume===volume&&['volume-outline','unit','chapter-collection'].includes(c.type)){
      if(profile==='character'||profile==='portrait') {
        const targetId=input.characterCardId??input.characterId
        if(c.type!=='character'||targetId&&(c.id!==targetId&&c.characterId!==targetId)) continue
      }
      // A collection is one formal source. Its embedded chapter plans must
      // travel with its summary, without creating a second source per chapter.
      const source=entry(c)
      if(c.type==='chapter-collection') {
        const chapters=Array.isArray(c.chapters)&&c.chapters.length?c.chapters:
          (c.chapterIds??[]).map(id=>project.cards.find(child=>child.id===id&&child.type==='chapter'&&cardReady(child))).filter(Boolean)
        const summary=c.unitSummary??String(c.content??'').split(/\r?\n\r?\n(?=## 第\d+章 ·)/)[0]
        source.content=[summary,...[...chapters].sort((a,b)=>a.number-b.number).map(chapter=>`## 第${chapter.number}章 · ${chapter.title}\n\n${chapter.content}`)].filter(Boolean).join('\n\n')
      }
      result.volume.push(source)
    }
  }
  const slotOrder=Object.values(PREPARATION_BLUEPRINTS).flatMap(b=>b.slots.map(s=>s.id))
  const originalById=new Map(cards.map(c=>[c.id,c]))
  const slotIndex=new Map()
  for(const [index,id]of slotOrder.entries())if(!slotIndex.has(id))slotIndex.set(id,index)
  result.global.sort((a,b)=>{
    if(a.id===CREATION_ORIGIN_CARD_ID||b.id===CREATION_ORIGIN_CARD_ID)return a.id===CREATION_ORIGIN_CARD_ID?-1:1
    const ai=slotIndex.get(originalById.get(a.id)?.blueprintSlot)??-1,bi=slotIndex.get(originalById.get(b.id)?.blueprintSlot)??-1
    return (ai<0?99:ai)-(bi<0?99:bi)||stableCardOrder(a,b)
  })
  result.world.sort(stableCardOrder)
  const order={'character':0,'volume-outline':1,'unit':2,'chapter-collection':3}
  result.volume.sort((a,b)=>order[a.type]-order[b.type]||stableCardOrder(a,b))
  const includeProseWindow=profileUsesProseWindow(profile,input)
  if(profileUsesMemoryWindow(profile,input)&&index>=0){
    // A completed memory can still describe the chapter being rewritten or
    // its future. Only strictly preceding units belong to formal history.
    for(const card of memoryCards)if(!memoryPrecedesTarget(card,{volume,unit}))result.excluded.push({id:card.id,volume:card.volume,unit:Number(card.number??card.unit??card.unit_number),blockId:'completed-unit-memories',reason:'memory-not-before-target-unit'})
    for(const u of units.slice(0,index)){
      const memories=memoryCards.filter(c=>cardReady(c)&&c.volume===u.volume&&Number(c.number??c.unit??c.unit_number)===u.number)
      const candidates=memories.filter(c=>validateUnitMemory(c,effectiveProse))
      for(const card of memories)if(validateUnitMemory(card,prose)&&!validateUnitMemory(card,effectiveProse))result.excluded.push({id:card.id,blockId:'completed-unit-memories',reason:'memory-branch-source-changed'})
      if(candidates.length===1)result.memories.push(memoryEntry(candidates[0]))
      else {
        if(candidates.length>1)result.excluded.push({id:null,blockId:'completed-unit-memories',volume:u.volume,unit:u.number,reason:'duplicate-valid-unit-memory',cardIds:candidates.map(c=>c.id)})
        else if(memories.length)for(const card of memories)if(!validateUnitMemory(card,effectiveProse))result.excluded.push({id:card.id,blockId:'completed-unit-memories',reason:'invalid-unit-memory',volume:u.volume,unit:u.number})
        if(effectiveProse.filter(p=>p.volume===u.volume&&p.number>=u.start&&p.number<=u.end).length===15)result.warnings.push({code:'CONTEXT_GAP',volume:u.volume,unit:u.number,message:'已完成单元缺少与本次来源一致的有效记忆卡'})
      }
    }
    const proseWindow=units.slice(Math.max(0,index-2),index)
    if (includeProseWindow) {
      result.previousProse=prose.filter(p=>proseWindow.some(u=>p.volume===u.volume&&p.number>=u.start&&p.number<=u.end)&&before(p)).sort((a,b)=>Number(a.volume.split('-')[1])-Number(b.volume.split('-')[1])||a.number-b.number).map(p=>({...entry({...p,content:p.text,title:`${p.volume} 第${p.number}章`}),type:'prose'}))
      result.currentProse=prose.filter(p=>p.volume===volume&&p.number>=current.start&&p.number<number).sort((a,b)=>a.number-b.number).map(p=>({...entry({...p,content:p.text,title:`第${p.number}章`}),type:'prose'}))
    }
    if (includeProseWindow) {
      for(const u of [...proseWindow,{...current,end:number-1}]){
        const available=[...result.previousProse,...result.currentProse]
        const missing=[]
        for(let n=u.start;n<=u.end;n++)if(available.filter(p=>p.volume===u.volume&&p.number===n).length!==1)missing.push(n)
        if(missing.length)result.warnings.push({code:'CONTEXT_GAP',volume:u.volume,unit:u.number,missingChapters:missing,message:'完整正文窗口存在缺失、待复核或重复章号，未使用摘要或更早单元替换'})
      }
    }
  }
  // Character and portrait tasks deliberately omit prose windows. Their
  // source facts and role state arrive through the dynamic task material,
  // while the formal card scope above remains stable and auditable.
  if (!includeProseWindow && !profileUsesMemoryWindow(profile,input)) {
    result.memories=[]
    result.previousProse=[]
    result.currentProse=[]
  }
  return {...result,profile,position:{volume,chapter:number,unit,index},sourceSnapshot:{projectScale:project.scale??null}}
}
