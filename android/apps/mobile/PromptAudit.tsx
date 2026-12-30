import {t} from '../../../shared/language.mjs'
import {useCallback,useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {ArrowDownToLine,ArrowLeft,Braces,Check,ChevronDown,ChevronLeft,ChevronRight,Copy,FileText,GitCompareArrows,Layers3,List,MessageSquare,Send,SlidersHorizontal,X} from 'lucide-react';
import {request,saveFile,type RecordValue as R} from './bridge';
import './prompt-audit.css';

type View='blocks'|'wire'|'advanced'|'output';
type Entry={id:string;title:string;note?:string;section?:string;message?:number;badge?:string};
type Query={key:string;value?:R;error?:string;code?:string};
type SendAction=()=>Promise<void>;
const format=new Intl.NumberFormat('zh-CN');
const count=(value:number)=>format.format(value);
const wideAudit='(min-width: 720px) and (min-height: 360px)';
const taskNames:Record<string,string>={preparation:'设定生成',prose:'正文生成','prose-outline':'临时章纲','prose-validation':'正文校验','unit-memory':'单元记忆','character-form':'人物资料','portrait-prompt':'立绘提示词'};
const stateNames:Record<string,string>={running:'处理中',completed:'已完成',failed:'失败',paused:'已暂停',interrupted:'已中断',compiled:'已编译',started:'已发起',cancelled:'已取消'};
const roleNames:Record<string,string>={system:'系统',developer:'开发者',user:'用户',assistant:'助手',tool:'工具',function:'函数'};
const views:Array<{id:View;label:string;icon:typeof List}>=[
 {id:'blocks',label:'提示词区块',icon:Layers3},{id:'wire',label:'最终请求',icon:Braces},
 {id:'advanced',label:'高级诊断',icon:SlidersHorizontal},{id:'output',label:'模型返回',icon:MessageSquare},
];
const messageOf=(error:unknown)=>error instanceof Error?error.message:String(error);
const blockLabel=(block:R)=>t(String(block.label??block.id)).replace(/^[①②③④⑤⑥⑦⑧⑨⑩⑪]\s*/,'');
const roleLabel=(role?:string)=>t(role?roleNames[role]??role:'消息');

function taskLabel(task?:R){
 if(!task)return t('模型请求');
 return [task.phase,task.number?t('第 {0} 章',task.number):task.unit?t('第 {0} 单元',task.unit):undefined,t(taskNames[task.kind]??'')].filter(Boolean).join(' · ')||t('模型请求');
}
function jobLabel(job:R){
 const date=job.createdAt?new Date(job.createdAt):null;
 return [taskLabel(job.task),date&&!Number.isNaN(date.getTime())?date.toLocaleString(document.documentElement.lang,{hour12:false}):job.jobId?.slice(0,8)].filter(Boolean).join(' · ');
}
function requestLabel(record:R,index:number){
 const stage=record.stage;
 let name=t(stage==='preparation'?'初次生成':taskNames[stage]??'主请求');
 if(stage?.startsWith('preparation-repair:'))name=t('定向改进 · 第 {0} 轮',stage.split(':')[1]);
 else if(stage?.startsWith('preparation-retry:'))name=t('重新生成 · 第 {0} 轮',stage.split(':')[1]);
 else if(/^\d+:/.test(stage??'')){
  const [number,step,...round]=stage.split(':');
  const validation=/^validation-(\d+)$/.exec(step);
  const stepLabel=validation?t('正文校验 · 第 {0} 轮',validation[1]):t(({generate:'正文生成',outline:'临时章纲',regenerate:'重新生成'} as R)[step]??step);
  name=[t('第 {0} 章',number),stepLabel,...round].join(' · ');
 }
 return ['#'+(index+1),name,t(stateNames[record.state]??record.state??'')].filter(Boolean).join(' · ');
}

function useAuditQuery(method:string,input:R|null,cachePages=false){
 const key=input?JSON.stringify(input):'';
 const [result,setResult]=useState<Query|null>(null),[retry,setRetry]=useState(0);
 const cache=useRef(new Map<string,R>());
 useEffect(()=>{
  if(!key)return;
  const saved=cache.current.get(key);
  if(saved){setResult({key,value:saved});return;}
  let live=true;
  setResult(null);
  void request(method,JSON.parse(key)).then(value=>{
   if(!live)return;
   if(cachePages){
    const pages=cache.current;
    if(pages.size>=12)pages.delete(pages.keys().next().value!);
    pages.set(key,value);
   }
   setResult({key,value});
  }).catch(error=>{if(live)setResult({key,error:messageOf(error),code:error?.code});});
  return ()=>{live=false;};
 },[method,key,retry,cachePages]);
 const current=result?.key===key?result:null;
 return {value:current?.value,error:current?.error,code:current?.code,loading:!!key&&!current,
  retry:()=>{cache.current.delete(key);setResult(null);setRetry(n=>n+1);}};
}

function AuditState({children,error,retry}:{children?:ReactNode;error?:string;retry?:()=>void}){
 return <div className="audit-state" role={error?'alert':'status'}>
  <p>{error||children}</p>
  {error&&retry&&<button type="button" className="button secondary" onClick={retry}>{t("重新读取")}</button>}
 </div>;
}

function JobFields({jobs,jobId,index,records,onJob,onIndex,compare=false}:{
 jobs:R[];jobId:string;index:number;records:R[];onJob:(id:string)=>void;onIndex:(index:number)=>void;compare?:boolean
}){
 return <div className="audit-fields">
  <label>{compare?t("对照任务"):t("创作任务")}
   <select value={jobId} onChange={e=>onJob(e.target.value)}>
    {compare&&<option value="">{t("选择历史任务")}</option>}
    {jobs.map(j=><option key={j.jobId} value={j.jobId}>{jobLabel(j)}</option>)}
   </select>
  </label>
  {jobId&&<label>{compare?t("对照请求"):t("模型请求")}
   <select value={index} disabled={!records.length} onChange={e=>onIndex(Number(e.target.value))}>
    {!records.length&&<option value={0}>{t("暂无已保存的请求")}</option>}
    {records.map((r,i)=><option key={r.id??i} value={i}>{requestLabel(r,i)}</option>)}
   </select>
  </label>}
 </div>;
}

function AuditComparison({projectId,params}:{projectId:string;params:R}){
 const [otherId,setOtherId]=useState(''),[otherIndex,setOtherIndex]=useState(0);
 const jobs=useAuditQuery('prompt-audit.list',{projectId});
 const other=useAuditQuery('prompt-audit.read',otherId?{projectId,jobId:otherId}:null);
 const records:R[]=other.value?.requests??[];
 const diff=useAuditQuery('prompt-audit.compare.read',records[otherIndex]?{...params,previous:{jobId:otherId,requestIndex:otherIndex}}:null);
 const value=diff.value;
 if(jobs.loading)return <AuditState>{t("正在读取历史任务…")}</AuditState>;
 if(jobs.error)return <AuditState error={jobs.error} retry={jobs.retry}/>;
 if(!jobs.value?.items?.length)return <AuditState>{t("没有可对照的历史任务。")}</AuditState>;
 return <div className="audit-comparison">
  <JobFields compare jobs={jobs.value.items} jobId={otherId} index={otherIndex} records={records}
   onJob={id=>{setOtherId(id);setOtherIndex(0);}} onIndex={setOtherIndex}/>
  {other.error&&<AuditState error={other.error} retry={other.retry}/>}
  {diff.error&&<AuditState error={diff.error} retry={diff.retry}/>}
  {(other.loading||diff.loading)&&<AuditState>{t("正在读取对照结果…")}</AuditState>}
  {value&&<div className="audit-comparison-result" role="status">
   <strong>{value.reason}</strong>
   <p>{t("开头有")} {count(value.sameMessages??0)} {t("条消息完全相同。")}</p>
   {value.firstChangedIndex!=null&&<p>{t("第")} {value.firstChangedIndex+1} {t("条出现变化 ·")} {roleLabel(value.role??value.previousRole)} {t("· 共同开头")} {count(value.commonPrefixCharacters??0)} {t("字符")}</p>}
   <p>{t("参数")}{value.parametersChanged?t("已变化"):t("相同")} {t("· 模型路线")}{value.routeComparable==null?t("未记录"):value.routeComparable?t("相同"):t("已变化")}</p>
  </div>}
 </div>;
}

function AuditReader({params,entry,blockId,empty,onPreviewStale}:{params:R;entry:Entry;blockId?:string;empty?:string;onPreviewStale:()=>void}){
 const selector={...params,section:entry.section,...(blockId?{blockId}:{}),...(entry.message!=null?{message:entry.message}:{})};
 const [offsets,setOffsets]=useState([0]),[feedback,setFeedback]=useState<{text:string;error?:boolean}|null>(null);
 const [operation,setOperation]=useState<'copy'|'export'|null>(null);
 const running=useRef(false),body=useRef<HTMLDivElement>(null);
 const offset=offsets.at(-1)??0;
 const page=useAuditQuery('prompt-audit.page.read',{...selector,offset},true);
 const value=page.value,next=value?.nextOffset,total=value?.length??0;
 const [paged,setPaged]=useState(false);
 useEffect(()=>{if(next!=null)setPaged(true);},[next]);
 useEffect(()=>{if(page.code==='PREVIEW_STALE')onPreviewStale();},[page.code,onPreviewStale]);
 useLayoutEffect(()=>{if(body.current)body.current.scrollTop=0;},[offset]);
 const perform=async(action:'copy'|'export')=>{
  if(running.current)return;
  running.current=true;setOperation(action);setFeedback(null);
  try{
   if(action==='copy'){
    await request('prompt-audit.copy',selector);
    setFeedback({text:'已复制全文'});
   }else{
    const result=await saveFile(await request('prompt-audit.export',selector));
    if(result.saved)setFeedback({text:'已导出'});
   }
  }catch(error){
   if((error as R)?.code==='PREVIEW_STALE')onPreviewStale();
   setFeedback({text:messageOf(error),error:true});
  }finally{running.current=false;setOperation(null);}
 };
 const json=['wire','parameters','sources','diagnostics','usage'].includes(entry.section??'');
 return <>
  <div className="audit-text-tools" aria-label={t("原文操作")}>
   <button type="button" className="audit-tool" disabled={!total||!!operation} onClick={()=>void perform('copy')}>
    {feedback?.text==='已复制全文'?<Check size={16}/>:<Copy size={16}/>}<span>{operation==='copy'?t("正在复制…"):t("复制全文")}</span>
   </button>
   <button type="button" className="audit-tool" disabled={!total||!!operation} onClick={()=>void perform('export')}>
    <ArrowDownToLine size={16}/><span>{operation==='export'?t("正在导出…"):entry.section==='wire'?t("导出最终请求 JSON"):t("导出全文")}</span>
   </button>
  </div>
  {feedback&&<p className={'audit-feedback'+(feedback.error?' audit-error':'')} role={feedback.error?'alert':'status'}>{t(feedback.text)}</p>}
  <div ref={body} className="audit-scroll audit-text-scroll" tabIndex={0} aria-label={t("提示词阅读区")}>
   {page.error?<AuditState error={page.error} retry={page.retry}/>:page.loading?<AuditState>{t("正在读取原文…")}</AuditState>:
    value?.text?<pre className={'audit-original'+(json?' audit-original-json':'')} aria-label={t("审计内容")}>{value.text}</pre>:
    <AuditState>{empty??t("这份请求没有保存此处的内容。")}</AuditState>}
  </div>
  {(paged||offset>0||next!=null)&&<div className="audit-pagination" aria-label={t("原文分页")}>
   <button type="button" className="audit-tool" disabled={offsets.length<2} onClick={()=>setOffsets(list=>list.slice(0,-1))}><ChevronLeft size={17}/>{t("上一段")}</button>
   <small aria-live="polite">{value?count(offset+1)+'–'+count(offset+value.text.length)+' / '+count(total):t('第 ')+offsets.length+t(' 段')}</small>
   <button type="button" className="audit-tool" disabled={next==null} onClick={()=>setOffsets(list=>[...list,next])}>{t("下一段")}<ChevronRight size={17}/></button>
  </div>}
 </>;
}

export function PromptAuditDialog({projectId,initialJob,preview,close,send,sending,sendDisabled,recompile}:{
 projectId:string;initialJob?:string;preview?:R;close:()=>void;send?:SendAction;sending?:boolean;sendDisabled?:boolean;recompile?:SendAction
}){
 const previewId=preview?.mobilePreview?.id;
 const [chosenJob,setChosenJob]=useState(initialJob??''),[index,setIndex]=useState(0);
 const [preferredView,setView]=useState<View>('blocks'),[directoryOpen,setDirectoryOpen]=useState(false);
 const [entryId,setEntryId]=useState(''),[blockTab,setBlockTab]=useState('block-text'),[more,setMore]=useState(30);
 const [sendError,setSendError]=useState(''),[previewStale,setPreviewStale]=useState(false),[recompiling,setRecompiling]=useState(false);
 const [wide,setWide]=useState(()=>matchMedia(wideAudit).matches);
 const flagPreviewStale=useCallback(()=>{if(previewId)setPreviewStale(true);},[previewId]);
 const dialog=useRef<HTMLDialogElement>(null),requestLock=useRef(false);
 const jobs=useAuditQuery('prompt-audit.list',previewId?null:{projectId});
 const jobList:R[]=jobs.value?.items??[];
 const jobId=chosenJob||jobList[0]?.jobId||'';
 const requests=useAuditQuery('prompt-audit.read',!previewId&&jobId?{projectId,jobId}:null);
 const records:R[]=requests.value?.requests??[];
 const params=previewId?{projectId,previewId}:{projectId,jobId,requestIndex:index};
 const summary=useAuditQuery('prompt-audit.page.read',!previewId&&records[index]?params:null);
 const meta=preview??summary.value;
 const blocks:R[]=meta?.blocks??[];
 const scope=previewId??jobId+':'+index;
 const view=preferredView==='blocks'&&meta&&!blocks.length?'wire':preferredView;
 const extra:R=meta?.task??preview?.mobilePreview?.input?.task??jobList.find(j=>j.jobId===jobId)?.task;
 const wireEntries:Entry[]=[];
 if(meta?.textProtocol)wireEntries.push({id:'prompt',title:t('协议提示词'),section:'prompt',note:t('文本补全协议的完整提示词')});
 if(meta?.wireAvailable!==false){
  wireEntries.push({id:'parameters',title:t('请求参数'),section:'parameters',note:t('模型、采样和输出限制')});
  wireEntries.push({id:'wire',title:t('完整请求 JSON'),section:'wire',note:t('按实际发送格式查看和导出')});
 }
 const allMessages=meta?.messageCount??0;
 const blockEntries:Entry[]=blocks.map(block=>({
  id:block.id,title:blockLabel(block),badge:block.applicable===false?t('不适用'):block.characterCount===0?t('空'):undefined,
  note:[typeof block.characterCount==='number'&&block.characterCount>0?t('{0} 字符',count(block.characterCount)):null,
   typeof block.estimatedTokens==='number'&&block.estimatedTokens>0?count(block.estimatedTokens)+' token':null,
   block.sourceCount?t('{0} 项来源',count(block.sourceCount)):null].filter(Boolean).join(' · ')
 }));
 const advanced:Entry[]=[
  {id:'sources',title:t('冻结来源'),section:'sources',note:t('本次编译引用的资料快照')},
  {id:'diagnostics',title:t('编译诊断'),section:'diagnostics',note:t('上下文预算、世界书命中与布局记录')},
  {id:'compare',title:t('比较历史请求'),note:t('查看消息开头、参数和模型路线的变化')},
 ];
 if(meta?.usage||meta?.attemptUsages?.length)advanced.push({id:'usage',title:t('模型用量'),section:'usage'});
 const messageEntries:Entry[]=Array.from({length:Math.min(more,allMessages)},(_,i)=>{
  const item=meta?.messages?.[i];
  const block=blocks.find(b=>b.id===item?.blockId);
  return {id:'message-'+i,title:t('第 ')+(i+1)+' 条 · '+roleLabel(item?.role),section:'message',message:i,
   note:[item?.name,block?blockLabel(block):null,typeof item?.characterCount==='number'?t('{0} 字符',count(item.characterCount)):null].filter(Boolean).join(' · ')};
 });
 const output:Entry={id:'output',title:t('模型返回原文'),section:'output'};
 const entries=view==='blocks'?blockEntries:view==='wire'?[...messageEntries,...wireEntries]:view==='advanced'?advanced:[output];
 const selected=entries.find(entry=>entry.id===entryId)??(wide?entries[0]:undefined);
 const active=view==='output'?output:selected;
 const detail=!!active;
 const block=blocks.find(item=>view==='blocks'&&item.id===active?.id);
 const readerEntry=block&&active?{...active,section:blockTab}:active;
 const closeRef=useRef(close);closeRef.current=close;
 const detailBack=useRef<()=>boolean>(()=>false);
 detailBack.current=()=>{
  if(directoryOpen){setDirectoryOpen(false);return true;}
  if(!wide&&detail&&view!=='output'){setEntryId('');return true;}
  return false;
 };
 useLayoutEffect(()=>{
  const node=dialog.current;
  if(node&&!node.open)node.showModal();
  const onBack=(event:Event)=>{if(detailBack.current())event.preventDefault();};
  window.addEventListener('dragonAuditBack',onBack);
  return ()=>{window.removeEventListener('dragonAuditBack',onBack);node?.close();};
 },[]);
 useEffect(()=>{
  const query=matchMedia(wideAudit);
  const changed=()=>setWide(query.matches);
  query.addEventListener('change',changed);
  return ()=>query.removeEventListener('change',changed);
 },[]);
 const readerHeader=useRef<HTMLHeadingElement>(null),listFocus=useRef<string|null>(null);
 const directory=useRef<HTMLElement>(null),directoryPositions=useRef<Partial<Record<View,number>>>({});
 useLayoutEffect(()=>{
  if(!wide&&detail&&view!=='output')readerHeader.current?.focus();
  if((wide||!detail)&&directory.current)directory.current.scrollTop=directoryPositions.current[view]??0;
  if(!detail&&listFocus.current){
   const previous=[...(dialog.current?.querySelectorAll<HTMLButtonElement>('[data-audit-entry]')??[])].find(node=>node.dataset.auditEntry===listFocus.current);
   previous?.focus({preventScroll:true});listFocus.current=null;
  }
 },[wide,detail,view]);
 const choose=(id:string)=>{listFocus.current=id;setEntryId(id);setBlockTab('block-text');};
 const reset=()=>{setEntryId('');setBlockTab('block-text');setMore(30);listFocus.current=null;directoryPositions.current={};};
 const chooseView=(next:View)=>{setView(next);reset();};
 const chooseJob=(id:string)=>{setChosenJob(id);setIndex(0);reset();};
 const changeRequest=(i:number)=>{setIndex(i);reset();setDirectoryOpen(false);};
 const start=async()=>{
  if(requestLock.current||!send)return;
  requestLock.current=true;setSendError('');
  try{await send();}catch(error){
   if((error as R)?.code==='PREVIEW_STALE')setPreviewStale(true);
   setSendError(messageOf(error));
  }finally{requestLock.current=false;}
 };
 const refreshPreview=async()=>{
  if(requestLock.current||!recompile)return;
  requestLock.current=true;setRecompiling(true);setSendError('');
  try{await recompile();}catch(error){setSendError(messageOf(error));}
  finally{requestLock.current=false;setRecompiling(false);}
 };
 const title=t(previewId?'提示词预览':'提示词审计');
 const budget=meta?.budget;
 const loading=jobs.loading||requests.loading||summary.loading;
 const fault=jobs.error?jobs:requests.error?requests:summary.error?summary:null;
 const row=(entry:Entry)=><button key={entry.id} data-audit-entry={entry.id} type="button" className="audit-entry"
  aria-current={active?.id===entry.id?'true':undefined} onClick={()=>choose(entry.id)}>
  <span><strong>{entry.title}</strong>{entry.note&&<small>{entry.note}</small>}</span>
  {entry.badge&&<small className="audit-badge">{entry.badge}</small>}<ChevronRight size={17} aria-hidden="true"/>
 </button>;
 return <dialog ref={dialog} className="audit-dialog" aria-label={title} onCancel={e=>{e.preventDefault();if(!detailBack.current())closeRef.current();}}>
  <div className="audit-shell" data-detail={detail}>
   <header className="audit-header">
    <div className="audit-heading-icon"><FileText size={20} aria-hidden="true"/></div>
    <div className="audit-heading">
     <h2>{title}</h2>
     <p>{[extra?taskLabel(extra):null,meta?.model].filter(Boolean).join(' · ')|| (previewId?t("发送前预览"):t("历史请求"))}</p>
    </div>
    {!previewId&&<button type="button" className="audit-tool audit-switch" aria-expanded={directoryOpen} onClick={()=>setDirectoryOpen(value=>!value)}><List size={17}/>{t("请求")}<ChevronDown size={14}/></button>}
    <button type="button" className="icon audit-close" autoFocus aria-label={previewId?t("关闭预览"):t("关闭工具")} onClick={close}><X size={22}/></button>
   </header>
   {!previewId&&directoryOpen&&<div className="audit-job-picker audit-scroll">
    {jobList.length?<JobFields jobs={jobList.some(j=>j.jobId===jobId)?jobList:[{jobId},...jobList]}
     jobId={jobId} index={index} records={records} onJob={chooseJob} onIndex={changeRequest}/>:<AuditState>{t("没有已保存的任务。")}</AuditState>}
   </div>}
   {meta&&<nav className="audit-view-nav" aria-label={t("预览分区")}>
    {views.filter(item=>(item.id!=='output'||!previewId)&&(item.id!=='blocks'||blocks.length>0)).map(item=>
     <button key={item.id} type="button" aria-pressed={view===item.id} onClick={()=>chooseView(item.id)}><item.icon size={16} aria-hidden="true"/>{t(item.label)}</button>)}
   </nav>}
   {!meta?(fault?<AuditState error={fault.error} retry={fault.retry}/>:<AuditState>{loading?t("正在读取请求…"):t("此任务还没有已保存的模型请求。")}</AuditState>):
    <div className="audit-workspace" data-view={view}>
     {view!=='output'&&<section ref={directory} className="audit-directory audit-scroll" aria-label={view==='blocks'?t("区块目录"):view==='wire'?t("请求目录"):t("诊断目录")}
      onScroll={event=>{if(wide||!detail)directoryPositions.current[view]=event.currentTarget.scrollTop;}}>
      {view==='blocks'?<><div className="audit-directory-heading"><h3>{t("区块目录")}</h3><small>{blocks.length} {t("个区块")}</small></div>
       <div className="audit-entry-list">{blockEntries.map(row)}</div></>:
       view==='wire'?<>
        <div className="audit-directory-heading"><h3>{t("最终请求")}</h3><small>{allMessages>0?count(allMessages)+t(' 条消息'):meta.textProtocol?t("文本协议"):''}</small></div>
        <div className="audit-entry-list">{wireEntries.map(row)}</div>
        {allMessages>0&&<><div className="audit-directory-heading"><h3>{t("发送顺序")}</h3>{meta.layoutVersion&&<small>{t("布局 v")}{meta.layoutVersion}{meta.contextStrategyVersion?t(' · 策略 v')+meta.contextStrategyVersion:''}</small>}</div>
         <div className="audit-entry-list">{messageEntries.map(row)}</div>
         {allMessages>more&&<button type="button" className="button secondary audit-more" onClick={()=>setMore(n=>n+30)}>{t("再显示")} {Math.min(30,allMessages-more)} {t("条消息")}</button>}</>}
        {!allMessages&&!wireEntries.length&&<AuditState>{t("这份记录没有保存最终请求。")}</AuditState>}
       </>:<><div className="audit-directory-heading"><h3>{t("诊断资料")}</h3><GitCompareArrows size={17} aria-hidden="true"/></div>
        {meta.streamUsageFallback&&<p className="hint">{t("接口明确不支持流式用量，本次请求已自动移除该参数。")}</p>}
        <div className="audit-entry-list">{advanced.map(row)}</div></>}
     </section>}
     {active&&<section className="audit-reader" aria-label={t("原文详情")}>
      <div className="audit-reader-heading">
       {view!=='output'&&!wide&&<button type="button" className="icon" aria-label={view==='blocks'?t("返回区块目录"):view==='wire'?t("返回请求目录"):t("返回诊断目录")} onClick={()=>setEntryId('')}><ArrowLeft size={19}/></button>}
       <div><h3 tabIndex={-1} ref={readerHeader}>{active.title}</h3>{active.note&&<small>{active.note}</small>}</div>
       {active.badge&&<span className="audit-badge">{active.badge}</span>}
      </div>
      {block&&<div className="audit-subtabs" aria-label={t("区块内容")}>
       {[['block-text','提示词原文'],['block-sources','引用来源'],['block-exclusions','排除说明']].map(([id,label])=>
        <button key={id} type="button" aria-pressed={blockTab===id} onClick={()=>setBlockTab(id)}>{t(label)}</button>)}
      </div>}
      {active.id==='compare'?<div className="audit-scroll"><AuditComparison key={scope} projectId={projectId} params={params}/></div>:
       readerEntry?.section&&<AuditReader key={[scope,readerEntry.id,readerEntry.section].join('|')} params={params} entry={readerEntry} blockId={block?.id}
        empty={blockTab==='block-sources'&&block?t("此区块没有记录引用来源。"):blockTab==='block-exclusions'&&block?t("此区块没有记录排除原因。"):block?t("此区块没有提示词原文。"):undefined}
        onPreviewStale={flagPreviewStale}/>}
     </section>}
    </div>}
   {(budget||previewId||sendError)&&<footer className="audit-footer">
    <div className="audit-footer-main">
     <div className="audit-budget" aria-label={t("请求预算")}>
      {previewId&&<strong className="audit-send-state"><span/>{previewStale?t("预览已失效"):t("待发送")}</strong>}
      {typeof budget?.inputActual==='number'&&<span>{t("输入约")} <b>{count(budget.inputActual)}</b> token</span>}
      {typeof budget?.outputReservation==='number'&&<span>{t("输出预留")} <b>{count(budget.outputReservation)}</b></span>}
     </div>
     {previewStale&&recompile?
      <button type="button" className="button audit-send" disabled={recompiling} onClick={()=>void refreshPreview()}>{recompiling?t("正在重新编译…"):t("重新预览")}</button>:
      send&&<button type="button" className="button audit-send" disabled={sendDisabled||sending||previewStale} onClick={()=>void start()}><Send size={16}/>{sending?t("正在启动…"):t("按这份提示词开始创作")}</button>}
    </div>
    {sendError&&<p className="audit-feedback audit-error" role="alert">{sendError}</p>}
   </footer>}
  </div>
 </dialog>;
}
