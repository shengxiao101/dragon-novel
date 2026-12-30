import {existsSync,mkdirSync,readdirSync,readFileSync,unlinkSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {randomUUID} from 'node:crypto'
import {atomicWriteJson} from '../lib/fsx.js'
import {pathLock} from './locking.js'

const ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DIR='.novel-runtime/generation-reservations'
const LOCK='.novel-runtime/.generation-reservations.lock'
const stalePid=pid=>{
 if(!Number.isInteger(pid)||pid<1)return true
 try{process.kill(pid,0);return false}catch(error){return error?.code==='ESRCH'}
}
const safeId=(value,label)=>{if(typeof value!=='string'||!ID.test(value))throw Object.assign(new Error(`${label} ID 无效：${String(value)}`),{code:'GENERATION_ID_INVALID'});return value}
const files=(root)=>{const directory=join(root,DIR);try{return readdirSync(directory).filter(name=>/^[a-f0-9-]{36}\.json$/.test(name)).map(name=>join(directory,name))}catch{return []}}
const cleanStale=(root)=>{for(const file of files(root)){try{const item=JSON.parse(readFileSync(file,'utf8'));if(stalePid(item.pid))unlinkSync(file)}catch{try{unlinkSync(file)}catch{}}}}
const existing=(root,recordId,draftId)=>{
 for(const file of files(root)){try{const item=JSON.parse(readFileSync(file,'utf8'));if(item.recordId===recordId||item.draftId===draftId)return item}catch{}}
 const generation=join(root,'.novel-runtime','generations',`${recordId}.json`)
 const draft=join(root,'.novel-runtime','drafts')
 if(existsSync(generation))return {recordId}
 if(existsSync(join(draft,`${draftId}.md`))||existsSync(join(draft,`${draftId}.json`)))return {draftId}
 return null
}

/** Reserve both task identities before any provider call. The reservation is project-local and cross-process. */
export function acquireGenerationReservation(projectRoot,{recordId,draftId}={}){
 const root=resolve(String(projectRoot)),rid=safeId(recordId,'生成记录'),did=safeId(draftId,'草稿')
 mkdirSync(join(root,'.novel-runtime'),{recursive:true})
 const lock=pathLock(join(root,LOCK),{timeout:0}),directory=join(root,DIR)
 try{
  mkdirSync(directory,{recursive:true});cleanStale(root)
  const conflict=existing(root,rid,did)
  if(conflict)throw Object.assign(new Error(`任务身份已被占用：${conflict.recordId===rid?'生成记录 '+rid:'草稿 '+did}`),{code:'GENERATION_ID_IN_USE',details:conflict})
  const file=join(directory,`${randomUUID()}.json`)
  atomicWriteJson(file,{version:1,pid:process.pid,recordId:rid,draftId:did,root,startedAt:new Date().toISOString()})
  let released=false
  const release=()=>{if(released)return;released=true;try{unlinkSync(file)}catch(error){if(error?.code!=='ENOENT')throw error}}
  return {ok:true,recordId:rid,draftId:did,release}
 }finally{lock.release()}
}

export const generationReservationDirectory=DIR
