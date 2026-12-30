import {t} from '../../../shared/language.mjs'
import React,{useEffect,useState,useSyncExternalStore} from 'react'
import {AlertCircle,X,Copy} from 'lucide-react'
import {errors,reportError} from './notification-store.mjs'
export function ErrorNotifications(){
 const cards=useSyncExternalStore (errors.subscribe,errors.getSnapshot),[details,setDetails]=useState<any>(null),[copied,setCopied]=useState(false)
 useEffect(()=>{
  if(!details)return
  const escape=(event:KeyboardEvent)=>{
   if(event.key!=='Escape'||event.isComposing)return
   event.preventDefault();event.stopImmediatePropagation();setDetails(null)
  }
  window.addEventListener('keydown',escape,true)
  return ()=>window.removeEventListener('keydown',escape,true)
 },[details])
 useEffect(()=>{const error=(event:ErrorEvent)=>reportError(event.error??event.message,{operation:'页面运行'}),rejection=(event:PromiseRejectionEvent)=>{reportError(event.reason,{operation:'后台操作'});event.preventDefault()};window.addEventListener('error',error);window.addEventListener('unhandledrejection',rejection);return()=>{window.removeEventListener('error',error);window.removeEventListener('unhandledrejection',rejection)}},[])
 return <><aside className="error-notifications" aria-label={t("错误通知")}>{cards.map((card:any)=><article className="error-card" key={card.id} role="status" aria-live="assertive" data-error-id={card.id}><div className="error-card-heading"><AlertCircle size={15}/><b>{t(card.title)}</b><button aria-label={t("关闭报错")} onClick={()=>errors.dismiss(card.id)}><X size={14}/></button></div><div className="error-card-body"><span>{t(card.summary)}</span><button onClick={()=>{setDetails(card);setCopied(false)}}>{t("详情")}</button></div><i className="error-card-timer" style={{animationDuration:'30000ms'}}/></article>)}</aside>{details&&<div className="modal-scrim" onMouseDown={event=>{if(event.target===event.currentTarget)setDetails(null)}}><section className="modal error-details" role="dialog" aria-modal="true" aria-label={t("报错详情")}><header><h2>{t(details.title)}</h2><button className="icon-button" aria-label={t("关闭报错详情")} onClick={()=>setDetails(null)}><X size={18}/></button></header><p>{t(details.message)}</p><dl>{[['错误码',details.code],['HTTP状态',details.httpStatus],['重连次数',details.reconnects],['模型',details.model],['阶段',details.phase],['网络原因',details.transportCause],['请求标识',details.requestId],['任务标识',details.jobId],['编译标识',details.compilationId],['已保存数量',details.progress?.completedCount],['失败位置',details.progress?.failedIndex===undefined?undefined:details.progress.failedIndex+1]].filter(([,value])=>value!==undefined&&value!=='').map(([key,value])=><React.Fragment key={key}><dt>{key}</dt><dd>{String(value)}</dd></React.Fragment>)}</dl><button className="button secondary" onClick={()=>{navigator.clipboard.writeText(JSON.stringify(details,null,2)).then(()=>setCopied(true)).catch(error=>reportError(error,{operation:'复制报错信息'}))}}><Copy size={14}/>{copied?t("已复制"):t("复制信息")}</button></section></div>}</>
}
export class AppErrorBoundary extends React.Component<React.PropsWithChildren,{failed:boolean}>{
 state={failed:false}
 static getDerivedStateFromError(){return {failed:true}}
 componentDidCatch(error:Error){reportError(error,{operation:'页面显示'})}
 render(){return this.state.failed?<div className="error-fallback">{t("页面暂时无法显示，请重新启动软件。")}</div>:this.props.children}
}
