import {t} from '../../../shared/language.mjs'
import {useState} from 'react';
import {Download,ListFilter,Plus,ChartColumn} from 'lucide-react';
import {request,type RecordValue as R} from './bridge';
import {useAction} from './PanelControls';

export function ModelUsage({job}:{job:R}){
 const calls:(R|null)[]=job.requestUsage?.length?job.requestUsage:job.usage?[job.usage]:[];
 if(!calls.length)return null;
 let partial=false;
 const totals={input:0,output:0,cache:0},known={input:0,output:0,cache:0};
 for(const call of calls){
  if(!call||call.partial)partial=true;
  if(!call)continue;
  const read=call.cache_read_input_tokens??call.cacheReadTokens;
  const write=call.cache_creation_input_tokens??call.cacheWriteTokens;
  const input=call.input_tokens??call.inputTokens;
  const values={
   input:call.prompt_tokens??call.promptTokens??(input!=null?input+(read??0)+(write??0):null),
   output:call.completion_tokens??call.completionTokens??call.output_tokens??call.outputTokens,
   cache:call.prompt_cache_hit_tokens??read??call.prompt_tokens_details?.cached_tokens??call.input_tokens_details?.cached_tokens??call.cache?.hitTokens
  };
  for(const key of ['input','output','cache'] as const){
   if(Number.isFinite(values[key])&&values[key]>=0){totals[key]+=values[key];known[key]++}
  }
 }
 const rate=known.input===calls.length&&known.cache===calls.length&&!partial&&totals.input>0&&totals.cache<=totals.input
  ?(totals.cache/totals.input*100).toFixed(1)+'%':null;
 const labels={input:'输入',output:'输出',cache:rate?'缓存命中率':'缓存命中'};
 const keys=['input','output','cache'] as const;
 partial ||= keys.some(k=>known[k]>0&&known[k]<calls.length);
 return <section className="usage-box" aria-label={t("模型用量")}>
  <div className="review-line"><strong><ChartColumn size={16}/>{t("模型用量")}</strong><small>{calls.length} {t("次请求 · Token")}</small></div>
  <div>{keys.map(k=><div key={k}>{labels[k]}<b>{k==='cache'&&rate?rate:known[k]?totals[k].toLocaleString('zh-CN'):'—'}</b></div>)}</div>
  {rate&&<small>{t("缓存命中")} {totals.cache.toLocaleString('zh-CN')} Token</small>}
  {partial&&<small>{t("只统计已返回的用量，未提供的字段以 — 显示。")}</small>}
 </section>;
}

type ExportRange={start:number;end:number;includeDrafts:boolean};
export function ManuscriptExport({current,count,disabled,send,onError}:{current:number;count:number;disabled:boolean;send:(range?:ExportRange)=>Promise<void>;onError:(s:string)=>void}){
 const [open,toggle]=useState(false),[from,start]=useState('1'),[to,end]=useState(String(count)),[drafts,include]=useState(false);
 const {busy,run}=useAction(onError);
 const valid=Number.isInteger(+from)&&Number.isInteger(+to)&&+from>0&&+to>=+from&&+to<=count;
 return <div className="editor-footer">
  <button className="text-button" disabled={busy||disabled} onClick={()=>void run(()=>send())}><Download size={16}/>{t("导出本卷正文与草稿")}</button>
  <button className="text-button" aria-expanded={open} disabled={busy} onClick={()=>toggle(!open)}><ListFilter size={16}/>{t("自选范围")}</button>
  {open&&<div className="export-range">
   <div className="review-line"><strong>{t("导出 Markdown")}</strong><button className="text-button" onClick={()=>{start(String(current));end(String(current))}}>{t("仅本章")}</button><button className="text-button" onClick={()=>{start('1');end(String(count))}}>{t("本卷全部")}</button></div>
   <div className="field-row"><label>{t("起始章")}<input value={from} type="number" min={1} max={count} inputMode="numeric" onChange={e=>start(e.target.value)}/></label>
    <label>{t("结束章")}<input value={to} type="number" min={1} max={count} inputMode="numeric" onChange={e=>end(e.target.value)}/></label></div>
   <div className="segment-bar">{['仅正式稿','含最新草稿'].map((label,i)=><button key={label} aria-pressed={drafts===!!i} onClick={()=>include(!!i)}>{t(label)}</button>)}</div>
   <small>{valid?(drafts?t("同一章优先导出非空草稿。"):t("跳过未定稿章节，有草稿时使用原正式稿。")):t('请按顺序填写 1 到 ')+count+t(' 之间的章节号。')}</small>
   <button className="button" disabled={!valid||busy||disabled} onClick={()=>void run(()=>send({start:+from,end:+to,includeDrafts:drafts}))}>{busy?t("正在准备文件…"):t("导出所选章节")}</button>
  </div>}
 </div>;
}

export function ParentPicker({entries,volume,self,value,change}:{entries:R[];volume:string;self?:string;value:string;change:(s:string)=>void}){
 const [filter,find]=useState('');
 const parents=entries.filter(c=>c.type==='world'&&c.volume===volume&&c.id!==self);
 const term=filter.trim().toLowerCase();
 const matches:R[]=[];
 for(const c of parents){
  if(!term||String(c.title).toLowerCase().includes(term))matches.push(c);
  if(matches.length===40)break;
 }
 const selected=parents.find(c=>c.id===value);
 if(selected&&!matches.includes(selected))matches.unshift(selected);
 if(!self&&!parents.length)return null;
 return <>
  {parents.length>40&&<label>{t("搜索上级条目")}<input type="search" placeholder={t("显示前 40 个匹配项")} value={filter} onChange={e=>find(e.target.value)}/></label>}
  <label>{t("上级世界条目")}<select value={value} onChange={e=>change(e.target.value)}><option value="">{t("根条目")}</option>
   {value&&!selected&&<option value={value} disabled>{t("原上级已失效，请重新选择")}</option>}
   {matches.map(c=><option key={c.id} value={c.id}>{c.title}</option>)}</select></label>
 </>
}

export function AddMaterial({character,volume,entries,projectId,locked,disabled,onError,changed}:{
 character:boolean;volume:string;entries:R[];projectId:string;locked:boolean;disabled:boolean;onError:(s:string)=>void;changed:()=>Promise<unknown>
}){
 const [open,toggle]=useState(false),[title,name]=useState(''),[body,describe]=useState(''),[parent,link]=useState('');
 const {busy,run}=useAction(onError);
 const label=character?t('新增人物'):t('新增世界条目');
 if(locked)return null;
 if(!open)return <button className="text-button add-material" disabled={disabled} onClick={()=>toggle(true)}><Plus size={16}/>{t(label)}</button>;
 const selected=!parent||entries.some(c=>c.id===parent&&c.volume===volume);
 return <section className="review-form new-material" aria-label={label}>
  <div className="review-line"><h3>{t(label)}</h3><button className="text-button" disabled={busy} onClick={()=>toggle(false)}>{t("收起")}</button></div>
  <label>{character?t("人物姓名"):t("条目名称")}<input value={title} onChange={e=>name(e.target.value)}/></label>
  {!character&&<ParentPicker entries={entries} volume={volume} value={parent} change={link}/>}
  <label>{character?t("身份与背景"):t("条目内容")}<textarea rows={5} value={body} onChange={e=>describe(e.target.value)}/></label>
  <small>{t("直接保存到本卷正式资料，可在详情继续编辑。")}</small>
  <button className="button" disabled={disabled||busy||!title.trim()||!body.trim()||!!parent&&!selected} onClick={()=>void run(async()=>{
   const card={volume,scope:'volume',title:title.trim(),content:body.trim(),...(character?
    {type:'character',status:'confirmed',character:{status:'confirmed',state:{name:title.trim(),identity:body.trim()}}}:
    {type:'world',status:'saved',parentId:parent||undefined})};
   await request('card.create',{projectId,card});
   toggle(false);name('');describe('');link('');await changed()
  })}>{busy?t("正在保存…"):t("保存到本卷")}</button>
 </section>;
}
