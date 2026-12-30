import {AdapterError,hasStreamHttpErrorDetails,readStreamHttpErrorCode} from '../novel-domain/legacy/src/runtime/openai-compatible-adapter.js'
import {streamLines} from './stream-lines.mjs'

/** Host supplies the networking stack; this module only adapts response contracts. */
export function createFetchTransports(fetchImpl,{maxLineBytes=16*1024*1024,maxResponseBytes=32*1024*1024}={}){
  if(!Number.isSafeInteger(maxLineBytes)||maxLineBytes<1||!Number.isSafeInteger(maxResponseBytes)||maxResponseBytes<1)throw Error('Invalid response limits')
  const open=(url,headers,body,timeout,signal)=>{
    const target=new URL(url)
    if(!['http:','https:'].includes(target.protocol)||target.username||target.password)throw Object.assign(Error('模型地址无效'),{code:'ADAPTER_CONFIG_REQUIRED'})
    const controller=new AbortController()
    let timer
    const reset=(ms=timeout*1000)=>{clearTimeout(timer);timer=setTimeout(()=>controller.abort(Object.assign(Error('请求超时'),{name:'TimeoutError',code:'ETIMEDOUT'})),ms);timer.unref?.()}
    const abort=()=>controller.abort(signal.reason??Object.assign(Error('请求已取消'),{name:'AbortError'}))
    signal?.addEventListener('abort',abort,{once:true})
    if(signal?.aborted)abort()
    reset()
    return {
      // Reject redirects rather than forwarding credentials to another endpoint.
      response:()=>fetchImpl(target.href,{method:'POST',headers,body,redirect:'error',credentials:'omit',signal:controller.signal}),
      reset,
      error(error){if(signal?.aborted)return signal.reason;if(error instanceof AdapterError)return error;if(controller.signal.aborted)return controller.signal.reason;return error.code?error:Object.assign(Error('网络连接失败'),{code:'TRANSPORT',cause:error})},
      close(){clearTimeout(timer);signal?.removeEventListener('abort',abort);controller.abort()}
    }
  }
  return {
    async transport(url,headers,body,timeout){
      const request=open(url,headers,body,timeout)
      try{
        const response=await request.response(),chunks=[];let bytes=0;request.reset()
        for await(const chunk of response.body??[]){
          request.reset();bytes+=chunk.byteLength
          if(bytes>maxResponseBytes){
            // Preserve HTTP errors even if their diagnostic body is oversized.
            if(!response.ok)break
            throw Object.assign(Error('ADAPTER_INVALID_RESPONSE'),{code:'ADAPTER_INVALID_RESPONSE'})
          }
          chunks.push(Buffer.from(chunk))
        }
        return [response.status,Object.fromEntries(response.headers),Buffer.concat(chunks)]
      }catch(error){throw request.error(error)}finally{request.close()}
    },
    async *streamTransport(url,headers,body,timeout,{signal}={}){
      const request=open(url,headers,body,timeout,signal)
      try{
        const response=await request.response();request.reset()
        if(!response.ok){
          let code
          if(hasStreamHttpErrorDetails(response.status)){
            request.reset(Math.min(timeout*1000,2000))
            code=await readStreamHttpErrorCode(response.status,response.body)
          }
          throw Object.assign(new AdapterError(`ADAPTER_HTTP_ERROR: status=${response.status}`),{httpStatus:response.status,code,retryAfter:response.headers.get('retry-after')})
        }
        yield* streamLines(response.body,{maxLineBytes,onChunk:()=>request.reset()})
      }catch(error){throw request.error(error)}finally{request.close()}
    }
  }
}
