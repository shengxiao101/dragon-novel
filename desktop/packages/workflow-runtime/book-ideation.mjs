import {GenerationRequest,CancellationToken,streamUsageOption} from '../provider-gateway/index.mjs'
import {checkedModelStream} from '../novel-domain/legacy/src/runtime/model-failure.js'
import {formatTextPrompt} from '../novel-domain/legacy/src/runtime/text-completion.js'
import {bookIdeationMessages,parseBookIdeation} from '../prompt-compiler/book-ideation.mjs'

/** Owns temporary requests only. Does not create or modify a work. */
export function createBookIdeation({connections}) {
  const pending=new Map(),seen=new Set()
  const cancelled=()=>({ok:true,cancelled:true})
  return {
    async generate(input) {
      const {requestId}=input
      if(typeof requestId!=='string'||!/^[a-f0-9-]{36}$/.test(requestId))throw Error('构思请求标识无效')
      if(seen.has(requestId))return cancelled()
      if([...pending.values()].some(token=>!token.cancelled))throw Error('已有建书构思正在进行')
      const data={title:String(input.title??''),idea:String(input.idea??''),genre:String(input.genre??''),volumeCount:Number(input.volumeCount),chapterCount:Number(input.chapterCount)}
      if(data.title.length>80||data.idea.length>20000||data.genre.length>80||!Number.isInteger(data.volumeCount)||data.volumeCount<1||data.volumeCount>99||!Number.isInteger(data.chapterCount)||data.chapterCount<15||data.chapterCount>1995||data.chapterCount%15)throw Error('请填写有效的建书信息和篇幅')
      const token=new CancellationToken();pending.set(requestId,token)
      try {
        const resolved=await connections.resolve({taskType:'setting'},{source:'saved'})
        if(token.cancelled)return cancelled()
        if(!resolved.ok)throw Object.assign(Error(resolved.reason),{code:resolved.code})
        const {adapter,profile}=resolved,messages=bookIdeationMessages(data,profile.generalGenerationRules)
        const request=new GenerationRequest({model:profile.model,messages,max_tokens:Math.min(4096,profile.outputReserve),...streamUsageOption(profile),...(profile.protocol==='text-completion'?{prompt:formatTextPrompt(messages,profile.textTemplate)}:{})})
        let text='',finish=''
        for await(const chunk of checkedModelStream(adapter.stream(request,{cancellation:token}),{cancellation:token})) {
          if(token.cancelled)return cancelled()
          if(chunk.requestReset){text='';finish=''}
          text+=chunk.text??'';if(chunk.finish_reason)finish=chunk.finish_reason
          if(text.length>100000)throw Object.assign(Error('模型返回的建书信息过长，请重试'),{code:'IDEATION_INVALID_RESPONSE'})
        }
        if(token.cancelled||finish==='cancelled')return cancelled()
        if(finish!=='stop')throw Object.assign(Error('建书构思未完整返回，请重试'),{code:'IDEATION_INVALID_RESPONSE'})
        return {ok:true,...parseBookIdeation(text,data)}
      } catch(error) {
        if(token.cancelled)return cancelled()
        throw error
      } finally { pending.delete(requestId);remember(requestId) }
    },
    cancel({requestId}) { pending.get(requestId)?.cancel();if(typeof requestId==='string')remember(requestId);return {ok:true} },
    dispose(){for(const token of pending.values())token.cancel()},
    activeCount:()=>pending.size
  }
  function remember(id){if(seen.size>=128)seen.delete(seen.values().next().value);seen.add(id)}
}
