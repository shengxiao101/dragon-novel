import {t} from '../../../shared/language.mjs'
import {lastChapter,useChoice} from "./studio";
import {LayoutGrid,List,ArrowDownAZ, Bookmark, History, BookOpen, ChevronRight, Library, Plus, Search, Upload, X} from 'lucide-react';
import type {RecordValue as R} from './bridge';
import {useDeferredValue,useMemo,useState} from 'react';
import {useCardActions} from './CardActions';

const dateLabel=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric'});
function jacket(work:R){
 const genre=String(work.genre??'');
 if(/仙侠|武侠|玄幻|修真/.test(genre))return 1;
 if(/言情|古风|爱情|古代/.test(genre))return 2;
 if(/科幻|星际|未来/.test(genre))return 3;
 if(/西方|西幻|魔幻/.test(genre))return 4;
 if(/都市|悬疑|犯罪/.test(genre))return 5;
 if(/奇幻|推理/.test(genre))return 0;
 return [...String(work.id)].reduce((sum,letter)=>sum+letter.codePointAt(0)!,0)%6;
}
function updated(value:string){
  const date=Date.parse(value);
  return Number.isFinite(date)?dateLabel.format(date):'';
}

export function Bookshelf({works, loading, loadError, retry, selection, search, setSearch, open, resume, edit, remove, create, importBook}: {
  works: R[]; loading: boolean; loadError: string; retry: () => void; selection?: string; search: string; setSearch: (value: string) => void;
  open: (work: R) => void; resume: (work:R,volume:string)=>void; edit: (work: R) => void; remove: (work: R) => void; create: () => void; importBook: () => void;
}) {
  const {bind} = useCardActions();
  const query = useDeferredValue(search).trim().toLocaleLowerCase();
  const [view,setView]=useChoice('dragon.shelf.layout',['rows','covers']);
  const [order,setOrder]=useChoice('dragon.shelf.order',['recent','title']);
  const last=useMemo(lastChapter,[]);
  const recent=last&&works.find(work=>work.id===last.projectId);
  const volumeNumber=last?.volume.match(/^volume-([0-9]+)$/)?.[1];
  const chapterTotal=last&&last.count&&Number.isSafeInteger(last.count)&&last.count>=last.number?last.count:null;
  const sorted=useMemo(()=>{
    if(order==='title'){
      const compare=new Intl.Collator('zh-CN',{numeric:true}).compare;
      return [...works].sort((a,b)=>compare(a.title,b.title));
    }
    return [...works].sort((a,b)=>String(b.updatedAt??'').localeCompare(String(a.updatedAt??'')));
  },[works,order]);
  const [category,setCategory]=useState('');
  const genres=useMemo(()=>Array.from(new Set(works.map(work=>String(work.genre||'未分类')))),[works]);
  const selected=genres.length>1&&genres.includes(category)?category:'';
  const inGenre=useMemo(()=>selected?sorted.filter(work=>(work.genre||'未分类')===selected):sorted,[sorted,selected]);
  const matches=useMemo(()=>query?inGenre.filter(work=>[work.title,work.idea,work.genre].some(field=>field?.toLocaleLowerCase().includes(query))):inGenre,[inGenre,query]);
  const [limit,setLimit]=useState(30);

  return <>
    <section className="shelf-hero" aria-labelledby="shelf-title">
      <div className="shelf-intro">
        <span aria-hidden="true" className="bookplate">STORY LIBRARY</span>
        <h1 id="shelf-title">{t("我的书架")}</h1>
        <p>{t("故事的下一页，我们一起写。")}</p>
        <button className="button" onClick={create}><Plus size={18}/>{t("开启新故事")}</button>
      </div>
      <div className="shelf-portrait" aria-hidden="true"><img src="./dragon-muse.webp" alt=""/></div>
    </section>

    {!selection&&!search&&recent&&last&&<button className="resume-writing" aria-label={t("继续写作")} onClick={()=>resume(recent,last.volume)}>
      <span className="resume-mark"><Bookmark size={22}/></span>
      <span><small>{t("继续写作")}</small><strong>{recent.title}</strong></span>
      <span className="resume-position">{volumeNumber&&<small>{t("第 {0} 卷", Number(volumeNumber))}</small>}{t("第")} {last.number}{chapterTotal?' / '+chapterTotal:''} {t("章")}</span><ChevronRight size={17}/>
      {chapterTotal&&<progress aria-label={t("上次打开的章节位置")} value={last.number} max={chapterTotal}/>}
    </button>}
    {selection && <p className="shelf-selection" role="status">{t("选择一本作品，进入")}{selection}。</p>}
    <section aria-labelledby="books-title" data-shelf={view}>
      <div className="section-heading shelf-heading">
        <h2 id="books-title">{t("我的作品")} <small className="shelf-count">{query||selected?matches.length+' / ':''}{works.length} {t("部")}</small></h2>
        {works.length>1&&<button className="text-button shelf-sort" aria-label={t("按书名排序")} aria-pressed={order==='title'} onClick={()=>setOrder(order==='title'?'recent':'title')}>
          {order==='title'?<ArrowDownAZ size={17}/>:<History size={17}/>}{order==='title'?t("书名"):t("最近")}
        </button>}
        <button className="text-button" onClick={importBook}><Upload size={17}/>{t("导入 ZIP")}</button>
      </div>
      <div className="shelf-finder"><div className="search">
        <Search size={19} aria-hidden="true"/>
        <input aria-label={t("搜索作品")} placeholder={t("按书名或设定搜索")} value={search} onChange={event => {setSearch(event.target.value);setLimit(30)}}/>
        {search && <button className="icon" aria-label={t("清空搜索")} onClick={() => {setSearch('');setLimit(30)}}><X size={17}/></button>}
      </div>
      <button className="icon shelf-layout" aria-label={view==='rows'?t("封面书架"):t("列表书架")} onClick={()=>setView(view==='rows'?'covers':'rows')}>
       {view==='rows'?<LayoutGrid size={19}/>:<List size={20}/>}
      </button></div>
      {genres.length>1&&<div role="group" className="shelf-genres" aria-label={t("按题材筛选")}>
        {['',...genres].map(genre=><button key={genre} type="button" aria-pressed={selected===genre} title={genre||t("全部")}
         onClick={e=>{
          setCategory(genre===selected?'':genre);setLimit(30);
          e.currentTarget.scrollIntoView({block:'nearest',inline:'nearest'});
         }}>{genre||t("全部")}</button>)}
      </div>}
      {loading ? <p className="empty compact" role="status">{t("正在读取书架…")}</p> : loadError ? <div className="empty shelf-empty" role="alert">
        <h3>{t("暂时无法读取书架")}</h3>
        <p>{loadError}</p>
        <button className="button" onClick={retry}>{t("重新读取书架")}</button>
      </div> : matches.length ? <div className="books">
        {matches.slice(0,limit).map(work => <button className="book-card" key={work.id} {...bind({title:work.title,edit:()=>edit(work),remove:()=>remove(work)})} onClick={() => open(work)}>
          <span className={`cover cover-${jacket(work)}`} aria-hidden="true">
            <span className="cover-star">✧</span><b>{work.title}</b>
          </span>
          <span className="book-info"><strong>{work.title}</strong>
            {view==='rows'&&work.idea&&<span className="book-idea">{work.idea}</span>}
            <small className="book-meta"><BookOpen size={14} aria-hidden="true"/>{work.volumeCount ?? work.volumes?.length ?? 1} {t("卷")}
             {work.genre && work.genre !== '未分类' && <span className="book-genre">{work.genre}</span>}
             {view==='rows'&&work.updatedAt&&<time>{updated(work.updatedAt)}</time>}</small>
          </span>
          <ChevronRight className="row-arrow" size={17} aria-hidden="true"/>
        </button>)}
        {limit<matches.length&&<button className="button secondary gallery-more" onClick={()=>setLimit(limit+30)}>{t("再显示")} {Math.min(30,matches.length-limit)} {t("部")}</button>}
      </div> : <div className="empty shelf-empty">
        {query ? <Search size={25}/> : <Library size={25}/>}
        <h3>{query ? t("没有找到符合条件的作品") : t("书架上还没有作品")}</h3>
        <p>{query ? t("试试其他书名或设定关键词。") : t("创建新故事，或导入 PC 端的作品备份。")}</p>
      </div>}
    </section>
  </>;
}
