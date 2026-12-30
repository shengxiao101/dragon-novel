export { concreteCharacterContract } from './preparation-character-contract.js'

const profileFields = { identity: '身份', appearance: '外貌', personality: '性格', motivation: '动机', currentCondition: '当前处境' }
const normalized = value => String(value ?? '').normalize('NFKC').replace(/[\s*_`#]/gu, '').trim()
const collectiveName = /(?:势力|各方|各国|各门派|各宗门|七国|诸国|诸侯|仙门|门派|宗门|阵营)(?:的)?(?:势力)?(?:代表|人物|角色|成员|群像|群体)$/u
const placeholderName = /^(?:角色|人物|新角色|新人物|人物姓名|角色姓名|姓名|待定|未定|未命名|未知|未确定|尚未具名|姓名待定|待定姓名|待命名)(?:[\d甲乙丙丁]+)?$/u
const emptyProfile = /^(?:待定|未定|未确定|未知|暂无|不详|待补充|未设定|尚未确定|尚未设定|尚未具名|待作者确认|未指定|待填写|tbd|unknown|n\/a)(?:$|[，。；：,.;:]|以作者|由作者|需作者|需要作者)/iu

/** Quality checks for generated proposals; source extraction may be incomplete. */
export function inspectPreparedCharacter(candidate, state, { sourceId, mode } = {}) {
  const issues=[]
  const name = normalized(candidate.title)
  if (collectiveName.test(name) || /^(?:群体|集体|势力|阵营|组织)(?:角色|人物|代表)?$/u.test(name) || /(?:各方|各国|各门派|各宗门).{0,16}(?:代表|成员|人物)/u.test(normalized(state?.identity))) {
    issues.push({fields:['title','state.name','state.identity'],message:`角色“${candidate.title}”是群体或势力占位；请生成有姓名和独立身份的具体人物`})
  }
  // Extraction faithfully preserves missing source details. Ordinary generation
  // must supply a usable profile instead of inheriting extraction's empty fields.
  if (sourceId || mode === 'extract') return issues
  if (placeholderName.test(name)) issues.push({fields:['title','state.name'],message:`角色“${candidate.title}”仍是姓名占位；请为具体人物拟定姓名或独有称呼`})
  if (!state || !normalized(candidate.state?.name) || normalized(state.name) !== name) issues.push({fields:['state.name'],message:`角色“${candidate.title}”必须提供完整 state，姓名与卡片标题一致`})
  const missing = Object.entries(profileFields).filter(([field]) => !/[\p{L}\p{N}]/u.test(normalized(state?.[field])) || emptyProfile.test(normalized(state?.[field])))
  if (missing.length) issues.push({fields:missing.map(([field])=>`state.${field}`),message:`角色“${candidate.title}”缺少具体的${missing.map(([,label])=>label).join('、')}；请补全独立人物设定，不能用待定或未确定占位`})
  return issues
}
export function validatePreparedCharacter(candidate,state,options={}) {
  const issue=inspectPreparedCharacter(candidate,state,options)[0]
  if(issue)throw Error(issue.message)
}

