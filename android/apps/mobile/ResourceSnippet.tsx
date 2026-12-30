// Work with a bounded prefix even when the entry contains an entire world book.
export function ResourceSnippet({text}:{text:unknown}){
 if(typeof text!=='string')return null;
 const prefix=text.slice(0,120).replace(/\s+/g,' ').trim();
 if(!prefix)return null;
 return <span aria-hidden="true" className="resource-snippet">{prefix}{text.length>120?'…':''}</span>;
}
