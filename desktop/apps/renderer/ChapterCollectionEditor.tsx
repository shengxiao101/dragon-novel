import {t} from '../../../shared/language.mjs'
import React,{useState} from 'react'
import {BookOpen,FileText} from 'lucide-react'
import {MarkdownField} from './Markdown'

type Chapter={number:number;title:string;content:string}
type Collection={title:string;unitSummary?:string;content?:string;chapters:Chapter[]}

/** The chapter reader gets the available height; the summary never pushes it off screen. */
export function ChapterCollectionEditor({value,onChange}:{value:Collection;onChange:(value:Collection)=>void}){
 const [view,setView]=useState<'chapters'|'summary'>('chapters'),[index,setIndex]=useState(0)
 const chapter=value.chapters[index]
 const changeChapter=(patch:Partial<Chapter>)=>onChange({...value,chapters:value.chapters.map((c,i)=>i===index?{...c,...patch}:c)})
 return <div className="chapter-collection-editor">
  <label className="field collection-name"><span>{t("卡片名称")}</span><input value={value.title} onChange={e=>onChange({...value,title:e.target.value})}/></label>
  <div className="collection-view-switch" role="group" aria-label={t("单元章节卡查看方式")}>
   <button type="button" aria-pressed={view==='chapters'} onClick={()=>setView('chapters')}><BookOpen size={15}/>{t("章节设定")} <small>{value.chapters.length} {t("章")}</small></button>
   <button type="button" aria-pressed={view==='summary'} onClick={()=>setView('summary')}><FileText size={15}/>{t("单元摘要")}</button>
  </div>
  {view==='summary'?<div className="collection-summary"><MarkdownField label={t("单元摘要")} value={value.unitSummary??value.content??''} onChange={text=>onChange({...value,unitSummary:text,content:text})}/></div>:<div className="collection-chapters">
   <nav className="collection-chapter-list" aria-label={t("选择章节设定")}>{value.chapters.map((c,i)=><button type="button" key={c.number} aria-current={index===i?'page':undefined} onClick={()=>setIndex(i)}><span>{t("第{0}章", c.number)}</span><strong>{c.title}</strong></button>)}</nav>
   {chapter?<div className="collection-chapter-detail" key={chapter.number}>
    <label className="field collection-chapter-title"><span>{t("第{0}章",chapter.number)} · {t("章节标题")}</span><input value={chapter.title} onChange={e=>changeChapter({title:e.target.value})}/></label>
    <MarkdownField label={t("第{0}章 · 章节设定", chapter.number)} value={chapter.content} onChange={content=>changeChapter({content})}/>
   </div>:<p className="hint">{t("暂无章节设定。")}</p>}
  </div>}
 </div>
}
