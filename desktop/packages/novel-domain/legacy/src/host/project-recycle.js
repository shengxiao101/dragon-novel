import {existsSync,readdirSync,lstatSync,statSync,readFileSync,mkdirSync,copyFileSync,renameSync,rmdirSync,rmSync} from 'node:fs'
import {join,resolve,dirname,relative,isAbsolute,basename} from 'node:path'
import {homedir} from 'node:os'
import {randomUUID,createHash} from 'node:crypto'
import {atomicWriteJson} from '../lib/fsx.js'
import {ensureSafeRoot,projectBoundaryCheck,resolveProjectPathWithin} from '../lib/paths.js'
import {looksLikeProject} from './project-service.js'
import {projectBindingSnapshot,unbindProjectSessions,bindSession} from './project-binding-service.js'
import {withPathLock} from '../runtime/locking.js'
import {projectActivityKey} from './project-activity.js'

const fail=(code,reason)=>({ok:false,code,reason})
const hash=value=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex')
const inside=(root,target)=>{const rel=relative(resolve(root),resolve(target));return rel===''||(!rel.startsWith('..')&&!isAbsolute(rel))}
const idPattern=/^[a-f0-9-]{36}$/
const SLEEP_BUFFER=new Int32Array(new SharedArrayBuffer(4))
function sleepSync(milliseconds){Atomics.wait(SLEEP_BUFFER,0,0,milliseconds)}
/** Retry transient Windows directory sharing violations before failing. */
function renameDirectoryWithRetry(rename,from,to){
 for(let attempt=0;;attempt++){
  try{return rename(from,to)}catch(error){
   if(process.platform!=='win32'||!['EPERM','EBUSY'].includes(error?.code)||attempt>=9)throw error
   sleepSync(100)
  }
 }
}
function snapshot(root){
 const checked=ensureSafeRoot(root),entries=[]
 const walk=(directory,depth)=>{
  if(depth>128||entries.length>100000)throw Error('作品目录过大，请先整理后再清空。')
  for(const entry of readdirSync(directory,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
   const target=join(directory,entry.name),path=relative(checked,target).replaceAll('\\','/'),safe=resolveProjectPathWithin(checked,path,'read')
   if(!safe.ok||lstatSync(target).isSymbolicLink())throw Error('作品含符号链接或目录联接，不能清空外部目标。')
   const info=lstatSync(target)
   if(info.isDirectory()){entries.push({path,directory:true});walk(target,depth+1)}
   else if(info.isFile()){entries.push({path,bytes:info.size,hash:createHash('sha256').update(readFileSync(target)).digest('hex')})}
   else throw Error('作品中有不可回收的特殊文件。')
  }
 }
 walk(checked,0)
 const info=statSync(checked)
 return {entries,digest:hash(entries),identity:`${info.dev}:${info.ino}`,fileCount:entries.filter(e=>!e.directory).length,bytes:entries.reduce((n,e)=>n+(e.bytes??0),0)}
}

/** All destructive scope comes from a binding/ticket; archived bytes are verified before clearing. */
export function createProjectRecycleService({home,storePath,getBinding,resolveWorkspace=()=>null,protectedRoots=[],isBusy=()=>false,invalidate=()=>{},now=Date.now,copyFile=copyFileSync,renameDirectory=renameSync}={}){
 const tickets=new Map(),active=new Set(),base=join(resolve(home),'novel-workshop','recycle')
 const rootCheck=(root)=>{
  const checked=ensureSafeRoot(root)
  if(!isAbsolute(root)||dirname(checked)===checked||[homedir(),home,...protectedRoots].some(p=>p&&inside(checked,p)))throw Error('此目录不能作为可清空的独立作品目录。')
  return checked
 }
 const archive=id=>{if(!idPattern.test(id))throw Error('无效回收记录。');ensureSafeRoot(base);return join(base,id)}
 const journalPath=id=>join(archive(id),'record.json')
 const record=id=>{const file=journalPath(id);ensureSafeRoot(file);if(statSync(file).size>16*1024*1024)throw Error('回收记录过大。');const value=JSON.parse(readFileSync(file,'utf8'));if(value.id!==id)throw Error('回收记录身份无效。');rootCheck(value.root);return value}
 const log=value=>atomicWriteJson(journalPath(value.id),value)
 const busy=root=>active.has(root)||isBusy(root)
 function copy(source,target,manifest){
  ensureSafeRoot(source);ensureSafeRoot(target);mkdirSync(target,{recursive:true})
  for(const entry of manifest.entries){
   const from=resolveProjectPathWithin(source,entry.path,'read'),to=resolveProjectPathWithin(target,entry.path,'write')
   if(!from.ok||!to.ok)throw Error('回收路径边界发生变化。')
   if(entry.directory)mkdirSync(to.absolute,{recursive:true})
   else {mkdirSync(dirname(to.absolute),{recursive:true});copyFile(from.absolute,to.absolute)}
  }
  if(snapshot(target).digest!==manifest.digest)throw Error('回收内容校验失败，原作品保持完整。')
 }
 function removeOwned(target,root,id,kind='recycle'){
  if(!['recycle','restore'].includes(kind))throw Error('临时目录类型无效。')
  const expected=join(dirname(root),`.novel-workshop-${kind}-${id}`)
  if(resolve(target)!==resolve(expected)||!inside(dirname(root),ensureSafeRoot(target)))throw Error('临时目录边界无效。')
  snapshot(target)
  rmSync(target,{recursive:true})
 }
 function recover(value){
  if(busy(value.root))return value
  if(value.state==='restoring'){
   const staging=join(dirname(value.root),`.novel-workshop-restore-${value.id}`)
   if(existsSync(value.root)&&snapshot(value.root).digest===value.digest){value.state='restored-pending';log(value)}
   else if(!existsSync(value.root)||readdirSync(ensureSafeRoot(value.root)).length===0){
    if(existsSync(staging))removeOwned(staging,value.root,value.id,'restore')
    value.state='cleared';log(value)
   }
   return value
  }
  if(value.state==='cleared'){
   const bindings=projectBindingSnapshot({storePath,root:value.root})
   // Clean only the recorded, empty, unbound work directory. New contents and
   // reparse points must remain untouched; rmdir also refuses a concurrent write.
   if(bindings.ok&&!Object.keys(bindings.bindings??{}).length&&existsSync(value.root)&&readdirSync(rootCheck(value.root)).length===0)rmdirSync(value.root)
   return value
  }
  if(!['clearing','recovery-required'].includes(value.state))return value
  const moved=join(dirname(value.root),`.novel-workshop-recycle-${value.id}`)
  const bindings=projectBindingSnapshot({storePath,root:value.root})
  if(bindings.ok&&Object.keys(bindings.bindings??{}).length===0&&(!existsSync(value.root)||readdirSync(rootCheck(value.root)).length===0)){
   if(existsSync(value.root))rmdirSync(value.root)
   value.state='cleared';log(value);return value
  }
  if(existsSync(moved)&&(!existsSync(value.root)||readdirSync(ensureSafeRoot(value.root)).length===0)){
   if(existsSync(value.root))rmdirSync(value.root)
   renameDirectoryWithRetry(renameDirectory,ensureSafeRoot(moved),rootCheck(value.root))
   value.state='recovered';value.reason='上次清空未完成，原作品已恢复。';log(value)
  }
  return value
 }
 return {
  isActive:root=>active.has(root),
  async preview(_input,session){try{
   const bound=getBinding(session);if(!bound?.ok) return fail('PROJECT_UNBOUND',bound?.reason||'请先选择作品。')
   const root=rootCheck(bound.binding.root),boundary=projectBoundaryCheck(root)
   if(!boundary.ok||!looksLikeProject(root))throw Error('当前目录不是有效的独立作品。')
   const workspace=await resolveWorkspace(session)
   if(workspace?.root&&resolve(workspace.root).toLowerCase()===root.toLowerCase())throw Error('不能清空整个会话工作区，请选择其中的独立作品。')
   if(busy(root))return fail('PROJECT_BUSY','当前作品仍有生成或写入任务，请先停止或完成。')
   const files=snapshot(root),bindings=projectBindingSnapshot({storePath,root});if(!bindings.ok)throw Error(bindings.reason)
   const previewId=randomUUID(),title=bound.binding.title||basename(root),expiresAt=now()+15*60*1000
   for(const[id,ticket]of tickets)if(ticket.expiresAt<now())tickets.delete(id)
   if(tickets.size>=64)throw Error('清空预览过多，请刷新后重试。')
   tickets.set(previewId,{session,root,title,expiresAt,files,bindings,binding:hash(bound.binding)})
   return {ok:true,previewId,root,title,expiresAt,fileCount:files.fileCount,bytes:files.bytes,digest:files.digest,categories:[...new Set(files.entries.map(e=>e.path.split('/')[0]))]}
  }catch(error){return fail('PROJECT_CLEAR_INVALID',String(error.message??error))}},
  async clear(input,session){
   const ticket=tickets.get(input?.previewId)
   if(!ticket||ticket.session!==session||ticket.expiresAt<now())return fail('PROJECT_CLEAR_EXPIRED','清空预览已失效，请重新预览。')
   if(input.confirmation!==ticket.title)return fail('PROJECT_CLEAR_CONFIRMATION','请输入完整作品名确认清空。')
   const bound=getBinding(session)
   if(!bound?.ok||hash(bound.binding)!==ticket.binding)return fail('PROJECT_CLEAR_STALE','当前作品绑定已变化，请重新预览。')
   if(busy(ticket.root))return fail('PROJECT_BUSY','当前作品仍有任务，请先停止或完成。')
   let value,moved=false,committed=false
   try{return withPathLock(join(dirname(ticket.root),`.novel-workshop-clear-${projectActivityKey(ticket.root)}`),{timeout:0,staleAfter:3600},()=>{
    if(isBusy(ticket.root))return fail('PROJECT_BUSY','当前作品仍有写入任务。')
    const root=rootCheck(ticket.root),files=snapshot(root),bindings=projectBindingSnapshot({storePath,root})
    if(files.digest!==ticket.files.digest||files.identity!==ticket.files.identity||!bindings.ok||bindings.revision!==ticket.bindings.revision)return fail('PROJECT_CLEAR_STALE','作品内容或绑定已变化，请重新预览。')
    tickets.delete(input.previewId);active.add(root)
    const id=randomUUID();value={id,root,title:ticket.title,state:'copying',createdAt:new Date(now()).toISOString(),digest:files.digest,fileCount:files.fileCount,bytes:files.bytes}
    log(value);copy(root,join(archive(id),'content'),files)
    if(snapshot(root).digest!==files.digest||busy(root)&&isBusy(root))throw Error('归档期间作品发生变化，请重新预览。')
    value.state='clearing';log(value)
    const tomb=join(dirname(root),`.novel-workshop-recycle-${id}`)
    renameDirectoryWithRetry(renameDirectory,root,tomb);moved=true
    const cleared=unbindProjectSessions({storePath,root,expectedRevision:bindings.revision})
    if(!cleared.ok)throw Error('作品绑定发生变化，清空已回滚。')
    committed=true;value.state='cleared';log(value);try{invalidate(root)}catch{value.cacheRefreshPending=true;log(value)}
    try{removeOwned(tomb,root,id)}catch{value.cleanupPending=true;log(value)}
    return {ok:true,recycleId:id,root,title:value.title,fileCount:value.fileCount}
   })}catch(error){
    if(committed&&value){try{value.state='cleared';value.cleanupPending=true;log(value)}catch{};return {ok:true,recycleId:value.id,root:value.root,title:value.title,fileCount:value.fileCount,warning:'作品已清空，回收副本已保留；部分清理将在下次恢复检查时完成。'}}
    if(moved&&!committed&&value){try{if(existsSync(value.root)&&readdirSync(ensureSafeRoot(value.root)).length===0)rmdirSync(value.root);renameDirectoryWithRetry(renameDirectory,join(dirname(value.root),`.novel-workshop-recycle-${value.id}`),value.root);value.state='recovered';log(value)}catch{value.state='recovery-required';try{log(value)}catch{}}}
    else if(value&&!committed){value.state='failed';try{log(value)}catch{}}
    return fail('PROJECT_CLEAR_FAILED',String(error.message??error))
   }finally{active.delete(ticket.root)}
  },
  list(_input,session){try{
   if(!session)return fail('PROJECT_SESSION_REQUIRED','恢复作品需要有效会话。')
   if(!existsSync(base))return {ok:true,records:[]}
   ensureSafeRoot(base)
   const records=[]
   for(const entry of readdirSync(base,{withFileTypes:true})){if(!entry.isDirectory()||!idPattern.test(entry.name))continue;try{const original=record(entry.name);let value=original;try{value=withPathLock(join(dirname(original.root),`.novel-workshop-clear-${projectActivityKey(original.root)}`),{timeout:0,staleAfter:3600},()=>recover(record(entry.name)))}catch{};if(['cleared','recovery-required','restoring','restored-pending'].includes(value.state))records.push({id:value.id,title:value.title,root:value.root,fileCount:value.fileCount,bytes:value.bytes,createdAt:value.createdAt,state:value.state})}catch{}}
   return {ok:true,records:records.sort((a,b)=>b.createdAt.localeCompare(a.createdAt))}
  }catch(error){return fail('PROJECT_RECYCLE_READ_FAILED',String(error.message??error))}},
  clearAll(input,session){try{
   if(!session)return fail('PROJECT_SESSION_REQUIRED','清空回收副本需要有效会话。')
   if(input?.confirmation!=='清空全部副本')return fail('PROJECT_RECYCLE_CONFIRMATION','请输入“清空全部副本”确认。')
   if(!existsSync(base))return {ok:true,removed:0}
   ensureSafeRoot(base)
   let removed=0
   for(const entry of readdirSync(base,{withFileTypes:true})){
    if(!entry.isDirectory()||!idPattern.test(entry.name))continue
    const dir=join(base,entry.name)
    ensureSafeRoot(dir)
    const value=record(entry.name)
    if(['copying','clearing','restoring','recovery-required','restored-pending'].includes(value.state))return fail('PROJECT_RECYCLE_BUSY','有回收或恢复操作尚未完成，请完成后再清空全部副本。')
    const checked=[]
    const walk=current=>{for(const child of readdirSync(current,{withFileTypes:true})){const path=join(current,child.name);const info=lstatSync(path);if(info.isSymbolicLink())throw Error('回收副本含符号链接，已停止清理。');if(info.isDirectory())walk(path);else if(!info.isFile())throw Error('回收副本含特殊文件，已停止清理。');checked.push(path)}}
    walk(dir)
    if(resolve(dir)!==resolve(join(base,entry.name))||dirname(resolve(dir))!==resolve(base))throw Error('回收目录边界无效。')
    rmSync(dir,{recursive:true})
    removed++
   }
   return {ok:true,removed}
  }catch(error){return fail('PROJECT_RECYCLE_CLEAR_FAILED',String(error.message??error))}},
  async restore(input,session){try{
   if(!session)return fail('PROJECT_SESSION_REQUIRED','恢复作品需要有效会话。')
   const original=record(input?.recycleId),root=rootCheck(original.root)
   if(busy(root))return fail('PROJECT_BUSY','该作品目录仍有任务。')
   return withPathLock(join(dirname(root),`.novel-workshop-clear-${projectActivityKey(root)}`),{timeout:0,staleAfter:3600},()=>{
    if(isBusy(root))return fail('PROJECT_BUSY','该作品目录仍有写入任务。')
    const value=recover(record(input?.recycleId))
   if(value.state==='restored-pending'){
    if(snapshot(root).digest!==value.digest)return fail('PROJECT_RESTORE_CONFLICT','恢复目录已有变化。')
    const binding=bindSession({storePath,sessionId:session,root})
    if(!binding.ok)return fail('PROJECT_RESTORE_FAILED',binding.reason)
    value.state='restored';log(value);try{invalidate(root)}catch{}
    return {ok:true,root,title:value.title,binding:binding.binding}
   }
   if(value.state!=='cleared')return fail('PROJECT_RESTORE_INVALID','回收记录不能重复恢复。')
   if(busy(root))return fail('PROJECT_BUSY','该作品目录仍有任务。')

    if(existsSync(root)&&readdirSync(ensureSafeRoot(root)).length)return fail('PROJECT_RESTORE_CONFLICT','原目录已有新内容，恢复不会覆盖。')
    const source=join(archive(value.id),'content'),files=snapshot(source)
    if(files.digest!==value.digest)throw Error('回收内容已变化，不能恢复。')
    const staging=join(dirname(root),`.novel-workshop-restore-${value.id}`)
    if(existsSync(staging))throw Error('上次恢复尚未完成，请检查恢复记录。')
    active.add(root);value.state='restoring';log(value)
    let swapped=false
    try{copy(source,staging,files);if(existsSync(root))rmdirSync(ensureSafeRoot(root));renameDirectoryWithRetry(renameDirectory,staging,root);swapped=true;const binding=bindSession({storePath,sessionId:session,root});if(!binding.ok)throw Error(binding.reason);value.state='restored';log(value);try{invalidate(root)}catch{};return {ok:true,root,title:value.title,binding:binding.binding}}
    catch(error){if(!swapped&&existsSync(staging))removeOwned(staging,root,value.id,'restore');value.state=swapped?'restored-pending':'cleared';log(value);throw error}
    finally{active.delete(root)}
   })
  }catch(error){return fail('PROJECT_RESTORE_FAILED',String(error.message??error))}},
  dispose(){tickets.clear()},
 }
}
