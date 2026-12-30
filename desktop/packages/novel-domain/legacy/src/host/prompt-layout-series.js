import {existsSync,readFileSync,statSync} from 'node:fs'
import {atomicWriteJson} from '../lib/fsx.js'
import {loadCompiledRequest,loadLayoutContinuation} from './compiled-workflow-request.js'

const path='.novel-workshop/workflow-v2/prompt-layout-series.json'
// Optimization metadata only. It never changes frozen sources or proves a
// provider cache exists. A missing/stale derived manifest starts a new baseline.
const validId=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
function entries(store){try{const file=store.path(path);if(statSync(file).size>65536)return [];const value=JSON.parse(readFileSync(file,'utf8'));return Array.isArray(value)?value.filter(v=>validId(v?.key)&&validId(v?.id)).slice(-32):[]}catch{return []}}
export function readPromptLayoutSeries(store,key){
  const item=entries(store).find(value=>value.key===key)
  if(!item)return null
  try{return loadLayoutContinuation(store,loadCompiledRequest(store,item.id))}catch{return null}
}
export function rememberPromptLayoutSeries(store,key,id){
  if(!validId(key)||!validId(id))return false
  try{
    if(!existsSync(store.path(`.novel-workshop/workflow-v2/compiled-requests/${id}.json`)))return false
    atomicWriteJson(store.path(path,'write'),[...entries(store).filter(value=>value.key!==key),{key,id}].slice(-32))
    return true
  }catch{return false} // Cache bookkeeping failure must not fail a valid request.
}
