import {t} from '../../../shared/language.mjs'
import {memo} from 'react';
import {useEffect,useState} from 'react';
import {Check,Sparkles} from 'lucide-react';
import {request,type RecordValue as R} from './bridge';
import {cardExcerpt,GalleryCard} from './GalleryCard';

export type CandidateAction='view'|'edit'|'remove';
export type OpenWorkshopCandidate=(jobId:string,card?:R,action?:CandidateAction)=>void;

export const WorkshopCandidates=memo(function WorkshopCandidates({projectId,jobId,open,adoptAll,busy}:{projectId:string;jobId:string;open:OpenWorkshopCandidate;adoptAll:(jobId:string)=>void;busy:boolean}){
 const [cards,setCards]=useState<R[]>([]),[total,setTotal]=useState<number|null>(null);
 const [offset,setOffset]=useState(0),[next,setNext]=useState<number|null>(null),[retry,setRetry]=useState(0);
 const [loading,setLoading]=useState(true),[error,setError]=useState('');
 useEffect(()=>{
  let live=true;
  setLoading(true);setError('');
  void request('candidates.preview.read',{projectId,jobId,offset}).then(value=>{
   if(!live)return;
   setCards(current=>offset===0?value.items:[...current,...value.items]);
   setTotal(value.total);setNext(value.nextOffset??null);
  }).catch(failure=>{if(live)setError(failure.message);}).finally(()=>{if(live)setLoading(false);});
  return()=>{live=false;};
 },[projectId,jobId,offset,retry]);
 if(total===0)return null;
 return <section className="route-section gallery-section workshop-candidates" aria-label={t("本阶段待采纳候选")}>
  <div className="section-heading">
   <div className="pending-count"><h2>{t("待采纳候选")}</h2>{total!=null&&<small>{total} {t("张")}</small>}</div>
   {total!=null&&<div className="workshop-candidate-actions">
    <button type="button" className="text-button" onClick={()=>open(jobId)}>{t("管理候选")}</button>
    <button type="button" className="button" disabled={busy} onClick={()=>adoptAll(jobId)}><Check size={16}/>{t("采纳全部候选")}</button>
   </div>}
  </div>
  {!!cards.length&&<div className="gallery-grid">{cards.map(card=><GalleryCard key={card.id} title={card.title}
   icon={Sparkles} label={t("待采纳")} summary={cardExcerpt(card.excerpt)} open={()=>open(jobId,card,'view')}
   edit={()=>open(jobId,card,'edit')} remove={()=>open(jobId,card,'remove')}/>)}</div>}
  {error&&<div className="workshop-candidate-error" role="alert"><p>{error}</p>
   <button type="button" className="text-button" onClick={()=>setRetry(value=>value+1)}>{t("重试读取候选")}</button>
  </div>}
  {loading&&<p className="hint" role="status">{t("正在读取候选…")}</p>}
  {next!=null&&!error&&<button type="button" className="button secondary gallery-more" disabled={loading}
   onClick={()=>setOffset(next)}>{t("显示更多候选")}</button>}
 </section>;
});
