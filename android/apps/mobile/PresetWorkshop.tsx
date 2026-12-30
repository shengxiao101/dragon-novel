import {t} from '../../../shared/language.mjs'
import {ResourceSnippet} from './ResourceSnippet';
import {useEffect,useMemo,useRef,useState} from 'react';
import {ArrowDown,ArrowLeft,ArrowUp,ChevronRight,Download,FileJson,Link2,Save,SlidersHorizontal,TextQuote,Upload} from 'lucide-react';
import {promptOrderSelection,replacePromptOrder} from '../../vendor/shared/packages/prompt-compiler/src/compat/prompt-order.js';
import {chooseFile,request,saveFile,type RecordValue as R} from './bridge';
import {GalleryCard,useGalleryBack} from './GalleryCard';
import {readResourceText,saveResourceText} from './resource-transfer';
import './preset-workshop.css';

const scopes=[['project','作品默认'],['setting','设定创作'],['prose','正文创作'],['review','正文校验']] as const;
const tabs=[['prompts','提示词',TextQuote],['sampling','采样参数',SlidersHorizontal],['json','完整 JSON',FileJson]] as const;
const sampling=[['temperature','温度',0,2,.01],['top_p','Top P',0,1,.01],['frequency_penalty','频率惩罚',-2,2,.01],['presence_penalty','存在惩罚',-2,2,.01],['openai_max_tokens','输出上限',1,200000,1]] as const;
const formatNames:Record<string,string>={openai_api_preset:'酒馆聊天补全',prompt_manager_bundle:'提示词管理器',prompt_manager_flat:'酒馆提示词',textgen_preset:'文本补全',unknown:'其他格式'};
const record=(value:unknown):value is R=>value!==null&&typeof value==='object'&&!Array.isArray(value);
type EditorRecord={id:string;revision:number;sourceName:string;sourceFormat:string;unknownFields?:string[];text:string};
type Scope=typeof scopes[number][0];
type Tab=typeof tabs[number][0];

async function readPreset(projectId:string,presetId:string):Promise<EditorRecord>{
 const {item,text}=await readResourceText('presets',{projectId,presetId});
 return {...item,text} as EditorRecord;
}
function savePreset(projectId:string,preset:EditorRecord,text:string){
 return saveResourceText('presets',{projectId,presetId:preset.id,expectedRevision:preset.revision},text);
}

export function PresetWorkshop({projectId,changed,onError}:{projectId:string;changed:()=>Promise<unknown>;onError:(message:string)=>void}){
 const [data,setData]=useState<R|null>(null),[scope,setScope]=useState<Scope>('project'),[query,setQuery]=useState('');
 const [editor,setEditor]=useState<EditorRecord|null>(null),[busy,setBusy]=useState(false),[loadError,setLoadError]=useState('');
 const load=async()=>setData(await request('presets.list',{projectId}));
 useEffect(()=>{
  let active=true;
  void request('presets.list',{projectId}).then(value=>{if(active)setData(value)}).catch(e=>{if(active)setLoadError(e.message)});
  return()=>{active=false};
 },[projectId]);
 const act=async(action:()=>Promise<unknown>)=>{
  if(busy)return;
  setBusy(true);
  try{await action()}catch(e){onError(e instanceof Error?e.message:t('预设操作失败'))}finally{setBusy(false)}
 };
 const refresh=async()=>{await load();await changed()};
 const open=(item:R)=>void act(async()=>setEditor(await readPreset(projectId,item.id)));
 const copy=(item:R)=>void act(async()=>{
  const result=await request('presets.copy',{projectId,presetId:item.id,expectedRevision:item.revision});
  setQuery('');await refresh();
  setEditor(await readPreset(projectId,result.item.id));
 });
 const bind=(presetId:string,revision?:number)=>void act(async()=>{await request('presets.bind',{projectId,presetId,revision,scope:scope==='project'?'project':'task',taskType:scope});await refresh()});
 const remove=(item:R)=>void act(async()=>{
  if(!window.confirm(t('从全局预设库删除“')+item.sourceName+t('”的所有版本，并解除本作绑定？')))return;
  await request('presets.delete',{projectId,id:item.id,expectedRevision:item.revision});await refresh();
 });
 const importFile=()=>void act(async()=>{
  const file=await chooseFile('json');if(!file)return;
  const result=await request('presets.import',{projectId,...file,summaryOnly:true});
  setScope('project');setQuery('');await refresh();
  setEditor(await readPreset(projectId,result.item.id));
 });
 const items:R[]=data?.items??[];
 const bindings=data?.bindings;
 const direct=scope==='project'?bindings?.project:bindings?.tasks?.[scope];
 const inheritedProse=scope==='review'&&!direct&&!bindings?.project&&bindings?.tasks?.prose;
 const effective=direct||bindings?.project||inheritedProse;
 const origin=direct?scope:inheritedProse?'prose':'project';
 const pinned=bindings?.pins?.[origin];
 const current=items.find(item=>item.id===effective);
 const [libraryLimit,setLibraryLimit]=useState(24);
 const shown=items.filter(item=>String(item.sourceName).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
 return <section id="presets" className="resource-page route-section preset-workshop" aria-label={t("提示词预设")}>
  <div className="preset-library-header"><div><h2>{t("全局预设库")}</h2><small>{items.length} {t("份预设")}</small></div><button className="button" disabled={busy} onClick={importFile}><Upload size={16}/>{t("导入 JSON")}</button></div>
  {loadError&&!data&&<p className="hint" role="alert">{loadError} <button className="text-button" onClick={()=>void act(load)}>{t("重新加载")}</button></p>}
  {!loadError&&!data&&<p className="hint" role="status">{t("正在读取预设…")}</p>}
  {data&&<>
   <section className="preset-binding"><h3>{t("本作预设绑定")}</h3>
   <div className="preset-tabbar" aria-label={t("创作用途")}>{scopes.map(([key,label])=><button type="button" aria-pressed={scope===key} key={key} onClick={()=>setScope(key)}>{t(label)}</button>)}</div>
    <div className="preset-current"><span>{inheritedProse?t("继承正文创作"):scope!=='project'&&!direct?t("继承作品默认"):t("当前使用")} <b>{current?.sourceName??t("基础任务预设")}</b>{current&&!direct&&<small>{pinned?t(' · 锁定 v')+pinned:t(" · 跟随最新")}</small>}</span>
     {!!direct&&<button className="text-button" disabled={busy} onClick={()=>bind('')}>{scope==='project'?t("清除绑定"):t("恢复继承")}</button>}</div>
    {direct&&current&&<label className="preset-revision">{t("使用版本")}
     <select aria-label={t("使用版本")} disabled={busy} value={pinned??''} onChange={event=>bind(direct,Number(event.target.value)||undefined)}>
      <option value="">{t("跟随最新版 · v")}{current.revision}</option>
      {[...(current.revisions??[current.revision])].reverse().map((revision:number)=><option value={revision} key={revision}>{t("锁定版本 · v")}{revision}</option>)}
     </select>
    </label>}
    {pinned&&current&&<p className="hint">{t("当前用途锁定在 v")}{pinned}{t("。编辑卡片会更新最新版，锁定内容保持不变。")}</p>}
   </section>
   {items.length>1&&<label className="preset-search">{t("查找预设")}<input type="search" value={query} placeholder={t("输入名称查找")} onChange={e=>{setQuery(e.target.value);setLibraryLimit(24)}}/></label>}
   {shown.length?<div className="gallery-grid">{shown.slice(0,libraryLimit).map(item=><GalleryCard key={item.id} title={item.sourceName} icon={SlidersHorizontal}
    label={item.id===effective?t("当前使用"):formatNames[item.sourceFormat]??t("JSON 预设")} meta={'版本 '+item.revision} summary={(item.promptCount??item.normalized?.prompts?.length??0)+' 条提示词'}
    open={()=>open(item)} edit={()=>open(item)} copy={()=>copy(item)} remove={()=>remove(item)} disabled={busy}>
    <button className="text-button" disabled={busy||item.id===direct} onClick={()=>bind(item.id)}><Link2 size={15}/>{item.id===direct?t("已绑定"):t('用于')+scopes.find(([key])=>key===scope)?.[1]}</button>
   </GalleryCard>)}</div>:<p className="gallery-empty">{items.length?t("没有找到匹配的预设。"):t("导入一次，所有作品均可独立绑定。")}</p>}
  </>}
  {shown.length>libraryLimit&&<button className="button secondary gallery-more" onClick={()=>setLibraryLimit(n=>n+24)}>{t("更多预设 · 还剩")} {shown.length-libraryLimit} {t("份")}</button>}
  {editor&&<PresetEditor key={editor.id} initial={editor} close={()=>setEditor(null)} onExport={()=>act(async()=>{await saveFile(await request('presets.export',{projectId,presetId:editor.id}))})} onSave={async text=>{
   const result=await savePreset(projectId,editor,text);
   setEditor({...editor,...result.item,text});
   await refresh().catch(e=>onError(e.message));
  }}/>}
 </section>;
}

function parseDocument(text:string,bundle:boolean):R{
 const parsed=JSON.parse(text.replace(/^\uFEFF/,''));
 if(!record(parsed)||bundle&&!record(parsed.data))throw Error('请检查预设 JSON 的对象结构');
 return parsed;
}
function PresetEditor({initial,close,onSave,onExport}:{initial:EditorRecord;close:()=>void;onSave:(text:string)=>Promise<void>;onExport:()=>Promise<void>}){
 const wrapped=initial.sourceFormat==='prompt_manager_bundle';
 const tryParse=()=>{try{return parseDocument(initial.text,wrapped)}catch{return null}};
 const [document,setDocument]=useState<R|null>(tryParse);
 const [tab,setTab]=useState<Tab>(document?'prompts':'json'),[raw,setRaw]=useState<string|null>(null);
 const [selected,setSelected]=useState<string|null>(null),[query,setQuery]=useState(''),[filter,setFilter]=useState('all');
 const [limit,setLimit]=useState(24),[dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const dialog=useRef<HTMLDialogElement>(null),body=useRef<HTMLDivElement>(null),listScroll=useRef(0);
 useEffect(()=>{const node=dialog.current;if(node&&!node.open)node.showModal();return()=>node?.close()},[]);
 const back=()=>{
  if(busy)return;
  if(tab==='prompts'&&selected){setSelected(null);return}
  if(!dirty||window.confirm(t('放弃尚未保存的预设修改？')))close();
 };
 useGalleryBack(true,busy,back);
 useEffect(()=>{if(tab==='prompts'&&body.current)body.current.scrollTop=selected?0:listScroll.current;else if(body.current)body.current.scrollTop=0},[tab,selected]);
 const payload=wrapped?document?.data:document;
 const {prompts,order,rows,map,valid}=useMemo(()=>{
  const prompts:R[]=Array.isArray(payload?.prompts)?payload.prompts.filter((p:unknown)=>record(p)&&typeof p.identifier==='string'):[];
  const map=new Map(prompts.map(p=>[p.identifier,p]));
  const original:R[]=promptOrderSelection(payload).order;
  const order=original.filter(entry=>record(entry)&&typeof entry.identifier==='string');
  const listed=new Set(order.map(entry=>entry.identifier));
  const rows=[...order,...prompts.filter(prompt=>!listed.has(prompt.identifier)).map(prompt=>({identifier:prompt.identifier,enabled:false}))];
  return {prompts,order,rows,map,valid:order.length===original.length&&map.size===prompts.length&&listed.size===order.length};
 },[payload]);
 const name=(id:string)=>String(map.get(id)?.name||id);
 const term=query.trim().toLocaleLowerCase();
 const filtered=useMemo(()=>filter==='all'&&!term?rows:rows.filter(entry=>
  (filter==='all'||(entry.enabled===true)===(filter==='enabled'))&&
  (!term||(String(map.get(entry.identifier)?.name||entry.identifier)+' '+entry.identifier).toLocaleLowerCase().includes(term))
 ),[rows,map,filter,term]);
 const chosen=selected?map.get(selected):null;
 const activeIndex=order.findIndex(entry=>entry.identifier===selected);
 const selectedRow=activeIndex>=0?order[activeIndex]:null;
 const update=(next:R)=>{setDocument(wrapped?{...document,data:next}:next);setRaw(null);setDirty(true);setError('')};
 const patch=(values:R)=>update({...payload,prompts:prompts.length?payload.prompts.map((p:R)=>p?.identifier===selected?{...p,...values}:p):payload.prompts});
 const toggle=(id:string,enabled:boolean)=>{
  const next=order.some(entry=>entry.identifier===id)?order.map(entry=>entry.identifier===id?{...entry,enabled}:entry):[...order,{identifier:id,enabled}];
  update(replacePromptOrder(payload,next));
 };
 const move=(delta:number)=>{
  const target=activeIndex+delta;
  if(activeIndex<0||target<0||target>=order.length)return;
  const next=[...order];
  [next[activeIndex],next[target]]=[next[target],next[activeIndex]];
  update(replacePromptOrder(payload,next));
 };
 const rawText=()=>raw??(dirty&&document?JSON.stringify(document):initial.text);
 const changeTab=(next:Tab)=>{
  if(next===tab)return;
  if(tab==='json'){
   try{setDocument(parseDocument(rawText(),wrapped))}
   catch{setError(t('JSON 格式有误，请修正后切换或保存。'));return}
  }
  setTab(next);setError('');
 };
 const save=async()=>{
  if(busy||!dirty)return;
  setBusy(true);setError('');
  const text=rawText();
  try{const parsed=parseDocument(text,wrapped);await onSave(text);setDocument(parsed);setDirty(false)}
  catch(e){setError(e instanceof Error?e.message:t('保存预设失败'))}finally{setBusy(false)}
 };
 const samplingSupported=['openai_api_preset','prompt_manager_bundle','prompt_manager_flat'].includes(initial.sourceFormat);
 const activePosition=filtered.findIndex(entry=>entry.identifier===selected);
 return <dialog ref={dialog} className="preset-editor-dialog" aria-label={t("编辑预设")} onCancel={e=>{e.preventDefault();back()}}>
  <div className="preset-editor-shell">
   <header className="preset-editor-header"><button className="icon" aria-label={t("返回预设列表")} disabled={busy} onClick={()=>{if(!dirty||window.confirm(t('放弃尚未保存的预设修改？')))close()}}><ArrowLeft size={21}/></button>
    <div><h2>{initial.sourceName}</h2><small>{t("版本")} {initial.revision}{dirty?t(" · 尚未保存"):''}</small></div>
    <button className="button" disabled={busy||!dirty} onClick={()=>void save()}><Save size={16}/>{busy?t("保存中…"):t("保存预设")}</button>
   </header>
   <small className="hint">{t("修改会同步到跟随最新版的作品，单独修改可先复制预设。")}</small>
   <div className="preset-tabbar" aria-label={t("预设编辑内容")}>{tabs.map(([key,label,Icon])=><button type="button" key={key} aria-pressed={key===tab} disabled={busy} onClick={()=>changeTab(key)}><Icon size={16}/>{t(label)}</button>)}</div>
   {error&&<p className="preset-editor-error" role="alert">{error}</p>}
   <div ref={body} className="preset-editor-body">
    {tab==='prompts'&&(!valid?<p className="hint">{t("提示词标识或顺序包含非标准数据，可在完整 JSON 中编辑。")}</p>:selected?<>
     <div className="preset-detail-controls">
      <button className="text-button" onClick={()=>setSelected(null)}><ArrowLeft size={16}/>{t("返回提示词")}</button>
      <button className="text-button" disabled={activePosition<=0||busy} onClick={()=>setSelected(filtered[activePosition-1].identifier)}>{t("上一条")}</button>
      <button className="text-button" disabled={activePosition<0||activePosition>=filtered.length-1||busy} onClick={()=>setSelected(filtered[activePosition+1].identifier)}>{t("下一条")}</button>
     </div>
     <h3 className="preset-active-name">{name(selected)}</h3>
     <div className="preset-detail-controls">
      <label className="preset-enable"><input type="checkbox" checked={selectedRow?.enabled===true} disabled={busy} onChange={e=>toggle(selected,e.target.checked)}/>{t("启用提示词")}</label>
      <button className="text-button" disabled={activeIndex<=0||busy} onClick={()=>move(-1)}><ArrowUp size={16}/>{t("上移")}</button>
      <button className="text-button" disabled={activeIndex<0||activeIndex>=order.length-1||busy} onClick={()=>move(1)}><ArrowDown size={16}/>{t("下移")}</button>
     </div>
     {chosen?<><label>{t("词条名称")}<input value={chosen.name??''} disabled={busy} onChange={e=>patch({name:e.target.value})}/></label>
      <label>{t("消息角色")}<select value={chosen.role??'system'} disabled={busy} onChange={e=>patch({role:e.target.value})}>
       <option value="system">{t("System · 系统")}</option><option value="user">{t("User · 用户")}</option><option value="assistant">{t("Assistant · 助手")}</option>
       {chosen.role&&!['system','user','assistant'].includes(chosen.role)&&<option value={chosen.role}>{chosen.role}</option>}
      </select></label>
      {chosen.marker===true?<p className="hint">{t("动态占位由创作上下文填充，可以调整启用状态和顺序。")}</p>:<label>{t("提示词内容")}<textarea rows={11} disabled={busy} value={chosen.content??''} onChange={e=>patch({content:e.target.value})}/></label>}
     </>:<p className="hint">{t("这是预设引用的内置区块，可以调整启用状态和顺序。")}</p>}
    </>:<>
     <label className="preset-search">{t("搜索提示词")}<input type="search" placeholder={t("名称或标识")} value={query} onChange={e=>{setQuery(e.target.value);setLimit(24)}}/></label>
     <div className="preset-list-header"><small>{term||filter!=='all'?filtered.length+' / ':''}{rows.length} {t("条 ·")} {order.filter(entry=>entry.enabled===true).length} {t("条启用")}</small>
      <select aria-label={t("筛选提示词")} value={filter} onChange={e=>{setFilter(e.target.value);setLimit(24)}}><option value="all">{t("全部")}</option><option value="enabled">{t("已启用")}</option><option value="disabled">{t("未启用")}</option></select>
     </div>
     <div className="preset-prompt-list" aria-label={t("提示词顺序")}>{filtered.slice(0,limit).map(entry=>{
      const id=entry.identifier,prompt=map.get(id);
      return <div className="preset-prompt-row" key={id} data-enabled={entry.enabled===true}>
       <label className="preset-row-toggle"><input aria-label={t('启用 ')+name(id)} type="checkbox" disabled={busy} checked={entry.enabled===true} onChange={e=>toggle(id,e.target.checked)}/></label>
       <button className="preset-prompt-open" onClick={()=>{listScroll.current=body.current?.scrollTop??0;setSelected(id)}}>
        <span className="prompt-row-title"><strong>{name(id)}</strong><small>{prompt?.marker?t("动态占位"):!prompt?t("内置区块"):typeof prompt.content==='string'&&prompt.content.length?String(prompt.role||'system'):t("空区块")}</small></span>
        {!prompt?.marker&&<ResourceSnippet text={prompt?.content}/>}
        <ChevronRight size={16} aria-hidden="true"/>
       </button>
      </div>;
     })}</div>
     {!filtered.length&&<p className="hint">{rows.length?t("没有匹配的提示词。"):t("这份预设没有提示词列表。")}</p>}
     {limit<filtered.length&&<button className="button secondary preset-more" onClick={()=>setLimit(limit+24)}>{t("再显示")} {Math.min(24,filtered.length-limit)} {t("条")}</button>}
    </>)}
    {tab==='sampling'&&(samplingSupported&&payload?<div className="preset-sampling">
     {sampling.map(([key,label,min,max,step])=><label key={key}>{t(label)}<input type="number" min={min} max={max} step={step} disabled={busy} value={payload[key]??''} placeholder={t("沿用默认")} onChange={e=>{
      if(e.target.validity.badInput)return;
      const next={...payload};
      if(e.target.value==='')delete next[key];else next[key]=e.target.valueAsNumber;
      update(next);
     }}/></label>)}
    </div>:<p className="hint">{t("这份预设可在完整 JSON 中编辑采样参数。")}</p>)}
    {tab==='json'&&<>
     <button className="button secondary" disabled={busy} onClick={()=>void onExport()}><Download size={16}/>{t("导出已保存预设")}</button>
     {!!initial.unknownFields?.length&&<details><summary>{t("未识别字段（已保留）")}</summary><ul>{initial.unknownFields.map(field=><li key={field}>{field}</li>)}</ul></details>}
     <label>{t("预设 JSON")}<textarea rows={17} className="json-editor" spellCheck={false} disabled={busy} value={rawText()} onChange={e=>{setRaw(e.target.value);setDirty(true);setError('')}}/></label>
    </>}
   </div>
  </div>
 </dialog>;
}
