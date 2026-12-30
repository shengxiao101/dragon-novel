/** Bounded, file-based imports. A review is scoped to a work and runtime session. */
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'
import { atomicWriteJson } from '../lib/fsx.js'
import { jsonText } from '../lib/json.js'
import { resolveProjectPathWithin } from '../lib/paths.js'
import { createRevision, listPresets } from '../compat/preset-revision.js'
import { importFromText } from './preset-editor.js'
import { importWorldbook } from '../compat/worldbook-import.js'
import { saveWorldbook, listWorldbooks, loadWorldbook } from '../compat/worldbook-import.js'
import { loadTavernCardBytes, normalizeCard } from '../story-bible/character-cards-decode.js'

const fail=(code,reason)=>({ok:false,code,reason})
// Original bytes and decoded JSON both remain in the attributed record.
const sourceStorageLimit=64*1024*1024
const hash=bytes=>createHash('sha256').update(bytes).digest('hex')
const limits={preset:8*1024*1024,worldbook:8*1024*1024,source:2*1024*1024,character:16*1024*1024}
function validBase64(value) {
 // Repeating four-character groups can overflow the regexp stack on large PNGs.
 if(value.length%4!==0)return false
 const padding=value.endsWith('==')?2:value.endsWith('=')?1:0
 return !/[^A-Za-z0-9+/]/.test(value.slice(0,value.length-padding))
}
function target(root,relative,mode='read') {
 const r=resolveProjectPathWithin(root,relative,mode)
 if(!r.ok)throw Error(r.reason)
 return r.absolute
}
function decode(input) {
 const {kind,name}=input??{}
 if(!Object.hasOwn(limits,kind)||typeof name!=='string'||!name||name.length>255||/[\\/\x00-\x1f]/.test(name))throw Error('请选择有效的文件。')
 const ext=extname(name).toLowerCase(), allowed=kind==='source'?['.md','.txt']:kind==='character'?['.json','.png']:['.json']
 if(!allowed.includes(ext))throw Error('该文件类型不受支持。')
 if(input.base64!==undefined&&(typeof input.base64!=='string'||input.base64.length>Math.ceil(limits[kind]*4/3)+4||!validBase64(input.base64)))throw Error('文件编码无效或超过大小上限。')
 const bytes=input.base64!==undefined?Buffer.from(input.base64,'base64'):Buffer.from(typeof input.text==='string'?input.text:'','utf8')
 if(!bytes.length||bytes.length>limits[kind])throw Error('文件为空或超过该类型的大小上限。')
 const text=ext==='.png'?'':new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
 let summary={kind,name,bytes:bytes.length,hash:hash(bytes)}, parsed=null, embeddedWorldbook=null
 if(kind==='preset') { const rev=createRevision({sourceName:name,rawText:text}); summary={...summary,sourceFormat:rev.sourceFormat,warnings:rev.warnings??[]}; if(rev.normalized?.runnable===false)summary.warning='该预设可以保存，但不能直接运行。' }
 else if(kind==='worldbook') { parsed=JSON.parse(text.replace(/^\uFEFF/,''));const book=importWorldbook(parsed,{sourceName:name,rawText:text});summary={...summary,sourceFormat:book.sourceFormat,entryCount:book.entries.length,rawOnly:book.rawOnly,convertible:book.convertible,activationSupported:book.activationSupported,conversionGap:book.conversionGap,rawEntryCount:book.rawEntries?.length??book.entries.length,warnings:book.warnings??[]} }
 else if(kind==='character') {
  parsed=loadTavernCardBytes(bytes,name);const card=normalizeCard(parsed)
  summary={...summary,characterName:card.name,sourceFormat:'character-card',hasEmbeddedWorldbook:!!card.character_book,worldbookEntries:0,warning:'角色卡作为来源资料保存；提取或改编为候选并确认后成为项目角色，不会直接覆盖已有角色。'}
  if(card.character_book)try{
   const wrapper={spec:'chara_card_v2',spec_version:'2.0',data:{name:card.name,character_book:card.character_book}}
   const bookHash=hash(Buffer.from(JSON.stringify(card.character_book)))
   embeddedWorldbook=importWorldbook(wrapper,{sourceName:`${card.name.slice(0,80)} · 内嵌世界书-${bookHash.slice(0,12)}.json`})
   summary.worldbookEntries=embeddedWorldbook.entries.length;summary.worldbookName=card.character_book.name||`${card.name} · 内嵌世界书`
   summary.worldbookWarnings=embeddedWorldbook.warnings??[]
  }catch(error){summary.worldbookError=String(error.message??error)}
 }
 return {kind,name,text,bytes,parsed,summary,embeddedWorldbook}
}
export function createFileImportService(options = {}) {
 const reviews=new Map()
 let importCharacter = typeof options.onCharacterImported === 'function' ? options.onCharacterImported : null
 const base=(root,kind)=>hash(JSON.stringify(kind==='preset'?listPresets(root):kind==='worldbook'?listWorldbooks(root):[]))
 const service={
  preview(root,input,sessionId) {
   try {
    if(!root)throw Error('请先绑定作品。')
    const file=decode(input)
    for(const [id,t] of reviews)if(t.expiresAt<Date.now())reviews.delete(id)
    // Re-previewing identical bytes supersedes that file's old review. This also
    // makes a 32-file batch import possible without weakening library checks.
    for(const [id,ticket] of reviews)if(ticket.root===root&&ticket.sessionId===sessionId&&ticket.file.kind===file.kind&&ticket.file.name===file.name&&ticket.file.summary.hash===file.summary.hash)reviews.delete(id)
    if(reviews.size>=32)return fail('FILE_REVIEW_LIMIT','待确认文件过多，请稍后重试。')
    const reviewId=randomUUID(),expiresAt=Date.now()+15*60*1000
    reviews.set(reviewId,{root,sessionId,file,expiresAt,base:base(root,file.kind)})
    return {ok:true,reviewId,expiresAt,summary:file.summary,textPreview:file.text}
   }catch(error){return fail('FILE_IMPORT_INVALID',String(error.message??error))}
  },
  commit(root,input,sessionId) {
   const ticket=reviews.get(input?.reviewId)
   if(!ticket||ticket.root!==root||ticket.sessionId!==sessionId||ticket.expiresAt<Date.now())return fail('FILE_REVIEW_EXPIRED','文件预览已过期或不属于当前作品与会话，请重新选择。')
   if(input.kind!==undefined&&input.kind!==ticket.file.kind)return fail('FILE_IMPORT_KIND_MISMATCH','文件类型与已预览内容不一致，请重新选择文件。')
   try {
    const {file}=ticket
    if(base(root,file.kind)!==ticket.base)return fail('FILE_IMPORT_STALE','导入库已变化，请重新预览文件。')
    let outcome
    if(file.kind==='preset')outcome=importFromText(root,{sourceName:file.name,text:file.text})
    else if(file.kind==='worldbook'){const book=saveWorldbook(root,importWorldbook(file.parsed,{sourceName:file.name,rawText:file.text}));outcome={ok:true,bookId:book.bookId,revision:book.revision,entryCount:book.entries.length,rawOnly:book.rawOnly,convertible:book.convertible,activationSupported:book.activationSupported,conversionGap:book.conversionGap,rawEntryCount:book.rawEntries?.length??book.entries.length}}
    else {
     if(file.kind==='character'&&input.includeWorldbook===true&&file.summary.hasEmbeddedWorldbook&&!file.embeddedWorldbook)throw Error(`内嵌世界书无法导入：${file.summary.worldbookError||'格式无效'}。取消“同时导入世界书”可仅导入角色来源。`)
     const id=hash(JSON.stringify({hash:file.summary.hash,kind:file.kind,name:file.name}))
     const source={id,kind:file.kind,name:file.name,bytes:file.bytes.length,hash:file.summary.hash,text:file.kind==='character'?JSON.stringify(file.parsed):file.text,originalBase64:file.bytes.toString('base64'),createdAt:new Date().toISOString()}
     if(Buffer.byteLength(jsonText(source))>sourceStorageLimit)throw Error('来源记录超过存储上限，请减少文件内容。')
     const path=target(root,`.novel-workshop/sources/${id}.json`,'write')
     if(!existsSync(path))atomicWriteJson(path,source)
     let worldbook=null
     if(file.kind==='character'&&input.includeWorldbook===true&&file.embeddedWorldbook){
      const imported=file.embeddedWorldbook,existing=listWorldbooks(root).find(book=>book.bookId===imported.bookId)
      const book=existing?loadWorldbook(root,existing.bookId):saveWorldbook(root,imported)
      worldbook={bookId:book.bookId,revision:book.revision,entryCount:book.entries.length,alreadyImported:!!existing}
     }
     outcome={ok:true,sourceId:id,...(worldbook?{worldbook}: {})}
     // A Tavern card is a project character as soon as it is imported.  The
     // source record remains available for re-editing/re-import, while the
     // project card follows the same prompt and volume-inheritance path as a
     // manually created character card.
    // The file confirmation step only stores the attributed source.  The
    // project-character projection needs an explicit target volume and is
    // performed by the character screen after the author selects one.
    if (file.kind === 'character' && importCharacter && typeof input.volume === 'string' && input.volume) {
      const imported = importCharacter(root, { sourceId: id, volume: input.volume })
      if (imported?.ok === false) throw Error(imported.reason || '酒馆角色卡已保存，但项目角色卡创建失败。')
      if (imported?.card) outcome.character = imported.card
     }
    }
    if(outcome.ok)reviews.delete(input.reviewId)
    return outcome
   }catch(error){return fail('FILE_IMPORT_FAILED',String(error.message??error))}
  },
  list(root) {
   try{const dir=target(root,'.novel-workshop/sources');if(!existsSync(dir))return {ok:true,sources:[]};const sources=readdirSync(dir).filter(f=>/^[a-f0-9]{64}\.json$/.test(f)).map(f=>service.read(root,f.slice(0,-5))).filter(Boolean).map(({text,originalBase64,...meta})=>meta);return {ok:true,sources}}
   catch(error){return fail('SOURCE_READ_FAILED',String(error.message??error))}
  },
  read(root,id) {
   if(!/^[a-f0-9]{64}$/.test(id??''))throw Error('资料 ID 无效。')
   const path=target(root,`.novel-workshop/sources/${id}.json`)
   if(statSync(path).size>sourceStorageLimit)throw Error('资料文件超过上限。')
   return JSON.parse(readFileSync(path,'utf8'))
  },
  dispose(){reviews.clear()},
  setCharacterImporter(handler){importCharacter=typeof handler==='function'?handler:null},
 }
 return service
}
