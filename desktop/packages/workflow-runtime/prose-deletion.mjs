import {randomUUID,createHash} from 'node:crypto'
import {createWorkflowSqliteRepository} from '../project-store/index.mjs'

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** Desktop buffers and Markdown live in different stores. Keep a text-free
 * intent until both stores finish, and retain chapter epochs to prevent ABA
 * saves or renderer-local drafts from resurrecting deleted chapters. */
export function createDesktopProseDeletion({journal,workflow,rootOf}){
 journal.exec(`CREATE TABLE IF NOT EXISTS prose_deletion_intents (project_id TEXT PRIMARY KEY, id TEXT NOT NULL, previous_id TEXT, targets TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS prose_deletion_versions (project_id TEXT PRIMARY KEY, version TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS deleted_chapters (project_id TEXT NOT NULL, volume TEXT NOT NULL, number INTEGER NOT NULL, version TEXT NOT NULL, PRIMARY KEY(project_id,volume,number));`)
 const buffers=projectId=>journal.prepare('SELECT volume,number,version FROM editor_buffers WHERE project_id=? ORDER BY volume,number').all(projectId)
 function runtimeDeletion(root){const repository=createWorkflowSqliteRepository(root);try{return repository.read().lastProseDeletionId??null}finally{repository.close()}}
 function finish(intent,committed){
  journal.exec('BEGIN IMMEDIATE')
  try{
   if(committed){
    for(const target of JSON.parse(intent.targets)){
     if(target.bufferVersion)journal.prepare('DELETE FROM editor_buffers WHERE project_id=? AND volume=? AND number=? AND version=?').run(intent.project_id,target.volume,target.number,target.bufferVersion)
     journal.prepare('INSERT OR REPLACE INTO deleted_chapters(project_id,volume,number,version) VALUES(?,?,?,?)').run(intent.project_id,target.volume,target.number,intent.id)
    }
    journal.prepare('INSERT OR REPLACE INTO prose_deletion_versions(project_id,version) VALUES(?,?)').run(intent.project_id,intent.id)
   }
   journal.prepare('DELETE FROM prose_deletion_intents WHERE project_id=?').run(intent.project_id)
   journal.exec('COMMIT')
  }catch(error){journal.exec('ROLLBACK');throw error}
 }
 function recover(projectId){
  const intent=journal.prepare('SELECT * FROM prose_deletion_intents WHERE project_id=?').get(projectId)
  if(!intent)return
  const root=rootOf(projectId)
  // The domain recovers its file/runtime transaction before we inspect its
  // durable marker. An intent recorded before dispatch alone proves nothing.
  workflow.readExportSnapshot(root)
  finish(intent,runtimeDeletion(root)!==intent.previous_id)
 }
 function preview(projectId,input){
  recover(projectId)
  const bufferChapters=buffers(projectId)
  return {...workflow.write(rootOf(projectId),{action:'preview-delete-prose',mode:input.mode,count:input.count,bufferChapters}),bufferHash:hash(bufferChapters)}
 }
 function remove(projectId,input){
  recover(projectId)
  const bufferChapters=buffers(projectId)
  if(input.bufferHash!==hash(bufferChapters))throw Error('本地草稿已变化，请重新预览删除范围')
  const root=rootOf(projectId),current=workflow.write(root,{action:'preview-delete-prose',mode:input.mode,count:input.count,bufferChapters})
  if(input.token!==current.preview.token)throw Error('正文、记忆或任务已变化，请重新预览删除范围')
  const bufferVersions=new Map(bufferChapters.map(b=>[`${b.volume}:${b.number}`,b.version]))
  const targets=current.preview.ranges.flatMap(range=>Array.from({length:range.to-range.from+1},(_,i)=>{
   const number=range.from+i
   return {volume:range.volume,number,bufferVersion:bufferVersions.get(`${range.volume}:${number}`)??null}
  }))
  const intent={project_id:projectId,id:randomUUID(),previous_id:runtimeDeletion(root),targets:JSON.stringify(targets)}
  journal.prepare('INSERT INTO prose_deletion_intents(project_id,id,previous_id,targets) VALUES(?,?,?,?)').run(projectId,intent.id,intent.previous_id,intent.targets)
  let result
  try{result=workflow.write(root,{action:'delete-prose',mode:input.mode,count:input.count,token:input.token,bufferChapters})}
  catch(error){try{recover(projectId)}catch{/* Preserve the intent if domain recovery still needs intervention. */}throw error}
  finish(intent,true)
  return {...result,deletionVersion:intent.id}
 }
 function forget(projectId){
  for(const table of ['prose_deletion_intents','prose_deletion_versions','deleted_chapters']){
   journal.prepare('DELETE FROM '+table+' WHERE project_id=?').run(projectId)
  }
 }
 return {preview,remove,recover,forget,chapterVersion:(id,volume,number)=>journal.prepare('SELECT version FROM deleted_chapters WHERE project_id=? AND volume=? AND number=?').get(id,volume,number)?.version??null,
  projectVersion:id=>journal.prepare('SELECT version FROM prose_deletion_versions WHERE project_id=?').get(id)?.version??null}
}
