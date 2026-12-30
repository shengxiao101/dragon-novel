import {assembleContext} from './unified-context-assembler.js'
import {collectContextSources} from './unified-context-sources.js'
import {buildDynamicContent} from './unified-task-contract.js'
import {canonicalJson} from '../lib/json.js'
import {sha256Text} from '../lib/hashing.js'
import {resolveContextProfile} from './unified-context-profile.js'
import {compileUnifiedRequest} from './unified-request-compiler.js'
import {promptJson} from './prompt-json.js'

const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
  (Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null)
function freezeSnapshot(value) {
  if(value&&typeof value==='object'&&!Object.isFrozen(value)) {
    for(const child of Object.values(value))freezeSnapshot(child)
    Object.freeze(value)
  }
  return value
}
const TASK_KIND_ALIASES=Object.freeze({bootstrap:'preparation',memory:'unit-memory',character:'character-form',portrait:'portrait-prompt'})
const TASK_CONTRACT_ALIASES=Object.freeze({bootstrap:'preparation-v1',memory:'unit-memory-v1',character:'character-form-v1',portrait:'portrait-prompt-v1'})
const TASK_MODES=Object.freeze({
  preparation:new Set(['generate','polish','adapt','extract']),
  prose:new Set(['generate','continue','revise']),
  'prose-outline':new Set(['generate']),
  review:new Set(['review']),
  'prose-validation':new Set(['revise']),
  'unit-memory':new Set(['generate']),
  'character-form':new Set(['generate','complete','polish']),
  'character-inherit':new Set(['generate','complete','polish']),
  'portrait-prompt':new Set(['generate','polish']),
  authoring:new Set(['discuss','generate','polish','assist']),
  'work-suggestion':new Set(['generate','polish']),
  'legacy-form':new Set(['discuss','generate','polish','assist'])
})

function sameValue(left,right){
  if(left===right)return true
  if(left===undefined||right===undefined)return false
  try{return canonicalJson(left)===canonicalJson(right)}catch{return false}
}

function assertStructuredTaskAliases(input,task){
  // A structured task is the only task-contract authority.  The surrounding
  // request still carries a few flat compatibility aliases for older callers,
  // but an alias may only repeat the exact structured value.  It must never be
  // able to silently override the task descriptor.
  const declaredType=TASK_KIND_ALIASES[task.type]??task.type
  const declaredKind=TASK_KIND_ALIASES[task.kind]??task.kind
  if(Object.hasOwn(task,'type')&&Object.hasOwn(task,'kind')&&declaredType!==declaredKind) {
    throw Error('task.type与task.kind不一致')
  }
  const rawKind=task.kind??task.type
  if(typeof rawKind!=='string'||!rawKind.trim())throw Error('task.kind为必填文本')
  const kind=TASK_KIND_ALIASES[rawKind]??rawKind
  if(task.mode!==undefined&&(!TASK_MODES[kind]||!TASK_MODES[kind].has(task.mode)))throw Error(`task.mode不是${kind}任务已注册的生成模式`)
  if(task.blueprintMode!==undefined&&!['generate','polish'].includes(task.blueprintMode))throw Error('task.blueprintMode不是已注册模式')
  const target=record(task.target)?task.target:{}
  const output=record(task.output)?task.output:{}
  const limits=record(task.limits)?task.limits:{}
  const authorRequest=task.authorRequest??task.instructions
  const targetChapter=target.chapter??target.number
  const expected={
    kind,
    phase:task.phase,
    volume:target.volume,
    unit:target.unit,
    // Preparation requests use a top-level chapter as a runtime coordinate in
    // a few legacy records; it is not their task target. Only compare it when
    // the structured descriptor explicitly declares a chapter target.
    number:targetChapter,
    mode:task.mode,
    blueprintMode:task.blueprintMode,
    instructions:authorRequest,
    count:output.count??limits.maxCards,
    targetLength:output.targetLength??limits.targetLength,
    outputFormat:output.format,
    outputCardType:output.cardType,
    chaptersPerCard:output.chaptersPerCard??limits.chaptersPerCard,
    outputSchema:output.schema,
    outputSchemaId:output.schemaId,
    contractId:task.contractId??TASK_CONTRACT_ALIASES[rawKind],
    blueprintVersion:task.blueprintVersion,
    blueprintSchemaVersion:task.blueprintSchemaVersion,
    planningVersion:task.planningVersion,
    planningSchemaVersion:task.planningSchemaVersion,
    incrementalVersion:task.incrementalVersion,
    unitNumbers:task.unitNumbers,
    workStructure:task.workStructure,
    variant:task.variant,
    variantRetry:task.variantRetry
  }
  const aliases=[
    ['kind',input.kind===undefined?input.type:input.kind,expected.kind],
    ['phase',input.phase,expected.phase],
    ['volume',input.volume,expected.volume],
    ['unit',input.unit,expected.unit],
    ['number',expected.number===undefined?undefined:(input.number??input.chapter),expected.number],
    ['mode',input.mode,expected.mode],
    ['blueprintMode',input.blueprintMode,expected.blueprintMode],
    ['instructions',input.instructions,expected.instructions],
    ['count',input.count,expected.count],
    ['targetLength',input.targetLength,expected.targetLength],
    ['outputFormat',input.outputFormat,expected.outputFormat],
    ['outputCardType',input.outputCardType,expected.outputCardType],
    ['chaptersPerCard',input.chaptersPerCard,expected.chaptersPerCard],
    ['outputSchema',input.outputSchema,expected.outputSchema],
    ['outputSchemaId',input.outputSchemaId,expected.outputSchemaId],
    ['contractId',input.contractId,expected.contractId],
    ['blueprintVersion',input.blueprintVersion,expected.blueprintVersion],
    ['blueprintSchemaVersion',input.blueprintSchemaVersion,expected.blueprintSchemaVersion],
    ['planningVersion',input.planningVersion,expected.planningVersion],
    ['planningSchemaVersion',input.planningSchemaVersion,expected.planningSchemaVersion],
    ['incrementalVersion',input.incrementalVersion,expected.incrementalVersion],
    ['unitNumbers',input.unitNumbers,expected.unitNumbers],
    ['workStructure',input.workStructure,expected.workStructure],
    ['variant',input.variant,expected.variant],
    ['variantRetry',input.variantRetry,expected.variantRetry],
    ['contextPhase',input.contextPhase,expected.phase]
  ]
  const migrationOnly=new Set(['blueprintVersion','blueprintSchemaVersion','planningVersion','planningSchemaVersion','incrementalVersion','unitNumbers','workStructure','variant','variantRetry'])
  for(const [label,flat,structured] of aliases){
    // JSON persistence turns omitted optional job fields into null. Treat that
    // compatibility value as absent; a real task descriptor may only use the
    // registered non-null structured value.
    if(flat===undefined||flat===null)continue
    if(structured===undefined&&migrationOnly.has(label))continue
    if(structured===undefined||!sameValue(label==='kind'?TASK_KIND_ALIASES[flat]??flat:flat,structured))
      throw Error(`兼容字段${label}与结构化任务描述不一致`)
  }
}
const DYNAMIC_PAYLOAD_FIELDS=Object.freeze({
  prose:['chapterDesign','revisionRequest'],
  'unit-memory':['retryContent'],
  'character-form':['stateInput','selectedFields','identities','confirmedFacts','projectMaterial'],
  'character-inherit':['stateInput','selectedFields','identities','confirmedFacts','projectMaterial','inheritanceBaseline','inheritanceWarnings'],
  'portrait-prompt':['positive','negative'],
  authoring:['authoringDraft','references','previousDiscussion','unconfirmedCandidate','focusCharacter','selectedFields'],
  'work-suggestion':['title','idea']
})

/**
 * Accept the workflow's structured task descriptor without giving it a
 * second prompt-building API.  The descriptor is only normalized into the
 * fields understood by the registered contract; all wording still comes from
 * the registry and the unified task builder.
 */
export function normalizeTaskDescriptor(input={}) {
  if (!record(input)) throw Error('提示词任务参数必须是对象')
  if (!Object.hasOwn(input,'task')) {
    const flat={...input}
    const expectedProfile=resolveContextProfile(flat)
    if(flat.contextProfile!==undefined&&flat.contextProfile!==expectedProfile)throw Error(`任务${flat.kind??'prose'}的上下文范围固定为${expectedProfile}`)
    flat.contextProfile=expectedProfile
    flat.contextPhase=flat.phase??flat.contextPhase
    return flat
  }
  const task=input.task
  if (!record(task)) throw Error('task必须是结构化对象')
  assertStructuredTaskAliases(input,task)
  for (const field of ['context','prompt','promptText','fullPrompt','taskBlock','taskText','outputContract','structured','outputGuard']) {
    if (Object.hasOwn(task,field)) throw Error(`任务参数${field}不能由工作流覆盖`)
  }
  const target=task.target===undefined?{}:task.target
  const output=task.output===undefined?{}:task.output
  const limits=task.limits===undefined?{}:task.limits
  if (!record(target)||!record(output)||!record(limits)) throw Error('task.target、task.output和task.limits必须是对象')
  const assertKeys=(value,allowed,label)=>{
    const unknown=Object.keys(value).filter(key=>!allowed.includes(key))
    if(unknown.length)throw Error(`${label}包含未注册字段：${unknown.join('、')}`)
  }
  assertKeys(task,['type','kind','phase','target','mode','blueprintMode','authorRequest','instructions','output','limits','contractId',
    'blueprintVersion','blueprintSchemaVersion','planningVersion','planningSchemaVersion','incrementalVersion','unitNumbers','workStructure','variant','variantRetry'],'task')
  assertKeys(target,['volume','unit','chapter','number'],'task.target')
  assertKeys(output,['format','cardType','count','chaptersPerCard','targetLength','schema','schemaId'],'task.output')
  assertKeys(limits,['maxCards','chaptersPerCard','targetLength'],'task.limits')
  if(task.authorRequest!==undefined&&task.instructions!==undefined&&!sameValue(task.authorRequest,task.instructions))throw Error('task.authorRequest与task.instructions不一致')
  if(target.chapter!==undefined&&target.number!==undefined&&target.chapter!==target.number)throw Error('task.target.chapter与task.target.number不一致')
  for(const [left,right,label] of [[output.count,limits.maxCards,'count'],[output.chaptersPerCard,limits.chaptersPerCard,'chaptersPerCard'],[output.targetLength,limits.targetLength,'targetLength']]) {
    if(left!==undefined&&right!==undefined&&left!==right)throw Error(`task.output与task.limits的${label}不一致`)
  }
  for(const [value,label] of [[task.type??task.kind,'task.type'],[task.phase,'task.phase'],[task.mode,'task.mode'],[task.authorRequest??task.instructions,'task.authorRequest'],[output.format,'task.output.format'],[output.cardType,'task.output.cardType']]) {
    if(value!==undefined&&typeof value!=='string')throw Error(`${label}必须是文本`)
    // Long author requests are measured by the shared context budget. A small
    // arbitrary cap here prevented users from seeing the useful over-budget
    // preview and made the failure happen before prompt diagnostics existed.
    if(typeof value==='string'&&Buffer.byteLength(value,'utf8')>2*1024*1024)throw Error(`${label}超过2MiB`)
  }
  if(output.format!==undefined&&!['json','json-object','text','markdown'].includes(output.format))throw Error('task.output.format不是已注册格式')
  if(output.cardType!==undefined&&!/^[\p{L}\p{N}_-]{1,80}$/u.test(output.cardType))throw Error('task.output.cardType不是安全标识')
  for(const [value,label] of [[task.blueprintVersion,'task.blueprintVersion'],[task.blueprintSchemaVersion,'task.blueprintSchemaVersion'],[task.planningVersion,'task.planningVersion'],[task.planningSchemaVersion,'task.planningSchemaVersion'],[task.incrementalVersion,'task.incrementalVersion'],[task.variantRetry,'task.variantRetry']]) {
    if(value!==undefined&&(!Number.isInteger(value)||value<0))throw Error(`${label}必须是非负整数`)
  }
  if(task.unitNumbers!==undefined&&(!Array.isArray(task.unitNumbers)||task.unitNumbers.some(value=>!Number.isInteger(value)||value<1)))throw Error('task.unitNumbers必须是正整数数组')
  if(task.workStructure!==undefined&&(!record(task.workStructure)||!Number.isInteger(task.workStructure.volumeCount)||task.workStructure.volumeCount<1||!Number.isInteger(task.workStructure.chapterCount)||task.workStructure.chapterCount<15))throw Error('task.workStructure无效')
  for(const [value,label] of [[target.unit,'task.target.unit'],[target.chapter,'task.target.chapter'],[target.number,'task.target.number'],[output.count,'task.output.count'],[output.chaptersPerCard,'task.output.chaptersPerCard'],[output.targetLength,'task.output.targetLength'],[limits.maxCards,'task.limits.maxCards'],[limits.chaptersPerCard,'task.limits.chaptersPerCard'],[limits.targetLength,'task.limits.targetLength']]) {
    if(value!==undefined&&(!Number.isInteger(value)||value<1))throw Error(`${label}必须是正整数`)
  }
  const rawKind=task.kind??task.type
  const kindAlias={bootstrap:'preparation',memory:'unit-memory',character:'character-form',portrait:'portrait-prompt'}
  const contractAlias={bootstrap:'preparation-v1',memory:'unit-memory-v1',character:'character-form-v1',portrait:'portrait-prompt-v1'}
  const normalized = {
    ...input,
    kind:kindAlias[rawKind]??rawKind??input.kind,
    phase:task.phase??input.phase,
    // Once a structured descriptor exists, task fields are read exclusively
    // from it. The raw request remains available for non-contract material,
    // but cannot become a second task-contract input.
    volume:target.volume,
    unit:target.unit,
    number:target.chapter??target.number,
    mode:task.mode,
    blueprintMode:task.blueprintMode,
    instructions:task.authorRequest??task.instructions,
    count:output.count??limits.maxCards,
    targetLength:output.targetLength??limits.targetLength,
    outputFormat:output.format,
    outputCardType:output.cardType,
    chaptersPerCard:output.chaptersPerCard??limits.chaptersPerCard,
    outputSchema:output.schema,
    outputSchemaId:output.schemaId,
    contractId:task.contractId??contractAlias[rawKind],
    blueprintVersion:task.blueprintVersion??input.blueprintVersion,
    blueprintSchemaVersion:task.blueprintSchemaVersion??input.blueprintSchemaVersion,
    planningVersion:task.planningVersion??input.planningVersion,
    incrementalVersion:task.incrementalVersion??input.incrementalVersion,
    unitNumbers:task.unitNumbers??input.unitNumbers,
    workStructure:task.workStructure??input.workStructure,
    variant:task.variant??input.variant,
    variantRetry:task.variantRetry??input.variantRetry,
    task:undefined
  }
  // A structured task is the sole authority for the context policy.  A
  // caller may not select a different profile to pull extra formal material
  // into a request.  Keep the legacy flat `contextProfile` only when no
  // structured descriptor was supplied; this lets old read-only helpers
  // continue to work while all new generation calls use the registered
  // policy.
  const expectedProfile=resolveContextProfile({kind:normalized.kind,phase:normalized.phase})
  if(input.contextProfile!==undefined&&input.contextProfile!==expectedProfile) {
    throw Error(`任务${rawKind??normalized.kind}的上下文范围固定为${expectedProfile}`)
  }
  normalized.contextProfile=expectedProfile
  normalized.contextPhase=normalized.phase
  return normalized
}

/**
 * Build the only task descriptor generation callers should submit.  The
 * returned object contains values for the registered contract, never prompt
 * prose.  It is intentionally exported so legacy adapters can migrate
 * without copying the block-⑪ renderer.
 */
export function taskDescriptor(input={}) {
  const kind=input.kind??input.type??'prose'
  const structured=kind!=='prose'
  const phase=input.phase??null
  const target={}
  if(input.volume!==undefined)target.volume=input.volume
  if(input.unit!==undefined)target.unit=input.unit
  if(input.number!==undefined)target.chapter=input.number
  const output={format:structured?'json':'text'}
  if(input.outputCardType!==undefined)output.cardType=input.outputCardType
  if(Number.isInteger(input.count)&&input.count>0)output.count=input.count
  if(input.chaptersPerCard!==undefined)output.chaptersPerCard=input.chaptersPerCard
  if(input.targetLength!==undefined)output.targetLength=input.targetLength
  const limits={}
  if(!(kind==='preparation'&&phase==='P2')&&Number.isInteger(input.count)&&input.count>0)limits.maxCards=input.count
  if(input.chaptersPerCard!==undefined)limits.chaptersPerCard=input.chaptersPerCard
  if(input.targetLength!==undefined)limits.targetLength=input.targetLength
  const mode=input.mode??input.blueprintMode??(kind==='review'?'review':structured?'generate':undefined)
  const descriptor={kind,...(phase?{phase}:{}),target,...(mode?{mode}:{}),
    authorRequest:typeof input.instructions==='string'?input.instructions:'',output,limits}
  if(input.blueprintMode!==undefined)descriptor.blueprintMode=input.blueprintMode
  for(const key of ['blueprintVersion','blueprintSchemaVersion','planningVersion','planningSchemaVersion','incrementalVersion','unitNumbers','workStructure','variant','variantRetry']) {
    if(input[key]!==undefined)descriptor[key]=input[key]
  }
  if(input.contractId!==undefined)descriptor.contractId=input.contractId
  if(input.outputSchema!==undefined)output.schema=input.outputSchema
  if(input.outputSchemaId!==undefined)output.schemaId=input.outputSchemaId
  return descriptor
}

function dynamicSourceDescriptor(label,value,index=0) {
  const serialized=typeof value==='string'?value:promptJson(value)
  const explicit=value&&typeof value==='object'&&typeof value.id==='string'&&value.id.trim()?value.id.trim():null
  const id=explicit??`dynamic:${label}:${index}:${sha256Text(serialized).slice(0,24)}`
  const version=value&&typeof value==='object'&&typeof value.version==='string'&&value.version?value.version:sha256Text(serialized)
  return {id,version,kind:label}
}

function collectDynamicSources(input={}) {
  const result=[],seen=new Set(),add=(label,value,index=0)=>{
    if(value===undefined||value===null||value==='')return
    const descriptor=dynamicSourceDescriptor(label,value,index)
    if(seen.has(descriptor.id))return
    seen.add(descriptor.id);result.push(descriptor)
  }
  const arrays=[['memory',input.memorySource],['polish-card',input.polishCards],['inheritance-evidence',input.inheritanceEvidenceSources],['existing-card',input.existingCards],['cast-exclusion',input.castExclusions],['revision-finding',input.revisionFindings],['preparation-history',input.preparationHistory]]
  for(const [label,values] of arrays)if(Array.isArray(values))values.forEach((value,index)=>add(label,value,index))
  for(const [label,value] of [['validation-input',input.validationInput],['source',input.source],['continuation',input.continuation],['rewrite-source',input.rewriteSource],['revision-notes',input.revisionNotes],['dynamic-payload',input.dynamicPayload],['character-reference',input.characterReference],['portrait-settings',input.portraitSettings],['inheritance-baseline',input.inheritanceBaseline],['selection',input.selection],['user-map',input.userMap]])add(label,value)
  return result
}

/**
 * The only prompt input boundary used by generation callers.
 *
 * Callers provide task metadata and request-local material. They do not
 * concatenate formal cards, upstream plans, or prose windows. The collector
 * resolves those sources from the authoritative project snapshot and keeps the
 * formal blocks stable; request-local material is rendered in the task block.
 */
export function createPromptSnapshot(input = {}, options = {}) {
  const normalized=normalizeTaskDescriptor(input)
  if(normalized.context!==undefined&&normalized.context!==null&&normalized.context!=='')throw Error('不接受调用方拼接的完整 context；请使用注册任务字段和正式资料来源')
  for(const field of ['fullPrompt','promptText','taskText','taskBlock','outputContract','structured','outputGuard']) {
    if(Object.hasOwn(normalized,field))throw Error(`提示词字段${field}由统一模块管理，调用方不能覆盖`)
  }
  if(Array.isArray(normalized.upstreamCards)&&normalized.upstreamCards.some(source=>!source||typeof source!=='object'||
    Object.keys(source).some(key=>!['id','version','number','title','type'].includes(key)))) {
    throw Error('upstreamCards只能包含正式资料的ID、版本和索引元数据，不能携带正文')
  }
  if(normalized.dynamicPayload!==undefined) {
    if(!record(normalized.dynamicPayload))throw Error('dynamicPayload必须是当前任务类型允许字段组成的对象')
    const allowed=DYNAMIC_PAYLOAD_FIELDS[normalized.kind]??[]
    const unknown=Object.keys(normalized.dynamicPayload).filter(key=>!allowed.includes(key))
    if(unknown.length)throw Error(`任务${normalized.kind}的动态数据包含未注册字段：${unknown.join('、')}`)
    if(Buffer.byteLength(canonicalJson(normalized.dynamicPayload),'utf8')>2*1024*1024)throw Error('结构化动态资料超过2MiB')
    if(normalized.kind==='work-suggestion'){
      const supplied=Object.fromEntries(Object.entries(normalized.dynamicPayload).filter(([,value])=>typeof value==='string'&&value.trim()))
      if(Object.keys(supplied).length)normalized.dynamicPayload=supplied
      else delete normalized.dynamicPayload
    }
  }
  if(Object.hasOwn(options,'dynamicContent'))throw Error('dynamicContent由统一模块管理，调用方不能直接注入文本')
  if(normalized.contextSupplement!==undefined)throw Error('contextSupplement已停用；请传递已注册的动态资料类型')
  // Resolve sources once before rendering dynamic material. Only adopted
  // project data is eligible for formal history and memory blocks.
  const sources=options.sources??collectContextSources(normalized, options)
  // ⑩ is deliberately limited to dynamic preset/world-book messages, which
  // are appended by applyUnifiedPresetLayout. All request-local source text is
  // user task input in ⑪ and must not be classified as a world-book/preset
  // dynamic source.
  const taskInput = buildDynamicContent(normalized)
  const dynamicSources=collectDynamicSources(normalized)
  return freezeSnapshot(structuredClone(assembleContext(normalized, {...options, sources, taskInput, dynamicSources})))
}

export {collectDynamicSources}

/** Compile is intentionally a pure alias today; it gives adapters one stable
 * name while preset/world-book compilation remains in unified-request-compiler. */
export function compilePrompt(snapshot, options={}) {
  if (!snapshot || !Array.isArray(snapshot.blocks) || !Array.isArray(snapshot.messages) ||
      typeof snapshot.taskContract?.id !== 'string' || typeof snapshot.taskContract?.outputContract !== 'string') {
    throw Error('提示词快照无效：缺少已注册的任务合同')
  }
  // Keep the whole pipeline behind one named boundary.  Source resolution,
  // canonical block assembly, registered task rendering, preset/worldbook
  // placement and budget diagnostics are coordinated here.  The lower-level
  // compiler remains an implementation detail and is not called by workflows.
  const stableBlocks=snapshot.blocks.filter(block=>block.stable).map(block=>({id:block.id,hash:block.contentHash,sourceVersions:block.sourceVersions}))
  const result={...snapshot,promptDiagnostics:{
    blockOrder:snapshot.blocks.map(block=>block.id),
    stableBlocks,
    dynamicBlock:snapshot.blocks.find(block=>block.id==='dynamic-content')?.contentHash??null,
    taskBlock:snapshot.blocks.find(block=>block.id==='task')?.contentHash??null,
    sourceCount:snapshot.blocks.reduce((sum,block)=>sum+(block.sourceIds?.length??0),0),
    snapshotHash:snapshot.snapshotHash
  }}
  if(options&&options.revision&&options.profile) {
    return compileUnifiedRequest({...options,context:result})
  }
  return result
}

