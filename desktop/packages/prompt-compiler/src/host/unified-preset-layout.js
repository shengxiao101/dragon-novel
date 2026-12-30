import {constantLocalMacroProof} from './constant-macro-proof.js'
import {expandMacros,LEGACY_NAME_MACROS} from '../compat/preset-compile.js'
import {ROLE_NAME_BY_VALUE} from '../compat/worldbook-activate.js'
import {codePointLength} from '../lib/text-length.js'
import {sha256Text} from '../lib/hashing.js'
import {canonicalJson} from '../lib/json.js'
import {placeWorldbookMessages} from './cache-aware-placement.js'

/**
 * DeepSeek's `in-history` models cache a request prefix.  A system message
 * inserted after leading user messages is treated as a history update, so the
 * provider can only reuse the bytes before that boundary.  In cache-first
 * mode the renderer's stable blocks are already known; fold their leading
 * messages into one system message so stable rules and project context form
 * one reusable prefix.  Dynamic blocks and the task remain in their original
 * order after that prefix.
 */
function coalesceCacheStablePrefix(messages, stableMessages, preservedMessages = []) {
  if (!Array.isArray(messages) || !Array.isArray(stableMessages) || stableMessages.length < 2) return messages
  const stableSet = new Set(stableMessages)
  let end = 0
  while (end < messages.length && stableSet.has(messages[end])) end += 1
  if (end < 2) return messages
  const prefix = messages.slice(0, end)
  // Coalescing changes the role of every message in the prefix. A user message
  // is part of the preset's protocol, so rewriting it as system changes model
  // behavior and makes the preview/wire message contract diverge. Only merge a
  // prefix whose messages are all system messages.
  if (prefix.some(message => message?.role !== 'system')) return messages
  const preserved = new Set(preservedMessages)
  // Keep the user-visible preset and general-rules messages as individual
  // messages. Besides preserving their role/provenance for diagnostics, this
  // prevents a stable prefix optimization from hiding an exact rule/preset
  // entry that callers and the provider may rely on. Other contiguous system
  // messages are still coalesced for cache reuse.
  const result = []
  let segment = []
  const flush = () => {
    if (!segment.length) return
    if (segment.length === 1) result.push(segment[0])
    else {
      const content = segment.map(message => String(message?.content ?? '')).filter(Boolean).join('\n\n')
      if (content) result.push({ role: 'system', content })
    }
    segment = []
  }
  for (const message of prefix) {
    if (preserved.has(message)) { flush(); result.push(message) }
    else segment.push(message)
  }
  flush()
  return [...result, ...messages.slice(end)]
}

// A block can be formally stable for one request while still changing on the
// next chapter.  In particular, the prose windows are rebuilt after every
// adoption and therefore must never be folded into the provider cache prefix.
// Keep only material that is shared by consecutive chapter/review requests in
// the coalesced prefix.  The changing history and task remain separate tail
// messages so the provider can reuse the large common prefix.
const CACHE_STABLE_BLOCK_IDS = new Set([
  'preset',
  'general-rules',
  'global-settings',
  'work-world',
  'current-volume',
  'completed-unit-memories',
])

/** Fixed means unconditional and macro-free; doubtful reference entries stay dynamic. */
export function fixedExternalEntry(entry) {
  return entry.constant===true&&!entry.disable&&!entry.group&&!entry.sticky&&!entry.cooldown&&!entry.delay&&
    (!entry.useProbability||entry.probability===100)&&!entry.triggers?.length&&!entry.characterFilter?.names?.length&&!entry.characterFilter?.tags?.length&&
    !entry.activation&&!entry._plugin?.activation&&!entry.derived&&!entry.boundary&&!entry.delayUntilRecursion&&!entry.vectorized&&!entry.decorators?.length&&
    (!entry._plugin?.scope||entry._plugin.scope==='global')&&!String(entry.content??'').includes('{{')&&presetMacroNames(entry.content).length===0
}

// Dynamic preset text must never enter the cache-stable ① block. Classify it
// before block assignment so a changing macro cannot merely be marked unstable
// after it has already poisoned the stable prefix.
const REQUEST_DYNAMIC_MACROS = new Set([
  'random', 'pick', 'roll', 'time', 'date', 'getvar', 'getglobalvar', 'outlet',
  'user', 'char', 'charifnotgroup', 'group', 'groupnotmuted', 'notchar',
  'persona', 'description', 'chardescription', 'personality', 'charpersonality',
  'scenario', 'charscenario', 'pov', 'speaker', 'lastusermessage',
])
const EMPTY_MACROS = new Set(['trim'])
const STATEFUL_MACROS = new Set([
  'setvar', 'addvar', 'setglobalvar', 'addglobalvar', 'incvar', 'decvar',
  'flushvar', 'flushglobalvar',
])

function presetMacroNames(text) {
  const names = []
  const normalized=String(text??'').replace(/<([A-Za-z]+)>/g,(whole,name)=>{
    const mapped=LEGACY_NAME_MACROS[name.toUpperCase()]
    return mapped===undefined?whole:`{{${mapped}}}`
  })
  for (const match of normalized.matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1].toLowerCase()
    if (!names.includes(name)) names.push(name)
  }
  return names
}

function classifyPresetMessage(message, prompts,constantProof=false,prioritizePrefix=false) {
  const source = message.provenance?.source ?? {}
  const identifiers = (source.identifiers ?? [source.preset_block ?? message.provenance?.identifier])
    .filter(id => typeof id === 'string' && id)
  const names = [...new Set(identifiers.flatMap(id => presetMacroNames(prompts.get(id)?.content ?? '')))]
  const runtimeInjection = source.runtimeInjection || ['injection', 'marker', 'fallback'].includes(message.provenance?.kind)
  const dynamicNames = names.filter(name => REQUEST_DYNAMIC_MACROS.has(name))
  const statefulNames = names.filter(name => STATEFUL_MACROS.has(name))
  const unknownNames = names.filter(name => !REQUEST_DYNAMIC_MACROS.has(name) && !EMPTY_MACROS.has(name) && !STATEFUL_MACROS.has(name) && !name.startsWith('//'))
  const tracked=prioritizePrefix && message.role==='system' && !message.name
  const proven=constantProof&&!runtimeInjection&&names.every(name=>['setvar','getvar','trim'].includes(name))&&
    (tracked ? names.length>0 && source.constantLocal===true :
      identifiers.length===1 && constantLocalMacroProof(prompts.get(identifiers[0])?.content??''))
  const dynamic = !proven&&(runtimeInjection || dynamicNames.length > 0 || statefulNames.length > 0 || unknownNames.length > 0)
  return {
    dynamic,
    identifiers,
    macroNames: names,
    reason: proven?(tracked?'proven-local-dependencies':'proven-local-literal-macro'):runtimeInjection ? 'runtime-injection' : dynamicNames.length ? 'request-dynamic-macro' : statefulNames.length ? 'stateful-macro' : unknownNames.length ? 'unresolved-macro' : 'stable-rendered-text',
  }
}

const volatileMacros = new Set(['random','pick','roll','time','date'])
// The evaluator has already run in preset order. Move only volatile, unnamed
// system messages within a run. Keep variable-dependent messages in order,
// including a volatile writer and the later instruction that reads its value.
function* orderPresetMessages(messages, prompts, constantProof, prioritizePrefix) {
  const deferred=[]
  for (const [messageIndex,message] of messages.entries()) {
    const classification=classifyPresetMessage(message,prompts,constantProof,prioritizePrefix)
    const row={messageIndex,message,classification}
    const dependsOnVariables=classification.dynamic && classification.macroNames.some(
      name=>STATEFUL_MACROS.has(name)||name==='getvar'||name==='getglobalvar')
    const barrier=message.role!=='system'||message.name||message.provenance?.kind==='injection'||dependsOnVariables
    if (barrier && deferred.length) yield* deferred.splice(0)
    if (prioritizePrefix && !barrier && classification.macroNames.some(name=>volatileMacros.has(name))) deferred.push(row)
    else yield row
  }
  yield* deferred
}

export function applyUnifiedPresetLayout(snapshot,options={}) {
  // Compilation owns a working copy. Reusing a preview snapshot must never
  // append the same preset or world-book messages to the frozen source again.
  const context=structuredClone(snapshot)
  // Layout only accepts a compiled envelope plus a registered snapshot
  // contract. A caller-provided outputContract/structured flag would let a
  // workflow rewrite block ⑪ after the snapshot was frozen, so reject it
  // instead of silently ignoring it.
  for (const field of ['outputContract','structured','taskBlock','taskText','fullPrompt','promptText']) {
    if (Object.hasOwn(options, field)) throw Error(`统一提示词布局参数${field}由任务合同注册表管理`)
  }
  const {compiled,revision,environment,fixedBookIds=null,placementStrategy='cache-first',presetEnabled=true,preserveMessageBoundaries=false,constantMacroProof=false}=options
  const taskContract=context?.taskContract
  if(typeof taskContract?.outputContract!=='string'||typeof taskContract.structured!=='boolean')throw Error('统一提示词布局缺少已注册的任务合同')
  const byId=new Map(context.blocks.map(b=>[b.id,b]))
  for(const b of context.blocks)b.messages=b.content?[{role:b.role,content:b.content}]:[]
  const fixed=[],dynamicPreset=[],moves=[],presetSourceIds=new Set()
  const presetBlock=byId.get('preset')
  const dynamicBlock=byId.get('dynamic-content')
  if (!presetBlock || !dynamicBlock) throw Error('统一提示词布局缺少预设或动态内容区块')
  presetBlock.sourceIds=[]
  presetBlock.sourceVersions={}
  presetBlock.stable=true
  presetBlock.messageSources=[]
  dynamicBlock.messageSources=[]
  dynamicBlock.sourceIds ??=[]
  dynamicBlock.sourceVersions ??={}
  dynamicBlock.stable=false
  // The renderer uses the first occurrence of a prompt identifier. Classify
  // that same source instead of letting a later duplicate hide its macros.
  const prompts=new Map()
  const promptList=revision.normalized?.prompts??revision.normalized?.data?.prompts
  for(const prompt of Array.isArray(promptList)?promptList:[])if(typeof prompt?.identifier==='string'&&prompt.identifier.trim()&&!prompts.has(prompt.identifier))prompts.set(prompt.identifier,prompt)
  const messages=presetEnabled ? compiled.envelope.messages : []
  for(const {messageIndex,message,classification} of orderPresetMessages(messages,prompts,constantMacroProof,options.prioritizePrefix)) {
    const ids=classification.identifiers
    const rendered={role:message.role,content:message.content,...(message.name?{name:message.name}:{})}
    // A compiled message may have no provenance identifier. Use its stable
    // position as the fallback so two dynamic messages cannot share a source
    // ID merely because the number of stable messages before them is equal.
    const baseId=`preset:${revision.id??'active'}:${ids.join('+')||`message-${messageIndex}`}`
    let id=baseId
    if(presetSourceIds.has(id))id=`${baseId}~${messageIndex}`
    presetSourceIds.add(id)
    const sourceVersion=classification.dynamic ? sha256Text(message.content) : String(revision.revision??sha256Text(message.content))
    const trace={kind:'preset',id,identifiers:ids,macroNames:classification.macroNames,renderedDynamically:classification.dynamic,placement:classification.dynamic?'dynamic-tail':'stable-prefix',reason:classification.reason}
    if(classification.dynamic) {
      // Dynamic preset content is never allowed in ①. Preserve the original
      // role while moving it to the cache-safe dynamic tail.
      dynamicPreset.push(rendered)
      dynamicBlock.sourceIds.push(id)
      dynamicBlock.sourceVersions[id]=sourceVersion
      dynamicBlock.messageSources.push(trace)
      moves.push({id,from:'preset',to:'dynamic-content',reason:classification.reason,identifiers:ids,macroNames:classification.macroNames})
    } else {
      fixed.push(rendered)
      presetBlock.sourceIds.push(id)
      presetBlock.sourceVersions[id]=sourceVersion
      presetBlock.messageSources.push(trace)
    }
  }
  // Only invariant preset messages belong to block ①. General rules and skills
  // are assembled in their dedicated block ② by the context assembler.
  presetBlock.messages=[...fixed]
  // Dynamic preset messages precede dynamic world-book references, while each
  // message retains its original role for the wire payload. Request-local
  // material remains in the user task block ⑪.
  dynamicBlock.messages=[...dynamicPreset,...dynamicBlock.messages]
  if(dynamicPreset.length) dynamicBlock.applicable=true
  const fixedReferences=[],dynamicReferences=[],dynamicKeys=new Set(),expandedByKey=new Map(),dynamicWorldMessages=new Set()
  // The activation engine's `entries` retain `_plugin.key`, while its placed
  // category projections intentionally expose only `identity`.  Both refer to
  // the same entry.  Using only `_plugin.key` here made strict placement drop
  // every dynamic `before`/`after` entry even though it was visible in block
  // ⑨, so preview and the actual wire payload silently diverged.
  const placementKey = entry => String(entry?._plugin?.key ?? entry?.identity ??
    (entry?.world !== undefined && entry?.uid !== undefined ? `${entry.world}:${entry.uid}` : ''))
  // Scope entry writes to this request. Never mutate the frozen preset or rerun writes for audit.
  const entryEnvironment={...environment,executeVariableWrites:true,outletReads:new Set(environment.outletReads),
    localVariables:Object.assign(Object.create(null),environment.localVariables),
    projectVariables:Object.assign(Object.create(null),environment.projectVariables),
    outlets:{...environment.outlets,...compiled.worldbook.outlets}}
  for(const entry of compiled.worldbook.entries??[]) {
    const id=String(entry._plugin?.key??`${entry.world??'external'}:${entry.uid}`)
    // Outlets are consumed inside their compiled preset macro, not separately injected.
    if(entry.position===7){moves.push({id,from:'outlet',to:'preset-macro',reason:'rendered-only-at-named-outlet'});continue}
    const content=expandMacros(String(entry.content??''),entryEnvironment).text
    if(!content)continue
    expandedByKey.set(id,content)
    const legacyMacro=options.prioritizePrefix && presetMacroNames(entry.content).length>0
    const stable=!legacyMacro && fixedExternalEntry(entry)&&(!fixedBookIds||fixedBookIds.has(entry._plugin?.bookId??entry.world))
    const target=stable?'fixed-external-worldbook':'dynamic-content'
    const message={role:ROLE_NAME_BY_VALUE[entry.role]??'system',content}
    byId.get(target).messages.push(message)
    if(!stable){dynamicKeys.add(id);dynamicWorldMessages.add(message)}
    ;(stable?fixedReferences:dynamicReferences).push({id,version:sha256Text(content)})
    moves.push({id,from:entry.position,to:target,reason:stable?'unconditional-static-reference':'dynamic-reference-after-stable-history'})
  }
  // New snapshots contain the versioned task contract. Keep one compact guard
  // message so preset adapters still see the output-priority instruction;
  // legacy bare contexts retain their full contract injection.
  const taskBlock=byId.get('task')
  taskBlock.messages.unshift({role:'system',content:'本次任务的输出格式优先于预设中的正文模板、思考模板和开场白。'+(taskContract.structured?'只输出一个完整 JSON 对象，以 { 开始、以 } 结束；不要输出思考过程、代码围栏或 JSON 前后的解释。':'')})
  taskBlock.messageSources=[{kind:'program-rule',id:'program:task-output-priority'},{kind:'task-contract',id:context.taskContract.id}]
  for(const b of context.blocks) {
    b.content=b.messages.map(m=>m.content).join('\n\n')
    b.characterCount=codePointLength(b.content);b.contentHash=sha256Text(canonicalJson(b.messages))
    if(b.id==='fixed-external-worldbook'){b.sourceIds.push(...fixedReferences.map(e=>e.id));Object.assign(b.sourceVersions,Object.fromEntries(fixedReferences.map(e=>[e.id,e.version])))}
    if(b.id==='dynamic-content'){b.sourceIds.push(...dynamicReferences.map(e=>e.id));Object.assign(b.sourceVersions,Object.fromEntries(dynamicReferences.map(e=>[e.id,e.version])))}
  }
  const blockMessages=context.blocks.flatMap(b=>b.messages)
  let placedMessages=blockMessages
  let placementReport={requestedStrategy:placementStrategy,strategy:placementStrategy,fallbackReason:null,moves:[...moves],differences:[]}
  if(placementStrategy==='strict'&&dynamicKeys.size){
    // Keep the expanded dynamic world-book text in logical block ⑩ for audit,
    // but inject it at the original Tavern positions in the outgoing sequence.
    // The block copies are removed from the base sequence first, so an entry is
    // never sent twice.
    // A preset can render exactly the same text as a world-book entry.
    const baseMessages=blockMessages.filter(message=>!dynamicWorldMessages.has(message))
    const categories=['before','after','atDepth','anTop','anBottom','emTop','emBottom']
    const strictPlacement={...compiled.worldbook}
    for(const category of categories){
      const entries=Array.isArray(compiled.worldbook?.[category])?compiled.worldbook[category]:[]
      strictPlacement[category]=entries.filter(entry=>dynamicKeys.has(placementKey(entry))).map(entry=>({
        ...entry,
        content:expandedByKey.get(placementKey(entry))??entry.content,
      }))
    }
    const placement=placeWorldbookMessages(baseMessages,strictPlacement,{strategy:'strict'})
    placedMessages=placement.messages
    placementReport=placement.report
  }
  if (placementStrategy === 'cache-first') {
    const stableMessages = context.blocks
      // Do not include the previous/current prose windows here. They are
      // formally stable inside one snapshot but change between chapters and
      // were the reason validation requests lost the reusable prefix.
      .filter(block => CACHE_STABLE_BLOCK_IDS.has(block.id))
      .flatMap(block => block.messages)
    const preservedMessages = context.blocks
      .filter(block => ['preset', 'general-rules'].includes(block.id))
      .flatMap(block => block.messages)
    const changingHistoryMessages = context.blocks
      .filter(block => ['previous-two-unit-prose', 'current-unit-prose'].includes(block.id))
      .flatMap(block => block.messages)
    // With a changing prose window, preserving individual message boundaries
    // avoids creating a second content-addressed copy of the entire prompt.
    // The stable messages still form the exact provider prefix; only the
    // history messages are excluded from the coalescing set.  When there is no
    // history, retain the older single-system-message optimization.
    const optimized = changingHistoryMessages.length||preserveMessageBoundaries
      ? placedMessages
      : coalesceCacheStablePrefix(placedMessages, stableMessages, preservedMessages)
    if (changingHistoryMessages.length) {
      placementReport = {
        ...placementReport,
        cachePrefix: {
          coalesced: false,
          messageCount: stableMessages.length,
          excludedBlockIds: ['previous-two-unit-prose', 'current-unit-prose'],
        },
      }
    } else if (optimized !== placedMessages) {
      placementReport = {
        ...placementReport,
        cachePrefix: { coalesced: true, messageCount: stableMessages.length },
      }
      placedMessages = optimized
    }
  }
  context.messages=placedMessages
  context.snapshotHash=sha256Text(canonicalJson(context.blocks.map(b=>[b.id,b.sourceVersions,b.contentHash])))
  const outlets=compiled.worldbook.outlets??{}
  const names=Object.keys(outlets)
  const outletUsage={used:names.filter(name=>entryEnvironment.outletReads.has(name)),
    unused:names.filter(name=>!entryEnvironment.outletReads.has(name))}
  context.worldbookTrace={...compiled.worldbook,placementStrategy:placementReport.strategy,placementReport,moves,outletUsage}
  return context
}
