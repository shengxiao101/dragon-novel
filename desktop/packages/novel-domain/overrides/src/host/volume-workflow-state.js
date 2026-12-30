import { PREPARATION_BLUEPRINTS } from '../lib/preparation-blueprints.js'
import { canonicalJson } from '../lib/json.js'
import { sha256Text } from '../lib/hashing.js'
import {unitMemoryText,unitMemoryLength} from '../lib/unit-memory-text.js'
import {characterVolumeCoverage} from './character-volume-coverage.js'
import {responseRefusalCode} from '../runtime/model-failure.js'
export {unitMemoryText,unitMemoryLength}

export const WORKFLOW_PHASES = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6']
export const PHASE_TYPES = {P0:'direction', P1:'story', P2:'character', P3:'world', P4:'volume-outline', P5:'unit', P6:'chapter-collection'}
const usable = card => !card.missing && !!card.version && !!card.content?.trim() && !card.virtual && card.status !== 'draft'
const running = job => job.state === 'running'
const volumeOrder = volume => Number(volume.split('-')[1])

/**
 * A preparation impact is meaningful only when a revised source comes from
 * outside the volume it is attached to.  Older runtime files could contain an
 * impact created while revising the current volume; keep those records for
 * history, but do not let them lock the same volume again.
 */
export function preparationImpactBlocksVolume(runtime, volume) {
  const impact = runtime.preparationImpacts?.[volume]
  if (!impact) return false
  const prose = runtime.prose ?? []
  const entries = Object.entries(impact.sources ?? {})
  const sources = entries.length ? entries : impact.chapterId ? [[impact.chapterId, {version: impact.version}]] : []
  if (!sources.length) return true
  return sources.some(([id, expected = {}]) => {
    const actual = prose.find(item => item.id === id)
    const sourceVolume = expected.volume ?? actual?.volume
    // A malformed legacy record remains blocking rather than silently
    // allowing a possibly affected volume to continue.
    return !sourceVolume || sourceVolume !== volume
  })
}

export function workflowError(code, message, blockingItems = []) {
  return Object.assign(new Error(message), {code, blockingItems})
}

export function phaseCards(project, volume, phase) {
  return project.cards.filter(card => card.type === PHASE_TYPES[phase] &&
    (phase === 'P0' || phase === 'P1' ? card.scope === 'global' && !card.volume : phase === 'P3'
      ? !card.availableFrom || volumeOrder(card.availableFrom.volume) <= volumeOrder(volume)
      : card.volume === volume))
}

/** Hash only authoritative prerequisite cards, never job progress or wall-clock time. */
export function preparationDependencies(project, volume, phase) {
  const index=WORKFLOW_PHASES.indexOf(phase)
  const previous = WORKFLOW_PHASES.slice(0, index < 0 ? WORKFLOW_PHASES.length : index)
  const extraSettings=index>1||index<0?project.cards.filter(c=>c.type==='setting'&&(c.scope==='global'||c.volume===volume)&&
    (!c.availableFrom||volumeOrder(c.availableFrom.volume)<=volumeOrder(volume))):[]
  return Object.fromEntries([...previous.flatMap(p => phaseCards(project, volume, p)),...extraSettings].filter(usable)
    .sort((a,b) => a.id.localeCompare(b.id)).map(card => [card.id, card.version]))
}
export const preparationInputHash = (project, volume, phase) => sha256Text(canonicalJson(preparationDependencies(project, volume, phase)))

export function preparationCardStale(project,card,childStale=child=>preparationCardStale(project,child)) {
  if(card.needsReview || card.status === 'needs-review')return true
  if(card.type==='chapter-collection'&&!(Array.isArray(card.chapters)&&card.chapters.length)&&
    (card.chapterIds??[]).some(id=>{const child=project.cards.find(c=>c.id===id);return child?.type==='chapter'&&childStale(child)}))return true
  if(!card.preparationDependencies)return false
  const phase=WORKFLOW_PHASES.find(p=>PHASE_TYPES[p]===card.type)??(card.type==='chapter'?'P6':null)
  if(!phase)return false
  const volume=card.preparationVolume??card.volume??project.volumes[0]?.id
  // Comparing the complete set catches new prerequisites as well as edits/deletions.
  return canonicalJson(card.preparationDependencies)!==canonicalJson(preparationDependencies(project,volume,phase))
}

// Request-scoped only. An ambiguous chapter must never validate a memory.
export function indexUniqueChapters(prose) {
  const volumes = new Map()
  for (const p of prose) {
    if (!volumes.has(p.volume)) volumes.set(p.volume, new Map())
    const chapters = volumes.get(p.volume)
    chapters.set(p.number, chapters.has(p.number) ? null : p)
  }
  return volumes
}

export function validateUnitMemory(card, prose, chapterIndex) {
  // Read projections normalize the current schema, but old projects can still
  // expose camelCase/frontmatter aliases.  Accept those aliases here too so a
  // valid formal memory is not silently dropped before prompt assembly.
  const status=card?.status??card?.memory_status
  const sourceChapterIds=card?.sourceChapterIds??card?.source_chapter_ids
  const sourceVersions=card?.sourceVersions??card?.source_versions
  const number=Number(card?.number??card?.unit??card?.unit_number)
  const normalized={...card,status,number}
  if (!usable(normalized) || status !== 'formal' || unitMemoryLength(normalized) > 1000) return false
  const first = (number - 1) * 15 + 1
  const chapters = (chapterIndex ?? indexUniqueChapters(prose)).get(card.volume)
  return Number.isInteger(number) && Array.isArray(sourceChapterIds) && sourceChapterIds.length === 15 &&
    new Set(sourceChapterIds).size === 15 && Array.from({length:15}, (_,i) => {
      const p = chapters?.get(first+i)
      return p?.adopted && !p.needsReview && !p.sourceMissing && !responseRefusalCode(p.text) && sourceChapterIds.includes(p.id) && sourceVersions?.[p.id] === p.version
    }).every(Boolean)
}

/** Derived state is never trusted from persisted status flags. */
export function getProjectWorkflow(project, runtime = {}) {
  const jobs = runtime.jobs ?? [], prose = runtime.prose ?? []
  const chapterIndex = indexUniqueChapters(prose)
  const idCounts=new Map()
  for(const card of project.cards)idCounts.set(card.id,(idCounts.get(card.id)??0)+1)
  // Ambiguous identities cannot silently resolve to the last indexed file.
  const cardById = new Map(project.cards.filter(c=>idCounts.get(c.id)===1).map(c => [c.id,c]))
  const staleCache=new WeakMap(),stale=card=>{if(!staleCache.has(card))staleCache.set(card,preparationCardStale(project,card,stale));return staleCache.get(card)}
  const scaleReady = project.scale?.locked === true && project.scale?.volumeCount === project.volumes.length &&
    project.volumes.every(v => Number.isInteger(v.chapterCount) && v.chapterCount >= 15 && v.chapterCount <= 1995 && v.chapterCount % 15 === 0 &&
      project.scale.volumes?.some(s => s.id === v.id && s.chapterCount === v.chapterCount))
  const volumes = []
  for (const v of [...project.volumes].sort((a,b) => volumeOrder(a.id)-volumeOrder(b.id))) {
    const previous = volumes.at(-1)
    const unlocked = scaleReady && (!previous || previous.proseStatus === 'complete')
    const blockingItems = []
    if (!scaleReady) blockingItems.push({code:'SCALE_NOT_LOCKED',message:'请先确认并锁定作品规模'})
    if (previous && previous.proseStatus !== 'complete') blockingItems.push({code:'VOLUME_LOCKED',volume:previous.id,message:'前一卷正文尚未完成或准备资料需要复核'})
    const phases = {}
    let priorComplete = true
    for (const phase of WORKFLOW_PHASES) {
      if (previous && ['P0','P1'].includes(phase)) continue
      const openEnded=['P2','P3'].includes(phase)
      const cards = phaseCards(project,v.id,phase), good = cards.filter(c => usable(c) && (openEnded || !stale(c)))
      const activeJobs = jobs.filter(j => j.kind === 'preparation' && j.phase === phase && (['P0','P1'].includes(phase) || j.volume === v.id) && running(j))
        .concat(phase==='P2'?(runtime.characterWorkflow?.jobs??[]).filter(job=>job.volume===v.id&&['inherit','form'].includes(job.kind)&&['pending','running'].includes(job.state)):[])
      const missing = [], conflicts=[], units = v.chapterCount / 15
      for(const card of cards.filter(usable))if(!card.id||idCounts.get(card.id)!==1)conflicts.push({code:'DUPLICATE_CARD_ID',cardId:card.id??null,title:card.title??''})
      let complete,validUnitCount=0,characterCoverage
      if (PREPARATION_BLUEPRINTS[phase]) {
        const slots = PREPARATION_BLUEPRINTS[phase].slots
        for (const slot of slots) {
          const matches=good.filter(c => c.blueprintSlot === slot.id)
          if(matches.length !== 1)missing.push(slot.id)
          if(matches.length>1)conflicts.push({code:'DUPLICATE_PURPOSE',slot:slot.id,cardIds:matches.map(c=>c.id)})
        }
        complete = missing.length === 0
      } else if (['P2','P3'].includes(phase)) {
        const receipt = project.phaseCompletions?.[`${v.id}:${phase}`]
        // Saved authoritative cards complete these open-ended stages. A
        // receipt is required only when the author deliberately saves none.
        // The shared stale/conflict/activity checks below still apply.
        complete = good.length > 0 || !!receipt && receipt.skipped === true &&
          good.length === 0
        if (!complete) missing.push('saved-card-or-skip')
        if (phase === 'P2') {
          characterCoverage = characterVolumeCoverage(project,runtime,v.id)
          // Missing/stale inheritance is advisory. Ambiguous duplicate identities
          // still cannot silently select one authoritative character profile.
          const identities=new Map()
          for(const card of cards.filter(usable))if(card.characterId){const list=identities.get(card.characterId)??[];list.push(card.id);identities.set(card.characterId,list)}
          for(const [characterId,cardIds] of identities)if(cardIds.length>1)conflicts.push({code:'CHARACTER_CARD_DUPLICATE',characterId,cardIds})
        }
      } else if (phase === 'P4') {
        complete = good.length === 1
        if (!complete) missing.push('volume-outline')
        if(good.length>1)conflicts.push({code:'DUPLICATE_OUTLINE',cardIds:good.map(c=>c.id)})
      } else {
        for(const card of cards.filter(usable))if(!Number.isInteger(card.number)||card.number<1||card.number>units)conflicts.push({code:'UNIT_OUT_OF_RANGE',cardId:card.id,number:card.number??null})
        for (let number = 1; number <= units; number++) {
          const matches = good.filter(c => c.number === number)
          if(matches.length>1)conflicts.push({code:'DUPLICATE_UNIT',number,cardIds:matches.map(c=>c.id)})
          if (matches.length !== 1) {missing.push(number); continue}
          if (phase === 'P6') {
            const collection=matches[0],start=(number-1)*15+1
            const embedded=Array.isArray(collection.chapters)&&collection.chapters.length
              ?collection.chapters
              :(collection.chapterIds??[]).map(id=>cardById.get(id)).filter(Boolean)
            const validEmbedded=embedded.length===15&&new Set(embedded.map(c=>c?.number)).size===15&&
              Array.from({length:15},(_,i)=>embedded.some(c=>c?.number===start+i&&String(c.title??'').trim()&&String(c.content??'').trim())).every(Boolean)
            if(!validEmbedded) {missing.push(number);continue}
          }
          validUnitCount++
        }
        complete = Number.isInteger(units) && missing.length === 0
      }
      // Character cards are useful while shaping the premise, and imported
      // Tavern cards must be available from the start of a new work.  Let P2
      // generation/editing begin as soon as the volume itself is unlocked,
      // while keeping phase completion and every downstream stage sequential.
      const completionAllowed = unlocked && priorComplete
      // P2 remains available to the standalone Characters screen for early
      // manual/imported cards, but the preparation-stage navigator must stay
      // sequential. Keep `allowed` for the early character API compatibility
      // and expose the stricter navigation gate separately for the UI.
      const allowed = completionAllowed || (phase === 'P2' && unlocked)
      const navigationAllowed = completionAllowed
      const hasStale = !openEnded && cards.some(c => usable(c) && stale(c))
      complete=complete&&conflicts.length===0
      if(conflicts.length)blockingItems.push({code:'PREPARATION_CONFLICT',phase,message:`${phase}保存资料存在重复身份或范围冲突`,conflicts})
      const status = !allowed ? 'locked' : activeJobs.length ? 'generating' : hasStale||conflicts.length ? 'needs-review' : complete ? 'complete' : good.length ? 'partial-saved' : 'available'
      const savedCount=PREPARATION_BLUEPRINTS[phase]?PREPARATION_BLUEPRINTS[phase].slots.filter(slot=>good.filter(c=>c.blueprintSlot===slot.id).length===1).length:['P5','P6'].includes(phase)?validUnitCount:good.length
      phases[phase] = {phase,status,allowed,navigationAllowed,completionAllowed,complete:complete && !hasStale && !activeJobs.length, savedCount,expectedCount:PREPARATION_BLUEPRINTS[phase]?.slots.length ?? (phase === 'P4' ? 1 : ['P5','P6'].includes(phase) ? units : null), missing,
        conflicts,...(characterCoverage?{characterCoverage}:{}),inputHash:preparationInputHash(project,v.id,phase),staleCardIds:cards.filter(c=>usable(c)&&stale(c)).map(c=>c.id)}
      priorComplete = priorComplete && complete && !hasStale && !activeJobs.length
    }
    const preparationImpact = preparationImpactBlocksVolume(runtime, v.id)
    const preparationComplete = unlocked && priorComplete && !preparationImpact
    if (preparationImpact) blockingItems.push({code:'STALE_SOURCE',message:'前文已修订，请复核本卷准备资料'})
    const missingChapters = [], chapterCounts = new Map()
    for (const p of prose) {
      if (p.volume !== v.id || !Number.isInteger(p.number) || p.number < 1 || p.number > v.chapterCount ||
          !p.adopted || p.needsReview || p.sourceMissing || responseRefusalCode(p.text)) continue
      chapterCounts.set(p.number, (chapterCounts.get(p.number) ?? 0) + 1)
    }
    for (let number = 1; number <= v.chapterCount; number++) {
      if (chapterCounts.get(number) !== 1) missingChapters.push(number)
    }
    const proseConflicts=prose.filter(p=>p.volume===v.id&&p.adopted&&(!Number.isInteger(p.number)||p.number<1||p.number>v.chapterCount))
      .map(p=>({code:'CHAPTER_OUT_OF_RANGE',chapterId:p.id,number:p.number??null}))
    if(proseConflicts.length)blockingItems.push({code:'PROSE_CONFLICT',message:'正式正文存在超出作品规模的章号',conflicts:proseConflicts})
    const missingMemories = []
    for (let number = 1; number <= v.chapterCount/15; number++) {
      const memories = project.cards.filter(c => c.type === 'unit-memory' && c.volume === v.id && c.number === number && validateUnitMemory(c,prose,chapterIndex))
      if (memories.length !== 1) missingMemories.push(number)
    }
    const unfinishedTransactions = (runtime.transactions ?? []).some(t => t.prose?.volume === v.id && t.status !== 'completed')
    const complete = preparationComplete && !missingChapters.length && !proseConflicts.length && !unfinishedTransactions && !jobs.some(j => j.kind==='prose' && j.volume === v.id && running(j))
    const memoryStatus=!missingMemories.length?'complete':missingMemories.length===v.chapterCount/15?'missing':'partial'
    volumes.push({id:v.id,unlocked,preparationComplete,creationStatus:unlocked ? preparationComplete ? 'complete' : 'available' : 'locked',
      proseStatus:complete ? 'complete' : preparationComplete ? 'available' : 'locked',memoryStatus,phases,blockingItems,missingChapters,missingMemories,proseConflicts})
  }
  const first = volumes[0]
  return {schemaVersion:3,scaleReady,volumes,globalPreparation:{P0:first?.phases.P0 ?? null,P1:first?.phases.P1 ?? null}}
}

export function getVolumeWorkflow(project,runtime,volume) {
  const result = getProjectWorkflow(project,runtime).volumes.find(v => v.id === volume)
  if (!result) throw workflowError('VOLUME_NOT_FOUND','卷不存在')
  return result
}
export function assertPreparationAllowed(project,runtime,{volume,phase}) {
  const overview = getProjectWorkflow(project,runtime), v = overview.volumes.find(v => v.id === volume)
  if (!overview.scaleReady) throw workflowError('SCALE_NOT_LOCKED','请先确认并锁定作品规模')
  if (!v) throw workflowError('VOLUME_NOT_FOUND','卷不存在')
  if (!v.unlocked) throw workflowError('VOLUME_LOCKED','前一卷尚未完成，当前卷创作未解锁',v.blockingItems)
  if (!v.phases[phase]?.allowed) throw workflowError('PHASE_LOCKED','请先保存并完成前一准备阶段',Object.values(v.phases).filter(p => !p.complete && p.phase < phase).map(p => ({phase:p.phase,missing:p.missing,conflicts:p.conflicts})))
  return v.phases[phase]
}
export function assertProseAllowed(project,runtime,{volume}) {
  const v = getVolumeWorkflow(project,runtime,volume)
  if (!v.preparationComplete) throw workflowError('PROSE_LOCKED','本卷创作准备尚未完成，请先保存P0–P6准备卡',v.blockingItems.concat(Object.values(v.phases).filter(p => !p.complete).map(p => ({phase:p.phase,missing:p.missing}))))
  return v
}
