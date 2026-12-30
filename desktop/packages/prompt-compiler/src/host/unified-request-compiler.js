import {compileGenerationEnvelope} from './compilation-service.js'
import {computeBudget,estimateTokens} from '../compat/preset-compile.js'
import {responseResultTool} from './response-result-channel.js'
import {sessionMessageLayout,cacheAwareSystemLayout} from './session-message-layout.js'
import {formatTextPrompt} from '../runtime/text-completion.js'
import {applyUnifiedPresetLayout} from './unified-preset-layout.js'
import {auditContextBudget} from './unified-context-budget.js'
import {applyReferenceMessageLayout} from './reference-message-layout.js'
import {sha256Text} from '../lib/hashing.js'
import {canonicalJson} from '../lib/json.js'

/** Final compilation; callers own source snapshots, preview storage and sending. */
export function compileUnifiedRequest(options={}) {
  for(const field of ['outputContract','structured','taskBlock','taskText','fullPrompt','promptText']) {
    if(Object.hasOwn(options,field))throw Error(`统一提示词编译参数${field}由任务合同注册表管理`)
  }
  const {context,revision,environment,profile,outputLimit,worldbook,fixedBookIds=null,canonicalExclusions=[],previousBlockHashes,placementStrategy='cache-first'}=options
  if(typeof context?.taskContract?.outputContract!=='string'||typeof context.taskContract.structured!=='boolean')throw Error('统一提示词缺少已注册的任务合同')
  const trackLocalMacros=profile.promptLayoutVersion!==2 && profile.contextStrategyVersion===4
  const macroResult={}
  const compiled=compileGenerationEnvelope({revision,mode:'novel',contextLayout:'unified-volume',
    environment:{...environment,requiredSlots:['scenario','chatHistory'],executeVariableWrites:true,...(trackLocalMacros?{trackLocalMacros:true}:{})},
    connection:profile,overrides:outputLimit==null?{}:{openai_max_tokens:outputLimit},...(worldbook?{worldbook}:{})},macroResult)
  if(!compiled.ok)return compiled
  const layoutVersion=profile.promptLayoutVersion??3
  if(![2,3].includes(layoutVersion))throw Error('不支持的提示词布局版本')
  let unified=applyUnifiedPresetLayout(context,{compiled,revision,environment:{...environment,...macroResult},fixedBookIds,placementStrategy,
    presetEnabled:profile.presetEnabled!==false,preserveMessageBoundaries:layoutVersion===3,constantMacroProof:[2,3,4].includes(profile.contextStrategyVersion),
    prioritizePrefix:trackLocalMacros && placementStrategy==='cache-first' && profile.dynamicSystemPlacement!=='model-policy'})
  unified.worldbookTrace.canonicalExclusions=canonicalExclusions
  if(layoutVersion===3)unified=applyReferenceMessageLayout(unified,{systemPolicy:profile.systemPolicy,layoutState:options.layoutState,placementStrategy,dynamicSystemPlacement:profile.dynamicSystemPlacement,contextStrategyVersion:profile.contextStrategyVersion})
  // Some compatible relays only recognize a leading instruction message.
  // User-first presets otherwise leave every project/history system message
  // after user messages. Keep the user/assistant roles and their order intact;
  // only combine unnamed system messages before freezing the exact wire.
  const userFirstChat=profile.protocol==='chat-completion'&&unified.messages[0]?.role==='user'&&
    unified.messages.some(message=>message.role==='system')&&unified.messages.filter(message=>message.role==='system').every(message=>!message.name)
  if(layoutVersion===2&&(profile.source==='session'||userFirstChat)){
    const legacyHost=profile.source==='session'
    const tail=unified.blocks.filter(b=>['dynamic-content','task'].includes(b.id)).flatMap(b=>b.messages)
    const arranged=legacyHost?sessionMessageLayout(unified.messages):cacheAwareSystemLayout(unified.messages,tail)
    if(arranged!==unified.messages)unified.worldbookTrace.sessionMessageLayout=legacyHost?'session-leading-system-v1':'cache-aware-leading-system-v2'
    if(userFirstChat)unified.worldbookTrace.systemMessageCompatibility=legacyHost?'user-first-chat-leading-system-v1':'user-first-chat-cache-aware-system-v2'
    unified.messages=arranged
  }
  const previous=compiled.envelope.budget,messages=unified.messages
  const responseContract=options.responseContract
  const resultTool=responseContract?responseResultTool(responseContract):null
  const expectedTask=responseContract?.type==='preparation-result-v1'?'preparation-v1':'prose-validation-v1'
  if(responseContract&&(!resultTool||context.taskContract.id!==expectedTask))throw Error('结构化结果通道与注册任务合同不一致')
  const resultToolTokens=resultTool?estimateTokens(JSON.stringify(resultTool))+16:0
  const prompt=profile.protocol==='text-completion'?formatTextPrompt(messages,profile.textTemplate):null
  // Text templates may repeat wrappers for every message. Count the formatted
  // wire prompt as well, so a short message list cannot hide a large template.
  const budgetMessages=prompt===null?messages:[{role:'user',content:prompt}]
  const measuredBudget=computeBudget({messages:budgetMessages,contextLimit:previous.contextLimit,outputReservation:previous.outputReservation,
    templateOverhead:{tokens:previous.templateOverhead+resultToolTokens,note:resultTool?`${previous.templateNote}；含校验结果通道定义估算 ${resultToolTokens} token`:previous.templateNote},worldbookBudget:previous.worldbook.quota})
  // The fallback tokenizer is intentionally approximate, so expose a small,
  // bounded confidence margin for diagnostics.  It must not become a second
  // hard budget: the actual estimate already includes message overhead and the
  // provider's output reservation.  A 25% margin used to reject otherwise
  // sendable long chapters (for chapter 31 it added 25,444 tokens).  Only a
  // measured input that exceeds the available input budget is a hard block.
  const safetyMarginTokens=measuredBudget.tokenizer?.exact?0:Math.min(8192,Math.ceil(Math.max(Math.min(measuredBudget.inputActual*0.25,2000),measuredBudget.inputActual*0.08)))
  const budget={...measuredBudget,safetyMarginTokens,effectiveInputActual:measuredBudget.inputActual+safetyMarginTokens}
  const blocked=!budget.withinLimit
  const contextAudit=auditContextBudget(unified,{},budget)
  if(layoutVersion===3){
    contextAudit.worldbookTrace.layoutReport.schemaHash=sha256Text(canonicalJson(resultTool))
    contextAudit.worldbookTrace.layoutReport.protocol=profile.protocol
    contextAudit.worldbookTrace.layoutReport.renderVersion=1
  }
  Object.assign(contextAudit.promptAudit,{estimatedInputTokens:budget.inputActual,estimatedTotal:budget.effectiveInputActual+budget.outputReservation+budget.templateOverhead,
    remainingBudget:budget.remaining,inputBudget:budget.inputBudget,withinLimit:budget.withinLimit,blocked})
  contextAudit.promptAudit.firstChangedBlock=previousBlockHashes?contextAudit.blocks.find(b=>previousBlockHashes[b.id]!==b.contentHash)?.id??null:null
  const values=Object.fromEntries(Object.entries(compiled.envelope.parameters).filter(([,p])=>p.effectiveValue!=null).map(([key,p])=>[p.wireName||key,p.effectiveValue]))
  const wire={...values,messages,model:profile.model,
    ...(resultTool?{metadata:{responseContract}}:{}),
    ...(prompt!==null?{prompt,stop:profile.textTemplate?.stop_sequence?[profile.textTemplate.stop_sequence]:null}:{})}
  return {ok:true,compiled,unified,budget,contextAudit,wire,blocked}
}
