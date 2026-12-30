import {t} from '../../../shared/language.mjs'
import {useState} from 'react';
import {ArrowLeft,CheckCircle2,AlertCircle} from 'lucide-react';
import type {RecordValue as R} from './bridge';
import {Button} from './PanelControls';

export const characterFields:R={name:'姓名',identity:'身份',appearance:'外貌',personality:'性格',motivation:'动机',currentCondition:'当前处境',pastEvents:'经历',aliases:'别名',abilities:'能力',resources:'资源',relationships:'关系',knowledge:'知情范围',customFields:'其他资料'};

export function CandidateEditor({card,busy,back,save}:{card:R;busy:boolean;back:()=>void;save:(patch:R)=>void}){
 const [value,set]=useState(card),[raw,setRaw]=useState<string|null>(null),[error,warn]=useState('');
 const [index,choose]=useState(0);
 const character=card.type==='character',collection=card.type==='chapter-collection';
 const chapter=value.chapters?.[index];
 function parse(){
  try{
   const data=raw===null?value:JSON.parse(raw);
   if(!data||typeof data!=='object'||Array.isArray(data)||typeof data.title!=='string'||!data.title.trim())throw Error('请填写候选标题');
   if(typeof data.content!=='string')throw Error('候选内容需要是文本');
   if(character&&(!data.characterState||typeof data.characterState.name!=='string'||!data.characterState.name.trim()))throw Error('请填写人物姓名');
   if(collection&&(!Array.isArray(data.chapters)||data.chapters.length!==card.chapters.length||data.chapters.some((c:R,i:number)=>c?.number!==card.chapters[i].number||typeof c.title!=='string'||typeof c.content!=='string')))throw Error('请保留原章节编号、标题和内容');
   if(collection&&data.unitSummary!=null&&typeof data.unitSummary!=='string')throw Error('单元摘要需要是文本');
   for(const key of character?['characterPlan','characterAuthorNotes']:[]){
    if(data[key]!=null&&typeof data[key]!==typeof card[key]&&card[key]!=null)throw Error('请保留原有人物字段格式');
   }
   warn('');return data;
  }catch(e){warn(e instanceof SyntaxError?'JSON 格式有误，请检查引号、逗号和括号。':(e as Error).message)}
 }
 const updateChapter=(patch:R)=>set({...value,chapters:value.chapters.map((item:R,i:number)=>i===index?{...item,...patch}:item)});
 return <section className="review-form">
  <div className="review-line">
   <button className="text-button" disabled={busy} onClick={back}><ArrowLeft size={16}/>{t("返回候选")}</button>
   <button className="text-button" disabled={busy} onClick={()=>{
    if(raw===null)setRaw(JSON.stringify(value,null,2));
    else{const data=parse();if(data){set(data);setRaw(null)}}
   }}>{raw===null?t("高级 JSON"):t("返回表单")}</button>
  </div>
  {raw!==null?<label>{t("候选字段（完整 JSON）")}<textarea className="json-editor" rows={15} spellCheck={false} value={raw} onChange={e=>setRaw(e.target.value)}/></label>:<>
   {!character&&<label>{t("候选标题")}<input value={value.title??''} onChange={e=>set({...value,title:e.target.value})}/></label>}
   {collection&&chapter?<><label>{t("单元摘要")}<textarea rows={4} value={value.unitSummary??''} onChange={e=>set({...value,unitSummary:e.target.value})}/></label>
    <label>{t("切换章节")}<select value={index} onChange={e=>choose(Number(e.target.value))}>{value.chapters.map((ch:R,i:number)=><option key={ch.number} value={i}>{t("第 {0} 章",ch.number)} · {ch.title}</option>)}</select></label>
    <label>{t("章节标题")}<input value={chapter.title} onChange={e=>updateChapter({title:e.target.value})}/></label>
    <label>{t("章设内容")}<textarea rows={9} value={chapter.content} onChange={e=>updateChapter({content:e.target.value})}/></label>
   </>:character?<>{Object.entries(value.characterState??{}).map(([key,text])=>typeof text==='string'&&<label key={key}>{characterFields[key]??key}
    <textarea rows={key==='name'?1:3} value={text} onChange={e=>set({...value,...(key==='name'?{title:e.target.value}:{}),characterState:{...value.characterState,[key]:e.target.value}})}/></label>)}
    <label>{t("未来计划")}<textarea value={value.characterPlan??''} onChange={e=>set({...value,characterPlan:e.target.value})}/></label>
    {['notes','secrets'].map(key=><label key={key}>{key==='notes'?t("作者备注"):t("作者秘密")}<textarea value={value.characterAuthorNotes?.[key]??''} onChange={e=>set({...value,characterAuthorNotes:{...value.characterAuthorNotes,[key]:e.target.value}})}/></label>)}
    <p className="hint">{t("关系、能力等列表可在高级 JSON 中修改。")}</p>
   </>:<label>{t("候选内容")}<textarea rows={12} value={value.content??''} onChange={e=>set({...value,content:e.target.value})}/></label>}
  </>}
  {error&&<p role="alert">{error}</p>}
  <p className="hint">{t("保存后仍为候选，采纳后才写入正式资料。")}</p>
  <Button disabled={busy} onClick={()=>{const data=parse();if(data)save(data)}}>{t("保存候选")}</Button>
 </section>;
}

export function ReviewReport({rows,remaining}:{rows:R[];remaining:number}){
 const [issues,filter]=useState(remaining>0),[limit,more]=useState(16);
 const list=issues?rows.filter(r=>!r.valid):rows;
 return <section className="review-report">
  <div className="review-line"><strong>{t("通过")} {rows.length-remaining} / {rows.length} {t("项")}</strong><button className="text-button" aria-pressed={issues} onClick={()=>{filter(!issues);more(16)}}>{issues?t("显示全部检查"):t('只看问题（')+remaining+'）'}</button></div>
  {!!rows.length&&<progress aria-label={t("检查通过项")} value={rows.length-remaining} max={rows.length}/>}
  {!list.length&&<p className="hint">{rows.length?t("全部通过"):t("暂无检查结果")}</p>}
  {list.slice(0,limit).map((row,i)=><div className="report-row" data-valid={row.valid} key={i}>
   {row.valid?<CheckCircle2 size={16}/>:<AlertCircle size={16}/>}<div><strong>{[row.card,row.field].filter(Boolean).join(' · ')}</strong>
    <p>{row.message||[row.actual??'—',row.minimum??row.required??'—'].join(' / ')}</p></div></div>)}
  {list.length>limit&&<button className="text-button" onClick={()=>more(limit+16)}>{t("更多检查项（余")} {list.length-limit}）</button>}
 </section>;
}
