import {answerPrefix} from '../novel-contracts/model-response.mjs'
import {mergeUsageSnapshot} from '../novel-contracts/usage-snapshot.mjs'
import {randomUUID} from 'node:crypto'
import {projectModelFailure,ModelRequestError,responseRefusalCode} from '../novel-domain/legacy/src/runtime/model-failure.js'
import {aggregateUsage} from '../novel-domain/legacy/src/host/unified-context-budget.js'
const transient=new Set(['TRANSPORT','STREAM_INTERRUPTED','TIMEOUT','SERVER','RATE_LIMIT','STREAM_CLOSED','EMPTY_RESPONSE'])
export function canReconnect(error){const d=projectModelFailure(error);return !(d.httpStatus>=400&&d.httpStatus<500&&![408,425,429].includes(d.httpStatus))&&![501,505].includes(d.httpStatus)&&(transient.has(d.code)||d.httpStatus===408||d.httpStatus===425)}
export async function reconnectWait(ms,token,signal){for(let left=ms;left>0;left-=50){if(token?.cancelled||signal?.aborted)return false;await new Promise(resolve=>setTimeout(resolve,Math.min(left,50)))}return !token?.cancelled&&!signal?.aborted}
export function reconnectDelay(error,attempt,delays=[1000,2000,4000,8000]){let advised=Number(error.retryAfter);if(!Number.isFinite(advised))advised=(Date.parse(error.retryAfter)-Date.now())/1000;return Number.isFinite(advised)&&advised>0?Math.min(60000,Math.max(delays[attempt-1],advised*1000)):delays[attempt-1]}
/** A single logical request owns four reconnects. Partial streams use explicit resets. */
export function withReconnect(adapter,{onProgress=()=>{},wait=reconnectWait,delays=[1000,2000,4000,8000],now=()=>performance.now()}={}){
 adapter.maxRetries=0
 const originalStream=adapter.stream.bind(adapter),originalGenerate=adapter.generate?.bind(adapter)
 const progress=value=>{try{onProgress(value)}catch{}}
 const delayFor=(error,attempt)=>reconnectDelay(error,attempt,delays)
 adapter.stream=async function*(request,options={}){
  const requestId=randomUUID();let usage,attempt=0,finished=false,omitStreamUsage=false
  try{for(;;){
   if(options.cancellation?.cancelled||options.signal?.aborted){yield {text:'',finish_reason:'cancelled'};return}
   const started=now()
   let finish='',attemptUsage,prefix=answerPrefix()
   try{
    for await(const chunk of originalStream(request,omitStreamUsage?{...options,omitStreamUsage}:options)){
      if(chunk.streamUsageFallback)omitStreamUsage=true
      prefix.push(chunk.text)
      if(chunk.usage)attemptUsage=mergeUsageSnapshot(attemptUsage,chunk.usage)
      if(chunk.finish_reason)finish=chunk.finish_reason
      yield chunk.usage&&usage?.length?{...chunk,usage:aggregateUsage([...usage,attemptUsage])}:chunk.usage?{...chunk,usage:attemptUsage}:chunk
    }
    if(!finish)throw Object.assign(new Error('响应流提前结束'),{code:'STREAM_CLOSED'})
    finished=true;return
   }catch(error){
    if(options.cancellation?.cancelled||options.signal?.aborted){yield {text:'',finish_reason:'cancelled'};return}
    // A refusal may arrive as plain text before the transport breaks. Check
    // it before resetting the attempt, while the original text is available.
    const refusal=finish==='content_filter'?'CONTENT_FILTER':responseRefusalCode(prefix.text)
    const diagnostic=projectModelFailure(refusal?{code:refusal}:error)
    const retryable=!refusal&&canReconnect(error)
    if(attempt>=4||!retryable)throw new ModelRequestError({...diagnostic,errorId:requestId,requestId,model:adapter.model,reconnects:attempt,retryTerminal:true,retryExhausted:retryable,attemptUsages:[...(usage??[]),attemptUsage??null]})
    const elapsedMs=Math.round(now()-started)
    usage=[...(usage??[]),attemptUsage??null];attempt++
    const delay=delayFor(error,attempt)
    progress({requestId,state:'reconnecting',attempt,max:4,delayMs:delay,model:adapter.model})
    if(!await wait(delay,options.cancellation,options.signal)||options.cancellation?.cancelled||options.signal?.aborted){yield {text:'',finish_reason:'cancelled'};return}
    // Preserve the previous fragment while the author can still cancel backoff.
    yield {text:'',requestReset:true,reconnect:{requestId,attempt,max:4,elapsedMs,code:diagnostic.code},attemptUsages:usage,usage:aggregateUsage([...usage,null])}
   }
  }}finally{progress({requestId,state:finished?'connected':'ended',attempt,max:4})}
 }
 if(originalGenerate)adapter.generate=async(request,options={})=>{const requestId=randomUUID();let attempt=0;try{for(;;){if(options.cancellation?.cancelled||options.signal?.aborted)return {text:'',finish_reason:'cancelled'};try{return await originalGenerate(request,options)}catch(error){if(options.cancellation?.cancelled||options.signal?.aborted)return {text:'',finish_reason:'cancelled'};if(attempt>=4||!canReconnect(error))throw new ModelRequestError({...projectModelFailure(error),errorId:requestId,requestId,model:adapter.model,reconnects:attempt,retryTerminal:true,retryExhausted:canReconnect(error)});attempt++;progress({requestId,state:'reconnecting',attempt,max:4});if(!await wait(delayFor(error,attempt),options.cancellation,options.signal))return {text:'',finish_reason:'cancelled'}}}}finally{progress({requestId,state:'ended',attempt,max:4})}}
 return adapter
}
