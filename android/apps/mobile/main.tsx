import {t, getLanguage, subscribeLanguage} from '../../../shared/language.mjs'
import {UpdateNotice} from '../../../shared/UpdateNotice.jsx'
import {useSyncExternalStore} from 'react'
import React,{useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {CircleAlert,CircleCheck,Clock3,Search,LayoutList,LayoutGrid,ChevronDown,ChevronUp,Type,BookOpen,BookMarked,Feather,ShieldCheck,History,Settings,Sparkles,ChevronLeft,ChevronRight,Pause,Save,Download,Eye,X,Check,ScrollText,Sun,Moon,MoreHorizontal,Menu,Globe2,Users,ListOrdered,LockKeyhole,Maximize2,Minimize2,Image as ImageIcon} from 'lucide-react';
import {Markdown} from './ReadMarkdown';
import {GalleryCard,cardExcerpt} from './GalleryCard';
import {WorkshopCandidates,type OpenWorkshopCandidate} from './WorkshopCandidates';
import {request,subscribe,isNative,syncAppLanguage,exportProse,exportText,leaveApp,takeCreationLink,type CreationLink,type RecordValue as R} from './bridge';
import './style.css';
import './responsive.css';
import './navigation.css';
import './polish.css';
import './language.css';
import './workspace-tools.css';
import {installViewport} from './viewport';
installViewport();
import {searchCards} from './material-search';
import {WritingPane,PaneVisible} from './WritingPane';
import {ReferenceShelf} from './ReferenceShelf';
const panels=()=>import('./AdvancedPanel');
const AdvancedPanel=React.lazy(()=>panels().then(m=>({default:m.AdvancedPanel})));
const CharacterSources=React.lazy(()=>panels().then(m=>({default:m.CharacterSources})));
import {OutlinePanel,MemoryPanel} from './VolumePanels';
import {NavigationDrawer,WorkspaceNav,destinationLabel,type Destination,type WorkDestination} from './NavigationDrawer';
import {Bookshelf} from './Bookshelf';
import {CardActionsProvider,useCardActions} from './CardActions';
import {GenerationOptions} from './GenerationOptions';
import {NewBookModal} from './NewBook';
import {LivePreview} from './LivePreview';
const PromptAuditDialog=React.lazy(()=>import('./PromptAudit').then(m=>({default:m.PromptAuditDialog})));
import {makeReadingSession,type ReadingSession} from './reader-session';
import {ChapterPlan} from './ChapterPlan';
import {ChapterDirectory} from './ChapterDirectory';
import {remember,stored,useChoice} from './studio';
import './studio.css';
import './mobile-workspace.css';
import {AddMaterial,ModelUsage,ManuscriptExport} from './WorkspaceActions';
import './review.css';
const Reader=React.lazy(()=>import('./Reader').then(module=>({default:module.Reader})));
const ModelSettings=React.lazy(()=>import('./ModelSettings').then(module=>({default:module.ModelSettings})));
const PresetWorkshop=React.lazy(()=>import('./PresetWorkshop').then(module=>({default:module.PresetWorkshop})));
const WorldbookWorkshop=React.lazy(()=>import('./WorldbookWorkshop').then(module=>({default:module.WorldbookWorkshop})));
const phases=[['P0','创作方向'],['P1','全书主线'],['P2','角色与关系'],['P3','世界设定'],['P4','本卷卷纲'],['P5','单元规划'],['P6','章节设定']];
const shortPhase:Record<string,string>={P0:'方向',P1:'主线',P2:'角色',P3:'世界',P4:'卷纲',P5:'单元',P6:'章设'};
const laterVolumePhases=phases.slice(2);
const phasePrompts:Record<string,string>={
 P0:'想写什么样的故事？可以说说开篇的画面、叙事风格，或想保留的设定。',
 P1:'主角要去哪里，谁会阻拦？有没有想好的转折或结局？',
 P2:'想重点写谁？可以补充人物的欲望、秘密或关系变化。',
 P3:'这个世界如何运转？写下独特的规则、势力或禁忌。',
 P4:'这一卷的主要冲突是什么？希望在卷末留下什么悬念？',
 P5:'哪些事件需要放在同一单元？希望节奏如何变化？',
 P6:'哪些场景需要展开写？可以指定视角、伏笔或章末悬念。'
};
const phaseGuidance:Record<string,string>={
 P0:'整理题材、叙事风格和创作要求。',
 P1:'梳理全书的主要冲突与故事走向。',
 P2:'建立角色档案、动机和人物关系。',
 P3:'明确故事发生的地点、规则和背景。',
 P4:'把本卷的冲突与推进节奏整理成纲。',
 P5:'按单元整理本卷的情节进展。',
 P6:'将各单元规划细化为逐章设定。',
};
const status:Record<string,string>={running:'正在创作',completed:'已完成',failed:'需要处理',paused:'已暂停',interrupted:'已中断'};
function jobTitle(job:R){
 const task=job.task??{};
 const kind=job.kind??task.kind;
 const phaseTitle=phases.find(([phase])=>phase===task.phase)?.[1];
 if(phaseTitle)return `${task.phase} · ${t(phaseTitle)}`;
 if(kind==='unit-memory')return task.unit?t('第 {0} 单元记忆',task.unit):t('单元记忆');
 if(kind==='portrait')return t('角色立绘');
 if(kind==='portrait-prompt')return t('立绘提示词');
 if(kind==='prose'&&job.checkOnly)return task.number?t('第 {0} 章校验',task.number):t('正文校验');
 if(kind==='prose')return task.number?t('第 {0} 章正文',task.number):t('正文创作');
 return t('创作任务');
}
function Button({children,onClick,disabled=false,secondary=false}:{children:React.ReactNode;onClick:()=>void;disabled?:boolean;secondary?:boolean}){return <button className={`button ${secondary?'secondary':''}`} onClick={onClick} disabled={disabled}>{children}</button>}
function Sheet({title,children,close}:{title:string;children:React.ReactNode;close:()=>void}){useEffect(()=>{const onKey=(event:KeyboardEvent)=>{if(event.key==='Escape')close()};window.addEventListener('keydown',onKey);return ()=>window.removeEventListener('keydown',onKey)},[close]);return <div className="scrim"><section className="sheet" role="dialog" aria-modal="true" aria-label={title}><header><h2>{title}</h2><button className="icon" aria-label={t("关闭")} onClick={close}><X/></button></header><div className="sheet-body">{children}</div></section></div>}
function App(){
  const language=useSyncExternalStore(subscribeLanguage, getLanguage)
  useEffect(()=>{void syncAppLanguage(language)},[language])

 const {bind,dismiss:dismissCardMenu}=useCardActions();
 const [advanced,setAdvanced]=useState<R|null>(null);
 const [loadingShelf,setLoadingShelf]=useState(true);
 const [works,setWorks]=useState<R[]>([]),[book,setBook]=useState<R|null>(null),[workspace,setWorkspace]=useState<R|null>(null),[tab,setTab]=useState<WorkDestination>('creation'),[volume,setVolume]=useState('volume-01'),[phase,setPhase]=useState('P0');
 const [lookup,setLookup]=useState(false);
 const [drawer,setDrawer]=useState(false),[pendingPage,setPendingPage]=useState<WorkDestination|null>(null);
 const [writingFocus,setWritingFocus]=useState(false);
 const [reading,setReading]=useState<ReadingSession|null>(null);
 const menuButton=useRef<HTMLButtonElement>(null),leaving=useRef(false);
 const [updating,setUpdating]=useState(false)
 const [settings,setSettings]=useState(false),[creating,setCreating]=useState(false),[search,setSearch]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[job,setJob]=useState<R|null>(null),[audit,setAudit]=useState<R|null>(null),[card,setCard]=useState<R|null>(null);
 const [creationLink,setCreationLink]=useState<CreationLink|null>(null);
 const [layout,setLayout]=useChoice('dragon.gallery.layout',['grid','list']);
 useEffect(()=>{
  if(!notice)return;
  const timeout=setTimeout(()=>setNotice(''),4000);
  return ()=>clearTimeout(timeout);
 },[notice]);
 const [dark,setDark]=useState(()=>stored('dragon-theme')==='dark');
 useLayoutEffect(()=>{
  const splash=document.getElementById('startup-screen');
  if(!loadingShelf)splash?.remove();
  else if(splash)splash.dataset.dark=String(dark);
 },[loadingShelf,dark]);
 const beforeLeave=useRef<null|(()=>Promise<boolean>)>(null);
 const registerFlush=useCallback((flush:null|(()=>Promise<boolean>))=>{beforeLeave.current=flush},[]);
 const leave=useCallback(async(action:()=>void)=>{if(leaving.current)return;leaving.current=true;try{if(beforeLeave.current&&!(await beforeLeave.current())){setError(t('当前草稿尚未保存，请完成输入并保存后再切换。'));return;}action();}catch(e){setError(e instanceof Error?e.message:t('保存草稿失败'));}finally{leaving.current=false;}},[]);
 const closeDrawer=useCallback(()=>{setDrawer(false);requestAnimationFrame(()=>menuButton.current?.focus({preventScroll:true}));},[]);
 const showShelf=useCallback(()=>{setPendingPage(null);setBook(null);setWorkspace(null);},[]);
 const offsets=useRef<Partial<Record<WorkDestination,number>>>({});
 const navigate=(id:Destination)=>{
  if(drawer)closeDrawer();
  if(id==='shelf'){if(book)void leave(showShelf);else setPendingPage(null);}
  else if(!book)setPendingPage(id);
  else if(id!==tab)void leave(()=>{
   if(tab==='prose'||tab==='creation')offsets.current[tab]=window.scrollY;
   setTab(id);
  });
  else window.scrollTo({top:0,behavior:'instant'});
 };
 useEffect(()=>{const back=()=>{if(dismissCardMenu())return;if(lookup){setLookup(false);return}if((audit||advanced?.kind==='audit')&&!window.dispatchEvent(new Event('dragonAuditBack',{cancelable:true})))return;if(reading)setReading(null);else if(drawer)closeDrawer();else if(advanced)setAdvanced(null);else if(settings){if(!updating)setSettings(false);}else if(creating)setCreating(false);else if(audit)setAudit(null);else if(job)setJob(null);else if(card)setCard(null);else if(book&&!window.dispatchEvent(new Event('dragonGalleryBack',{cancelable:true})))return;else if(writingFocus)setWritingFocus(false);else if(book)void leave(showShelf);else if(pendingPage)setPendingPage(null);else void leaveApp();};window.addEventListener('dragonBack',back);return()=>window.removeEventListener('dragonBack',back)},[dismissCardMenu,lookup,reading,drawer,closeDrawer,advanced,settings,updating,creating,audit,job,card,writingFocus,book,pendingPage,leave,showShelf]);
 useLayoutEffect(()=>{offsets.current={}},[book?.id,volume]);
 useLayoutEffect(()=>{
  window.scrollTo({top:book?offsets.current[tab]??0:0,behavior:'instant'});
 },[book?.id,volume,tab,pendingPage]);
 const current=useRef<string|undefined>(book?.id);current.current=book?.id;
 useEffect(()=>{
  let mounted=true;
  const check=()=>void takeCreationLink().then(link=>{if(mounted&&link)setCreationLink(link);}).catch(()=>{});
  window.addEventListener('dragonCreationLink',check);
  check();
  return()=>{mounted=false;window.removeEventListener('dragonCreationLink',check);};
 },[]);
 useEffect(()=>{
  if(!creationLink||loadingShelf||updating)return;
  let live=true;
  const {projectId,jobId}=creationLink;
  void (async()=>{
   try{
    const task=await request('job.read',{projectId,jobId,summaryOnly:true});
    const work=current.current===projectId?null:(await request('library.list')).works.find((item:R)=>item.id===projectId);
    if(!live)return;
    if(!work&&current.current!==projectId)throw Error('这条通知对应的作品已不存在');
    await leave(()=>{
     if(!live)return;
     if(work){setBook(work);setWorkspace(null);setPhase('');}
     if(work||task.task?.volume)setVolume(task.task?.volume??'volume-01');
     setLookup(false);setDrawer(false);setPendingPage(null);setWritingFocus(false);setReading(null);
     setAdvanced(null);setSettings(false);setCreating(false);setAudit(null);setCard(null);
     setTab('history');setJob(task);
    });
   }catch(error){if(live)setError((error as Error).message);}
   finally{if(live)setCreationLink(null);}
  })();
  return()=>{live=false;};
 },[creationLink,loadingShelf,leave,updating]);
 const projectId=book?.id,openedJobId=job?.id,openedJobState=job?.state;
 const latestJob=openedJobId?workspace?.jobs?.find((item:R)=>item.id===openedJobId):null;
 const latestJobState=latestJob?.state;
 const jobReviewMessage=preparationReviewLabel(latestJob?.preparationReview??job?.preparationReview);
 useEffect(()=>{
  if(!projectId||!openedJobId||!latestJobState||latestJobState===openedJobState)return;
  let active=true;
  void request('job.read',{projectId,jobId:openedJobId,summaryOnly:true}).then(result=>{
   if(active)setJob(old=>old&&old.id===openedJobId&&old.state===openedJobState?result:old);
  }).catch(error=>{if(active)setError(error.message)});
  return()=>{active=false};
 },[projectId,openedJobId,openedJobState,latestJobState]);
 useEffect(()=>{document.documentElement.dataset.theme=dark?'dark':'light';remember('dragon-theme',dark?'dark':'light')},[dark]);
 const [shelfError,setShelfError]=useState('');
 const loadBooks=useCallback(async()=>{const data=await request('library.list');setWorks(data.works);setShelfError('')},[]);
 const loadShelf=useCallback(async()=>{
  setLoadingShelf(true);
  try{await loadBooks()}
  catch(error){setShelfError(error instanceof Error?error.message:'无法读取本地书架')}
  finally{setLoadingShelf(false)}
 },[loadBooks]);
 const [workspaceError,setWorkspaceError]=useState<{id:string;message:string}|null>(null);
 const workspaceRevision=useRef<{id:string;revision:number;sections?:R}|null>(null);
 const workspaceRead=useRef<{id:string;pending:boolean;promise:Promise<void>}|null>(null);
 const chapterChanges=useRef(0);
 const refresh=useCallback(()=>{
  if(!projectId||current.current!==projectId)return Promise.resolve();
  const id=projectId,inflight=workspaceRead.current;
  if(inflight&&inflight.id===id){inflight.pending=true;return inflight.promise}
  const read={id,pending:false,promise:Promise.resolve()};
  const update=async()=>{
   do{
    read.pending=false;
    const chapterState=chapterChanges.current;
    const known=workspaceRevision.current;
    const cached=known?.id===id?known:null;
    let next:R;
    try{
     next=await request('workspace.read',{projectId:id,knownRevision:cached?.revision,knownSections:cached?.sections});
     if(!cached&&!next.project)throw Error('工作区未完整载入，请重新读取作品。');
    }catch(error){
     if(current.current!==id||workspaceRead.current!==read)return;
     setWorkspaceError({id,message:(error as Error).message});
     throw error;
    }
    if(current.current!==id||workspaceRead.current!==read)return;
    if(chapterChanges.current!==chapterState){read.pending=true;continue}
    setWorkspaceError(old=>old?.id===id?null:old);
    if(next.unchanged)continue;
    workspaceRevision.current=typeof next.revision==='number'?{id,revision:next.revision,sections:next.sectionVersions}:null;
    setWorkspace(old=>old?.project?.id===id?{...old,...next}:next);
    if(next.project){
     const volumes=next.project.volumes;
     if(volumes?.length)setVolume(prev=>volumes.some((v:R)=>v.id===prev)?prev:volumes[0].id);
     setBook(old=>old&&old.id===id&&(old.title!==next.project.title||old.idea!==next.project.idea)?{...old,title:next.project.title,idea:next.project.idea}:old);
    }
   }while(read.pending);
  };
  workspaceRead.current=read;
  read.promise=update().finally(()=>{if(workspaceRead.current===read)workspaceRead.current=null});
  return read.promise;
 },[projectId]);
 const applyChapter=useCallback((id:string,update:R)=>{
  if(current.current!==id||!update.chapter)return;
  const chapter=update.chapter;
  chapterChanges.current++;
  setWorkspace(previous=>{
   if(previous?.project.id!==id)return previous;
   const chapters:R[]=previous.chapters??[];
   const index=chapters.findIndex(item=>item.volume===chapter.volume&&item.number===chapter.number);
   if(index>=0&&chapters[index].version===chapter.version&&chapters[index].adopted===chapter.adopted)return previous;
   const next=chapters.slice();
   if(index<0)next.push(chapter);else next[index]=chapter;
   return {...previous,chapters:next};
  });
 },[]);
 useEffect(()=>{void loadShelf()},[loadShelf]);
 useLayoutEffect(()=>{
  setWorkspace(null);setWorkspaceError(null);
  void refresh().catch(()=>{});
  // An incremental reply belongs to this opening of the book, even if the same ID is reopened.
  return()=>{workspaceRead.current=null;workspaceRevision.current=null};
 },[refresh]);
 useEffect(()=>{
  let cleanup:(()=>void)|undefined,disposed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  void subscribe(event=>{
   if(event.type==='app-error'){setError(event.data.message);return}
   if(event.projectId!==current.current)return;
   if(event.type==='chapter'){
    applyChapter(event.projectId,event.data);
    if(!event.data.workflowChanged)return;
   }else if(event.type!=='workspace'&&event.type!=='library'&&event.type!=='reconnect')return;
   if(!timer)timer=setTimeout(()=>{timer=undefined;void refresh().catch(e=>setError(e.message))},350);
  }).then(fn=>{if(disposed)fn();else cleanup=fn});
  return()=>{disposed=true;cleanup?.();clearTimeout(timer)};
 },[refresh,applyChapter]);
 // Native events drive updates. Poll infrequently to recover from a missed event.
 const running=useMemo(()=>workspace?.jobs?.find((j:R)=>j.state==='running'),[workspace?.jobs]);
 const hasRunningJob=!!running;
 useEffect(()=>{
  const update=()=>{if(document.visibilityState==='visible')void refresh().catch(e=>setError(e.message))};
  document.addEventListener('visibilitychange',update);
  const interval=hasRunningJob?setInterval(update,6000):undefined;
  return()=>{document.removeEventListener('visibilitychange',update);clearInterval(interval)};
 },[hasRunningJob,refresh]);
 const run=async(fn:()=>Promise<unknown>,update:'none'|'workspace'|'library'='workspace')=>{
  if(busy)return;
  setBusy(true);setError('');
  try{await fn();if(update!=='none')await refresh();if(update==='library')await loadBooks()}
  catch(e:any){setError(e.message??t('操作失败'))}finally{setBusy(false)}
 };
 const chapterSaved=useCallback((result:R)=>{
  if(!projectId)return;
  applyChapter(projectId,result);
  if(result.workflowChanged)void refresh().catch(e=>setError(e.message));
 },[projectId,applyChapter,refresh]);
 const [starting,setStarting]=useState(false);
 const startTask=async(input:R,notice='任务已开始，可在创作记录查看',onStarted?:()=>void)=>{
  if(busy||starting)return;
  setStarting(true);setError('');
  try{
   try{await request('workflow.start',input)}catch(error){if(onStarted)throw error;setError((error as Error).message);return;}
   onStarted?.();setNotice(notice);
   await refresh().catch(error=>setError(error.message));
  }finally{setStarting(false)}
 };
 const enter=(work:R)=>{setBook(work);setVolume('volume-01');setPhase('');setTab(pendingPage??'creation');setPendingPage(null)};
 const selectedVolume=workspace?.project?.volumes?.find((v:R)=>v.id===volume),gate=workspace?.workflowGate?.volumes?.find((v:R)=>v.id===volume);
 const volumePhases=volume==='volume-01'?phases:laterVolumePhases;
 const nextPhase=volumePhases.find(([id])=>gate?.phases?.[id]?.navigationAllowed===true&&!gate.phases[id].complete)?.[0];
 const selectedPhase=gate?.phases?.[phase]?.navigationAllowed===true?phase:
  nextPhase??volumePhases.filter(([id])=>gate?.phases?.[id]?.navigationAllowed===true).at(-1)?.[0]??volumePhases[0][0];
 const completedPhases=volumePhases.filter(([id])=>gate?.phases?.[id]?.navigationAllowed===true&&gate.phases[id].complete).length;
 const adoptCandidateBatch=(jobId:string,expectedCandidatesVersion:string="")=>{
  if(starting||running)return;
  void run(async()=>{
   await request('candidates.adopt',{projectId:book!.id,jobId,expectedCandidatesVersion});
   setJob(null);setNotice(t('候选已正式采纳'));
  });
 };
 // Slow bridge reads must not open a dialog over a different book or page.
 const panelScope=useRef(0);
 useLayoutEffect(()=>()=>{panelScope.current++},[projectId,volume,tab,phase,openedJobId,settings,advanced,reading]);
 const loadPanel=(method:string,input:R,show:(result:R)=>void)=>void run(async()=>{
  const scope=panelScope.current;
  try{
   const result=await request(method,{projectId:book!.id,...input});
   if(scope===panelScope.current)show(result);
  }catch(error){if(scope===panelScope.current)throw error}
 },'none');
 const openJob=(id:string)=>loadPanel('job.read',{jobId:id,summaryOnly:true},setJob);
 const showAudit=(task:R,stillCurrent?:()=>boolean)=>loadPanel('prompt.preview',{task},result=>{
  if(!stillCurrent||stillCurrent())setAudit(result);
 });
 const activePage=book?tab:'shelf';
 const openMaterial=(c:R,editOnOpen=false)=>loadPanel('card.read',{cardId:c.id},full=>{
  const target={...full,editOnOpen};
  if(full.type==='character')setAdvanced({kind:'character',target});
  else if(full.type==='world')setAdvanced({kind:'card',target});
  else if(full.type==='chapter-collection')setAdvanced({kind:'outline-card',target});
  else setCard(target);
 });
 const deleteMaterial=(c:R)=>loadPanel('card.delete-preview',{cardId:c.id},deletion=>{
  setAdvanced({kind:'card-delete',target:{...c,deletion}});
 });
 const openCandidate=(candidate:R,action:'edit'|'remove')=>{
  if(!job)return;
  setAdvanced({kind:'candidate',target:{...job,candidateAction:{candidate,action}}});
  setJob(null);
 };
 const openWorkshopCandidate:OpenWorkshopCandidate=(id,card,action)=>{
  if(card&&action==='view'){
   loadPanel('candidates.preview.read',{jobId:id,candidateId:card.id},result=>{
    setAdvanced({kind:'candidate-view',target:{...result.card,jobId:id}});
   });
   return;
  }
  loadPanel('job.read',{jobId:id,summaryOnly:true},detail=>{
   const candidate=card&&detail.candidates?.cards?.find((item:R)=>item.id===card.id&&!detail.adoptedIds?.[item.id]);
   if(detail.candidatesDiscarded||card&&(!candidate||detail.adopted))throw Error('这张候选已采纳或移除');
   setAdvanced({kind:'candidate',target:candidate?{...detail,candidateAction:{candidate,action}}:detail});
  });
 };
 const bookFromShelf=advanced?.kind==='book-edit'||advanced?.kind==='book-delete'?advanced.target:null;
 if(loadingShelf)return null;
 return <div data-layout={layout} data-route={book?tab:"shelf"} className={book?'app workspace-app':'app'}>
   <header className="topbar">
    <button ref={menuButton} className="icon menu-toggle" aria-label={t("打开导航")} aria-haspopup="dialog" aria-expanded={drawer} aria-controls={drawer?'navigation-drawer':undefined} onClick={()=>setDrawer(true)}><Menu size={21}/></button>
    {!book&&<img className="brand-mark" src="./dragon-mark.svg" alt=""/>}
    <div className="top-title">{book?<><h1>{destinationLabel(tab)}</h1><small>{book.title}</small></>:<><strong>{t("龙娘代写")}</strong><span className="bookplate" aria-hidden="true">{getLanguage() === "en" ? "AI NOVEL STUDIO" : "DRAGON NOVEL"}</span></>}</div>
    <div className="top-actions">
    {book&&<button className="icon" aria-label={t("作品与备份")} onClick={()=>void leave(()=>setAdvanced({kind:'book'}))}><MoreHorizontal size={20}/></button>}
    <button className="icon" aria-label={t("切换主题")} aria-pressed={dark} onClick={()=>setDark(!dark)}>{dark?<Sun size={20}/>:<Moon size={20}/>}</button>
    <button className="icon" aria-label={t("设置")} onClick={()=>setSettings(true)}><Settings size={20}/></button>
    </div>
   </header>
  {!isNative&&<div className="preview-banner">{t("手机界面预览 · 创作与本地保存请使用 Android 应用")}</div>}
  <main>
   {!book?<Bookshelf works={works} loading={loadingShelf} loadError={shelfError} retry={()=>void loadShelf()} selection={pendingPage?destinationLabel(pendingPage):undefined} search={search} setSearch={setSearch} open={enter} resume={(work,id)=>{enter(work);setVolume(id);setTab('prose')}} edit={work=>setAdvanced({kind:'book-edit',target:work})} remove={work=>setAdvanced({kind:'book-delete',target:work})} create={()=>setCreating(true)} importBook={()=>setAdvanced({kind:'import'})}/>
    :!workspace?workspaceError?.id===book.id?
     <div className="empty"><p role="alert">{workspaceError?.message}</p><Button secondary onClick={()=>{
      setWorkspaceError(null);void refresh().catch(()=>{});
     }}>{t("重新打开作品")}</Button></div>:<div className="empty" role="status">{t("正在打开书房…")}</div>:<>
    <div className="work-context">
     <div className="volume-control"><span className="volume-emblem"><BookOpen size={17} aria-hidden="true"/></span><select aria-label={t("当前卷")} value={volume} onChange={e=>{const next=e.target.value;void leave(()=>{setVolume(next);setPhase('')})}}>{workspace.project.volumes.map((v:R)=><option key={v.id} value={v.id}>{v.title} · {v.chapterCount} {t("章")}</option>)}</select></div>
     {gate&&<button type="button" aria-label={gate.preparationComplete?t("本卷准备就绪，查看工坊"):t("本卷准备进度，查看工坊")} onClick={()=>navigate('creation')} className={`volume-progress ${gate.preparationComplete?'ready':''}`}>
      <small>{gate.preparationComplete?t("准备就绪"):t("准备 {0}/{1}", completedPhases, volumePhases.length)}</small>
      <progress aria-label={t("本卷准备进度")} value={gate.preparationComplete?volumePhases.length:completedPhases} max={volumePhases.length}/>
     </button>}
     {['creation','outline','characters','world','presets'].includes(tab)&&<button className="icon layout-switch" aria-label={layout==='grid'?t("切换为列表"):t("切换为卡片")} onClick={()=>setLayout(layout==='grid'?'list':'grid')}>{layout==='grid'?<LayoutList size={19}/>:<LayoutGrid size={19}/>}</button>}
    </div>
    {running&&<button className="active-task" onClick={()=>openJob(running.id)}>
      <div><strong><span className="pulse"/>{t("龙娘正在创作")}</strong><small>{jobVolume(running)&&jobVolume(running)+' · '}{jobTitle(running)}</small>
       {runningStage(running)&&<span className="stage-detail">{runningStage(running)}</span>}
      </div>
      <img src="./dragon-muse.webp" alt=""/><ChevronRight size={18}/>
    </button>}
    <WritingPane key={'create:'+book.id+':'+volume} active={tab==='creation'}><Creation key={volume} {...{phase:selectedPhase,setPhase,gate,volume,volumePhases,busy:busy||starting,starting,running,nextPhase}} openMaterial={openMaterial} openHistory={()=>navigate('history')} preview={(task:R)=>showAudit(task)} start={(task:R)=>void startTask({projectId:book.id,task})} skip={()=>void run(async()=>{await request('phase.skip',{projectId:book.id,volume,phase:selectedPhase});setPhase('');setNotice(t('已确认无需新增'))})} cards={workspace.project.cards} unitCount={(selectedVolume?.chapterCount??15)/15} projectId={book.id} onError={setError} changed={refresh} jobs={workspace.jobs} openJob={openJob} openWorkshopCandidate={openWorkshopCandidate} adoptCandidateBatch={adoptCandidateBatch}/></WritingPane>
    <WritingPane key={'write:'+book.id+':'+volume} active={tab==='prose'}><Editor cards={workspace.project.cards} key={`${book.id}:${volume}`} projectId={book.id} volume={volume} count={selectedVolume?.chapterCount??15} policy={workspace.project.validationPolicy} registerFlush={registerFlush} deletions={workspace.project.chapterDeletions} chapterIndex={workspace.chapters} volumes={workspace.project.volumes} openReader={setReading} prepared={!!gate?.preparationComplete} running={running} starting={starting} focus={writingFocus} setFocus={setWritingFocus} onError={setError} onSaved={refresh} onChapterSaved={chapterSaved} start={(task:R,version:string|null,extra:R={})=>void startTask({projectId:book.id,task,expectedChapterVersion:version,...extra})} preview={showAudit}/></WritingPane>
    {tab==='outline'&&<><OutlinePanel key={volume} remove={deleteMaterial} project={workspace.project} volume={volume} onError={setError} changed={refresh}/></>}
    {tab==='characters'&&<><SectionLinks links={characterSections}/><Materials key={volume} cards={workspace.project.cards} volume={volume} type="character" creation={{projectId:book.id,locked:gate?.phases?.P2?.navigationAllowed!==true,disabled:!!running||busy||starting,onError:setError,changed:refresh}} empty={t("本卷还没有正式人物。")} open={openMaterial} remove={deleteMaterial} portrait={c=>setAdvanced({kind:'portrait',target:c})}/><React.Suspense fallback={<p className="hint" id="sources" role="status">{t("正在打开角色来源…")}</p>}><CharacterSources key={volume} projectId={book.id} volume={volume} cards={workspace.project.cards} onError={setError} changed={refresh}/></React.Suspense></>}
    {tab==='world'&&<><SectionLinks links={worldSections}/><Materials key={volume} cards={workspace.project.cards} volume={volume} type="world" creation={{projectId:book.id,locked:gate?.phases?.P3?.navigationAllowed!==true,disabled:!!running||busy||starting,onError:setError,changed:refresh}} empty={t("本卷还没有世界条目。")} open={openMaterial} remove={deleteMaterial}/><MemoryPanel key={volume} open={openMaterial} remove={deleteMaterial} project={workspace.project} volume={volume} onError={setError} changed={refresh} running={!!running}/><React.Suspense fallback={<p id="worldbooks" className="hint" role="status">{t("正在打开世界书…")}</p>}><WorldbookWorkshop key={book.id} projectId={book.id} onError={setError} changed={refresh}/></React.Suspense></>}
    {tab==='presets'&&<><React.Suspense fallback={<p className="hint" role="status">{t("正在打开预设工坊…")}</p>}><PresetWorkshop key={book.id} projectId={book.id} onError={setError} changed={refresh}/></React.Suspense></>}
    {tab==='history'&&<div className="route-heading"><h2>{t("任务列表")} <small>{workspace.jobs.length}</small></h2><button className="text-button" onClick={()=>setAdvanced({kind:'audit'})}><Eye size={17}/>{t("提示词审计")}</button></div>}
    {tab==='history'&&<JobHistory jobs={workspace.jobs} volume={volume} open={openJob}/>}
   </>}
  </main>
  {book&&<WorkspaceNav active={tab} navigate={navigate} expanded={lookup} lookup={()=>setLookup(true)}/>}
  {lookup&&book&&workspace&&<ReferenceShelf key={book.id} projectId={book.id} cards={workspace.project.cards} volume={volume} close={()=>setLookup(false)}
   navigate={id=>{setLookup(false);navigate(id)}} open={card=>{setLookup(false);void leave(()=>openMaterial(card))}}/>}
  {reading&&book&&<React.Suspense fallback={<p className="hint" role="status">{t("正在打开阅读模式…")}</p>}><Reader projectId={book.id} bookTitle={book.title} session={reading} close={()=>setReading(null)}/></React.Suspense>}
  {drawer&&<NavigationDrawer workTitle={book?.title} active={activePage} close={closeDrawer} navigate={navigate}/>}
  {error&&<div className="toast error" role="alert"><span>{t(error)}</span><button aria-label={t("关闭错误")} onClick={()=>setError('')}><X size={18}/></button></div>}
  <UpdateNotice kind="android" hidden={!!(error||notice||settings||creating||advanced||reading||drawer||lookup)} open={()=>setSettings(true)}/>
  {notice&&!error&&<div className="toast" role="status"><span>{t(notice)}</span><button aria-label={t("关闭提示")} onClick={()=>setNotice('')}><X size={18}/></button></div>}
  {creating&&<NewBookModal onError={setError} close={()=>setCreating(false)} busy={busy} create={value=>void run(async()=>{const result=await request('library.create',value);setCreating(false);enter(result.work)},'library')}/>}
  <React.Suspense fallback={<div className="toast" role="status">{t("正在打开…")}</div>}>
  {advanced&&<AdvancedPanel key={`${advanced.kind}:${advanced.target?.id??''}`} kind={advanced.kind} target={advanced.target} openWorkshopCandidate={openWorkshopCandidate} book={bookFromShelf??book} workspace={bookFromShelf?null:workspace} volume={volume} close={()=>setAdvanced(null)} onError={setError} changed={async()=>{try{await refresh()}catch(e:any){if(e.code==='NOT_FOUND'){setBook(null);setWorkspace(null)}else throw e}if(advanced.kind.startsWith('book'))await loadBooks()}} imported={work=>{enter(work);void loadBooks()}}/>}
  {settings&&<React.Suspense fallback={null}><ModelSettings updating={updating} setUpdating={setUpdating} dark={dark} onTheme={setDark} blocked={!!(busy||starting||running)} prepare={async()=>!beforeLeave.current||await beforeLeave.current()} extra={(kind:string)=>{setSettings(false);setAdvanced({kind})}} close={()=>setSettings(false)} onError={setError}/></React.Suspense>}
  {audit&&book&&<PromptAuditDialog key={audit.mobilePreview.id} projectId={book.id} preview={audit} close={()=>setAudit(null)}
   sending={starting} sendDisabled={busy||!!running} send={()=>startTask({...audit.mobilePreview.input,previewId:audit.mobilePreview.id,
    expectedChapterVersion:audit.mobilePreview.expectedChapterVersion,expectedDeletionVersion:audit.mobilePreview.expectedDeletionVersion},
    '已按这份预览开始创作',()=>setAudit(null))}
   recompile={async()=>{const fresh=await request('prompt.preview',audit.mobilePreview.input);setAudit(value=>value?.mobilePreview.id===audit.mobilePreview.id?fresh:value);}}/>}
  </React.Suspense>
  {job&&<Sheet title={t("创作记录")} close={()=>setJob(null)}><div className="stat-row"><strong>{t(status[job.state]??job.state)}</strong><span>{job.candidatesDiscarded?t("剩余候选已放弃"):job.adopted?t("候选已采纳"):''}</span></div><ModelUsage job={job}/>{jobReviewMessage&&<p className="hint" role="status">{jobReviewMessage}</p>}{job.reviewResult&&<p className="hint">{job.adopted?t("校验结果已采纳。"):job.reviewResult.changed?t("已生成校验建议，正文仍保留原版本。"):t("校验完成，未建议修改正文。")}</p>}{job.reviewResult?.changed&&<details><summary>{t("查看校验前正文")}</summary><Markdown text={job.reviewResult.originalText}/></details>}{job.reason&&<p className="hint">{job.reason}</p>}<div className="actions"><Button secondary onClick={()=>{setAdvanced({kind:'audit',target:job});setJob(null)}}>{t("分区提示词审计")}</Button>{job.kind==='preparation'&&!job.candidatesDiscarded&&<Button secondary disabled={job.state==='running'} onClick={()=>{setAdvanced({kind:'candidate',target:job});setJob(null)}}>{t("候选编辑 / 合并 / 检查报告")}</Button>}{job.state==='running'&&<><Button onClick={()=>void run(async()=>{await request('workflow.pause',{projectId:book!.id,jobId:job.id});setJob(await request('job.read',{projectId:book!.id,jobId:job.id,summaryOnly:true}))})}><Pause size={16}/>{job.kind==='prose'?t("完成当前请求后暂停"):t("暂停任务")}</Button><Button secondary onClick={()=>void run(async()=>{await request('workflow.stop',{projectId:book!.id,jobId:job.id});setJob(await request('job.read',{projectId:book!.id,jobId:job.id,summaryOnly:true}))})}>{t("立即停止并保留片段")}</Button></>}{['failed','paused','interrupted'].includes(job.state)&&<Button onClick={()=>void run(async()=>{await request('workflow.resume',{projectId:book!.id,jobId:job.id});setJob(null)})}>{job.preparationReview?t("继续复核"):t("重新发送未完成请求")}</Button>}{job.candidates?.cards?.length>0&&!job.candidatesDiscarded&&!job.adopted&&job.state==='completed'&&<Button disabled={busy||starting||!!running} onClick={()=>adoptCandidateBatch(job.id,job.candidatesVersion)}><Check size={16}/>{t("采纳这组候选")}</Button>}{job.reviewResult?.changed&&!job.adopted&&job.state==='completed'&&<Button disabled={busy||!!running} onClick={()=>void run(async()=>{
    await request('validation.adopt',{projectId:book!.id,jobId:job.id});setJob(null);setNotice(t('已采纳校验建议'));
   })}><Check size={16}/>{t("采纳校验建议")}</Button>}<Button secondary onClick={()=>openJob(job.id)}>{t("刷新状态")}</Button></div>{job.candidates&&<RecordCards key={job.id} cards={job.candidates.cards??[]} render={(c:R)=><article className="content-card" key={c.id}
    {...(job.candidatesDiscarded||job.adopted||job.adoptedIds?.[c.id]||job.state==='running'?{}:bind({title:c.title,edit:()=>openCandidate(c,'edit'),remove:()=>openCandidate(c,'remove')}))}
    tabIndex={job.candidatesDiscarded||job.adopted||job.adoptedIds?.[c.id]||job.state==='running'?undefined:0}>
    <h3>{c.title}</h3>{job.candidatesDiscarded&&<small>{job.adoptedIds?.[c.id]?t("已采纳"):t("已放弃")}</small>}<RecordText text={c.content??""}/>
   </article>}/>}{!job.candidates&&<pre className="output">{job.output||t("暂无任务输出")}</pre>}</Sheet>}
  {card&&<CardEditor card={card} close={()=>setCard(null)} save={(title:string,content:string)=>void run(async()=>{await request('card.save',{projectId:book!.id,cardId:card.id,expectedVersion:card.version,title,content});setCard(null)})} busy={busy}/>}
 </div>;
}
function preparationReviewLabel(review?:R){
 const remaining=typeof review?.remaining==='number'&&review.remaining>0?' · 剩余 '+review.remaining+' 项':'';
 if(review?.state==='repairing')return '自动复核并改进 · 第 '+review.round+' 轮'+remaining;
 if(review?.state==='retrying')return '已完成 '+review.finishedRounds+' 轮'+remaining+' · 准备继续';
 if(review?.state==='checking')return '正在检查候选';
 if(review?.state==='passed')return review.finishedRounds?'自动改进后已通过检查':'候选已通过检查';
 if(review?.state==='needs-review')return '仍有 '+review.remaining+' 项未通过';
 if(review?.state==='interrupted')return '复核中断 · 已保留上次检查结果';
 return '';
}
function runningStage(job:R){
 const review=preparationReviewLabel(job.preparationReview);
 if(review)return review;
 const stage=String(job.executionStage??'');
 const chapter=stage.match(/^(\d+):(generate|regenerate|outline|validation-(\d+))$/);
 if(chapter){
  const action=chapter[3]?'校验第 '+chapter[3]+' 轮':chapter[2]==='outline'?'生成章纲':chapter[2]==='regenerate'?'重新生成正文':'生成正文';
  return '第 '+chapter[1]+' 章 · '+action;
 }
 const memory=stage.match(/:(\d+):memory-\d+$/);
 return memory?'生成第 '+memory[1]+' 单元记忆':'';
}
function jobVolume(job:R){
 const volume=job.volume||job.task?.volume;
 const index=typeof volume==='string'&&volume.match(/^volume-(\d+)$/);
 return index?'第 '+Number(index[1])+' 卷':'';
}
const historyDate=new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',year:'numeric',hour12:false});
function localDate(value:string){
 const timestamp=Date.parse(value);
 return Number.isFinite(timestamp)?historyDate.format(timestamp):'时间未记录';
}
function JobHistory({jobs,volume,open}:{jobs:R[];volume:string;open:(id:string)=>void}){
 const [query,setQuery]=useState(''),[state,setState]=useState('all'),[kind,setKind]=useState('all'),[local,setLocal]=useState(false),[limit,setLimit]=useState(20);
 const term=React.useDeferredValue(query).trim().toLowerCase();
 const matches=useMemo(()=>jobs.filter(job=>(kind==='all'||(job.checkOnly?'validation':job.kind??job.task?.kind)===kind)&&
  (!local||(job.volume||job.task?.volume)===volume)&&
  (!term||[jobTitle(job),job.reason,jobVolume(job),job.volume,job.task?.volume,t(status[job.state]??'')].join(' ').toLowerCase().includes(term))),[jobs,kind,local,volume,term]);
 const rows=useMemo(()=>state==='all'?matches:matches.filter(job=>job.state===state),[matches,state]);
 const totals=useMemo(()=>{
  const counts:Record<string,number>={};
  for(const job of matches)counts[job.state]=(counts[job.state]??0)+1;
  return counts;
 },[matches]);
 return <section className="work-history" aria-label={t("任务列表")}>
  <div className="record-filters">
   <div className="record-summary" role="group" aria-label={t("按状态快速筛选")}>
    {Object.entries({all:'全部',...status}).map(([key,label])=>key==='all'||totals[key]||state===key?
     <button key={key} data-state={key} aria-pressed={state===key} onClick={()=>{setState(state===key?'all':key);setLimit(20)}}>
      <span>{t(label)}</span> <strong>{key==='all'?matches.length:totals[key]??0}</strong>
     </button>:null)}
   </div>
   <label className="search"><Search size={18}/><input type="search" aria-label={t("查找创作记录")} placeholder={t("卷、章节、阶段或错误原因")} value={query} onChange={e=>{setQuery(e.target.value);setLimit(20)}}/></label>
   <div className="history-options">
    <label><select aria-label={t("任务类型")} value={kind} onChange={e=>{setKind(e.target.value);setLimit(20)}}>
     <option value="all">{t("全部类型")}</option>{[['preparation','创作准备'],['prose','正文创作'],['validation','正文校验'],['unit-memory','单元记忆'],['portrait','立绘'],['portrait-prompt','立绘提示词']].map(([key,label])=><option value={key} key={key}>{t(label)}</option>)}
    </select></label>
    <label className="check-row"><input type="checkbox" checked={local} onChange={e=>{setLocal(e.target.checked);setLimit(20)}}/>{t("只看当前卷")}</label>
   </div>
   {(state!=='all'||kind!=='all'||local||query)&&<div className="record-stats"><small>{t("显示")} {rows.length} / {jobs.length} {t("条")}</small>
   <button className="text-button reset-filter" onClick={()=>{setState('all');setKind('all');setQuery('');setLocal(false);setLimit(20)}}>{t("重置筛选")}</button></div>}
  </div>
  {rows.slice(0,limit).map(job=><button className="journal-card" data-state={job.state} key={job.id} onClick={()=>open(job.id)}>
   <div className="journal-icon">{job.state==='completed'?<CircleCheck size={20}/>:job.state==='failed'?<CircleAlert size={20}/>:job.state==='running'?<Sparkles size={20}/>:<Clock3 size={20}/>}</div><div><h3>{jobTitle(job)}</h3>
    <small className="record-details"><span>{t(status[job.state]??job.state)}</span>{jobVolume(job)&&<b>{jobVolume(job)}</b>}{job.candidatesDiscarded?<b>{t("剩余已放弃")}</b>:job.adopted&&<b>{t("已采纳")}</b>}{job.createdAt&&<time>{localDate(job.createdAt)}</time>}</small>
    {(job.reason||preparationReviewLabel(job.preparationReview)||job.state==='running')&&<p>{job.reason||(job.state==='running'?runningStage(job):preparationReviewLabel(job.preparationReview))}</p>}</div><ChevronRight size={16}/>
  </button>)}
  {!rows.length&&<p className="gallery-empty">{jobs.length?t("没有符合筛选条件的记录。"):t("开始创作后，过程会留在这里。")}</p>}
  {rows.length>limit&&<Button secondary onClick={()=>setLimit(limit+20)}>{t("显示更多记录")}</Button>}
 </section>;
}
function Creation({phase,setPhase,gate,volume,volumePhases,busy,starting,running,preview,start,skip,jobs,openJob,projectId,onError,changed,cards,unitCount,nextPhase,openMaterial,openHistory,openWorkshopCandidate,adoptCandidateBatch}:any){
 const [manual,setManual]=useState<Record<string,string>>({}),[manualBusy,setManualBusy]=useState(false);
 const [shownCards,setShownCards]=useState({phase,limit:24});
 const [requirements,setRequirements]=useState<Record<string,string>>({});
 const instructions=requirements[phase]??'';
 const step=gate?.phases?.[phase];
 const allowed=step?.navigationAllowed===true;
 const complete=allowed&&step?.complete===true;
 const [reference,setReference]=useState('');
 const hasCount=phase==='P2'&&reference.trim()!=='';
 const invalidCount=hasCount&&(!Number.isInteger(Number(reference))||Number(reference)<1||Number(reference)>150);
 const task={kind:'preparation',phase,volume,instructions,targetLength:2500,...(hasCount?{count:Number(reference)}:{})};
 const cardType:Record<string,string>={P0:'direction',P1:'story',P2:'character',P3:'world',P4:'volume-outline',P5:'unit',P6:'chapter-collection'};
 const type=cardType[phase];
 const savedCards:R[]=useMemo(()=>cards.filter((c:R)=>c.type===type&&(!c.volume||c.volume===volume)),[cards,type,volume]);
 const relevant=useMemo(()=>jobs.filter((j:R)=>j.task?.phase===phase&&j.task?.volume===volume),[jobs,phase,volume]);
 const savedLimit=shownCards.phase===phase?shownCards.limit:24;
 const savedRows=useMemo(()=>savedCards.slice(0,savedLimit).map(card=>
  <GalleryCard key={card.id} title={card.title} icon={Feather} label={step?.staleCardIds?.includes(card.id)?t("待复核"):t("已保存")}
   summary={cardExcerpt(card.content)} open={()=>openMaterial(card)}/>),[savedCards,savedLimit,step?.staleCardIds,openMaterial]);
 const candidateJob=relevant.find((j:R)=>(j.kind??j.task?.kind)==='preparation'&&j.state==='completed');
 const closeManual=()=>setManual(current=>{const next={...current};delete next[phase];return next});
 const manualCall=async(fn:()=>Promise<void>)=>{
  setManualBusy(true);
  try{await fn()}catch(e:any){onError(e.message)}finally{setManualBusy(false)}
 };
 const [collapsedPhase,setCollapsedPhase]=useState('');
 const collapsed=collapsedPhase===phase;
 return <>
  <section className="phase-panel" aria-label={t("本卷准备流程")}>
   <nav className="phase-strip" data-steps={volumePhases.length} aria-label={t("创作准备阶段")}>
   {volumePhases.map(([id,title]:string[])=>{
    const step=gate?.phases?.[id];
    const ready=step?.navigationAllowed===true;
    const done=ready&&step?.complete===true;
    return <button key={id} type="button" className={done?'complete':ready?'available':'waiting'} aria-current={phase===id?'step':undefined}
     disabled={!ready} onClick={()=>setPhase(id)} aria-label={`${id} ${t(title)} · ${done?t('已完成'):ready?t('可以开始'):t('等待前置准备')}`}>
     <span aria-hidden="true">{done?<Check size={16}/>:ready?id:<LockKeyhole size={14} strokeWidth={1.7}/>}</span><b className="short-step">{t(shortPhase[id])}</b><b className="full-step">{t(title)}</b>
    </button>;
   })}
   </nav>
  </section>
  <section className="creation-panel workshop-panel">
   <div className="section-heading workshop-title">
    <div className="workshop-stage">
     <div className="stage-status"><small>{phase}</small>
      <span className={complete?'is-ready':allowed?'':'is-waiting'}>{complete?t("已完成"):allowed?t("可以开始"):t("等待前置准备")}</span>
     </div>
     <h2>{t(phases.find(([id])=>id===phase)?.[1])}</h2>
    </div>
    <img className="stage-muse" src="./dragon-muse.webp" alt="" decoding="async"/>
    <button className="icon collapse-stage" aria-expanded={!collapsed} aria-label={collapsed?t("展开创作区"):t("收起创作区")} onClick={()=>setCollapsedPhase(collapsed?'':phase)}>{collapsed?<ChevronDown size={19}/>:<ChevronUp size={19}/>}</button>
   </div>
   {!collapsed&&<>
   <p className="workshop-guidance">{t(phaseGuidance[phase])}</p>
   {allowed&&typeof step.savedCount==='number'&&<p className="hint">{t("已保存")} {step.savedCount}{typeof step.expectedCount==='number'?' / '+step.expectedCount:''} {t("项")}{step.staleCardIds?.length?' · '+step.staleCardIds.length+t(' 项待复核'):''}</p>}
   {allowed&&nextPhase&&nextPhase!==phase&&<Button secondary onClick={()=>setPhase(nextPhase)}>{t("继续准备 ·")} {t(phases.find(([id])=>id===nextPhase)?.[1])}</Button>}
   {!allowed&&<p className="hint">{gate?.unlocked===false?t("请先完成前一卷的创作。"):t("请先保存并完成前面的准备阶段。")}</p>}
   {phase==='P2'&&<label className="character-reference">{t("参考人数（可留空）")}
    <input type="number" inputMode="numeric" min={1} max={150} value={reference} disabled={!allowed} aria-invalid={invalidCount} onChange={e=>setReference(e.target.value)} placeholder={t("按剧情需要生成")}/>
    <small className="hint" role={invalidCount?'alert':undefined}>{invalidCount?t("请输入 1–150 的整数，或留空。"):t("人数仅供参考，龙娘会结合已有角色按需增减。")}</small>
   </label>}
   <label className="prompt-field"><span>{t("补充给龙娘的要求")} <small aria-hidden="true">{t("选填")}</small></span><textarea aria-label={t("补充给龙娘的要求")} rows={3} disabled={!allowed} value={instructions} onChange={e=>setRequirements(current=>({...current,[phase]:e.target.value}))} placeholder={t(phasePrompts[phase])}/></label>
   <div className="actions workshop-actions">
    <Button disabled={busy||!!running||!allowed||invalidCount} onClick={()=>start(task)}><Sparkles size={17}/>{starting?t("正在准备请求…"):t("生成候选")}</Button>
    <Button secondary disabled={busy||manualBusy||!!running||!allowed} onClick={()=>void manualCall(async()=>{
     const result=await request('preparation.template',{projectId,volume,phase});
     setManual(current=>({...current,[phase]:current[phase]??result.text}));
    })}><Feather size={16}/>{t("手动录入")}</Button>
    <Button secondary disabled={busy||!allowed||invalidCount} onClick={()=>preview(task)}><Eye size={17}/>{t("预览提示词")}</Button>
   </div>
   <p className="hint review-note" role={running?.task?.phase===phase?'status':undefined}>
    <ShieldCheck size={16} aria-hidden="true"/><span>{(running?.task?.phase===phase&&preparationReviewLabel(running.preparationReview))||t("自动复核至通过，采纳后才保存为正式资料。")}</span>
   </p>
   {['P2','P3'].includes(phase)&&<button className="text-button" disabled={busy||!!running||!gate?.phases?.[phase]?.completionAllowed} onClick={skip}>{t("确认本阶段无需新增")}</button>}
   </>}
  </section>
  {manual[phase]!==undefined&&<section className="creation-panel">
   <h3>{t("作者手动准备 ·")} {phase}</h3>
   <p className="hint">{t("填写完整设定后解析，检查并采纳。格式和阶段规则与生成候选一致。")}</p>
   <textarea aria-label={t("手动准备 JSON")} className="json-editor" rows={18} value={manual[phase]} onChange={e=>setManual({...manual,[phase]:e.target.value})}/>
   <div className="actions">
    <Button disabled={busy||manualBusy||!!running||!allowed} onClick={()=>void manualCall(async()=>{
     const result=await request('preparation.manual',{projectId,task,text:manual[phase]});
     closeManual();await changed();openJob(result.job.id);
    })}>{t("解析为待采纳候选")}</Button>
    <Button secondary onClick={closeManual}>{t("收起")}</Button>
   </div>
  </section>}
  {['P5','P6'].includes(phase)&&<Button secondary disabled={busy||!!running||!allowed} onClick={()=>{
   const type=phase==='P5'?'unit':'chapter-collection';
   const unitNumbers=Array.from({length:unitCount},(_,i)=>i+1).filter(n=>!cards.some((c:R)=>c.type===type&&c.volume===volume&&c.number===n));
   if(!unitNumbers.length){onError(t('本阶段没有缺失单元；修改过上游设定时请重新生成。'));return;}
   start({...task,unitNumbers});
  }}>{t("只补齐缺失单元")}</Button>}
  {candidateJob&&!candidateJob.candidatesDiscarded&&!candidateJob.adopted&&<WorkshopCandidates key={JSON.stringify([projectId,candidateJob.id,candidateJob.candidatesVersion])}
   projectId={projectId} jobId={candidateJob.id} open={openWorkshopCandidate} adoptAll={(id:string)=>adoptCandidateBatch(id,candidateJob.candidatesVersion)} busy={busy||!!running}/>}
  {!!savedCards.length&&<section className="route-section" aria-label={t("本阶段已保存资料")}><div className="section-heading"><h2>{t("已保存资料")}</h2><small>{savedCards.length} {t("项")}</small></div>
   <div className="gallery-grid">{savedRows}</div>
   {savedLimit<savedCards.length&&<button type="button" className="button secondary gallery-more"
    onClick={()=>setShownCards({phase,limit:savedLimit+24})}>{t("再显示")} {Math.min(24,savedCards.length-savedLimit)} {t("张资料")}</button>}
  </section>}
  <h2 className="subheading">{t("本阶段的创作")}</h2>
  {relevant.length?relevant.slice(0,6).map((j:R)=><button className="journal-card" key={j.id} onClick={()=>openJob(j.id)}>
   <span className="journal-icon"><ScrollText size={19}/></span>
   <div><h3>{t(status[j.state]??j.state)}{j.candidatesDiscarded?t(" · 剩余已放弃"):j.adopted?t(" · 已采纳"):''}</h3><small>{j.reason||preparationReviewLabel(j.preparationReview)||t("查看候选、原文与编译记录")}</small></div>
   <ChevronRight className="row-arrow" size={17}/>
  </button>):<div className="empty compact stage-empty"><Feather size={18}/><p>{t("这个阶段还没有创作记录。")}</p></div>}
  {relevant.length>6&&<Button secondary onClick={openHistory}>{t("打开完整创作记录")}</Button>}
 </>;
}
function VisiblePreview(props:React.ComponentProps<typeof LivePreview>){
 return React.useContext(PaneVisible)?<LivePreview {...props}/>:null;
}
function Editor({cards,projectId,volume,count,prepared,running,starting,onError,onSaved,onChapterSaved,start,preview,registerFlush,chapterIndex,policy,deletions,focus,setFocus,volumes,openReader}:any){
 const assistantHeading=useRef<HTMLHeadingElement>(null);
 const [attempt,retryRead]=useState(0),[readFailure,setReadFailure]=useState('');
 const [titles,setTitles]=useState<Record<number,string>>({});
 const collections=useMemo(()=>new Map<number,R>(cards.filter((c:R)=>c.volume===volume&&c.type==='chapter-collection').map((c:R)=>[c.number,c])),[cards,volume]);
 const collectionKey=useMemo(()=>JSON.stringify([...collections.values()].map(c=>[c.id,c.version])),[collections]);
 useEffect(()=>{
  if(collectionKey==='[]'){setTitles({});return}
  let active=true;
  void request('chapter.titles.read',{projectId,volume}).then(result=>{
   if(active)setTitles(result.titles??{});
  }).catch(()=>{if(active)setTitles({})});
  return ()=>{active=false};
 },[projectId,volume,collectionKey]);
 const [directory,setDirectory]=useState(false);
 const closeDirectory=useCallback(()=>setDirectory(false),[]);
 const [conflict,setConflict]=useState<R|null>(null),conflictRef=useRef<R|null>(null);
 const [batch,setBatch]=useState(1),[targetLength,setTargetLength]=useState(2500);
 const positionKey='dragon.chapter.position:'+projectId+':'+volume;
 const [number,setNumber]=useState(()=>{
  try{const previous=Number(localStorage.getItem(positionKey));return Number.isInteger(previous)&&previous>=1&&previous<=count?previous:1}
  catch{return 1}
 }),[wordCount,setWordCount]=useState(0),[version,setVersion]=useState<string|null>(null),[loaded,setLoaded]=useState(false),[saving,setSaving]=useState(false),[dirty,setDirty]=useState(false),[instructions,setInstructions]=useState('');
 const unitCard=collections.get(Math.ceil(number/15));
 const scrollOffset=useRef(0);
 const positions=useRef(new Map<number,{version:string|null;start:number;end:number;offset:number}>());
 const editor=useRef<HTMLTextAreaElement>(null),composing=useRef(false),textRef=useRef(''),versionRef=useRef<string|null>(null),deletionRef=useRef<string|null>(null),dirtyRef=useRef(false),saveRef=useRef<Promise<void>|null>(null),scope=useRef(0);
 const saveTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined),countTimer=useRef<ReturnType<typeof setTimeout>|undefined>(undefined);
 const countText=useCallback(()=>{
  const text=textRef.current;
  // One pass for the common BMP-only case. Count a surrogate pair as one character.
  let count=text.length;
  for(const match of text.matchAll(/\s+|[\uD800-\uDBFF][\uDC00-\uDFFF]/g)){
   count-=match[0].charCodeAt(0)>=0xd800&&match[0].charCodeAt(0)<=0xdbff?1:match[0].length;
  }
  setWordCount(count);
 },[]);
 const replaceText=useCallback((text:string)=>{
  textRef.current=text;
  if(editor.current)editor.current.value=text;
  clearTimeout(countTimer.current);countText();
 },[countText]);
 useEffect(()=>{
  const epoch=++scope.current;
  setLoaded(false);setReadFailure('');conflictRef.current=null;setConflict(null);
  setSyncFailure('');setSyncing(false);
  void request('chapter.read',{projectId,volume,number,editorOnly:true}).then(value=>{
   if(scope.current!==epoch)return;
   if(textRef.current!==value.text)replaceText(value.text);
   versionRef.current=value.version??null;deletionRef.current=value.deletionVersion??null;
   const prior=positions.current.get(number);
   const resume=prior&&prior.version===versionRef.current?prior:null;
   editor.current?.setSelectionRange(resume?.start??0,resume?.end??0);
   const nextOffset=resume?.offset??0;
   if(editor.current&&(nextOffset||scrollOffset.current)){
    editor.current.scrollTop=nextOffset;
    scrollOffset.current=nextOffset;
   }
   dirtyRef.current=false;setVersion(versionRef.current);setDirty(false);setLoaded(true);
  }).catch((e:any)=>{
   if(scope.current!==epoch)return;
   replaceText('');setReadFailure(e.message||'请稍后再试');
  });
  return()=>{scope.current++;clearTimeout(saveTimer.current);clearTimeout(countTimer.current);composing.current=false};
 },[projectId,volume,number,replaceText,attempt]);
 const save=useCallback(async(base?:R)=>{
  clearTimeout(saveTimer.current);
  if(!dirtyRef.current||composing.current||running||(conflictRef.current&&!base))return;
  if(saveRef.current){await saveRef.current;return}
  const content=textRef.current,epoch=scope.current;setSaving(true);
  let savedVersion=false;
  const operation=(async()=>{
   try{
    const saved=await request('chapter.save',{projectId,volume,number,text:content,summaryOnly:true,
     expectedVersion:base?base.version:versionRef.current,expectedDeletionVersion:base?base.deletionVersion:deletionRef.current});
    if(scope.current!==epoch)return;
    versionRef.current=saved.version;if(base)deletionRef.current=base.deletionVersion??null;
    conflictRef.current=null;setConflict(null);setVersion(saved.version);
    dirtyRef.current=textRef.current!==content;setDirty(dirtyRef.current);
    onChapterSaved(saved.chapter?saved:{chapter:{...saved,volume,number,characters:[...content].length}});
    savedVersion=true;
   }catch(e:any){
    onError(e.message);
    if(e.code==='VERSION_CONFLICT'){
     try{const latest=await request('chapter.read',{projectId,volume,number,editorOnly:true});
      if(scope.current===epoch){conflictRef.current=latest;setConflict(latest)}
     }catch(readError){onError((readError as Error).message)}
    }
   }finally{saveRef.current=null;setSaving(false)}
  })();
  saveRef.current=operation;await operation;
  if(savedVersion&&scope.current===epoch&&dirtyRef.current&&!composing.current){
   clearTimeout(saveTimer.current);saveTimer.current=setTimeout(()=>void save(),900);
  }
 },[projectId,volume,number,running,onChapterSaved,onError]);
 const latestSave=useRef(save);latestSave.current=save;
 const scheduleSave=()=>{
  clearTimeout(saveTimer.current);
  if(!composing.current)saveTimer.current=setTimeout(()=>void latestSave.current(),900);
 };
 useEffect(()=>{const visibility=()=>{if(document.visibilityState==='hidden')void latestSave.current()};document.addEventListener('visibilitychange',visibility);return()=>document.removeEventListener('visibilitychange',visibility)},[]);
 useEffect(()=>{registerFlush(async()=>{for(let i=0;i<3&&dirtyRef.current;i++)await latestSave.current();return !dirtyRef.current});return()=>registerFlush(null)},[registerFlush]);
 const [syncAttempt,retrySync]=useState(0),[syncFailure,setSyncFailure]=useState(''),[syncing,setSyncing]=useState(false);
 const externalDeletion=deletions?.[`${volume}:${number}`]??null;
 const externalVersion=useMemo(()=>chapterIndex?.find((c:R)=>c.volume===volume&&c.number===number)?.version??null,[chapterIndex,volume,number]);
 useEffect(()=>{
  if(!loaded||saving)return;
  setSyncFailure('');
  if(externalVersion===versionRef.current&&externalDeletion===deletionRef.current){
   setSyncing(false);return;
  }
  // Discard superseded reads even if the editor is still on the same chapter.
  let active=true;
  const epoch=scope.current,base=versionRef.current;
  const current=()=>active&&scope.current===epoch&&versionRef.current===base&&!saveRef.current;
  setSyncing(true);
  void request('chapter.read',{projectId,volume,number,editorOnly:true}).then(value=>{
   if(!current())return;
   if(dirtyRef.current){conflictRef.current=value;setConflict(value);return}
   replaceText(value.text);
   versionRef.current=value.version??null;
   deletionRef.current=value.deletionVersion??null;
   setVersion(versionRef.current);
  }).catch(error=>{
   if(current())setSyncFailure(error.message||'请稍后再试');
  }).finally(()=>{if(active)setSyncing(false)});
  return()=>{active=false};
 },[externalVersion,externalDeletion,loaded,saving,number,projectId,volume,syncAttempt,replaceText]);
 useEffect(()=>{
  if(!loaded)return;
  remember(positionKey,String(number));
  remember('dragon.last-writing',JSON.stringify({projectId,volume,number,count}));
 },[loaded,number,positionKey,projectId,volume,count]);
 const canNavigate=loaded||!!readFailure;
 const unsynced=syncing||!!syncFailure;
 const unavailable=!loaded||unsynced||dirty||saving||!!conflict;
 const changeChapter=async(next:number)=>{
  if(next===number)return true;
  if(!canNavigate||composing.current)return false;
  if(dirtyRef.current)await save();
  if(dirtyRef.current)return false;
  const area=editor.current;
  if(loaded&&area)positions.current.set(number,{version:versionRef.current,start:area.selectionStart,end:area.selectionEnd,offset:scrollOffset.current});
  setReadFailure('');setLoaded(false);setNumber(next);
  return true;
 };
 const [size,setSize]=useChoice('dragon.editor.font',['标准','大字','特大']);
 const [spacing,setSpacing]=useChoice('dragon.editor.spacing',['适中','宽松','紧凑']);
 const [typeset,setTypeset]=useState(false);
 const badBatch=!Number.isSafeInteger(batch)||batch<1||batch>count-number+1;
 const badLength=!Number.isSafeInteger(targetLength)||targetLength<100||targetLength>30000;
 const exportVolume=async(range?:Parameters<typeof exportProse>[2])=>{
  const epoch=scope.current;
  if(dirtyRef.current)await latestSave.current();
  if(scope.current!==epoch)return;
  if(dirtyRef.current){onError(t('正文尚未保存，请先确认保存状态再导出。'));return}
  try{await exportProse(projectId,volume,range)}catch(e){onError((e as Error).message)}
 };
 const task={kind:'prose',volume,number,instructions,targetLength,count:Math.min(batch,count-number+1)};
 // The searchable directory handles long jumps without mounting thousands of native options.
 const firstChoice=count<=120?1:Math.min(count-59,Math.max(1,number-30));
 const chapterChoices=useMemo(()=>Array.from({length:count<=120?count:60},(_,i)=>
   <option key={firstChoice+i} value={firstChoice+i}>{t("第 {0} 章", firstChoice+i)}</option>),[count,firstChoice,getLanguage()]);
 return <div className={focus?'writing-room focused':'writing-room'}>
  <div className="writing-heading">
   <div className="writing-tools">
    <button className="text-button reader-entry" type="button" aria-haspopup="dialog" disabled={!loaded}
      onClick={()=>openReader(makeReadingSession(volumes,chapterIndex??[],volume,number,textRef.current))}><BookOpen size={16}/>{t("阅读模式")}</button>
    <button className="text-button assistant-jump" onClick={()=>assistantHeading.current?.focus()}><Sparkles size={16}/>{t("创作助手")}</button>
    <button className="text-button focus-button" aria-pressed={focus} onClick={()=>setFocus(!focus)}>
     {focus?<Minimize2 size={16}/>:<Maximize2 size={16}/>}<span>{focus?t("退出专注"):t("专注写作")}</span>
    </button>
   </div>
  </div>
  {!prepared&&<p className="draft-note"><Feather size={15}/>{t("本卷准备尚未完成，手写内容会保存为草稿。")}</p>}
  <div className="writing-layout">
   <section className="editor-paper" aria-label={t("章节编辑")}>
    <div className="editor-toolbar">
     <button type="button" className="icon directory-entry" aria-label={t("打开章节目录")} aria-haspopup="dialog" disabled={!canNavigate} onClick={()=>setDirectory(true)}><ListOrdered size={21}/></button>
     <div className="chapter-navigation" aria-label={t("章节切换")}>
      <button className="icon" aria-label={t("上一章")} disabled={number<=1||!canNavigate} onClick={()=>void changeChapter(number-1)}><ChevronLeft size={18}/></button>
      <select aria-label={t("当前章节")} value={number} disabled={!canNavigate} onChange={e=>e.target.value==='directory'?setDirectory(true):void changeChapter(Number(e.target.value))}>
       {chapterChoices}
       {count>120&&<option value="directory">{t("全部章节…")}</option>}
      </select>
      <button className="icon" aria-label={t("下一章")} disabled={number>=count||!canNavigate} onClick={()=>void changeChapter(number+1)}><ChevronRight size={18}/></button>
     </div>
     <button className="icon save-chapter" aria-label={t("保存正文")} disabled={!loaded||saving||!!running} onClick={()=>void save()}><Save size={19}/></button>
    </div>
    {titles[number]&&unitCard&&<ChapterPlan key={JSON.stringify([number,unitCard.id,unitCard.version])} title={titles[number]} number={number} projectId={projectId} cardId={unitCard.id}/>}
    {readFailure&&<div className="read-error" role="alert"><div><strong>{t("第 {0} 章",number)} · {t("读取失败")}</strong><p>{readFailure}</p></div><Button secondary onClick={()=>retryRead(n=>n+1)}>{t("重新读取正文")}</Button></div>}
    {syncFailure&&<div className="read-error" role="alert"><div><strong>{t("正文有更新，当前显示旧版本")}</strong><p>{syncFailure}</p></div><Button secondary onClick={()=>retrySync(n=>n+1)}>{t("重新同步正文")}</Button></div>}
    <div className="editor-meta"><small className="editor-state" data-dirty={dirty} data-saved={!!(version&&!unavailable)} role="status">{readFailure?t("未载入"):!loaded?t("正在读取"):saving?t("正在保存"):syncFailure?t("同步失败"):syncing?t("正在同步"):dirty?t("尚未保存"):version?t("已保存"):t("空白章节")}</small><span className="goal"><small>{loaded?wordCount:0} {t("字")}</small>{!badLength&&<small className="goal-target"> / {targetLength}</small>}</span>
     <button className="icon type-toggle" aria-label={t("正文排版")} aria-expanded={typeset} onClick={()=>setTypeset(!typeset)}><Type size={18}/></button>
    </div>
    {!badLength&&<progress className="goal-line" aria-label={t("本章写作进度")} value={loaded?wordCount:0} max={targetLength}/>}
    {typeset&&<div className="type-bar">
     <label>{t("字号")}<select value={size} onChange={e=>setSize(e.target.value as typeof size)}>{['标准','大字','特大'].map(option=><option key={option}>{option}</option>)}</select></label>
     <label>{t("行距")}<select value={spacing} onChange={e=>setSpacing(e.target.value as typeof spacing)}>{['紧凑','适中','宽松'].map(option=><option key={option}>{option}</option>)}</select></label>
    </div>}
    {conflict&&<section className="danger-box" role="status"><h3>{t("保存版本冲突")}</h3><p>{t("你的输入已保留，自动保存已暂停。请比较后选择如何处理。")}</p><details><summary>{t("查看已保存版本")}</summary><pre>{conflict.text||t("此章目前为空或已删除")}</pre></details><div className="actions"><Button disabled={saving||running} onClick={()=>void save(conflict)}>{t("以我的稿件保存为新版本")}</Button><Button secondary onClick={()=>void exportText({name:`第${number}章-未保存稿.md`,text:textRef.current}).catch((e:any)=>onError(e.message))}>{t("导出我的未保存稿")}</Button><Button secondary disabled={saving} onClick={()=>{replaceText(conflict.text);versionRef.current=conflict.version;deletionRef.current=conflict.deletionVersion??null;dirtyRef.current=false;setVersion(conflict.version);setDirty(false);conflictRef.current=null;setConflict(null)}}>{t("放弃我的修改，使用已保存版本")}</Button></div></section>}
    {running?.task?.kind==='prose'&&<VisiblePreview key={`${running.id}:${number}`} projectId={projectId} jobId={running.id} volume={volume} number={number}/>}
    <textarea className="prose-editor" style={{fontSize:({标准:'1.06rem',大字:'1.22rem',特大:'1.4rem'})[size],lineHeight:({适中:1.95,宽松:2.25,紧凑:1.65})[spacing]}} aria-label={t("章节正文")} placeholder={t("从这里开始写…")} disabled={!loaded||!!running}
     ref={editor} data-loading={!loaded&&!readFailure} onScroll={e=>{scrollOffset.current=e.currentTarget.scrollTop}} onCompositionStart={()=>{composing.current=true;clearTimeout(saveTimer.current)}} onCompositionEnd={()=>{composing.current=false;scheduleSave()}}
     onBlur={()=>{clearTimeout(countTimer.current);countText();void save()}} onChange={e=>{
      textRef.current=e.target.value;
      if(!dirtyRef.current){dirtyRef.current=true;setDirty(true)}
      clearTimeout(countTimer.current);countTimer.current=setTimeout(countText,120);scheduleSave();
     }}/>
    <ManuscriptExport key={volume} current={number} count={count} disabled={!loaded||unsynced||!!conflict} send={exportVolume} onError={onError}/>
   </section>
   <section className="creation-panel writing-assistant" aria-labelledby="assistant-heading">
    <div className="assistant-heading"><div className="assistant-avatar"><img src="./dragon-muse.webp" alt="" loading="lazy"/></div>
     <div><h2 id="assistant-heading" ref={assistantHeading} tabIndex={-1}>{t("创作助手")}</h2><p>{t("设置这一轮的正文生成要求")}</p></div>
    </div>
    <label>{t("本章作者要求")}<textarea rows={3} value={instructions} onChange={e=>setInstructions(e.target.value)} placeholder={t("希望本章发生什么？")}/></label>
    <div className="field-row writing-fields">
     <label>{t("连续生成章数")}<input type="number" min={1} max={count-number+1} aria-invalid={badBatch} value={batch} onChange={e=>setBatch(Number(e.target.value))}/></label>
     <label>{t("每章目标字数")}<input type="number" min={100} max={30000} aria-invalid={badLength} value={targetLength} onChange={e=>setTargetLength(Number(e.target.value))}/></label>
    </div>
    {(badBatch||badLength)&&<p className="invalid-input" role="alert">{badBatch?t('连续生成章数需为 1 到 ')+(count-number+1)+t(' 之间的整数。'):t("目标字数需为 100 到 30000 之间的整数。")}</p>}
    <GenerationOptions projectId={projectId} policy={policy} onChanged={onSaved} onError={onError} running={!!running}/>
    <div className="actions writing-actions">
     <Button disabled={!prepared||badBatch||badLength||running||starting||unavailable} onClick={()=>start(task,version,{expectedDeletionVersion:deletionRef.current})}><Sparkles size={17}/>{starting?t("正在准备请求…"):task.count>1?t("连续生成 {0} 章", task.count):t("生成本章正文")}</Button>
     <Button secondary disabled={!prepared||badBatch||badLength||unavailable} onClick={()=>{
      const epoch=scope.current,base=versionRef.current,deletion=deletionRef.current;
      preview(task,()=>scope.current===epoch&&!dirtyRef.current&&versionRef.current===base&&deletionRef.current===deletion);
     }}><Eye size={17}/>{t("预览")}</Button>
     <Button secondary disabled={unavailable||!prepared||badLength||running||starting||!wordCount} onClick={()=>start({...task,count:1},version,{checkOnly:true,expectedDeletionVersion:deletionRef.current})}>{t("校验现有正文")}</Button>
    </div>
    {starting?<p className="hint" role="status">{t("正在整理当前章节、预设和世界书。")}</p>:
     <p className="hint">{t("连续创作逐章保存。校验建议可在创作记录中查看并采纳。")}</p>}
   </section>
  </div>
  {directory&&<ChapterDirectory titles={titles} volume={volume} count={count} current={number} chapters={chapterIndex??[]} close={closeDirectory} choose={changeChapter}/>}
 </div>;
}
const worldSections=[
 {id:'world-entries',label:'世界条目',icon:Globe2},
 {id:'unit-memories',label:'单元记忆',icon:BookMarked},
 {id:'worldbooks',label:'世界书',icon:BookOpen},
];
const characterSections=[
 {id:'character-cards',label:'正式人物',icon:Users},
 {id:'sources',label:'角色来源',icon:BookMarked},
];
function SectionLinks({links}:{links:typeof worldSections}){
 return <nav className="section-links" aria-label={t("页面分区")}>{links.map(({id,label,icon:Icon})=><button className="text-button" type="button" key={id}
  onClick={()=>document.getElementById(id)?.scrollIntoView({block:'start'})}><Icon size={16} aria-hidden="true"/>{t(label)}</button>)}</nav>;
}
type TileProps={card:R;isCharacter:boolean;meta?:string;open:(card:R,editing?:boolean)=>void;remove:(card:R)=>void;portrait?:(card:R)=>void};
const MaterialTile=React.memo(function MaterialTile({card,isCharacter,meta,open,remove,portrait}:TileProps){
 return <GalleryCard title={card.title} icon={isCharacter?Users:Globe2} label={isCharacter?t("人物"):card.parentId?t("子条目"):t("根条目")}
  summary={cardExcerpt(card.content)} meta={meta} open={()=>open(card)} edit={()=>open(card,true)} remove={()=>remove(card)}>
   {portrait&&<button className="text-button" aria-label={card.title+t(' · 角色立绘')} onClick={()=>portrait(card)}><ImageIcon size={16}/>{t("角色立绘")}</button>}
  </GalleryCard>;
});
function RecordCards({cards,render}:{cards:R[];render:(card:R)=>React.ReactNode}){
 const [limit,more]=useState(8);
 return <>{cards.slice(0,limit).map(render)}{cards.length>limit&&<button className="button secondary" onClick={()=>more(limit+8)}>{t("查看更多候选（余")} {cards.length-limit} {t("张）")}</button>}</>;
}
function RecordText({text}:{text:string}){
 const [full,toggle]=useState(false);
 if(text.length<=480)return <Markdown text={text}/>;
 return <>{full?<Markdown text={text}/>:<p className="candidate-excerpt">{text.slice(0,240)}…</p>}<button className="text-button" onClick={()=>toggle(!full)}>{full?t("收起全文"):t("展开全文")}</button></>;
}
function Materials({cards,volume,type,empty,open,remove,portrait,creation}:{creation:Pick<React.ComponentProps<typeof AddMaterial>,'projectId'|'locked'|'disabled'|'changed'|'onError'>;cards:R[];volume:string;type:'world'|'character';empty:string;open:(card:R,edit?:boolean)=>void;remove:(card:R)=>void;portrait?:(card:R)=>void}){
 const [query,setQuery]=useState(''),[limit,setLimit]=useState(24);
 const entries=useMemo(()=>cards.filter(c=>(!c.volume||c.volume===volume)&&c.type===type),[cards,type,volume]);
 const term=query.trim().toLowerCase();
 const [filter,setGroup]=useState('all');
 const hasChildren=useMemo(()=>type==='world'&&entries.some(c=>c.parentId),[entries,type]);
 const group=hasChildren?filter:'all';
 const filtered=useMemo(()=>type!=='world'||group==='all'?entries:entries.filter(c=>!!c.parentId===(group==='child')),[entries,group,type]);
 const visible=useMemo(()=>searchCards(filtered,term),[filtered,term]);
 const isCharacter=type==='character';
 const title=isCharacter?'正式人物':'世界条目';
 const names=useMemo(()=>new Map(hasChildren?entries.map(card=>[card.id,card.title]):[]),[entries,hasChildren]);
 const rows=useMemo(()=>visible.slice(0,limit).map(c=><MaterialTile key={c.id} card={c} isCharacter={isCharacter} meta={c.parentId?names.get(c.parentId):undefined} open={open} remove={remove} portrait={portrait}/>),[visible,limit,names,isCharacter,open,remove,portrait]);
 return <section id={isCharacter?'character-cards':'world-entries'} className="route-section gallery-section" aria-label={title}>
  <div className="section-heading"><h2>{title}</h2><small>{term||group!=='all'?visible.length+' / ':''}{entries.length} {t("张")}</small></div>
  <AddMaterial {...creation} entries={entries} volume={volume} character={isCharacter}/>
  {(entries.length>1||query)&&<label className="gallery-search search"><Search size={18}/><input aria-label={t('查找')+(isCharacter?t('人物'):t('世界条目'))} type="search" placeholder={isCharacter?t("查找角色名或简介"):t("查找条目名称或摘要")} defaultValue={query} onChange={e=>{
    const value=e.currentTarget.value;
    React.startTransition(()=>{setQuery(value);setLimit(24)});
   }}/></label>}
  {hasChildren&&<div className="segment-bar" role="group" aria-label={t("条目层级")}>
   {Object.entries({all:'全部',root:'根条目',child:'子条目'}).map(([key,text])=><button key={key} aria-pressed={group===key} onClick={()=>{setGroup(key);setLimit(24)}}>{text}</button>)}
  </div>}
  {visible.length?<div className="gallery-grid">{rows}</div>:<p className="gallery-empty">{entries.length?t("没有符合搜索条件的资料。"):empty}</p>}
  {limit<visible.length&&<button className="button secondary gallery-more" onClick={()=>setLimit(limit+24)}>{t("再显示")} {Math.min(24,visible.length-limit)} {t("张")}</button>}
 </section>;
}
function CardEditor({card,close,save,busy}:any){const [title,setTitle]=useState(card.title),[content,setContent]=useState(card.content),[editing,setEditing]=useState(!!card.editOnOpen);return <Sheet title={card.title} close={close}><div className="actions"><Button secondary onClick={()=>setEditing(!editing)}>{editing?t("阅读预览"):t("编辑资料")}</Button>{editing&&<Button disabled={busy||!title.trim()} onClick={()=>save(title,content)}><Save size={16}/>{t("保存修改")}</Button>}</div>{editing?<><label>{t("名称")}<input value={title} onChange={e=>setTitle(e.target.value)}/></label><textarea className="large-editor" value={content} onChange={e=>setContent(e.target.value)} aria-label={t("卡片内容")}/></>:<Markdown text={content}/>}</Sheet>}
createRoot(document.getElementById('root')!).render(<CardActionsProvider><App/></CardActionsProvider>);

