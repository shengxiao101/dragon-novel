/** Delegate credentials and provider protocols to the Host; never export its key. */
import { createHash, randomUUID } from 'node:crypto'
import { GenerationChunk, collectStream, filterPayloadForCapabilities } from '../runtime/model-adapter.js'
import { ModelRequestError, projectModelFailure, projectStreamFailure } from '../runtime/model-failure.js'
import {traceSessionTransport} from './session-transport-diagnostics.js'
import {responseResultTool,readResponseToolResult} from './response-result-channel.js'
import {sessionMessageLayout} from './session-message-layout.js'
import {canonicalJson} from '../lib/json.js'
import {parseStructuredModelOutput} from './structured-model-output.js'

const IDLE_TIMEOUT_MS = 300_000
const MAX_DURATION_MS = 1_800_000

const fail=(code,reason)=>({ok:false,code,reason})
function service(host,name){try{return host?.get?.(name)??host?.[name]}catch{return undefined}}
const capabilities={supported:['temperature','max_tokens','stop']}
const positiveInteger=value=>Number.isInteger(value)&&value>0

class SessionAdapter {
 #llm
 #sessionId
 constructor(llm,sessionId,route,profile,revision){
  this.#llm=llm;this.#sessionId=sessionId;this.route=Object.freeze({...route})
  this.model=route.model;this.protocol='chat-completion';this.capabilities=capabilities
  this.workshopConnection={...profile,revision}
 }
 describe(){return {source:'session',provider:this.route.provider,model:this.model}}
 buildPayload(request,stream=true){
  if(request.prompt!==null&&request.prompt!==undefined)throw Error('SESSION_API_CHAT_MESSAGES_REQUIRED')
  const filtered=filterPayloadForCapabilities(request.toPayload({stream}),capabilities)
  if(!filtered.ok)throw Error(filtered.code)
  if(filtered.payload.model!==this.model)throw Error('SESSION_API_MODEL_CHANGED')
  return {...filtered.payload,provider:this.route.provider,...(this.route.reasoningEffort?{reasoningEffort:this.route.reasoningEffort}:{})}
 }
 async *stream(request,{cancellation}={}){
  const controller=new AbortController(),textBlocks=new Map(),reasoningBlocks=new Map(),transportTrace={}
  let cancellationSource='',cancelledAt,firstHostEventAt,lastHostEventAt,lastHostEventType='',failureFingerprint='',failureType='',hostDispatch
  const abort=source=>{if(!controller.signal.aborted){cancellationSource=source;cancelledAt=Date.now();controller.abort()}}
  const check=()=>{if(cancellation?.cancelled)abort('caller')}
  check();if(controller.signal.aborted){yield new GenerationChunk({finish_reason:'cancelled'});return}
  const responseContract=request.metadata?.responseContract,resultTool=responseResultTool(responseContract),resultCalls=[],toolStreams=new Set()
  let toolArgumentCharacters=0,toolArgumentBytes=0
  let observedText='',resultChannel='',resultCharacters=0
  let timedOut='',idleTimer,outputTokens=0,receivedCharacters=0,reasoningCharacters=0,toolCalls=0,finishKind='missing',recoveredUnknownTool=false
  const streamDiagnostic=()=>({source:'session',finishKind,textCharacters:receivedCharacters,reasoningCharacters,toolCalls,outputTokens,
    toolArgumentCharacters,toolArgumentBytes,incompleteToolCalls:toolStreams.size,
    ...(hostDispatch?{hostDispatch}:{}),...(firstHostEventAt?{firstHostEventAt,lastHostEventAt,lastHostEventType}:{}),
    ...(cancellationSource?{cancellationSource,cancelledAt}:{}),...(failureFingerprint?{failureFingerprint}:{}),...(failureType?{failureType}:{}),
    ...transportTrace,
    ...(resultTool?{resultChannel,resultCharacters,...(recoveredUnknownTool?{recoveredUnknownTool:true}:{})}:{}),...(resultCalls.length?{toolResults:resultCalls.map(block=>({name:block.name===resultTool?.name?resultTool.name:'unrecognized',argumentCharacters:typeof block.arguments==='string'?block.arguments.length:0}))}:{})})
  const rememberFailure=error=>{
    try{
      const value=error?.errorMessage??error?.message
      if(typeof value==='string')failureFingerprint=createHash('sha256').update(value).digest('hex')
      if(['Error','TypeError','SyntaxError','RangeError','ReferenceError','ModelRequestError','LlmError','AbortError','TimeoutError'].includes(error?.name))failureType=error.name
    }catch{/* Error observations must not replace the request outcome. */}
  }
  const terminal=finish=>Object.assign(new GenerationChunk({finish_reason:finish}),{streamDiagnostics:streamDiagnostic()})
  const expire=code=>{timedOut=code;abort(code==='SESSION_API_TIMEOUT'?'idle-timeout':'deadline')}
  const renewIdle=()=>{clearTimeout(idleTimer);idleTimer=setTimeout(()=>expire('SESSION_API_TIMEOUT'),IDLE_TIMEOUT_MS)}
  const checkTimeout=()=>{if(timedOut)throw Object.assign(new Error(timedOut),{code:timedOut})}
  const poll=setInterval(check,25),deadline=setTimeout(()=>expire('SESSION_API_DEADLINE_EXCEEDED'),MAX_DURATION_MS)
  renewIdle()
  try {
   const payload=this.buildPayload(request),config={...this.route,maxTokens:payload.max_tokens,...(payload.temperature!==undefined?{temperature:payload.temperature}:{}),...(payload.stop?{stop:payload.stop}:{})}
   const arranged=sessionMessageLayout(payload.messages)
   const dispatchText=arranged.map(message=>({role:message.role,content:message.content}))
   const countRoles=list=>list.reduce((counts,message)=>(counts[message.role]=(counts[message.role]??0)+1,counts),{})
   hostDispatch={stage:'host-options',messageCount:arranged.length,roles:countRoles(arranged),sourceRoles:countRoles(payload.messages),
     messageBytes:Buffer.byteLength(JSON.stringify(dispatchText)),messageHash:createHash('sha256').update(canonicalJson(dispatchText)).digest('hex'),
     maxTokens:payload.max_tokens,reasoningEffort:this.route.reasoningEffort??'provider-default',resultTool:resultTool?.name??null}
   const messages=arranged.map(message=>{
    if(!['system','user','assistant'].includes(message.role))throw Error('SESSION_API_ROLE_UNSUPPORTED')
    return Object.freeze({id:randomUUID(),role:message.role,content:[{type:'text',text:message.content}],source:message.role==='assistant'?{kind:'model',provider:this.route.provider,model:this.model}:{kind:'plugin',plugin:'dsh-novel-workshop'}})
   })
   // Freeze the provider dispatch for this call when the Host exposes prepareCall.
   const prepared=typeof this.#llm.prepareCall==='function'?await this.#llm.prepareCall(config,controller.signal):null
   checkTimeout()
   const options={...(prepared?.config??config),messages,...(resultTool?{tools:[resultTool]}:{}),sessionId:this.#sessionId,signal:controller.signal}
   const chunks=prepared?prepared.stream(options):this.#llm.stream(options)
   for await(const chunk of traceSessionTransport(chunks,transportTrace)){
    check();if(controller.signal.aborted){if(!cancellation?.cancelled)checkTimeout();yield terminal('cancelled');return}
    // Reasoning, usage and block events prove provider activity even without visible text.
    renewIdle()
    firstHostEventAt??=Date.now();lastHostEventAt=Date.now()
    lastHostEventType=['block-start','block-end','text-delta','reasoning-delta','thinking-delta','tool-call-delta','usage','finish'].includes(chunk.type)?chunk.type:'unknown'
    if(chunk.type==='text-delta'){
     const text=chunk.text??'';textBlocks.set(chunk.index,(textBlocks.get(chunk.index)??'')+text)
     receivedCharacters+=text.length;if(resultTool){observedText+=text;resultChannel='text';resultCharacters=observedText.length}yield new GenerationChunk({text})
    }else if(chunk.type==='block-end'&&chunk.block?.type==='text'){
     const final=chunk.block.text??'',emitted=textBlocks.get(chunk.index)??''
     // A Host can stream a prefix and supply the complete block at block-end.
     // Append only its missing suffix, never duplicate or silently drop it.
     if(final&&!final.startsWith(emitted))throw Object.assign(new Error('SESSION_API_TEXT_CONFLICT'),{code:'SESSION_API_TEXT_CONFLICT'})
     const text=final.slice(emitted.length)
     if(text){textBlocks.set(chunk.index,final);receivedCharacters+=text.length;if(resultTool){observedText+=text;resultChannel='text';resultCharacters=observedText.length}yield new GenerationChunk({text})}
    }else if(['reasoning-delta','thinking-delta'].includes(chunk.type)){
     const length=chunk.text?.length??0;reasoningCharacters+=length;reasoningBlocks.set(chunk.index,(reasoningBlocks.get(chunk.index)??0)+length)
    }else if(chunk.type==='block-end'&&['reasoning','thinking'].includes(chunk.block?.type)){
     reasoningCharacters+=Math.max(0,(chunk.block.text?.length??0)-(reasoningBlocks.get(chunk.index)??0))
    }else if(chunk.type==='block-start'&&chunk.blockType==='tool-call'){toolStreams.add(chunk.index)}
    else if(chunk.type==='tool-call-delta'){
     toolStreams.add(chunk.index)
     if(typeof chunk.argumentsDelta==='string'){toolArgumentCharacters+=chunk.argumentsDelta.length;toolArgumentBytes+=Buffer.byteLength(chunk.argumentsDelta)}
    }else if(chunk.type==='block-end'&&chunk.block?.type==='tool-call'){toolStreams.delete(chunk.index);toolCalls++;resultCalls.push(chunk.block)}
    else if(chunk.type==='usage'){
     if(Number.isFinite(chunk.usage?.outputTokens))outputTokens=chunk.usage.outputTokens
     const counts=chunk.usage??{},usage={...counts}
     const known=value=>Number.isFinite(value)&&value>=0
     for(const [from,to] of [['inputTokens','prompt_tokens'],['outputTokens','completion_tokens'],['totalTokens','total_tokens'],['cacheReadTokens','prompt_cache_hit_tokens'],['cacheWriteTokens','cache_creation_input_tokens']])if(known(counts[from])&&usage[to]===undefined&&!(from==='inputTokens'&&counts.input_tokens!==undefined))usage[to]=counts[from]
     // Keep the provider-neutral aliases alongside the compatibility fields.
     // The audit normalizer accepts both, and the generation result/UI exposes
     // these names for adapters that already use the Host vocabulary.
     if(known(counts.cacheReadTokens))usage.cacheReadTokens=counts.cacheReadTokens
     if(known(counts.cacheWriteTokens))usage.cacheWriteTokens=counts.cacheWriteTokens
     // The Host's pi-ai usage separates uncached input, cache reads and writes.
     if(counts.prompt_tokens===undefined&&counts.input_tokens===undefined&&known(counts.inputTokens)&&(known(counts.cacheReadTokens)||known(counts.cacheWriteTokens))){
      const writes=known(counts.cacheWriteTokens)?counts.cacheWriteTokens:0
      usage.prompt_tokens=counts.inputTokens+(known(counts.cacheReadTokens)?counts.cacheReadTokens:0)+writes
      usage.prompt_cache_miss_tokens=counts.inputTokens+writes
      usage.cacheMissTokens=counts.inputTokens+writes
     }
     yield new GenerationChunk({usage})
    }else if(chunk.type==='finish'){
     const kind=chunk.reason?.kind
     finishKind=['stop','max-tokens','aborted','error','tool-calls'].includes(kind)?kind:'unknown'
     if(kind==='error'){
      // Some Host versions put the failure directly on the reason, while
      // others wrap it under `failure` (and pi-ai may call the text
      // `errorMessage`).  Keep the whole shape so model-failure can classify
      // flattened transport/quota/context errors instead of losing them.
      const failure=chunk.reason?.failure??chunk.reason??{}
      rememberFailure(failure)
      const failureMessage=failure?.message??failure?.errorMessage??failure?.error?.message
      const exhausted=failure?.code==='PI_AI_ERROR'&&failureMessage==='Response incomplete without a provider reason'&&outputTokens>=payload.max_tokens
      throw new ModelRequestError(projectModelFailure(exhausted?{code:'OUTPUT_LIMIT_REACHED'}:failure,{source:'session'}))
     }
     if(toolStreams.size&&['stop','tool-calls'].includes(kind))throw Object.assign(new Error('SESSION_API_RESULT_INVALID'),{code:'SESSION_API_RESULT_INVALID'})
     if(kind==='tool-calls'||kind==='stop'&&toolCalls){
      // A provider tool that is unrelated to the validation contract is a
      // provider capability/format failure. Reserve the session-specific code
      // for a recognized validation tool that is missing, duplicated, or
      // otherwise violates this session's result protocol.
      if(!resultTool)throw Object.assign(new Error('PROVIDER_TOOL_CALL_ERROR'),{code:'PROVIDER_TOOL_CALL_ERROR'})
      if(resultCalls.length!==1)throw Object.assign(new Error('SESSION_API_UNEXPECTED_TOOL_CALL'),{code:'SESSION_API_UNEXPECTED_TOOL_CALL'})
      let resultBlock=resultCalls[0]
      try {
       // A few Host/provider combinations preserve the declared arguments but
       // lose the function name and expose `unrecognized`. Recover only when
       // the arguments pass the exact declared result schema; never accept an
       // unknown tool by name alone.
       if(resultBlock.name==='unrecognized'){
        const recovered={...resultBlock,name:resultTool.name}
        const text=readResponseToolResult(recovered,responseContract)
        resultBlock=recovered;recoveredUnknownTool=true
        resultChannel='tool-recovered';resultCharacters=text.length
        let other
        try{other=parseStructuredModelOutput(observedText)}catch{}
        if(other&&typeof other==='object'&&canonicalJson(other)!==text)throw Object.assign(new Error('SESSION_API_RESULT_CONFLICT'),{code:'SESSION_API_RESULT_CONFLICT'})
        if(!other||typeof other!=='object')yield new GenerationChunk({text})
        yield terminal('stop');return
       }
      } catch(error) {
       if(recoveredUnknownTool)throw error
       // Fall through to the normal decoder so invalid unknown calls retain
       // the established SESSION_API_UNEXPECTED_TOOL_CALL code.
      }
      const text=readResponseToolResult(resultBlock,responseContract)
      // A prose preamble is not a second result. Two different JSON results
      // are ambiguous and must never be silently resolved by choosing one.
      let other
      try{other=parseStructuredModelOutput(observedText)}catch{}
      if(other&&typeof other==='object'&&canonicalJson(other)!==text)throw Object.assign(new Error('SESSION_API_RESULT_CONFLICT'),{code:'SESSION_API_RESULT_CONFLICT'})
      resultChannel='tool';resultCharacters=text.length
      if(!other||typeof other!=='object')yield new GenerationChunk({text})
      yield terminal('stop');return
     }
     if(finishKind==='unknown')throw Object.assign(new Error('SESSION_API_FINISH_UNSUPPORTED'),{code:'SESSION_API_FINISH_UNSUPPORTED'})
     yield terminal(kind==='stop'?'stop':kind==='max-tokens'?'length':'cancelled');return
    }
   }
   checkTimeout()
   yield terminal(cancellation?.cancelled?'cancelled':'no_termination')
  }catch(error){
   if(cancellation?.cancelled)yield new GenerationChunk({finish_reason:'cancelled'})
   else {
    if(!failureFingerprint)rememberFailure(error)
    const diagnostic=projectStreamFailure(timedOut?{code:timedOut}:error,{source:'session',receivedCharacters})
    if(transportTrace.transportCause&&!diagnostic.transportCause){
     diagnostic.transportCause=transportTrace.transportCause
     diagnostic.reason+=`（传输观察：${transportTrace.transportCause}）`
    }
    throw Object.assign(new ModelRequestError(diagnostic),{streamDiagnostics:streamDiagnostic()})
   }
  }finally{clearInterval(poll);clearTimeout(idleTimer);clearTimeout(deadline);controller.abort()}
 }
 generate(request,options={}){return collectStream(this.stream(request,options),{...options,model:this.model})}
}

export async function resolveSessionConnection({host,sessionId,revision,frozenProfile}){
 try {
  const llm=service(host,'llm')
  if(typeof llm?.stream!=='function')return fail('SESSION_API_UNAVAILABLE','当前宿主未提供会话 LLM 接口，请检查宿主模型服务。')
  if(typeof sessionId!=='string'||!sessionId)return fail('SESSION_API_SESSION_REQUIRED','沿用会话 API 需要有效的当前会话。')
  const agent=service(host,'agents')?.get?.(sessionId),session=service(host,'sessions')?.get?.(sessionId)??agent?.session
  if(!session)return fail('SESSION_API_SESSION_REQUIRED','当前会话不可用，请重新打开会话后生成。')
  const selection=service(host,'sessionProjections')?.stateOf?.(session,'modelSelection')
  const header=typeof session.requestHeader==='function'?session.requestHeader():undefined
  const logged=header?.config
  const chosen=frozenProfile??selection?.pending??(logged?{provider:logged.provider,model:logged.model,...(logged.reasoningEffort!==undefined&&header.adapterDefaults?.reasoningEffort!==true?{reasoningEffort:logged.reasoningEffort}:{}),...(positiveInteger(logged.maxTokens)&&header.adapterDefaults?.maxTokens!==true?{maxTokens:logged.maxTokens}:{})}:undefined)
   ??(agent?.options?.provider&&agent.options.model?agent.options:undefined)
   ??service(host,'agentDefaultModel')?.currentSelection?.()
  if(typeof chosen?.provider!=='string'||!chosen.provider.trim()||typeof chosen?.model!=='string'||!chosen.model.trim())return fail('SESSION_API_MODEL_REQUIRED','会话尚未配置模型，请先在宿主选择提供方和模型。')
  const sessionOutput=positiveInteger(chosen.maxTokens)?chosen.maxTokens:logged?.provider===chosen.provider&&logged?.model===chosen.model&&header.adapterDefaults?.maxTokens!==true&&positiveInteger(logged.maxTokens)?logged.maxTokens:undefined
  const proposed=frozenProfile?{provider:frozenProfile.provider,model:frozenProfile.model,reasoningEffort:frozenProfile.reasoningEffort,maxTokens:frozenProfile.outputReserve}:{provider:chosen.provider,model:chosen.model,...(typeof chosen.reasoningEffort==='string'&&chosen.reasoningEffort?{reasoningEffort:chosen.reasoningEffort}:{}),...(sessionOutput!==undefined?{maxTokens:sessionOutput}:{})}
  const resolved=typeof llm.resolveCallConfig==='function'?await llm.resolveCallConfig(proposed):proposed
  const route={provider:resolved.provider,model:resolved.model,...(resolved.reasoningEffort?{reasoningEffort:resolved.reasoningEffort}:{})}
  const info=typeof llm.resolveModelInfo==='function'?await llm.resolveModelInfo(route.provider,route.model):undefined
  const contextLimit=Number.isInteger(info?.context?.contextWindow)&&info.context.contextWindow>=512?info.context.contextWindow:32768
  // Match the Host pi-ai default (32768) when no output control was declared,
  // leaving input room for hosts which cannot report their context capacity.
  const desiredOutput=positiveInteger(resolved.maxTokens)?resolved.maxTokens:positiveInteger(info?.defaultMaxTokens)?info.defaultMaxTokens:Math.min(32768,Math.floor(contextLimit/2))
  const outputReserve=Math.min(desiredOutput,contextLimit-128,200000)
  const profile={id:'session-api',name:'沿用会话 API',...route,protocol:'chat-completion',contextLimit,outputReserve,capabilities,source:'session'}
  const fingerprint=`${revision}:session:${createHash('sha256').update(JSON.stringify({sessionId,route,contextLimit,outputReserve})).digest('hex')}`
  return {ok:true,source:'session',profile,revision:fingerprint,adapter:new SessionAdapter(llm,sessionId,route,profile,fingerprint)}
 }catch(error){
  const diagnostic=projectModelFailure(error,{source:'session'})
  if(diagnostic.code!=='SESSION_API_GENERATION_FAILED')return {ok:false,...diagnostic}
  return fail('SESSION_API_MODEL_REQUIRED','会话模型解析失败，请检查宿主的提供方、模型与凭据配置。')
 }
}
