import {useState} from 'react';

export function remember(key:string,value:string) {
  try { localStorage.setItem(key,value) } catch { /* Preferences are optional. */ }
}
export function stored(key:string) {
  try { return localStorage.getItem(key) } catch { return null }
}
export function useChoice<T extends string>(key:string, choices:readonly T[]) {
  const [choice,setChoice]=useState<T>(()=>{
    const current=stored(key);
    return choices.find(x=>x===current)??choices[0];
  });
  return [choice,(value:T)=>{setChoice(value);remember(key,value)}] as const;
}

export function lastChapter() {
  try {
    const entry=JSON.parse(stored('dragon.last-writing')??'null');
    if(typeof entry?.projectId==='string' && typeof entry.volume==='string' && Number.isSafeInteger(entry.number) && entry.number>0)
      return entry as {projectId:string;volume:string;number:number;count?:number};
  } catch { /* Ignore invalid or old bookmarks. */ }
}
