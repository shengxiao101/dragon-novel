import {request,type RecordValue as R} from './bridge';

type Resource='presets'|'worldbooks';
const pageSize=65536;

export async function readResourceText(resource:Resource,key:R){
 let page=await request(resource+'.read',key);
 const item=page.item;
 const parts=[page.text];
 while(typeof page.nextOffset==='number'){
  const offset=page.nextOffset;
  page=await request(resource+'.read',{...key,readId:page.readId,offset});
  if(typeof page.nextOffset==='number'&&page.nextOffset<=offset)throw Error('读取位置异常，请重新打开');
  parts.push(page.text);
 }
 return {item,text:parts.join('')};
}

export async function saveResourceText(resource:Resource,key:R,text:string){
 const limit=resource==='presets'?2:20;
 if(new Blob([text]).size>limit*1024*1024)throw Error('内容不能超过 '+limit+' MiB');
 const input={...key,summaryOnly:true};
 if(text.length<=pageSize)return request(resource+'.save',{...input,text});
 let uploadId:string|undefined;
 for(let offset=0;offset<text.length;){
  let end=Math.min(offset+pageSize,text.length);
  if(end<text.length&&/[\uD800-\uDBFF]/.test(text[end-1])&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
  ({uploadId}=await request(resource+'.save-part',{...key,uploadId,offset,text:text.slice(offset,end)}) as {uploadId:string});
  offset=end;
 }
 return request(resource+'.save',{...input,uploadId});
}
