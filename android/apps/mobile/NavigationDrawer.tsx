import {t} from '../../../shared/language.mjs'
import {Fragment, useLayoutEffect, useRef} from 'react';
import {FolderSearch, BookOpen, Feather, Globe2, History, Layers, Library, SlidersHorizontal, Users, X} from 'lucide-react';

export const destinations = [
  {id:'shelf', label:'我的书架', icon:Library},
  {id:'creation', label:'创作工坊', icon:Feather},
  {id:'outline', label:'故事大纲', icon:Layers},
  {id:'prose', label:'正文书房', icon:BookOpen},
  {id:'characters', label:'角色档案', icon:Users},
  {id:'world', label:'世界与记忆', icon:Globe2},
  {id:'presets', label:'预设工坊', icon:SlidersHorizontal},
  {id:'history', label:'创作记录', icon:History},
] as const;
export type Destination = (typeof destinations)[number]['id'];
export type WorkDestination = Exclude<Destination,'shelf'>;
export const destinationLabel = (id:Destination) => t(destinations.find(item=>item.id===id)!.label);
const quickLinks = [
  {id:'creation', label:'工坊', icon:Feather},
  {id:'outline', label:'大纲', icon:Layers},
  {id:'prose', label:'正文', icon:BookOpen},
  {id:'history', label:'记录', icon:History},
] as const;

export function WorkspaceNav({active,navigate,lookup,expanded}:{active:WorkDestination;navigate:(id:Destination)=>void;lookup:()=>void;expanded:boolean}) {
  return <nav className="bottom-nav" aria-label={t("作品快捷导航")}>
    {quickLinks.map(({id,label,icon:Icon})=><button type="button" key={id} aria-label={destinationLabel(id)} aria-current={active===id?'page':undefined} onClick={()=>navigate(id)}>
      <span className="nav-icon"><Icon size={20} strokeWidth={1.8} aria-hidden="true"/></span>
      <span>{t(label)}</span>
    </button>)}
    <button type="button" className="reference-entry" aria-label={t("作品资料")} aria-haspopup="dialog" aria-expanded={expanded} aria-current={['characters','world','presets'].includes(active)?'page':undefined} onClick={lookup}>
     <span className="nav-icon"><FolderSearch size={20} strokeWidth={1.8} aria-hidden="true"/></span><span>{t("资料")}</span>
    </button>
  </nav>;
}

export function NavigationDrawer({active,close,navigate,workTitle}:{workTitle?:string;active:Destination;close:()=>void;navigate:(id:Destination)=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{
    const element=dialog.current!;
    element.showModal();
    element.querySelector<HTMLButtonElement>('[aria-current="page"]')?.focus();
    return ()=>element.close();
  },[]);
  return <dialog id="navigation-drawer" className="navigation-drawer" ref={dialog} aria-labelledby="drawer-title"
    onCancel={event=>{event.preventDefault();close()}} onClick={event=>{if(event.target===event.currentTarget)close()}}>
    <div className="drawer-scroll" data-drawer-panel>
      <header className="drawer-header"><img className="brand-mark" src="./dragon-mark.svg" alt=""/><div><h2 id="drawer-title">{t("我的创作空间")}</h2><small>{workTitle||t("龙娘代写")}</small></div><button type="button" className="icon" aria-label={t("关闭导航")} onClick={close}><X size={20} aria-hidden="true"/></button></header>
      <nav aria-label={t("页面切换")} className="drawer-items">
        {destinations.map(({id,label,icon:Icon})=><Fragment key={id}>
          {id==='creation'&&<small>{t("创作")}</small>}
          {id==='characters'&&<small>{t("资料与设定")}</small>}
          {id==='history'&&<small>{t("任务")}</small>}
          <button type="button" aria-current={active===id?'page':undefined} onClick={()=>navigate(id)}>
          <Icon size={24} strokeWidth={1.7} aria-hidden="true"/><span>{t(label)}</span><i aria-hidden="true"/>
        </button></Fragment>)}
      </nav>
    </div>
  </dialog>;
}
