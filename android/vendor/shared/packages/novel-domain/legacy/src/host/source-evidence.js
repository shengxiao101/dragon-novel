/** Match continuous source quotations without accepting semantic paraphrases. */
function normalized(value) {
  let text='',offset=0,space=null
  const starts=[],ends=[]
  const word=character=>/[\p{L}\p{N}]/u.test(character)&&!/\p{Script=Han}/u.test(character)
  for (const character of value) {
    for (const folded of character.normalize('NFKC')) {
      if (/\s/u.test(folded)) {space??={start:offset,end:offset+character.length};space.end=offset+character.length;continue}
      if (/["'‘’“”「」『』]/u.test(folded)) {
        // Apostrophes inside Latin words carry meaning (can't / cant).
        const before=value[offset-1]?.normalize('NFKC')??'',after=value[offset+character.length]?.normalize('NFKC')??''
        if(!/['‘’]/u.test(folded)||!/[A-Za-z]/u.test(before)||!/[A-Za-z]/u.test(after))continue
      }
      if(space){
        // Formatting spaces may be removed around Chinese text/punctuation,
        // but must not turn "not able" into "notable" or merge numbers.
        const last=text.charCodeAt(text.length-1),previous=last>=0xdc00&&last<=0xdfff?text.slice(-2):text.at(-1)??''
        if(word(previous)&&word(folded)){text+=' ';starts.push(space.start);ends.push(space.end)}
        space=null
      }
      text+=/[‘’]/u.test(folded)?"'":folded
      for(let i=0;i<folded.length;i++){starts.push(offset);ends.push(offset+character.length)}
    }
    offset+=character.length
  }
  return {text,starts,ends}
}

export function createSourceEvidenceMatcher(sourceText) {
  const segments=[String(sourceText)]
  try {
    const walk=(value,depth=0)=>{
      if(depth>50)return
      if(typeof value==='string')segments.push(value)
      else if(value&&typeof value==='object')for(const child of Object.values(value))walk(child,depth+1)
    }
    walk(JSON.parse(sourceText))
  } catch { /* Plain-text sources remain searchable. */ }
  const sources=[...new Set(segments)].map(raw=>({raw,index:null}))
  return quote=>{
    if(typeof quote!=='string'||!quote.trim()||!/[\p{L}\p{N}]/u.test(quote))return null
    if(sources.some(source=>source.raw.includes(quote)))return {quote,match:'exact'}
    const needle=normalized(quote).text
    // A quote made solely of formatting is not source evidence.
    if(!/[\p{L}\p{N}]/u.test(needle))return null
    for(const source of sources){
      source.index??=normalized(source.raw)
      const at=source.index.text.indexOf(needle)
      if(at<0)continue
      return {quote:source.raw.slice(source.index.starts[at],source.index.ends[at+needle.length-1]),match:'format-normalized'}
    }
    return null
  }
}

export function verifySourceEvidence(evidence, match) {
  const verified=[],unverified=[]
  let normalizedCount=0
  for(const value of evidence??[]){
    const found=match(value)
    if(found){verified.push(found.quote);if(found.match!=='exact')normalizedCount++}
    else unverified.push({text:typeof value==='string'?value:JSON.stringify(value)??'',reason:'not-found-in-source'})
  }
  return {evidence:[...new Set(verified)],unverifiedEvidence:unverified,evidenceAudit:{verified:verified.length,normalized:normalizedCount,unverified:unverified.length}}
}
