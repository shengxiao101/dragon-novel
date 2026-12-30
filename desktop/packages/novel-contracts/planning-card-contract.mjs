export const allowsEmptyPlanningSection=(name,body)=>['待定与留白','待定事项','待定项'].includes(name)&&/^无[。.!！]?$/u.test(body.trim())
import {unicodeLength,planningFieldRanges} from './content-inspection.mjs'
/** Content contracts for the volume, unit and chapter planning cards. */
export const PLANNING_CARD_MIN_CHARS = Object.freeze({ P4: 1800, P5: 1000, P6_SUMMARY: 200, P6_CHAPTER: 140 })
export const PLANNING_CARD_MINIMUM_RATIO = 0.5
export const PLANNING_SECTION_MIN_CHARS = 20

const sections = Object.freeze({
  P4: ['本卷定位与边界', '卷首状态', '本卷目标', '主要冲突线', '关键转折与高潮', '卷末状态与后续承接', '全书主线映射', '待定与留白'],
  P5: ['覆盖范围与单元定位', '承接与目标', '事件链', '推进与升级', '单元结尾', '与相邻单元的衔接', '待定事项'],
  P6: ['章节作用', '场景与人物', '行动与阻力', '结果与变化', '前后承接', '待定项'],
})

export function planningSectionTemplate(phase) {
  return (sections[phase] ?? []).map(title => `### ${title}\n`).join('\n')
}

export function planningMinimumChars(phase) {
  const minimum = PLANNING_CARD_MIN_CHARS[phase]
  return minimum ? Math.ceil(minimum * PLANNING_CARD_MINIMUM_RATIO) : 0
}

export function inspectPlanningContent(phase,content,{chapterNumber}={}){
 const text=String(content??''),length=unicodeLength(text),minimum=planningMinimumChars(phase),entries=planningFieldRanges(text),issues=[]
 if(minimum&&length<minimum)issues.push({code:'TOTAL_SHORT',path:'content',actual:length,minimum,message:`${phase}规划内容过短：原最低要求${PLANNING_CARD_MIN_CHARS[phase]}个，当前按50%至少需要${minimum}个非空白字符，当前${length}`})
 const fields=(sections[phase]??[]).map(name=>{
  const matches=entries.filter(e=>e.title===name),entry=matches[0],body=entry?text.slice(entry.bodyStart,entry.end):'',actual=matches.length===1?unicodeLength(body):null,required=Math.ceil(PLANNING_SECTION_MIN_CHARS*PLANNING_CARD_MINIMUM_RATIO)
  const allowed=allowsEmptyPlanningSection(name,body),valid=matches.length===1&&(actual>=required||allowed)
  const code=matches.length!==1?(matches.length?'FIELD_DUPLICATE':'FIELD_MISSING'):'FIELD_SHORT'
  if(!valid)issues.push({code,path:`field:${name}`,actual,minimum:required,message:matches.length!==1?`${phase}规划缺少“${name}”字段或标题重复`:`${phase}规划“${name}”字段内容不足：原最低要求${PLANNING_SECTION_MIN_CHARS}个，当前按50%至少需要${required}个非空白字符，请写具体内容${phase==='P6'&&chapterNumber?`（第${chapterNumber}章）`:''}`})
  return {name,required,actual,valid,entries:matches,code:valid?'OK':code}
 })
 if(phase==='P6'&&chapterNumber!==undefined&&length<planningMinimumChars('P6_CHAPTER'))issues.push({code:'TOTAL_SHORT',path:'content',actual:length,minimum:planningMinimumChars('P6_CHAPTER'),message:`第${chapterNumber}章设定过短：原最低要求${PLANNING_CARD_MIN_CHARS.P6_CHAPTER}个，当前按50%至少需要${planningMinimumChars('P6_CHAPTER')}个非空白字符，当前${length}`})
 return {length,minimum:phase==='P6'&&chapterNumber!==undefined?planningMinimumChars('P6_CHAPTER'):minimum,fields,issues,missingSections:[],legacy:false}
}
export function validatePlanningContent(phase,content,options={}){
 const report=inspectPlanningContent(phase,content,options);if(report.issues.length)throw Error(report.issues[0].message);return true
}
