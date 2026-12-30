import {existsSync,readFileSync} from 'node:fs'
import {atomicWriteJson} from '../lib/fsx.js'
import {canonicalJson} from '../lib/json.js'
import {sha256Text} from '../lib/hashing.js'
import {workflowError} from './volume-workflow-state.js'
import {computeBudget} from '../compat/preset-compile.js'
import {sessionMessageLayout,cacheAwareSystemLayout} from './session-message-layout.js'
const validId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id)
const artifactPath=id=>`.novel-workshop/workflow-v2/compiled-requests/${id}.json`
const blockPath=id=>`.novel-workshop/workflow-v2/compiled-blocks/${id}.json`

/** Persist prompt text once per unique block; runtime diagnostics remain small. */
export function saveCompiledRequest(store,{fingerprint,wire,diagnostics,layoutContinuation}) {
  // Scoped to this save only: a later save must revalidate external bytes.
  const verified=new Set()
  const persistMessages = messages => {
    const textId=sha256Text(canonicalJson(messages))
    if(verified.has(textId))return textId
    const path=store.path(blockPath(textId),'write')
    if(existsSync(path)){
      const original=readFileSync(path,'utf8')
      let valid=false
      try{valid=sha256Text(canonicalJson(JSON.parse(original).messages))===textId}catch{}
      if(!valid){
        // Only this derived cache is repaired; preserve its damaged bytes for diagnosis.
        atomicWriteJson(store.path(`.novel-workshop/workflow-v2/compiled-block-repairs/${textId.slice(0,16)}-${sha256Text(original).slice(0,16)}.json`,'write'),{textId,original})
        atomicWriteJson(path,{messages})
      }
    }else atomicWriteJson(path,{messages})
    verified.add(textId);return textId
  }
  if(diagnostics.worldbookTrace?.promptLayoutVersion===3){
    const blocks=diagnostics.compiledContext.blocks.map(({messages,content,...block})=>{
      const list=messages??(content?[{role:block.role,content}]:[])
      return {...block,messageTextIds:list.map(message=>persistMessages([message])),hasContent:list.length>0}
    })
    const {messages,prompt,...parameters}=wire
    // Fixed-size text-template chunks also share unchanged prefixes. Keep exact
    // UTF-16 slices: splitting a surrogate here is safe because replay joins it.
    const promptTextIds=[]
    if(typeof prompt==='string')for(let at=0;at<prompt.length;at+=16384)promptTextIds.push(persistMessages([{role:'prompt',content:prompt.slice(at,at+16384)}]))
    const continuation=layoutContinuation?{...layoutContinuation,initialSystem:undefined,
      initialSystemId:persistMessages([{role:'system',content:layoutContinuation.initialSystem}]),
      updates:layoutContinuation.updates.map(({content,...update})=>({...update,textId:persistMessages([{role:'system',content}])}))}:null
    const record=JSON.parse(JSON.stringify({schemaVersion:3,fingerprint,wire:parameters,
      wireMessageIds:(messages??[]).map(message=>persistMessages([message])),
      ...(typeof prompt==='string'?{promptTextIds}:{}),
      wireHash:sha256Text(canonicalJson(wire)),layoutContinuation:continuation,
      diagnostics:{...diagnostics,compiledContext:{blocks}}}))
    const id=sha256Text(canonicalJson(record));atomicWriteJson(store.path(artifactPath(id),'write'),record)
    return {id,record}
  }
  const blockMessageLists=[]
  const blocks=diagnostics.compiledContext.blocks.map(block=>{
    const messages=block.messages??(block.content?[{role:block.role,content:block.content}]:[])
    blockMessageLists.push(messages)
    const textId=persistMessages(messages)
    const {messages:ignoredMessages,content:ignoredContent,...summary}=block
    void ignoredMessages;void ignoredContent
    return {...summary,textId,hasContent:messages.length>0}
  })
  const {messages:ignoredWire,...parameters}=wire;void ignoredWire
  const flattenedMessages=blockMessageLists.flat()
  // cache-first can coalesce the stable prefix after the per-context blocks have
  // already been audited. Keep those blocks for inspection, and persist a
  // content-addressed wire layout so send-time reconstruction does not undo the
  // optimization or duplicate the whole prompt when only the task changes.
  const wireMessages=Array.isArray(wire.messages)?wire.messages:null
  let wireMessageBlock=null,wireMessageBlocks=null,wireMessageLayout=null
  const cachePrefix=diagnostics.worldbookTrace?.placementReport?.cachePrefix
  if(wireMessages!==null&&canonicalJson(wireMessages)!==canonicalJson(flattenedMessages)) {
    // A single Host system message can contain changing history and dynamic
    // rules. Store its reconstruction rule instead of another full prompt
    // copy per chapter/round; the existing immutable source blocks suffice.
    if(diagnostics.worldbookTrace?.sessionMessageLayout==='session-leading-system-v1'&&canonicalJson(wireMessages)===canonicalJson(sessionMessageLayout(flattenedMessages)))wireMessageLayout='session-leading-system-v1'
    if(diagnostics.worldbookTrace?.sessionMessageLayout==='cache-aware-leading-system-v2'){
      const tail=blocks.flatMap((block,index)=>['dynamic-content','task'].includes(block.id)?blockMessageLists[index]:[])
      if(canonicalJson(wireMessages)===canonicalJson(cacheAwareSystemLayout(flattenedMessages,tail)))wireMessageLayout='cache-aware-leading-system-v2'
    }
    // A coalesced stable prefix is a layout change, not a new prompt body.
    // Store the merged prefix and the unchanged tail as content-addressed
    // blocks so changing the task does not duplicate the whole prompt.
    const sourceCount=Number(cachePrefix?.messageCount)
    if(!wireMessageLayout&&cachePrefix?.coalesced===true&&Number.isInteger(sourceCount)&&sourceCount>1&&wireMessages.length>0) {
      const sourceTail=flattenedMessages.slice(sourceCount)
      const wireTail=wireMessages.slice(1)
      if(canonicalJson(sourceTail)===canonicalJson(wireTail)) {
        wireMessageBlocks=[persistMessages(wireMessages.slice(0,1))]
        // The source tail is already represented by the per-context blocks;
        // omit the coalesced source messages from that reconstruction and keep
        // every later block in its original content-addressed order.
        let consumed=0
        const tailIds=[]
        for(const [index,block] of blocks.entries()) {
          const list=blockMessageLists[index]
          if(consumed<sourceCount){consumed+=list.length;continue}
          tailIds.push(block.textId)
        }
        wireMessageBlocks.push(...tailIds)
      }
    }
    if(!wireMessageLayout&&!wireMessageBlocks)wireMessageBlock=persistMessages(wireMessages)
  }
  const compactDiagnostics={...diagnostics,compiledContext:{blocks}}
  const record=JSON.parse(JSON.stringify({schemaVersion:1,fingerprint,wire:parameters,messageBlocks:blocks.map(b=>b.textId),...(wireMessageLayout?{wireMessageLayout}:{}),...(wireMessageBlock?{wireMessageBlock}:{}),...(wireMessageBlocks?{wireMessageBlocks}:{}),diagnostics:compactDiagnostics}))
  const id=sha256Text(canonicalJson(record))
  atomicWriteJson(store.path(artifactPath(id),'write'),record)
  return {id,record}
}
export function loadCompiledRequest(store,id) {
  if(!validId(id))throw workflowError('PREVIEW_INVALID','预览标识无效，请重新预览')
  const path=store.path(artifactPath(id))
  if(!existsSync(path))throw workflowError('PREVIEW_MISSING','预览产物已不存在，请重新预览')
  const record=JSON.parse(readFileSync(path,'utf8'))
  if(sha256Text(canonicalJson(record))!==id)throw workflowError('PREVIEW_INVALID','编译产物已变化，请重新预览')
  return record
}
export function compiledDiagnostics(record,id) {
  const compactWorldbook=value=>{
    if(!value)return value
    const result={...value,trace:undefined}
    for(const key of ['entries','before','after','atDepth','anTop','anBottom','emTop','emBottom'])if(Array.isArray(value[key]))result[key]=value[key].map(entry=>({
      uid:entry.uid,world:entry.world,identity:entry.identity??entry._plugin?.key,name:entry.name??entry.comment,role:entry.role,position:entry.position,
      characterCount:[...String(entry.content??'')].length,contentHash:sha256Text(String(entry.content??''))}))
    if(value.outlets)result.outlets=Object.fromEntries(Object.entries(value.outlets).map(([name,text])=>[name,{characterCount:[...String(text)].length,contentHash:sha256Text(String(text))}]))
    return result
  }
  return {...record.diagnostics,compilationId:id,worldbook:compactWorldbook(record.diagnostics.worldbook),worldbookTrace:compactWorldbook(record.diagnostics.worldbookTrace)}
}
export function loadCompiledBlock(store,id) {
  if(!validId(id))throw workflowError('PREVIEW_INVALID','提示词区块标识无效')
  const path=store.path(blockPath(id))
  if(!existsSync(path))throw workflowError('PREVIEW_MISSING','提示词原文区块已缺失，请重新预览')
  const {messages}=JSON.parse(readFileSync(path,'utf8'))
  if(!Array.isArray(messages)||sha256Text(canonicalJson(messages))!==id)throw workflowError('PREVIEW_INVALID','提示词原文已变化，请重新预览')
  return messages
}
export function compiledWire(store,record) {
  if(record.schemaVersion===3){
    if(!Array.isArray(record.wireMessageIds))throw workflowError('PREVIEW_INVALID','提示词消息清单缺失')
    const one=id=>{const list=loadCompiledBlock(store,id);if(list.length!==1)throw workflowError('PREVIEW_INVALID','提示词消息引用无效');return list[0]}
    const wire={...record.wire,messages:record.wireMessageIds.map(one),
      ...(Array.isArray(record.promptTextIds)?{prompt:record.promptTextIds.map(id=>one(id).content).join('')}:{})}
    if(sha256Text(canonicalJson(wire))!==record.wireHash)throw workflowError('PREVIEW_INVALID','重建请求与编译请求不一致；请求未发送')
    return wire
  }
  if(!record.messageBlocks)return record.wire // recover previews made by the earlier v3 draft
  if(record.wireMessageLayout){
    if(!['session-leading-system-v1','cache-aware-leading-system-v2'].includes(record.wireMessageLayout))throw workflowError('PREVIEW_INVALID','提示词布局版本不受支持，请重新预览')
    const lists=record.messageBlocks.map(id=>loadCompiledBlock(store,id)),messages=lists.flat()
    const tail=(record.diagnostics?.compiledContext?.blocks??[]).flatMap((block,index)=>['dynamic-content','task'].includes(block.id)?lists[index]??[]:[])
    return {...record.wire,messages:record.wireMessageLayout==='session-leading-system-v1'?sessionMessageLayout(messages):cacheAwareSystemLayout(messages,tail)}
  }
  if(Array.isArray(record.wireMessageBlocks)&&record.wireMessageBlocks.length){
    return {...record.wire,messages:record.wireMessageBlocks.flatMap(id=>loadCompiledBlock(store,id))}
  }
  if(typeof record.wireMessageBlock==='string'&&record.wireMessageBlock!==''){
    return {...record.wire,messages:loadCompiledBlock(store,record.wireMessageBlock)}
  }
  return {...record.wire,messages:record.messageBlocks.flatMap(id=>loadCompiledBlock(store,id))}
}
export function loadCompiledContextBlock(store,block){
  if(Array.isArray(block.messageTextIds))return block.messageTextIds.flatMap(id=>loadCompiledBlock(store,id))
  return block.textId?loadCompiledBlock(store,block.textId):block.messages??[{role:block.role??'system',content:block.content??''}]
}
export function loadLayoutContinuation(store,record){
  const value=record.schemaVersion===3?record.layoutContinuation:null
  if(!value)return null
  const system=id=>{const list=loadCompiledBlock(store,id);if(list.length!==1||list[0].role!=='system')throw workflowError('PREVIEW_INVALID','系统指令沿革无效');return list[0].content}
  return {...value,initialSystem:system(value.initialSystemId),updates:value.updates.map(({textId,...update})=>({...update,content:system(textId)}))}
}

/** Recount the exact persisted wire immediately before dispatch. */
export function auditCompiledWire(store,record) {
  const wire=compiledWire(store,record),promptAudit=record?.diagnostics?.promptAudit??{}
  const messages=wire.prompt!==undefined&&wire.prompt!==null
    ?[{role:'user',content:String(wire.prompt)}]
    :(Array.isArray(wire.messages)?wire.messages:[])
  const contextLimit=Number(promptAudit.contextLimit)
  const outputReservation=Number(promptAudit.outputReserve??promptAudit.outputReservation??0)
  const budget=Number.isFinite(contextLimit)&&contextLimit>0
    ?computeBudget({messages,contextLimit,outputReservation,templateOverhead:promptAudit.templateOverhead??0})
    :null
  return {wire,budget,expectedInputTokens:Number.isFinite(Number(promptAudit.estimatedInputTokens))?Number(promptAudit.estimatedInputTokens):null}
}
export function inspectCompiledRequest(store,id,blockId) {
  const record=loadCompiledRequest(store,id),blocks=record.diagnostics.compiledContext.blocks
  const selected=blockId?blocks.filter(b=>b.id===blockId):blocks
  if(blockId&&!selected.length)throw workflowError('PREVIEW_INVALID','提示词区块不存在')
  return {ok:true,compilationId:id,compiledContext:{blocks:selected.map(b=>{const messages=loadCompiledContextBlock(store,b);return {...b,messages,content:messages.map(m=>m.content).join('\n\n')}})},promptAudit:record.diagnostics.promptAudit,...(!blockId?{worldbookTrace:record.diagnostics.worldbookTrace}: {})}
}
