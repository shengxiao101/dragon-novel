import {safeText} from './text.mjs'
const textKeys=['jobId','compilationId','stage','volume','providerStopReason','sourceCode']
const numberKeys=['receivedCharacters','receivedBytes','elapsedMs','firstEventAt','firstTextAt','finishedAt','httpStatus','reconnects']
export function safeDiagnostics(source={}){
  const result={}
  for(const key of textKeys)if(typeof source[key]==='string')result[key]=safeText(source[key]).slice(0,160)
  for(const key of numberKeys)if(Number.isFinite(source[key]))result[key]=source[key]
  for(const key of ['retryTerminal','retryExhausted'])if(typeof source[key]==='boolean')result[key]=source[key]
  if(source.streamDiagnostics&&typeof source.streamDiagnostics==='object'){
    const stream={}
    for(const key of [...textKeys,...numberKeys,'finishReason','terminalType','responseId']){
      const value=source.streamDiagnostics[key]
      if(typeof value==='string')stream[key]=safeText(value).slice(0,160)
      else if(Number.isFinite(value))stream[key]=value
    }
    if(Object.keys(stream).length)result.streamDiagnostics=stream
  }
  if(source.progress&&typeof source.progress==='object'){
    const p=source.progress,resultProgress={}
    for(const key of ['newCount','updatedCount','failedIndex','completedCount','alreadyCompletedCount'])if(Number.isSafeInteger(p[key])&&p[key]>=0)resultProgress[key]=p[key]
    for(const key of ['savedIds','remainingIds'])if(Array.isArray(p[key]))resultProgress[key]=p[key].filter(id=>typeof id==='string').slice(0,256).map(id=>safeText(id).slice(0,160))
    if(typeof p.worldbookEffects==='string')resultProgress.worldbookEffects=safeText(p.worldbookEffects).slice(0,24)
    result.progress=resultProgress
  }
  return result
}
