import {t} from '../../../shared/language.mjs'
import {useEffect,useState} from 'react';
import {ChevronDown,ScrollText} from 'lucide-react';
import {request,type RecordValue as R} from './bridge';
import {Markdown} from './ReadMarkdown';

// Titles come from the small volume index. Fetch one full unit only on demand.
export function ChapterPlan({projectId,cardId,title,number}:{
 projectId:string;cardId:string;title:string;number:number;
}){
 const [expanded,setExpanded]=useState(false);
 const [text,setText]=useState<string|null>(null);
 const [failure,setFailure]=useState('');
 const [attempt,retry]=useState(0);
 useEffect(()=>{
  if(!expanded||text!==null)return;
  let live=true;
  setFailure('');
  void request('card.read',{projectId,cardId}).then(card=>{
   if(live)setText(card.chapters?.find((c:R)=>c.number===number)?.content??'');
  }).catch(error=>{if(live)setFailure(error.message||'读取章设失败')});
  return ()=>{live=false};
 },[expanded,text,projectId,cardId,number,attempt]);
 return <div className="chapter-plan">
  <button type="button" className="chapter-heading" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
   <ScrollText size={17}/><span>{t("章设")}</span><strong>{title}</strong><ChevronDown size={17}/>
  </button>
  {expanded&&<div className="plan-content">{failure?<div role="alert">{failure}<button className="text-button" onClick={()=>retry(n=>n+1)}>{t("重试")}</button></div>:
    text===null?<small role="status">{t("正在读取本章设定…")}</small>:text?<Markdown text={text}/>:<small>{t("还没有填写本章设定。")}</small>}</div>}
 </div>;
}
