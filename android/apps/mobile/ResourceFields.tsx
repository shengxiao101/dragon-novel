import {t} from '../../../shared/language.mjs'
import {useState} from 'react';
import type {RecordValue as R} from './bridge';
import {worldbookEntryValue} from '../../vendor/shared/apps/renderer/worldbook-editing.mjs';
import './workspace-tools.css';

const positions=['角色定义前','角色定义后','作者注释前','作者注释后','指定消息深度','示例消息前','示例消息后','命名出口'];
const switches=[['constant','常驻词条'],['selective','使用辅助关键词'],['useProbability','使用激活概率'],
 ['excludeRecursion','不参与递归匹配'],['preventRecursion','不触发后续递归']] as const;
const numberFields=[['order','插入优先级',undefined],['depth','消息深度',0],['probability','激活概率（%）',0],
 ['scanDepth','扫描深度',0],['sticky','持续步数',0],['cooldown','冷却步数',0],['delay','延迟步数',0]] as const;
const keywordText=(value:unknown)=>Array.isArray(value)?value.join('\n'):'';
function KeywordEditor({label,value,disabled,change}:{label:string;value:unknown;disabled:boolean;change:(keys:string[])=>void}){
 const [text,setText]=useState(()=>keywordText(value));
 return <label>{t(label)}<textarea rows={2} value={text} disabled={disabled} onChange={e=>{
  const next=e.target.value;setText(next);change(next.split(/\r?\n/).filter(word=>word.trim()));
 }}/></label>;
}
export function ResourceFields({active,locked,patch}:{active:R;locked:boolean;patch:(key:string,next:unknown)=>void}){
 const [tab,setTab]=useState<'text'|'activation'>('text');
 const value=(key:string)=>worldbookEntryValue(active,key);
 return <section className="worldbook-fields" aria-label={t("世界书词条编辑")}>
  {locked&&<p className="hint">{t("此词条随来源设定同步，请在来源卡中修改。")}</p>}
  <div className="resource-tabs" aria-label={t("世界书编辑内容")}>
   <button type="button" aria-pressed={tab==='text'} onClick={()=>setTab('text')}>{t("词条内容")}</button>
   <button type="button" aria-pressed={tab==='activation'} onClick={()=>setTab('activation')}>{t("激活设置")}</button>
  </div>
  <label className="check-row"><input type="checkbox" disabled={locked} checked={!value('disable')} onChange={e=>patch('disable',!e.target.checked)}/>{t("启用词条")}</label>
  {tab==='text'?<>
   <label>{t("词条名称")}<input disabled={locked} value={value('comment')??''} onChange={e=>patch('comment',e.target.value)}/></label>
   <KeywordEditor key={active.key+':primary'} label={t("主要关键词（每行一个）")} value={value('key')} disabled={locked} change={next=>patch('key',next)}/>
   <KeywordEditor key={active.key+':secondary'} label={t("辅助关键词（每行一个）")} value={value('keysecondary')} disabled={locked} change={next=>patch('keysecondary',next)}/>
   <label>{t("词条正文")}<textarea rows={8} disabled={locked} value={value('content')??''} onChange={e=>patch('content',e.target.value)}/></label>
  </>:<>
   <div className="resource-switches">{switches.map(([key,label])=><label className="check-row" key={key}>
    <input type="checkbox" checked={value(key)===true} disabled={locked} onChange={e=>patch(key,e.target.checked)}/>{t(label)}
   </label>)}</div>
   <div className="resource-numbers">
    <label>{t("插入位置")}<select disabled={locked} value={String(value('position'))} onChange={e=>patch('position',Number(e.target.value))}>{positions.map((label,n)=><option key={label} value={n}>{t(label)}</option>)}</select></label>
    <label>{t("辅助关键词逻辑")}<select disabled={locked||active.character} value={String(value('selectiveLogic'))} onChange={e=>patch('selectiveLogic',Number(e.target.value))}>
     {['匹配任意一个','不全部匹配','全部不匹配','全部匹配'].map((label,n)=><option key={label} value={n}>{t(label)}</option>)}
    </select></label>
    {numberFields.map(([key,label,min])=><label key={key}>{t(label)}<input type="number" min={min} max={key==='probability'?100:undefined} step={1}
     disabled={locked} placeholder={t("沿用默认")} value={value(key)??''} onChange={e=>{if(!e.target.validity.badInput&&e.target.validity.valid)patch(key,e.target.value===''?null:e.target.valueAsNumber)}}/></label>)}
    <label>{t("注入消息角色")}<select disabled={locked} value={String(value('role'))} onChange={e=>patch('role',Number(e.target.value))}>
     <option value={0}>{t("System · 系统")}</option><option value={1}>{t("User · 用户")}</option><option value={2}>{t("Assistant · 助手")}</option>
    </select></label>
    <label>{t("命名出口")}<input disabled={locked} value={value('outletName')??''} onChange={e=>patch('outletName',e.target.value)}/></label>
    {([['caseSensitive','区分大小写'],['matchWholeWords','完整单词匹配']] as const).map(([key,label])=><label key={key}>{t(label)}
     <select disabled={locked} value={value(key)===null?'default':String(value(key))} onChange={e=>patch(key,e.target.value==='default'?null:e.target.value==='true')}>
      <option value="default">{t("沿用全局")}</option><option value="true">{t("开启")}</option><option value="false">{t("关闭")}</option>
     </select>
    </label>)}
   </div>
  </>}
 </section>;
}

export function PagedPreview({text,label}:{text:string;label?:string}){
 const [offsets,setOffsets]=useState([0]);
 const offset=offsets[offsets.length-1];
 const size=24*1024;
 let end=Math.min(offset+size,text.length);
 if(end<text.length&&text.charCodeAt(end-1)>=0xd800&&text.charCodeAt(end-1)<=0xdbff)end--;
 return <>
  <pre aria-label={label}>{text.slice(offset,end)}</pre>
  {text.length>size&&<div className="actions">
   <button className="text-button" disabled={offset===0} onClick={()=>setOffsets(offsets.slice(0,-1))}>{t("上一段")}</button>
   <button className="text-button" disabled={end===text.length} onClick={()=>setOffsets([...offsets,end])}>{t("下一段")}</button>
  </div>}
 </>;
}
