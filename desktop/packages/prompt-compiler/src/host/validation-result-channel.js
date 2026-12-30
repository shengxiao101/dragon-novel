/** A declared response container, never an executable Host tool. */
import {canonicalJson} from '../lib/json.js'
export const VALIDATION_RESULT_TOOL='submit_prose_validation'
export function validationResultTool(contract) {
  if(contract?.type!=='prose-validation-v1'||!/^[a-f0-9]{64}$/.test(contract.inputHash??''))return null
  const strings={type:'array',items:{type:'string'}},objects={type:'array',items:{type:'object'}}
  return {name:VALIDATION_RESULT_TOOL,description:'提交本次最终校验 JSON 结果一次。参数包含完整修订正文和报告，不执行外部操作。也可直接返回同协议 JSON 文本，二选一。',parameters:{
    // Tool definitions can become part of the provider's prompt prefix. Keep
    // this schema identical across chapters and rounds; the per-call hash is
    // already in the task tail and is still checked exactly when decoding.
    type:'object',properties:{protocol:{type:'string',enum:['prose-validation-v1']},inputHash:{type:'string',pattern:'^[a-f0-9]{64}$',description:'原样复制本轮校验输入的 inputHash；与本轮原文不匹配的结果会被拒绝。'},changed:{type:'boolean'},text:{type:'string'},summary:{type:'string'},issues:objects,changes:strings,remaining:strings,decisions:strings,facts:objects},
    required:['protocol','inputHash','changed'],additionalProperties:false}}
}
export function readValidationToolResult(block,contract) {
  if(!validationResultTool(contract)||block?.name!==VALIDATION_RESULT_TOOL)throw Object.assign(new Error('SESSION_API_UNEXPECTED_TOOL_CALL'),{code:'SESSION_API_UNEXPECTED_TOOL_CALL'})
  if(typeof block.arguments!=='string'||block.arguments.length>4*1024*1024)throw Object.assign(new Error('SESSION_API_RESULT_INVALID'),{code:'SESSION_API_RESULT_INVALID'})
  let value
  try{value=JSON.parse(block.arguments)}catch{throw Object.assign(new Error('SESSION_API_RESULT_INVALID'),{code:'SESSION_API_RESULT_INVALID'})}
  if(!value||Array.isArray(value)||value.protocol!=='prose-validation-v1'||value.inputHash!==contract.inputHash||typeof value.changed!=='boolean'||value.changed&&typeof value.text!=='string')throw Object.assign(new Error('SESSION_API_RESULT_INVALID'),{code:'SESSION_API_RESULT_INVALID'})
  const fields=validationResultTool(contract).parameters.properties
  if(Object.keys(value).some(key=>!Object.hasOwn(fields,key))||['text','summary'].some(key=>value[key]!==undefined&&typeof value[key]!=='string')||['issues','facts'].some(key=>value[key]!==undefined&&(!Array.isArray(value[key])||value[key].some(item=>!item||typeof item!=='object'||Array.isArray(item))))||['changes','remaining','decisions'].some(key=>value[key]!==undefined&&(!Array.isArray(value[key])||value[key].some(item=>typeof item!=='string'))))throw Object.assign(new Error('SESSION_API_RESULT_INVALID'),{code:'SESSION_API_RESULT_INVALID'})
  return canonicalJson(value)
}
