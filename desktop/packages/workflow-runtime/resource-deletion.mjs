import {existsSync,realpathSync,rmSync} from 'node:fs'
import {relative,isAbsolute} from 'node:path'
import {worldbookDir,worldbooksDir,listWorldbookRevisions} from '../novel-domain/legacy/src/compat/worldbook-import.js'
import {readWorldbookBindings,writeWorldbookBindings} from '../novel-domain/legacy/src/host/worldbook-binding.js'
export function assertOwnedDirectory(base,target){
  const parent=realpathSync(base),resolved=realpathSync(target),inside=relative(parent,resolved)
  if(!inside||inside.startsWith('..')||isAbsolute(inside))throw Object.assign(Error('删除目标不在所属资料目录中'),{code:'RESOURCE_PATH_INVALID'})
  return target
}
export function deleteResource(root,{kind,id,expectedRevision}){
  if(kind!=='worldbook')throw Error('删除类型无效')
  const revisions=listWorldbookRevisions(root,id)
  if(!Number.isInteger(expectedRevision)||(revisions.at(-1)??0)!==expectedRevision)throw Object.assign(Error('资料版本已变化，请重新打开菜单后删除'),{code:'RESOURCE_STALE'})
  const target=assertOwnedDirectory(worldbooksDir(root),worldbookDir(root,id))
  // Remove links before irreversible file removal; a failure cannot leave an active dangling binding.
  {const bindings=readWorldbookBindings(root);writeWorldbookBindings(root,Object.fromEntries(Object.entries(bindings.scopes).map(([scope,ids])=>[scope,Array.isArray(ids)?ids.filter(value=>value!==id):ids]).filter(([,ids])=>!Array.isArray(ids)||ids.length)))}
  if(existsSync(target))rmSync(target,{recursive:true,force:true})
  return {ok:true,id,deleted:true}
}
