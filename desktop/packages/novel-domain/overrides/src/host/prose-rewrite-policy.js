import {sha256Text} from '../lib/hashing.js'

/** Missing-source recovery is separate from configured model/network retries. */
export function canRegenerateWithoutSource(job,chapter,request,control) {
  return !job.checkOnly&&!job.selection&&request.mode!=='continue'&&!control.stop&&!control.pause&&!control.token?.cancelled&&
    !chapter.adopted&&!chapter.regenerationFallback?.used&&chapter.generation?.status==='failed'&&chapter.generation.code==='MODEL_INPUT_MISSING'&&
    !(chapter.outlineRequests??[]).some(step=>step.status!=='completed')
}

/** Persist this transition before dispatch, so resume cannot loop the fallback. */
export function prepareRegenerationWithoutSource(job,chapter) {
  chapter.previousAttempts=[...(chapter.previousAttempts??[]),{generation:chapter.generation,validationRounds:chapter.validationRounds??[],outlineRequests:chapter.outlineRequests??[]}]
  chapter.regenerationFallback={used:true,reason:'MODEL_INPUT_MISSING',generationId:chapter.generation.id}
  for(const key of ['generation','validationRounds','selectedVersion','outlineRequests','responseRejected','rejectedResponse','review','provisionalFacts','continuation','diagnostics','effectSourceHash'])delete chapter[key]
  chapter.text='';chapter.version=sha256Text('');chapter.generated=false;chapter.adopted=false;chapter.state='pending';chapter.executionState='generating'
  job.reason='';delete job.error;delete job.missingChapter
  if(job.previewCompilations)delete job.previewCompilations[chapter.number]
}
