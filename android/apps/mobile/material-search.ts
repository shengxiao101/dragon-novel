import type {RecordValue as R} from './bridge';

// Most searches use Chinese characters or numbers. Avoid allocating and folding
// the entire summary again on each keystroke. Keys expire with the workspace.
const folded=new WeakMap<R,string>();
export function searchCards(cards:R[],term:string){
 const query=term.trim().toLowerCase();
 if(!query)return cards;
 if(query===query.toUpperCase()&&!query.includes(' ')){
  // Avoid building another array for queries shared by the whole collection.
  let found:R[]|undefined;
  for(let i=0;i<cards.length;i++){
   const card=cards[i];
   if(card.title?.includes(query)||card.content?.includes(query))found?.push(card);
   else if(!found)found=cards.slice(0,i);
  }
  return found??cards;
 }
 return cards.filter(c=>{
  let haystack=folded.get(c);
  if(haystack===undefined){
   haystack=((c.title??'')+' '+(c.content??'')).toLowerCase();
   folded.set(c,haystack);
  }
  return haystack.includes(query);
 });
}
