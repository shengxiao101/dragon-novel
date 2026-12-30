import {t, getLanguage, languages, setLanguage} from '../../../shared/language.mjs'
import {hideNotice} from '../../../shared/update-state.mjs'
import {BasicSettings} from '../../../shared/BasicSettings.jsx'
import {installUpdate,openRepository} from './bridge'
import React,{useEffect,useRef,useState} from 'react';
import {Bell,ChevronDown,Plug,Plus,Save,X} from 'lucide-react';
import {isNative,openCreationNotificationSettings,request,type RecordValue as R} from './bridge';
import {applyCatalogLimits,catalogLimits} from './model-catalog.mjs';
import {useCardActions} from './CardActions';
import './model-settings.css';
const defaults={contextLimit:1000000,outputReserve:250000,limitSources:{contextLimit:'default',outputReserve:'default'}};
const origin=(model:R,key:string)=>({api:'来自 API',manual:'手动设置',default:'兼容默认值','compatible-default':'兼容默认值'} as R)[model.limitSources?.[key]]??'已保存设置';
function CatalogPicker({items,models,apply,close}:{items:R[];models:R[];apply:(items:R[])=>void;close:()=>void}){
 const existing=new Set(models.map(m=>m.model.trim()));
 const available=items.filter(item=>!existing.has(item.id));
 const [query,setQuery]=useState(''),[limit,setLimit]=useState(30);
 const [selected,setSelected]=useState(()=>new Set(available.map(m=>m.id)));
 useEffect(()=>{setSelected(new Set(available.map(m=>m.id)));setLimit(30);setQuery('')},[items]);
 const filtered=available.filter(m=>m.id.toLowerCase().includes(query.trim().toLowerCase()));
 const chosen=available.filter(m=>selected.has(m.id));
 function mark(list:R[],checked:boolean){
  const next=new Set(selected);
  for(const item of list)if(checked)next.add(item.id);else next.delete(item.id);
  setSelected(next);
 }
 return <section className="model-picker" aria-label={t("可添加的模型")}>
  <div className="section-heading"><strong>{t("模型目录 · 已选")} {chosen.length}</strong><button className="text-button" onClick={close}>{t("收起")}</button></div>
  <input type="search" aria-label={t("搜索模型")} placeholder={t("搜索模型 ID")} value={query} onChange={e=>{setQuery(e.target.value);setLimit(30)}}/>
  <div className="picker-select"><button className="text-button" onClick={()=>mark(filtered,true)}>{t("选中搜索结果")}</button><button className="text-button" onClick={()=>setSelected(new Set())}>{t("清空选择")}</button></div>
  <div className="catalog">{filtered.slice(0,limit).map(item=><label key={item.id} className="check-row">
   <input type="checkbox" checked={selected.has(item.id)} onChange={e=>mark([item],e.target.checked)}/>
   <span>{item.id}<small>{t("上下文")} {item.contextLimit??t("未知")} {t("· 输出")} {item.outputReserve??t("未知")}</small></span>
  </label>)}
  {!filtered.length&&<p className="hint">{available.length?t("没有匹配的模型"):t("目录中没有新模型，已刷新已有模型的可用限额。")}</p>}
  {limit<filtered.length&&<button className="text-button" onClick={()=>setLimit(limit+30)}>{t("加载更多（剩余")} {filtered.length-limit}）</button>}</div>
  <button className="button secondary" disabled={!chosen.length} onClick={()=>apply(chosen)}>{t("加入所选模型")}</button>
 </section>;
}
export function ModelSettings({updating,setUpdating,dark,onTheme,blocked,prepare,close,onError,extra}:{updating:boolean;setUpdating:(value:boolean)=>void;dark:boolean;onTheme:(night:boolean)=>void;blocked:boolean;prepare:()=>Promise<boolean>;close:()=>void;onError:(s:string)=>void;extra:(kind:string)=>void}){
 const [basic,setBasic]=useState(true)
 useEffect(()=>{if(basic)hideNotice()},[basic])
 const savedData=useRef<R|null>(null)
 const {bind}=useCardActions();
 const [data,setData]=useState<R>({profiles:[],defaults:{}}),[busy,setBusy]=useState(false),[catalog,setCatalog]=useState<Record<string,R[]>>({}),[expanded,setExpanded]=useState<Record<string,boolean>>({}),[editing,setEditing]=useState(''),[message,setMessage]=useState('');
 const [loadState,setLoadState]=useState<'loading'|'ready'|'failed'>('loading'),[loadAttempt,setLoadAttempt]=useState(0);
 const [saving,setSaving]=useState(false);
 const alive=useRef(true),pending=useRef(new Set<string>()),persistedProfileIds=useRef(new Set<string>());
 useEffect(()=>{alive.current=true;return()=>{alive.current=false;for(const id of pending.current)void request('settings.cancel',{requestId:id}).catch(()=>{})}},[]);
 useEffect(()=>{
  if(!isNative){setLoadState('ready');return}
  let active=true;
  void request('settings.read').then(value=>{
   if(!active)return;
   savedData.current={profiles:[],defaults:{},...value};setData(savedData.current);persistedProfileIds.current=new Set((value.profiles??[]).map((profile:R)=>profile.id));setLoadState('ready');
  }).catch(error=>{if(active){setLoadState('failed');onError(error.message)}});
  return()=>{active=false};
 },[loadAttempt,onError]);
 const providers=Array.from(new Set<string>(data.profiles.map((p:R)=>p.providerId??p.id)));
 const group=(id:string):R[]=>data.profiles.filter((p:R)=>(p.providerId??p.id)===id);
 const dismiss=(id:string)=>setCatalog(old=>{const next={...old};delete next[id];return next});
 const updateProvider=(id:string,key:string,value:unknown)=>{
  const changed=key==='baseUrl'||key==='protocol';
  if(changed)dismiss(id);
  setData((old:R)=>({...old,profiles:old.profiles.map((p:R)=>(p.providerId??p.id)===id?
   {...p,[key]:value,providerId:id,...(changed?{systemPolicy:undefined,requestStreamUsage:undefined}:{})}:p)}));
 };
 const update=(id:string,key:string,value:unknown)=>setData((old:R)=>({...old,profiles:old.profiles.map((p:R)=>{
  if(p.id!==id)return p;
  if(key==='model'){
   const item=catalog[p.providerId??p.id]?.find(m=>m.id===value);
   const reset={...p,...defaults,model:value,systemPolicy:undefined,requestStreamUsage:undefined};
   return item?applyCatalogLimits(reset,item):reset;
  }
  return {...p,[key]:value,...(["contextLimit","outputReserve"].includes(key)?{limitSources:{...p.limitSources,[key]:"manual"}}:{})};
 })}));
 const editModel=(id:string)=>{setEditing(id);requestAnimationFrame(()=>document.getElementById('model-id-'+id)?.focus())};
 const run=async(fn:()=>Promise<unknown>)=>{setBusy(true);setMessage('');try{await fn()}catch(e:any){if(alive.current&&e.code!=='CANCELLED')onError(e.message)}finally{if(alive.current)setBusy(false)}};
 const callModel=async(method:string,profile:R)=>{const id=crypto.randomUUID();pending.current.add(id);try{return await request(method,{profile,requestId:id})}finally{pending.current.delete(id)}};
 const addModel=(id:string)=>{
  const p=group(id)[0],key=crypto.randomUUID();
  setData((old:R)=>({...old,profiles:[...old.profiles,{...p,...defaults,id:key,providerId:id,model:'',systemPolicy:undefined,requestStreamUsage:undefined}]}));
  editModel(key);
 };
 const remove=(ids:string[])=>{const affected=Object.entries(data.defaults).filter(([,id])=>ids.includes(id as string)).map(([k])=>({global:'默认',setting:'设定',prose:'正文',review:'校验'} as R)[k]??k);if(!window.confirm(t('删除所选连接/模型？')+(affected.length?t('将清空用途：{0}',affected.map((s:string)=>t(s)).join('、')):'')))return;setData({...data,profiles:data.profiles.filter((p:R)=>!ids.includes(p.id)),defaults:Object.fromEntries(Object.entries(data.defaults).map(([k,v])=>[k,ids.includes(v as string)?'':v]))})};
 const appendModels=(id:string,items:R[])=>{
  const models=group(id),first=models[0],blank=models.find(m=>!m.model.trim()&&!persistedProfileIds.current.has(m.id));
  if(data.profiles.filter((p:R)=>p.model.trim()).length+items.length>128){onError(t('最多可配置 128 个模型，请减少选择数量。'));return}
  const added=items.map((item,i)=>applyCatalogLimits({...first,...defaults,id:i===0&&blank?blank.id:crypto.randomUUID(),providerId:id,
   model:item.id,systemPolicy:undefined,requestStreamUsage:undefined},item));
  setData((old:R)=>({...old,profiles:[...old.profiles.filter((p:R)=>p.id!==blank?.id),...added]}));
  dismiss(id);setMessage(t('已加入 ')+items.length+t(' 个模型，请保存设置。'));
 };
 return <div className="scrim"><section className="sheet" role="dialog" aria-modal="true" aria-label={t("设置")}><header><h2>{t("设置")}</h2><button className="icon" aria-label={t("关闭")} onClick={close} disabled={updating}><X/></button></header><div className="sheet-body">
 <div className="basic-segment basic-tabs">
  <button aria-pressed={basic} disabled={busy||saving} onClick={()=>setBasic(true)}>{t('基础设置')}</button>
  <button aria-pressed={!basic} disabled={updating} onClick={()=>setBasic(false)}>{t('模型连接')}</button>
 </div>
 <div hidden={!basic}>
  <BasicSettings dark={dark} onTheme={onTheme} kind="android" blocked={blocked||!!savedData.current&&savedData.current!==data}
   openRepo={openRepository}
   install={async(update:R)=>{
    if(!isNative)return '请在正式安装包中使用自动更新'
    setUpdating(true)
    try{
      if(!await prepare() || (await request('diagnostics.read')).activeTasks)return '请先保存修改并等待创作结束'
      return (await installUpdate(update)).message
    }finally{setUpdating(false)}
   }}>
    <div className="basic-segment" role="group" aria-label={t('界面语言')}>{languages.map(([code,name])=><button key={code} aria-pressed={getLanguage()===code} onClick={()=>setLanguage(code)}>{name}</button>)}</div>
  </BasicSettings>
 </div>
 {!basic&&<>
 {loadState==='loading'&&<p className="hint" role="status">{t("正在读取模型设置…")}</p>}
 {loadState==='failed'&&<button className="button secondary" onClick={()=>{setLoadState('loading');setLoadAttempt(value=>value+1)}}>{t("重新读取模型设置")}</button>}
 {loadState==='ready'&&<fieldset className="settings-fields" disabled={busy||saving}>
 <nav className="section-links settings-shortcuts" aria-label={t("设置分区")}>
  {Object.entries({'providers-heading':'连接','assignment-heading':'模型分配','settings-tools-heading':'创作工具'}).map(([id,label])=>
   <button type="button" className="text-button" key={id} onClick={()=>document.getElementById(id)?.scrollIntoView({block:'start'})}>{t(label)}</button>)}
 </nav>
 <section aria-labelledby="providers-heading"><h3 className="subheading" id="providers-heading">{t("模型连接")}</h3><p className="hint">{t("每个供应商可添加多个模型，共用地址、密钥与协议。目录和连接测试使用当前表单，不会隐式保存。")}</p>
 {providers.map(id=>{const models=group(id),p=models[0],open=expanded[id]??providers.length===1;return <section className="model-card" key={id} data-open={open}><button className="provider-title" aria-expanded={open}
 {...(!busy?bind({title:p.name||t('新的供应商'),edit:()=>{setExpanded(old=>({...old,[id]:true}));requestAnimationFrame(()=>document.getElementById(`provider-name-${id}`)?.focus())},remove:()=>remove(models.map(m=>m.id))}):{})} onClick={()=>setExpanded({...expanded,[id]:!open})}><span className="provider-icon"><Plug size={18}/></span><span className="provider-summary"><strong>{p.name||t("新的供应商")}</strong><small>{models.filter(m=>m.model).length} {t("个模型")}</small></span><ChevronDown className="provider-chevron" size={18} aria-hidden="true"/></button>{open&&<><label>{t("供应商名称")}<input id={`provider-name-${id}`} value={p.name??''} onChange={e=>updateProvider(id,'name',e.target.value)}/></label><label>{t("API 地址")}<input value={p.baseUrl??''} placeholder="https://example.com/v1" autoCapitalize="off" onChange={e=>updateProvider(id,'baseUrl',e.target.value)}/></label><label>API Key {p.configured&&<small>{t("已配置，留空保留")}</small>}<input type="password" value={p.apiKey??''} autoComplete="off" onChange={e=>updateProvider(id,'apiKey',e.target.value)}/></label><label className="check-row"><input type="checkbox" checked={!!p.clearKey} onChange={e=>updateProvider(id,'clearKey',e.target.checked)}/>{t("清除已保存密钥")}</label><label>{t("接口协议")}<select value={p.protocol} onChange={e=>updateProvider(id,'protocol',e.target.value)}><option value="chat-completion">Chat Completions</option><option value="text-completion">Text Completions</option></select></label><label className="check-row"><input type="checkbox" checked={!!p.allowInsecureHttp} onChange={e=>updateProvider(id,'allowInsecureHttp',e.target.checked)}/>{t("允许向此供应商地址使用明文 HTTP")}</label>
 <div className="actions"><button className="button secondary" disabled={busy} onClick={()=>void run(async()=>{const result=await callModel('settings.models',p);if(!alive.current)return;if(!Array.isArray(result.data)||result.data.length>10000)throw Error(t('模型目录格式不受支持，请手动添加模型'));
 const items=catalogLimits(result.data);const limits=new Map(items.map(m=>[m.id,m]));setData((old:R)=>({...old,profiles:old.profiles.map((model:R)=>{const record=limits.get(model.model);return (model.providerId??model.id)===id&&record?applyCatalogLimits(model,record):model})}));setCatalog({...catalog,[id]:items})})}>{t("获取模型目录")}</button><button className="button secondary" onClick={()=>addModel(id)}>{t("手动添加模型")}</button><button className="button secondary" disabled={busy} onClick={()=>remove(models.map(m=>m.id))}>{t("删除供应商")}</button></div>
 {catalog[id]&&<CatalogPicker key={id} items={catalog[id]} models={models} close={()=>dismiss(id)} apply={items=>appendModels(id,items)}/>}
 {models.map(model=>{const expanded=editing===model.id||!editing&&models.length===1;return <div className="model-details" key={model.id}>
 <button type="button" className="provider-title model-heading" disabled={busy}
  {...bind({title:model.model||t('新模型'),edit:()=>editModel(model.id),remove:()=>remove([model.id])})}
  aria-label={model.model||t("新模型")} aria-expanded={expanded} onClick={()=>setEditing(expanded?'closed':model.id)}>
   <span className="provider-summary"><strong>{model.model||t("新模型")}</strong>
    <small>{t("上下文")} {model.contextLimit} {t("· 输出")} {model.outputReserve}</small></span><ChevronDown className="provider-chevron" size={18}/></button>
 {expanded&&<>
 <label>{t("模型 ID")}<input id={`model-id-${model.id}`} value={model.model} placeholder={t("输入供应商的准确模型 ID")} onChange={e=>update(model.id,'model',e.target.value)}/></label><div className="field-row"><label>{t("上下文上限")}<input type="number" value={model.contextLimit??""} onChange={e=>update(model.id,'contextLimit',e.target.value===''?undefined:Number(e.target.value))}/><small>{t(origin(model,'contextLimit'))}</small></label><label>{t("输出预算")}<input type="number" value={model.outputReserve??""} onChange={e=>update(model.id,'outputReserve',e.target.value===''?undefined:Number(e.target.value))}/><small>{t(origin(model,'outputReserve'))}</small></label></div><label>{t("响应空闲超时（秒）")}<input type="number" min={15} max={3600} value={model.timeout??""} onChange={e=>update(model.id,'timeout',e.target.value===''?undefined:Number(e.target.value))}/></label>
 {model.protocol==='chat-completion'&&<label className="check-row"><input type="checkbox" checked={model.requestStreamUsage!==false} onChange={e=>update(model.id,'requestStreamUsage',e.target.checked)}/>{t("请求返回流式用量")}</label>}
 <details className="model-policy"><summary>{t("系统指令语义")}</summary>
 <label>{t("接口对系统指令的处理")}<select value={model.systemPolicy?.semantics??'unknown'} onChange={e=>update(model.id,'systemPolicy',{semantics:e.target.value,evidence:e.target.value==='unknown'?'not-declared':'用户配置'})}>
  <option value="unknown">{t("未知")}</option><option value="single-leading">{t("仅使用首条")}</option><option value="cumulative">{t("多条累积")}</option><option value="replace-in-history">{t("完整替换")}</option>
 </select></label>
 {model.systemPolicy&&model.systemPolicy.semantics!=='unknown'&&<label>{t("能力依据")}<input maxLength={256} value={model.systemPolicy.evidence} onChange={e=>update(model.id,'systemPolicy',{...model.systemPolicy,evidence:e.target.value})}/></label>}
 <p className="hint">{t("仅记录接口能力。新任务优先复用稳定前文，动态提示词仍放在后面。")}</p>
 </details>
 <div className="actions"><button className="button secondary" disabled={busy||!model.model} onClick={()=>void run(async()=>{await callModel('settings.test',model);if(alive.current)setMessage(t('{0} 连接测试成功',model.model))})}>{t("测试这个模型")}</button><button className="button secondary" disabled={busy} onClick={()=>remove([model.id])}>{t("删除模型")}</button></div></>}</div>})}</>}</section>})}
 <button className="add-model" onClick={()=>{const id=crypto.randomUUID();setExpanded(old=>({...old,[id]:true}));setData({...data,profiles:[...data.profiles,{id,providerId:id,name:'',baseUrl:'',model:'',protocol:'chat-completion',...defaults,timeout:600}],defaults:{...data.defaults,global:data.defaults.global||id}})}}><Plus size={18}/>{t("添加模型连接")}</button></section>
 <h3 className="subheading" id="assignment-heading">{t("按用途分配模型")}</h3>{[['global','默认模型'],['setting','设定与记忆'],['prose','正文模型'],['review','校验模型']].map(([key,label])=><label key={key}>{t(label)}<select value={data.defaults[key]??''} onChange={e=>setData({...data,defaults:{...data.defaults,[key]:e.target.value}})}><option value="">{key==='global'?t("请选择"):t("沿用默认模型")}</option>{data.profiles.map((p:R)=><option key={p.id} value={p.id}>{p.name||t("未命名供应商")} · {p.model||t("待填写模型")}</option>)}</select></label>)}
 </fieldset>}
 <section className="settings-tools" aria-labelledby="settings-tools-heading">
  <h3 id="settings-tools-heading">{t("创作工具")}</h3>
  <div className="actions"><button className="button secondary" onClick={()=>extra('preferences')}>{t("通用创作规则")}</button><button className="button secondary" onClick={()=>extra('comfy')}>{t("ComfyUI 立绘")}</button>
   {isNative&&<button className="button secondary" onClick={()=>void openCreationNotificationSettings().catch(error=>onError(error.message))}><Bell size={16}/>{t("后台进度通知")}</button>}
  </div>
 </section></>}
 </div>
 {!basic&&<footer className="sheet-actions">
  {message&&<p role="status" className="hint">{message}</p>}
  <button className="button" disabled={busy||loadState!=='ready'} onClick={()=>void run(async()=>{
   setSaving(true);
   try {
    const drafts=data.profiles.filter((profile:R)=>!String(profile.model??'').trim());
    const persistedDrafts=drafts.filter((profile:R)=>persistedProfileIds.current.has(profile.id));
    if(persistedDrafts.length){onError(t('已有模型的模型 ID 不能为空。请填写模型 ID，或删除该模型后再保存。'));return}
    const profiles=data.profiles.filter((profile:R)=>String(profile.model??'').trim()).map((profile:R)=>({...profile,model:String(profile.model).trim()}));
    if(profiles.length===0){onError(t('请至少填写一个模型 ID 后再保存。'));return}
    if(profiles.length>128){onError(t('最多可配置 128 个模型。'));return}
    const invalid=profiles.find((p:R)=>!Number.isInteger(p.contextLimit)||p.contextLimit<512||p.contextLimit>1e9||!Number.isInteger(p.outputReserve)||p.outputReserve<1||p.outputReserve>=p.contextLimit||!Number.isInteger(p.timeout)||p.timeout<15||p.timeout>3600);
    if(invalid){
     setExpanded(old=>({...old,[invalid.providerId??invalid.id]:true}));editModel(invalid.id);
     onError(invalid.model+t(' 的预算或超时无效。上下文至少 512，输出须小于上下文，超时 15–3600 秒。'));return;
    }
    const profileIds=new Set(profiles.map((profile:R)=>profile.id));
    const invalidDefaults=Object.entries(data.defaults).filter(([,id])=>!!id&&!profileIds.has(String(id)));
    if(invalidDefaults.length){onError(t('默认模型选择了尚未填写模型 ID 的草稿。请填写模型 ID 或改选已有模型后再保存。'));return}
    const saved=await request('settings.save',{...data,profiles});
    if(alive.current){savedData.current={profiles:[],defaults:{},...saved};setData(savedData.current);persistedProfileIds.current=new Set((saved.profiles??[]).map((profile:R)=>profile.id));setMessage(drafts.length?t('模型设置已保存；未填写模型 ID 的新模型未保存'):t('模型设置已保存'))}
   } finally {if(alive.current)setSaving(false)}
  })}><Save size={17}/>{saving?t("正在保存…"):t("保存模型设置")}</button>
 </footer>}</section></div>;
}
