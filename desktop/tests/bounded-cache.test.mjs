import test from 'node:test'
import assert from 'node:assert/strict'
import {BoundedCache} from '../packages/app-utils/bounded-cache.mjs'

test('revisited audit pages survive eviction while least recently read pages leave',()=>{
 const cache=new BoundedCache({maxEntries:2,maxBytes:100,sizeOf:v=>v.length})
 cache.set('work-a','page-a').set('work-b','page-b');assert.equal(cache.get('work-a'),'page-a')
 cache.set('work-c','page-c');assert.equal(cache.get('work-b'),undefined);assert.equal(cache.get('work-a'),'page-a')
})
test('replacement, oversized pages and clearing obey both item and total byte limits',()=>{
 const cache=new BoundedCache({maxEntries:8,maxBytes:10,maxItemBytes:8,sizeOf:v=>v.length})
 cache.set('a','12345').set('b','12345');assert.equal(cache.bytes,10)
 cache.set('a','123456');assert.equal(cache.has('b'),false);assert.equal(cache.bytes,6)
 cache.set('a','x'.repeat(9));assert.equal(cache.has('a'),false);assert.equal(cache.bytes,0)
 cache.set('c','12').set('d','123');cache.delete('c');assert.equal(cache.bytes,3)
 cache.clear();assert.equal(cache.size,0);assert.equal(cache.bytes,0)
})
test('invalid sizes never poison byte accounting or evict unrelated cached pages',()=>{
 const cache=new BoundedCache({maxEntries:2,maxBytes:100,sizeOf:v=>v.bytes})
 const value={bytes:10};cache.set('valid',value)
 for(const bytes of [NaN,Infinity,-1])cache.set('invalid',{bytes})
 assert.equal(cache.get('valid'),value);assert.equal(cache.bytes,10);assert.equal(cache.size,1)
})
