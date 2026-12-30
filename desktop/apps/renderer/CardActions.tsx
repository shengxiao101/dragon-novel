import {t} from '../../../shared/language.mjs'
import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {Copy,Pencil,Trash2} from 'lucide-react'
import {reportError} from './notification-store.mjs'
export function ConfirmCardDelete({title,description,onConfirm,onClose}:{title:string;description:string;onConfirm:()=>Promise<unknown>;onClose:()=>void}){
  const [busy,setBusy]=useState(false),pending=useRef(false)
  useEffect(()=>{const key=(event:KeyboardEvent)=>{if(event.key==='Escape'){event.preventDefault();if(!pending.current)onClose()}};document.addEventListener('keydown',key);return()=>document.removeEventListener('keydown',key)},[onClose])
  return <div className="modal-scrim" onMouseDown={event=>{if(event.target===event.currentTarget&&!busy)onClose()}}><section className="modal card-delete-dialog" role="dialog" aria-modal="true" aria-label={t("确认删除")}><header><div><span className="eyebrow">REMOVE CARD</span><h2>{t("删除「")}{title}」？</h2></div></header><p>{description}</p><p className="hint">{t("此操作不保留恢复备份。")}</p><footer className="modal-actions"><button autoFocus className="button secondary" disabled={busy} onClick={onClose}>{t("取消")}</button><button className="button danger-button" disabled={busy} onClick={async()=>{if(pending.current)return;pending.current=true;setBusy(true);try{await onConfirm();onClose()}catch(error){reportError(error)}finally{pending.current=false;setBusy(false)}}}><Trash2 size={15}/>{busy?t("正在删除…"):t("确认删除")}</button></footer></section></div>
}
export type CardTarget={kind:string;id:string;title:string;jobId?:string;index?:number;element:HTMLElement}
export function CardActions({onEdit,onDelete}:{onEdit:(target:CardTarget)=>void;onDelete:(target:CardTarget)=>void}){
  const [menu,setMenu]=useState<{target:CardTarget;x:number;y:number}|null>(null),ref=useRef<HTMLDivElement>(null)
  useEffect(()=>{
    const open=(element:HTMLElement,x:number,y:number)=>{const target={kind:element.dataset.cardKind!,id:element.dataset.cardId!,title:element.dataset.cardTitle??'卡片',jobId:element.dataset.cardJob,index:element.dataset.cardIndex===undefined?undefined:Number(element.dataset.cardIndex),element};setMenu({target,x,y})}
    const context=(event:MouseEvent)=>{if((event.target as Element)?.closest('input,textarea,[contenteditable=true]'))return;const element=(event.target as Element)?.closest<HTMLElement>('[data-card-kind]');if(element){event.preventDefault();open(element,event.clientX,event.clientY)}}
    const keyboard=(event:KeyboardEvent)=>{if(event.key!=='ContextMenu'&&!(event.shiftKey&&event.key==='F10'))return;const element=(event.target as Element)?.closest<HTMLElement>('[data-card-kind]');if(element){event.preventDefault();const bounds=element.getBoundingClientRect();open(element,bounds.left+20,bounds.top+20)}}
    document.addEventListener('contextmenu',context);document.addEventListener('keydown',keyboard)
    return()=>{document.removeEventListener('contextmenu',context);document.removeEventListener('keydown',keyboard)}
  },[])
  useLayoutEffect(()=>{
    if(!menu||!ref.current)return
    const node=ref.current,bounds=node.getBoundingClientRect()
    node.style.left=`${Math.max(8,Math.min(menu.x,innerWidth-bounds.width-8))}px`;node.style.top=`${Math.max(8,Math.min(menu.y,innerHeight-bounds.height-8))}px`
    node.querySelector<HTMLButtonElement>('[role=menuitem]')?.focus({preventScroll:true})
    const close=()=>setMenu(null),outside=(event:PointerEvent)=>{if(!node.contains(event.target as Node))close()}
    document.addEventListener('pointerdown',outside,true);window.addEventListener('resize',close);window.addEventListener('wheel',close,{passive:true})
    return()=>{document.removeEventListener('pointerdown',outside,true);window.removeEventListener('resize',close);window.removeEventListener('wheel',close)}
  },[menu])
  const act=(action:'edit'|'copy'|'delete')=>{
    if(!menu)return;const target=menu.target;setMenu(null)
    if(target.kind==='local'){
      const control=target.element.querySelector<HTMLButtonElement>(`[data-card-${action}]`)
      if(action==='edit'&&control?.getAttribute('aria-expanded')==='true')target.element.querySelector<HTMLInputElement>('input')?.focus();else control?.click()
    }else (action==='edit'?onEdit:onDelete)(target)
  }
  return menu?createPortal(<div ref={ref} className="card-context-menu" role="menu" aria-label={t("{0}的操作", menu.target.title)} style={{left:menu.x,top:menu.y}} onContextMenu={event=>event.preventDefault()} onKeyDown={event=>{
    const items=Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('[role=menuitem]')??[]),index=items.indexOf(document.activeElement as HTMLButtonElement)
    if(['ArrowDown','ArrowUp','Home','End'].includes(event.key)){event.preventDefault();items[event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus()}
    if(event.key==='Escape'||event.key==='Tab'){event.preventDefault();setMenu(null);(menu.target.element.matches('button,[tabindex]')?menu.target.element:menu.target.element.querySelector<HTMLButtonElement>('button'))?.focus({preventScroll:true})}
  }}><button type="button" role="menuitem" onClick={()=>act('edit')}><Pencil size={15}/>{t("编辑")}</button>{menu.target.element.querySelector('[data-card-copy]')&&<button type="button" role="menuitem" onClick={()=>act('copy')}><Copy size={15}/>{t("复制")}</button>}<button type="button" role="menuitem" className="danger" onClick={()=>act('delete')}><Trash2 size={15}/>{t("删除")}</button></div>,document.body):null
}
