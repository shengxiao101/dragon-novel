const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value)
const formats=new Set(['world_json','world_json_array','character_book_v2','character_book_legacy','native_story_bible'])
const extensions={position:'position',depth:'depth',role:'role',probability:'probability',useProbability:'useProbability',scanDepth:'scan_depth',caseSensitive:'case_sensitive',matchWholeWords:'match_whole_words',excludeRecursion:'exclude_recursion',preventRecursion:'prevent_recursion',sticky:'sticky',cooldown:'cooldown',delay:'delay',outletName:'outlet_name'}
export function worldbookEntries(document,sourceFormat){
  const wrapped=object(document?.data?.character_book),body=wrapped?document.data.character_book:document
  if(!formats.has(sourceFormat)||!object(body)||!object(body.entries)&&!Array.isArray(body.entries))return {supported:false,rows:[]}
  const rows=Object.entries(body.entries).filter(([,entry])=>object(entry)).map(([key,raw])=>({key,raw,uid:String(raw.uid??raw.id??key),character:sourceFormat.startsWith('character_book')||!('uid'in raw)&&!('key'in raw)&&('keys'in raw||'enabled'in raw||'insertion_order'in raw)}))
  return {supported:rows.length===Object.keys(body.entries).length,rows}
}
export function worldbookEntryValue(row,field){
  const raw=row.raw
  if(field==='comment')return raw.comment??raw.name??''
  if(!row.character)return raw[field]??({disable:false,constant:false,selective:true,selectiveLogic:0,position:0,depth:4,role:0,order:100,useProbability:true,probability:100,key:[],keysecondary:[]}[field]??null)
  if(field==='disable')return !raw.enabled
  if(field==='key')return raw.keys??[]
  if(field==='keysecondary')return raw.secondary_keys??[]
  if(field==='order')return raw.insertion_order??100
  if(field==='selectiveLogic')return 0
  if(field==='position')return raw.extensions?.position??(raw.position==='before_char'?0:1)
  if(field in extensions)return raw.extensions?.[extensions[field]]??({depth:4,role:0,useProbability:true,probability:100}[field]??null)
  return raw[field]??({constant:false,selective:false,selectiveLogic:0}[field]??null)
}
export function patchWorldbookEntry(document,sourceFormat,key,field,value){
  const row=worldbookEntries(document,sourceFormat).rows.find(row=>row.key===key)
  if(!row)throw Error('词条已不存在')
  let raw={...row.raw}
  if(value===undefined){
    if(row.character&&field in extensions){
      raw.extensions={...raw.extensions}
      delete raw.extensions[extensions[field]]
    }else delete raw[row.character&&field==='order'?'insertion_order':field]
  }
  else if(row.character&&field==='disable')raw.enabled=!value
  else if(row.character&&field==='key')raw.keys=value
  else if(row.character&&field==='keysecondary')raw.secondary_keys=value
  else if(row.character&&field==='order')raw.insertion_order=value
  else if(row.character&&field in extensions)raw.extensions={...raw.extensions,[extensions[field]]:value}
  else raw[field]=value
  const wrapped=object(document.data?.character_book),body=wrapped?document.data.character_book:document
  const entries=Array.isArray(body.entries)?body.entries.map((entry,index)=>String(index)===key?raw:entry):{...body.entries,[key]:raw}
  const next={...body,entries}
  return wrapped?{...document,data:{...document.data,character_book:next}}:next
}
