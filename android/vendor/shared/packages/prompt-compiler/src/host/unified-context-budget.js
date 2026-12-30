import {computeBudget,estimateTokens} from '../compat/preset-compile.js'

/** One budget normalization for previews, commands and send-time observation. */
export function connectionInputBudget(input={},connection) {
  const requested=Number(input.budgetTokens??input.request?.budget_tokens??0)
  const limit=Number(connection?.contextLimit)-Number(connection?.outputReserve)
  return Number.isFinite(limit)&&limit>0?(requested>0?Math.min(requested,limit):limit):requested
}

/** Usage stays lossless; unknown provider cache fields are never treated as zero. */
export function normalizeUsage(raw={},provider=null) {
  const number=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null
  const canonicalPromptTokens=number(raw.promptTokens)
  const canonicalCompletionTokens=number(raw.completionTokens)
  const canonicalTotalTokens=number(raw.totalTokens)
  const canonicalHitTokens=number(raw.cache?.hitTokens)
  const canonicalMissTokens=number(raw.cache?.missTokens)
  // The independent adapter exposes the provider-neutral camelCase aliases,
  // while OpenAI-compatible responses use snake_case.  Accept both forms at
  // this boundary so aggregation does not silently turn a reported cache hit
  // into an unknown value.
  const inputTokens=number(raw.prompt_tokens??raw.input_tokens)
    ??(canonicalPromptTokens===null?number(raw.inputTokens):canonicalPromptTokens)
  // Anthropic input_tokens excludes both cached reads and cache creation tokens.
  const cacheReadRaw=number(raw.prompt_cache_hit_tokens??raw.prompt_tokens_details?.cached_tokens??raw.input_tokens_details?.cached_tokens??raw.cache_read_input_tokens)
    ??number(raw.cacheReadTokens)
    ??canonicalHitTokens
  const cacheWriteRaw=number(raw.cache_creation_input_tokens)??number(raw.cacheWriteTokens)
  const anthropicCache=raw.prompt_tokens===undefined&&(raw.cache_read_input_tokens!==undefined||raw.cache_creation_input_tokens!==undefined)
  // pi-ai's inputTokens is the uncached bucket; cache reads/writes are
  // disjoint and must be added to obtain the full prompt denominator.
  const piAiBuckets=raw.prompt_tokens===undefined&&raw.input_tokens===undefined&&raw.promptTokens===undefined
    &&raw.inputTokens!==undefined&&(raw.cacheReadTokens!==undefined||raw.cacheWriteTokens!==undefined)
  const promptTokens=canonicalPromptTokens!==null?canonicalPromptTokens
    :(anthropicCache&&inputTokens!==null?inputTokens+(number(raw.cache_read_input_tokens)??0)+(number(raw.cache_creation_input_tokens)??0)
      :(piAiBuckets&&inputTokens!==null?inputTokens+(number(raw.cacheReadTokens)??0)+(number(raw.cacheWriteTokens)??0):inputTokens))
  const completionTokens=number(raw.completion_tokens??raw.output_tokens)??canonicalCompletionTokens??number(raw.outputTokens)
  const totalTokens=number(raw.total_tokens)??canonicalTotalTokens??(promptTokens!==null&&completionTokens!==null?promptTokens+completionTokens:null)
  const hitTokens=cacheReadRaw
  const missTokens=number(raw.prompt_cache_miss_tokens)??number(raw.cacheMissTokens)??canonicalMissTokens
    ??(promptTokens!==null&&hitTokens!==null&&hitTokens<=promptTokens?promptTokens-hitTokens
      :(piAiBuckets&&inputTokens!==null?inputTokens+(number(raw.cacheWriteTokens)??0):null))
  return {provider,promptTokens,completionTokens,totalTokens,cache:{hitTokens,missTokens,hitRate:promptTokens>0&&hitTokens!==null&&hitTokens<=promptTokens?hitTokens/promptTokens:null},rawUsage:raw}
}
export function aggregateUsage(samples=[],provider=null) {
  const normalized=samples.map(raw=>normalizeUsage(raw??{},provider))
  const total=pick=>normalized.length&&normalized.every(value=>pick(value)!==null)?normalized.reduce((sum,value)=>sum+pick(value),0):null
  const known=pick=>normalized.filter(value=>pick(value)!==null).reduce((sum,value)=>sum+pick(value),0)
  const promptTokens=total(value=>value.promptTokens),completionTokens=total(value=>value.completionTokens),totalTokens=total(value=>value.totalTokens)
  const hitTokens=total(value=>value.cache.hitTokens),missTokens=total(value=>value.cache.missTokens)
  return {provider,promptTokens,completionTokens,totalTokens,cache:{hitTokens,missTokens,hitRate:promptTokens>0&&hitTokens!==null&&hitTokens<=promptTokens?hitTokens/promptTokens:null},
    requestCount:samples.length,missingUsageCount:normalized.filter(value=>value.promptTokens===null||value.completionTokens===null).length,
    knownUsage:{promptTokens:known(value=>value.promptTokens),completionTokens:known(value=>value.completionTokens),totalTokens:known(value=>value.totalTokens)},rawUsage:{requests:samples}}
}
export function auditContextBudget(context,{contextLimit,outputReserve,tokenizer=null,templateOverhead}={},measuredBudget) {
  // The final wire may include text templates or tool definitions. Audit the
  // exact budget already measured for it instead of scanning the prose twice.
  const budget=measuredBudget??computeBudget({messages:context.messages,contextLimit,outputReservation:outputReserve,tokenizer,templateOverhead})
  const blocks=context.blocks.map(b=>({...b,estimatedTokens:estimateTokens(b.content,tokenizer)}))
  const sourceReport=new Map()
  for(const block of blocks)for(const id of block.sourceIds??[]) {
    if(!sourceReport.has(id))sourceReport.set(id,{id,blocks:[],versions:new Set()})
    const report=sourceReport.get(id)
    report.blocks.push(block.id)
    const version=block.sourceVersions?.[id]
    if(version!==undefined&&version!==null)report.versions.add(String(version))
  }
  const duplicateSources=[...sourceReport.values()].filter(item=>item.blocks.length>1).map(item=>({id:item.id,blocks:[...item.blocks],versions:[...item.versions]}))
  const sourceVersions=Object.fromEntries([...sourceReport.values()].map(item=>[item.id,[...item.versions]]))
  return {...context,blocks,budget,promptAudit:{estimatedInputTokens:budget.inputActual,outputReserve:budget.outputReservation,contextLimit:budget.contextLimit,
    estimatedTotal:budget.inputActual+budget.outputReservation+budget.templateOverhead,remainingBudget:budget.remaining,inputBudget:budget.inputBudget,
    withinLimit:budget.withinLimit,blocked:!budget.withinLimit,templateOverhead:budget.templateOverhead,estimator:budget.tokenizer,
    sourceCount:sourceReport.size,sourceVersions,duplicateSources,warnings:context.warnings??[],
    worldbook:context.worldbookTrace??context.worldbook??null}}
}
