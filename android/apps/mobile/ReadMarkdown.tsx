import {t} from '../../../shared/language.mjs'
import {lazy,memo,Suspense} from 'react';
const Content=lazy(()=>import('./MarkdownContent'));
export const Markdown=memo(function Markdown({text}:{text:string}){
 return <div className="markdown"><Suspense fallback={<p className="hint" role="status">{t("正在打开内容…")}</p>}><Content text={text}/></Suspense></div>;
});
