import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
import { GenerationRequest, CancellationToken, mergeFinishReason, streamUsageOption } from '../runtime/model-adapter.js'
import { createRevision } from '../compat/preset-revision.js'
import { buildMacroEnvironment } from '../compat/preset-compile.js'
import {createPromptSnapshot,compilePrompt,taskDescriptor} from './unified-prompt-builder.js'
import {aggregateUsage} from './unified-context-budget.js'
import {parseStructuredModelOutput} from './structured-model-output.js'
import {sha256Text} from '../lib/hashing.js'
import {canonicalJson} from '../lib/json.js'
import {builtinWorkflowRevision} from './workflow-v2-model.js'

const fail = (code, reason) => ({ ok: false, code, reason })
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(id)
function fields(value) {
 if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.title !== 'string' || typeof value.idea !== 'string') return null
 const title=value.title.normalize('NFC').trim(),idea=value.idea.trim()
 if (!title || title.length>80 || /[<>:"/\\|?*\x00-\x1f]/u.test(title) || /[. ]$/u.test(title) || /^\.+$/u.test(title) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(title) || !idea || Buffer.byteLength(idea)>60000) return null
 return {title,idea}
}
/** Suggest only editable form content. No project, binding or file is created. */
export function createWorkSuggestionService({connections}={}) {
 const running=new Map()
 async function suggest(input={},sessionId) {
  if(typeof sessionId!=='string'||!sessionId.trim())return fail('WORK_SESSION_REQUIRED','生成灵感需要有效的当前会话。')
  if(!validId(input?.requestId))return fail('WORK_SUGGESTION_INPUT_INVALID','灵感请求标识无效，请重新点击生成。')
  if(running.has(sessionId))return fail('WORK_SUGGESTION_RUNNING','本会话正在生成书名与想法，请先停止或等待完成。')
  if((input.title!==undefined&&typeof input.title!=='string')||(input.idea!==undefined&&typeof input.idea!=='string'))return fail('WORK_SUGGESTION_INPUT_INVALID','书名与创作想法必须是文本。')
  const title=(input.title??'').trim(),idea=(input.idea??'').trim(),mode=title||idea?'polish':'generate'
  if(title.length>80||Buffer.byteLength(idea)>60000)return fail('WORK_SUGGESTION_INPUT_INVALID','书名不能超过 80 字符，创作想法不能超过 60 KiB。')
  const state={requestId:input.requestId,token:new CancellationToken(),timedOut:false,text:''}
  running.set(sessionId,state)
  const timeout=setTimeout(()=>{state.timedOut=true;state.token.cancel()},120000)
  const retained=(code,reason)=>({...fail(code,reason),raw:state.text,...(state.diagnostics?{diagnostics:state.diagnostics}:{}),...(state.usageNormalized?{usageNormalized:state.usageNormalized}:{})})
  const cancelled=()=>retained(state.timedOut?'WORK_SUGGESTION_TIMEOUT':'WORK_SUGGESTION_CANCELLED',state.timedOut?'生成超时，原文已保留，请重试。':'已停止生成，原文已保留。')
  try {
   const model=await connections.resolve({connectionId:input.connectionId,taskType:'setting',sessionId})
   if(state.token.cancelled)return cancelled()
   if(!model.ok)return model
   let revision
   try {
    if(input.presetText!==undefined&&(typeof input.presetText!=='string'||Buffer.byteLength(input.presetText)>2*1024*1024))throw Error('preset')
    revision=input.presetText?createRevision({sourceName:typeof input.presetName==='string'?input.presetName:'新作预设.json',rawText:input.presetText}):builtinWorkflowRevision()
   } catch {return fail('WORK_SUGGESTION_INVALID_PRESET','预设文件无法解析，请更换 JSON 文件或移除预设。')}
   const instruction=''
   const requested=Number(revision.normalized?.openai_max_tokens)
   const outputLimit=Math.min(2048,model.profile.outputReserve,Number.isInteger(requested)&&requested>0?requested:2048)
   const taskInput={kind:'work-suggestion',contractId:'work-suggestion-v1',contextProfile:'projectless',mode,instructions:instruction,dynamicPayload:{title,idea},targetLength:300,
    task:taskDescriptor({kind:'work-suggestion',contractId:'work-suggestion-v1',mode,instructions:instruction,targetLength:300})}
   const context=compilePrompt(createPromptSnapshot(taskInput,{
    generalGenerationRules:model.profile.generalGenerationRules,
    skills:model.profile.skills,
   }))
   const taskContract=context.taskContract
   // The instruction and editable idea already live in block ⑪. Keep
   // preset macro slots empty so a suggestion request has one authoritative
   // task channel and a stable prefix.
   const compiled=compilePrompt(context,{revision,environment:buildMacroEnvironment({author:'作者',persona:{name:'作者'},scene:'',recentMessages:[]}),profile:{...model.profile,presetEnabled:!!input.presetText},outputLimit})
   if(!compiled.ok)return compiled
   state.diagnostics={model:model.profile.model,connectionId:model.profile.id,taskContract:{id:taskContract.id,version:taskContract.version,kind:taskContract.kind},preset:compiled.compiled.envelope.provenance,budget:compiled.budget,
    snapshotHash:compiled.contextAudit.snapshotHash,configHash:sha256Text(canonicalJson({connectionId:model.profile.id,connectionRevision:model.revision,model:model.profile.model,protocol:model.profile.protocol,contextLimit:model.profile.contextLimit,outputReserve:model.profile.outputReserve,presetHash:revision.rawHash,parameters:compiled.compiled.envelope.parameters})),
    promptAudit:compiled.contextAudit.promptAudit,compiledContext:{blocks:compiled.contextAudit.blocks},worldbookTrace:compiled.contextAudit.worldbookTrace}
   if(compiled.blocked)return retained('WORK_SUGGESTION_BUDGET_EXCEEDED','输入与预设超过模型上下文预算，请缩短创作想法或更换模型。')
   const request=new GenerationRequest({...compiled.wire,...streamUsageOption(model.profile)},compiled.compiled.envelope.parameters)
   let text='',finish=null
   for await(const chunk of model.adapter.stream(request,{cancellation:state.token})) {
    if(state.token.cancelled)return cancelled()
    if(chunk.requestReset){text='';finish='';delete state.usage;delete state.usageNormalized;delete state.streamDiagnostics}
    text+=chunk.text??'';finish=mergeFinishReason(finish,chunk.finish_reason);state.text=text
    if(chunk.usage){state.usage=mergeUsageSnapshot(state.usage,chunk.usage);state.usageNormalized=aggregateUsage([state.usage],model.profile.provider??null)}
    if(Buffer.byteLength(text)>128*1024){state.token.cancel();return retained('WORK_SUGGESTION_RESPONSE_INVALID','模型返回内容过长，原文已保留。')}
   }
   if(state.token.cancelled||finish==='cancelled')return cancelled()
   if(finish!=='stop')return retained('WORK_SUGGESTION_INCOMPLETE','模型输出未完整结束，原文已保留，请重试或增加输出上限。')
   let value
   try {value=parseStructuredModelOutput(text,{label:'书名与想法',matchesResult:value=>value?.title!==undefined||value?.idea!==undefined})}catch{return retained('WORK_SUGGESTION_RESPONSE_INVALID','模型未返回唯一完整的书名与想法，原文已保留，请重试。')}
   const result=fields(value)
   return result?{ok:true,...result,mode,model:model.profile.model,diagnostics:state.diagnostics,usageNormalized:state.usageNormalized??aggregateUsage([null],null)}:retained('WORK_SUGGESTION_RESPONSE_INVALID','模型返回的书名或创作想法无效，原文已保留，请重试。')
  } catch {return state.token.cancelled?cancelled():retained('WORK_SUGGESTION_FAILED','生成失败，原文已保留，请检查模型 API 设置后重试。')}
  finally {clearTimeout(timeout);if(running.get(sessionId)===state)running.delete(sessionId)}
 }
 return {suggest,isRunning:sessionId=>running.has(sessionId),stop(input={},sessionId){if(typeof sessionId!=='string'||!sessionId)return fail('WORK_SESSION_REQUIRED','停止生成需要有效会话。');const current=running.get(sessionId);const stopped=!!current&&current.requestId===input?.requestId;if(stopped)current.token.cancel();return{ok:true,stopped}},dispose(){for(const current of running.values())current.token.cancel();running.clear()}}
}
