import { responseRefusalCode, projectModelFailure } from '../runtime/model-failure.js'

/** Read-only quarantine: original files/checkpoints remain available for repair. */
export function projectRefusedProse(prose) {
  const code = responseRefusalCode(prose.text)
  return code ? {...prose,responseRejected:true,needsReview:true,rejection:projectModelFailure({code})} : prose
}

export function projectRefusedChapter(chapter) {
  const code = responseRefusalCode(chapter.text)
  if (!code) return chapter
  const diagnostic = projectModelFailure({code})
  const generation = chapter.generation
  return {...chapter,text:'',selectedVersion:null,generated:false,adopted:false,
    state:'chapter-text-unavailable',executionState:'chapter-text-unavailable',responseRejected:true,
    review:null,provisionalFacts:null,length:undefined,
    rejectedResponse:{text:chapter.text,...diagnostic},
    generation:generation ? {...generation,...(responseRefusalCode(generation.text)||responseRefusalCode(generation.raw)?{complete:false,status:generation.status==='cancelled'?'cancelled':'failed',...diagnostic}:{})} : undefined}
}
