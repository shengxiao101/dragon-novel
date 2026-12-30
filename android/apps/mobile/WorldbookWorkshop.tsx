import {t} from '../../../shared/language.mjs'
import {ResourceSnippet} from './ResourceSnippet';
import {useEffect,useMemo,useRef,useState} from 'react';
import {ArrowLeft,Download,FileJson,Globe2,Link2,List,Save,Upload} from 'lucide-react';
import {patchWorldbookEntry,worldbookEntries,worldbookEntryValue} from '../../vendor/shared/apps/renderer/worldbook-editing.mjs';
import {chooseFile,request,saveFile,type RecordValue as R} from './bridge';
import {GalleryCard,useGalleryBack} from './GalleryCard';
import {PagedPreview,ResourceFields} from './ResourceFields';
import {readResourceText,saveResourceText} from './resource-transfer';
import './preset-workshop.css';

const formatNames:Record<string,string>={world_json:'酒馆世界书',world_info:'酒馆世界书',world_json_array:'酒馆世界书',novelai_lorebook:'NovelAI',native_story_bible:'龙娘设定集',character_book_v2:'角色卡内嵌',character_book_legacy:'角色卡内嵌'};
const parse=(text:string)=>JSON.parse(text.replace(/^\uFEFF/,''));
const sourceFormat=(item:R)=>!item.sourceFormat||item.sourceFormat==='world_info'?'world_json':item.sourceFormat;
const title=(item:R)=>String(item.sourceName??item.name??'世界书');
const words=(value:unknown)=>Array.isArray(value)?value.join(' · '):'';
const rowName=(row:R)=>String(worldbookEntryValue(row,'comment')||'词条 '+row.uid);
const keys=(row:R)=>words(worldbookEntryValue(row,'key'));
const disabled=(row:R)=>worldbookEntryValue(row,'disable')===true;
function parseSaved(text:string){try{return parse(text)}catch{return null}}

export function WorldbookWorkshop({projectId,changed,onError}:{projectId:string;changed:()=>Promise<unknown>;onError:(error:string)=>void}){
 const [items,setItems]=useState<R[]|null>(null),[query,setQuery]=useState(''),[filter,setFilter]=useState('all');
 const [editor,setEditor]=useState<{item:R;text:string;edit:boolean;document:R|null}|null>(null);
 const [operation,setOperation]=useState(''),[loadError,setLoadError]=useState('');
 const busy=!!operation;
 const load=async()=>setItems((await request('worldbooks.list',{projectId,summaryOnly:true})).items??[]);
 useEffect(()=>{
  let active=true;
  void request('worldbooks.list',{projectId,summaryOnly:true}).then(data=>{if(active){setItems(data.items??[]);setLoadError('')}})
   .catch(error=>{if(active)setLoadError(error.message)});
  return()=>{active=false};
 },[projectId]);
 const act=async(label:string,action:()=>Promise<unknown>)=>{
  if(busy)return;
  setOperation(label);
  try{await action()}catch(error){onError((error as Error).message)}finally{setOperation('')}
 };
 const reload=async()=>{await load();await changed()};
 const open=(summary:R,edit=false)=>void act('正在读取世界书…',async()=>{
  const key={projectId,bookId:summary.bookId};
  const loaded=await readResourceText('worldbooks',key);
  const item={...summary,...loaded.item};
  const document=parseSaved(loaded.text);
  const view=worldbookEntries(document,sourceFormat(item));
  if(!view.supported&&item.entryCount>0){
   const entries=await readResourceText('worldbooks',{...key,part:'entries'});
   if(entries.item.revision!==item.revision)throw Error('世界书已更新，请重新打开');
   item.entries=JSON.parse(entries.text);
  }
  setEditor({item,text:loaded.text,edit,document});
 });
 const [libraryLimit,setLibraryLimit]=useState(24);
 const shown=items?.filter(item=>(filter==='all'||(filter==='bound')===!!item.bound)&&title(item).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))??[];
 return <section id="worldbooks" className="resource-page route-section worldbook-workshop" aria-label={t("世界书")}>
  <div className="preset-library-header"><div><h2>{t("世界书")}</h2>{items&&<small>{items.length} {t("份 ·")} {items.filter(item=>item.bound).length} {t("份已绑定")}</small>}</div>
   <button className="button" disabled={busy} onClick={()=>void act('正在导入世界书…',async()=>{
    const file=await chooseFile('json');if(!file)return;
    await request('worldbooks.import',{projectId,...file,summaryOnly:true});await reload();
   })}><Upload size={16}/>{t("导入 JSON")}</button>
  </div>
  {operation&&<p className="hint" role="status">{operation}</p>}
  {loadError&&!items&&<p role="alert" className="hint">{loadError} <button className="text-button" onClick={()=>void act('正在读取世界书…',load)}>{t("重新加载")}</button></p>}
  {!loadError&&!items&&<p className="hint" role="status">{t("正在读取世界书…")}</p>}
  {!!items?.length&&<div className="preset-binding">
   <div className="preset-tabbar" aria-label={t("世界书绑定筛选")}>
    {[['all','全部'],['bound','已绑定'],['unbound','未绑定']].map(([id,label])=><button key={id} aria-pressed={id===filter} onClick={()=>{setFilter(id);setLibraryLimit(24)}}>{t(label)}</button>)}
   </div>
   {items.length>1&&<label className="preset-search">{t("查找世界书")}<input type="search" placeholder={t("世界书名称")} value={query} onChange={e=>{setQuery(e.target.value);setLibraryLimit(24)}}/></label>}
  </div>}
  {items&&(shown.length?<div className="gallery-grid">{shown.slice(0,libraryLimit).map(item=><GalleryCard key={item.bookId} title={title(item)} icon={Globe2}
   label={item.rawOnly?t("仅存档"):item.bound?t("已绑定"):formatNames[item.sourceFormat]??t("世界书")}
   summary={item.entryCount+' 条词条'} meta={'版本 '+item.revision} disabled={busy} open={()=>open(item)} edit={()=>open(item,true)}
   remove={()=>void act('正在删除世界书…',async()=>{
    if(!window.confirm(t('删除「')+title(item)+t('」及其绑定？')))return;
    await request('worldbooks.delete',{projectId,bookId:item.bookId,expectedRevision:item.revision});await reload();
   })}>
    {(!item.rawOnly||item.bound)&&<button className="text-button" disabled={busy} onClick={()=>void act('正在更新绑定…',async()=>{
     await request('worldbooks.bind',{projectId,bookId:item.bookId,enabled:!item.bound});await reload();
    })}><Link2 size={16}/>{item.bound?t("取消绑定"):t("绑定到本作")}</button>}
   </GalleryCard>)}</div>:<p className="gallery-empty">{items.length?t("没有匹配的世界书。"):t("导入世界书后，可为本作绑定并按关键词激活词条。")}</p>)}
  {shown.length>libraryLimit&&<button className="button secondary gallery-more" onClick={()=>setLibraryLimit(n=>n+24)}>{t("更多世界书 · 还剩")} {shown.length-libraryLimit} {t("份")}</button>}
  {editor&&<WorldbookEditor key={editor.item.bookId} initial={editor} close={()=>setEditor(null)}
   exportOriginal={async()=>{await saveFile(await request('worldbooks.export',{projectId,bookId:editor.item.bookId}))}}
   save={async(item,name,text)=>{
    const result=await saveResourceText('worldbooks',{projectId,name,bookId:item.bookId,expectedRevision:item.revision},text);
    await reload().catch(error=>onError(error.message));
    const updated={...item,...result.item};
    if(!result.unchanged&&!worldbookEntries(parseSaved(text),sourceFormat(updated)).supported){
     delete updated.entries;
     if(updated.entryCount>0){
      try{
       const entries=await readResourceText('worldbooks',{projectId,bookId:item.bookId,part:'entries'});
       if(entries.item.revision===updated.revision)updated.entries=JSON.parse(entries.text);
      }catch(error){onError((error as Error).message)}
     }
    }
    return updated;
   }}/>}
 </section>;
}

function WorldbookEditor({initial,close,save,exportOriginal}:{
 initial:{item:R;text:string;edit:boolean;document:R|null};close:()=>void;save:(item:R,name:string,text:string)=>Promise<R>;exportOriginal:()=>Promise<void>;
}){
 const [item,setItem]=useState(initial.item),[original,setOriginal]=useState(initial.text);
 const [name,setName]=useState(title(initial.item)),[document,setDocument]=useState(initial.document);
 const [raw,setRaw]=useState<string|null>(null),[editing,setEditing]=useState(initial.edit),[editJson,setEditJson]=useState(false);
 const [tab,setTab]=useState<'entries'|'json'>('entries'),[selected,setSelected]=useState<string|null>(null);
 const [query,setQuery]=useState(''),[filter,setFilter]=useState('all'),[limit,setLimit]=useState(24);
 const [contentDirty,setContentDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const dirty=contentDirty||name.trim()!==title(item);
 const dialog=useRef<HTMLDialogElement>(null),body=useRef<HTMLDivElement>(null),listScroll=useRef(0);
 const format=sourceFormat(item);
 const view=useMemo(()=>worldbookEntries(document,format),[document,format]);
 const rows:R[]=useMemo(()=>view.supported?view.rows:(item.entries??[]).map((entry:R,index:number)=>({raw:entry,key:String(index),uid:entry.uid??index})),[view,item.entries]);
 const term=query.trim().toLocaleLowerCase();
 const filtered=useMemo(()=>filter==='all'&&!term?rows:rows.filter(row=>
  (filter==='all'||(filter==='disabled')===disabled(row))&&
  (!term||[rowName(row),row.uid,keys(row),words(worldbookEntryValue(row,'keysecondary'))].join(' ').toLocaleLowerCase().includes(term))
 ),[rows,filter,term]);
 const enabledCount=useMemo(()=>rows.reduce((count,row)=>count+Number(!disabled(row)),0),[rows]);
 const active=rows.find(row=>row.key===selected);
 const index=filtered.findIndex(row=>row.key===selected);
 const select=(id:string|null)=>setSelected(id);
 const locked=!!(active&&(item.protectedIds?.includes(String(active.uid))||active.raw.derived||active.raw._plugin?.derived));
 const closeEditor=()=>{if(!busy&&(!dirty||window.confirm(t('放弃尚未保存的世界书修改？'))))close()};
 const back=()=>{if(tab==='entries'&&selected){select(null);return}closeEditor()};
 useGalleryBack(true,busy,back);
 useEffect(()=>{const modal=dialog.current;modal?.showModal();return()=>modal?.close()},[]);
 useEffect(()=>{if(body.current)body.current.scrollTop=tab==='entries'&&!selected?listScroll.current:0},[tab,selected]);
 const text=()=>raw??(contentDirty&&document!=null?JSON.stringify(document):original);
 const changeTab=(next:'entries'|'json')=>{
  if(next==='entries'&&raw!=null){
   try{setDocument(parse(raw));setError('')}catch{setError(t('JSON 格式有误，请修正后切换。'));return}
  }
  setTab(next);setError('');
 };
 const patch=(field:string,value:unknown)=>{
  setDocument(patchWorldbookEntry(document,format,selected,field,value));
  setRaw(null);setContentDirty(true);
 };
 const commit=async()=>{
  if(busy||!dirty||!name.trim())return;
  setBusy(true);setError('');
  try{
   const nextText=text(),nextDocument=parse(nextText),updated=await save(item,name.trim(),nextText);
   setItem(updated);setOriginal(nextText);setDocument(nextDocument);setRaw(null);setContentDirty(false);
  }catch(error){setError((error as Error).message)}finally{setBusy(false)}
 };
 return <dialog ref={dialog} className="preset-editor-dialog worldbook-editor" aria-label={t("世界书详情")} onCancel={event=>{event.preventDefault();if(!busy)back()}}>
  <div className="preset-editor-shell">
   <header className="preset-editor-header">
    <button className="icon" aria-label={t("返回世界书列表")} disabled={busy} onClick={closeEditor}><ArrowLeft size={21}/></button>
    <div><h2>{title(item)}</h2><small>{t("版本")} {item.revision} · {item.entryCount} {t("条")}{dirty?t(" · 尚未保存"):''}</small></div>
    {editing?<button className="button" disabled={!dirty||busy||!name.trim()} onClick={()=>void commit()}><Save size={16}/>{busy?t("保存中…"):t("保存世界书")}</button>
     :<button className="button secondary" disabled={busy} onClick={()=>setEditing(true)}>{t("编辑世界书")}</button>}
   </header>
   <div className="preset-tabbar" aria-label={t("世界书内容")}>
    <button aria-pressed={tab==='entries'} disabled={busy} onClick={()=>changeTab('entries')}><List size={16}/>{t("词条")}</button>
    <button aria-pressed={tab==='json'} disabled={busy} onClick={()=>changeTab('json')}><FileJson size={16}/>{t("完整 JSON")}</button>
   </div>
   {error&&<p role="alert" className="preset-editor-error">{error}</p>}
   <div className="preset-editor-body" ref={body}>
    {tab==='entries'&&(active?<div className="worldbook-entry">
     <div className="preset-detail-controls">
      <button className="text-button" onClick={()=>select(null)}><ArrowLeft size={16}/>{t("返回词条")}</button>
      <button className="text-button" disabled={index<=0} onClick={()=>select(filtered[index-1].key)}>{t("上一条")}</button>
      <button className="text-button" disabled={index<0||index>=filtered.length-1} onClick={()=>select(filtered[index+1].key)}>{t("下一条")}</button>
     </div>
     <h3 className="preset-active-name">{rowName(active)}</h3>
     {editing&&view.supported?<fieldset disabled={busy} className="worldbook-fieldset"><ResourceFields key={active.key} active={active} locked={locked} patch={patch}/></fieldset>:
      <>{keys(active)&&<p className="hint">{keys(active)}</p>}<PagedPreview key={active.key} label={t("词条内容")} text={String(worldbookEntryValue(active,'content')??'')}/></>}
    </div>:<>
     {item.rawOnly&&<p className="hint">{item.conversionGap||item.importProjectionError||t("这份世界书可在完整 JSON 中查看原件。")}</p>}
     <label className="preset-search">{t("搜索世界书词条")}<input type="search" placeholder={t("名称或关键词")} value={query} onChange={event=>{setQuery(event.target.value);setLimit(24)}}/></label>
     <div className="preset-list-header"><small>{term||filter!=='all'?filtered.length+' / ':''}{rows.length} {t("条 ·")} {enabledCount} {t("条启用")}</small>
      <select aria-label={t("筛选世界书词条")} value={filter} onChange={event=>{setFilter(event.target.value);setLimit(24)}}>
       <option value="all">{t("全部")}</option><option value="enabled">{t("已启用")}</option><option value="disabled">{t("未启用")}</option>
      </select>
     </div>
     <div className="preset-prompt-list">{filtered.slice(0,limit).map(row=><button className="preset-prompt-row worldbook-entry-row" data-enabled={!disabled(row)} key={row.key}
      onClick={()=>{listScroll.current=body.current?.scrollTop??0;select(row.key)}}>
      <span className="preset-prompt-open"><strong>{rowName(row)}</strong>{keys(row)&&<small>{keys(row)}</small>}<ResourceSnippet text={worldbookEntryValue(row,'content')}/></span>
      <span className="gallery-label">{disabled(row)?t("未启用"):worldbookEntryValue(row,'constant')?t("常驻"):t("已启用")}</span>
     </button>)}</div>
     {!filtered.length&&<p className="hint">{rows.length?t("没有匹配的词条。"):t("暂无可查看的词条。")}</p>}
     {limit<filtered.length&&<button className="button secondary preset-more" onClick={()=>setLimit(limit+24)}>{t("再显示")} {Math.min(24,filtered.length-limit)} {t("条")}</button>}
    </>)}
    {tab==='json'&&<>
     <div className="actions">
      <button className="button secondary" disabled={busy} onClick={async()=>{
       setBusy(true);setError('');try{await exportOriginal()}catch(error){setError((error as Error).message)}finally{setBusy(false)}
      }}><Download size={16}/>{t("导出已保存 JSON")}</button>
      {!editJson&&<button className="button secondary" disabled={busy} onClick={()=>{setEditing(true);setEditJson(true)}}>{t("编辑 JSON")}</button>}
     </div>
     {editing&&<label>{t("来源名称")}<input disabled={busy} value={name} onChange={event=>setName(event.target.value)}/></label>}
     {editJson?<label>{t("世界书 JSON")}<textarea rows={16} className="json-editor" spellCheck={false} disabled={busy} value={text()} onChange={event=>{
      setRaw(event.target.value);setContentDirty(true);setError('');
     }}/></label>:<PagedPreview key={item.revision} label={t("完整 JSON")} text={text()}/>}
    </>}
   </div>
  </div>
 </dialog>;
}
