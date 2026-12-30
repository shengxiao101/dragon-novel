import {createRevision} from '../novel-domain/legacy/src/compat/preset-revision.js'

export const MAX_PRESET_BYTES=2*1024*1024
const fail=(code,message)=>Object.assign(Error(message),{code})
export function parsePreset(text){
  if(typeof text!=='string'||Buffer.byteLength(text)>MAX_PRESET_BYTES)throw fail('PRESET_EDIT_INVALID','预设内容不能超过 2 MiB')
  let value
  try{value=JSON.parse(text.replace(/^\uFEFF/,''))}catch{throw fail('PRESET_EDIT_INVALID','预设 JSON 格式有误，请检查后保存')}
  if(!value||typeof value!=='object'||Array.isArray(value))throw fail('PRESET_EDIT_INVALID','预设内容必须是 JSON 对象')
  return value
}
export function editRevision(current,{expectedRevision,text}){
  const document=parsePreset(text)
  if(current.revision!==expectedRevision)throw fail('PRESET_STALE','预设版本已变化，请重新打开后编辑；当前修改尚未保存')
  if(current.sourceFormat==='prompt_manager_bundle'&&(!document.data||typeof document.data!=='object'||Array.isArray(document.data)))throw fail('PRESET_EDIT_INVALID','提示词管理器预设需要保留 data 对象')
  if(current.rawText===text)return current
  const revision=createRevision({sourceName:current.sourceName,rawFormat:current.sourceFormat,rawText:text,revision:current.revision+1})
  return {...revision,id:current.id}
}
