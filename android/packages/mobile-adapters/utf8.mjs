function byteLength(text){
 let size=0;
 for(let i=0;i<text.length;i++){
  const cp=text.codePointAt(i);
  if(cp<0x80)size++;
  else if(cp<0x800)size+=2;
  else if(cp<0x10000)size+=3;
  else{size+=4;i++;}
 }
 return size;
}
export function utf8(value){
 const text=String(value),bytes=new Uint8Array(byteLength(text));
 let offset=0;
 for(let i=0;i<text.length;i++){
  let cp=text.codePointAt(i);
  if(cp>=0xd800&&cp<=0xdfff)cp=0xfffd;
  if(cp<0x80)bytes[offset++]=cp;
  else if(cp<0x800){
   bytes[offset++]=0xc0|(cp>>6);
   bytes[offset++]=0x80|(cp&63);
  }else if(cp<0x10000){
   bytes[offset++]=0xe0|(cp>>12);
   bytes[offset++]=0x80|((cp>>6)&63);
   bytes[offset++]=0x80|(cp&63);
  }else{
   bytes[offset++]=0xf0|(cp>>18);
   bytes[offset++]=0x80|((cp>>12)&63);
   bytes[offset++]=0x80|((cp>>6)&63);
   bytes[offset++]=0x80|(cp&63);
   i++;
  }
 }
 return bytes;
}
export class TextEncoder {encode(value=''){return utf8(value)} get encoding(){return 'utf-8'}}
export const Buffer={byteLength:(value)=>byteLength(String(value))};
export function structuredClone(value){
 const visited=new Map();const copy=v=>{if(v===null||typeof v!=='object'){if(typeof v==='function'||typeof v==='symbol')throw Error('不可克隆的资料');return v;}if(visited.has(v))return visited.get(v);
 if(v instanceof Date)return new Date(v.getTime());if(v instanceof RegExp)return new RegExp(v.source,v.flags);
 if(v instanceof ArrayBuffer)return v.slice(0);if(ArrayBuffer.isView(v))return new v.constructor(v);
 const out=Array.isArray(v)?[]:v instanceof Map?new Map():v instanceof Set?new Set():{};visited.set(v,out);
 if(v instanceof Map)for(const [k,x] of v)out.set(copy(k),copy(x));else if(v instanceof Set)for(const x of v)out.add(copy(x));else for(const k of Object.keys(v))Object.defineProperty(out,k,{value:copy(v[k]),enumerable:true,writable:true,configurable:true});return out;};return copy(value);
}
