import {existsSync,readFileSync,statSync} from 'node:fs'
import {atomicWriteJson,atomicWriteText} from '../lib/fsx.js'
import {sha256Text} from '../lib/hashing.js'
import {resolveProjectPathWithin} from '../lib/paths.js'

export const WORKFLOW_RUNTIME_PATH='.novel-workshop/workflow-v2/runtime.json'
const directory='.novel-workshop/workflow-v2/records'
const marker='_workflowStorage'
const reference='_workflowRef'
const splitThreshold=1024*1024
const lazyValues=new WeakMap()
const immutable=new WeakSet()
export function markWorkflowImmutable(value){if(value&&typeof value==='object')immutable.add(value);return value}
const storageState=Symbol('workflow-json-state')
const fail=(code,message)=>Object.assign(new Error(message),{code})
function pathAt(root,path,operation='read'){
 const result=resolveProjectPathWithin(root,path,operation)
 if(!result.ok)throw fail('WORKFLOW_STORAGE_PATH_UNSAFE',result.reason)
 return result.absolute
}

/** Immutable records are published before the small atomic root manifest.
 * Unreferenced records after a crash are harmless; no recovery data is deleted.
 * Accessors hydrate only the selected history, and preserve untouched references
 * when another job checkpoints. No mutable process-wide runtime cache is used.
 */
export function createWorkflowJsonRepository(root,{threshold=splitThreshold,onIO=()=>{}}={}){
 const stringRefs=new Map(),verified=new Map(),immutableEncoding=new WeakMap()
 let verifiedBytes=0,stringBytes=0
 let published=new Set()
 const stamp=file=>{if(!existsSync(file))return null;const s=statSync(file);return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`}
 function recordPath(hash,operation){
  if(typeof hash!=='string'||!/^[a-f0-9]{64}$/.test(hash))throw fail('WORKFLOW_STORAGE_CORRUPT','运行状态引用无效，已停止读取')
  return pathAt(root,`${directory}/${hash}.json`,operation)
 }
 function record(hash){
  const file=recordPath(hash,'read')
  if(!existsSync(file))throw fail('WORKFLOW_STORAGE_MISSING','运行状态资料记录缺失，请恢复原件；未重发请求')
  const stat=statSync(file),cached=verified.get(hash)
  if(cached&&cached.size===stat.size&&cached.mtime===stat.mtimeMs&&cached.ctime===stat.ctimeMs)return cached.value
  const raw=readFileSync(file,'utf8');onIO({operation:'record-read',bytes:Buffer.byteLength(raw)})
  if(sha256Text(raw)!==hash)throw fail('WORKFLOW_STORAGE_CORRUPT','运行状态资料校验失败，请恢复原件；未重发请求')
  let value
  try{value=JSON.parse(raw)}catch{throw fail('WORKFLOW_STORAGE_CORRUPT','运行状态资料无法解析')}
  if(verifiedBytes+stat.size>16*1024*1024){verified.clear();verifiedBytes=0}
  verified.set(hash,{value,size:stat.size,mtime:stat.mtimeMs,ctime:stat.ctimeMs});verifiedBytes+=stat.size
  return value
 }
 function put(value){
  const raw=JSON.stringify(value),hash=sha256Text(raw)
  if(published.has(hash))return {[reference]:hash}
  const file=recordPath(hash,'write')
  if(existsSync(file))record(hash)
  else {atomicWriteText(file,raw);onIO({operation:'record-write',bytes:Buffer.byteLength(raw)})}
  published.add(hash)
  return {[reference]:hash}
 }
 function encode(value,inline=false){
  if(typeof value==='string'){
   if(value.length<1024)return value
   if(stringRefs.has(value))return stringRefs.get(value)
   const ref=put(value)
   if(value.length*2<=16*1024*1024){
    while(stringRefs.size&&(stringRefs.size>=4096||stringBytes+value.length*2>16*1024*1024)){
     const oldest=stringRefs.keys().next().value;stringRefs.delete(oldest);stringBytes-=oldest.length*2
    }
    stringRefs.set(value,ref);stringBytes+=value.length*2
   }
   return ref
  }
  if(value===null||typeof value!=='object')return value
  if(immutableEncoding.has(value))return immutableEncoding.get(value)
  if(Object.hasOwn(value,reference)||Object.hasOwn(value,marker))throw fail('WORKFLOW_STORAGE_RESERVED','运行状态使用了保留的存储字段')
  const array=Array.isArray(value),out=array?[]:Object.create(null)
  for(const key of Object.keys(value).sort(array?(a,b)=>Number(a)-Number(b):undefined)){
   const descriptor=Object.getOwnPropertyDescriptor(value,key),lazy=lazyValues.get(descriptor.get)
   const encoded=lazy&&lazy.root===root&&!lazy.loaded?lazy.encoded:encode(value[key])
   if(encoded!==undefined)Object.defineProperty(out,key,{value:encoded,writable:true,configurable:true,enumerable:true})
   else if(array)out[key]=null
  }
  if(array)out.length=value.length
  const encoded=!inline&&JSON.stringify(out).length>=512?put(out):out
  if(immutable.has(value))immutableEncoding.set(value,encoded)
  return encoded
 }
 function decode(value){
  if(!value||typeof value!=='object')return value
  if(Object.hasOwn(value,reference)){
   if(Object.keys(value).length!==1)throw fail('WORKFLOW_STORAGE_CORRUPT','运行状态引用结构无效')
   return decode(record(value[reference]))
  }
  const out=Array.isArray(value)?[]:{}
  for(const key of Object.keys(value)){
   const encoded=value[key]
   if(encoded&&typeof encoded==='object'){
    const lazy={root,encoded,loaded:false,value:undefined}
    const get=()=>{if(!lazy.loaded){lazy.value=decode(encoded);lazy.loaded=true}return lazy.value}
    lazyValues.set(get,lazy)
    Object.defineProperty(out,key,{enumerable:true,configurable:true,get,set(next){lazy.value=next;lazy.loaded=true}})
   }else Object.defineProperty(out,key,{value:encoded,writable:true,enumerable:true,configurable:true})
  }
  if(Array.isArray(value))out.length=value.length
  return out
 }
 function read(fallback={revision:0,jobs:[],prose:[],drafts:[],facts:[],transactions:[],conversations:{}}){
  const file=pathAt(root,WORKFLOW_RUNTIME_PATH)
  const before=stamp(file)
  if(before===null){Object.defineProperty(fallback,storageState,{value:{split:false,rawBytes:0,stamp:null},enumerable:true,configurable:true});return fallback}
  const raw=readFileSync(file,'utf8');onIO({operation:'manifest-read',bytes:Buffer.byteLength(raw)})
  if(stamp(file)!==before)throw fail('WORKFLOW_STORAGE_STALE','运行状态在读取期间已变化，请重新读取')
  const encoded=JSON.parse(raw)
  if(encoded[marker]&&encoded[marker].version!==1)throw fail('WORKFLOW_STORAGE_VERSION','运行状态存储版本不受支持')
  const {[marker]:storage,...body}=encoded
  const state=storage?decode(body):encoded
  Object.defineProperty(state,storageState,{value:{split:!!storage,rawBytes:Buffer.byteLength(raw),stamp:before},enumerable:true,configurable:true})
  return state
 }
 function write(state){
  published=new Set()
  const file=pathAt(root,WORKFLOW_RUNTIME_PATH,'write'),previous=state[storageState]
  const assertCurrent=()=>{if(previous&&stamp(file)!==previous.stamp)throw fail('WORKFLOW_STORAGE_STALE','运行状态已被其他操作更新，请重新读取；旧检查点未覆盖新数据')}
  const remember=(split,rawBytes)=>{
   const metadata=previous??{}
   Object.assign(metadata,{split,rawBytes,stamp:stamp(file)})
   if(!previous)Object.defineProperty(state,storageState,{value:metadata,enumerable:true,configurable:true})
  }
  assertCurrent()
  if(!previous?.split&&(previous?.rawBytes??0)<threshold){
   // Tiny projects retain the portable legacy form. The decision never expands
   // an already sharded runtime, and happens before its first large checkpoint.
   const text=JSON.stringify(state)
   if(Buffer.byteLength(text)<threshold){assertCurrent();atomicWriteJson(file,state);remember(false,Buffer.byteLength(text));return}
  }
  const encoded=encode(state,true)
  // Preserve the exact pre-migration root. A failed record publication cannot
  // replace it; retries reuse immutable records already written successfully.
  if(!previous?.split&&existsSync(file)){
   const raw=readFileSync(file,'utf8')
   if(!JSON.parse(raw)[marker]){
    const backup=pathAt(root,`.novel-workshop/workflow-v2/backups/runtime-${sha256Text(raw)}.json`,'write')
    if(!existsSync(backup))atomicWriteText(backup,raw)
   }
  }
  const output={...encoded,[marker]:{version:1}}
  assertCurrent()
  atomicWriteJson(file,output);onIO({operation:'manifest-write',bytes:Buffer.byteLength(JSON.stringify(output))})
  remember(true,0)
 }
 return {read,write,isSplit:state=>!!state?.[storageState]?.split}
}

/** Shared reader for context collection, export and storage migration. */
export function readWorkflowJson(root,fallback){return createWorkflowJsonRepository(root).read(fallback)}
