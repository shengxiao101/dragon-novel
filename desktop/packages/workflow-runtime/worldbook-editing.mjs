import {importWorldbook,loadWorldbook,saveWorldbook,toNormalizedObject,bookEntryKey} from '../novel-domain/legacy/src/compat/worldbook-import.js'
import {EDITABLE_ENTRY_FIELDS,ENTRY_FIELD_GROUPS} from '../novel-domain/legacy/src/host/worldbook-editor.js'
const error=(code,message)=>Object.assign(Error(message),{code})
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
function parse(text){
  if(typeof text!=='string'||Buffer.byteLength(text)>20*1024*1024)throw error('WORLDBOOK_EDIT_INVALID','世界书内容不能超过 20 MiB')
  let value;try{value=JSON.parse(text.replace(/^\uFEFF/,''))}catch{throw error('WORLDBOOK_EDIT_INVALID','世界书 JSON 格式有误，请检查后保存')}
  if(!object(value))throw error('WORLDBOOK_EDIT_INVALID','世界书内容必须是 JSON 对象')
  return value
}
function editableText(book){
  // Earlier domain editors change normalized entries while keeping imported raw.
  // Surface those current values rather than resurrecting the original on save.
  if(!book.edits?.length&&!book.entries.some(entry=>entry.derived))return book.rawOriginal
  if(!['world_json','world_json_array','character_book_v2','character_book_legacy','native_story_bible'].includes(book.sourceFormat))throw error('WORLDBOOK_EDIT_UNSUPPORTED','该格式含其他入口的修改，请先导出规范化世界书后重新导入')
  const original=parse(book.rawOriginal),current=toNormalizedObject(book)
  const value=object(original.data?.character_book)?{...original,data:{...original.data,character_book:current}}:{...original,...current}
  return JSON.stringify(value,null,2)+'\n'
}
export function readWorldbookEdit(root,bookId){
  const book=loadWorldbook(root,bookId),text=editableText(book);parse(text)
  return {bookId:book.bookId,revision:book.revision,sourceName:book.sourceName,sourceFormat:book.sourceFormat,activationSupported:book.activationSupported,entryCount:book.entries.length,protectedEntryIds:book.entries.filter(entry=>entry.derived).map(entry=>String(entry.uid)),text}
}
export function saveWorldbookEdit(root,{bookId,expectedRevision,text}){
  const value=parse(text),current=loadWorldbook(root,bookId)
  if(!Number.isInteger(expectedRevision)||current.revision!==expectedRevision)throw error('WORLDBOOK_STALE','世界书版本已变化，请重新打开后编辑；当前修改尚未保存')
  const baseline=editableText(current)
  if(text===baseline)return {ok:true,bookId,revision:current.revision,unchanged:true}
  const updated=importWorldbook(value,{sourceName:current.sourceName,sourceFormat:current.sourceFormat,projectId:current.projectId,rawText:text})
  if(updated.bookId!==current.bookId){
    updated.bookId=current.bookId
    for(const entry of updated.entries)entry._plugin={...entry._plugin,bookId:current.bookId,key:bookEntryKey(current.bookId,entry.uid)}
    updated.entryKeys=updated.entries.map(entry=>entry._plugin.key)
    updated.entryIndex=Object.fromEntries(updated.entries.map(entry=>[entry._plugin.key,entry]))
  }
  const previousById=new Map(current.entries.map(entry=>[String(entry.uid),entry]))
  for(const entry of updated.entries)for(const field of ENTRY_FIELD_GROUPS.flatMap(group=>group.fields)){
    const value=entry[field.name],previous=previousById.get(String(entry.uid))
    if(value===undefined||value===null||previous&&JSON.stringify(previous[field.name])===JSON.stringify(value))continue
    let valid=true
    if(field.kind==='boolean')valid=typeof value==='boolean'
    else if(field.kind==='number')valid=field.legacyBoolean&&typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value)&&(field.min===undefined||value>=field.min)&&(field.max===undefined||value<=field.max)
    else if(field.kind==='enum')valid=field.values.includes(value)
    else if(['key','keysecondary'].includes(field.name)||field.kind==='multiselect')valid=Array.isArray(value)&&value.every(item=>typeof item==='string')
    else if(field.kind==='text'||field.kind==='multiline')valid=typeof value==='string'
    if(!valid)throw error('WORLDBOOK_EDIT_INVALID',`世界书字段 ${field.name} 的类型或取值无效，请检查后保存`)
  }
  const derived=current.entries.filter(entry=>entry.derived)
  const normalized=derived.length?new Map(importWorldbook(parse(baseline),{sourceName:current.sourceName,sourceFormat:current.sourceFormat,projectId:current.projectId,rawText:baseline}).entries.map(entry=>[String(entry.uid),entry])):null
  for(const previous of derived){
    const original=normalized.get(String(previous.uid))
    const matches=updated.entries.filter(entry=>String(entry.uid)===String(previous.uid))
    if(!original||matches.length!==1||EDITABLE_ENTRY_FIELDS.some(field=>JSON.stringify(matches[0][field])!==JSON.stringify(original[field])))throw error('WORLDBOOK_DERIVED_READONLY','自动同步的词条请在来源设定卡中修改，其余内容尚未保存')
    matches[0].derived=previous.derived
  }
  const saved=saveWorldbook(root,{...current,...updated,edits:[],bookId:current.bookId,revision:current.revision+1})
  return {ok:true,bookId:saved.bookId,revision:saved.revision,entryCount:saved.entries.length}
}
