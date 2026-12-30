import {codePointLength} from '../lib/text-length.js'
import {collectContextSources} from './unified-context-sources.js'
import {buildTaskContract,taskContractMetadata} from './unified-task-contract.js'
import {renderGeneralRulesBlock} from './unified-generation-rules.js'
import {resolveTaskContract} from './task-contract-registry.js'
import {resolveContextProfile} from './unified-context-profile.js'
import {sha256Text} from '../lib/hashing.js'
import {canonicalJson} from '../lib/json.js'
import {unitMemoryText} from './volume-workflow-state.js'
import {scopeUnitMemories} from './unit-memory-scope.js'

export const CONTEXT_BLOCKS=[['preset','① 预设'],['general-rules','② 通用规则和技能'],['global-settings','③ 全书设定卡'],['work-world','④ 作品世界条目'],['fixed-external-worldbook','⑤ 固定外部世界书参考'],
  ['current-volume','⑥ 当前卷资料'],['completed-unit-memories','⑦ 之前单元的有效记忆'],['previous-two-unit-prose','⑧ 前两个单元完整正文'],['current-unit-prose','⑨ 当前单元已有正文'],['dynamic-content','⑩ 本次动态内容'],['task','⑪ 当前生成任务']]
const sourceText=entries=>entries.map(c=>`【${c.title??c.id}】\n${c.content}`).join('\n\n')
export function assembleContext(input,options={}) {
  const sources=scopeUnitMemories(input,options.sources??collectContextSources(input,options))
  const projectless=resolveContextProfile(input)==='projectless'
  const resolvedContract=resolveTaskContract(input)
  const contract=taskContractMetadata(input,resolvedContract)
  const dynamicSources=Array.isArray(options.dynamicSources)?options.dynamicSources.filter(source=>source&&typeof source.id==='string'):[]
  const rulesText=renderGeneralRulesBlock(options.generalGenerationRules,options.skills)
  const taskInput=typeof options.taskInput==='string'?options.taskInput.trim():''
  const payload={'preset':'','general-rules':rulesText,'global-settings':sourceText(sources.global),'work-world':sourceText(sources.world),
    'fixed-external-worldbook':sourceText(options.fixedWorldbook??[]),'current-volume':sourceText(sources.volume),
    'completed-unit-memories':sources.memories.map(unitMemoryText).join('\n\n'),'previous-two-unit-prose':sourceText(sources.previousProse),'current-unit-prose':sourceText(sources.currentProse),
    // ⑩ is reserved for request-dependent preset/world-book messages. The
    // request-local source text belongs to the user task block ⑪ so it cannot
    // be mistaken for dynamic preset/world-book state in cache diagnostics.
    'dynamic-content':options.dynamicContent??'',task:[buildTaskContract(input,resolvedContract),taskInput].filter(Boolean).join('\n\n')}
  const lists={'global-settings':sources.global,'work-world':sources.world,'fixed-external-worldbook':options.fixedWorldbook??[],'current-volume':sources.volume,
    'completed-unit-memories':sources.memories,'previous-two-unit-prose':sources.previousProse,'current-unit-prose':sources.currentProse}
  const blocks=CONTEXT_BLOCKS.map(([id,label])=>({id,label,applicable:!projectless||['preset','general-rules','task'].includes(id)||id==='dynamic-content'&&!!payload[id],role:id==='task'?'user':'system',content:payload[id],sourceIds:id==='task'?[contract.id,...dynamicSources.map(source=>source.id)]:(lists[id]??[]).map(c=>c.id),
    sourceVersions:id==='task'?{[contract.id]:String(contract.version),...Object.fromEntries(dynamicSources.map(source=>[source.id,source.version??null]))}:Object.fromEntries((lists[id]??[]).map(c=>[c.id,c.version??null])),characterCount:codePointLength(payload[id]),stable:!['dynamic-content','task'].includes(id),
    contentHash:sha256Text(payload[id]),exclusionReasons:sources.excluded.filter(item=>item.blockId===id)}))
  const messages=blocks.filter(b=>b.content).map(b=>({role:b.role,content:b.content}))
  // Keep the resolved contract on the in-memory snapshot so the final
  // compiler has one authoritative source for output-format instructions.
  return {messages,blocks,sources,warnings:sources.warnings,taskContract:resolvedContract,
    snapshotHash:sha256Text(canonicalJson(blocks.map(b=>[b.id,b.sourceVersions,b.contentHash])))}
}

