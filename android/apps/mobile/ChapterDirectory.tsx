import {t} from '../../../shared/language.mjs'
import {PaneVisible} from './WritingPane';
import {useContext,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {ListOrdered,Search,X,ChevronLeft,ChevronRight,LocateFixed} from 'lucide-react';
import type {RecordValue as R} from './bridge';

const stateOf=(chapter:R|undefined):'正式'|'草稿'|'未写'=>chapter&&chapter.characters>0?(chapter.adopted?'正式':'草稿'):'未写';

export function ChapterDirectory({titles,volume,count,current,chapters,close,choose}:{
 titles:Record<number,string>;volume:string;count:number;current:number;chapters:R[];close:()=>void;choose:(chapter:number)=>Promise<boolean>;
}){
 const visible=useContext(PaneVisible);
 const ref=useRef<HTMLDialogElement>(null);
 const currentButton=useRef<HTMLButtonElement>(null);
 const choosing=useRef(false);
 const [pending,setPending]=useState(false),[warning,setWarning]=useState(''),[query,setQuery]=useState(''),[filter,setFilter]=useState('全部');
 const pageSize=40;
 const [page,setPage]=useState(Math.floor((current-1)/pageSize));
 const list=useRef<HTMLDivElement>(null);
 const {byNumber,written,all,formal,characters}=useMemo(()=>{
  const byNumber=new Map<number,R>();
  for(const item of chapters)if(item.volume===volume&&item.number<=count)byNumber.set(item.number,item);
  const all=Array.from({length:count},(_,i)=>i+1);
  let written=0,formal=0,characters=0;
  for(const chapter of byNumber.values()){
   if(!(chapter.characters>0))continue;
   written++;if(chapter.adopted)formal++;
   characters+=Number(chapter.characters);
  }
  return {byNumber,written,all,formal,characters};
 },[chapters,volume,count]);
 const named=useMemo(()=>Object.keys(titles).length!==0,[titles]);
 const cleaned=query.trim().replace(/^第\s*(\d+)\s*章?$/u,'$1').replace(/^(\d+)\s*章$/u,'$1').toLowerCase();
 const numbers=useMemo(()=>filter==='全部'?all:all.filter(n=>{
   const state=stateOf(byNumber.get(n));
   return filter==='已写'?state!=='未写':filter===state;
  }),[byNumber,all,filter]);
 const options=useMemo(()=>cleaned?numbers.filter(n=>String(n).includes(cleaned)||titles[n]?.toLowerCase().includes(cleaned)):numbers,[numbers,cleaned,titles]);
 const locate=()=>{
  setFilter('全部');setQuery('');setPage(Math.floor((current-1)/pageSize));
  currentButton.current?.scrollIntoView({block:'nearest'});
 };
 useLayoutEffect(()=>{
  if(!visible){close();return}
  const dialog=ref.current!;
  dialog.showModal();

  const back=(event:Event)=>{event.preventDefault();if(!choosing.current)close()};
  window.addEventListener('dragonGalleryBack',back);
  return ()=>{window.removeEventListener('dragonGalleryBack',back);dialog.close()};
 },[visible,close]);
 const lastPage=Math.max(0,Math.ceil(options.length/pageSize)-1),visiblePage=Math.min(page,lastPage);
 useLayoutEffect(()=>{
  if(!cleaned&&currentButton.current)currentButton.current.scrollIntoView({block:'nearest'});
  else if(list.current)list.current.scrollTop=0;
 },[visiblePage,cleaned,filter]);
 const select=async(number:number)=>{
  if(choosing.current)return;
  choosing.current=true;setPending(true);setWarning('');
  try{
   if(await choose(number))close();
   else setWarning(t('请先结束输入或保存当前草稿，再切换章节。'));
  }catch(error){setWarning(error instanceof Error?error.message:t('切换章节失败'))}
  finally{choosing.current=false;setPending(false)}
 };
 return <dialog ref={ref} className="chapter-directory" aria-labelledby="chapter-directory-heading"
  onCancel={event=>{event.preventDefault();if(!pending)close()}}
  onClick={event=>{if(event.target===event.currentTarget&&!pending)close()}}>
  <div className="directory-panel">
   <header className="directory-header"><span className="feature-icon"><ListOrdered size={20}/></span>
    <div><h2 id="chapter-directory-heading">{t("章节目录")}</h2><small>{t("已写")} {written} / {count} {t("章 ·")} {characters.toLocaleString('zh-CN')} {t("字")}</small></div>
    <button className="icon locate-chapter" aria-label={t("定位当前章节")} onClick={locate}><LocateFixed size={19}/></button>
    <button className="icon" aria-label={t("关闭章节目录")} disabled={pending} onClick={close}><X size={20}/></button>
   </header>
   <progress className="directory-progress" value={written} max={count} aria-label={t("本卷已写章节比例")}/>
   <div className="directory-controls">
    <div className="search directory-search"><Search size={18}/><input aria-label={t("搜索章节号")} enterKeyHint="go" onKeyDown={e=>{
     if(e.key!=='Enter'||e.nativeEvent.isComposing||!cleaned)return;
     if(options.includes(Number(cleaned)))void select(Number(cleaned));
     else if(options.length===1)void select(options[0]);
    }} inputMode={named?"text":"numeric"} value={query} onChange={e=>{setQuery(e.target.value);setPage(0)}} placeholder={named?t("章节号或章设标题"):t("输入章节号")}/>{query&&<button className="icon" aria-label={t("清空章节号")} onClick={()=>{setQuery('');setPage(0)}}><X size={16}/></button>}</div>
   </div>
   <div className="directory-states" role="group" aria-label={t("按正文状态筛选")}>
    {Object.entries({'全部':count,'已写':written,'正式':formal,'草稿':written-formal,'未写':count-written}).map(([name,total])=>
     <button type="button" key={name} aria-label={name==='全部'?t("全部章节"):t('仅看')+t(name)} aria-pressed={filter===name}
      onClick={()=>{setFilter(filter===name?'全部':name);setPage(0)}}>{t(name)}<b>{total}</b></button>)}
   </div>
   {warning&&<p className="directory-warning" role="alert">{warning}</p>}
   {lastPage>0&&<nav className="directory-controls" aria-label={t("章节分页")}>
    <button className="text-button" disabled={visiblePage===0||pending} onClick={()=>setPage(visiblePage-1)}><ChevronLeft size={15}/>{t("上一批")}</button>
    <select aria-label={t("跳到章节范围")} value={visiblePage} disabled={pending} onChange={e=>setPage(Number(e.target.value))}>
     {Array.from({length:lastPage+1},(_,index)=>{
      const first=options[index*pageSize],last=options[Math.min(options.length,(index+1)*pageSize)-1];
      return <option key={index} value={index}>{t("第 {0} 章",first+(last!==first?'–'+last:''))}</option>;
     })}
    </select>
    <button className="text-button" disabled={visiblePage===lastPage||pending} onClick={()=>setPage(visiblePage+1)}>{t("下一批")}<ChevronRight size={15}/></button>
   </nav>}
   <div ref={list} className="directory-list" data-titled={named} aria-label={t("本卷章节")}>
    {options.length?options.slice(visiblePage*pageSize,(visiblePage+1)*pageSize).map((number,slot)=>{
     const chapter=byNumber.get(number),state=stateOf(chapter);
     return <button type="button" key={slot} ref={number===current?currentButton:undefined}
      aria-current={number===current?'location':undefined} disabled={pending} onClick={()=>void select(number)}>
      <strong>{number===current&&<span className="directory-reading" aria-hidden="true"/>}{t("第 {0} 章", number)}</strong>{titles[number]&&<span className="chapter-name">{titles[number]}</span>}
      <small data-level={state}>{t(state)}{state!=='未写'?t(" · {0} 字", chapter?.characters):''}</small>
     </button>;
    }):<p className="empty compact" role="status">{t("没有符合条件的章节")}</p>}
   </div>
  </div>
 </dialog>;
}
