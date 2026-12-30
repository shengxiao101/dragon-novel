import {endpointUrl} from '../novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {ModelRequestError,projectModelFailure} from '../novel-domain/legacy/src/runtime/model-failure.js'
import {canReconnect,reconnectDelay,reconnectWait} from './reconnect.mjs'
import {MAX_CONFIGURED_MODELS,MAX_MODEL_TOKENS} from './provider-records.mjs'

// Only explicit capability fields are accepted. IDs and token usage are not limits.
export function modelLimits(item){
  const positive=values=>values.filter(value=>typeof value==='number'||typeof value==='string'&&/^\d+$/.test(value)).map(Number).filter(value=>Number.isSafeInteger(value)&&value>0&&value<=MAX_MODEL_TOKENS)
  const contexts=positive([item?.context_length,item?.context_window,item?.max_context_length,item?.contextLimit,item?.top_provider?.context_length,item?.limits?.context_length,item?.limits?.context_window])
  const outputs=positive([item?.max_output_tokens,item?.max_completion_tokens,item?.outputReserve,item?.top_provider?.max_completion_tokens,item?.top_provider?.max_output_tokens,item?.limits?.max_output_tokens])
  return {...(contexts.length?{contextLimit:Math.min(...contexts)}:{}),...(outputs.length?{outputReserve:Math.min(...outputs)}:{})}
}

export function modelCatalogUrl(baseUrl) {
  const url=new URL(baseUrl)
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('模型地址无效')
  const value=url.href.replace(/\/+$/,'')
  if(url.origin==='https://api.deepseek.com'&&url.pathname==='/')return `${value}/models`
  if(/\/(?:models|completions|responses)$/.test(value)&&!value.endsWith('/chat/completions'))return value.replace(/\/(?:models|completions|responses)$/,'/models')
  return endpointUrl(value).replace(/\/chat\/completions$/,'/models')
}

async function readModelJson(url,profile,signal,fetchImpl){
  const response=await fetchImpl(url,{method:'GET',redirect:'error',credentials:'omit',headers:{Authorization:`Bearer ${profile.apiKey}`,Accept:'application/json'},signal})
  if(!response.ok){await response.body?.cancel();throw Object.assign(Error(`ADAPTER_HTTP_ERROR: status=${response.status}`),{httpStatus:response.status,retryAfter:response.headers.get('retry-after')})}
  let bytes=0,text=''
  const decoder=new TextDecoder('utf-8',{fatal:true})
  for await(const part of response.body??[]){bytes+=part.byteLength;if(bytes>2*1024*1024)throw Object.assign(Error('模型目录过大，请手动添加模型'),{code:'MODEL_CATALOG_INVALID'});text+=decoder.decode(part,{stream:true})}
  try{return JSON.parse(text+decoder.decode())}catch(error){if(error.code==='ERR_ENCODING_INVALID_ENCODED_DATA')throw error;throw Object.assign(Error('接口未返回有效模型数据，请手动添加模型'),{code:'MODEL_CATALOG_INVALID'})}
}

function catalogData(data){
  if(!Array.isArray(data?.data)||data.data.length>10000)throw Object.assign(Error('模型目录格式不受支持，请手动添加模型'),{code:'MODEL_CATALOG_INVALID'})
  const models=[...new Set(data.data.map(item=>item?.id).filter(id=>typeof id==='string'&&id.trim()&&id.length<=256&&!/[\u0000-\u001f\u007f]/.test(id)))].sort((a,b)=>a.localeCompare(b))
  const allowed=new Set(models),limits=new Map()
  for(const item of data.data){
    if(!allowed.has(item?.id))continue
    const previous=limits.get(item.id)??{},next=modelLimits(item)
    for(const key of ['contextLimit','outputReserve'])if(next[key]!==undefined)previous[key]=Math.min(previous[key]??Infinity,next[key])
    if(Object.keys(previous).length)limits.set(item.id,previous)
  }
  return {models,modelLimits:Object.fromEntries(limits)}
}

function usableOutput(values,contextLimit=values.contextLimit){
  return contextLimit!==undefined&&values.outputReserve>=contextLimit?undefined:values.outputReserve
}

/** Only explicit discovery performs GET /models. It never modifies saved models. */
export async function fetchModelCatalog(profile,{signal,fetchImpl=fetch,wait=reconnectWait}={}) {
  const url=modelCatalogUrl(profile.baseUrl)
  for(let attempt=0;;attempt++) {
    signal?.throwIfAborted()
    try {
      const timeout=AbortSignal.timeout(15000),requestSignal=signal?AbortSignal.any([signal,timeout]):timeout
      const data=await readModelJson(url,profile,requestSignal,fetchImpl)
      return {ok:true,...catalogData(data),fetchedAt:new Date().toISOString()}
    }catch(error) {
      if(signal?.aborted)throw signal.reason
      if(error.code==='MODEL_CATALOG_INVALID')throw error
      if(error.code==='ERR_ENCODING_INVALID_ENCODED_DATA')throw Object.assign(Error('模型目录包含无效文本，请手动添加模型'),{code:'MODEL_CATALOG_INVALID'})
      const classified=error.name==='TimeoutError'?error:error instanceof TypeError?Object.assign(Error('网络连接失败'),{code:'TRANSPORT',cause:error}):error
      const diagnostic=projectModelFailure(classified)
      if(attempt>=4||!canReconnect(classified))throw new ModelRequestError({...diagnostic,reconnects:attempt,retryTerminal:true})
      if(!await wait(reconnectDelay(error,attempt+1),null,signal))throw Object.assign(Error('已取消获取模型'),{code:'CANCELLED'})
    }
  }
}

/** Optional metadata lookup. Keep catalog values, only request missing fields. */
export async function discoverModelLimits(profile,modelIds,{known,signal,fetchImpl=fetch}={}){
  if(!Array.isArray(modelIds)||modelIds.length>MAX_CONFIGURED_MODELS)throw Error('待查询的模型列表无效')
  const ids=[...new Set(modelIds)].filter(id=>typeof id==='string'&&id.trim()&&id.length<=256&&!/^(?:\.|\.\.)$|[\u0000-\u001f\u007f]/.test(id))
  if(!ids.length)return known??{}
  const url=modelCatalogUrl(profile.baseUrl),timeout=AbortSignal.timeout(6000),requestSignal=signal?AbortSignal.any([signal,timeout]):timeout
  const read=async endpoint=>{try{return await readModelJson(endpoint,profile,requestSignal,fetchImpl)}catch {signal?.throwIfAborted();return null}}
  if(known===undefined){const data=await read(url);known=Array.isArray(data?.data)&&data.data.length<=10000?catalogData(data).modelLimits:{}}
  const limits=new Map(Object.entries(known).map(([id,values])=>[id,values.outputReserve!==undefined&&usableOutput(values)===undefined?{contextLimit:values.contextLimit}:values]))
  const pending=ids.filter(id=>{const values=limits.get(id)??{};return !values.contextLimit||usableOutput(values)===undefined})
  await Promise.all(Array.from({length:Math.min(6,pending.length)},async()=>{
    while(pending.length&&!requestSignal.aborted){
      const id=pending.shift(),item=await read(`${url}/${encodeURIComponent(id)}`)
      const listed=limits.get(id)??{},detail=item?.id===id?modelLimits(item):{}
      const contextLimit=listed.contextLimit??detail.contextLimit
      const outputReserve=usableOutput(listed,contextLimit)??usableOutput(detail,contextLimit)
      if(contextLimit!==undefined||outputReserve!==undefined)limits.set(id,{...(contextLimit!==undefined?{contextLimit}:{}),...(outputReserve!==undefined?{outputReserve}:{})})
    }
  }))
  signal?.throwIfAborted()
  return Object.fromEntries(limits)
}
