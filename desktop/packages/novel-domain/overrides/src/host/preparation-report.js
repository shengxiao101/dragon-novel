import {planPreparationImprovement} from './preparation-improvement.js'
import {inspectBlueprintBody} from '../lib/blueprint-contract.js'
import {inspectPlanningContent} from '../lib/planning-card-contract.js'
import {inspectCharacterCandidate} from './preparation-character-inspection.js'
import {CHARACTER_FIELDS} from './character-schema.js'
import {parsePreparationCandidates} from './workflow-v2-candidates.js'
import {sha256Text} from '../lib/hashing.js'

export const PREPARATION_REPORT_RULES='preparation-inspection-3'
const labels={title:'名称',content:'正文',type:'卡片类型',status:'状态',authority:'设定来源',name:'姓名',identity:'身份',appearance:'外貌',personality:'性格',motivation:'动机',currentCondition:'当前处境',abilities:'能力',resources:'资源',relationships:'人物关系',pastEvents:'经历',knowledge:'已知信息',aliases:'别名',customFields:'其他资料',plan:'未来计划',authorNotes:'作者备注',evidence:'来源证据',origin:'提取 / 改编'}
/** Report rows hold measurements and paths only, never a second copy of prose. */
export function inspectPreparation(text,options={}){
 const rows=[]
 const add=(key,card,field,valid,extra={})=>rows.push({key,card,field,valid,checked:true,...extra})
 let plan
 try{plan=planPreparationImprovement(text,options)}catch(error){return {rows:[{key:'source',card:'保留结果',field:'结构与身份',valid:false,checked:true,code:'SOURCE_UNSAFE',message:error.message}],repairable:!!text?.trim(),reason:error.message}}
 add('source','保留结果','结构与身份',true)
 const inspectBody=(content,inspection,prefix,title)=>{
  add(`${prefix}:total`,title,'内容总字数',inspection.length>=inspection.minimum,{actual:inspection.length,minimum:inspection.minimum,code:'TOTAL_SHORT'})
  for(const field of inspection.fields)add(`${prefix}:field:${field.name}`,title,field.name,field.valid,{actual:field.actual,minimum:field.required,code:field.code})
  const missing=new Set(inspection.missingSections)
  if(options.blueprintVersion===1)for(const name of inspection.sections??[])add(`${prefix}:section:${name}`,title,`分区 · ${name}`,!missing.has(name),{code:'SECTION_MISSING'})
  for(const issue of inspection.issues.filter(i=>!['TOTAL_SHORT','SECTION_MISSING','FIELD_SHORT','FIELD_MISSING','FIELD_DUPLICATE'].includes(i.code)))add(`${prefix}:${issue.path}`,title,'开放决策说明',false,{code:issue.code,message:issue.message})
 }
 for(const item of plan.plans){
  const card=item.original,title=typeof card.title==='string'&&card.title.trim()?card.title:`候选 ${plan.plans.indexOf(item)+1}`,key=options.blueprintVersion===1||['P5','P6'].includes(options.phase)?item.key:`candidate:${plan.plans.indexOf(item)}`
  add(`${key}:exists`,title,'候选卡',true)
  for(const field of ['title','content','type','status','authority']){
   const valid=field==='title'||field==='content'?typeof card[field]==='string'&&!!card[field].trim()&&!item.editable.includes(field):!item.editable.includes(field)
   if(field==='status'||field==='authority'){if(options.blueprintVersion!==1)continue}
   add(`${key}:${field}`,title,labels[field],valid,{code:'FIELD_INVALID'})
  }
  if(options.blueprintVersion===1&&options.blueprintSchemaVersion>=2)inspectBody(card.content,inspectBlueprintBody(card.slot,card.content,{schemaVersion:options.blueprintSchemaVersion,status:['confirmed','planned','mixed','candidate','open'].includes(card.status)?card.status:'candidate'}),key,title)
  if(options.planningSchemaVersion===1&&['P4','P5'].includes(options.phase))inspectBody(card.content,inspectPlanningContent(options.phase,card.content),key,title)
  if(options.phase==='P2'){
   const issues=inspectCharacterCandidate(card,options),paths=[...CHARACTER_FIELDS.map(f=>`state.${f}`),'plan','authorNotes',...(options.sourceId?['evidence','origin']:[])]
   if(issues.some(i=>i.path==='state'))paths.push('state')
   for(const path of paths){const issue=issues.find(i=>i.path===path);add(`${key}:${path}`,title,labels[path.replace('state.','')]??path,!issue,{code:issue?.code??'OK',...(issue?{message:issue.message}:{})})}
   const titleIssue=issues.find(i=>i.path==='title');if(titleIssue)Object.assign(rows.find(r=>r.key===`${key}:title`),{valid:false,message:titleIssue.message,code:titleIssue.code})
  }
  if(options.phase==='P6'&&options.planningVersion===1){
   const chapters=Array.isArray(card.chapters)?card.chapters:[]
   if(options.planningSchemaVersion===1)inspectBody(card.content,inspectPlanningContent('P6_SUMMARY',card.content),`${key}:summary`,title)
   for(let number=(card.number-1)*15+1;number<=card.number*15;number++){
    const chapter=chapters.find(c=>c?.number===number),caption=`${title} · 第${number}章`,prefix=`${key}:chapter:${number}`
    add(`${prefix}:exists`,caption,'章节设定',!!chapter,{code:'CHAPTER_MISSING'})
    if(!chapter)continue
    add(`${prefix}:title`,caption,'章节名称',typeof chapter.title==='string'&&!!chapter.title.trim(),{code:'FIELD_INVALID'})
    if(options.planningSchemaVersion===1)inspectBody(chapter.content,inspectPlanningContent('P6',chapter.content,{chapterNumber:number}),prefix,caption)
    else add(`${prefix}:content`,caption,'章节内容',typeof chapter.content==='string'&&!!chapter.content.trim(),{code:'FIELD_INVALID'})
   }
  }
 }
 for(const key of plan.missing)add(`${key}:exists`,key,'缺少候选卡',false,{code:'CARD_MISSING'})
 add('plots','本轮候选','情节列表格式',!plan.plotsMutable,{code:'PLOTS_INVALID'})
 // Global parser acceptance is still authoritative. Unknown constraints are
 // explicit and never turned into guessed AI-editable field names.
 try{parsePreparationCandidates(text,options);add('acceptance','本轮候选','阶段完整校验',true)}catch(error){add('acceptance','本轮候选','阶段完整校验',false,{code:'ACCEPTANCE_FAILED',message:error.message})}
 const actionable=plan.targets.length>0||rows.some(row=>row.code==='ACCEPTANCE_FAILED')
 return {rows,repairable:actionable,reason:actionable?'':'没有可安全单独修复的缺陷，请编辑保留结果后重新检查'}
}
export function preparationReport(job,options={}){
 const chapter=job.chapters?.[0],repair=chapter?.improvement??chapter?.lastImprovement,history=chapter?.history??[]
 const source=version=>version===chapter?.version?chapter:history.findLast(item=>item.version===version&&item.state!=='improvement-response')
 const baseline=repair?source(repair.sourceVersion):null
 const pendingPatch=!!chapter?.improvement&&chapter.improvement.mergedVersion!==chapter.version
 const repairing=job.state==='running'&&pendingPatch
 const current=pendingPatch?baseline:chapter
 if(!current?.text)return {jobId:job.id,rows:[],counts:{total:0,passed:0,remaining:0,fixed:0,regressed:0,unchecked:0},canImprove:false,reason:'暂时没有可检查的完整保留结果'}
 const after=inspectPreparation(current.text,options),before=baseline?.text?inspectPreparation(baseline.text,options):null,map=new Map(before?.rows.map(row=>[row.key,row])??[])
 const rows=after.rows.map(row=>{const old=map.get(row.key);return {...row,beforeActual:old?.actual,beforeValid:old?.valid,changed:!!old&&(row.valid!==old.valid||row.actual!==old.actual),status:old?.valid===true&&!row.valid?'regressed':old?.valid===false&&row.valid?'fixed':row.valid?'passed':'remaining'}})
 if(before)for(const old of before.rows)if(!rows.some(row=>row.key===old.key))rows.push({...old,actual:null,checked:false,beforeActual:old.actual,beforeValid:old.valid,status:'unchecked'})
 const counts={total:rows.length,passed:rows.filter(r=>r.valid&&r.checked).length,remaining:rows.filter(r=>!r.valid&&r.checked).length,fixed:rows.filter(r=>r.status==='fixed').length,regressed:rows.filter(r=>r.status==='regressed').length,unchecked:rows.filter(r=>!r.checked).length}
 return {jobId:job.id,version:current.version,baselineVersion:baseline?.version??null,rulesVersion:PREPARATION_REPORT_RULES,reportVersion:sha256Text(`${current.version}:${baseline?.version??''}:${PREPARATION_REPORT_RULES}`),repairing,canReparse:job.phase==='P2'&&job.state==='failed'&&chapter.finishReason==='stop'&&counts.remaining===0&&!job.candidates?.cards?.some(c=>c.adoptedId||c.authorEdited)&&!job.candidates?.plots?.some(p=>p.adoptedId),candidateEdits:!!job.candidates?.cards?.some(c=>c.authorEdited),rows,counts,canImprove:job.state==='failed'&&!job.candidates?.cards?.some(c=>c.adoptedId||c.authorEdited)&&!job.candidates?.plots?.some(p=>p.adoptedId)&&after.repairable,reason:after.reason}
}
