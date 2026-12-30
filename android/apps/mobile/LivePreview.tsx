import {t} from '../../../shared/language.mjs'
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import {request,subscribe,type RecordValue as R} from './bridge';

export function LivePreview({projectId,jobId,volume,number}:{projectId:string;jobId:string;volume:string;number:number}){
 const [progress,setProgress]=useState<R|null>(null),[following,setFollowing]=useState(true);
 const scroll=useRef<HTMLPreElement>(null);
 useEffect(()=>{
  let live=true,latest:R|null=null,reading=false,readAgain=false,unsubscribe:(()=>void)|undefined;
  let frame=0;
  const publish=()=>{
   if(frame||document.hidden)return;
   frame=requestAnimationFrame(()=>{frame=0;if(live&&!document.hidden)setProgress(latest)});
  };
  const visibility=()=>{if(!document.hidden){publish();void load()}};
  const apply=(data:R|null)=>{
   if(!live||!data||data.jobId!==jobId||data.volume!==volume||data.number!==number||
     data.sequence<=(latest?.sequence??-1))return;
   if(typeof data.append==='string'){
    if(!latest||latest.sequence!==data.previousSequence){void load();return}
    data={...data,text:latest.text+data.append};
   }
   latest=data;publish();
  };
  const load=async()=>{
   if(!live)return;
   if(reading){readAgain=true;return}
   reading=true;
   try{apply((await request('prose-progress.read',{projectId,jobId,volume,number})).progress)}
   catch{/* The next streaming update can request a fresh snapshot. */}
   finally{reading=false;if(readAgain&&live){readAgain=false;void load()}}
  };
  void subscribe(event=>{if(event.type==='prose-progress'&&event.projectId===projectId)apply(event.data)}).then(stop=>{
   if(!live){stop();return}unsubscribe=stop;void load();
  }).catch(()=>{});
  document.addEventListener('visibilitychange',visibility);
  return()=>{live=false;cancelAnimationFrame(frame);document.removeEventListener('visibilitychange',visibility);unsubscribe?.()};
 },[projectId,jobId,volume,number]);
 useLayoutEffect(()=>{const box=scroll.current;if(box&&following)box.scrollTop=box.scrollHeight},[progress?.text,following]);
 if(!progress||!['generating','validating'].includes(progress.stage))return null;
 return <section className="live-preview" aria-label={t("新稿预览")}>
  <div className="stat-row"><strong>{t("第 {0} 章",number)} · {t("新稿预览")}</strong><small role="status">{progress.stage==='validating'?t("校验中"):t("生成中")}</small></div>
  <pre ref={scroll} tabIndex={0} onScroll={e=>{const box=e.currentTarget;setFollowing(box.scrollHeight-box.scrollTop-box.clientHeight<20)}}>{progress.text||t("等待正文…")}</pre>
  {!following&&<button className="button secondary" onClick={()=>setFollowing(true)}>{t("跟随最新内容")}</button>}
  {progress.truncated&&<small>{t("预览已达长度上限，完整结果见创作记录。")}</small>}
 </section>;
}
