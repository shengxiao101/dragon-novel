/** Lightweight comparisons of persisted wire metadata; no novel text needed. */
export function comparePromptLayouts(current,previous){
  const a=current?.worldbookTrace?.layoutReport,b=previous?.worldbookTrace?.layoutReport
  if(!a||!b)return {available:false,reason:'历史记录没有逐消息布局诊断'}
  const routeComparable=!!current.routeKey&&current.routeKey===previous.routeKey
  let sameMessages=0
  while(sameMessages<Math.min(a.messages.length,b.messages.length)&&a.messages[sameMessages].contentHash===b.messages[sameMessages].contentHash)sameMessages++
  const first=a.messages[sameMessages]??null,old=b.messages[sameMessages]??null
  const changed=first??old
  const reason=!routeComparable?'模型路线或配置变化':a.schemaHash!==b.schemaHash?'工具或格式声明变化':a.firstSystemHash!==b.firstSystemHash?'系统指令变化':changed?.logicalBlockId==='task'?'本次任务变化':changed?.logicalBlockId==='dynamic-content'?'动态资料变化':changed?.logicalBlockId?.includes('prose')?'前文新增、换版或窗口切换':changed?'引用资料或预设变化':'完整消息相同'
  return {available:true,routeComparable,firstSystemChanged:a.firstSystemHash!==b.firstSystemHash,sameMessages,
    firstChangedIndex:first||old?sameMessages:null,firstChanged:first,previousChanged:old,schemaChanged:a.schemaHash!==b.schemaHash,reason}
}
export function commonPrefixCharacters(a,b){let offset=0,count=0;while(offset<Math.min(a.length,b.length)&&a.codePointAt(offset)===b.codePointAt(offset)){const point=a.codePointAt(offset);offset+=point>0xffff?2:1;count++}return count}
export function cacheUsageGroups(rows){
  const groups=new Map()
  for(const row of rows){
    if(row.preview||!row.dispatched)continue
    const key=JSON.stringify([row.routeKey??row.connectionId??'unknown',row.model??'unknown',row.stage,row.status==='cancelled'?'cancelled':'other'])
    if(!groups.has(key))groups.set(key,{routeKey:row.routeKey??null,model:row.model??null,stage:row.stage,cancelled:row.status==='cancelled',requests:0,known:0,unknown:0,hitTokens:0,inputTokens:0})
    const group=groups.get(key),usage=row.usageNormalized;group.requests++
    if(typeof usage?.promptTokens==='number'&&usage.promptTokens>0&&typeof usage.cache?.hitTokens==='number'&&usage.cache.hitTokens>=0&&usage.cache.hitTokens<=usage.promptTokens){group.known++;group.hitTokens+=usage.cache.hitTokens;group.inputTokens+=usage.promptTokens}else group.unknown++
  }
  return [...groups.values()].map(group=>({...group,hitRate:group.inputTokens>0?group.hitTokens/group.inputTokens:null}))
}
