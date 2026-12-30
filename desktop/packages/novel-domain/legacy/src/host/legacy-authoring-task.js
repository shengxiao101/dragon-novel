import {readWorkflowJson} from './workflow-v2-json.js'
import {createWorkflowStore} from './workflow-v2-store.js'
import {existsSync,readFileSync} from 'node:fs'
import {sha256Text} from '../lib/hashing.js'
import {canonicalJson} from '../lib/json.js'
import {assertPreparationAllowed,preparationDependencies,workflowError} from './volume-workflow-state.js'

// Legacy ledgers are auxiliary planning forms; they do not complete new card slots.
export {AUTHORING_CONTEXT_PHASE as LEGACY_PREPARATION_PHASE} from './unified-context-profile.js'
import {AUTHORING_CONTEXT_PHASE as LEGACY_PREPARATION_PHASE} from './unified-context-profile.js'
export function legacyScaleLabel(project){const counts=project.volumes.map(v=>v.chapterCount);return new Set(counts).size===1?`${project.volumes.length}×${counts[0]}`:project.volumes.map(v=>`${v.id}：${v.chapterCount}章`).join('；')}
export function readLegacyContextSnapshot(root) {
  const store=createWorkflowStore(root),project=store.read(),file=store.path('.novel-workshop/workflow-v2/runtime.json')
  const runtime=readWorkflowJson(root,{jobs:[],prose:[],transactions:[]})
  runtime.prose=(runtime.prose??[]).map(p=>({...p,sourceMissing:!p.sourcePath||!existsSync(store.path(p.sourcePath))||sha256Text(readFileSync(store.path(p.sourcePath),'utf8'))!==p.fileHash}))
  return {project,runtime}
}
export function legacyAuthoringScope(input,{project,runtime}) {
  const phase=LEGACY_PREPARATION_PHASE[input.phase],volume=input.volume||project.volumes[0]?.id
  if(!phase)throw workflowError('PHASE_INVALID','旧共创任务没有对应的准备资料范围')
  assertPreparationAllowed(project,runtime,{volume,phase})
  const scaleLabel=legacyScaleLabel(project)
  const gateHash=sha256Text(canonicalJson({scale:project.scale,dependencies:preparationDependencies(project,volume,phase),
    history:(runtime.prose??[]).filter(p=>Number(p.volume.split('-')[1])<Number(volume.split('-')[1])).map(p=>[p.id,p.version,p.needsReview??false,p.sourceMissing??false]).sort()}))
  return {kind:'legacy-form',contextProfile:'preparation',contextPhase:phase,phase:input.phase,volume,
    unit:input.unitNumber,number:input.chapterNumber,mode:input.action??'discuss',scaleLabel,gateHash}
}
