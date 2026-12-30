import { createRevision } from '../compat/preset-revision.js'
import {buildMacroEnvironment,COMPILER_REVISION} from '../../../../prompt-compiler/index.mjs'
import {resultError} from '../../../../error-core/index.mjs'
import { resolveBoundBooks } from './worldbook-binding.js'
import { loadWorldbookSettings } from './worldbook-settings.js'
import { loadWorldbookState } from './worldbook-state.js'
import { GenerationRequest, streamUsageOption } from '../runtime/model-adapter.js'
import { checkedModelStream } from '../runtime/model-failure.js'
import { sha256Text } from '../lib/hashing.js'
import { canonicalJson } from '../lib/json.js'
import { resolveBookReferences } from '../compat/worldbook-import.js'
import { createWorkflowStore } from './workflow-v2-store.js'
import { refreshDerivedEntries } from './worldbook-editor.js'
import {createPromptSnapshot,compilePrompt,normalizeTaskDescriptor,taskDescriptor} from './unified-prompt-builder.js'
import { taskContractMetadata } from './unified-task-contract.js'
import {workflowError} from './volume-workflow-state.js'
import {saveCompiledRequest,loadCompiledRequest,auditCompiledWire,compiledDiagnostics} from './compiled-workflow-request.js'
import {workflowWorldbookScope} from './workflow-worldbook-scope.js'
import {canRecompileFrozenRecord} from './compiler-compatibility.js'
import {readPromptLayoutSeries,rememberPromptLayoutSeries} from './prompt-layout-series.js'

function checkedCompiledWire(store,record){
  const audited=auditCompiledWire(store,record),expected=audited.expectedInputTokens,actual=audited.budget?.inputActual
  if(Number.isFinite(expected)&&Number.isFinite(actual)){
    // A stale/buggy compiled artifact must never silently send a much larger
    // prompt than the preview audited.  This catches message-block layout
    // duplication before it reaches the provider (where it otherwise appears
    // as a mysterious 0/0 timeout or a million-token request).
    const tolerance=Math.max(8192,Math.ceil(expected*0.5))
    if(actual>expected+tolerance)throw workflowError('PREVIEW_INVALID',`预览编译产物与实际发送消息不一致（预估 ${expected.toLocaleString('zh-CN')}，发送 ${actual.toLocaleString('zh-CN')} token）；请求未发送，请重新预览`)
    if(audited.budget&&!audited.budget.withinLimit)throw workflowError('CONTEXT_BUDGET_EXCEEDED','实际发送消息超过模型上下文预算；请求未发送，请缩短资料或更换模型')
  }
  return audited.wire
}

export function builtinWorkflowRevision() {
  // Only compatibility slots: authoring instructions live in the editable
  // general-rules block and task contract, never in a hidden fallback preset.
  return createRevision({ sourceName: 'novel-workflow-v2.json', rawText: JSON.stringify({ version:1,type:'prompts',data:{ prompts: [
    ...['worldInfoBefore', 'charDescription', 'charPersonality', 'scenario', 'worldInfoAfter', 'personaDescription', 'dialogueExamples', 'chatHistory'].map(identifier => ({ identifier, marker: true }))
  ], prompt_order: [{ character_id: 100001, order: ['worldInfoBefore', 'charDescription', 'charPersonality', 'scenario', 'worldInfoAfter', 'personaDescription', 'dialogueExamples', 'chatHistory'].map(identifier => ({ identifier, enabled: true })) }] } }) })
}
/** Uses the same connection, preset, world-book activation and parameter compiler as existing imports. */
export function createWorkflowGenerator({ connections,presetLibrary,builtinRevision=builtinWorkflowRevision } = {}) {
  const generate = async function* (input, cancellation) {
    // Resolve the same structured task descriptor before any workflow logic
    // reads its type, target or request mode. Prompt construction and
    // activation therefore observe one normalized task contract.
    let request={...input}
    // Older integrations used `context` for a short request-local note. Keep
    // that adapter at the boundary by routing it into the dynamic source slot;
    // it is never treated as an assembled prompt and structured callers must
    // use `source`/registered dynamic fields instead.
    if(!Object.hasOwn(request,'task')&&request.context!==undefined&&request.context!==null&&request.context!=='') {
      const text=typeof request.context==='string'?request.context:canonicalJson(request.context)
      const source=request.source
      if(source?.text!==undefined&&String(source.text)!==text)throw Error('兼容字段context与source不一致，请只提交结构化动态资料')
      request={...request,source:source??{id:'legacy-context',text}}
      delete request.context
    }
    const submittedTask=request?.task??taskDescriptor(request)
    request={...request,task:submittedTask}
    input={...request,...normalizeTaskDescriptor(request),task:submittedTask}
    const frozen = input.frozenEnvironment
    // Freeze model settings and prompt inputs, never the adapter holding the API key.
    const model = await connections.resolve({ root: input.root, taskType: input.taskType, connectionId: frozen?.profile?.id ?? input.connectionId, sessionId: input.sessionId, frozenProfile: frozen?.profile, noRetries: !!input.validationPolicy || !!input.preparationImprovement })
    if (!model.ok) throw resultError(model)
    let binding = frozen?.binding ?? presetLibrary?.resolve({root:input.root,taskType:input.taskType,override:input.presetId})
    if(!binding && input.presetId)throw Error('所选预设已不存在')
    binding ??= {scope:'none',presetId:'',sourceName:'',revision:null}
    const inherited=!frozen&&binding.inheritedFrom==='prose'?input.prosePresetSnapshot:null
    if(inherited?.revision&&inherited.binding)binding={...inherited.binding,scope:'task',inheritedFrom:'prose'}
    if (binding.dangling?.length) throw Error('所选预设已不存在')
    const revision = frozen?.revision ?? inherited?.revision ?? (binding.presetId ? presetLibrary.read(binding.presetId, binding.revision) : builtinRevision())
    const store=createWorkflowStore(input.root)
    const roleScope=workflowWorldbookScope(input,input.sourceSnapshot?.project?.cards.filter(c=>c.type==='character')??store.cards({type:'character'}))
    const books = frozen?.books ?? resolveBoundBooks({ root: input.root, volume: input.volume, sessionId: input.sessionId,
      characterId:roleScope.characterId,characterName:roleScope.characterName,characterNames:roleScope.characterNames,taskBooks:input.taskBooks })
    if (books.missing.length) throw Error('绑定的世界书不存在')
    // Refresh authoritative projections before loading entries or freezing their
    // configuration. The resolver must load the revision created by the refresh.
    const refreshedBooks=frozen ? [] : books.books.map(book=>{
      const result=refreshDerivedEntries(input.root,book.bookId)
      if(!result.ok||result.failures.length)throw Error(`世界书派生设定刷新失败：${result.reason||result.failures.map(f=>f.reason).join('；')}`)
      return {...book,revision:result.revision}
    })
    const resolvedBooks=frozen?.resolvedBooks ?? resolveBookReferences(input.root,refreshedBooks)
    if(resolvedBooks.failures.length)throw Error(resolvedBooks.failures.map(f=>f.reason).join('；'))
    const worldSettings=frozen?.worldSettings??loadWorldbookSettings(input.root).settings
    // Freeze layout and context strategies separately for previews and retries.
    const selectedProfile=frozen?.profile??model.profile
    const profile={...selectedProfile,promptLayoutVersion:selectedProfile.promptLayoutVersion??(frozen?2:3),
      dynamicSystemPlacement:selectedProfile.dynamicSystemPlacement??(frozen?'model-policy':'tail'),
      contextStrategyVersion:selectedProfile.contextStrategyVersion??(frozen?1:4),
      ...(selectedProfile.source==='session'?{systemPolicy:{semantics:'single-leading',evidence:'session-adapter-leading-system'}}:{})}
    const configHash=frozen?.configHash??sha256Text(canonicalJson({compilerRevision:COMPILER_REVISION,profile,connectionRevision:model.revision,preset:{id:revision.id,revision:revision.revision,rawHash:revision.rawHash,normalized:revision.normalized},books:resolvedBooks.books,bookSources:books.sources,settings:worldSettings}))
    const seriesKey=sha256Text(canonicalJson({configHash,route:profile.baseUrl??profile.source,model:profile.model,protocol:profile.protocol,connectionRevision:model.revision}))
    const remember=id=>{if(profile.promptLayoutVersion===3&&profile.dynamicSystemPlacement==='model-policy'&&profile.systemPolicy?.semantics==='replace-in-history')rememberPromptLayoutSeries(store,seriesKey,id)}
    input.onFreezeEnvironment?.(JSON.parse(JSON.stringify({profile,binding,revision,books,resolvedBooks,worldSettings,configHash})))
    if(input.freezeOnly)return
    if(input.frozenConfig&&input.frozenConfig!==configHash)throw Error('本批模型、预设或世界书配置已变化；请求未发送，请复核后用当前设定恢复')
    const worldCards=input.sourceSnapshot?.project?.cards.filter(c=>c.type==='world')??store.cards({type:'world'}),canonicalWorldbookExclusions=[]
    const visibleBooks=resolvedBooks.books.map(book=>({...book,entries:book.entries.filter(entry=>{
      const card=worldCards.find(c=>c.sourcePath===entry.derived?.objectPath)
      if(!card)return true
      // Canonical work entries already appear in block ③. Their derived external
      // projections must not inject the same source again in ④ or ⑨.
      canonicalWorldbookExclusions.push({bookId:book.bookId,uid:entry.uid,cardId:card.id,reason:'canonical-work-entry-in-block-3'})
      return false
    })}))
    // Compile the unified snapshot before macro/world-book expansion. The same
    // task and dynamic blocks then feed activation and the final request, so no
    // workflow service maintains a second prompt assembly path.
    // Resolve shared rules once at the model boundary. The immutable snapshot
    // is then the sole owner of block ② for both preview and send compilation.
    // Keeping these values out of the preset/layout layer prevents a second
    // rule-injection path from drifting away from the preview.
    const baseContext=compilePrompt(createPromptSnapshot(input,{
      ...(input.sourceSnapshot??{}),
      generalGenerationRules:profile.generalGenerationRules,
      skills:profile.skills,
    }))
    const taskContract=baseContext.taskContract
    const message = baseContext.blocks.filter(block=>block.id==='task'||block.id==='dynamic-content').map(block=>block.content).filter(Boolean).join('\n\n')
    // Author requirements and request-local source text live in block ⑪;
    // block ⑩ is reserved for dynamic preset/world-book messages.
    // Do not also mirror them into Tavern scenario/history macros.
    const environment = buildMacroEnvironment({ author: '作者', persona: { name: '作者', description: '小说作者' }, focusCharacter:roleScope.focusCharacter, scene: '',
      recentMessages: [], time: input.generationTime, randomSeed: input.generationSeed })
    const presetOutput=revision.normalized?.openai_max_tokens
    const requestedOutput=typeof presetOutput==='number'||typeof presetOutput==='string'?Number(presetOutput):NaN
    const outputLimit=Number.isSafeInteger(requestedOutput)&&requestedOutput>0?Math.min(requestedOutput,profile.outputReserve):profile.outputReserve
    const checkValidationBudget=effectiveLimit=>{
      if(input.kind!=='prose-validation')return
      const length=Math.max(input.validationInput?.length?.actual??0,input.selection?0:input.targetLength??2500)
      if(effectiveLimit<Math.ceil(length/2)+512)throw workflowError('CONTEXT_BUDGET_EXCEEDED','校验输出预算不足以容纳完整正文及精简报告，本轮未发送并沿用上一可用正文')
    }
    const historySources=input.kind==='unit-memory'&&input.memorySource?.length?input.memorySource.map(p=>p.text):
      [...baseContext.sources.previousProse,...baseContext.sources.currentProse].map(p=>p.content)
    const worldbookContext={chapterTask:message,
      confirmedFacts:[...(input.confirmedFacts??[]),...baseContext.sources.memories.map(c=>c.content)],
      recentSegments:[...historySources,...(input.kind==='review'&&input.text?[input.text]:[])],
      sceneCharacters:roleScope.sceneCharacters,
      characterName:roleScope.characterName,characterKey:input.characterKey,
      pov:input.pov,location:input.location,knownFacts:input.knownFacts??[],volumeId:input.volume}
    // Workflow generation is novel mode, whose clock advances when a chapter is
    // adopted.  Keep this read on the same explicit unit as compilation and
    // frozen-send validation; the generic loader defaults to Tavern messages.
    const effectiveWorldState=input.worldbookState??loadWorldbookState(input.root,{unit:'adopted_chapter_step'}).state
    const contractMetadata=taskContractMetadata(input,taskContract)
    const fingerprintInput={compilerRevision:COMPILER_REVISION,context:baseContext.snapshotHash,configHash,contract:contractMetadata,contextMacros:'',
      validationPolicy:input.validationPolicy??null,
      generationTime:input.generationTime??null,generationSeed:input.generationSeed??null,
      confirmedFacts:input.confirmedFacts??[],knownFacts:input.knownFacts??[],characterIds:input.characterIds??[],characterId:input.characterId??null,
      characterName:worldbookContext.characterName??null,characterKey:input.characterKey??null,sceneCharacters:worldbookContext.sceneCharacters,
      roleScope,taskBooks:input.taskBooks??[],
      pov:input.pov??null,location:input.location??null,worldbookState:effectiveWorldState,taskType:input.taskType}
    const fingerprint=sha256Text(canonicalJson(fingerprintInput))
    if(input.compilationId){
      const record=loadCompiledRequest(store,input.compilationId)
      if(record.fingerprint!==fingerprint&&!canRecompileFrozenRecord(record,fingerprintInput))throw workflowError('PREVIEW_STALE','资料、要求或模型配置已变化，请重新预览；请求未发送')
      const output=record.diagnostics?.parameters?.max_tokens
      const wireLimit=record.wire?.[output?.wireName||'max_tokens']
      const matchesLimit=output ? output.requestedValue===outputLimit && output.effectiveValue===wireLimit : wireLimit===outputLimit
      if(record.fingerprint===fingerprint&&matchesLimit){
      checkValidationBudget(wireLimit)
      yield {diagnostics:{...compiledDiagnostics(record,input.compilationId),reusedCompilation:true}}
      if(input.preview)return
      if(record.diagnostics.blocked){const b=record.diagnostics.promptAudit??record.diagnostics.budget;const detail=b?.estimatedInputTokens&&b?.inputBudget?`（估算输入 ${b.estimatedInputTokens.toLocaleString()}，可用 ${b.inputBudget.toLocaleString()}）`:'';throw workflowError('CONTEXT_BUDGET_EXCEEDED',`必要资料超过模型上下文预算${detail}；请求未发送`,[b])}
      // Audit and reconstruct the persisted wire before advertising dispatch.
      // This keeps the event truthful when a cached block is missing, damaged,
      // or has unexpectedly expanded since preview time.
      const outbound=new GenerationRequest(checkedCompiledWire(store,record),record.diagnostics.parameters)
      yield {requestDispatched:true}
      remember(input.compilationId)
      yield* checkedModelStream(model.adapter.stream(outbound,{cancellation}),{cancellation})
      return
      }
      // Recompile compatible older artifacts, including previews with invalid legacy token limits.
    }
    const fixedBookIds=new Set(books.sources.filter(source=>source.scopes.includes('project')).map(source=>source.bookId))
    const result=compilePrompt(baseContext,{revision,environment,profile:{...profile,presetEnabled:!!binding.presetId},outputLimit,
      ...(profile.promptLayoutVersion===3&&profile.dynamicSystemPlacement==='model-policy'&&profile.systemPolicy?.semantics==='replace-in-history'?{layoutState:readPromptLayoutSeries(store,seriesKey)}:{}),
      ...(profile.source==='session'&&input.kind==='prose-validation'&&/^[a-f0-9]{64}$/.test(input.validationInput?.inputHash??'')?{responseContract:{type:'prose-validation-v1',inputHash:input.validationInput.inputHash}}:{}),
      ...(profile.source==='session'&&input.kind==='preparation'?{responseContract:{type:'preparation-result-v1',phase:input.phase}}:{}),
      fixedBookIds,canonicalExclusions:canonicalWorldbookExclusions,previousBlockHashes:input.previousBlockHashes,
      worldbook:{root:input.root,books:visibleBooks,context:worldbookContext,budget:{maxContext:profile.contextLimit},state:effectiveWorldState,settings:worldSettings}})
    if(!result.ok)throw resultError(result)
    const {compiled,budget,contextAudit,blocked}=result
    checkValidationBudget(compiled.envelope.parameters.max_tokens.effectiveValue)
    const streamOption=streamUsageOption(profile)
    const wire={...result.wire,...streamOption}
    if(blocked&&input.kind==='prose-validation'&&(input.validationInput?.previous?.length||input.validationInput?.originalDifferences)){
      const {previous:optionalReport,originalDifferences:optionalDiff,...coreInput}=input.validationInput
      // Recompile locally without optional comparison/report duplicates. No model retry.
      yield* generate({...input,validationInput:coreInput},cancellation)
      return
    }
    const record=JSON.parse(JSON.stringify({fingerprint,wire,layoutContinuation:contextAudit.layoutContinuation,diagnostics:{model:model.profile.model,connectionId:model.profile.id,routeKey:seriesKey,protocol:profile.protocol,preset:compiled.envelope.provenance,taskContract:contractMetadata,budget,worldbook:compiled.worldbook,
      parameters:{...compiled.envelope.parameters,...streamOption},presetBinding:binding,...(wire.metadata?.responseContract?{responseContract:wire.metadata.responseContract}:{}),snapshotHash:contextAudit.snapshotHash,configHash,blocked,worldbookBindings:resolvedBooks.books.map(book=>({id:book.bookId,name:book.name??book.sourceName??book.bookId,revision:book.revision,...books.sources.find(source=>source.bookId===book.bookId)})),compiledContext:{blocks:contextAudit.blocks,messages:contextAudit.messages},promptAudit:contextAudit.promptAudit,worldbookTrace:contextAudit.worldbookTrace}}))
    const saved=input.ephemeralPrompt?{record}:saveCompiledRequest(store,record),compilationId=input.ephemeralPrompt?undefined:saved.id
    const diagnostics=input.ephemeralPrompt?{...record.diagnostics,compiledContext:undefined}:compiledDiagnostics(saved.record,compilationId)
    yield {diagnostics}
    if(input.preview)return
    if(blocked){const b=contextAudit.promptAudit;const detail=b?.estimatedInputTokens&&b?.inputBudget?`（估算输入 ${b.estimatedInputTokens.toLocaleString()}，可用 ${b.inputBudget.toLocaleString()}）`:'';throw workflowError('CONTEXT_BUDGET_EXCEEDED',`必要资料超过模型上下文预算${detail}；请求未发送`,[b])}
    // The freshly saved record is the source of truth for dispatch. Rebuild
    // and audit it instead of sending the pre-persistence in-memory wire, so
    // direct generation has the same protection as frozen-preview sends.
    const outbound=new GenerationRequest(checkedCompiledWire(store,saved.record),saved.record.diagnostics.parameters)
    yield {requestDispatched:true}
    remember(compilationId)
    yield* checkedModelStream(model.adapter.stream(outbound, { cancellation }),{cancellation})
  }
  generate.freeze = async input => { let frozen; for await (const ignored of generate({ ...input, freezeOnly: true, onFreezeEnvironment: value => { frozen = value } })) {} return frozen }
  generate.tracksDispatch = true
  return generate
}
