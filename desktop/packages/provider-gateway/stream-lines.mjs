/** Byte-exact SSE lines with linear copying, even for one-byte chunks.
 * Completed lines can be views; fragmented lines retain bounded chunk batches. */
export async function* streamLines(body,{maxLineBytes=16*1024*1024,onChunk=()=>{}}={}){
  if(!Number.isSafeInteger(maxLineBytes)||maxLineBytes<1)throw Error('Invalid stream line limit')
  let segments=[],pieces=[],pieceBytes=0,total=0
  const append=piece=>{
    if(total+piece.length>maxLineBytes)throw Object.assign(Error('ADAPTER_INVALID_STREAM'),{code:'ADAPTER_INVALID_STREAM'})
    total+=piece.length;pieceBytes+=piece.length;pieces.push(piece)
    if(pieces.length>=128||pieceBytes>=65536){segments.push(Buffer.concat(pieces,pieceBytes));pieces=[];pieceBytes=0}
  }
  const take=()=>{const value=Buffer.concat(segments.concat(pieces),total);segments=[];pieces=[];pieceBytes=0;total=0;return value}
  for await(const raw of body??[]){
    onChunk();const chunk=Buffer.from(raw);let start=0,end
    while((end=chunk.indexOf(0x0a,start))>=0){
      const piece=chunk.subarray(start,end+1)
      if(total){append(piece);yield take()}
      else{if(piece.length>maxLineBytes)throw Object.assign(Error('ADAPTER_INVALID_STREAM'),{code:'ADAPTER_INVALID_STREAM'});yield piece}
      start=end+1
    }
    if(start<chunk.length)append(chunk.subarray(start))
  }
  if(total)yield take()
}
