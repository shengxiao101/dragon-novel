import {canonicalJson} from '../lib/json.js'
import {PREPARATION_OUTPUT_TYPES} from './preparation-output-schema.js'
import {validationResultTool,readValidationToolResult} from './validation-result-channel.js'

export const PREPARATION_RESULT_TOOL='submit_preparation_result'
const invalid=()=>Object.assign(new Error('SESSION_API_RESULT_INVALID'),{code:'SESSION_API_RESULT_INVALID'})
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)

/** Result containers are declarations only; they never invoke Host tools or write cards. */
export function responseResultTool(contract) {
  if(contract?.type==='prose-validation-v1')return validationResultTool(contract)
  if(contract?.type!=='preparation-result-v1'||!Object.hasOwn(PREPARATION_OUTPUT_TYPES,contract.phase))return null
  const string={type:'string'},object={type:'object'},strings={type:'array',items:string}
  const state={type:'object',properties:Object.fromEntries([
    ...['name','identity','appearance','personality','motivation','pastEvents','currentCondition'].map(key=>[key,string]),
    ...['aliases','abilities','resources','knowledge'].map(key=>[key,strings]),
    ['relationships',{type:'array',items:object}],['customFields',{type:'object',additionalProperties:string}]
  ])}
  const card={type:'object',properties:{type:{type:'string',enum:[PREPARATION_OUTPUT_TYPES[contract.phase]]},
    title:string,content:string,slot:string,number:{type:'integer'},key:string,parent:{type:['string','null']},repairTarget:string,repairSupplement:string,
    origin:{type:'string',enum:['extracted','adapted']},evidence:strings,state,
    chapters:{type:'array',items:{type:'object',properties:{number:{type:'integer'},title:string,content:string,repairSupplement:string},required:['number','title','content']}}},required:['title','content']}
  return {name:PREPARATION_RESULT_TOOL,description:'提交当前准备阶段的最终候选 JSON 一次。参数与任务要求的 JSON 同结构，只提供可编辑候选，不执行操作、不保存或采纳卡片。也可直接返回同结构 JSON 文本，二选一。',
    parameters:{type:'object',properties:{discussion:string,cards:{type:'array',items:card},plots:{type:'array',items:object}},required:['discussion','cards'],additionalProperties:false}}
}

/** Decode only the single declared container; phase-specific candidate checks still follow. */
export function readResponseToolResult(block,contract) {
  if(contract?.type==='prose-validation-v1')return readValidationToolResult(block,contract)
  const tool=responseResultTool(contract)
  if(!tool||block?.name!==tool.name)throw Object.assign(new Error('SESSION_API_UNEXPECTED_TOOL_CALL'),{code:'SESSION_API_UNEXPECTED_TOOL_CALL'})
  if(typeof block.arguments!=='string'||block.arguments.length>4*1024*1024)throw invalid()
  let value
  try{value=JSON.parse(block.arguments)}catch{throw invalid()}
  if(!record(value)||typeof value.discussion!=='string'||!Array.isArray(value.cards)||value.cards.some(card=>!record(card)||typeof card.title!=='string'||typeof card.content!=='string')
    ||value.plots!==undefined&&(!Array.isArray(value.plots)||value.plots.some(plot=>!record(plot)))
    ||Object.keys(value).some(key=>!['discussion','cards','plots'].includes(key)))throw invalid()
  return canonicalJson(value)
}
