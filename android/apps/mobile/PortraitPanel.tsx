import {t} from '../../../shared/language.mjs'
import React,{useEffect,useRef,useState} from 'react';
import {Check,Image as ImageIcon,Sparkles} from 'lucide-react';
import {imageUrl,request,type RecordValue as R} from './bridge';
import './portrait-panel.css';

type Props={project:R;card:R;jobs:R[];volume:string;changed:()=>Promise<unknown>;onError:(text:string)=>void};
export default function PortraitPanel({project,card,jobs,volume,changed,onError}:Props){
 const [portrait,setPortrait]=useState<R|null>(null),[draft,setDraft]=useState<R|null>(null);
 const [prompt,setPrompt]=useState(''),[negative,setNegative]=useState(''),[style,setStyle]=useState('tags');
 const [instructions,setInstructions]=useState(''),[busy,setBusy]=useState(false),[applied,setApplied]=useState('');
 const initialized=useRef(false);
 const related=jobs.filter(j=>j.task?.cardId===card.id);
 const latest=related.find(j=>j.kind==='portrait-prompt');
 const completed=related.find(j=>j.kind==='portrait-prompt'&&j.state==='completed');
 const running=jobs.find(j=>j.state==='running');
 const pending=running?.task?.cardId===card.id;
 useEffect(()=>{
  let active=true;
  void request('portrait.read',{projectId:project.id,cardId:card.id}).then(value=>{
   if(!active)return;
   setPortrait(value);
   if(!initialized.current){
    initialized.current=true;
    setPrompt(value.prompt??'');setNegative(value.negative??value.defaultNegative??'');
   }
  }).catch(e=>{if(active)onError(e.message)});
  return()=>{active=false};
 },[project.id,project.version,card.id,onError]);
 useEffect(()=>{
  let active=true;
  setDraft(null);
  if(completed)void request('job.read',{projectId:project.id,jobId:completed.id,summaryOnly:true}).then(result=>{
   if(active&&result.portraitDraft&&result.task?.cardId===card.id&&result.task?.cardVersion===card.version)
    setDraft({...result.portraitDraft,id:completed.id});
  }).catch(e=>{if(active)onError(e.message)});
  return()=>{active=false};
 },[completed?.id,project.id,card.id,card.version,onError]);
 const submit=async(method:string,input:R)=>{
  if(busy||running)return;
  setBusy(true);
  try{await request(method,{projectId:project.id,...input});await changed()}
  catch(error:any){onError(error.message)}finally{setBusy(false)}
 };
 const supported=portrait?.supportsNegative!==false;
 const locked=busy||!!running||!portrait;
 return <div className="portrait-panel">
  <section className="portrait-character">
   {portrait?.path?<img src={imageUrl(portrait.path)} alt={card.title+t('的角色立绘')}/>:<ImageIcon size={26}/>}
   <div><h3>{card.title}</h3><small>{portrait?.path?t("当前立绘 · 新图完成后替换"):t("选择画面风格，或直接填写绘图词")}</small></div>
  </section>
  <div className="portrait-style" role="group" aria-label={t("立绘词格式")}>
   {[['tags','英文标签'],['natural','自然语言'],['compact','精简短语']].map(([key,label])=>
    <button type="button" key={key} aria-pressed={style===key} onClick={()=>setStyle(key)}>{t(label)}</button>)}
  </div>
  <label>{t("画面要求")}<textarea rows={2} value={instructions} placeholder={t("例如，灯塔逆光，半身侧影，保留银色发饰")} onChange={e=>setInstructions(e.target.value)}/></label>
  <button className="button secondary" disabled={locked} onClick={()=>void submit('workflow.start',{task:{
   kind:'portrait-prompt',mode:prompt.trim()?'polish':'generate',volume,cardId:card.id,promptStyle:style,
   instructions,positive:prompt,negative:supported?negative:''
  }})}><Sparkles size={16}/>{prompt.trim()?t("润色当前提示词"):t("让龙娘构思提示词")}</button>
  {pending&&<p role="status" className="hint">{running?.kind==='portrait'?t("正在等待 ComfyUI 出图…"):t("正在构思提示词…")}{t("关闭面板后任务继续。")}</p>}
  {latest?.state==='failed'&&<p role="alert" className="hint">{latest.reason||t("构思失败，请在创作记录中查看详情。")}</p>}
  {draft&&<section className="portrait-draft">
   <h3>{t("最近一次构思")}</h3><p>{draft.explanation}</p>
   {draft.needsDetail&&<small>{t("画面描述较短，可以补充人物动作和光线后再润色。")}</small>}
   {draft.warnings?.map((warning:string,i:number)=><p key={i}>{warning}</p>)}
   <details><summary>{t("查看绘图词")}</summary><p>{draft.positive}</p>{draft.negative&&<p>{t("负向提示词 ·")} {draft.negative}</p>}</details>
   <button className="button secondary" disabled={locked||applied===draft.id} onClick={()=>{
    setPrompt(draft.positive);if(supported)setNegative(draft.negative);setApplied(draft.id);
   }}><Check size={16}/>{applied===draft.id?t("已填入下方"):t("填入绘图词")}</button>
  </section>}
  <label>{t("正向提示词")}<textarea rows={6} maxLength={12000} value={prompt} onChange={e=>{setApplied('');setPrompt(e.target.value)}}/></label>
  {supported?<label>{t("负向提示词")}<textarea rows={3} maxLength={8000} value={negative} onChange={e=>{setApplied('');setNegative(e.target.value)}}/></label>:
   <small className="hint">{t("当前工作流已固定负向输入。")}</small>}
  <button className="button" disabled={locked||!prompt.trim()} onClick={()=>void submit('portrait.start',{cardId:card.id,prompt,...(supported?{negative}:{})})}><ImageIcon size={17}/>{t("提交 ComfyUI")}</button>
  <p className="hint">{t("停止任务仅取消本机等待，远端出图仍会继续。")}</p>
 </div>
}
