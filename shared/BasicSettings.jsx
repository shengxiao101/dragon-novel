import React,{useState,useRef,useEffect,useSyncExternalStore} from 'react'
import {Languages,Sun,Moon,RefreshCw,Star,X,ExternalLink,Download,Palette,LoaderCircle} from 'lucide-react'
import {t} from './language.mjs'
import {repository} from './updates.mjs'
import {snapshot,subscribe,setSource,setAuto,check,current} from './update-state.mjs'
import './basic.css'

export function BasicSettings({dark,onTheme,children,kind,blocked,install,openRepo}) {
  const {repo,fixed,auto,busy,update,error,checked}=useSyncExternalStore(subscribe,snapshot)
  const [source,setInput]=useState(repo), [message,setMessage]=useState(''), [working,setWorking]=useState(false)
  const normalized=repository(source)
  const target=update && repo+'@'+update.version
  const [dismissed,dismiss]=useState('')
  const tail=useRef(null)
  useEffect(()=>{if(update)tail.current?.scrollIntoView({block:'nearest'})},[update])
  const mobile=kind==='android'
  const disabled=busy||working
  async function visit(){
    try{await openRepo(repo)}catch{setMessage('无法打开 GitHub 仓库')}
  }
  async function act(){
    if(disabled)return
    setMessage('')
    if(!repo){setMessage('请先填写 GitHub 仓库地址');return}
    if(!update){await check(kind);return}
    if(blocked || document.querySelector('.editor-dirty')){setMessage('请先保存修改并等待创作结束');return}
    setWorking(true)
    try{
      const result=await install(update)
      if(result)setMessage(result)
    }catch{setMessage('更新失败，请重试或前往仓库下载')}
    finally{setWorking(false)}
  }
  const info=working?'正在下载并校验更新包…':message||error||(checked&&!update?'已是最新版本':'')
  return <div className="basic-settings">
    <h3>{t('界面与外观')}</h3>
    <div className="basic-group">
      <div className="basic-row"><span><Languages size={17}/>{t('界面语言')}</span><div className="language-choice">{children}</div></div>
      <div className="basic-row"><span><Palette size={17}/>{t('外观模式')}</span>
        <div className="basic-segment">{[false,true].map(night=><button type="button" key={String(night)} aria-pressed={dark===night} onClick={()=>onTheme(night)}>
          {night?<Moon size={15}/>:<Sun size={15}/>}{night?t('深色'):t('浅色')}</button>)}</div>
      </div>
    </div>
    <h3>{t('软件更新')}</h3>
    <div className="basic-group">
      {!fixed&&<div className="basic-row repo-row">
        <label htmlFor="release-source">{t('GitHub 仓库')}</label>
        <input id="release-source" value={source} disabled={disabled} autoCapitalize="off" autoComplete="off" spellCheck={false}
          aria-invalid={!!source&&!normalized} placeholder="owner/repository" onBlur={()=>{if(normalized)setInput(normalized)}}
          onChange={e=>{setInput(e.target.value);setSource(e.target.value);setMessage('')}}/>
      </div>}
      <div className="basic-row"><span>{t('启动时检查更新')}</span>
        <button className="basic-toggle" type="button" role="switch" aria-label={t('启动时检查更新')} aria-checked={auto} disabled={!repo||disabled} onClick={()=>setAuto(!auto)}/>
      </div>
      {update&&dismissed!==target&&<aside className="star-note">
        <Star size={17}/><div>{t('如果喜欢龙娘代写，欢迎在 GitHub 上点一颗 Star。你的支持对我们很重要！')}
        <button type="button" onClick={visit}>{t('前往 GitHub 仓库')}<ExternalLink size={13}/></button></div>
        <button type="button" aria-label={t('关闭提示')} onClick={()=>dismiss(target)}><X size={15}/></button>
      </aside>}
      <div className="basic-row version-row">
        <div><strong>{t('当前版本')} {current}</strong>
          {update&&<small>{t('发现新版本 {0}',update.version)}</small>}
        </div>
        <button type="button" className={'button '+(update?'primary':'secondary')} disabled={disabled} onClick={act}>
          {disabled?<LoaderCircle className="basic-spin" size={16}/>:update?<Download size={16}/>:<RefreshCw size={16}/>}
          {working?t('正在更新…'):busy?t('正在检查…'):update?t('自动更新'):t('检查更新')}
        </button>
      </div>
      {(info||update||(!repo&&source))&&<div ref={tail} className="update-info" role="status">
        {source&&!normalized?t('请输入 owner/repository 或 GitHub 仓库网址'):info?t(info):mobile?t('下载后请确认系统安装'):t('更新完成后将自动重启')}
        {update&&<button type="button" onClick={visit}>GitHub <ExternalLink size={12}/></button>}
      </div>}
    </div>
  </div>
}
