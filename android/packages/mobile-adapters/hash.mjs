import {sha256} from '@noble/hashes/sha256';
import {bytesToHex} from '@noble/hashes/utils';
import {utf8} from './utf8.mjs';
export function randomUUID(){if(typeof globalThis.nativeUuid!=='function')throw Error('未注入宿主 UUID');return globalThis.nativeUuid();}
export function createHash(algorithm){
 if(algorithm!=='sha256')throw Error('移动编译器只允许 SHA-256');
 // Single large UTF-8 strings account for most hashing in prompt compilation.
 // Leave binary, incremental and malformed Unicode inputs to the portable path.
 let pending=null;
 const hash=sha256.create();
 function feed(value){if(typeof value==='string'){
  for(let start=0;start<value.length;){
   let end=Math.min(start+65536,value.length);
   const last=value.charCodeAt(end-1),next=value.charCodeAt(end);
   if(last>=0xd800&&last<=0xdbff&&next>=0xdc00&&next<=0xdfff)end--;
   hash.update(utf8(value.slice(start,end)));
   start=end;
  }
 }else hash.update(value);
 }
 let portable=false;
 return {
  update(value,encoding='utf8'){
   if(encoding!=='utf8')throw Error('仅支持 UTF-8');
   if(!portable&&pending===null&&typeof value==='string'&&value.length>=2048&&
      typeof globalThis.nativeSha256==='function'&&!/[\u0000\ud800-\udfff]/u.test(value)){
    pending=value;
   }else{
    if(pending!==null){feed(pending);pending=null}
    portable=true;
    feed(value);
   }
   return this;
  },
  digest(encoding){
   if(encoding!=='hex')throw Error('仅支持 hex 摘要');
   if(pending!==null)return globalThis.nativeSha256(pending);
   return bytesToHex(hash.digest());
  }
 };
}
