import {CHARACTER_FIELDS,characterState,modelCharacterStateInput} from './character-schema.js'
import {inspectPreparedCharacter} from './preparation-characters.js'
import {createSourceEvidenceMatcher,verifySourceEvidence} from './source-evidence.js'
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v)
/** Structured repair paths, independent of translated error messages. */
export function inspectCharacterCandidate(card,options={}){
 const issues=[]
 const add=(path,message)=>issues.push({path,message,code:'FIELD_INVALID'})
 if(card.state!==undefined&&!object(card.state))add('state','人物 state 必须为对象')
 if((options.characterImportVersion===1||options.characterGenerationVersion===1)&&card.state===undefined)add('state','角色转换需要结构化 state')
 if(object(card.state))for(const field of CHARACTER_FIELDS){
  try{const input=modelCharacterStateInput({[field]:card.state[field]},{identities:options.characterIdentities??[]});characterState(input,card.title,'',field!=='name')}catch(error){add(`state.${field}`,error.message)}
 }
 if(options.characterGenerationVersion===1){
  // Quality checks see normalized compatible fields; independent type defects
  // are already reported above, so one bad array never hides another field.
  for(const issue of inspectPreparedCharacter(card,object(card.state)?card.state:null,options))for(const path of issue.fields)add(path,issue.message)
 }
 if(options.characterImportVersion===1&&object(card.state)){
  if(card.state.name!==card.title)add('state.name','角色姓名与候选标题不一致')
  try{const state=modelCharacterStateInput({relationships:card.state.relationships},{identities:options.characterIdentities??[]});if(state.relationships?.some(r=>r.targetCharacterId&&!(options.characterIdentities??[]).some(i=>i.id===r.targetCharacterId)))add('state.relationships','人物关系引用了不存在的身份')}catch{}
 }
 if(card.plan!==undefined&&(typeof card.plan!=='string'||card.plan.length>60000))add('plan','未来计划必须为文字，且不超过60000字符')
 if(card.authorNotes!==undefined&&(!object(card.authorNotes)||Object.values(card.authorNotes).some(v=>typeof v!=='string')||['notes','secrets'].some(k=>card.authorNotes[k]?.length>60000)))add('authorNotes','作者备注必须为文字键值，单项不超过60000字符')
 if(options.sourceId){
  const required=options.mode==='extract'||card.origin!=='adapted'
  if(required&&(!Array.isArray(card.evidence)||!card.evidence.length))add('evidence','提取人物须附来源证据')
  else if(required&&options.sourceText&&!verifySourceEvidence(card.evidence,createSourceEvidenceMatcher(options.sourceText)).evidence.length)add('evidence','来源证据无法在原卡定位')
  if(options.mode==='extract'&&card.origin==='adapted')add('origin','忠实提取不能标记为改编')
 }
 return issues
}
