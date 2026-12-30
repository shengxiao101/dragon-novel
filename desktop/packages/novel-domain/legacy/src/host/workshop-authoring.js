import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
/** UI-owned Story Bible conversations. Model output is a candidate, never a write plan. */
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { atomicWriteJson } from '../lib/fsx.js'
import { resolveProjectPathWithin } from '../lib/paths.js'
import { previewPhaseDraft } from './phase-draft.js'
import { readPlanningWorkspace } from './planning-workflow.js'
import { createRevision } from '../compat/preset-revision.js'
import { GenerationRequest, CancellationToken,mergeFinishReason } from '../runtime/model-adapter.js'
import { GATE_FIELDS } from '../story-bible/p-phases.js'
import { normalizeCard } from '../story-bible/character-cards-decode.js'
import { readCharacterDetail } from './character-detail.js'
import { projectModelFailure } from '../runtime/model-failure.js'
import { createAuthoringWorkspace } from './authoring-workspace.js'
import { phaseEditorFields, validatePhaseAnswers,normalizePhaseAnswers,validateStorylineTurns,normalizeLedgerCandidate } from '../story-bible/phase-editor.js'
import { parseAuthoringResult } from './authoring-result.js'
import {planningEditorMetadata,validatePlanningAnswers} from './blueprint-fields.js'

import {createWorkflowGenerator} from './workflow-v2-model.js'
import {taskDescriptor} from './unified-prompt-builder.js'
import {createWorkflowStore} from './workflow-v2-store.js'
import {loadCompiledRequest,compiledWire} from './compiled-workflow-request.js'
import {legacyAuthoringScope,readLegacyContextSnapshot,legacyScaleLabel} from './legacy-authoring-task.js'
import {aggregateUsage} from './unified-context-budget.js'
import {workflowError} from './volume-workflow-state.js'

const fail=(code,reason)=>({ok:false,code,reason})
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const phases=['P0','P1','P2','P3','P4','P5','P6a','P6b','P6c','P6d']
const structuredAction=action=>['assist','generate','polish'].includes(action)
function invalidFormResult(phase,raw){
 const detail=/<SUOT[\s>]/i.test(raw)?'模型返回了小说正文，':'模型未返回可识别的表单内容，'
 return Object.assign(Error(`${detail}无法填入 ${phase} 输入框。原始回复和现有草稿已保留。请点击“AI 生成 / 润色”重新生成本阶段。`),{code:'AUTHORING_RESULT_INVALID'})
}
function scope(input) {
 if(!phases.includes(input?.phase))throw Error('请选择 P0–P6 的有效阶段。')
 if(input.phase.startsWith('P6')&&!/^volume-\d{2,}$/.test(input.volume??''))throw Error('请先选择有效卷号。')
 return {phase:input.phase,volume:input.volume??'',unitNumber:input.unitNumber??null,chapterNumber:input.chapterNumber??null,chapterBatch:input.chapterBatch??1,granularity:input.granularity??'unit'}
}
function path(root,relative,mode='read'){const r=resolveProjectPathWithin(root,relative,mode);if(!r.ok)throw Error(r.reason);return r.absolute}
function builtin() {
 const identifiers=['main','worldInfoBefore','charDescription','charPersonality','scenario','worldInfoAfter','personaDescription','dialogueExamples','chatHistory']
 return createRevision({sourceName:'工坊共创内置.json',rawText:JSON.stringify({prompts:identifiers.map(identifier=>identifier==='main'?{identifier,role:'system',content:'你是小说工坊的创作合作者。帮助作者创作一致、有具体人物与冲突的 Story Bible；遵循本轮阶段与输出格式。'}:{identifier,marker:true}),prompt_order:[{character_id:100001,order:identifiers.map(identifier=>({identifier,enabled:true}))}]})})
}
export function createAuthoringService({connections,files,acquireActivity=()=>()=>{},getWorkflowSnapshot=readLegacyContextSnapshot}={}) {
 const previews=new Map(),running=new Map(),starting=new Set()
 const drafts=createAuthoringWorkspace()
 const key=(root,input,sessionId)=>hash({root,sessionId,...scope(input)})
 const location=(root,input,sessionId,mode)=>path(root,`.novel-workshop/conversations/${key(root,input,sessionId)}.json`,mode)
 function load(root,input,sessionId) {
  const file=location(root,input,sessionId)
  if(!existsSync(file)) {
   const empty={revision:0,messages:[],candidate:null,run:null,...scope(input)}
   const directory=path(root,'.novel-workshop/conversations')
   if(!existsSync(directory))return empty
   const candidates=[]
   for(const entry of readdirSync(directory,{withFileTypes:true}).slice(0,1024)) {
    if(!entry.isFile()||!/^[a-f0-9]{64}\.json$/.test(entry.name))continue
    try {const source=path(root,`.novel-workshop/conversations/${entry.name}`),stamp=statSync(source);if(stamp.size<=8*1024*1024)candidates.push({source,modified:stamp.mtimeMs})}catch{}
   }
   candidates.sort((a,b)=>b.modified-a.modified)
   for(const candidate of candidates.slice(0,32)) {
    try {const value=JSON.parse(readFileSync(candidate.source,'utf8'));if(hash(scope(value))===hash(scope(input))&&Array.isArray(value.messages)&&Number.isInteger(value.revision)&&value.run?.state!=='running')return value}catch{}
   }
   return empty
  }
  if(statSync(file).size>8*1024*1024)throw Error('共创记录超过读取上限。')
  return JSON.parse(readFileSync(file,'utf8'))
 }
 function save(root,input,sessionId,conversation) {
  // Keep the active turn and candidate; retire oldest discussion only when storage is full.
  const limit=8*1024*1024-1024
  let bytes=Buffer.byteLength(JSON.stringify(conversation,null,2))
  while(bytes>limit&&conversation.messages.length>2) {
   conversation.messages.shift();conversation.retiredMessageCount=(conversation.retiredMessageCount??0)+1
   bytes=Buffer.byteLength(JSON.stringify(conversation,null,2))
  }
  if(bytes>limit)throw Error('当前请求与候选超过共创存储上限，请减少资料或候选内容。')
  atomicWriteJson(location(root,input,sessionId,'write'),conversation)
 }
 function recognize(conversation,input,context,root) {
  let parsed
  try{parsed=parseAuthoringResult(conversation.run.partial)}catch(error){if(structuredAction(context.action)&&error.code==='AUTHORING_RESULT_INVALID')throw invalidFormResult(input.phase,conversation.run.partial);throw error}
  if(structuredAction(context.action)&&Object.keys(parsed.answers).length===0)throw invalidFormResult(input.phase,conversation.run.partial)
  if(Object.keys(parsed.answers).some(k=>!context.fields.includes(k)))throw Error('候选包含本阶段不允许的字段，请重新生成或继续讨论。')
  let warnings=[]
  if(input.phase==='P5'){const result=normalizeLedgerCandidate(parsed.answers,context.draft?.answers);parsed.answers=result.answers;warnings=result.warnings}
  if(!input.phase.startsWith('P6'))validatePhaseAnswers(input.phase,parsed.answers)
  if(input.phase==='P4'){
   parsed.answers=normalizePhaseAnswers('P4',parsed.answers)
   if(structuredAction(context.action))validateStorylineTurns(parsed.answers.主线转折)
  }
  if(Object.values(parsed.answers).some(v=>v===null||!['string','number','boolean','object'].includes(typeof v)))throw Error('候选字段内容无效。')
  if(context.action==='assist'&&input.phase.startsWith('P6'))validatePlanningAnswers(planningEditorMetadata(input.phase,context.packet),parsed.answers)
  if(input.phase==='P0'&&parsed.answers.篇幅假设&&parsed.answers.篇幅假设!==(context.scaleLabel??legacyScaleLabel(getWorkflowSnapshot(root).project)))throw Error('作品规模已经锁定，候选不得改变篇幅；原文已保留。')
  if(context.action==='assist'&&input.phase==='P2'&&Array.isArray(context.draft?.answers?.核心角色)&&context.draft.answers.核心角色.length){
   const previous=context.draft.answers.核心角色,next=parsed.answers.核心角色
   const incomplete=detail=>{throw Error(`核心角色${detail}。现有草稿和原始回复已保留，请点击“AI 生成 / 润色”重新生成。`)}
   if(!Array.isArray(next)||next.length<previous.length)incomplete('未完整返回新增条目')
   const keys=phaseEditorFields('P2').find(f=>f.key==='核心角色').items.map(f=>f.key)
   for(let index=0;index<next.length;index++){
    if(keys.some(key=>typeof next[index][key]!=='string'||!next[index][key].trim()))incomplete(`第 ${index+1} 条仍有空项`)
    const id=previous[index]?.稳定ID
    if(typeof id==='string'&&id.trim()&&next[index].稳定ID!==id)incomplete(`第 ${index+1} 条改变了稳定编号或顺序`)
    if(!id?.trim()&&previous[index]?.姓名?.trim()&&next[index].姓名!==previous[index].姓名)incomplete(`第 ${index+1} 条改变了已填写的姓名或顺序`)
   }
  }
  if(context.action==='polish'||context.action==='assist') {
   const identities=value=>{const found=[];const visit=v=>{if(!v||typeof v!=='object')return;for(const[k,child]of Object.entries(v)){if(/(?:_id|稳定\s*ID|编号)$/.test(k)&&typeof child==='string'&&child.trim())found.push(`${k}:${child}`);else visit(child)}};visit(value);return found.sort()}
   for(const[field,value]of Object.entries(parsed.answers)){
    const previous=context.draft?.answers?.[field]
    if(/(?:_id|稳定\s*ID|编号)$/.test(field)&&typeof previous==='string'&&previous.trim()&&previous!==value)throw Error('润色改变了稳定编号，请重新生成并保持引用不变。')
    const original=identities(previous),next=identities(value)
    if(context.action==='polish'?JSON.stringify(next)!==JSON.stringify(original):original.some(id=>!next.includes(id)))throw Error('润色改变了稳定编号，请重新生成并保持引用不变。')
   }
  }
  const message=conversation.messages.findLast(m=>m.role==='assistant'&&(!m.runId||m.runId===conversation.run.id))
  if(message)message.content=parsed.discussion
  const ready=Object.keys(parsed.answers).length>0
  conversation.candidate=ready?{answers:parsed.answers,fields:context.fields,fieldDefaults:context.schema,runId:conversation.run.id,packetDigest:context.packetDigest??'',phase:input.phase}:null
  conversation.run.resultStatus=ready?'ready':'discussion';conversation.run.reason=warnings.join('\n')
  return conversation
 }
 async function packet(root,input,sessionId) {
  if(input.phase.startsWith('P6'))return readPlanningWorkspace(root,{...scope(input),kind:'volume',subphase:input.phase},sessionId)
  return previewPhaseDraft(root,input.phase)
 }
 async function assemble(root,input,sessionId,time,seed,compilationId) {
  scope(input)
  const action=input.action??'discuss'
  if(!['discuss','generate','polish','assist'].includes(action)||(input.phase.startsWith('P6')&&!['discuss','assist'].includes(action)))throw Error('无效的阶段创作操作。')
  if(typeof input.message!=='string'||(action==='discuss'&&!input.message.trim())||Buffer.byteLength(input.message)>65536)throw Error('请输入不超过 64 KiB 的创作要求。')
  const task=legacyAuthoringScope(input,getWorkflowSnapshot(root))
  const draft=action==='discuss'?null:drafts.draft(root,input.phase,input)
  if(draft&&draft.revision!==input.draftRevision)return fail('AUTHORING_DRAFT_STALE','草稿已变化，请重新保存并预览。')
  if(action==='polish'&&!Object.values(draft.answers).some(v=>typeof v==='string'?v.trim():Array.isArray(v)&&v.length))throw Error('请先填写需要润色的内容。')
  if(input.sourceIds!==undefined&&(!Array.isArray(input.sourceIds)||input.sourceIds.length>16))throw Error('每轮最多选择 16 份参考资料。')
  const model=await connections.resolve({root,taskType:'setting',connectionId:input.connectionId,sessionId})
  if(!model.ok)return model
  const workspace=await packet(root,input,sessionId)
  if(!workspace.ok)return workspace
  const current=workspace.packet,conversation=load(root,input,sessionId)
  const sourceRecords=(input.sourceIds??[]).map(id=>files.read(root,id))
  let focusCharacter=null
  if(input.focusSourceId) {
   const source=files.read(root,input.focusSourceId)
   if(source.kind!=='character')throw Error('焦点角色必须是一份已导入角色卡。')
   focusCharacter=normalizeCard(JSON.parse(source.text))
  } else if(input.focusCharacterId) {
   const detail=readCharacterDetail(root,input.focusCharacterId,input.volume)
   if(!detail.ok)return detail
   focusCharacter={name:detail.character.name,description:detail.document.text,personality:detail.document.text.match(/##\s*(?:性格|个性|Personality)\s*\n([\s\S]*?)(?=\n##|$)/i)?.[1]?.trim()??''}
  }
  if(['P0','P1'].includes(task.contextPhase)&&!input.focusSourceId)focusCharacter=null
  const editor=input.phase.startsWith('P6')?action==='assist'?planningEditorMetadata(input.phase,current).fields:null:phaseEditorFields(input.phase)
  let fields=editor?editor.map(f=>f.key):[...new Set([...(GATE_FIELDS[input.phase]??[]),...Object.keys(current.proposed_fields??{}),...(current.review_questions??[]).map(q=>q.field).filter(Boolean)])]
  if(input.selectedFields!==undefined){if(action!=='polish'||!Array.isArray(input.selectedFields)||!input.selectedFields.length||input.selectedFields.some(f=>!fields.includes(f)))throw Error('请选择本阶段可润色的字段。');fields=[...new Set(input.selectedFields)]}
  const schema=Object.fromEntries(fields.map(field=>{const f=editor?.find(f=>f.key===field),saved=draft?.answers?.[field];return [field,f?.type==='list'?Array.from({length:action==='generate'?1:Array.isArray(saved)?saved.length:1},()=>Object.fromEntries(f.items.map(i=>[i.key,'']))):action==='generate'?f?.template??'':f?.template??(current.proposed_fields?.[field]==='待作者确认'?'':current.proposed_fields?.[field]??'')]}))
  if(fields.includes('篇幅假设'))schema.篇幅假设=task.scaleLabel
  const effectiveMessage=input.message.trim()||(action==='polish'?'请润色当前阶段内容。':'请生成当前阶段内容。')
  const independent=action==='generate'
  let prior=independent?[]:conversation.messages.filter(m=>!m.superseded)
  if(input.regenerate===true){const last=prior.findLastIndex(m=>m.role==='user');if(last>=0)prior=prior.slice(0,last)}
  const instruction=effectiveMessage
  const outputShape={discussion:'简短说明',answers:schema}
  const dynamicPayload={
    authoringDraft:independent?{}:draft?.answers??{},
    references:sourceRecords.map(s=>({name:s.name,text:s.text})),
    previousDiscussion:prior.map(({role,content})=>({role,content})),
    unconfirmedCandidate:independent?null:conversation.candidate?.answers??null,
    ...(focusCharacter?{focusCharacter}:{}),
    selectedFields:input.selectedFields??null
  }
  const generationInput={...task,kind:'authoring',contextProfile:undefined,contextPhase:undefined,root,sessionId,taskType:'setting',connectionId:input.connectionId,presetId:input.presetId,
    contextVersion:3,contractId:'authoring-v1',instructions:instruction,outputSchemaId:'authoring-form-v1',outputSchema:outputShape,dynamicPayload,generationTime:time,generationSeed:seed,
    characterId:input.focusCharacterId,characterName:focusCharacter?.name,focusReference:focusCharacter?{name:focusCharacter.name,description:focusCharacter.description,personality:focusCharacter.personality}:undefined}
  generationInput.task=taskDescriptor({kind:'authoring',phase:input.phase,volume:task.volume,unit:task.unit,number:task.number,
    mode:action,instructions:instruction,targetLength:2500,contractId:'authoring-v1',outputSchemaId:'authoring-form-v1',outputSchema:outputShape})
  const generate=createWorkflowGenerator({connections:{resolve:async()=>model},builtinRevision:builtin})
  let diagnostics;for await(const chunk of generate({...generationInput,preview:true,...(compilationId?{compilationId}:{})}))diagnostics=chunk.diagnostics
  if(!diagnostics?.compilationId)throw Error('统一编译器没有返回冻结预览')
  if(diagnostics.blocked)return {...fail('AUTHORING_BUDGET_EXCEEDED','本轮完整资料与指令超过上下文预算，请调整范围或模型；没有自动裁剪正文。'),diagnostics,compilationId:diagnostics.compilationId}
  const store=createWorkflowStore(root),record=loadCompiledRequest(store,diagnostics.compilationId),request=new GenerationRequest(compiledWire(store,record),record.diagnostics?.parameters)
  const outbound=model.adapter.buildPayload(request,true)
  const compiled={envelope:{provenance:diagnostics.preset,budget:diagnostics.budget},worldbook:diagnostics.worldbook,snapshotHash:diagnostics.snapshotHash}
  const fingerprint=hash({scope:scope(input),message:input.message,action,draft,conversationRevision:conversation.revision,connectionRevision:model.revision,
    connectionId:model.profile.id,packet:workspace.packetDigest,gateHash:task.gateHash,compilationFingerprint:record.fingerprint,sourceIds:input.sourceIds??[]})
  return {ok:true,model,workspace,conversation,request,compiled,fields,schema,fingerprint,outbound,trimmed:0,action,draft,effectiveMessage,
    task,generationInput,diagnostics,compilationId:diagnostics.compilationId}
 }
 const service={
  read(root,input,sessionId){try {const conversation=load(root,input,sessionId);if(conversation.run?.state==='running'&&!running.has(key(root,input,sessionId)))conversation.run={...conversation.run,state:'interrupted',reason:'上次运行已中断，部分输出已保留。'};return {ok:true,conversation}}catch(error){return fail('AUTHORING_READ_FAILED',String(error.message??error))}},
  edit(root,input,sessionId) {
   try {
    if(running.has(key(root,input,sessionId)))return fail('AUTHORING_RUNNING','请等待当前生成结束后编辑候选。')
    const conversation=load(root,input,sessionId),candidate=conversation.candidate
    if(input.recover===true) {
     if(candidate||conversation.revision!==input.revision||conversation.run?.id!==input.runId)return fail('AUTHORING_EDIT_STALE','结果已变化，请重新读取后识别。')
     if(conversation.run.state!=='complete')return fail('AUTHORING_RESULT_INCOMPLETE','本轮没有完整结束，不能采用部分输出。请重新生成。')
     const context=conversation.run.resultContext??(!input.phase.startsWith('P6')?{fields:phaseEditorFields(input.phase).map(f=>f.key),schema:{}}:null)
     if(!context)return fail('AUTHORING_RESULT_INVALID','旧卷纲结果缺少字段信息，请重新生成。')
     recognize(conversation,input,context,root);conversation.run.resultRecovered=true;conversation.revision++
     save(root,input,sessionId,conversation);return {ok:true,conversation}
    }
    if(!candidate||conversation.revision!==input.revision||candidate.runId!==input.runId)return fail('AUTHORING_EDIT_STALE','候选已变化，请重新读取后编辑。')
    if(input.discard===true){conversation.candidate=null;conversation.run.resultStatus='discarded';conversation.revision++;save(root,input,sessionId,conversation);return {ok:true,conversation}}
    const answers=input.answers
    if(!answers||typeof answers!=='object'||Array.isArray(answers)||Buffer.byteLength(JSON.stringify(answers))>1024*1024)throw Error('候选必须是不超过 1 MiB 的字段对象。')
    if(Object.keys(answers).some(field=>!(candidate.fields??Object.keys(candidate.answers)).includes(field))||Object.values(answers).some(v=>v===null))throw Error('候选包含无效字段。')
    if(/^P[0-5]$/.test(input.phase))validatePhaseAnswers(input.phase,answers)
    const selectedFields=input.selectedFields??Object.keys(answers)
    if(!Array.isArray(selectedFields)||selectedFields.some(field=>!Object.hasOwn(answers,field)))throw Error('选中字段必须属于当前候选。')
    conversation.candidate={...candidate,answers,selectedFields:[...new Set(selectedFields)],editedAt:new Date().toISOString()};conversation.revision++
    save(root,input,sessionId,conversation)
    return {ok:true,conversation}
   }catch(error){return fail('AUTHORING_EDIT_FAILED',String(error.message??error))}
  },
  async preview(root,input,sessionId) {
   try {
    const time=new Date().toISOString(),seed=Math.floor(Math.random()*2147483647),built=await assemble(root,input,sessionId,time,seed)
    if(!built.ok)return built
    for(const [id,p] of previews)if(p.expiresAt<Date.now())previews.delete(id)
    if(previews.size>=64)return fail('AUTHORING_PREVIEW_LIMIT','待发送预览过多，请稍后重试。')
    const previewId=randomUUID(),expiresAt=Date.now()+15*60*1000
    previews.set(previewId,{root,sessionId,input:structuredClone(input),time,seed,built,expiresAt})
    return {ok:true,previewId,expiresAt,request:built.outbound,model:built.model.profile.model,connectionId:built.model.profile.id,preset:built.compiled.envelope.provenance,budget:built.compiled.envelope.budget,worldbook:built.compiled.worldbook,trimmedMessages:built.trimmed,diagnostics:built.diagnostics,compilationId:built.compilationId,packet:built.workspace.packet,packetDigest:built.workspace.packetDigest}
   }catch(error){return {...fail(error.code??'AUTHORING_PREVIEW_FAILED',String(error.message??error)),...(error.blockingItems?{blockingItems:error.blockingItems}:{})}}
  },
  async start(root,input,sessionId) {
   const pending={sessionId,root};starting.add(pending)
   let release,launched=false
   try {
   const id=key(root,input,sessionId)
   if(running.has(id))return fail('AUTHORING_RUNNING','当前阶段已有一轮生成，请先停止或等待结束。')
   const p=previews.get(input?.previewId)
   if(!p||p.root!==root||p.sessionId!==sessionId||p.expiresAt<Date.now())return fail('AUTHORING_PREVIEW_EXPIRED','发送预览已过期或不属于当前会话，请重新预览。')
    const check=await assemble(root,p.input,sessionId,p.time,p.seed,p.built.compilationId)
    const {previewId,...supplied}=input
    if(!check.ok||check.fingerprint!==p.built.fingerprint||hash(supplied)!==hash(p.input))return fail('AUTHORING_PREVIEW_STALE','预览后配置、资料或输入已变化，请重新预览。')
    if(running.has(id))return fail('AUTHORING_RUNNING','当前阶段正在生成。')
    release=acquireActivity(root)
    const token=new CancellationToken(),runId=randomUUID(),conversation=p.built.conversation
    if(p.input.regenerate===true){const last=conversation.messages.findLastIndex(m=>m.role==='user');if(last>=0)for(const message of conversation.messages.slice(last))message.superseded=true}
    conversation.revision++;conversation.messages.push({role:'user',content:p.built.effectiveMessage});conversation.messages.push({role:'assistant',content:'',runId});conversation.candidate=null
    conversation.run={id:runId,state:'running',sequence:0,partial:'',reason:'',startedAt:new Date().toISOString(),request:{model:p.built.model.profile.model,max_tokens:p.built.request.max_tokens},compilationId:p.built.compilationId,diagnostics:p.built.diagnostics,connectionId:p.built.model.profile.id,preset:p.built.compiled.envelope.provenance,resultContext:{fields:p.built.fields,schema:p.built.schema,packetDigest:p.built.workspace.packetDigest,action:p.built.action,draft:p.built.draft,scaleLabel:p.built.task.scaleLabel,...(p.built.action==='assist'&&input.phase.startsWith('P6')?{packet:p.built.workspace.packet}:{})}}
    save(root,p.input,sessionId,conversation);previews.delete(previewId);running.set(id,{token,conversation,sessionId,root})
    const done=execute(root,p.input,sessionId,p.built,conversation,token).finally(()=>{running.delete(id);release()})
    running.get(id).done=done;launched=true
    return {ok:true,runId}
   }catch(error){return {...fail(error.code==='PREVIEW_STALE'?'AUTHORING_PREVIEW_STALE':error.code??'AUTHORING_START_FAILED',String(error.message??error)),...(error.blockingItems?{blockingItems:error.blockingItems}:{})}}
   finally{starting.delete(pending);if(!launched)release?.()}
  },
  stop(root,input,sessionId){try{running.get(key(root,input,sessionId))?.token.cancel();return {ok:true}}catch{return fail('AUTHORING_STOP_FAILED','无法停止当前任务。')}},
  isRunning(sessionId){return [...starting,...running.values()].some(run=>run.sessionId===sessionId)},
  isRunningWork(root){return [...starting,...running.values()].some(run=>run.root===root)},
  invalidate(root){for(const[id,p]of previews)if(p.root===root)previews.delete(id)},
  dispose(){for(const run of running.values())run.token.cancel();previews.clear()},
 }
 async function execute(root,input,sessionId,built,conversation,token) {
  let text='',finish='',lastSaved=0
  try {
   for await(const chunk of built.model.adapter.stream(built.request,{cancellation:token})) {
    if(chunk.requestReset){text='';finish='';delete conversation.run.usage;delete conversation.run.usageNormalized;delete conversation.run.streamDiagnostics}
    text+=chunk.text??'';if(chunk.finish_reason)finish=mergeFinishReason(finish,chunk.finish_reason)
    if(chunk.usage){conversation.run.usage=mergeUsageSnapshot(conversation.run.usage,chunk.usage);conversation.run.usageNormalized=aggregateUsage([conversation.run.usage],built.model.profile.provider??null)}
    if(chunk.streamDiagnostics)conversation.run.streamDiagnostics=chunk.streamDiagnostics
    if(Buffer.byteLength(text)>2*1024*1024){token.cancel();throw Error('输出超过共创记录上限。')}
    conversation.run.partial=text;conversation.run.sequence++;conversation.messages.at(-1).content=text
    if(Date.now()-lastSaved>300){save(root,input,sessionId,conversation);lastSaved=Date.now()}
   }
   conversation.run.state=token.cancelled||finish==='cancelled'?'cancelled':finish==='stop'?'complete':'incomplete'
   if(conversation.run.state==='complete') {
    let current
    try{current=legacyAuthoringScope(input,getWorkflowSnapshot(root))}catch(error){throw workflowError('STALE_SOURCE','生成期间前置资料已失效，原回复已保留，请重新复核',error.blockingItems??[])}
    if(current.gateHash!==built.task.gateHash)throw workflowError('STALE_SOURCE','生成期间前置资料已变化，原回复已保留，请重新复核')
    const validate=createWorkflowGenerator({connections,builtinRevision:builtin})
    for await(const chunk of validate({...built.generationInput,preview:true,compilationId:built.compilationId}))void chunk
    conversation.run.usageNormalized??=aggregateUsage([null],built.model.profile.provider??null)
    try {
     recognize(conversation,input,conversation.run.resultContext,root)
    }catch(error){conversation.run.resultStatus='invalid';conversation.run.reason=String(error.message??error)}
   } else conversation.run.reason=conversation.run.state==='cancelled'?'生成已停止；部分输出已保留。':`输出未完成（${finish||'无结束标记'}），可以重新生成。`
  }catch(error){if(error.streamDiagnostics)conversation.run.streamDiagnostics=error.streamDiagnostics;conversation.run.state=token.cancelled?'cancelled':'failed';conversation.run.code=error.code??'AUTHORING_GENERATION_FAILED';if(token.cancelled)conversation.run.reason='生成已停止；部分输出已保留。';else{conversation.run.error=projectModelFailure(error,{source:built.model.source});conversation.run.reason=['STALE_SOURCE','PREVIEW_STALE','PREVIEW_MISSING','PREVIEW_INVALID'].includes(error.code)?error.message:conversation.run.error.reason}}
  finally {conversation.revision++;conversation.run.partial=text;conversation.run.finishedAt=new Date().toISOString();if(conversation.messages.length>256)conversation.messages=conversation.messages.slice(-256);try{save(root,input,sessionId,conversation)}catch{conversation.run.state='failed';conversation.run.reason='共创记录保存失败，请检查作品目录权限。'}}
 }
 return service
}
