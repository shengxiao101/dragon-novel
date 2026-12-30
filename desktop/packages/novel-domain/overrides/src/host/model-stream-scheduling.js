import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
const INTERVAL_MS=1000,USAGE_ONLY_INTERVAL_MS=5000,MAX_BYTES=64*1024,MAX_EVENTS_PER_TURN=512,TURN_MS=16
const hostTurn=()=>new Promise(resolve=>setImmediate(resolve))

/** Providers may attach cumulative usage to every reasoning/token frame.
 * Keep all text/latest usage, but expose bounded progress checkpoints. Always
 * give host IPC, timers and cancellation a turn while draining buffered SSE.
 * This is scheduling only: no prompt, request, retry or finish semantics change.
 */
export async function* scheduledModelStream(stream,{token}={}){
 let pending=null,bytes=0,lastFlush=Date.now(),lastTurn=Date.now(),events=0,emitted=false
 const iterator=stream[Symbol.asyncIterator]?.()??stream[Symbol.iterator]()
 let reading=null,ended=false
 // Keep at most one next() in flight. Do not prefetch across a yielded
 // diagnostic/preview boundary, where advancing could dispatch a model request.
 const read=()=>reading??=Promise.resolve().then(()=>iterator.next()).then(result=>({result}),error=>({error}))
 const take=()=>{const value={...pending,progressCheckpoint:true};pending=null;bytes=0;return value}
 try{
  while(true){
   let event,timer
   try{
    if(pending){
     const interval=bytes?INTERVAL_MS:USAGE_ONLY_INTERVAL_MS
     event=await Promise.race([read(),new Promise(resolve=>{timer=setTimeout(()=>resolve({flush:true}),Math.max(0,interval-(Date.now()-lastFlush)))})])
    }else event=await read()
   }finally{clearTimeout(timer)}
   if(event.flush){yield take();emitted=true;lastFlush=Date.now();continue}
   reading=null
   if('error'in event){ended=true;throw event.error}
   if(event.result.done){ended=true;break}
   const chunk=event.result.value
   const immediate=chunk.requestReset||chunk.requestDispatched||chunk.diagnostics||chunk.outlineRequest||chunk.completedUnitText||chunk.finish_reason
   if(immediate){
    if(pending){yield take();emitted=true}
    yield chunk;lastFlush=Date.now()
   }else{
    const previous=pending
    pending={...previous,...chunk,text:(previous?.text??'')+(chunk.text??'')}
    if(previous?.usage||chunk.usage)pending.usage=mergeUsageSnapshot(previous?.usage,chunk.usage)
    if(previous?.streamDiagnostics&&!chunk.streamDiagnostics)pending.streamDiagnostics=previous.streamDiagnostics
    bytes+=Buffer.byteLength(chunk.text??'','utf8')
    const interval=bytes?INTERVAL_MS:USAGE_ONLY_INTERVAL_MS
    if(!emitted||token?.cancelled||Date.now()-lastFlush>=interval||bytes>=MAX_BYTES){
     yield take();emitted=true;lastFlush=Date.now()
    }
   }
   events++
   if(events>=MAX_EVENTS_PER_TURN||Date.now()-lastTurn>=TURN_MS){await hostTurn();events=0;lastTurn=Date.now()}
  }
 }catch(error){
  // Received text and billable usage must survive a transport failure too.
  if(pending)yield take()
  throw error
 }finally{
  if(!ended&&iterator.return){
   if(reading){
    // A timed flush may be yielded while the source awaits network data.
    // Abandonment must abort cooperative sources and must not wait forever
    // for a third-party iterator that ignores cancellation.
    token?.cancel?.()
    try{Promise.resolve(iterator.return()).catch(()=>{})}catch{}
   }else await iterator.return()
  }
 }
 if(pending)yield take()
}
