/** Only deduplicate a whole memory verbatim covered by its 15 valid sources.
 * Never summarize or truncate an author's summary to fit a token target. */
export function memoryProseGuide(memory,sources){
  const unit=Number(memory.number),start=(unit-1)*15+1,body=String(memory.content??'').trim()
  if(!Number.isInteger(unit)||unit<1||body.length<40||memory.sourceChapterIds?.length!==15)return null
  const chapters=[...(sources.previousProse??[]),...(sources.currentProse??[])]
  const covered=[]
  for(let n=start;n<start+15;n++){
    const matches=chapters.filter(c=>c.volume===memory.volume&&c.number===n)
    if(matches.length!==1)return null
    const c=matches[0]
    if(!memory.sourceChapterIds.includes(c.id)||!c.version||memory.sourceVersions?.[c.id]!==c.version)return null
    covered.push(c)
  }
  const source=covered.find(c=>String(c.content??'').includes(body))
  return source?{content:`【${memory.volume} 第${unit}单元记忆导读】\n记忆全文与下方第${source.number}章正式正文中的一段逐字相同，直接读取该章对应内容；不另计为新事件。`,sourceId:source.id}:null
}
