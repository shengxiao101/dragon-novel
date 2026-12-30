import {collectContextSources} from './unified-context-sources.js'
import {createPromptSnapshot as snapshot,compilePrompt as compile,normalizeTaskDescriptor,taskDescriptor} from '../../../../prompt-compiler/index.mjs'
export {normalizeTaskDescriptor,taskDescriptor}
// Host coordinates and retired implicit discussions never enter the compiler.
// Historical proposals remain inspectable, but only explicit repair/polish inputs
// may carry a candidate forward to another request.
const hostFields=new Set(['preparationHistory','auditJobId','root','sessionId','onFreezeEnvironment','sourceSnapshot','frozenEnvironment','frozenConfig','connectionId','presetId','compilationId','preview','freezeOnly','validationTaskId','generationTime','generationSeed','worldbookState','taskType','ephemeralPrompt'])
export function createPromptSnapshot(input={},options={}){
  const task=Object.fromEntries(Object.entries(input).filter(([key])=>!hostFields.has(key)))
  return snapshot(task,{sources:options.sources??collectContextSources(input,options),generalGenerationRules:options.generalGenerationRules??'',skills:options.skills??[],...(options.fixedWorldbook?{fixedWorldbook:options.fixedWorldbook}:{})})
}
export function compilePrompt(snapshot,options={}){
  const {worldbook,fixedBookIds,...rest}=options
  const pureBook=worldbook?Object.fromEntries(Object.entries(worldbook).filter(([key])=>key!=='root')):undefined
  return compile(snapshot,{...rest,...(pureBook?{worldbook:pureBook}:{}),...(fixedBookIds?{fixedBookIds:fixedBookIds instanceof Set?[...fixedBookIds]:fixedBookIds}:{})})
}
