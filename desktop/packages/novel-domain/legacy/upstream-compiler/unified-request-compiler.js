import {compileGenerationEnvelope} from './compilation-service.js'
import {computeBudget,estimateTokens} from '../compat/preset-compile.js'
import {responseResultTool} from './response-result-channel.js'
import {sessionMessageLayout} from './session-message-layout.js'
import {formatTextPrompt} from '../runtime/text-completion.js'
import {applyUnifiedPresetLayout} from './unified-preset-layout.js'
import {auditContextBudget} from './unified-context-budget.js'

/** Final compilation; callers own source snapshots, preview storage and sending. */
export function compileUnifiedRequest(options={}) {
  for(const field of ['outputContract','structured','taskBlock','taskText','fullPrompt','promptText']) {
    if(Object.hasOwn(options,field))throw Error(`统一提示词编译参数${field}由任务合同注册表管理`)
  }
  const {context,revision,environment,profile,outputLimit,worldbook,fixedBookIds=null,canonicalExclusions=[],previousBlockHashes,placementStrategy='cache-first'}=options
  if(typeof context?.taskContract?.outputContract!=='string'||typeof context.taskContract.structured!=='boolean')throw Error('统一提示词缺少已注册的任务合同')
  const compiled=compileGenerationEnvelope({revision,mode:'novel',contextLayout:'unified-volume',
    environment:{...environment,requiredSlots:['scenario','chatHistory'],executeVariableWrites:true},
    connection:profile,overrides:{openai_max_tokens:outputLimit},...(worldbook?{worldbook}:{})})
  if(!compiled.ok)return compiled
  const unified=applyUnifiedPresetLayout(context,{compiled,revision,environment,fixedBookIds,placementStrategy,
    presetEnabled:profile.presetEnabled!==false})
  unified.worldbookTrace.canonicalExclusions=canonicalExclusions
  if(profile.source==='session'){
    const arranged=sessionMessageLayout(unified.messages)
    if(arranged!==unified.messages)unified.worldbookTrace.sessionMessageLayout='session-leading-system-v1'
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
  const legacySafety=measuredBudget.inputActual<10000
  const safetyMarginTokens=measuredBudget.tokenizer?.exact?0:
    legacySafety
      ?Math.ceil(measuredBudget.inputActual*0.25)
      :Math.min(8192,Math.ceil(measuredBudget.inputActual*0.08))
  const budget={...measuredBudget,safetyMarginTokens,
    effectiveInputActual:measuredBudget.inputActual+safetyMarginTokens,
    remaining:legacySafety?measuredBudget.remaining-safetyMarginTokens:measuredBudget.remaining,
    withinLimit:legacySafety?measuredBudget.inputActual+safetyMarginTokens<=measuredBudget.inputBudget:measuredBudget.withinLimit,
    excess:legacySafety?Math.max(0,measuredBudget.inputActual+safetyMarginTokens-measuredBudget.inputBudget):measuredBudget.excess}
  const blocked=!budget.withinLimit
  const contextAudit=auditContextBudget(unified,{contextLimit:budget.contextLimit,outputReserve:budget.outputReservation,
    templateOverhead:{tokens:budget.templateOverhead,note:budget.templateNote}})
  contextAudit.budget=budget
  Object.assign(contextAudit.promptAudit,{estimatedInputTokens:budget.inputActual,estimatedTotal:budget.effectiveInputActual+budget.outputReservation+budget.templateOverhead,
    remainingBudget:budget.remaining,inputBudget:budget.inputBudget,withinLimit:budget.withinLimit,blocked})
  contextAudit.promptAudit.firstChangedBlock=previousBlockHashes?contextAudit.blocks.find(b=>previousBlockHashes[b.id]!==b.contentHash)?.id??null:null
  const values=Object.fromEntries(Object.entries(compiled.envelope.parameters).filter(([,p])=>p.effectiveValue!=null).map(([key,p])=>[key,p.effectiveValue]))
  const wire={...values,messages,model:profile.model,max_tokens:outputLimit,
    ...(resultTool?{metadata:{responseContract}}:{}),
    ...(prompt!==null?{prompt,stop:profile.textTemplate.stop_sequence?[profile.textTemplate.stop_sequence]:null}:{})}
  return {ok:true,compiled,unified,budget,contextAudit,wire,blocked}
}
