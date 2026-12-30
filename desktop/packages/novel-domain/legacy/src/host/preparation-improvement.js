import {parseStructuredModelOutput} from './structured-model-output.js'
import {parsePreparationCandidates} from './workflow-v2-candidates.js'
import {PREPARATION_OUTPUT_TYPES} from './preparation-output-schema.js'
import {PREPARATION_BLUEPRINTS} from '../lib/preparation-blueprints.js'
import {inspectBlueprintBody,nonWhitespaceUnicodeLength} from '../lib/blueprint-contract.js'
import {allowsEmptyPlanningSection,inspectPlanningContent,planningMinimumChars,validatePlanningContent} from '../lib/planning-card-contract.js'

import {inspectCharacterCandidate} from './preparation-character-inspection.js'
import {blueprintFieldRanges,planningFieldRanges} from '../../../../novel-contracts/content-inspection.mjs'

const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const read=(text,combineResults)=>parseStructuredModelOutput(text,{label:'候选',matchesResult:value=>Array.isArray(value?.cards),combineResults,recoverTruncated:!!combineResults})
const keyFor=(card,index,options)=>options.blueprintVersion===1?`slot:${card.slot}`:['P5','P6'].includes(options.phase)?`unit:${card.number}`:card.key?`key:${card.key}`:typeof card.title==='string'&&card.title.trim()?`title:${card.title.trim()}`:`index:${index}`
const validChapterNumber=(chapter,unit)=>object(chapter)&&Number.isInteger(chapter.number)&&chapter.number>=(unit-1)*15+1&&chapter.number<=unit*15
const duplicateChapterNumbers=chapters=>new Set(chapters.map(chapter=>chapter.number)).size!==chapters.length

function headings(text,blueprint=false){
  const pattern=blueprint?/^#{2,3}[ \t]+([^\r\n]+?)[ \t]*\r?$/gmu:/^#{1,6}[ \t]*([^\r\n#]+?)[ \t]*#*[ \t]*\r?$/gmu
  const matches=[...text.matchAll(pattern)]
  return matches.map((match,index)=>({title:match[1].trim(),level:match[0].match(/^#+/u)[0].length,start:match.index,bodyStart:match.index+match[0].length,end:matches[index+1]?.index??text.length}))
}
function contentPlan(content,inspection,blueprint=false){
 const text=typeof content==='string'?content:''
 return {text,blueprint,fields:inspection.fields,missingSections:inspection.missingSections,minimum:inspection.minimum,short:inspection.length<inspection.minimum||inspection.issues.some(i=>i.code==='OPEN_DECISION_MISSING')}
}
function blueprintPlan(card,options){
 return contentPlan(card.content,inspectBlueprintBody(card.slot,card.content,{schemaVersion:options.blueprintSchemaVersion,status:['confirmed','planned','mixed','candidate','open'].includes(card.status)?card.status:'candidate'}),true)
}
function planningPlan(content,phase){
 const inspection=inspectPlanningContent(phase,content)
 if(phase==='P6')inspection.minimum=planningMinimumChars('P6_CHAPTER')
 return contentPlan(content,inspection)
}
function combineBlueprintFragments(results,options){
  const slots=PREPARATION_BLUEPRINTS[options.phase]?.slots.filter(slot=>!options.polishTargets||options.polishTargets.some(target=>target.slot===slot.id))
  if(!slots||results.some(result=>!result.cards.length||result.plots!==undefined&&(!Array.isArray(result.plots)||result.plots.length)))return null
  const cards=results.flatMap(result=>result.cards),seen=new Set(cards.map(card=>card?.slot))
  if(seen.size!==cards.length||[...seen].some(slot=>!slots.some(item=>item.id===slot)))return null
  return {cards,plots:[],discussion:results.map(result=>result.discussion).filter(value=>typeof value==='string'&&value.trim()).join('\n\n')}
}
function sourceResult(text,options){
  let source
  try{source=read(text,options.blueprintVersion===1?results=>combineBlueprintFragments(results,options):undefined)}catch{throw Error('原结果 JSON 无法解析，需先恢复候选结构')}
  if(!object(source)||!Array.isArray(source.cards))throw Error('原结果缺少 cards 数组，不能安全锁定完善词条')
  const result=structuredClone(source)
  // P6 checkpoints contain complete units plus raw replies for failed units.
  for(const [number,partial] of Object.entries(source.partialUnits??{})){
    if(result.cards.some(card=>card.number===Number(number)))continue
    if(!String(partial?.text??'').trim())continue
    let recovered
    try{recovered=read(partial.text)}catch{continue}
    if(!Array.isArray(recovered?.cards)||recovered.cards.length!==1||recovered.cards[0]?.number!==Number(number))continue
    const card=recovered.cards[0],chapters=Array.isArray(card.chapters)?card.chapters:[]
    if(chapters.some(chapter=>!validChapterNumber(chapter,card.number))||duplicateChapterNumbers(chapters))continue
    result.cards.push(card)
  }
  delete result.partialUnits
  return result
}
function validateOne(card,source,options){
  try{
    const parsed=parsePreparationCandidates(JSON.stringify({cards:[card],plots:options.planningVersion===1||options.blueprintVersion===1?[]:Array.isArray(source.plots)?source.plots.filter(object):[]}),{...options,count:1,polishTargets:options.blueprintVersion===1?[{slot:card.slot}]:undefined,unitNumbers:Number.isInteger(card.number)?[card.number]:undefined})
    if(parsed.cards.length!==1)return '词条未通过当前阶段身份与重复检查'
    return ''
  }catch(error){return error.message}
}
function cardPlan(card,index,source,options){
  const error=validateOne(card,source,options)
  const plan={key:keyFor(card,index,options),original:card,error,locked:!error,editable:[]}
  if(plan.locked)return plan
  if(typeof card.title!=='string'||!card.title.trim())plan.editable.push('title')
  if(['P5','P6'].includes(options.phase)&&!Number.isInteger(card.number))plan.editable.push('number')
  if(card.type!==undefined&&card.type!==PREPARATION_OUTPUT_TYPES[options.phase])plan.editable.push('type')
  if(options.blueprintVersion===1&&options.blueprintSchemaVersion>=2){
    plan.content=blueprintPlan(card,options)
    if(card.status==='confirmed')plan.editable.push('status')
    if(card.authority==='author')plan.editable.push('authority')
  }else if(options.planningSchemaVersion===1&&['P4','P5'].includes(options.phase)){
    plan.content=planningPlan(card.content,options.phase)
  }else if(options.phase==='P6'&&options.planningVersion===1){
    plan.summaryMutable=typeof card.content!=='string'||nonWhitespaceUnicodeLength(card.content)<(options.planningSchemaVersion===1?planningMinimumChars('P6_SUMMARY'):1)
    const chapters=Array.isArray(card.chapters)?card.chapters:[]
    if(chapters.some(chapter=>!validChapterNumber(chapter,card.number)))throw Error('章节编号缺失或越界，不能安全锁定完善词条')
    if(duplicateChapterNumbers(chapters))throw Error('章节编号重复，不能安全锁定完善词条')
    plan.chapters=chapters.map(chapter=>{
      let valid=typeof chapter.title==='string'&&!!chapter.title.trim()&&typeof chapter.content==='string'&&!!chapter.content.trim()
      if(valid&&options.planningSchemaVersion===1)try{validatePlanningContent('P6',chapter.content,{chapterNumber:chapter.number})}catch{valid=false}
      return {original:chapter,locked:valid,bodyMutable:typeof chapter.content!=='string'||!chapter.content.trim(),content:!valid&&options.planningSchemaVersion===1?planningPlan(chapter.content,'P6'):null}
    })
  }else if(options.phase==='P2'){
    plan.characterIssues=inspectCharacterCandidate(card,options)
    plan.stateFields=[...new Set(plan.characterIssues.filter(i=>i.path.startsWith('state.')).map(i=>i.path.slice(6)))]
    for(const issue of plan.characterIssues)if(!issue.path.startsWith('state.'))plan.editable.push(issue.path)
    if(typeof card.content!=='string'||!card.content.trim())plan.editable.push('content')
  }else{
    // Without a registered inner schema, the card body is the smallest
    // validated term. Other cards and usable metadata are still protected.
    if(typeof card.content!=='string'||!card.content.trim())plan.editable.push('content')
    if(options.phase==='P2')plan.editable.push('state')
    if(error.includes('来源证据'))plan.editable.push('evidence')
    if(error.includes('父节点')||error.includes('循环'))plan.editable.push('parent')
  }
  return plan
}
function applyProtected(plans, protectedItems = []) {
  const protectedSet = new Set(Array.isArray(protectedItems) ? protectedItems : [])
  for (const plan of plans) {
    if (protectedSet.has(`card:${plan.key}`)) plan.locked = true
    if (plan.content) for (const field of plan.content.fields) {
      if (protectedSet.has(`field:${plan.key}:${field.name}`)) field.valid = true
    }
    if (plan.stateFields) plan.stateFields = plan.stateFields.filter(name => !protectedSet.has(`state:${plan.key}:${name}`))
    if (plan.chapters) for (const chapter of plan.chapters) {
      const chapterKey = `${plan.key}:${chapter.original.number}`
      if (protectedSet.has(`chapter:${chapterKey}`)) chapter.locked = true
      if (chapter.content) for (const field of chapter.content.fields) {
        if (protectedSet.has(`chapter-field:${chapterKey}:${field.name}`)) field.valid = true
      }
    }
  }
  return plans
}

export function preparationImprovementProtection(text, options = {}) {
  const {plans}=planPreparationImprovement(text,options)
  const protectedItems = []
  for (const item of plans) {
    if (item.locked) protectedItems.push(`card:${item.key}`)
    for (const field of item.content?.fields ?? []) if (field.valid) protectedItems.push(`field:${item.key}:${field.name}`)
    if (object(item.original.state)) for (const field of Object.keys(item.original.state)) {
      if (!item.stateFields?.includes(field)) protectedItems.push(`state:${item.key}:${field}`)
    }
    for (const chapter of item.chapters ?? []) {
      const chapterKey = `${item.key}:${chapter.original.number}`
      if (chapter.locked) protectedItems.push(`chapter:${chapterKey}`)
      for (const field of chapter.content?.fields ?? []) if (field.valid) protectedItems.push(`chapter-field:${chapterKey}:${field.name}`)
    }
  }
  return protectedItems
}
export function planPreparationImprovement(text,options={}){
  const source=sourceResult(text,options)
  if(source.cards.some(card=>!object(card)))throw Error('候选词条身份无效，不能安全锁定完善词条')
  const titles=new Set(),duplicates=new Set()
  const titleKey=card=>typeof card.title==='string'?card.title.trim().toLocaleLowerCase():''
  for(const card of source.cards){const title=titleKey(card);if(title&&titles.has(title))duplicates.add(title);titles.add(title)}
  const plans=source.cards.map((card,index)=>{
    const plan=cardPlan(card,index,source,options)
    if(duplicates.has(titleKey(card))){plan.locked=false;plan.error=plan.error||'候选标题重复';plan.editable.push('title')}
    return plan
  })
  applyProtected(plans,options.protected)
  if(new Set(plans.map(plan=>plan.key)).size!==plans.length)throw Error('候选词条身份重复，不能安全锁定完善词条')
  const fixed=options.blueprintVersion===1?PREPARATION_BLUEPRINTS[options.phase]?.slots.filter(slot=>!options.polishTargets||options.polishTargets.some(target=>target.slot===slot.id)).map(slot=>`slot:${slot.id}`)
    :options.planningVersion===1&&['P5','P6'].includes(options.phase)?(options.unitNumbers??Array.from({length:options.count},(_,i)=>i+1)).map(number=>`unit:${number}`):null
  if(fixed&&plans.some(plan=>!fixed.includes(plan.key)))throw Error('候选用途或编号无效，不能安全锁定完善词条')
  const missing=(fixed??[]).filter(key=>!plans.some(plan=>plan.key===key))
  const targets=plans.filter(plan=>!plan.locked).map(plan=>({target:plan.key,reason:plan.error,fields:plan.content?.fields.filter(field=>!field.valid).map(field=>({name:field.name,minimum:field.required})),missingSections:plan.content?.missingSections,allowSupplement:plan.content?.short,editable:plan.editable,
    ...(plan.stateFields?{stateFields:plan.stateFields}:{}),...(plan.chapters?{summary:plan.summaryMutable,chapters:plan.chapters.filter(chapter=>!chapter.locked).map(chapter=>({number:chapter.original.number,title:typeof chapter.original.title!=='string'||!chapter.original.title.trim(),fields:chapter.content?.fields.filter(field=>!field.valid).map(field=>({name:field.name,minimum:field.required}))})),missingChapters:Array.from({length:15},(_,i)=>(plan.original.number-1)*15+i+1).filter(number=>!plan.chapters.some(chapter=>chapter.original.number===number))}:{})}))
  if(!fixed&&!plans.length&&options.phase!=='P2')targets.push({target:'cards:missing',missing:true})
  const plotsMutable=source.plots!==undefined&&(!Array.isArray(source.plots)||source.plots.some(plot=>!object(plot)))||(options.planningVersion===1||options.blueprintVersion===1)&&Array.isArray(source.plots)&&source.plots.length>0
  if(plotsMutable)targets.push({target:'plots',reason:'情节列表不符合当前阶段格式'})
  const actionable=targets.filter(t=>t.missing||t.target==='plots'||t.fields?.length||t.missingSections?.length||t.allowSupplement||t.editable?.length||t.stateFields?.length||t.summary||t.missingChapters?.length||t.chapters?.some(c=>c.title||c.fields?.length||!c.fields))
  return {source,plans,fixed,missing,plotsMutable,targets:[...actionable,...missing.map(target=>({target,missing:true}))],locked:plans.filter(plan=>plan.locked).map(plan=>plan.key)}
}

export function planPreparationReview(text,options={}){
  if(!text?.trim())return null
  let plan
  try{plan=planPreparationImprovement(text,options)}catch{return {recover:true,targets:[],locked:[]}}
  if(plan.targets.length)return {...plan,recover:false}
  try{parsePreparationCandidates(text,options)}catch{return {...plan,recover:true}}
  return null
}

function mergeContent(plan,reply,supplement){
  if(!plan)return reply
  const text=plan.text,replacement=typeof reply==='string'?reply:''
  const entries=headings(replacement,plan.blueprint),edits=[],added=[]
  for(const field of plan.fields.filter(field=>!field.valid)){
    const entry=(plan.blueprint?blueprintFieldRanges(replacement,field.name):planningFieldRanges(replacement).filter(item=>item.title===field.name))[0]
    if(!entry)continue
    const body=replacement.slice(entry.bodyStart,entry.end)
    // A partial repair may remain short, but must never make this defect worse.
    const length=nonWhitespaceUnicodeLength(body),valid=length>=field.required||!plan.blueprint&&allowsEmptyPlanningSection(field.name,body)
    if(!valid&&field.entries.length&&length<nonWhitespaceUnicodeLength(text.slice(field.entries[0].bodyStart,field.entries[0].end)))continue
    if(field.entries.length){
      edits.push({start:field.entries[0].bodyStart,end:field.entries[0].end,text:body+(field.entries[0].end<text.length&&!/[\r\n]$/u.test(body)?'\n':'')})
      for(const duplicate of field.entries.slice(1))edits.push({start:duplicate.start,end:duplicate.end,text:''})
    }else added.push(`### ${field.name}${body}`)
  }
  // Every untouched byte, including unknown author-defined terms, stays put.
  let merged=text
  for(const edit of edits.sort((left,right)=>right.start-left.start))merged=merged.slice(0,edit.start)+edit.text+merged.slice(edit.end)
  for(const section of plan.missingSections){
    const entry=entries.find(item=>item.level===2&&item.title===section)
    merged+=`\n\n## ${section}${entry?replacement.slice(entry.bodyStart,entry.end):'\n'}`
  }
  if(added.length){
    const current=headings(merged,true),parent=plan.blueprint?current.find(entry=>entry.level===2&&entry.title==='结构化登记'):null
    const at=parent?current.find(entry=>entry.level===2&&entry.start>parent.start)?.start??merged.length:merged.length
    merged=merged.slice(0,at)+'\n\n'+added.join('\n\n')+'\n\n'+merged.slice(at)
  }
  if(plan.short&&typeof supplement==='string'&&supplement.trim())merged+=`\n\n### 修复补充\n${supplement}`
  return merged
}
function mergeCard(plan,reply,options){
  if(plan.locked||!reply)return structuredClone(plan.original)
  const card=structuredClone(plan.original)
  for(const name of plan.editable)if(Object.hasOwn(reply,name))card[name]=reply[name]
  if(plan.content)card.content=mergeContent(plan.content,reply.content,reply.repairSupplement)
  if(plan.stateFields&&object(reply.state)){
    card.state={...card.state}
    for(const field of plan.stateFields)if(Object.hasOwn(reply.state,field))card.state[field]=reply.state[field]
  }
  if(plan.chapters){
    if(plan.summaryMutable&&typeof reply.content==='string')card.content=reply.content
    const supplied=Array.isArray(reply.chapters)?reply.chapters:[]
    if(supplied.some(chapter=>!validChapterNumber(chapter,card.number)))throw Error('修复结果的章节编号必须是本单元内的整数')
    if(new Set(supplied.map(chapter=>chapter.number)).size!==supplied.length)throw Error('修复结果的章节编号重复')
    card.chapters=plan.chapters.map(chapter=>{
      const patch=supplied.find(item=>item.number===chapter.original.number)
      if(chapter.locked||!patch)return structuredClone(chapter.original)
      return {...chapter.original,...((typeof chapter.original.title!=='string'||!chapter.original.title.trim())&&typeof patch.title==='string'?{title:patch.title}:{}),content:chapter.content?mergeContent(chapter.content,patch.content,patch.repairSupplement):chapter.bodyMutable?patch.content:chapter.original.content}
    })
    for(const chapter of supplied)if(!card.chapters.some(item=>item.number===chapter.number)&&chapter.number>=(card.number-1)*15+1&&chapter.number<=card.number*15)card.chapters.push(chapter)
    card.chapters.sort((left,right)=>left.number-right.number)
  }
  return card
}
/** Only locally diagnosed defects can cross the model-result boundary. */
export function mergePreparationImprovement(text,response,options={}){
  const result=read(response)
  if(!object(result)||!Array.isArray(result.cards)||result.cards.some(card=>!object(card)))throw Error('修复候选必须包含 cards 数组')
  let plan
  try{plan=planPreparationImprovement(text,options)}catch(error){
    if(!options.recover)throw error
    const recovered=JSON.stringify(result)
    planPreparationImprovement(recovered,options)
    return recovered
  }
  const supplied=new Map()
  result.cards.forEach((card,index)=>{
    const key=card.repairTarget??keyFor(card,index,options)
    if(supplied.has(key))throw Error('修复候选的词条身份重复')
    supplied.set(key,card)
  })
  const merged={...plan.source,cards:plan.plans.map(card=>{
    const next=mergeCard(card,supplied.get(card.key),options)
    // Metadata/state repairs cannot introduce a new validated defect.
    const before=new Set(card.characterIssues?.map(i=>i.path)??[])
    if(options.phase==='P2'&&inspectCharacterCandidate(next,options).some(i=>!before.has(i.path)))return structuredClone(card.original)
    return next
  })}
  // A repair response is a patch, never a new generation.  In particular, do
  // not append a card whose title/key changed or whose repairTarget is stale:
  // doing so lets a model-created identity drift survive the merge and can
  // make a later repair treat an already fixed card as a fresh defect.  The
  // only permitted additions are explicitly diagnosed missing cards.
  const missingTargets=new Set(plan.missing)
  const allowMissingCards=plan.targets.some(target=>target.target==='cards:missing'&&target.missing)
  for(const [key,card] of supplied)if(!plan.plans.some(original=>original.key===key)&&((allowMissingCards&&key!=='cards:missing')||missingTargets.has(key))){
    const {repairTarget,...added}=card;void repairTarget
    merged.cards.push(added)
  }
  if(plan.plotsMutable&&Array.isArray(result.plots))merged.plots=result.plots
  return JSON.stringify(merged)
}
