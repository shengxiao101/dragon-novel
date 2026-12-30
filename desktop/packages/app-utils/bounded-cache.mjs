/** Shared byte-bounded LRU for read-only UI/runtime projections. No I/O. */
export class BoundedCache {
  constructor({maxEntries,maxBytes,maxItemBytes=maxBytes,sizeOf}){
    if(!Number.isSafeInteger(maxEntries)||maxEntries<1||!Number.isFinite(maxBytes)||maxBytes<0||!Number.isFinite(maxItemBytes)||maxItemBytes<0||typeof sizeOf!=='function')throw Error('Invalid cache limits')
    this.maxEntries=maxEntries;this.maxBytes=maxBytes;this.maxItemBytes=maxItemBytes;this.sizeOf=sizeOf
    this.entries=new Map();this.bytes=0
  }
  get size(){return this.entries.size}
  has(key){return this.entries.has(key)}
  get(key){const entry=this.entries.get(key);if(!entry)return undefined;this.entries.delete(key);this.entries.set(key,entry);return entry.value}
  delete(key){const entry=this.entries.get(key);if(!entry)return false;this.bytes-=entry.bytes;return this.entries.delete(key)}
  set(key,value){
    const bytes=this.sizeOf(value)
    this.delete(key)
    if(!Number.isFinite(bytes)||bytes<0||bytes>this.maxItemBytes||bytes>this.maxBytes)return this
    while(this.size&&(this.size>=this.maxEntries||this.bytes+bytes>this.maxBytes))this.delete(this.entries.keys().next().value)
    this.entries.set(key,{value,bytes});this.bytes+=bytes;return this
  }
  clear(){this.entries.clear();this.bytes=0}
}
