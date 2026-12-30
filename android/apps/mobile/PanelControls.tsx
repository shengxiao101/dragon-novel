import {t} from '../../../shared/language.mjs'
import React,{useState} from 'react';
export function Button({children,onClick,disabled=false,danger=false}:{children:React.ReactNode;onClick:()=>void;disabled?:boolean;danger?:boolean}){return <button className={`button ${danger?'danger':''}`} disabled={disabled} onClick={onClick}>{children}</button>}
export function useAction(onError:(s:string)=>void){const [busy,setBusy]=useState(false);return {busy,run:async(fn:()=>Promise<unknown>)=>{if(busy)return;setBusy(true);try{await fn()}catch(e:any){onError(e.message??t('操作失败'))}finally{setBusy(false)}}};}
