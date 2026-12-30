import {t} from '../../../shared/language.mjs'
import {useModalEditor} from './Controls'
import React,{useMemo,useState} from 'react'
import {FileJson,Save,Search,SlidersHorizontal,TextQuote} from 'lucide-react'
import {Select} from './Select'
import {worldbookEntries,worldbookEntryValue,patchWorldbookEntry} from './worldbook-editing.mjs'

export type EditableWorldbook={bookId:string;revision:number;sourceName:string;sourceFormat:string;activationSupported:boolean;entryCount:number;protectedEntryIds:string[];text:string}
type Props={record:EditableWorldbook;onSave:(text:string)=>Promise<unknown>;onCancel:()=>void}
const positions=['角色定义前','角色定义后','作者注释前','作者注释后','指定消息深度','示例消息前','示例消息后','命名出口']
const booleanFields=[['constant','常驻词条'],['selective','使用辅助关键词'],['useProbability','使用激活概率'],['excludeRecursion','不参与递归匹配'],['preventRecursion','不触发后续递归']] as const
const numberFields=[['order','插入优先级',undefined],['depth','消息深度',0],['probability','激活概率（%）',0],['scanDepth','扫描深度',0],['sticky','持续步数',0],['cooldown','冷却步数',0],['delay','延迟步数',0]] as const
const keyText=(value:any)=>Array.isArray(value)?value.join('\n'):''
const keys=(text:string)=>text.split(/\r?\n/).filter(value=>value.trim()!=='')
function KeywordField({label,value,locked,onChange}:{label:string;value:any;locked:boolean;onChange:(keys:string[])=>void}){
  const [text,setText]=useState(()=>keyText(value))
  return <label className="field"><span>{t(label)}<small>{t("每行一个")}</small></span><textarea aria-label={label} rows={2} disabled={locked} value={text} onChange={event=>{setText(event.target.value);onChange(keys(event.target.value))}}/></label>
}
export function WorldbookEditor({record,onSave,onCancel}:Props){
  const [document,setDocument]=useState<any>(()=>JSON.parse(record.text.replace(/^\uFEFF/,'')))
  const [raw,setRaw]=useState(record.text),[tab,setTab]=useState(()=>worldbookEntries(document,record.sourceFormat).supported?'entries':'json'),[search,setSearch]=useState(''),[selected,setSelected]=useState(''),[dirty,setDirty]=useState(false),[saving,setSaving]=useState(false),[invalid,setInvalid]=useState('')
  const view=useMemo(()=>worldbookEntries(document,record.sourceFormat),[document,record.sourceFormat])
  const protectedIds=new Set(record.protectedEntryIds??[])
  const filtered=view.rows.filter(row=>`${worldbookEntryValue(row,'comment')}\n${row.uid}\n${keyText(worldbookEntryValue(row,'key'))}`.toLowerCase().includes(search.toLowerCase()))
  const active=view.rows.find(row=>row.key===selected)??filtered[0],locked=!!active&&protectedIds.has(active.uid)
  const [cleared,setCleared]=useState('')
  const value=(field:string)=>active?worldbookEntryValue(active,field):null
  const update=(key:string,field:string,next:any)=>{setDocument((current:any)=>patchWorldbookEntry(current,record.sourceFormat,key,field,next));setDirty(true)}
  const patch=(field:string,next:any)=>{if(active&&!locked){setSelected(active.key);update(active.key,field,next)}}
  const changeTab=(next:string)=>{
    if(next===tab)return
    if(tab==='json'){
      try{const parsed=JSON.parse(raw.replace(/^\uFEFF/,''));if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error();if(next!=='json'&&!worldbookEntries(parsed,record.sourceFormat).supported)throw Error();setDocument(parsed)}catch{setInvalid('JSON 格式或词条结构有误，请修正后切换。');return}
    }
    if(next==='json')setRaw(JSON.stringify(document,null,2))
    setInvalid('');setTab(next)
  }
  const save=async()=>{if(!dirty||saving)return;setSaving(true);try{await onSave(tab==='json'?raw:JSON.stringify(document,null,2)+'\n')}finally{setSaving(false)}}
  const closeEditor=useModalEditor(dirty,saving,onCancel)
  return <div className="preset-editor worldbook-editor">
    <div className="preset-editor-heading"><div><strong>{record.sourceName||t("世界书")}</strong><span>r{record.revision} · {view.supported?view.rows.length:record.entryCount} {t("个词条")}{dirty?t(" · 尚未保存"):''}</span></div><p>{view.supported?t("修改用于后续新任务，已发出的请求不受影响。"):t("此来源格式请使用完整 JSON 编辑，保留原有结构。")}</p></div>
    <fieldset className="preset-editor-fields" disabled={saving}><div className="preset-editor-body">
      <div className="tab-buttons" aria-label={t("世界书编辑内容")}>{[['entries','词条内容',TextQuote],['settings','激活设置',SlidersHorizontal],['json','完整 JSON',FileJson]].map(([key,label,Icon]:any)=><button type="button" key={key} disabled={key!=='json'&&!view.supported} className={tab===key?'active':''} onClick={()=>changeTab(key)}><Icon size={14}/>{t(label)}</button>)}</div>
      {invalid&&<p className="notice error-notice" role="alert">{invalid}</p>}
      {tab!=='json'&&<div className="preset-prompt-layout worldbook-entry-layout">
        <div className="worldbook-entry-sidebar"><label className="worldbook-entry-search"><Search size={15}/><input aria-label={t("搜索世界书词条")} placeholder={t("搜索名称、关键词…")} value={search} onChange={event=>{setSearch(event.target.value);setSelected('')}}/></label><div className="preset-prompt-list" aria-label={t("世界书词条列表")}>{filtered.map(row=><div key={row.key} className={`preset-prompt-row ${row.key===active?.key?'active':''}`}><input type="checkbox" aria-label={t("启用 {0}", worldbookEntryValue(row,'comment')||row.uid)} disabled={protectedIds.has(row.uid)} checked={!worldbookEntryValue(row,'disable')} onChange={event=>update(row.key,'disable',!event.target.checked)}/><button type="button" className="preset-prompt-select" onClick={()=>setSelected(row.key)}><strong>{worldbookEntryValue(row,'comment')||t("词条 {0}", row.uid)}</strong><small>{protectedIds.has(row.uid)?t("来源设定同步"):worldbookEntryValue(row,'constant')?t("常驻"):t("关键词触发")} · {row.uid}</small></button></div>)}{!filtered.length&&<p className="hint worldbook-entry-empty">{view.rows.length?t("没有匹配的词条"):t("这本世界书暂无词条，可在完整 JSON 中添加。")}</p>}</div></div>
        {active?<div className="worldbook-entry-detail">
          {locked&&<p className="hint warning-text">{t("此词条随来源设定同步，请在来源卡中修改。")}</p>}
          {tab==='entries'?<><div className="preset-prompt-meta"><label className="field"><span>{t("词条名称")}</span><input aria-label={t("世界书词条名称")} disabled={locked} value={value('comment')??''} onChange={event=>patch('comment',event.target.value)}/></label><label className="field"><span>{t("触发方式")}</span><Select aria-label={t("世界书触发方式")} disabled={locked} value={value('constant')?'constant':'keywords'} onChange={event=>patch('constant',event.target.value==='constant')}><option value="keywords">{t("关键词触发")}</option><option value="constant">{t("常驻词条")}</option></Select></label></div>
            <div className="worldbook-entry-keywords">{[['key','主要关键词'],['keysecondary','辅助关键词']].map(([field,label])=><KeywordField key={`${active.key}:${field}`} label={label} value={value(field)} locked={locked} onChange={next=>patch(field,next)}/>)}</div>
            <label className="field worldbook-entry-content"><span>{t("词条正文")}</span><textarea className="preset-content-input" aria-label={t("世界书词条正文")} disabled={locked} value={value('content')??''} onChange={event=>patch('content',event.target.value)}/></label><small className="hint">{t("宏、正则关键词及未编辑字段原样保留。")}</small>
          </>:<div className="worldbook-entry-settings">
            <div className="worldbook-switches">{booleanFields.map(([field,label])=><label className="checkbox-row" key={field}><input type="checkbox" disabled={locked} checked={value(field)===true} onChange={event=>patch(field,event.target.checked)}/>{t(label)}</label>)}</div>
            <div className="two-fields"><label className="field"><span>{t("插入位置")}</span><Select aria-label={t("世界书插入位置")} disabled={locked} value={String(value('position'))} onChange={event=>patch('position',Number(event.target.value))}>{positions.map((label,index)=><option key={index} value={String(index)}>{t(label)}</option>)}</Select></label><label className="field"><span>{t("辅助关键词逻辑")}</span><Select aria-label={t("辅助关键词逻辑")} disabled={locked||active.character} value={String(value('selectiveLogic'))} onChange={event=>patch('selectiveLogic',Number(event.target.value))}>{['匹配任意一个','不全部匹配','全部不匹配','全部匹配'].map((label,index)=><option key={index} value={String(index)}>{t(label)}</option>)}</Select>{active.character&&<small className="hint">{t("该来源格式沿用默认逻辑。")}</small>}</label></div>
            <div className="two-fields">{numberFields.map(([field,label,min])=><label className="field" key={field}><span>{t(label)}</span><input type="number" aria-label={label} disabled={locked} min={min} max={field==='probability'?100:undefined} step={1} placeholder={t("沿用默认")} value={cleared===active.key+':'+field?'':value(field)??''} onBlur={()=>setCleared('')} onChange={event=>{const empty=event.target.value==='';setCleared(empty?active.key+':'+field:'');if(!empty||!['order','depth','probability'].includes(field))patch(field,empty?null:Number(event.target.value));else patch(field,undefined)}}/></label>)}<label className="field"><span>{t("注入消息角色")}</span><Select aria-label={t("世界书注入消息角色")} disabled={locked} value={String(value('role'))} onChange={event=>patch('role',Number(event.target.value))}><option value="0">{t("System · 系统")}</option><option value="1">{t("User · 用户")}</option><option value="2">{t("Assistant · 助手")}</option></Select></label>{[['caseSensitive','区分大小写'],['matchWholeWords','完整单词匹配']].map(([field,label])=><label className="field" key={field}><span>{t(label)}</span><Select aria-label={label} disabled={locked} value={value(field)===null?'default':String(value(field))} onChange={event=>patch(field,event.target.value==='default'?null:event.target.value==='true')}><option value="default">{t("沿用全局设置")}</option><option value="true">{t("开启")}</option><option value="false">{t("关闭")}</option></Select></label>)}<label className="field"><span>{t("命名出口")}</span><input aria-label={t("世界书命名出口")} disabled={locked} value={value('outletName')??''} onChange={event=>patch('outletName',event.target.value)}/></label></div><p className="hint">{t("正文创作中，每次采纳正文推进一步；校验和重试不额外推进。其他分组与扩展参数可在完整 JSON 中调整。")}</p>
          </div>}
        </div>:<div className="preset-editor-empty">{t("选择或搜索一个词条，查看内容与激活设置。")}</div>}
      </div>}
      {tab==='json'&&<label className="field preset-json-field"><span>{t("世界书 JSON")} <small>{t("保留原格式与全部字段")}</small></span><textarea className="preset-json-input" aria-label={t("世界书 JSON")} spellCheck={false} value={raw} onChange={event=>{setRaw(event.target.value);setDirty(true);setInvalid('')}}/></label>}
    </div></fieldset>
    <footer className="modal-actions"><button type="button" className="button secondary" disabled={saving} onClick={closeEditor}>{t("取消")}</button><button type="button" className="button primary" disabled={!dirty||saving} onClick={save}><Save size={15}/>{saving?t("正在保存…"):t("保存世界书")}</button></footer>
  </div>
}
