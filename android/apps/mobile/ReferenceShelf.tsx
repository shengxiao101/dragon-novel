import {t} from '../../../shared/language.mjs'
import {useDeferredValue,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {Star,Globe2,Users,SlidersHorizontal,Search,X,Layers,BookMarked} from 'lucide-react';
import type {RecordValue as R} from './bridge';
import type {WorkDestination} from './NavigationDrawer';
import {cardExcerpt} from './GalleryCard';
import {stored,remember} from './studio';
import {searchCards} from './material-search';

const sections=[
 {id:'characters',icon:Users,label:'角色档案'},
 {id:'world',icon:Globe2,label:'世界与记忆'},
 {id:'presets',icon:SlidersHorizontal,label:'预设工坊'}
] as const;
const groups={
 all:{label:'全部',icon:Layers},character:{label:'角色',icon:Users},world:{label:'世界',icon:Globe2},
 'unit-memory':{label:'记忆',icon:BookMarked},outline:{label:'设定与大纲',icon:Layers}
};
type Group=keyof typeof groups;
function groupOf(card:R):Group{
 switch(card.type){
  case 'character':case 'world':case 'unit-memory':return card.type;
  default:return 'outline';
 }
}
function loadStars(key:string){
 try{
  const ids=JSON.parse(stored(key)??'[]');
  return new Set<string>(Array.isArray(ids)?ids.filter(id=>typeof id==='string'):[]);
 }catch{return new Set<string>()}
}
// Only format the visible part of a search match, even on long imported cards.
function matchText(text:string,query:string,excerpt=false){
 const offset=query?text.toLowerCase().indexOf(query.toLowerCase()):-1;
 if(offset<0)return excerpt?cardExcerpt(text.slice(0,240)):text;
 const start=Math.max(0,offset-(excerpt?10:7));
 const end=offset+query.length;
 return <>{start>0?'…':''}{text.slice(start,offset)}<mark>{text.slice(offset,end)}</mark>{text.slice(end,excerpt?end+100:undefined)}</>;
}
export function ReferenceShelf({projectId,cards,volume,navigate,open,close}:{
 projectId:string;
 cards:R[];volume:string;navigate:(id:WorkDestination)=>void;open:(card:R)=>void;close:()=>void;
}){
 const ref=useRef<HTMLDialogElement>(null);
 const body=useRef<HTMLDivElement>(null);
 const [search,setSearch]=useState(''),[group,setGroup]=useState<Group>('all'),[limit,setLimit]=useState(16);
 const key='dragon.reference.stars:'+projectId;
 const [stars,setStars]=useState(()=>loadStars(key));
 const toggleStar=(id:string)=>{
  const next=new Set(stars);
  if(next.has(id))next.delete(id);else next.add(id);
  setStars(next);remember(key,JSON.stringify([...next]));
 };
 const query=useDeferredValue(search.trim());
 const available=useMemo(()=>cards.filter(c=>!c.volume||c.volume===volume||c.scope==='global'),[cards,volume]);
 const category=useMemo(()=>group==='all'?available:available.filter(c=>groupOf(c)===group),[available,group]);
 const results=useMemo(()=>{
  const matched=searchCards(category,query);
  if(!stars.size)return matched;
  const first:R[]=[],others:R[]=[];
  for(const card of matched)(stars.has(card.id)?first:others).push(card);
  return first.concat(others);
 },[category,query,stars]);
 const rows=useMemo(()=>results.slice(0,limit).map(card=>{
  const group=groupOf(card);
  const {label,icon:Icon}=groups[group];
  const pinned=stars.has(card.id);
  return <div key={card.id} className="reference-row" data-pinned={pinned}>
   <button className="reference-result" onClick={()=>open(card)}>
    <span className="reference-symbol" data-group={group}>{group==='character'&&card.title?<b aria-hidden="true">{String.fromCodePoint(String(card.title).codePointAt(0)??0)}</b>:<Icon size={18}/>}</span>
    <span className="reference-copy"><strong>{matchText(card.title??'',query)}</strong>
     <small>{matchText(card.content??'',query,true)||label}</small></span>
   </button>
   <button type="button" className="icon reference-star" aria-label={t('置顶 ')+card.title} aria-pressed={pinned} onClick={()=>toggleStar(card.id)}>
    <Star aria-hidden="true" size={18} fill={pinned?'currentColor':'none'}/>
   </button>
  </div>;
 }),[results,limit,stars,open,query]);
 useLayoutEffect(()=>{
  const dialog=ref.current!;
  dialog.showModal();
  return ()=>dialog.close();
 },[]);
 useLayoutEffect(()=>{if(body.current)body.current.scrollTop=0},[query,group]);
 return <dialog ref={ref} aria-labelledby="reference-title" className="reference-dialog"
  onCancel={e=>{e.preventDefault();close()}} onClick={e=>{if(e.target===e.currentTarget)close()}}>
  <section className="reference-panel">
   <header><div><h2 id="reference-title">{t("作品资料")}</h2><small>{query||group!=='all'?t('匹配 ')+results.length+' / '+available.length+t(' 张'):t('全书与本卷 · ')+available.length+t(' 张 · 点星标置顶')}</small></div>
    <button className="icon" aria-label={t("关闭作品资料")} onClick={close}><X size={20}/></button>
   </header>
   <nav aria-label={t("资料页面")}>{sections.map(({id,icon:Icon,label})=><button key={id} onClick={()=>navigate(id)}><Icon size={21}/>{t(label)}</button>)}</nav>
   <div className="search"><Search size={18}/><input type="search" aria-label={t("搜索作品资料")} placeholder={t("搜索角色、世界、记忆和大纲")} value={search} onChange={e=>{setSearch(e.target.value);setLimit(16)}}/></div>
   <div className="reference-groups" role="group" aria-label={t("资料类别")}>
    {(Object.keys(groups) as Group[]).map(id=><button key={id} aria-pressed={group===id} onClick={()=>{setGroup(id);setLimit(16)}}>{groups[id].label}</button>)}
   </div>
   <div className="reference-results" ref={body} aria-busy={query!==search.trim()}>
    {rows}
    {!results.length&&<p className="empty compact" role="status">{available.length?t("没有匹配的资料，试试其他类别或关键词。"):t("采纳后，角色和设定会显示在这里。")}</p>}
    {limit<results.length&&<button className="button secondary gallery-more" onClick={()=>setLimit(n=>n+16)}>{t("查看更多 · 还剩")} {results.length-limit} {t("张")}</button>}
   </div>
  </section>
 </dialog>;
}
