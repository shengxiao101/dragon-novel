import {t} from '../../../shared/language.mjs'
import {ChevronRight, type LucideIcon} from 'lucide-react';
import {useEffect, type ReactNode} from 'react';
import {useCardActions} from './CardActions';
import './gallery.css';

export function GalleryCard({title, icon:Icon, label, summary, meta, open, edit, copy, remove, disabled, children}: {
 title:string; icon:LucideIcon; label?:string; summary?:string; meta?:string; open?:()=>void;
 edit?:()=>void; copy?:()=>void; remove?:()=>void; disabled?:boolean; children?:ReactNode;
}){
 const {bind}=useCardActions();
 const content=<>
  <span className="gallery-card-top"><span className="gallery-icon">{label==='人物'&&title?<b aria-hidden="true">{String.fromCodePoint(title.codePointAt(0)!)}</b>:<Icon size={19} aria-hidden="true"/>}</span>{label&&<span className="gallery-label">{t(label)}</span>}</span>
  <h3>{title}</h3>
  {summary&&<p className="gallery-excerpt">{summary}</p>}
  <span className="gallery-card-footer">{meta&&<small>{meta}</small>}{open&&<span className="gallery-open"><ChevronRight size={15} aria-hidden="true"/></span>}</span>
 </>;
 return <article className="gallery-card" data-kind={label}>
  {open?<button type="button" className="gallery-card-body" disabled={disabled} aria-label={t("查看 {0}", title)}
   {...(edit&&remove?bind({title,edit,copy,remove}):{})} onClick={open}>{content}</button>:<div className="gallery-card-body">{content}</div>}
  {children&&<div className="gallery-card-actions">{children}</div>}
 </article>;
}

export function useGalleryBack(active:boolean,busy:boolean,close:()=>void){
 useEffect(()=>{
  if(!active)return;
  const back=(event:Event)=>{event.preventDefault();if(!busy)close()};
  window.addEventListener('dragonGalleryBack',back);
  return ()=>window.removeEventListener('dragonGalleryBack',back);
 },[active,busy,close]);
}

export function cardExcerpt(text?:string){
 return text?.replace(/^#{1,6}\s+.*$/gm,'').replace(/[*_`#]/g,'').replace(/\s+/g,' ').trim();
}
