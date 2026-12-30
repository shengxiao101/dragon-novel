import {t} from '../../../shared/language.mjs'
import React,{useEffect,useRef,useState} from 'react';
import {ArrowLeft,Layers,BookMarked,Map as MapIcon,NotebookPen,Save,Search} from 'lucide-react';
import {searchCards} from './material-search';
import {Button,useAction} from './PanelControls';
import {Markdown} from './ReadMarkdown';
import {GalleryCard,cardExcerpt,useGalleryBack} from './GalleryCard';
import {request,type RecordValue as R} from './bridge';

type VolumePageProps={project:R;volume:string;onError:(message:string)=>void;changed:()=>Promise<unknown>};
export function OutlineCardDetail({card,projectId,onError,changed,close}:{card:R;projectId:string;onError:(message:string)=>void;changed:()=>Promise<unknown>;close:()=>void}){
 const [editing,setEditing]=useState(!!card.editOnOpen),[title,setTitle]=useState(card.title),[content,setContent]=useState(card.content??'');
 const [chapters,setChapters]=useState<R[]>(card.chapters??[]),[summary,setSummary]=useState(card.unitSummary??'');
 const [tab,setTab]=useState<'chapters'|'summary'>('chapters'),[index,setIndex]=useState(0);
 const {busy,run}=useAction(onError);
 const isCollection=card.type==='chapter-collection';
 const chapter=chapters[index];
 const patch=(value:R)=>setChapters(current=>current.map((entry,n)=>n===index?{...entry,...value}:entry));
 const invalid=!title.trim()||isCollection&&(chapters.length!==15||chapters.some(item=>!item.title?.trim()||!item.content?.trim()));
 return <>
  <h2 className="gallery-detail-heading">{card.title}</h2>
  {editing?<><label>{t("卡片名称")}<input value={title} onChange={e=>setTitle(e.target.value)}/></label>
   {isCollection?<>
    <div className="resource-tabs" aria-label={t("章节卡编辑内容")}>
     <button type="button" aria-pressed={tab==='chapters'} onClick={()=>setTab('chapters')}>{t("章节设定")}</button>
     <button type="button" aria-pressed={tab==='summary'} onClick={()=>setTab('summary')}>{t("单元摘要")}</button>
    </div>
    {tab==='summary'?<label>{t("单元摘要")}<textarea rows={8} value={summary} onChange={e=>setSummary(e.target.value)}/></label>:chapter?<>
     <label>{t("选择章节设定")}<select value={index} onChange={e=>setIndex(Number(e.target.value))}>
      {chapters.map((entry,n)=><option key={entry.number} value={n}>{t("第 {0} 章",entry.number)} · {entry.title}</option>)}
     </select></label>
     <div className="actions"><Button disabled={index===0} onClick={()=>setIndex(index-1)}>{t("上一节设定")}</Button>
      <Button disabled={index===chapters.length-1} onClick={()=>setIndex(index+1)}>{t("下一节设定")}</Button></div>
     <label>{t("章节标题")}<input value={chapter.title??''} onChange={e=>patch({title:e.target.value})}/></label>
     <label>{t("章节设定正文")}<textarea rows={9} value={chapter.content??''} onChange={e=>patch({content:e.target.value})}/></label>
    </>:<p className="hint">{t("这张集合卡没有可编辑的章节，请在工坊补齐本单元。")}</p>}
   </>:<label>{t("资料正文")}<textarea rows={14} value={content} onChange={e=>setContent(e.target.value)}/></label>}
   {isCollection&&invalid&&<p className="hint">{t("请填写卡片名称和 15 章的标题与设定。")}</p>}
   <div className="actions"><Button disabled={busy||invalid} onClick={()=>void run(async()=>{
    await request('card.save',{projectId,cardId:card.id,expectedVersion:card.version,title,...(isCollection?{chapters,unitSummary:summary}:{content})});
    close();await changed();
   })}><Save size={16}/>{t("保存原卡")}</Button></div>
  </>:<><Button onClick={()=>setEditing(true)}>{t("编辑资料")}</Button><Markdown text={card.content??''}/></>}
 </>;
}

export function OutlinePanel({project,volume,onError,changed,remove}:VolumePageProps&{remove:(card:R)=>void}){
 const [selected,setSelected]=useState<R|null>(null);
 const detail=useRef<HTMLElement>(null);
 const {busy,run}=useAction(onError);
 useGalleryBack(!!selected,busy,()=>setSelected(null));
 const cards=(project.cards??[]) as R[];
 const [query,setQuery]=useState('');
 const [picked,setPicked]=useState(0);
 const [limits,setLimits]=useState<Record<string,number>>({});
 const term=React.useDeferredValue(query).trim().toLowerCase();
 const {groups,units}=React.useMemo(()=>{
  const global:R[]=[],outline:R[]=[],plans:R[]=[],chapters:R[]=[];
  const unitNumbers=new Set<number>();
  for(const card of cards){
   if(card.scope==='global'){
    if(!['character','world','unit-memory'].includes(card.type))global.push(card);
   }else if(card.volume===volume){
    if(card.type==='volume-outline')outline.push(card);
    else if(card.type==='unit'||card.type==='chapter-collection'){
     (card.type==='unit'?plans:chapters).push(card);
     if(Number.isSafeInteger(card.number)&&card.number>0)unitNumbers.add(card.number);
    }
   }
  }
  const groups=[['全书设定',global],['本卷大纲',outline],['单元规划',plans],['章节设定',chapters]] as const;
  return {groups,units:[...unitNumbers].sort((a,b)=>a-b)};
 },[cards,volume]);
 const unit=units.includes(picked)?picked:0;
 const results=React.useMemo(()=>groups.map(([name,items],index)=>{
  const pool=unit?(index<2?[]:items.filter(c=>c.number===unit)):items;
  if(!term)return {name,items:pool};
  const match=term.match(/^第?\s*(\d+)\s*单元$/);
  return {name,items:match?pool.filter(c=>c.number===Number(match[1])):searchCards(pool,term)};
 }),[groups,term,unit]);
 const open=(card:R,edit=false)=>void run(async()=>{
  const full=await request('card.read',{projectId:project.id,cardId:card.id});
  setSelected({...full,editOnOpen:edit});
 });
 useEffect(()=>{if(selected)detail.current?.scrollIntoView({block:'start'})},[selected?.id]);
 if(selected)return <section ref={detail} className="route-section gallery-detail">
  <button className="text-button" disabled={busy} onClick={()=>setSelected(null)}><ArrowLeft size={16}/>{t("返回大纲列表")}</button>
  <OutlineCardDetail key={selected.id} card={selected} projectId={project.id} onError={onError} changed={changed} close={()=>setSelected(null)}/>
 </section>;
 return <>
 {units.length>0&&<section className="plan-navigator" aria-label={t("当前卷规划")}>
  <div><small>{t("当前卷规划")}</small><h2>{unit?t('第 ')+((unit-1)*15+1)+'–'+unit*15+t(' 章'):t('已规划 ')+units.length+t(' 个单元')}</h2></div>
  <select aria-label={t("定位单元")} value={unit} onChange={e=>{setPicked(Number(e.target.value));setLimits({})}}>
   <option value={0}>{t("全部规划")}</option>
   {units.map(n=><option key={n} value={n}>{t("第 {0} 单元", n)}</option>)}
  </select>
 </section>}
 <label className="outline-search search"><Search size={18}/><input type="search" aria-label={t("搜索大纲")} placeholder={t("搜索设定、卷纲、单元或章设")} value={query} onChange={e=>{setQuery(e.target.value);setLimits({})}}/></label>
 {term&&!results.some(g=>g.items.length)&&<p role="status" className="gallery-empty">{t("没有匹配的大纲内容。")}</p>}
 {results.map(({name,items},index)=>(unit>0&&index<2)||term&&!items.length?null:<section className="route-section gallery-section outline-group" data-empty={!items.length} key={name} aria-label={name}>
  <div className="section-heading"><h2>{name}</h2><small>{items.length} {t("张")}</small></div>
  {items.length?<div className="gallery-grid">{items.slice(0,limits[name]??20).map(card=><GalleryCard key={card.id} title={card.title}
   icon={card.type==='chapter-collection'?NotebookPen:card.type==='unit'?Layers:MapIcon}
   label={card.type==='chapter-collection'?t("章设"):card.type==='unit'?t("单元"):t("设定")} summary={cardExcerpt(card.content)}
   meta={card.number?`第 ${card.number} 单元`:undefined} disabled={busy}
   open={()=>open(card)} edit={()=>open(card,true)} remove={()=>remove(card)}/>)}</div>:<p className="gallery-empty">{t("暂无")}{name}。</p>}
  {items.length>(limits[name]??20)&&<button className="button secondary gallery-more" onClick={()=>setLimits(prev=>({...prev,[name]:(prev[name]??20)+20}))}>{t("更多")}{name} {t("· 还剩")} {items.length-(limits[name]??20)} {t("张")}</button>}
 </section>)}</>;
}
export function MemoryPanel({project,volume,onError,changed,running,open,remove}:VolumePageProps&{
 running:boolean;open:(card:R,edit?:boolean)=>void;remove:(card:R)=>void;
}){
 const {busy,run}=useAction(onError);
 const count=(project.volumes?.find((v:R)=>v.id===volume)?.chapterCount??15)/15;
 const [limit,setLimit]=useState(12);
 const memories=React.useMemo(()=>new Map<number,R>((project.cards??[]).filter((card:R)=>card.type==='unit-memory'&&card.volume===volume).map((card:R)=>[card.number,card])),[project.cards,volume]);
 return <section id="unit-memories" className="route-section gallery-section" aria-label={t("单元记忆")}>
  <div className="section-heading"><h2>{t("单元记忆")}</h2><small>{memories.size} / {count} {t("已生成")}</small></div>
  <div className="gallery-grid">{Array.from({length:Math.min(count,limit)},(_,i)=>{
   const unit=i+1;
   const card=memories.get(unit);
   return <GalleryCard key={unit} title={card?.title??t("第 {0} 单元", unit)} icon={BookMarked}
    label={card?t("记忆"):t("待生成")} summary={cardExcerpt(card?.content)} meta={`第 ${i*15+1}–${unit*15} 章`}
    open={card?()=>open(card):undefined} edit={card?()=>open(card,true):undefined} remove={card?()=>remove(card):undefined}>
    <button type="button" className="text-button" disabled={busy||running} onClick={()=>void run(async()=>{
     await request('memory.generate',{projectId:project.id,volume,unit});await changed();
    })}>{card?t("更新记忆"):t("生成 / 重试记忆")}</button>
   </GalleryCard>;
  })}</div>
  {limit<count&&<button className="button secondary gallery-more" onClick={()=>setLimit(limit+12)}>{t("更多单元记忆 · 还剩")} {count-limit} {t("个")}</button>}
 </section>;
}
