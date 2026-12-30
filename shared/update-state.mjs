import {repository,latest} from './updates.mjs'
const fixed=import.meta.env.VITE_RELEASE_REPO
export const current=import.meta.env.VITE_APP_VERSION
const storageKey='dragon.release.'
const get=key=>{try{return localStorage.getItem(storageKey+key)}catch{return null}}
const put=(key,value)=>{try{localStorage.setItem(storageKey+key,value)}catch{/* session only */}}
const listeners=new Set()
let state={repo:fixed||repository(get('repo')),fixed:!!fixed,auto:get('auto')!=='0',notice:false,busy:false,update:null,error:'',checked:false}
let started=false
export function hideNotice(){if(state.notice)change({notice:false})}
export const snapshot=()=>state
export function subscribe(listener){listeners.add(listener);return ()=>listeners.delete(listener)}
function change(values){state={...state,...values};listeners.forEach(fn=>fn())}
export function setAuto(enabled){put('auto',enabled?'1':'0');change({auto:enabled})}
export function setSource(value){
  if(fixed || state.busy)return
  const repo=repository(value)
  put('repo',repo)
  change({repo,notice:false,checked:false,update:null,error:''})
}
export async function check(kind,startup=false){
  const {repo,auto,busy}=state
  if(!repo||busy)return
  if(startup){
    if(started||!auto)return
    started=true
  }
  change({busy:true,error:''})
  try{
    const update=await latest(repo,kind,current)
    change({checked:true,update,notice:!!update&&startup})
    return update
  }catch(e){
    change({error:({missing:'找不到仓库或尚无正式版本',incompatible:'暂无适合此设备的安装包',unverified:'更新包缺少有效的校验信息'})[e.message]||'检查失败，请稍后重试',checked:false,update:null})
  }finally{change({busy:false})}
}
