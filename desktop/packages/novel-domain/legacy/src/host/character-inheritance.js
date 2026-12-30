import {CHARACTER_FIELDS,characterHash,characterState,modelCharacterStateInput} from './character-schema.js'

export const CHARACTER_INHERIT_CONTRACT='根据已采纳正文和有效单元记忆，更新指定角色到目标卷开始前的完整状态。保留人物身份；计划和作者预想不是已经发生的事件。只返回JSON {"state":{全部角色字段},"evidence":[{"field":"改变字段","sourceId":"实际来源ID","quote":"来源原句"}],"warnings":["无法确定之处"]}。每个相对基准改变的字段必须给出实际来源原句。没有依据的字段保持基准值，不猜测、不编造升级、痊愈或角色知情；姓名、身份、外貌、性格、动机、经历和现状为文字，别名、能力、资源、知识为文字数组，关系为{targetCharacterId,description}数组，自定义字段为文字键值。'

/** Evidence is checked against the exact formal material supplied to this task. */
export function parseInheritedState(parsed,baseline,sources,identities) {
  if(!parsed?.state||typeof parsed.state!=='object'||Array.isArray(parsed.state)||Object.keys(parsed.state).some(key=>!CHARACTER_FIELDS.includes(key)))throw Error('角色继承返回了无效状态字段')
  const state=characterState({...baseline,...modelCharacterStateInput(parsed.state,{identities})})
  if(state.relationships.some(relation=>relation.targetCharacterId&&!identities.some(identity=>identity.id===relation.targetCharacterId)))throw Error('角色继承返回了不存在的关系对象')
  const changed=CHARACTER_FIELDS.filter(field=>characterHash(state[field])!==characterHash(baseline[field]))
  if(!Array.isArray(parsed.evidence)||!Array.isArray(parsed.warnings)||parsed.warnings.some(warning=>typeof warning!=='string'))throw Error('角色继承缺少原文依据或待核对说明')
  const evidence=parsed.evidence.map(item=>{
    const source=sources.find(source=>source.id===item?.sourceId)
    if(!item||!CHARACTER_FIELDS.includes(item.field)||!source||typeof item.quote!=='string'||!item.quote.trim()||!source.content.includes(item.quote))throw Error('角色继承依据不是本次有效来源的原句，原结果已保留')
    return {field:item.field,sourceId:source.id,sourceVersion:source.version,quote:item.quote}
  })
  if(changed.some(field=>!evidence.some(item=>item.field===field)))throw Error('角色继承修改了没有实际原文依据的字段，原结果已保留')
  return {state,evidence,warnings:parsed.warnings}
}
