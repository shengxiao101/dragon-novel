import {normalizeError,isNormalOutcome} from '../../packages/app-errors/index.mjs'
export function createErrorNotifications({now=Date.now,schedule=setTimeout,cancel=clearTimeout}={}){
 let cards=[],timer=null
 const listeners=new Set(),seen=new Map()
 const emit=()=>{for(const listener of listeners)try{listener()}catch{/* View failures cannot interrupt expiry scheduling. */}}
 const arm=()=>{if(timer!==null)cancel(timer);timer=cards.length?schedule(()=>{cards=cards.filter(card=>card.expiresAt>now());emit();arm()},Math.max(0,Math.min(...cards.map(card=>card.expiresAt))-now())):null}
 return {subscribe(listener){listeners.add(listener);return()=>listeners.delete(listener)},getSnapshot:()=>cards,
  report(error,context={}){if(isNormalOutcome(error))return null;const value=normalizeError(error,context);if(seen.has(value.id))return value;seen.set(value.id,now());if(seen.size>512)seen.delete(seen.keys().next().value);cards=[...cards.filter(card=>card.expiresAt>now()),{...value,expiresAt:now()+30000}].slice(-3);emit();arm();return value},
  dismiss(id){cards=cards.filter(card=>card.id!==id);emit();arm()},dispose(){if(timer!==null)cancel(timer);listeners.clear();cards=[];seen.clear()}}
}
export const errors=createErrorNotifications()
export const reportError=(error,context={})=>errors.report(error,context)
