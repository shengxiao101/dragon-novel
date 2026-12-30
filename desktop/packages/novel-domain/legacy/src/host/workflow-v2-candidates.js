import { randomUUID } from 'node:crypto'
import { characterState, modelCharacterStateInput } from './character-schema.js'
import { parseStructuredModelOutput } from './structured-model-output.js'
import { PREPARATION_BLUEPRINTS } from '../lib/preparation-blueprints.js'
import { duplicateEntry } from '../lib/preparation-incremental.js'
import { validatePreparedCharacter } from './preparation-characters.js'
import {PREPARATION_OUTPUT_TYPES as types} from './preparation-output-schema.js'
import {createSourceEvidenceMatcher,verifySourceEvidence} from './source-evidence.js'
import { metadataForBlueprint, validateBlueprintBody } from '../lib/blueprint-contract.js'
import { validatePlanningContent } from '../lib/planning-card-contract.js'

export function parsePreparationCandidates(text, options = {}) {
  const result = parseStructuredModelOutput(text, {label:'候选', matchesResult:value=>Array.isArray(value?.cards)})
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw Error('准备候选必须为 JSON 对象')
  const sourceText=options.sourceText??''
  const matchEvidence=sourceText?createSourceEvidenceMatcher(sourceText):null
  const emptyExtraction=options.phase==='P2'
  const incremental = options.incrementalVersion === 1 && ['P2','P3'].includes(options.phase)
  if (!Array.isArray(result.cards) || (!result.cards.length&&!emptyExtraction&&!incremental) || result.cards.length > 150) throw Error('候选必须包含有效的 cards 数组')
  if(result.plots!==undefined&&(!Array.isArray(result.plots)||result.plots.some(item=>!item||typeof item!=='object'||Array.isArray(item))))throw Error('情节候选必须为数组')
  const blueprint=options.blueprintVersion===1?PREPARATION_BLUEPRINTS[options.phase]:null
  const planning = options.planningVersion === 1
  const planningSchema = options.planningSchemaVersion === 1
  const stageType = planning && options.phase === 'P6' ? 'chapter-collection' : types[options.phase]
  if (planning && result.plots?.length) throw Error(`${options.phase} 不生成额外情节卡，plots 必须为空`)
  if(blueprint){
    const requiredSlots=options.polishTargets?blueprint.slots.filter(s=>options.polishTargets.some(t=>t.slot===s.id)):blueprint.slots
    if(result.cards.length!==requiredSlots.length)throw Error(`${options.phase} 必须包含固定 ${requiredSlots.length} 张卡牌；原回复已保留`)
    const slots=new Set()
    for(const card of result.cards){
      if(!requiredSlots.some(slot=>slot.id===card?.slot)||slots.has(card.slot))throw Error(`${options.phase} 卡牌用途缺失、重复或无效，请按固定用途重新生成`)
      if(card.type!==undefined&&card.type!==blueprint.type)throw Error(`${options.phase} 候选类型不属于本阶段`)
      slots.add(card.slot)
    }
    if(result.plots?.length)throw Error(`${options.phase} 只生成固定用途卡牌，情节素材请在后续阶段处理`)
  }
  const excludedCards=[], duplicateCards=[], duplicateParents=new Map(), retainedEntries=new Set(), seenEntries=[...(options.existingCards ?? [])]
  const inputCards=result.cards.filter(c=>{
    if(!c||typeof c.title!=='string'||!c.title.trim()||typeof c.content!=='string'||!c.content.trim())throw Error('候选卡片需要名称和内容')
    if (blueprint && options.blueprintSchemaVersion >= 2) {
      if (c.status === 'confirmed' || c.authority === 'author') throw Error('AI生成的全书卡只能标记为 candidate 或 mixed，不能冒充作者确认')
      const declaredStatus = ['confirmed', 'planned', 'mixed', 'candidate', 'open'].includes(c.status) ? c.status : 'candidate'
      validateBlueprintBody(c.slot, c.content, { schemaVersion: options.blueprintSchemaVersion, status: declaredStatus })
    }
    // Explicit foreign metadata identifies misplaced plans. Never infer a
    // person's identity from their name or prose; legacy text cards still work.
    const foreign=options.phase==='P2'&&(c.type!==undefined&&c.type!=='character'||c.type===undefined&&c.state===undefined&&typeof c.key==='string'&&Object.hasOwn(c,'parent')) || planning && options.phase==='P3' && (c.type!==undefined&&c.type!=='world'||c.state!==undefined||c.characterState!==undefined||c.character!==undefined||c.category==='character')
    if(foreign){excludedCards.push({title:c.title,content:c.content});return false}
    if(incremental){
      const existing=duplicateEntry({...c,type:stageType},seenEntries)
      if(existing){duplicateCards.push({title:c.title,existingTitle:existing.title});if(c.key)duplicateParents.set(c.key,existing.id??(retainedEntries.has(existing)?existing.key:null)??null);return false}
      seenEntries.push(c)
      retainedEntries.add(c)
    }
    return true
  })
  if(!inputCards.length&&!emptyExtraction&&!(incremental&&(duplicateCards.length||!result.cards.length)))throw Error('没有可用的角色或卡片候选；其他阶段资料仍在原回复，请在对应阶段生成或编辑')
  if (planning && options.phase!=='P2' && !incremental && options.count != null && inputCards.length !== options.count) throw Error(`${options.phase} 必须生成固定 ${options.count} 张卡牌；原回复已保留`)
  if (planning && ['P4','P5','P6'].includes(options.phase) && inputCards.some(c => c.type !== undefined && c.type !== stageType)) throw Error(`${options.phase} 候选类型不属于本阶段`)
  const titles = new Set(), keys = new Map(),numbers=new Set()
  const plots = (result.plots ?? []).map(p => ({ id: `plot-${randomUUID()}`, title: String(p.title ?? ''),
    content: String(p.content ?? ''), status: p.status==='background'?'background':'material', suggestedStatus:p.status==='planned'?'planned':undefined, sourceId: options.sourceId }))
  const plotKeys=new Map((result.plots??[]).map((p,i)=>[String(p.key??p.id??i),plots[i].id]))
  const cards = inputCards.map(c => {
    if(duplicateParents.has(c.parent)){
      if(!duplicateParents.get(c.parent))throw Error('重复父节点尚未采纳，请先保存父条目，再生成子条目')
      c={...c,parent:duplicateParents.get(c.parent)}
    }
    if (!c || typeof c.title !== 'string' || !c.title.trim() || typeof c.content !== 'string' || !c.content.trim()) throw Error('候选卡片需要名称和内容')
    const key = c.title.trim().toLocaleLowerCase()
    if (titles.has(key)) throw Error('候选包含重复人物或卡片，请合并后重新生成')
    titles.add(key)
    if (options.mode === 'extract' && c.origin === 'adapted') throw Error('仅提取模式不能扩写人物')
    if (options.sourceId && options.mode === 'extract' && (!Array.isArray(c.evidence) || !c.evidence.length)) throw Error('提取人物须附来源证据')
    if(options.sourceId&&c.origin!=='adapted'&&(!Array.isArray(c.evidence)||!c.evidence.length))throw Error('提取人物须附来源证据；新增人物请明确标记改编')
    const checkedEvidence=matchEvidence?verifySourceEvidence(Array.isArray(c.evidence)?c.evidence:[],matchEvidence):null
    if(checkedEvidence&&c.origin!=='adapted'&&!checkedEvidence.evidence.length)throw Error(`角色“${c.title}”的来源证据均无法在原卡中定位；请至少提供一段连续原文摘录，已保留完整结果，可修改后重新解析`)
    if (['P5', 'P6'].includes(options.phase) && (!Number.isInteger(c.number) || c.number < 1)) throw Error('单元与章节候选需要正整数编号')
    if(['P5','P6'].includes(options.phase)){if(numbers.has(c.number))throw Error('单元或章节编号重复');numbers.add(c.number)}
    if (!types[options.phase]) throw Error('阶段不存在')
    const blueprintMeta = blueprint && options.blueprintSchemaVersion >= 2
      ? metadataForBlueprint(c.slot, { status: c.status, authority: c.authority, revision: c.revision, dependsOn: c.dependsOn, decisionRefs: c.decisionRefs, impactNotes: c.impactNotes })
      : null
    const card = { title: c.title.trim(), content: c.content, type: stageType, number: blueprint||planning&&options.phase==='P4'?undefined:c.number,
      ...(blueprint?{blueprintSlot:c.slot}:{}),
      ...(blueprintMeta ? { blueprintSchemaVersion: blueprintMeta.schemaVersion, blueprintScope: blueprintMeta.scope, blueprintStatus: blueprintMeta.status, blueprintAuthority: blueprintMeta.authority, blueprintRevision: blueprintMeta.revision, blueprintDependsOn: blueprintMeta.dependsOn, blueprintDecisionRefs: blueprintMeta.decisionRefs, blueprintImpactNotes: blueprintMeta.impactNotes, blueprintMinChars: blueprintMeta.minChars } : {}),
      key: blueprint?undefined:c.key, parent: blueprint?undefined:c.parent, origin: options.sourceId ? c.origin === 'adapted' ? 'adapted' : 'extracted' : 'generated',
      evidence: Array.isArray(c.evidence) ? c.evidence.map(String) : [], sourceId: options.sourceId,
      // Without an explicit link, a multi-character plot belongs to the batch.
      plotRefs:Array.isArray(c.plotRefs)?c.plotRefs.map(ref=>plotKeys.get(String(ref))).filter(Boolean)
        :options.phase==='P2'&&result.cards.length>1?[]:plots.map(p => p.id) }
    if(checkedEvidence)Object.assign(card,checkedEvidence)
    if(options.phase==='P2'&&options.characterImportVersion===1&&!c.state)throw Error('角色转换必须返回结构化 state，不能只返回描述正文')
    if(options.phase==='P2'){
      if(c.plan!==undefined&&typeof c.plan!=='string'||c.authorNotes!==undefined&&(!c.authorNotes||typeof c.authorNotes!=='object'||Array.isArray(c.authorNotes)||Object.values(c.authorNotes).some(v=>typeof v!=='string')))throw Error('角色计划与作者备注格式无效')
      card.characterPlan=c.plan??'';card.characterAuthorNotes={notes:c.authorNotes?.notes??'',secrets:c.authorNotes?.secrets??''}
      if(card.characterPlan.length>60000||Object.values(card.characterAuthorNotes).some(v=>v.length>60000))throw Error('角色计划或作者备注过长')
    }
    if (options.phase === 'P2' && c.state) card.characterState = characterState(modelCharacterStateInput(c.state,{identities:options.characterIdentities??[]}),card.title)
    if(options.characterImportVersion===1&&card.characterState?.relationships.some(r=>r.targetCharacterId&&!(options.characterIdentities??[]).some(i=>i.id===r.targetCharacterId)))throw Error('角色关系引用了项目中不存在的人物身份，请用 null 保留未确定关系')
    if(options.characterImportVersion===1&&card.characterState?.name!==card.title)throw Error('角色姓名与候选标题不一致')
    if (options.phase === 'P2' && options.characterGenerationVersion === 1) validatePreparedCharacter(c, card.characterState, options)
    if (planningSchema && options.phase === 'P4') validatePlanningContent('P4', card.content)
    if (planningSchema && options.phase === 'P5') validatePlanningContent('P5', card.content)
    if (planning && ['P5','P6'].includes(options.phase)) {
      const allowed = options.unitNumbers ?? Array.from({length:options.count}, (_, i) => i + 1)
      if (!allowed.includes(card.number)) throw Error('单元编号超出当前卷范围')
      card.startChapter = (card.number - 1) * 15 + 1
      card.endChapter = card.number * 15
      if (options.phase === 'P6') {
        if(planningSchema)validatePlanningContent('P6_SUMMARY', c.content)
        card.unitSummary=c.content
        if (!Array.isArray(c.chapters) || c.chapters.length !== 15) throw Error('每张单元章节卡必须包含15章的具体设定')
        const chapterNumbers = new Set()
        card.chapters = c.chapters.map(chapter => {
          if (!Number.isInteger(chapter?.number) || chapter.number < card.startChapter || chapter.number > card.endChapter || chapterNumbers.has(chapter.number)) throw Error('单元章节编号缺失、重复或超出本单元范围')
          if (typeof chapter.title !== 'string' || !chapter.title.trim() || typeof chapter.content !== 'string' || !chapter.content.trim()) throw Error('每章必须有名称和具体设定')
          if(planningSchema)validatePlanningContent('P6', chapter.content, { chapterNumber: chapter.number })
          chapterNumbers.add(chapter.number)
          return {number:chapter.number,title:chapter.title.trim(),content:chapter.content}
        }).sort((a,b)=>a.number-b.number)
        // This readable original and the per-chapter plans have the same source.
        card.content = `${c.content}\n\n${card.chapters.map(chapter=>`## 第${chapter.number}章 · ${chapter.title}\n\n${chapter.content}`).join('\n\n')}`
      }
    }
    if (card.key) {if(keys.has(card.key))throw Error('候选临时标识重复');keys.set(card.key, card)}
    return card
  })
  for(const [alias,target] of duplicateParents)if(keys.has(alias)&&alias!==target)throw Error('候选临时标识存在冲突，请使用不同标识后重新解析')
  if(blueprint)cards.sort((a,b)=>blueprint.slots.findIndex(s=>s.id===a.blueprintSlot)-blueprint.slots.findIndex(s=>s.id===b.blueprintSlot))
  if (planning && ['P5','P6'].includes(options.phase)) cards.sort((a,b)=>a.number-b.number)
  // P2 quantity is a reference, including when reparsing older failed jobs.
  if(options.phase!=='P2'&&options.mode!=='extract'&&options.count&&cards.length>Number(options.count))throw Error('候选超过目标数量，请先审阅调整')
  for (const card of cards) {
    const visited = new Set(); let current = card
    while (current?.parent && keys.has(current.parent)) {
      if (visited.has(current.parent)) throw Error('世界树父节点存在循环')
      visited.add(current.parent); current = keys.get(current.parent)
    }
  }
  return { cards, plots, discussion: String(result.discussion ?? ''),missingCount:options.phase!=='P2'&&['adapt','extract'].includes(options.mode)?Math.max(0,Number(options.count||cards.length)-cards.length):0,...(excludedCards.length?{excludedCards}:{}),...(duplicateCards.length?{duplicateCards}:{}) }
}

