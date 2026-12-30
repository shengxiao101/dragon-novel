const inputKeys=['prompt_tokens','promptTokens','input_tokens','inputTokens']
const outputKeys=['completion_tokens','completionTokens','output_tokens','outputTokens']
const totalKeys=['total_tokens','totalTokens']
const hitKeys=['prompt_cache_hit_tokens','cacheReadTokens','cache_read_input_tokens']
const missKeys=['prompt_cache_miss_tokens','cacheMissTokens']
const detailKeys=['prompt_tokens_details','input_tokens_details','cache']
const count=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined
const first=(value,keys)=>keys.map(k=>count(value?.[k])).find(v=>v!==undefined)
const hit=value=>first(value,hitKeys)??count(value?.prompt_tokens_details?.cached_tokens)??count(value?.input_tokens_details?.cached_tokens)??count(value?.cache?.hitTokens)
const miss=value=>first(value,missKeys)??count(value?.cache?.missTokens)
const own=(value,key)=>Object.hasOwn(value,key)
const promptSize=value=>{
  const explicit=first(value,['promptTokens','prompt_tokens'])
  if(explicit!==undefined)return explicit
  const input=first(value,['input_tokens','inputTokens']);if(input===undefined)return undefined
  if(own(value,'input_tokens')&&(own(value,'cache_read_input_tokens')||own(value,'cache_creation_input_tokens')))return input+(count(value.cache_read_input_tokens)??0)+(count(value.cache_creation_input_tokens)??0)
  if(!own(value,'input_tokens')&&own(value,'inputTokens')&&(own(value,'cacheReadTokens')||own(value,'cacheWriteTokens')))return input+(count(value.cacheReadTokens)??0)+(count(value.cacheWriteTokens)??0)
  return input
}
// A split counter is only the uncached bucket. Never copy it to inclusive aliases.
function splitInput(value){
  if(own(value,'input_tokens')&&(own(value,'cache_read_input_tokens')||own(value,'cache_creation_input_tokens')))return 'input_tokens'
  if(own(value,'inputTokens')&&(own(value,'cacheReadTokens')||own(value,'cacheWriteTokens')))return 'inputTokens'
}
const clearCache=value=>{
  for(const key of [...hitKeys,...missKeys,'cache_creation_input_tokens','cacheWriteTokens'])delete value[key]
  for(const key of detailKeys)if(value[key]){
    value[key]={...value[key]}
    for(const field of key==='cache'?['hitTokens','missTokens','hitRate']:['cached_tokens'])delete value[key][field]
  }
}

/** Merge cumulative frames from ONE request attempt; never add frame counters.
 * A zero-input/cache placeholder may update output, but cannot erase a known
 * input snapshot. Explicit zero hits with a positive input remain authoritative.
 * Retry aggregates are complete snapshots, including their unknown fields. */
export function mergeUsageSnapshot(previous={},incoming={}){
  const before=previous??{},next=incoming??{}
  if(own(next,'requestCount'))return {...next}
  const oldInput=first(before,inputKeys),newInput=first(next,inputKeys)
  const oldPrompt=promptSize(before)
  const placeholder=oldPrompt>0&&newInput===0&&(hit(next)??0)===0&&(miss(next)??0)===0&&
    (count(next.cache_creation_input_tokens)??count(next.cacheWriteTokens)??0)===0
  const result={...before,...next}
  for(const key of detailKeys)if(before[key]&&next[key])result[key]={...before[key],...next[key]}
  if(placeholder){
    // Retain the coherent input/cache tuple, including provider aliases.
    for(const key of [...inputKeys,...hitKeys,...missKeys,'cache_creation_input_tokens','cacheWriteTokens']){
      delete result[key];if(own(before,key))result[key]=before[key]
    }
    for(const key of detailKeys){
      const fields=key==='cache'?['hitTokens','missTokens','hitRate']:['cached_tokens']
      if(result[key])result[key]={...result[key]}
      for(const field of fields){
        if(result[key])delete result[key][field]
        if(own(before[key]??{},field)){result[key]??={};result[key][field]=before[key][field]}
      }
    }
    // Only an advancing output count can improve this placeholder. An empty
    // final frame must not erase output or an explicit total including reasoning.
    const priorOutput=first(before,outputKeys),incomingOutput=first(next,outputKeys)
    const advances=incomingOutput!==undefined && (priorOutput===undefined || incomingOutput>priorOutput)
    const output=advances?incomingOutput:priorOutput
    const total=advances?oldPrompt+output:first(before,totalKeys)
    for(const [keys,value] of [[outputKeys,output],[totalKeys,total]]){
      for(const key of keys)if(own(result,key)){
        if(value===undefined)delete result[key]
        else result[key]=value
      }
    }
  }else{
    // A split input frame replaces all cache buckets, even when the sum is unchanged.
    const split=splitInput(next),previousSplit=splitInput(before),newPrompt=promptSize(next)
    if(newPrompt!==undefined&&oldInput!==undefined&&(split||newPrompt!==oldPrompt)){
      clearCache(result)
      for(const key of [...hitKeys,...missKeys,'cache_creation_input_tokens','cacheWriteTokens'])if(own(next,key))result[key]=next[key]
      for(const key of detailKeys)if(next[key])result[key]={...next[key]}
    }
    // Prefer the incoming alias consistently; stale aliases must not win in
    // downstream normalizers (e.g. flat hit=80 followed by details hit=0).
    for(const [keys,value] of [[inputKeys,newPrompt],[outputKeys,first(next,outputKeys)],[totalKeys,first(next,totalKeys)],[hitKeys,hit(next)],[missKeys,miss(next)]]){
      if(value===undefined)continue
      for(const key of keys)if(own(result,key)){
        if(keys===inputKeys&&key===split)result[key]=next[key]
        else if(keys===inputKeys&&key===previousSplit&&!own(next,key))delete result[key]
        else result[key]=value
      }
    }
    const nextHit=hit(next),nextMiss=miss(next)
    // Reusing input_tokens/inputTokens for an inclusive count makes the old
    // disjoint read/write fields ambiguous. Preserve the hit as an inclusive
    // counter before normalization can add those buckets a second time.
    if(newPrompt!==undefined&&!split&&previousSplit){
      const retainedHit=nextHit??hit(result)
      for(const key of ['cache_read_input_tokens','cache_creation_input_tokens','cacheReadTokens','cacheWriteTokens']){
        if(!own(next,key))delete result[key]
      }
      if(retainedHit!==undefined&&hit(result)===undefined)result.prompt_cache_hit_tokens=retainedHit
    }
    // A partial correction invalidates the complementary old count. Leave
    // derivation to normalizeUsage, which knows the provider's input buckets.
    const fullInput=first(result,['prompt_tokens','promptTokens']) ??
      (own(result,'cache_read_input_tokens') || own(result,'cache_creation_input_tokens') || own(result,'cacheReadTokens') && own(result,'inputTokens') ? undefined : first(result,inputKeys))
    const conflicts=(a,b)=>a!==undefined && b!==undefined && fullInput!==undefined && a+b!==fullInput
    if(nextHit!==undefined && nextMiss===undefined && (conflicts(nextHit,miss(before)) || hit(before)!==undefined && nextHit!==hit(before))){
      for(const key of missKeys)delete result[key]
      if(result.cache)result.cache={...result.cache,missTokens:undefined}
    }
    if(nextMiss!==undefined && nextHit===undefined && conflicts(hit(before),nextMiss)){
      for(const key of hitKeys)delete result[key]
      for(const key of ['prompt_tokens_details','input_tokens_details'])if(result[key]){
        result[key]={...result[key]};delete result[key].cached_tokens
      }
      if(result.cache)result.cache={...result.cache,hitTokens:undefined,hitRate:undefined}
    }
    if(nextHit!==undefined){for(const key of ['prompt_tokens_details','input_tokens_details'])if(result[key]&&own(result[key],'cached_tokens'))result[key]={...result[key],cached_tokens:nextHit};if(result.cache)result.cache={...result.cache,hitTokens:nextHit,hitRate:undefined}}
    if(nextMiss!==undefined&&result.cache)result.cache={...result.cache,missTokens:nextMiss,hitRate:undefined}
    if(first(next,totalKeys)===undefined && (promptSize(result)!==oldPrompt || first(result,outputKeys)!==first(before,outputKeys))){
      for(const key of totalKeys)delete result[key]
    }
  }
  return result
}
