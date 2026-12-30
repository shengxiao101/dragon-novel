import { existsSync, readFileSync, statSync, readdirSync } from 'node:fs'
import {join} from 'node:path'
import { resolveProjectPathWithin,resolveStoryBible } from '../lib/paths.js'
import { atomicWriteJson } from '../lib/fsx.js'
import { previewPhaseDraft } from './phase-draft.js'
import { phaseEditorMetadata, validatePhaseAnswers, normalizePhaseAnswers } from '../story-bible/phase-editor.js'
import {PHASES,PHASE_TARGET,readProgress,phaseStatus,phaseRecordPath} from '../story-bible/p-phases.js'
import {withPathLock} from '../runtime/locking.js'
import {readPlanningWorkspace} from './planning-workflow.js'
import {enrichWizardFields,parseLengthPlan,planningEditorMetadata,validatePlanningAnswers} from './blueprint-fields.js'
export { normalizePhaseAnswers }
const fail=(code,reason)=>({ok:false,code,reason})
export function createAuthoringWorkspace({isRunning=()=>false}={}){
  function metadata(root,phase,input={}){
    if(!phase.startsWith('P6'))return phaseEditorMetadata(phase)
    if(!/^P6[abcd]$/.test(phase)||!/^volume-\d{2,}$/.test(input.volume??''))throw Error('请选择有效卷号和卷纲阶段。')
    const workspace=readPlanningWorkspace(root,{...input,kind:'volume',subphase:phase})
    if(!workspace.ok)throw Error(workspace.reason)
    return planningEditorMetadata(phase,workspace.packet)
  }
  function location(root,phase,mode='read',input={}){
    const meta=metadata(root,phase,input)
    for(const key of ['unitNumber','chapterNumber','chapterBatch'])if(input[key]!=null&&(!Number.isSafeInteger(input[key])||input[key]<1||input[key]>2000))throw Error('单元和章节范围无效。')
    if(input.granularity&&!['unit','chapter'].includes(input.granularity))throw Error('规划粒度无效。')
    const scope=phase.startsWith('P6')?`-${input.volume}-${input.granularity??'unit'}-${input.unitNumber??meta.unit??0}-${input.chapterNumber??0}-${input.chapterBatch??1}-${meta.round??0}`:''
    const r=resolveProjectPathWithin(root,`.novel-workshop/authoring-drafts/${phase}${scope}.json`,mode)
    if(!r.ok)throw Error(r.reason)
    return r.absolute
  }
  function draft(root,phase,input={}){
    const file=location(root,phase,'read',input)
    if(!existsSync(file)){const answers=phase.startsWith('P6')?{}:confirmed(root,phase);return {revision:0,answers:phase==='P4'?normalizePhaseAnswers(phase,answers):answers}}
    if(statSync(file).size>1024*1024+4096)throw Error('阶段草稿超过读取上限。')
    const value=JSON.parse(readFileSync(file,'utf8'))
    if(!Number.isInteger(value.revision)||value.revision<0)throw Error('阶段草稿修订无效。')
    if(phase.startsWith('P6'))validatePlanningAnswers(metadata(root,phase,input),value.answers)
    else validatePhaseAnswers(phase,value.answers)
    return phase==='P4'?{...value,answers:normalizePhaseAnswers(phase,value.answers)}:value
  }
  function confirmed(root,phase){
    const base=resolveStoryBible(root),allowed=new Set(phaseEditorMetadata(phase).fields.map(f=>f.key)),answers={}
    const record=resolveProjectPathWithin(root,`${base.slice(root.length).replaceAll('\\','/').replace(/^\//,'')}/${phaseRecordPath(phase)}`,'read')
    if(record.ok&&existsSync(record.absolute)&&statSync(record.absolute).size<=1024*1024){const value=JSON.parse(readFileSync(record.absolute,'utf8'));if(value.confirmed_fields)return Object.fromEntries(Object.entries(value.confirmed_fields).filter(([k])=>allowed.has(k)))}
    const target=PHASE_TARGET[phase],safe=resolveProjectPathWithin(root,`${base.slice(root.length).replaceAll('\\','/').replace(/^\//,'')}/${target}`,'read')
    if(!safe.ok||!existsSync(safe.absolute))return answers
    const files=target.endsWith('/')?readdirSync(safe.absolute).filter(n=>n.endsWith('.md')).map(n=>join(safe.absolute,n)):[safe.absolute]
    for(const file of files){if(statSync(file).size>1024*1024)continue;for(const line of readFileSync(file,'utf8').split(/\r?\n/)){
      const match=/^\s*(?:[-*]\s+)?([^：:]+)[：:]\s*(.*)$/.exec(line)
      if(!match||!allowed.has(match[1].trim())||!match[2].trim()||match[2].includes('待作者确认'))continue
      const key=match[1].trim(),raw=match[2].trim();let value=raw
      if(raw.startsWith('[')){try{value=JSON.parse(raw)}catch{}}
      if(!Object.hasOwn(answers,key))answers[key]=value
    }}return answers
  }
  return {
    draft,
    async read(root,input){try{
      const meta=metadata(root,input?.phase,input),saved=draft(root,input.phase,input),packet=input.phase.startsWith('P6')?readPlanningWorkspace(root,{...input,kind:'volume',subphase:input.phase}):await previewPhaseDraft(root,input.phase)
      if(!packet.ok)return packet
      const progress=readProgress(resolveStoryBible(root))
      if(!input.phase.startsWith('P6'))meta.fields=enrichWizardFields(input.phase,meta.fields)
      const lengthPlan=parseLengthPlan(draft(root,'P0').answers.篇幅假设)
      return {...packet,...meta,draft:saved,lengthPlan,planningStage:{phase:'P6',status:phaseStatus(progress,'P6'),needsReview:Object.entries(progress.phases??{}).some(([key,value])=>key.startsWith('P6')&&value.needs_review===true)},stages:PHASES.map(phase=>({phase,status:phaseStatus(progress,phase),needsReview:progress.phases?.[phase]?.needs_review===true})),artifacts:packet.packet.proposed_fields?.['本阶段产物']??[]}
    }catch(error){return fail('AUTHORING_WORKSPACE_FAILED',String(error.message??error))}},
    save(root,input){try{
      if(isRunning(root,input?.phase))return fail('AUTHORING_RUNNING','请停止或等待当前生成后再保存草稿。')
      return withPathLock(location(root,input?.phase,'write',input),{timeout:0},()=>{
      const current=draft(root,input?.phase,input)
      if(input.revision!==current.revision)return fail('AUTHORING_DRAFT_STALE','阶段草稿已变化，请重新读取后保存。')
      if(input.consumedRunId&&(typeof input.consumedRunId!=='string'||input.consumedRunId.length>256))throw Error('生成记录标识无效。')
      const answers=input.phase.startsWith('P6')?validatePlanningAnswers(metadata(root,input.phase,input),input.answers):validatePhaseAnswers(input.phase,input.answers),next={revision:current.revision+1,answers,savedAt:new Date().toISOString(),...(input.consumedRunId?{consumedRunId:input.consumedRunId}:{})}
      atomicWriteJson(location(root,input.phase,'write',input),next)
      return {ok:true,draft:next}
      })
    }catch(error){return fail('AUTHORING_DRAFT_INVALID',String(error.message??error))}},
  }
}
