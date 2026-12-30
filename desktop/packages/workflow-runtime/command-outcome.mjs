import {normalizeError,isNormalOutcome} from '../app-errors/index.mjs'
import {resultError} from '../error-core/index.mjs'
export function commandOutcome(result,context={}){
  if(result?.cancelled||isNormalOutcome(result))return {...result,ok:true,outcome:'cancelled',cancelled:true}
  if(result?.ok!==false)return {...result,outcome:result?.outcome??'success'}
  const saved=[...(result.cards??[]),...(result.adopted??[])],savedIds=saved.map(item=>typeof item==='string'?item:item?.id).filter(Boolean)
  if(!saved.length)throw resultError(result)
  const progress={completedCount:saved.length,savedIds,newCount:result.newCount,updatedCount:result.updatedCount,failedIndex:result.failedIndex,worldbookEffects:result.worldbookEffects}
  const error=normalizeError({...result,code:result.code??'PARTIAL_COMMIT',progress},context)
  return {ok:true,outcome:'partial',error,progress}
}
export function commandReceipt(result){
  return {ok:true,outcome:result.outcome??'success',...(result.cancelled?{cancelled:true}:{}),...(result.error?{error:result.error,progress:result.progress}:{}),...(result.job?{job:{id:result.job.id}}:{}),...(result.preview?{preview:result.preview,bufferHash:result.bufferHash}:{}),...(result.card?{card:{id:result.card.id,version:result.card.version}}:{})}
}
