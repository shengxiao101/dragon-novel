import {existsSync,readFileSync,statSync} from 'node:fs'
import {sha256Text} from './hashing.js'
import {atomicWriteJson} from './fsx.js'
import {resolveProjectPathWithin} from './paths.js'
import {canonicalJson} from './json.js'

export const TEXT_STORAGE_KEY='_novelTextStorage'
export const TEXT_STORAGE_DIRECTORY='.novel-runtime/shared-texts'
export const TEXT_CHUNK_LENGTH=65536
const threshold=1024
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const digest=value=>sha256Text(typeof value==='string'?JSON.stringify(value):canonicalJson(value))
const failure=(code,message)=>Object.assign(new Error(message),{code})
function location(root,hash,operation){
 if(!validHash(hash))throw failure('TEXT_STORAGE_INVALID','共享文本标识无效')
 const resolved=resolveProjectPathWithin(root,`${TEXT_STORAGE_DIRECTORY}/${hash}.json`,operation)
 if(!resolved.ok)throw failure('TEXT_STORAGE_PATH_UNSAFE',resolved.reason)
 return resolved.absolute
}
function readChunk(root,hash){
 const path=location(root,hash,'read')
 if(!existsSync(path))throw failure('TEXT_STORAGE_MISSING','冻结文本区块已缺失，请恢复原件或重新预览')
 if(statSync(path).size>512*1024)throw failure('TEXT_STORAGE_CORRUPT','共享文本区块大小异常')
 let stored,text
 try{stored=JSON.parse(readFileSync(path,'utf8'))}catch{throw failure('TEXT_STORAGE_CORRUPT','共享文本区块无法解析')}
 try{text=typeof stored.jsonText==='string'?JSON.parse(stored.jsonText):stored.text}catch{throw failure('TEXT_STORAGE_CORRUPT','共享文本区块转义无效')}
 if(stored.version!==1||typeof text!=='string'||text.length>TEXT_CHUNK_LENGTH+1||digest(text)!==hash)throw failure('TEXT_STORAGE_CORRUPT','共享文本区块内容校验失败')
 return text
}

/** Long strings are immutable shared chunks; the small document remains ordinary JSON. */
export function storeJsonTexts(root,value){
 if(!value||typeof value!=='object'||Array.isArray(value))return value
 if(Object.hasOwn(value,TEXT_STORAGE_KEY))throw failure('TEXT_STORAGE_RESERVED_FIELD','记录使用了保留的文本存储字段')
 const references=[],written=new Map()
 function visit(current,path){
  if(typeof current==='string'&&(current.length>=threshold||!current.isWellFormed())){
   const chunks=[]
   for(let start=0;start<current.length;){
    let end=Math.min(start+TEXT_CHUNK_LENGTH,current.length)
    // Keep a surrogate pair together; hashing JSON strings also preserves lone surrogates.
    if(end<current.length&&current.charCodeAt(end-1)>=0xd800&&current.charCodeAt(end-1)<=0xdbff&&current.charCodeAt(end)>=0xdc00&&current.charCodeAt(end)<=0xdfff)end++
    const text=current.slice(start,end),hash=digest(text)
    if(!written.has(hash)){
     const target=location(root,hash,'write')
     if(existsSync(target)){
      try{if(readChunk(root,hash)!==text)throw failure('TEXT_STORAGE_CORRUPT','已有共享文本与冻结内容不一致')}
      catch(error){
       if(error.code!=='TEXT_STORAGE_CORRUPT'||statSync(target).size>512*1024)throw error
       const original=readFileSync(target,'utf8'),repaired=resolveProjectPathWithin(root,`.novel-runtime/shared-text-repairs/${hash}-${sha256Text(original)}.json`,'write')
       if(!repaired.ok)throw failure('TEXT_STORAGE_PATH_UNSAFE',repaired.reason)
       if(!existsSync(repaired.absolute))atomicWriteJson(repaired.absolute,{hash,original})
       atomicWriteJson(target,{version:1,jsonText:JSON.stringify(text)})
      }
     }
     else atomicWriteJson(target,{version:1,jsonText:JSON.stringify(text)})
     written.set(hash,true)
    }
    chunks.push(hash);start=end
   }
   references.push({path,chunks,length:current.length});return null
  }
  if(Array.isArray(current))return current.map((item,index)=>visit(item,[...path,index]))
  if(current!==null&&typeof current==='object')return Object.fromEntries(Object.entries(current).map(([key,item])=>[key,visit(item,[...path,key])]))
  return current
 }
 const document=visit(value,[])
 if(!references.length)return document
 const manifest={version:1,references,documentHash:digest(document)}
 return {...document,[TEXT_STORAGE_KEY]:{...manifest,manifestHash:digest(manifest)}}
}

/** Restore only requested strings; inspection and candidate lists do not read whole prompts. */
export function restoreJsonTexts(root,value,{includeText=()=>true}={}){
 if(!value||typeof value!=='object'||Array.isArray(value)||!Object.hasOwn(value,TEXT_STORAGE_KEY))return value
 const {[TEXT_STORAGE_KEY]:storage,...encoded}=value
 const document=JSON.parse(JSON.stringify(encoded))
 if(!storage||storage.version!==1||!Array.isArray(storage.references)||storage.documentHash!==digest(document))throw failure('TEXT_STORAGE_CORRUPT','冻结记录的文本索引校验失败')
 const {manifestHash,...manifest}=storage
 if(manifestHash!==digest(manifest))throw failure('TEXT_STORAGE_CORRUPT','冻结记录的文本引用已变化')
 const seen=new Set(),chunks=new Map(),texts=new Map()
 for(const reference of storage.references){
  const key=JSON.stringify(reference.path)
  if(!Array.isArray(reference.path)||!reference.path.length||seen.has(key)||!Number.isInteger(reference.length)||reference.length<1||!Array.isArray(reference.chunks)||!reference.chunks.length||reference.chunks.some(hash=>!validHash(hash)))throw failure('TEXT_STORAGE_CORRUPT','冻结文本引用结构无效')
  seen.add(key)
  let parent=document
  for(const part of reference.path.slice(0,-1)){
   if(!parent||typeof parent!=='object'||!Object.hasOwn(parent,part))throw failure('TEXT_STORAGE_CORRUPT','冻结文本引用路径不存在')
   parent=parent[part]
  }
  const last=reference.path.at(-1)
  if(!parent||typeof parent!=='object'||!Object.hasOwn(parent,last)||parent[last]!==null)throw failure('TEXT_STORAGE_CORRUPT','冻结文本引用目标已变化')
  if(!includeText(reference.path,reference))continue
  const textKey=JSON.stringify(reference.chunks)
  if(!texts.has(textKey)){
   const text=reference.chunks.map(hash=>{if(!chunks.has(hash))chunks.set(hash,readChunk(root,hash));return chunks.get(hash)}).join('')
   texts.set(textKey,text)
  }
  const text=texts.get(textKey)
  if(text.length!==reference.length)throw failure('TEXT_STORAGE_CORRUPT','冻结文本长度不匹配')
  Object.defineProperty(parent,last,{value:text,writable:true,enumerable:true,configurable:true})
 }
 return document
}

export function storedTextLength(value,path){
 return value?.[TEXT_STORAGE_KEY]?.references?.find(reference=>JSON.stringify(reference.path)===JSON.stringify(path))?.length??null
}

export const promptTextPath=path=>['prompt_envelope','prompt_report','prompt_diagnostics','context_packet','compiled','payload'].includes(path[0])
export function compactPromptDiagnostics(value,compilationId){
 if(!value)return value
 const blocks=Array.isArray(value.compiledContext)?value.compiledContext:value.compiledContext?.blocks??[]
 return {...value,...(compilationId?{compilationId}:{}),compiledContext:{blocks:blocks.map(block=>{
  const {content,messages,...summary}=block
  return {...summary,hasContent:block.hasContent??!!(content||messages?.length),
   ...(summary.characterCount==null&&typeof content==='string'?{characterCount:[...content].length}:{})}
 })}}
}
