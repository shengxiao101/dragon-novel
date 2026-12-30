/** Transport ownership: connections and network adapters never assemble prompts. */
import {connectionCapabilities,createConnectionService as legacyConnections} from '../novel-domain/legacy/src/host/workshop-connections.js'
import {OpenAICompatibleAdapter} from '../novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {withReconnect} from './reconnect.mjs'
import {discoverModelLimits,fetchModelCatalog} from './model-catalog.mjs'
import {createFetchTransports} from './fetch-transports.mjs'
import {GenerationRequest,CancellationToken,streamUsageOption} from '../novel-domain/legacy/src/runtime/model-adapter.js'
import {checkedModelStream} from '../novel-domain/legacy/src/runtime/model-failure.js'
import {formatTextPrompt} from '../novel-domain/legacy/src/runtime/text-completion.js'

export function createConnectionService(options){
  const transports=options.networkFetch?createFetchTransports(options.networkFetch):{}
  const adapterFactory=(profile,input)=>withReconnect(new OpenAICompatibleAdapter({...profile,capabilities:profile.capabilities??connectionCapabilities(profile),...transports}),{onProgress:value=>options.onProgress?.({...value,root:input.root})})
  const service=legacyConnections({...options,adapterFactory}),pending=new Map(),seen=new Set(),dispose=service.dispose
  const remember=id=>{if(seen.size>=256)seen.delete(seen.values().next().value);seen.add(id)}
  const execute=async(input,fn)=>{
    const id=input.requestId
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))throw Error('连接请求标识无效')
    if(seen.has(id))return {ok:true,cancelled:true}
    if(pending.has(id)||pending.size>=8)throw Error('连接请求正在进行，请稍候')
    const controller=new AbortController();pending.set(id,controller)
    try{const profile=await service.resolveProviderDraft(input);controller.signal.throwIfAborted();return await fn(profile,controller.signal)}
    catch(error){if(controller.signal.aborted)return {ok:true,cancelled:true};throw error}
    finally{pending.delete(id);remember(id)}
  }
  return {...service,
    models:input=>execute(input,async(profile,signal)=>{
      const catalog=await fetchModelCatalog(profile,{signal,fetchImpl:options.networkFetch})
      if(!input.modelIds?.length)return catalog
      return {...catalog,modelLimits:await discoverModelLimits(profile,input.modelIds,{known:catalog.modelLimits,signal,fetchImpl:options.networkFetch})}
    }),
    modelLimits:input=>execute(input,async(profile,signal)=>({ok:true,modelLimits:await discoverModelLimits(profile,input.modelIds,{signal,fetchImpl:options.networkFetch})})),
    probe:input=>execute(input,async(profile,signal)=>{
      if(!input.model)throw Error('请选择要测试的模型')
      const adapter=adapterFactory(profile,{}),token=new CancellationToken(),stop=()=>token.cancel()
      signal.addEventListener('abort',stop,{once:true});if(signal.aborted)stop()
      const started=Date.now(),messages=[{role:'user',content:'Reply OK.'}]
      const request=new GenerationRequest({messages,model:profile.model,max_tokens:Math.min(256,profile.outputReserve),...streamUsageOption(profile),...(profile.protocol==='text-completion'?{prompt:formatTextPrompt(messages,profile.textTemplate)}:{})})
      let text='',finish='',streamUsageFallback=false
      try{
        for await(const chunk of checkedModelStream(adapter.stream(request,{cancellation:token,signal}),{cancellation:token})){
          if(chunk.requestReset){text='';finish=''}
          if(chunk.streamUsageFallback)streamUsageFallback=true
          text+=chunk.text??''
          if(chunk.finish_reason)finish=chunk.finish_reason
        }
        if(token.cancelled)return {ok:true,cancelled:true}
        if(finish!=='stop'||!text.trim())throw Object.assign(Error('模型未完整返回测试文本'),{code:'CONNECTION_TEST_EMPTY'})
        return {ok:true,model:profile.model,elapsedMs:Date.now()-started,streamUsageFallback}
      }finally{signal.removeEventListener('abort',stop)}
    }),
    cancelRequest({requestId}){pending.get(requestId)?.abort();if(typeof requestId==='string')remember(requestId);return {ok:true}},
    dispose(){for(const controller of pending.values())controller.abort();dispose()}
  }
}
export {OpenAICompatibleAdapter} from '../novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
export {GenerationRequest,CancellationToken,streamUsageOption} from '../novel-domain/legacy/src/runtime/model-adapter.js'
