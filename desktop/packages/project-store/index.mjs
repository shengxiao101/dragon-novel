/** Storage boundary; UI and prompt compiler do not import this package. */
export {createWorkflowStore,chapterIdentity} from '../novel-domain/legacy/src/host/workflow-v2-store.js'
export {createWorkflowSqliteRepository,migrateRuntimeToSqlite,sqliteStorageEnabled} from '../novel-domain/legacy/src/host/workflow-v2-sqlite.js'
import {createWorkflowSqliteRepository} from '../novel-domain/legacy/src/host/workflow-v2-sqlite.js'

/** Export from the authoritative tables without loading task histories. */
export function readProseRange(root,options){
 const repository=createWorkflowSqliteRepository(root)
 try{return repository.readProseRange(options)}finally{repository.close()}
}
