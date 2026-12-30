import {mkdirSync,readdirSync,readFileSync,rmSync,existsSync} from 'node:fs'
import {join,dirname,resolve} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {atomicWriteJson} from '../lib/fsx.js'
import {ensureSafeRoot} from '../lib/paths.js'
import {withPathLock} from '../runtime/locking.js'
export const projectActivityKey=root=>createHash('sha256').update(resolve(root).toLowerCase()).digest('hex')
/** Leases live outside the work so clear can see other Host processes too. */
export function createProjectActivity(home){
 const base=join(home,'novel-workshop','activities')
 const location=root=>join(base,projectActivityKey(root))
 const busy=root=>{
  const dir=location(root);if(!existsSync(dir))return false;ensureSafeRoot(dir)
  for(const name of readdirSync(dir)){if(!/^[a-f0-9-]{36}\.json$/.test(name))continue
   const file=join(dir,name)
   try{const lease=JSON.parse(readFileSync(file,'utf8'));try{process.kill(lease.pid,0);return true}catch(e){if(e.code!=='ESRCH')return true;rmSync(file)}}catch{return true}
  }return false
 }
 const acquire=root=>withPathLock(join(dirname(root),`.novel-workshop-clear-${projectActivityKey(root)}`),{timeout:0,staleAfter:3600},()=>{
  const dir=location(root);ensureSafeRoot(dir);mkdirSync(dir,{recursive:true});const file=join(dir,`${randomUUID()}.json`);atomicWriteJson(file,{pid:process.pid,root,startedAt:new Date().toISOString()})
  let released=false;return()=>{if(!released){released=true;rmSync(file,{force:true})}}
 })
 const guard=(service,descriptors)=>{
  const result=Object.create(null),table=new Map(descriptors.map(d=>[d.method,d]))
  for(const[name,method]of Object.entries(service)){
   const d=table.get(name)
   if(typeof method!=='function'||!d||!['mutation','job'].includes(d.classification)||['clearCurrentProject','restoreRecycledProject','bindProject','createNewWork','openLibraryWork'].includes(name)){result[name]=method;continue}
   result[name]=function(...args){
    const payload=args[0],root=typeof payload==='string'?payload:payload?.root
    if(!root)return method.apply(this,args)
    if(name==='workflowWrite'&&['preview-delete-prose','delete-prose'].includes(payload?.action)){
     // Hold the same lock used to create every activity lease: another Host
     // cannot begin generation between the idle check and destructive cleanup.
     try{return withPathLock(join(dirname(root),`.novel-workshop-clear-${projectActivityKey(root)}`),{timeout:0,staleAfter:3600},()=>{
      if(busy(root))return {ok:false,code:'PROJECT_BUSY',reason:'当前作品有运行中的任务或写入，请完成或停止后再删除正文'}
      return method.apply(this,args)
     })}catch(error){return {ok:false,code:'PROJECT_BUSY',reason:String(error.message??error)}}
    }
    let release;try{release=acquire(root)}catch(error){return {ok:false,available:false,code:'PROJECT_BUSY',reason:String(error.message??error)}}
    try{const value=method.apply(this,args);if(value?.then)return Promise.resolve(value).finally(release);release();return value}catch(error){release();throw error}
   }
   Object.defineProperty(result[name],'length',{value:method.length})
  }return result
 }
 return {busy,acquire,guard}
}
