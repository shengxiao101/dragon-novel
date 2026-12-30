import {t} from '../../../shared/language.mjs'
import {useModalEditor} from './Controls'
import React,{useState} from 'react'
import {ArrowDown,ArrowUp,FileJson,Save,SlidersHorizontal,TextQuote} from 'lucide-react'
import {Select} from './Select'
import {promptOrderSelection,replacePromptOrder} from '../../packages/novel-domain/legacy/src/compat/prompt-order.js'

export type EditablePreset={id:string;revision:number;sourceName:string;sourceFormat:string;text:string}
type Props={record:EditablePreset;onSave:(text:string)=>Promise<unknown>;onCancel:()=>void}
const sampling=[['temperature','温度',0,2,.01],['top_p','Top P',0,1,.01],['frequency_penalty','频率惩罚',-2,2,.01],['presence_penalty','存在惩罚',-2,2,.01],['openai_max_tokens','输出上限',1,200000,1]] as const
const object=(value:any)=>value!==null&&typeof value==='object'&&!Array.isArray(value)

/** Edit raw author data, preserving unknown fields and all unselected order blocks. */
export function PresetEditor({record,onSave,onCancel}:Props){
  const [document,setDocument]=useState<any>(()=>JSON.parse(record.text.replace(/^\uFEFF/,''))),[raw,setRaw]=useState(record.text),[tab,setTab]=useState('prompts'),[selected,setSelected]=useState(''),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false),[invalid,setInvalid]=useState('')
  const wrapped=record.sourceFormat==='prompt_manager_bundle',data=wrapped?document.data:document
  const samplingSupported=['openai_api_preset','prompt_manager_bundle','prompt_manager_flat'].includes(record.sourceFormat)
  const payload=object(data)?data:{},prompts=(Array.isArray(payload.prompts)?payload.prompts:[]).filter((prompt:any)=>object(prompt)&&typeof prompt.identifier==='string')
  const originalOrder=promptOrderSelection(payload).order,order=originalOrder.filter((entry:any)=>object(entry)&&typeof entry.identifier==='string'),orderValid=order.length===originalOrder.length&&new Set(prompts.map((prompt:any)=>prompt.identifier)).size===prompts.length
  const rows=[...order,...prompts.filter((prompt:any)=>!order.some((entry:any)=>entry.identifier===prompt.identifier)).map((prompt:any)=>({identifier:prompt.identifier,enabled:false}))]
  const active=rows.some((entry:any)=>entry.identifier===selected)?selected:rows[0]?.identifier,chosen=prompts.find((prompt:any)=>prompt.identifier===active)
  const update=(next:any)=>{setDocument(wrapped?{...document,data:next}:next);setDirty(true);setInvalid('')}
  const patchPrompt=(patch:any)=>update({...payload,prompts:payload.prompts.map((prompt:any)=>prompt?.identifier===active?{...prompt,...patch}:prompt)})
  const toggle=(identifier:string,enabled:boolean)=>{
    const exists=order.some((entry:any)=>entry.identifier===identifier)
    update(replacePromptOrder(payload,exists?order.map((entry:any)=>entry.identifier===identifier?{...entry,enabled}:entry):[...order,{identifier,enabled}]))
  }
  const move=(index:number,delta:number)=>{
    const next=[...order],target=index+delta
    if(index<0||index>=next.length||target<0||target>=next.length)return
    setSelected(active)
    ;[next[index],next[target]]=[next[target],next[index]]
    update(replacePromptOrder(payload,next))
  }
  const changeTab=(next:string)=>{
    if(next===tab)return
    if(tab==='json'){
      try{const value=JSON.parse(raw.replace(/^\uFEFF/,''));if(!object(value)||wrapped&&!object(value.data))throw Error();setDocument(value)}
      catch{setInvalid('JSON 格式有误，请修正后切换或保存。');return}
    }
    if(next==='json')setRaw(JSON.stringify(document,null,2))
    setInvalid('');setTab(next)
  }
  const save=async()=>{
    if(saving||!dirty)return
    setSaving(true)
    try{await onSave(tab==='json'?raw:JSON.stringify(document,null,2)+'\n')}finally{setSaving(false)}
  }
  const closeEditor=useModalEditor(dirty,saving,onCancel)
  return <div className="preset-editor">
    <div className="preset-editor-heading"><div><strong>{record.sourceName}</strong><span>r{record.revision}{dirty?t(" · 尚未保存"):''}</span></div><p>{t("保存后，跟随最新版的作品会在新任务中使用此版本。")}</p></div>
    <fieldset disabled={saving} className="preset-editor-fields"><div className="preset-editor-body">
      <div className="tab-buttons" aria-label={t("预设编辑内容")}>{[['prompts','提示词',TextQuote],['sampling','采样参数',SlidersHorizontal],['json','完整 JSON',FileJson]].map(([key,label,Icon]:any)=><button type="button" key={key} className={tab===key?'active':''} onClick={()=>changeTab(key)}><Icon size={14}/>{t(label)}</button>)}</div>
      {invalid&&<p className="notice error-notice" role="alert">{invalid}</p>}
      {tab==='prompts'&&(rows.length&&orderValid?<div className="preset-prompt-layout">
        <div className="preset-prompt-list" aria-label={t("提示词顺序")}>{rows.map((entry:any,index:number)=>{const prompt=prompts.find((item:any)=>item.identifier===entry.identifier);return <div className={`preset-prompt-row ${entry.identifier===active?'active':''}`} key={`${entry.identifier}:${index}`}>
          <input type="checkbox" aria-label={t("启用 {0}", prompt?.name||entry.identifier)} checked={entry.enabled===true} onChange={event=>toggle(entry.identifier,event.target.checked)}/>
          <button type="button" className="preset-prompt-select" onClick={()=>setSelected(entry.identifier)}><strong>{prompt?.name||entry.identifier}</strong><small>{prompt?.marker?t("动态占位"):prompt?.role??t("内置区块")}{index>=order.length?t(" · 未编入顺序"):''}</small></button>
          <div className="preset-order-actions"><button type="button" className="icon-button" aria-label={t("上移 {0}", prompt?.name||entry.identifier)} disabled={index===0||index>=order.length} onClick={()=>move(index,-1)}><ArrowUp size={13}/></button><button type="button" className="icon-button" aria-label={t("下移 {0}", prompt?.name||entry.identifier)} disabled={index>=order.length-1} onClick={()=>move(index,1)}><ArrowDown size={13}/></button></div>
        </div>})}</div>
        <div className="preset-prompt-detail">{chosen?<><div className="preset-prompt-meta"><label className="field"><span>{t("词条名称")}</span><input aria-label={t("词条名称")} value={chosen.name??''} onChange={event=>patchPrompt({name:event.target.value})}/></label><label className="field"><span>{t("消息角色")}</span><Select aria-label={t("消息角色")} value={chosen.role??'system'} onChange={event=>patchPrompt({role:event.target.value})}><option value="system">{t("System · 系统")}</option><option value="user">{t("User · 用户")}</option><option value="assistant">{t("Assistant · 助手")}</option>{chosen.role&&!['system','user','assistant'].includes(chosen.role)&&<option value={chosen.role}>{chosen.role}</option>}</Select></label></div><label className="field preset-prompt-content"><span>{t("提示词内容")}{chosen.marker&&<small>{t("动态占位内容由创作上下文提供")}</small>}</span><textarea aria-label={t("提示词内容")} className="preset-content-input" rows={13} disabled={chosen.marker===true} value={chosen.content??''} onChange={event=>patchPrompt({content:event.target.value})}/></label><small className="hint">{t("宏和特殊标记原样保留。")}</small></>:<p className="hint">{t("这是预设引用的内置区块，可调整启用状态与顺序。")}</p>}</div>
      </div>:<div className="preset-editor-empty">{orderValid?t("这份预设没有提示词列表，可编辑采样参数或完整 JSON。"):t("提示词顺序或标识包含非标准数据，请在“完整 JSON”中编辑。")}</div>)}
      {tab==='sampling'&&(samplingSupported?<div className="preset-sampling-grid">{sampling.map(([key,label,min,max,step])=><label className="field" key={key}><span>{t(label)}<small>{payload[key]===undefined?t("未指定"):t("已设置")}</small></span><input aria-label={label} type="number" min={min} max={max} step={step} value={payload[key]??''} placeholder={t("沿用默认")} onChange={event=>{const next={...payload};if(event.target.value==='')delete next[key];else next[key]=Number(event.target.value);update(next)}}/></label>)}<p className="hint">{t("其他推理、宏、注入及扩展参数可在“完整 JSON”中修改，未编辑字段会保留。")}</p></div>:<div className="preset-editor-empty">{t("这份预设使用其他格式，请在“完整 JSON”中修改对应参数。")}</div>)}
      {tab==='json'&&<label className="field preset-json-field"><span>{t("预设 JSON")} <small>{t("保留全部字段与原有结构")}</small></span><textarea aria-label={t("预设 JSON")} className="preset-json-input" rows={20} spellCheck={false} value={raw} onChange={event=>{setRaw(event.target.value);setDirty(true);setInvalid('')}}/></label>}
    </div></fieldset>
    <footer className="modal-actions"><button type="button" className="button secondary" disabled={saving} onClick={closeEditor}>{t("取消")}</button><button type="button" className="button primary" disabled={!dirty||saving} onClick={save}><Save size={15}/>{saving?t("正在保存…"):t("保存预设")}</button></footer>
  </div>
}
