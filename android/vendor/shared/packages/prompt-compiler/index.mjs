import * as core from './dist/index.mjs'
import manifest from './dist/manifest.json' with {type:'json'}
import {createHash} from 'node:crypto'
import {assertData,assertEnvironment,assertKeys,finalOptionKeys,requestKeys} from './contract.mjs'
export const COMPILER_REVISION=`dragon-compat-v2:${manifest.compilerHash??manifest.bundleHash}`
export const {normalizeTaskDescriptor,taskDescriptor}=core
const ownedSnapshots=new WeakSet()
export function createPromptSnapshot(input,options={}){
  assertKeys(options,['sources','generalGenerationRules','skills','fixedWorldbook'],'snapshotOptions')
  if(!options.sources)throw Object.assign(Error('资料必须提前解析为快照'),{code:'SNAPSHOT_REQUIRED'})
  assertData({input,options},{optional:true})
  const snapshot=core.createPromptSnapshot(input,options);ownedSnapshots.add(snapshot);return snapshot
}
export function buildMacroEnvironment(input){assertEnvironment(input);assertData(input,{optional:true});return core.buildMacroEnvironment(input)}
export function compilePrompt(snapshot,options={}){
  assertKeys(options,finalOptionKeys,'compileOptions')
  if(!ownedSnapshots.has(snapshot))assertData(snapshot,{optional:true})
  if(!options.revision&&!options.profile)return core.compilePrompt(snapshot)
  assertEnvironment(options.environment)
  assertData(options,{optional:true})
  return core.compilePrompt(snapshot,{...options,...(Array.isArray(options.fixedBookIds)?{fixedBookIds:new Set(options.fixedBookIds)}:{})})
}
export function compileUnifiedRequest(options){
  const {context,...rest}=options
  return compilePrompt(context,rest)
}
/** Versioned snapshot-in / wire-out facade, sharing production validation and compilation. */
export function compilePromptRequest(input){
  assertKeys(input,requestKeys,'request');assertData(input)
  if(input.contractVersion!=='prompt-compile-v1')throw Error('不支持的提示词输入版本')
  if(!input.task||!input.sources||!input.preset||!input.profile)throw Error('缺少任务、资料、预设或模型')
  assertEnvironment(input.environment)
  const {task,sources,preset,profile,environment,generalGenerationRules='',skills=[],outputLimit,...extra}=input
  const taskInput=Object.hasOwn(task,'target')?{task}:task
  const snapshot=createPromptSnapshot(taskInput,{sources,generalGenerationRules,skills})
  const options={revision:preset,profile,environment:buildMacroEnvironment(environment),outputLimit:outputLimit??profile.outputReserve}
  for(const key of finalOptionKeys)if(key in extra)options[key]=extra[key]
  const result=compilePrompt(snapshot,options)
  return {...result,provenance:{contractVersion:input.contractVersion,compilerRevision:COMPILER_REVISION,inputHash:createHash('sha256').update(core.canonicalJson(input)).digest('hex'),outputHash:result.wire?createHash('sha256').update(JSON.stringify(result.wire)).digest('hex'):null}}
}
