import React,{useEffect,useSyncExternalStore} from 'react'
import {ArrowUpCircle,X} from 'lucide-react'
import {t} from './language.mjs'
import {subscribe,snapshot,check,hideNotice} from './update-state.mjs'
import './notice.css'

export function UpdateNotice({kind,open,hidden}){
  const {notice,update}=useSyncExternalStore(subscribe,snapshot)
  useEffect(()=>{void check(kind,true)},[kind])
  useEffect(()=>{
    if(!notice||hidden)return
    const timer=setTimeout(hideNotice,10000)
    return ()=>clearTimeout(timer)
  },[notice,hidden])
  if(!notice||!update||hidden)return null
  return <div role="status" className={'dragon-update-notice'+(kind==='android'?' mobile-notice':'')}>
    <ArrowUpCircle size={20}/>
    <button type="button" onClick={()=>{hideNotice();open()}}>{t('发现新版本 {0}',update.version)}<span>{t('查看更新')} →</span></button>
    <button type="button" aria-label={t('关闭提示')} onClick={hideNotice}><X size={16}/></button>
  </div>
}
