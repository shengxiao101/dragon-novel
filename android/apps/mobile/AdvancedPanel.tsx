import {t} from '../../../shared/language.mjs'
import {ParentPicker} from './WorkspaceActions';
import {CandidateEditor,ReviewReport,characterFields} from './CandidateTools';
import {searchCards} from './material-search';
import {Button,useAction} from './PanelControls';
import {OutlineCardDetail} from './VolumePanels';
import {useCardActions} from './CardActions';
import {GalleryCard,cardExcerpt,useGalleryBack} from './GalleryCard';
import {Markdown} from './ReadMarkdown';
import type {OpenWorkshopCandidate} from './WorkshopCandidates';
import React,{useEffect,useRef,useState} from 'react';
import {Plus,X,Upload,Download,Save,Trash2,Sparkles,ArrowLeft,Globe2,Users} from 'lucide-react';
import {request,chooseFile,saveFile,exportText,imageUrl,type RecordValue as R} from './bridge';
const PromptAuditDialog=React.lazy(()=>import('./PromptAudit').then(m=>({default:m.PromptAuditDialog})));
type Props={kind:string;target?:R;book:R|null;workspace:R|null;volume:string;close:()=>void;changed:()=>Promise<unknown>;imported:(work:R)=>void;onError:(message:string)=>void;openWorkshopCandidate:OpenWorkshopCandidate};
function JsonEditor({label,value,onChange,rows=12}:{label:string;value:string;onChange:(s:string)=>void;rows?:number}){return <label>{t(label)}<textarea className="json-editor" rows={rows} value={value} spellCheck={false} onChange={e=>onChange(e.target.value)}/></label>}
function Check({label,value,onChange}:{label:string;value:boolean;onChange:(v:boolean)=>void}){return <label className="check-row"><input type="checkbox" checked={value} onChange={e=>onChange(e.target.checked)}/><span>{t(label)}</span></label>}
const titles:Record<string,string>={book:'作品与备份','book-edit':'编辑作品','book-delete':'删除作品','card-delete':'确认删除资料',import:'导入完整作品',materials:'资料库管理',candidate:'候选与检查报告','candidate-view':'候选详情',character:'完整人物资料',card:'资料与世界树',outline:'卷与章节规划','outline-card':'大纲资料',audit:'提示词审计',comfy:'ComfyUI 与立绘',portrait:'角色立绘',preferences:'通用创作偏好'};

export function CharacterSources({projectId,volume,cards,onError,changed}:{projectId:string;volume:string;cards:R[];onError:(message:string)=>void;changed:()=>Promise<unknown>}){
 const [sources,setSources]=useState<R[]|null>(null),[failed,setFailed]=useState(false);
 const [revision,reload]=useState(0);
 const {run}=useAction(onError);
 useEffect(()=>{let active=true;setFailed(false);void request('sources.list',{projectId}).then(value=>{if(active)setSources(value.sources??[])}).catch(e=>{if(active){setFailed(true);onError(e.message)}});return()=>{active=false}},[projectId,revision,onError]);
 const refresh=async()=>{const next=await request('sources.list',{projectId});setSources(next.sources??[]);await changed()};
 return <section id="sources" className="resource-page route-section" aria-label={t("角色来源")}>
  <div className="section-heading"><h2>{t("角色来源")}</h2></div>
  {sources?<DataPanel project={{id:projectId,sources,cards}} volume={volume} onError={onError} changed={refresh}/>:failed?<Button onClick={()=>void run(async()=>reload(n=>n+1))}>{t("重新加载")}</Button>:<p className="hint" role="status">{t("正在加载角色来源…")}</p>}
 </section>;
}
export function AdvancedPanel(props:Props){const {kind,target,book,workspace,volume,close,changed,imported,onError}=props;const [bookDetails,setBookDetails]=useState<R|null>(null);
 const needsBookDetails=!!book&&kind.startsWith('book')&&!workspace;
 useEffect(()=>{
  if(!book||!needsBookDetails)return;
  let alive=true;
  void request('library.read',{projectId:book.id,coreOnly:true}).then(value=>{if(alive)setBookDetails(value)})
   .catch(e=>{if(alive)onError(e.message)});
  return()=>{alive=false};
 },[book?.id,needsBookDetails,onError]);
 const project=workspace?.project??bookDetails??book??{};
 const refresh=changed;const common={project,volume,onError,changed:refresh};
 if(kind==='audit')return <PromptAuditDialog projectId={project.id} initialJob={target?.id} close={close}/>;
 return <div className="scrim"><section className="sheet" role="dialog" aria-modal="true" aria-label={t(titles[kind]??'创作工具')}><header><h2>{t(titles[kind]??'创作工具')}</h2><button className="icon" aria-label={t("关闭工具")} onClick={close}><X/></button></header><div className="sheet-body">
  {kind==='book'&&<BookPanel {...common} close={close} afterDelete={changed}/>}
  {(kind==='book-edit'||kind==='book-delete')&&(project.version?<BookPanel key={project.id} {...common} close={close} afterDelete={changed} mode={kind==='book-edit'?'info':'delete'}/>:<p className="hint" role="status">{t("正在读取作品信息…")}</p>)}
  {kind==='card-delete'&&<FormalCardDeletion {...common} card={target!} close={close} initial={target!.deletion}/>}
  {kind==='import'&&<ImportPanel onError={onError} imported={imported} close={close}/>}
  {kind==='candidate'&&<CandidatePanel {...common} initial={target!}/>}
  {kind==='candidate-view'&&target&&<section className="gallery-detail">
   <div className="section-heading"><h3 className="gallery-detail-heading">{target.title}</h3><span className="badge">{t("待采纳")}</span></div>
   <div className="actions">
    <Button onClick={()=>props.openWorkshopCandidate(target.jobId,target,'edit')}>{t("编辑候选")}</Button>
    <button type="button" className="button secondary" onClick={()=>props.openWorkshopCandidate(target.jobId)}>{t("管理候选")}</button>
   </div>
   <Markdown text={target.content}/>
  </section>}
  {(kind==='card'||kind==='character')&&<MaterialDetail {...common} character={kind==='character'} card={target!} close={close}/>} 
  {kind==='outline-card'&&<OutlineCardDetail key={target!.id} card={target!} projectId={project.id} onError={onError} changed={refresh} close={close}/>}
  {kind==='comfy'&&<ComfyPanel onError={onError}/>}
  {kind==='portrait'&&<React.Suspense fallback={<p className="hint">{t("正在打开角色立绘…")}</p>}><PortraitPanel key={target!.id} {...common} card={target!} jobs={workspace?.jobs??[]}/></React.Suspense>}
  {kind==='preferences'&&<Preferences onError={onError}/>}
 </div></section></div>;
}
function ImportPanel({onError,imported,close}:any){const {busy,run}=useAction(onError);return <><p className="hint">{t("选择龙娘代写导出的 ZIP。校验成功后创建作品副本，模型密钥需要在手机重新设置。")}</p><Button disabled={busy} onClick={()=>void run(async()=>{const file=await chooseFile('archive');if(!file)return;const result=await request('archive.import',{...file,summaryOnly:true});imported(result.work);close()})}><Upload size={17}/>{busy?t("正在校验并导入"):t("选择作品 ZIP")}</Button></>}
function BookPanel({project,volume,onError,changed,close,mode,afterDelete}:any){const {busy,run}=useAction(onError);const [title,setTitle]=useState(project.title??''),[idea,setIdea]=useState(project.idea??''),[genre,setGenre]=useState(project.genre??'未分类');const [confirm,setConfirm]=useState(''),[includeDrafts,setIncludeDrafts]=useState(false);const [range,setRange]=useState<R|null>(null),[start,setStart]=useState(1),[end,setEnd]=useState(15);
 useEffect(()=>{setTitle(project.title??'');setIdea(project.idea??'');setGenre(project.genre??'未分类')},[project.version]);
 return <>{mode!=='delete'&&<><label>{t("作品名称")}<input value={title} maxLength={80} onChange={e=>setTitle(e.target.value)}/></label><label>{t("题材")}<input value={genre} maxLength={80} onChange={e=>setGenre(e.target.value)}/></label><label>{t("创作起点")}<textarea rows={5} value={idea} onChange={e=>setIdea(e.target.value)}/></label><Button disabled={busy} onClick={()=>void run(async()=>{await request('library.update',{projectId:project.id,title,idea,genre,expectedVersion:project.version,summaryOnly:true});await changed();if(mode==='info')close()})}><Save size={17}/>{t("保存作品信息")}</Button></>}{!mode&&<><hr/><h3>{t("完整作品备份")}</h3><p className="hint">{t("包含资料、正文、草稿、历史请求、来源和立绘，兼容桌面资料结构，不含模型密钥。请先结束运行任务。")}</p><Button disabled={busy} onClick={()=>void run(async()=>{const file=await request('archive.export',{projectId:project.id});await saveFile({...file,type:'application/zip'})})}><Download size={17}/>{busy?t("正在处理"):t("导出完整 ZIP")}</Button><hr/><h3>{t("正文范围与清理")}</h3><div className="field-row"><label>{t("开始章节")}<input type="number" min={1} value={start} onChange={e=>{setStart(Number(e.target.value));setRange(null)}}/></label><label>{t("结束章节")}<input type="number" min={start} value={end} onChange={e=>{setEnd(Number(e.target.value));setRange(null)}}/></label></div><Check label={t("导出时包含草稿")} value={includeDrafts} onChange={setIncludeDrafts}/><Button disabled={busy} onClick={()=>void run(async()=>{const file=await request('export.prose',{projectId:project.id,volume,start,end,includeDrafts});await exportText(file)})}>{t("导出所选范围 Markdown")}</Button><Button disabled={busy} onClick={()=>void run(async()=>setRange(await request('prose.delete-preview',{projectId:project.id,volume,start,end})))}>{t("预览清理范围")}</Button>{range&&<div className="danger-box"><p>{t("第 {0}—{1} 章：",start,end)}{range.chapters?.length??0} {t("份正文/草稿；关联记忆单元")} {range.memoryUnits?.join('、')||t("无")}{t("。删除后旧编辑缓冲不能恢复这些正文。")}</p><Button danger disabled={busy} onClick={()=>void run(async()=>{await request('prose.delete',{projectId:project.id,volume,start,end,expectedVersion:range.version,scopeVersion:range.scopeVersion});setRange(null);await changed()})}>{t("确认删除此范围")}</Button></div>}<hr/></>}{mode!=='info'&&<><h3>{t("删除「")}{project.title}」</h3><p className="hint">{t("永久删除作品资料、正文、草稿与任务记录。输入完整书名确认。")}</p><input aria-label={t("确认删除作品名称")} value={confirm} onChange={e=>setConfirm(e.target.value)}/><div className="actions"><Button danger disabled={busy||confirm!==project.title} onClick={()=>void run(async()=>{await request('library.delete',{projectId:project.id,expectedVersion:project.version});await afterDelete();close()})}><Trash2 size={16}/>{t("永久删除作品")}</Button></div></>}</>;
}
function DataPanel({project,volume,onError,changed}:{project:R;volume:string;onError:(message:string)=>void;changed:()=>Promise<unknown>}){
 const [selected,setSelected]=useState<R|null>(null);
 const [instructions,setInstructions]=useState(''),[userMap,setUserMap]=useState(''),[count,setCount]=useState('');
 const [mode,setMode]=useState<'extract'|'adapt'>('extract'),[profiles,setProfiles]=useState<R[]|null>(null),[profileId,setProfileId]=useState('');
 const validCount=mode==='extract'||!count||Number.isInteger(Number(count))&&Number(count)>=1&&Number(count)<=150;

 const [embedded,setEmbedded]=useState(false),[importReview,setImportReview]=useState<{file:R;summary:R}|null>(null);
 const detail=useRef<HTMLElement>(null);
 const {busy,run}=useAction(onError);
 useGalleryBack(!!selected||!!importReview,busy,()=>{if(importReview)setImportReview(null);else setSelected(null)});
 const items:R[]=project.sources??[];
 const itemName=(item:R)=>item.sourceName??item.name??item.characterName;
 useEffect(()=>{detail.current?.scrollIntoView({block:'start'})},[selected?.id,importReview?.summary.fileHash]);
 const importFile=async()=>{
  const file=await chooseFile('character');if(!file)return;
  const summary=await request('sources.import-preview',{projectId:project.id,...file});
  setEmbedded(false);
  setImportReview({file,summary});
 };
 if(importReview){
  const {file,summary}=importReview;
  const fields=[['description','人物描述'],['personality','性格'],['scenario','场景与背景'],['firstMessage','开场白'],['creatorNotes','作者说明']];
  return <section className="gallery-detail" ref={detail} aria-label={t("角色卡导入预览")}>
   <button className="text-button" disabled={busy} onClick={()=>setImportReview(null)}><ArrowLeft size={15}/>{t("返回角色来源")}</button>
   <h3 className="gallery-detail-heading">{summary.characterName||summary.name}</h3>
   <p className="hint">{summary.name} {t("· 酒馆 V")}{summary.specVersion}</p>
   {summary.reused&&<p className="hint">{t("已识别相同角色内容。确认后复用来源，并保存本次文件原件。")}</p>}
   {fields.map(([key,label])=>summary.sourcePreview?.[key]&&<details key={key} open={key==='description'}>
    <summary>{t(label)}</summary><Markdown text={summary.sourcePreview[key]}/>
   </details>)}
   {summary.hasEmbeddedWorldbook&&<>
    <label className="check-row"><input type="checkbox" checked={embedded} disabled={busy||!!summary.worldbookError} onChange={e=>setEmbedded(e.target.checked)}/>{t("同时导入内嵌世界书")}</label>
    <p className="hint">{summary.worldbookError||summary.worldbookEntries+t(' 个词条，保存后可在世界与记忆中手动绑定。')}</p>
   </>}
   <details><summary>{t("来源 JSON")}</summary><pre>{summary.textPreview}</pre>{summary.truncated&&<p className="hint">{t("这里显示原文件开头。确认后会保存完整原件。")}</p>}</details>
   <Button disabled={busy} onClick={()=>void run(async()=>{
    const result=await request('sources.save',{projectId:project.id,...file,expectedFileHash:summary.fileHash,saveEmbeddedWorldbook:embedded});
    setImportReview(null);setSelected(result.source);await changed();
   })}><Save size={16}/>{t("确认保存角色来源")}</Button>
  </section>;
 }
 if(selected)return <section className="gallery-detail" ref={detail}>
  <button className="text-button" onClick={()=>setSelected(null)}><ArrowLeft size={15}/>{t("返回列表")}</button>
  <h3 className="gallery-detail-heading">{itemName(selected)}</h3>
  <p className="hint">{selected.hasEmbeddedWorldbook?t("来源含内嵌世界书。"):t("独立角色来源。")} {t("生成内容可在创作记录中审阅并采纳。")}</p>
   <div className="resource-tabs" aria-label={t("角色转换方式")}>
    <button type="button" aria-pressed={mode==='extract'} onClick={()=>setMode('extract')}>{t("忠实提取")}</button>
    <button type="button" aria-pressed={mode==='adapt'} onClick={()=>setMode('adapt')}>{t("结合本作改编")}</button>
   </div>
   <p className="hint">{mode==='extract'?t("按原卡整理人物，缺失设定保留空白。"):t("结合本作设定整理人物，新增细节标记为改编。")}</p>
   {mode==='adapt'&&<label>{t("参考人数（可留空）")}<input type="number" min={1} max={150} value={count} onChange={ev=>setCount(ev.target.value)}/></label>}
   {!validCount&&<p className="hint" role="alert">{t("参考人数须为 1–150 的整数。")}</p>}
   <label>{t("{{user}} 身份映射")}<input value={userMap} onChange={ev=>setUserMap(ev.target.value)} list="conversion-characters"/></label>
   <datalist id="conversion-characters">{(project.cards??[]).filter((c:R)=>c.type==='character').map((c:R)=><option key={c.id} value={c.title}/>)}</datalist>
   <label>{t("本次补充要求")}<textarea value={instructions} onChange={ev=>setInstructions(ev.target.value)} rows={3}/></label>
   <details onToggle={e=>{if(e.currentTarget.open&&!profiles)void request('settings.read').then(s=>setProfiles(s.profiles??[])).catch(error=>onError(error.message))}}>
    <summary>{t("转换模型")}</summary>
    <label>{t("本次模型")}<select value={profileId} onChange={e=>setProfileId(e.target.value)}><option value="">{t("沿用设定模型")}</option>
     {(profiles??[]).map(profile=><option key={profile.id} value={profile.id}>{profile.name||profile.model}</option>)}
    </select></label>
   </details>
   <div className="actions"><Button disabled={busy||!validCount} onClick={()=>void run(async()=>{
    await request('workflow.start',{projectId:project.id,profileId:profileId||undefined,
     task:{kind:'preparation',phase:'P2',volume,sourceId:selected.id,mode,userMap,instructions,...(mode==='adapt'&&count?{count:Number(count)}:{})}});
    setSelected(null);await changed();
   })}>{mode==='extract'?t("开始提取"):t("开始改编")}</Button></div>
 </section>;
 return <>
  <div className="gallery-toolbar">
   <Button disabled={busy} onClick={()=>void run(importFile)}><Upload size={17}/>{t("导入 JSON / PNG 角色卡")}</Button>
  </div>
  {items.length?<div className="gallery-grid">{items.map(item=>
   <GalleryCard key={item.id} title={itemName(item)} icon={Users} label={t("角色来源")}
    summary={t(item.hasEmbeddedWorldbook?'含内嵌世界书':'独立角色来源')} meta={item.characterName} disabled={busy} open={()=>setSelected(item)}/>
  )}</div>:<p className="gallery-empty">{t("还没有角色来源。")}</p>}
 </>;
}
function CandidatePanel({project,initial,onError,changed}:any){
 const {bind}=useCardActions();
 const initialEdit=initial.candidateAction?.action==='edit'?initial.candidateAction.candidate:null;
 const [pendingRemoval,setPendingRemoval]=useState<R|null>(initial.candidateAction?.action==='remove'?initial.candidateAction.candidate:null);
 const [job,setJob]=useState<R>(initial),[editing,setEditing]=useState<R|null>(initialEdit),[chosen,setChosen]=useState<string[]>(()=>initial.candidates?.cards?.filter((c:R)=>!initial.adoptedIds?.[c.id]).map((c:R)=>c.id)??[]),[merges,setMerges]=useState<R>({}),[showReport,setShowReport]=useState(initial.preparationReview?.state==='needs-review'),[retained,setRetained]=useState<string|null>(null);const {busy,run}=useAction(onError);
 const reload=async()=>{setJob(await request('job.read',{projectId:project.id,jobId:job.id,summaryOnly:true}));await changed()};
 const editCandidate=setEditing;
 const [discard,confirmDiscard]=useState(false),[query,search]=useState(''),[limit,more]=useState(12);
 const revision={projectId:project.id,jobId:job.id,expectedCandidatesVersion:job.candidatesVersion??''};
 const cards:R[]=job.candidates?.cards??[];
 const available=React.useMemo(()=>cards.filter(c=>!job.adopted&&!job.adoptedIds?.[c.id]),[cards,job]);
 const pendingByKey=React.useMemo(()=>new Map(available.filter(c=>c.type==='world'&&c.key).map(c=>[c.key,c])),[available]);
 const missingParents=React.useMemo(()=>{
  const selected=new Set(chosen);
  const missing=new Set<string>();
  for(const card of available){
   if(!selected.has(card.id))continue;
   let parent=pendingByKey.get(card.parent);
   while(parent&&!selected.has(parent.id)&&!missing.has(parent.id)){
    missing.add(parent.id);parent=pendingByKey.get(parent.parent)
   }
  }
  return [...missing]
 },[available,pendingByKey,chosen]);
 useGalleryBack(discard||!!pendingRemoval||!!editing,busy,()=>{confirmDiscard(false);setPendingRemoval(null);setEditing(null)});

 const matches=React.useMemo(()=>searchCards(cards,query),[cards,query]);
 const results=matches.filter(c=>!job.adopted&&!job.adoptedIds?.[c.id]).map(c=>c.id);
 if(job.candidatesDiscarded)return <p className="hint" role="status">{t("已放弃")} {job.discardedCount} {t("张未采纳候选。正式资料和原始记录已保留。")}</p>;
 if(discard)return <div className="danger-box"><h3>{t("放弃剩余")} {available.length} {t("张候选？")}</h3>
  <p>{t("包括搜索结果之外的未采纳候选。正式资料不受影响，原始记录仍可查阅。放弃后不能恢复采纳。")}</p>
  <div className="actions"><Button disabled={busy} onClick={()=>confirmDiscard(false)}>{t("取消")}</Button>
   <Button danger disabled={busy} onClick={()=>void run(async()=>{
    await request('candidates.discard',revision);await reload();confirmDiscard(false)
   })}>{t("确认放弃全部未采纳候选")}</Button></div></div>;
 if(pendingRemoval)return <div className="danger-box">
  <h3>{t("移除「")}{pendingRemoval.title}」？</h3>
  <p>{t("该候选将从本次任务的待采纳列表移除。")}</p>
  <div className="actions">
   <Button disabled={busy} onClick={()=>setPendingRemoval(null)}>{t("取消")}</Button>
   <Button danger disabled={busy} onClick={()=>void run(async()=>{
    await request('candidates.delete',{...revision,summaryOnly:true,candidateId:pendingRemoval.id,expectedVersion:pendingRemoval.version});
    setChosen(current=>current.filter(id=>id!==pendingRemoval.id));
    await reload();setPendingRemoval(null);
   })}>{t("确认移除候选")}</Button>
  </div>
 </div>;
 if(editing)return <CandidateEditor card={editing} back={()=>setEditing(null)} busy={busy} save={patch=>void run(async()=>{
  await request('candidates.edit',{...revision,candidateId:editing.id,expectedVersion:editing.version,patch,summaryOnly:true});
  setEditing(null);await reload()
 })}/>;
 const rows:R[]=job.report?.rows??[];
 const remaining=rows.filter(r=>!r.valid).length;
 return <><div className="actions"><Button onClick={()=>setShowReport(!showReport)}>{showReport?t("隐藏检查报告"):t("查看检查报告")}</Button><Button disabled={busy||!job.report?.repairable||!remaining||job.authorEdited||job.adopted||!!Object.keys(job.adoptedIds??{}).length} onClick={()=>void run(async()=>{await request('workflow.improve',{projectId:project.id,jobId:job.id});await changed()})}>{t("复核并改进缺陷")}</Button></div>{job.authorEdited&&<p className="hint">{t("候选已手动修改，不再从旧生成回复自动覆盖。")}</p>}{showReport&&<ReviewReport rows={rows} remaining={remaining}/>}
 {!!cards.length&&<section className="review-summary">
  <div className="review-line"><h3>{t("本组候选")}</h3><span>{available.length} {t("待采纳 ·")} {cards.length-available.length} {t("已采纳")}</span></div>
  <input type="search" aria-label={t("搜索候选")} placeholder={t("搜索候选标题或内容")} value={query} onChange={e=>{search(e.target.value);more(12)}}/>
  <div className="review-line"><small>{t("匹配")} {matches.length} {t("张")}</small>
   <button className="text-button" disabled={busy||!results.length} onClick={()=>setChosen(results)}>{query.trim()?t("仅选匹配项"):t("全部选中")}</button>
   <button className="text-button" disabled={busy||!chosen.length} onClick={()=>setChosen([])}>{t("清空选择")}</button>
  </div>
 </section>}
 {matches.slice(0,limit).map((c:R)=><article key={c.id} className="content-card review-card" data-selected={chosen.includes(c.id)} tabIndex={job.adopted||job.adoptedIds?.[c.id]?undefined:0}
  {...(busy||job.adopted||job.adoptedIds?.[c.id]?{}:bind({title:c.title,edit:()=>editCandidate(c),remove:()=>setPendingRemoval(c)}))}>
  <div className="review-line"><h3>{c.title}</h3>{job.adopted||job.adoptedIds?.[c.id]?<small>{t("已采纳")}</small>:<Check label={t("选中采纳")} value={chosen.includes(c.id)} onChange={v=>setChosen(v?[...chosen,c.id]:chosen.filter(x=>x!==c.id))}/>}</div>{!!pendingByKey.get(c.parent)&&<small>{t("上级 ·")} {pendingByKey.get(c.parent)?.title}</small>}<p className="candidate-excerpt">{c.content?.slice(0,240)}</p><div className="actions"><Button disabled={busy||job.adopted||!!job.adoptedIds?.[c.id]} onClick={()=>editCandidate(c)}>{t("查看 / 编辑完整候选")}</Button><Button disabled={busy||job.adopted||!!job.adoptedIds?.[c.id]} onClick={()=>setPendingRemoval(c)}>{t("移除候选")}</Button></div>{c.type==='character'&&!job.adopted&&!job.adoptedIds?.[c.id]&&<><label>{t("关联本卷已有身份")}<select value={merges[c.id]?.targetId??''} onChange={ev=>{const target=project.cards?.find((p:R)=>p.id===ev.target.value);setMerges({...merges,[c.id]:target?{targetId:target.id,expectedVersion:target.version,fields:[]}:undefined})}}><option value="">{t("创建新人物")}</option>{project.cards?.filter((p:R)=>p.type==='character'&&p.volume===job.task.volume).map((p:R)=><option value={p.id} key={p.id}>{p.title}</option>)}</select></label>{merges[c.id]&&<><p className="hint">{t("默认保留已有字段，只覆盖明确勾选项。")}</p>{Object.keys(c.characterState??{}).map(field=><Check key={field} label={t(characterFields[field]??field)} value={merges[c.id].fields.includes(field)} onChange={v=>setMerges({...merges,[c.id]:{...merges[c.id],fields:v?[...merges[c.id].fields,field]:merges[c.id].fields.filter((f:string)=>f!==field)}})}/>)}{[['plan','未来计划'],['notes','作者备注'],['secrets','作者秘密']].map(([key,label])=><Check key={key} label={t(label)} value={!!merges[c.id][key]} onChange={v=>setMerges({...merges,[c.id]:{...merges[c.id],[key]:v}})}/>)}</>}</>}</article>)}
 {matches.length>limit&&<button className="button secondary" onClick={()=>more(limit+12)}>{t("再显示")} {Math.min(12,matches.length-limit)} {t("张候选")}</button>}
 {!!available.length&&<div className="review-dock">
 <button className="text-button" disabled={busy} onClick={()=>confirmDiscard(true)}>{t("放弃剩余")}</button>
 {missingParents.length>0?<button className="button" disabled={busy} onClick={()=>setChosen([...chosen,...missingParents])}>{t("补选")} {missingParents.length} {t("个上级条目")}</button>:
 <Button disabled={busy||chosen.length===0||job.adopted||job.state!=='completed'} onClick={()=>void run(async()=>{await request('candidates.adopt',{...revision,candidateIds:chosen,merges});setChosen([]);await reload()})}>{t("采纳所选")} {chosen.length} {t("张候选")}</Button>}</div>}
 {(!job.candidates||job.state==='failed')&&<><JsonEditor label={t("保留结果（可修正 JSON 后本地重新检查）")} value={retained??job.editedOutput??job.output??''} onChange={setRetained}/><Button disabled={busy} onClick={()=>void run(async()=>{const result=await request('candidates.reparse',{...revision,text:retained??job.editedOutput??job.output??''});setRetained(null);setChosen((result.candidates?.cards??[]).map((c:R)=>c.id));await reload()})}>{t("本地重新检查，不调用模型")}</Button></>}
 </>;
}
function MaterialDetail({project,card,onError,changed,close,character}:any){
 const [editing,setEditing]=useState(!!card.editOnOpen);
 const [record,setRecord]=useState<R>(card);
 return <section className="gallery-detail">
  <h3 className="gallery-detail-heading">{record.title}</h3>
  <Button onClick={()=>setEditing(value=>!value)}>{editing?t("返回查看"):character?t("编辑人物资料"):t("编辑资料")}</Button>
  {editing?(character?<CharacterPanel project={project} card={record} onSaved={setRecord} onError={onError} changed={changed}/>:<WorldCardPanel project={project} card={record} onError={onError} changed={changed} close={close}/>)
   :record.content?<Markdown text={record.content}/>:<p className="hint">{t("这张卡片还没有正文。")}</p>}
 </section>;
}
function CharacterPanel({project,card,onError,changed,onSaved}:any){const [state,setState]=useState<R>(card.character?.state??{}),[plan,setPlan]=useState(card.character?.plan??''),[notes,setNotes]=useState(card.character?.authorNotes?.notes??''),[secrets,setSecrets]=useState(card.character?.authorNotes?.secrets??'');const {busy,run}=useAction(onError);const [savedCard,setSavedCard]=useState<R>(card);
 return <><p className="hint">{t("人物身份：")}{card.characterId}{t("。未来计划、作者备注与秘密分别保存。")}</p>{Object.entries(state).map(([key,value])=><label key={key}>{t(characterFields[key]??key)}{typeof value==='string'?<textarea rows={key==='name'?1:3} value={value} onChange={ev=>setState({...state,[key]:ev.target.value})}/>:<textarea rows={4} value={typeof value==='object'?JSON.stringify(value,null,2):String(value)} onChange={ev=>{try{setState({...state,[key]:JSON.parse(ev.target.value)})}catch{setState({...state,[key]:ev.target.value})}}}/>}</label>)}<label>{t("未来计划")}<textarea rows={4} value={plan} onChange={e=>setPlan(e.target.value)}/></label><label>{t("作者备注")}<textarea rows={4} value={notes} onChange={e=>setNotes(e.target.value)}/></label><label>{t("作者秘密")}<textarea rows={4} value={secrets} onChange={e=>setSecrets(e.target.value)}/></label><Button disabled={busy} onClick={()=>void run(async()=>{const result=await request('card.save',{projectId:project.id,cardId:card.id,expectedVersion:savedCard.version,card:{character:{...savedCard.character,state:Object.fromEntries(Object.entries(state).map(([k,v])=>[k,['aliases','abilities','resources','relationships','knowledge','customFields'].includes(k)&&typeof v==='string'?JSON.parse(v):v])),plan,authorNotes:{notes,secrets}}}});setSavedCard(result.card);onSaved(result.card);await changed()})}><Save size={16}/>{t("保存人物资料")}</Button></>;
}
function Preferences({onError}:any){return <SettingsRead method="preferences.read" onError={onError} Form={RuleEditor}/>}
function ComfyPanel({onError}:any){return <SettingsRead method="comfy.read" onError={onError} Form={ComfyEditor}/>}
function SettingsRead({method,onError,Form}:{method:string;onError:(s:string)=>void;Form:React.ComponentType<{initial:R;onError:(s:string)=>void}>}){
 const [initial,loaded]=useState<R|null>(null),[failure,fail]=useState(''),[attempt,retry]=useState(0);
 useEffect(()=>{
  let live=true;
  void request(method).then(data=>{if(live)loaded(data)}).catch(e=>{if(live)fail(e.message||'读取失败')});
  return ()=>{live=false};
 },[attempt,method]);
 if(failure)return <section className="danger-box" role="alert"><h3>{t("未能读取设置")}</h3><p>{failure}</p>
  <Button onClick={()=>{fail('');retry(n=>n+1)}}>{t("重新读取")}</Button></section>;
 return initial?<Form initial={initial} onError={onError}/>:<p role="status" className="hint">{t("正在读取设置…")}</p>
}
function RuleEditor({onError,initial}:any){
 const [value,setValue]=useState<R>(initial);
 const [entries,setEntries]=useState<string[]>(()=>{
  const list=initial.generalGenerationRuleEntries;
  return Array.isArray(list)&&list.length&&list.every(v=>typeof v==='string')&&list.join('\n\n')===initial.generalGenerationRules
   ?list:[initial.generalGenerationRules??''];
 });
 const [index,select]=useState(0),field=useRef<HTMLTextAreaElement>(null);
 const {busy,run}=useAction(onError);
 const text=entries.join('\n\n');
 function jump(i:number,focus=false){
  select(i);
  requestAnimationFrame(()=>{
   field.current?.closest('section')?.querySelector('.rule-tabs [aria-pressed=true]')?.scrollIntoView({block:'nearest',inline:'nearest'});
   if(focus)field.current?.focus();
  });
 }
 function remove(){
  if(entries[index].trim()&&!window.confirm(t('删除第 ')+(index+1)+t(' 条规则？')))return;
  setEntries(entries.filter((_,i)=>i!==index));jump(Math.min(index,entries.length-2));
 }
 return <>
  <div className="rule-bar">
   <button className="icon" aria-label={t("新增规则")} disabled={busy||entries.length>=128} onClick={()=>{setEntries([...entries,'']);jump(entries.length,true)}}><Plus size={19}/></button>
   <div className="segment-bar rule-tabs" role="group" aria-label={t("通用规则条目")}>
    {entries.map((_,i)=><button key={i} aria-pressed={index===i} onClick={()=>jump(i)}>{t("第 {0} 条", i+1)}</button>)}
   </div>
   {entries.length>1&&<button className="icon" aria-label={t("删除当前规则")} disabled={busy} onClick={remove}><Trash2 size={17}/></button>}
  </div>
  <label>{t("所有任务共用的创作规则")}<textarea ref={field} key={index} rows={12} disabled={busy} value={entries[index]} onChange={e=>setEntries(entries.map((s,i)=>i===index?e.target.value:s))}/></label>
  {text.length>32000&&<p role="alert" className="invalid-input">{t("通用规则总长度超过 32000 字符")}</p>}
  <Button disabled={busy||text.length>32000} onClick={()=>void run(async()=>setValue(await request('preferences.save',{...value,generalGenerationRuleEntries:entries,generalGenerationRules:text})))}>{t("保存通用规则")}</Button>
  <p className="hint">{t("按条目顺序应用于后续创作，已发出的请求保持原样。")}</p>
 </>
}
function ComfyEditor({onError,initial}:any){const [value,setValue]=useState<R>({width:768,height:1024,steps:25,cfg:7,...initial}),[workflow,setWorkflow]=useState(()=>initial.workflow?JSON.stringify(initial.workflow,null,2):''),[models,setModels]=useState<string[]>([]);const {busy,run}=useAction(onError);return <><label>{t("ComfyUI 地址")}<input value={value.url??''} placeholder={t("http://电脑局域网IP:8188")} onChange={e=>setValue({...value,url:e.target.value})}/></label><Check label={t("允许向该配置地址使用明文 HTTP")} value={!!value.allowInsecureHttp} onChange={v=>setValue({...value,allowInsecureHttp:v})}/><label>{t("接口密钥（可留空）")}<input type="password" value={value.apiKey??''} placeholder={value.configured?t("已配置，留空保留"):''} onChange={e=>setValue({...value,apiKey:e.target.value})}/></label><Button disabled={busy} onClick={()=>void run(async()=>{const result=await request('comfy.test',{config:value});setModels(result.checkpoints)})}>{t("测试连接与获取 Checkpoint")}</Button><label>Checkpoint<input list="comfy-checkpoints" value={value.checkpoint??''} onChange={e=>setValue({...value,checkpoint:e.target.value})}/><datalist id="comfy-checkpoints">{models.map(m=><option key={m} value={m}/>)}</datalist></label><div className="field-row">{[['width','宽度'],['height','高度'],['steps','步数'],['cfg','CFG']].map(([k,label])=><label key={k}>{t(label)}<input type="number" value={value[k]} onChange={e=>setValue({...value,[k]:Number(e.target.value)})}/></label>)}</div><label>{t("默认负向提示词")}<textarea value={value.negative??''} onChange={e=>setValue({...value,negative:e.target.value})}/></label><JsonEditor label={t("自定义 API 工作流（留空使用默认；支持 {{prompt}} / {{negative}} / {{seed}}）")} rows={8} value={workflow} onChange={setWorkflow}/><Button disabled={busy} onClick={()=>void run(async()=>setValue(await request('comfy.save',{config:{...value,workflow:workflow.trim()?JSON.parse(workflow):undefined}})))}>{t("保存 ComfyUI 设置")}</Button></>}
const PortraitPanel=React.lazy(()=>import('./PortraitPanel'));

function WorldCardPanel({project,card,onError,changed,close}:any){const [title,setTitle]=useState(card.title),[content,setContent]=useState(card.content),[parent,setParent]=useState(card.parentId??'');const {busy,run}=useAction(onError);return <><label>{t("标题")}<input value={title} onChange={e=>setTitle(e.target.value)}/></label><label>{t("完整资料")}<textarea rows={16} value={content} onChange={e=>setContent(e.target.value)}/></label>{card.type==='world'&&<ParentPicker entries={project.cards??[]} volume={card.volume} self={card.id} value={parent} change={setParent}/>}<Button disabled={busy} onClick={()=>void run(async()=>{await request('card.save',{projectId:project.id,cardId:card.id,expectedVersion:card.version,title,content,card:{parentId:parent||null}});await changed();close()})}>{t("保存资料")}</Button><hr/><FormalCardDeletion project={project} card={card} close={close} onError={onError} changed={changed} disabled={busy}/></>}

function FormalCardDeletion({project,card,close,onError,changed,initial,disabled=false}:{
 project:R;card:R;close:()=>void;onError:(message:string)=>void;changed:()=>Promise<unknown>;initial?:R;disabled?:boolean;
}){
 const {busy,run}=useAction(onError);
 const [deletion,setDeletion]=useState<R|null>(initial??null);
 return deletion?<div className="danger-box">
  <p>{t("将删除：")}{deletion.names.join('、')}{t("。关联下游准备需要重新确认。")}</p>
  <Button danger disabled={busy||disabled} onClick={()=>void run(async()=>{
   await request('card.delete',{projectId:project.id,cardId:card.id,expectedVersion:deletion.version});
   await changed();close();
  })}>{t("确认删除资料及子条目")}</Button>
 </div>:<Button danger disabled={busy||disabled} onClick={()=>void run(async()=>{
  setDeletion(await request('card.delete-preview',{projectId:project.id,cardId:card.id}));
 })}>{t("预览删除影响")}</Button>;
}
