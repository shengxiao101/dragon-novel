import {existsSync,readFileSync} from 'node:fs'
import {createWorkflowService} from './workflow-v2-service.js'
import {createWorkflowStore,chapterIdentity} from './workflow-v2-store.js'
import {readGenerationRecord} from './candidate-service.js'
import {assertProseAllowed,workflowError} from './volume-workflow-state.js'
import {createPromptSnapshot,compilePrompt,taskDescriptor} from './unified-prompt-builder.js'
import {canonicalJson} from '../lib/json.js'
import {sha256Text} from '../lib/hashing.js'
import {chapterNumberOf} from './project-service.js'

const kinds=new Set(['prose'])
const dependencyBlocks=new Set(['global-settings','work-world','current-volume','completed-unit-memories','previous-two-unit-prose','current-unit-prose'])
export const isMainWrite=path=>typeof path==='string'&&path.replaceAll('\\','/').replace(/^(?:\.\/)+/,'').toLowerCase().startsWith('main/')
export function readSubmissionWorkflow(root,workflow) {
  if(workflow)return workflow.readContextSnapshot(root)
  const service=createWorkflowService()
  try{return service.readContextSnapshot(root)}finally{service.dispose()}
}
export function candidateSubmissionTarget(record,input={}) {
  const declared=record?.unified_inputs?.unifiedSources??record?.context_packet??{}
  const volume=declared.volume??declared.request?.volume??input.volume
  const number=declared.chapter??declared.request?.chapter??input.number
  if(!/^volume-\d{2}$/.test(volume??'')||!Number.isInteger(number)||number<1)throw workflowError('SUBMISSION_TARGET_REQUIRED','候选缺少明确的卷号与章号，请先关联目标卷和章节')
  if(input.volume&&input.volume!==volume||input.number!=null&&input.number!==number)throw workflowError('SUBMISSION_TARGET_MISMATCH','提交目标与候选卷号或章号不同')
  return {volume,number}
}
export function submissionBody(raw) {return String(raw).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/,'')}
export function formalSubmissionText(record,target) {
  const id=chapterIdentity(target.volume,target.number)
  return `---\nid: ${id}\nchapter_id: ${id}\nvolume: ${target.volume}\nchapter: ${target.number}\nstatus: committed\n---\n${record.draft}`
}
function sourceSet(context) {return context.blocks.filter(b=>dependencyBlocks.has(b.id)).map(b=>[b.id,b.sourceVersions])}
function checkCandidate(record) {
  if(!record||record.state!=='reviewed'||record.generation?.incomplete||record.review?.hard_failures?.length||!record.draft?.trim())throw workflowError('CANDIDATE_CHANGED','候选未通过审阅或正文不完整')
}

/** Application adoption contract; the generic six-step engine remains reusable. */
export function prepareSubmissionGuard(root,candidateId,path,{workflow,volume,number}={}) {
  if(typeof path!=='string'||!/^main\/[^/\\]+\.md$/u.test(path))throw workflowError('SUBMISSION_PATH_INVALID','正式正文必须保存到main目录的Markdown文件')
  const candidate=readGenerationRecord(root,candidateId);checkCandidate(candidate)
  const target=candidateSubmissionTarget(candidate,{volume,number}),snapshot=readSubmissionWorkflow(root,workflow)
  const fileNumber=chapterNumberOf(path.slice('main/'.length))
  if(fileNumber!=null&&fileNumber!==target.number)throw workflowError('SUBMISSION_TARGET_MISMATCH','正文文件章号与候选章节不同')
  assertProseAllowed(snapshot.project,snapshot.runtime,target)
  const configured=snapshot.project.volumes.find(v=>v.id===target.volume)
  if(target.number>configured.chapterCount)throw workflowError('CHAPTER_OUT_OF_RANGE','章节超出本卷规模')
  const atPath=snapshot.runtime.prose.find(p=>p.sourcePath===path)
  if(atPath&&(atPath.volume!==target.volume||atPath.number!==target.number))throw workflowError('SUBMISSION_TARGET_MISMATCH','正文文件属于另一卷或章节，不能覆盖')
  const targets=snapshot.runtime.prose.filter(p=>p.volume===target.volume&&p.number===target.number)
  if(targets.length>1||targets.some(p=>p.sourcePath!==path))throw workflowError('SUBMISSION_TARGET_CONFLICT','目标章已有其它正文文件，请先整理后再提交')
  const context=compilePrompt(createPromptSnapshot({root,kind:'prose',volume:target.volume,number:target.number,
    task:taskDescriptor({kind:'prose',volume:target.volume,number:target.number,mode:'generate',contractId:'prose-v1'})},snapshot))
  const generationSources=candidate.unified_inputs?.unifiedSources
  if(generationSources?.dependencies){
    const expected=generationSources.dependencies.filter(([id])=>dependencyBlocks.has(id)).map(([id,versions])=>[id,versions])
    if(canonicalJson(expected)!==canonicalJson(sourceSet(context)))throw workflowError('STALE_SOURCE','候选所依据的设定或前文已变化，请重新复核候选')
  }
  const canonical=targets[0]
  if(canonical?.sourceMissing)throw workflowError('STALE_SOURCE','目标正文原件已变化或缺失，请先修复正文索引')
  if(generationSources&&Object.hasOwn(generationSources,'target')&&(generationSources.target?.version??null)!==(canonical?.version??null))throw workflowError('STALE_TARGET','候选生成后目标正文已改变，请重新复核')
  const store=createWorkflowStore(root),absolute=store.path(path),beforeHash=existsSync(absolute)?sha256Text(readFileSync(absolute,'utf8')):null
  return {version:1,target,path,candidateId,candidateHash:sha256Text(canonicalJson(candidate)),bodyHash:sha256Text(candidate.draft),
    sources:sourceSet(context),scale:snapshot.project.scale,targetBeforeVersion:canonical?.version??null,targetBeforeHash:beforeHash}
}

export function validateSubmissionGuard(record,{workflow}={}) {
  const prose=record.files?.filter(f=>kinds.has(f.kind))??[]
  if(!prose.length)return
  if(prose.length!==1||!record.workflowGuard)throw workflowError('SUBMISSION_WORKFLOW_REQUIRED','正文提交缺少按卷工作流校验，请重新准备提交')
  const expected=record.workflowGuard
  const current=prepareSubmissionGuard(record.root,record.candidateId,prose[0].path,{workflow,...expected.target})
  if(canonicalJson(current)!==canonicalJson(expected))throw workflowError('STALE_SOURCE','提交预览后的候选、资料或目标正文已变化')
  const candidate=readGenerationRecord(record.root,record.candidateId)
  if(prose[0].content!==formalSubmissionText(candidate,current.target))throw workflowError('SUBMISSION_TARGET_MISMATCH','正式正文内容或卷章元数据与候选不同')
}

export function submissionProseAlreadyWritten(record) {
  const files=record.files?.filter(f=>f.kind==='prose')??[]
  if(!files.length)return false
  const store=createWorkflowStore(record.root)
  return files.some(f=>(f.after!==f.before||record.steps?.some(step=>step.name==='write-prose'&&step.state==='done'))&&existsSync(store.path(f.path))&&sha256Text(readFileSync(store.path(f.path),'utf8'))===f.after)
}
