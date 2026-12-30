import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson } from '../lib/fsx.js'
import { sha256Text } from '../lib/hashing.js'
import { canonicalJson } from '../lib/json.js'
import { resolveProjectPathWithin, isNonAuthoritativeSettingPath } from '../lib/paths.js'
import { writeTextAtomic } from '../runtime/serialization.js'
import { parseFrontmatter } from '../runtime/frontmatter.js'
import { splitDocument } from './setting-editor.js'
import { normalizeCharacterCard, parseCharacter, characterHash } from './character-schema.js'
import { deletedCardLinkWrites } from './card-deletion-links.js'
import { characterTransactions } from './character-transactions.js'
import { blueprintForType } from '../lib/preparation-blueprints.js'
import { metadataForBlueprint, validateBlueprintBody } from '../lib/blueprint-contract.js'
import { normalizeChapterCount } from '../lib/preparation-structure.js'
import { workflowError, unitMemoryLength,preparationInputHash } from './volume-workflow-state.js'

const pad = n => String(n).padStart(2, '0')
const volumeId = v => { if (!/^volume-\d{2,3}$/.test(String(v))) throw Error('卷标识无效'); return v }
export const chapterIdentity = (volume, number) => `${volumeId(volume)}-chapter-${String(number).padStart(4, '0')}`
const encodeEmbeddedChapters = chapters => Buffer.from(JSON.stringify(chapters ?? []), 'utf8').toString('base64')
const decodeEmbeddedChapters = value => {
  if (typeof value !== 'string' || !value.trim()) return []
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}
const embeddedChaptersFromBody = body => {
  const matches = []
  const sections = String(body ?? '').split(/\r?\n(?=##\s*第\d+章\s*[·.]?)/)
  for (const section of sections) {
    const header = /^##\s*第(\d+)章\s*[·.]?\s*([^\r\n]*)\r?\n?/.exec(section)
    if (!header) continue
    const content = section.slice(header[0].length).trim()
    if (content) matches.push({ number: Number(header[1]), title: header[2].trim() || `第${header[1]}章`, content })
  }
  return matches
}

function updateCardTitle(block, title) {
  const value = JSON.stringify(title)
  if (!block) return `---\ntitle: ${value}\n---`
  const line = /^([ \t]*title[ \t]*:[ \t]*)[^\r\n]*/m
  if (line.test(block)) return block.replace(line, (_, prefix) => prefix + value)
  return block.replace(/(\r?\n)---[ \t]*\r?$/, (_, newline) => `${newline}title: ${value}${newline}---`)
}
function updateBlueprintSlot(block,card) {
  block ||= '---\n---'
  const append=line=>{block=block.replace(/(\r?\n)---[ \t]*\r?$/,(_,newline)=>`${newline}${line}${newline}---`)}
  // Legacy Markdown may have no header or only a title. Persist its stable
  // identity and type when associating a purpose, so index recovery can find it.
  for(const [key,value] of Object.entries({id:card.id,type:card.type,title:card.title,volume:'global'})){
    if(!new RegExp(`^${key}[ \\t]*:`, 'm').test(block))append(`${key}: ${key==='type'||key==='volume'?value:JSON.stringify(value)}`)
    else if(key==='type'||key==='volume')block=block.replace(new RegExp(`^${key}[ \\t]*:[^\\r\\n]*`,'m'),`${key}: ${value}`)
  }
  const line=`blueprint_slot: ${JSON.stringify(card.blueprintSlot)}`
  if(/^blueprint_slot\s*:/m.test(block))block=block.replace(/^blueprint_slot\s*:[^\r\n]*/m,line)
  else append(line)
  const metadata={
    blueprint_schema_version:card.blueprintSchemaVersion,
    blueprint_scope:card.blueprintScope,
    blueprint_status:card.blueprintStatus,
    blueprint_authority:card.blueprintAuthority,
    blueprint_revision:card.blueprintRevision,
    blueprint_depends_on:card.blueprintDependsOn,
    blueprint_decision_refs:card.blueprintDecisionRefs,
    blueprint_impact_notes:card.blueprintImpactNotes,
    blueprint_min_chars:card.blueprintMinChars
  }
  for(const [key,value] of Object.entries(metadata)) {
    if(value===undefined)continue
    const metadataLine=`${key}: ${JSON.stringify(value)}`, pattern=new RegExp(`^${key}\\s*:[^\\r\\n]*`,'m')
    if(pattern.test(block))block=block.replace(pattern,()=>metadataLine)
    else append(metadataLine)
  }
  return block
}

/** Markdown is authoritative; the manifest only indexes identities and associations. */
export function createWorkflowStore(root) {
  // Only synchronous read projections share this snapshot. Never retain it
  // across requests/model awaits: Markdown can be edited outside the plugin.
  let readScope = null
  const invalidateReadScope = () => { if (readScope) readScope.project = null }
  function withReadSnapshot(callback) {
    const previous = readScope
    readScope ??= { project: null }
    try { return callback() } finally { readScope = previous }
  }
  function path(relative, mode = 'read') {
    const result = resolveProjectPathWithin(root, relative, mode)
    if (!result.ok) throw Error(`路径无效：${result.reason}`)
    return result.absolute
  }
  const sourceKey=source=>{const absolute=path(source);return process.platform==='win32'?absolute.toLowerCase():absolute}
  const manifestPath = '.novel-workshop/workflow-v2/project.json'
  const characterWrites = characterTransactions(path)
  const readIndex = () => { characterWrites.recover(); return existsSync(path(manifestPath)) ? JSON.parse(readFileSync(path(manifestPath), 'utf8')) : null }
  const publish = state => atomicWriteJson(path(manifestPath, 'write'), state)
  function migrate(state) {
    if (state.workflowSchemaVersion === 3) return state
    const backup = JSON.stringify(state, null, 2) + '\n'
    const issues = state.volumes.filter(v => !Number.isInteger(v.chapterCount) || v.chapterCount < 15 || v.chapterCount > 1995 || v.chapterCount % 15)
      .map(v => ({volume:v.id,chapterCount:v.chapterCount,code:'LEGACY_SCALE_INVALID'}))
    state.workflowSchemaVersion = 3
    state.scale = {volumeCount:state.volumes.length,volumes:state.volumes.map(v => ({id:v.id,chapterCountInput:v.chapterCount,chapterCount:v.chapterCount,units:v.chapterCount/15})),
      locked:issues.length === 0,lockedAt:issues.length ? null : new Date().toISOString(),origin:'migration'}
    state.phaseCompletions ??= {}
    state.scaleMigration = {version:3,status:issues.length ? 'scalePending' : 'complete',issues,backupPath:'.novel-workshop/workflow-v2/migration-v3/project-v2.json',
      reportPath:'.novel-workshop/workflow-v2/migration-v3/report.json'}
    characterWrites.commit([{path:state.scaleMigration.backupPath,text:backup},{path:state.scaleMigration.reportPath,text:JSON.stringify(state.scaleMigration,null,2)+'\n'},
      {path:manifestPath,text:JSON.stringify(state,null,2)+'\n'}])
    return state
  }
  function discover(state) {
    // The shared predicate takes paths relative to story-bible, not the project.
    // Repair manifests created by the old scan before comparing job baselines.
    const excluded = sourcePath => sourcePath === 'story-bible/索引.md' || isNonAuthoritativeSettingPath(String(sourcePath).replace(/^story-bible\//, ''))
    const before = state.cards.length
    state.cards = state.cards.filter(card => !excluded(card.sourcePath))
    let changed = state.cards.length !== before
    // This memo is only for identity comparison within one directory scan.
    // Opening an original still validates its path separately in projected().
    const sourceKeys=new Map()
    const keyOf=source=>{if(!sourceKeys.has(source))sourceKeys.set(source,sourceKey(source));return sourceKeys.get(source)}
    const knownSources=new Map(state.cards.map(card=>[keyOf(card.sourcePath),card]))
    function walk(relative) {
      const absolute = path(relative)
      if (!existsSync(absolute)) return
      for (const file of readdirSync(absolute, { withFileTypes: true })) {
        const sourcePath = `${relative}/${file.name}`
        if (file.isSymbolicLink() || excluded(sourcePath) || sourcePath.includes('/characters/_identities/')) continue
        if (file.isDirectory()) { walk(sourcePath); continue }
        if (!file.name.endsWith('.md')) continue
        const existing = knownSources.get(keyOf(sourcePath))
        // Older indexes omitted unit numbers; repair the index from the authoritative file.
        if (existing && (!['unit', 'chapter'].includes(existing.type) || Number.isInteger(existing.number) && existing.number > 0)) continue
        const raw = readFileSync(path(sourcePath), 'utf8'), meta = parseFrontmatter(raw)
        const volume = sourcePath.match(/volume-\d{2,3}/)?.[0]
        let type = sourcePath.includes('/characters/') ? 'character' : sourcePath.includes('/world/') ? 'world' :
          sourcePath.includes('/memory/unit-cards/') ? 'unit-memory' : sourcePath.includes('/章节/') ? 'chapter' : sourcePath.includes('/单元/') ? 'unit' : file.name === '卷纲.md' ? 'volume-outline' : 'setting'
        if(type==='setting'&&['direction','story','plot-material','chapter-collection','unit-memory'].includes(meta.type))type=meta.type
        if(type==='setting'&&!volume&&sourcePath.includes('/project/'))type=/作品定位|项目边界|创作方向/.test(file.name)?'direction':/核心承诺|主线结构|故事构想|主线/.test(file.name)?'story':'setting'
        const number = (type === 'unit-memory'
          ? [meta.chapter, meta.chapter_number, meta.unit, meta.unit_number, meta.number, file.name.match(/(?:^|[-_])(\d+)\.md$/)?.[1]]
          : type === 'unit'
          ? [meta.unit_number, meta.unit, meta.number, meta.chapter, file.name.match(/^(\d+)\.md$/)?.[1]]
          : [meta.chapter, meta.chapter_number, meta.number, file.name.match(/-(\d+)\.md$/)?.[1]])
          .map(Number).find(n => Number.isInteger(n) && n > 0)
        if (existing) {
          if (number !== undefined) { existing.number = number; changed = true }
          continue
        }
        const character = type === 'character' ? parseCharacter(splitDocument(raw).body) : null
        state.cards.push({ id: String(meta.id ?? meta.chapter_id ?? `legacy-${sha256Text(sourcePath).slice(0, 16)}`), type,
          ...(type==='chapter-collection'&&typeof meta.unit_summary==='string'?{unitSummary:meta.unit_summary,
            ...(decodeEmbeddedChapters(meta.chapter_plans_b64).length?{chapters:decodeEmbeddedChapters(meta.chapter_plans_b64)}:{}),
            ...(Array.isArray(meta.chapter_ids)?{chapterIds:meta.chapter_ids.filter(id=>typeof id==='string')}:{} )}:{}),
          ...(type==='unit-memory'?{status:meta.memory_status??meta.status,sourceChapterIds:meta.source_chapter_ids??meta.sourceChapterIds,sourceVersions:meta.source_versions??meta.sourceVersions,createdAt:meta.created_at??meta.createdAt,updatedAt:meta.updated_at??meta.updatedAt,previousMemoryVersions:meta.previous_memory_versions??meta.previousMemoryVersions??[],contentLength:unitMemoryLength({volume,number,content:splitDocument(raw).body})}:{}),
          ...(blueprintForType(type)?.slots.some(s=>s.id===meta.blueprint_slot)?{blueprintSlot:meta.blueprint_slot}:{}),
          ...(meta.blueprint_schema_version!==undefined?{blueprintSchemaVersion:Number(meta.blueprint_schema_version),blueprintScope:meta.blueprint_scope??'global',blueprintStatus:meta.blueprint_status??'candidate',blueprintAuthority:meta.blueprint_authority??'ai',blueprintRevision:Number(meta.blueprint_revision??1),blueprintDependsOn:Array.isArray(meta.blueprint_depends_on)?meta.blueprint_depends_on:[],blueprintDecisionRefs:Array.isArray(meta.blueprint_decision_refs)?meta.blueprint_decision_refs:[],blueprintImpactNotes:Array.isArray(meta.blueprint_impact_notes)?meta.blueprint_impact_notes:[],blueprintMinChars:Number(meta.blueprint_min_chars??0)}:{}),
          title: String(meta.title ?? splitDocument(raw).body.match(/^#\s+(.+)/m)?.[1] ?? file.name.slice(0, -3)),
          sourcePath, volume:character?.volumeId??volume, volumes: character ? [character.volumeId] : volume ? [volume] : [], scope: character||volume ? 'volume' : 'global', number,
          ...(character ? { characterId: character.characterId, schemaVersion: 3, status: character.status, availableFrom: character.effectiveFrom } : {}) })
        changed = true
      }
    }
    walk('story-bible')
    walk('memory/unit-cards')
    return changed
  }
  function initialize(options = {}) {
    invalidateReadScope()
    let state = readIndex()
    if (!state) {
      const count = options.volumeCount ?? 8
      if (!Number.isInteger(count) || count < 1 || count > 99) throw Error('卷数须为1–99')
      const chapterCount = normalizeChapterCount(options.chapterCount ?? 120)
      state = { workflowVersion: 2, workflowSchemaVersion:3, volumes: Array.from({ length: count }, (_, i) => ({ id: `volume-${pad(i + 1)}`,
        title: `第${i + 1}卷`, chapterCount })), cards: [], scale:{locked:false,volumeCount:count,volumes:[]},phaseCompletions:{} }
    }
    migrate(state);discover(state); publish(state); return read()
  }
  function projected(card, batch) {
    if(!batch||typeof batch!=='object')batch=undefined
    if(batch?.projectionCache?.has(card))return batch.projectionCache.get(card)
    const pending=batch?.targets?.findLast(t=>t.path===card.sourcePath)?.text
    const absolute=pending===undefined?path(card.sourcePath):null
    if (pending===undefined&&!existsSync(absolute)) return { ...card, content: '', version: null, missing: true }
    const raw = pending??readFileSync(absolute, 'utf8')
    let content = splitDocument(raw).body, dependencies=[],unitSummary=card.unitSummary,chapters=card.chapters
    if(card.type==='chapter-collection'){
      const meta=parseFrontmatter(raw)
      unitSummary=typeof meta.unit_summary==='string'&&meta.unit_summary.trim()?meta.unit_summary:unitSummary
      const bodyChapters=embeddedChaptersFromBody(content)
      const encodedChapters=decodeEmbeddedChapters(meta.chapter_plans_b64)
      // The visible Markdown is authoritative. Encoded plans are an export
      // projection, never a way to undo an author's edit or restore a removed
      // chapter behind their back. Legacy linked collections still read files.
      const embeddedSource=encodedChapters.length>0||Array.isArray(card.chapters)&&card.chapters.length>0
      chapters=card.chapterIds?.length&&!embeddedSource?[]:bodyChapters
      if(embeddedSource){const start=content.search(/^##\s*第\d+章\s*[·.]?/m);unitSummary=start<0?content:content.slice(0,start).trim()}
      if(chapters.length){
        content=`${unitSummary??content.split(/\r?\n\r?\n(?=## 第\d+章 ·)/)[0]}\n\n${chapters.map(c=>`## 第${c.number}章 · ${c.title}\n\n${c.content}`).join('\n\n')}`
      } else if(card.chapterIds?.length){
        // Legacy collection cards keep their child IDs. They are read-only
        // compatibility data; new saves never create or update these children.
        const index=batch?.state??readIndex()
        const children=card.chapterIds.map(id=>index.cards.find(c=>c.id===id&&c.type==='chapter')).filter(Boolean).map(c=>projected(c,batch))
        content=`${unitSummary??content.split(/\r?\n\r?\n(?=## 第\d+章 ·)/)[0]}\n\n${children.map(c=>`## 第${c.number}章 · ${c.title}\n\n${c.content}`).join('\n\n')}`
        // Keep the legacy relationship represented by chapterIds only. The
        // `chapters` field is reserved for plans embedded in a collection file;
        // otherwise readers can mistake a projection of old child files for
        // a newly embedded P6 card and sever the compatibility graph.
        dependencies=children.map(c=>[c.id,c.version])
      }
    }
    const character = card.type === 'character' ? parseCharacter(content) : null
    if (character && (character.characterId !== card.characterId || character.volumeId !== card.volume || character.volumeCardId !== card.id)) throw Error(`角色原件身份与索引不一致：${card.sourcePath}`)
    let memoryFields={}
    if(card.type==='unit-memory'){
      const meta=parseFrontmatter(raw)
      const metaNumber=Number(meta.chapter??meta.chapter_number??meta.unit??meta.unit_number??meta.number)
      const metaId=meta.id??card.id,metaType=meta.type??card.type,metaVolume=meta.volume??card.volume
      if(metaId!==card.id||metaType!=='unit-memory'||metaVolume!==card.volume||metaNumber!==Number(card.number))throw Error(`单元记忆原件身份与索引不一致：${card.sourcePath}`)
      memoryFields={status:meta.memory_status??meta.status??card.status,sourceChapterIds:meta.source_chapter_ids??meta.sourceChapterIds??card.sourceChapterIds,sourceVersions:meta.source_versions??meta.sourceVersions??card.sourceVersions,
        createdAt:meta.created_at??meta.createdAt,updatedAt:meta.updated_at??meta.updatedAt,previousMemoryVersions:meta.previous_memory_versions??meta.previousMemoryVersions??[],contentLength:unitMemoryLength({...card,content})}
    }
    // P6 creates derived chapter associations on P5 units. They do not alter
    // the P5 plan itself and must not invalidate every earlier P6 unit.
    const {chapterIds:derivedChapterIds,...unitVersionFields}=card
    void derivedChapterIds
    const versionFields=card.type==='unit'?unitVersionFields:card
    const result={ ...card, ...memoryFields, ...(unitSummary!==undefined?{unitSummary}:{}), ...(card.type==='chapter-collection'?{chapters:chapters??[]}:{}), ...(character ? { character, characterId: character.characterId, title: character.state.name, status: character.status, availableFrom: character.effectiveFrom } : {}), content, version: sha256Text(`${raw}\n${canonicalJson({...versionFields,...(chapters?.length?{chapters}:{} )})}${dependencies.length?'\n'+canonicalJson(dependencies):''}`) }
    batch?.projectionCache?.set(card,result)
    return result
  }
  function currentIndex() {
    const state = readIndex()
    if (!state) { initialize(); return readIndex() }
    migrate(state)
    if (discover(state)) publish(state)
    return state
  }
  function read() {
    if (readScope?.project) return readScope.project
    const state = currentIndex(), projection = {state, projectionCache:new Map()}
    const project = {...state, cards:state.cards.map(card=>projected(card,projection))}
    if (readScope) readScope.project = project
    return project
  }
  function cards(filter = {}) {
    const matches = c => (!filter.type || c.type === filter.type) &&
      (!filter.volume || (c.type === 'character' ? c.volume === filter.volume : c.volume === filter.volume || c.volumes?.includes(filter.volume) || c.scope === 'global'))
    if (readScope) return read().cards.filter(matches)
    // Discover every identity, but open/parse only selected originals. Character
    // lookups must not repeatedly load all world/outline/chapter-plan bodies.
    const state = currentIndex(), projection = {state, projectionCache:new Map()}
    return state.cards.filter(matches).map(card=>projected(card,projection))
  }
  function uniqueCard(state, id) {
    const matches=state.cards.filter(c=>c.id===id)
    if(matches.length>1)throw Error('卡片标识重复，请先复核原件中的 id 与卡片索引；所有原件已保留')
    return matches[0]??null
  }
  function exclusiveSource(state, card) {
    // Resolve aliases before comparing: Windows case and slash spellings can name one file.
    const target=sourceKey(card.sourcePath)
    if(state.cards.some(c=>c!==card&&sourceKey(c.sourcePath)===target))throw Error('卡片原件存在多个索引，请先复核；所有原件已保留')
  }
  function getCard(id) {
    if (readScope) return uniqueCard(read(),id)
    const state = currentIndex(), card = uniqueCard(state,id)
    return card ? projected(card,{state,projectionCache:new Map()}) : null
  }
  function route(card) {
    const id = card.id.replace(/[^\w-]/g, '')
    if (card.type === 'world') return `story-bible/world/${id}.md`
    if (card.type === 'character') return `story-bible/characters/${card.volume}/${id}.md`
    if (card.type === 'unit-memory') return `memory/unit-cards/${card.volume}/${pad(card.number)}.md`
    if (card.scope === 'global') return `story-bible/project/${id}.md`
    const base = `story-bible/volumes/${card.volume}`
    if (card.type === 'volume-outline') return `${base}/卷纲.md`
    if (card.type === 'unit') return `${base}/单元/${pad(card.number)}.md`
    if (card.type === 'chapter') return `${base}/章节/${pad(Math.ceil(card.number / 15))}-${pad(card.number)}.md`
    return `${base}/${id}.md`
  }
  function saveCard(input, batch) {
    invalidateReadScope()
    const state = batch?.state ?? readIndex() ?? (initialize(), readIndex())
    // External copies must participate in identity checks even before the UI refreshes.
    discover(state)
    if (input.volume) volumeId(input.volume)
    for (const volume of input.volumes ?? []) volumeId(volume)
    if(input.availableFrom){volumeId(input.availableFrom.volume);if(!state.volumes.some(v=>v.id===input.availableFrom.volume)||!Number.isInteger(input.availableFrom.number)||input.availableFrom.number<1)throw Error('资料生效卷章无效')}
    const existing = uniqueCard(state,input.id)
    if(existing)exclusiveSource(state,existing)
    if(existing?.blueprintSlot&&input.blueprintSlot!==existing.blueprintSlot)throw Error('已有基础卡牌用途不能改变')
    if(input.blueprintSlot!==undefined){
      if(!blueprintForType(input.type)?.slots.some(s=>s.id===input.blueprintSlot)||input.scope!=='global'||input.volume||existing?.volume)throw Error('基础卡牌用途或全书范围无效')
      if(state.cards.some(c=>c.id!==existing?.id&&c.type===input.type&&c.scope==='global'&&c.blueprintSlot===input.blueprintSlot))throw Error('该用途已有全书卡牌，请更新已有卡牌')
    }
    if (input.type === 'character') {
      input = normalizeCharacterCard(input, existing ? projected(existing) : null, state.volumes)
      if (state.cards.some(c => c.type === 'character' && c.id !== input.id && c.characterId === input.characterId && c.volume === input.volume)) throw Error('该人物在本卷已有角色卡，请编辑现有卡片')
      if (existing?.characterId && input.characterId !== existing.characterId) throw Error('角色身份不能改变')
    }
    if (existing && existing.type !== input.type) throw Error('已有卡片类型不能改变')
    if(existing&&['chapter','unit','chapter-collection'].includes(existing.type)&&input.number!==existing.number)throw Error('已有章节或单元编号不能改变，请编辑对应编号的卡片以保留稳定身份')
    if(input.type==='chapter-collection'&&input.number!==undefined&&state.cards.some(c=>c.type===input.type&&c.volume===input.volume&&c.number===input.number&&c.id!==existing?.id))throw Error('本单元已有章节卡，请更新已有卡片')
    if (!input.title?.trim() || typeof input.content !== 'string') throw Error('卡片需要名称与文字内容')
    if (['chapter', 'unit'].includes(input.type) && (!Number.isInteger(input.number) || input.number < 1)) throw Error('章节或单元编号须为正整数')
    if(['chapter','unit','chapter-collection','volume-outline','unit-memory'].includes(input.type)&&input.scope==='global')throw Error('卷章计划需要归属具体卷')
    if(input.type==='unit-memory') {
      if(!Number.isInteger(input.number)||input.number<1||input.number*15>(state.volumes.find(v=>v.id===input.volume)?.chapterCount??0))throw Error('单元记忆编号超过本卷范围')
      if(!input.content.trim()||!['formal','draft','needs-review'].includes(input.status)||unitMemoryLength(input)>1000)throw Error('单元记忆实际注入内容必须非空且不超过1000字，并具备有效状态')
      if(!Array.isArray(input.sourceChapterIds)||input.sourceChapterIds.length!==15||new Set(input.sourceChapterIds).size!==15||input.sourceChapterIds.some(id=>typeof input.sourceVersions?.[id]!=='string'))throw Error('单元记忆需要15章的来源版本')
      if(state.cards.some(c=>c.type==='unit-memory'&&c.volume===input.volume&&c.number===input.number&&c.id!==existing?.id))throw Error('该单元已有记忆卡，请更新已有卡片')
    }
    if(['chapter','unit'].includes(input.type)||input.type==='chapter-collection'&&(input.number!==undefined||input.unitSummary!==undefined)){const config=state.volumes.find(v=>v.id===input.volume);if(!config||!Number.isInteger(input.number)||input.number<1||input.number>(input.type==='chapter'?config.chapterCount:Math.ceil(config.chapterCount/15)))throw Error('卡片编号超过本卷范围')}
    if(input.type==='chapter-collection') {
      const config=state.volumes.find(v=>v.id===input.volume),start=(Number(input.number)-1)*15+1
      const embedded=Array.isArray(input.chapters)?input.chapters:null
      if(embedded) {
        if(embedded.length!==15)throw Error('单元章节卡必须嵌入完整15章，不能保存部分章节计划')
        const seen=new Set()
        for(const chapter of embedded) {
          if(!Number.isInteger(chapter?.number)||chapter.number<start||chapter.number>start+14||seen.has(chapter.number)||typeof chapter.title!=='string'||!chapter.title.trim()||typeof chapter.content!=='string'||!chapter.content.trim())throw Error('单元章节卡的15章编号必须连续且每章都有标题和具体设定')
          seen.add(chapter.number)
        }
        if(seen.size!==15)throw Error('单元章节卡的15章编号必须连续且每章都有标题和具体设定')
      } else if(!Array.isArray(input.chapterIds)||input.chapterIds.length!==15) {
        // A collection without embedded plans is only valid when it is an
        // untouched legacy card. New cards must never become empty parents.
        const existing=uniqueCard(state,input.id)
        if(!existing||!Array.isArray(existing.chapterIds)||existing.chapterIds.length!==15)throw Error('新建单元章节卡必须包含完整15章的嵌入式章节计划')
      }
      if(!config)throw Error('卷不存在')
    }
    if (input.sourcePath && (!existing || input.sourcePath !== existing.sourcePath)) throw Error('卡片来源路径不能由调用方指定')
    if (existing && projected(existing).version !== input.expectedVersion) throw Error('卡片版本冲突，请重新读取')
    const { content, expectedVersion, version, missing, character, snapshots, snapshotDescriptors, needsReview, dependencyIssues, ...fields } = input
    void expectedVersion; void version; void missing
    const card = JSON.parse(JSON.stringify({ ...fields, id: existing?.id ?? input.id ?? `card-${randomUUID()}`,
      volume: existing?.volume ?? input.volume, scope: input.scope ?? (input.volume ? 'volume' : 'global'),
      volumes: input.volumes ?? existing?.volumes ?? (input.volume ? [input.volume] : []) }))
    if (card.blueprintSlot) {
      const schemaVersion = Number(card.blueprintSchemaVersion ?? existing?.blueprintSchemaVersion ?? 1)
      if (schemaVersion >= 2) {
        const metadata = metadataForBlueprint(card.blueprintSlot, {
          status: card.blueprintStatus ?? card.status,
          authority: card.blueprintAuthority,
          revision: card.blueprintRevision,
          dependsOn: card.blueprintDependsOn,
          decisionRefs: card.blueprintDecisionRefs,
          impactNotes: card.blueprintImpactNotes
        })
        validateBlueprintBody(card.blueprintSlot, content, { schemaVersion, status: metadata.status })
        Object.assign(card, {
          blueprintSchemaVersion: metadata.schemaVersion,
          blueprintScope: metadata.scope,
          blueprintStatus: metadata.status,
          blueprintAuthority: metadata.authority,
          blueprintRevision: metadata.revision,
          blueprintDependsOn: metadata.dependsOn,
          blueprintDecisionRefs: metadata.decisionRefs,
          blueprintImpactNotes: metadata.impactNotes,
          blueprintMinChars: metadata.minChars
        })
      }
    }
    // A legacy collection may arrive from the editor with both its old child
    // association and the newly edited embedded plans. Once embedded plans
    // exist, the collection is self-contained; retaining chapterIds would
    // make readers disagree about the authoritative source and would keep the
    // old child graph alive in new data.
    if(card.type==='chapter-collection'&&Array.isArray(card.chapters)&&card.chapters.length)delete card.chapterIds
    if (card.type === 'character' && !card.volume) throw Error('角色需要归属卷')
    if (card.scope !== 'global') volumeId(card.volume)
    card.sourcePath = existing?.sourcePath ?? route(card)
    if (card.type === 'world' && card.parentId) {
      let parent = state.cards.find(c => c.id === card.parentId)
      if (!parent || parent.type !== 'world') throw Error('世界树父节点不存在，请先采纳父节点')
      const visited = new Set([card.id])
      while (parent) {
        if (visited.has(parent.id)) throw Error('世界树父节点存在循环')
        visited.add(parent.id); parent = state.cards.find(c => c.id === parent.parentId)
      }
    }
    const absolute = path(card.sourcePath, 'write')
    if (!existing && existsSync(absolute)) throw Error('来源路径已存在，请先刷新卡片索引')
    let block = existing ? splitDocument(readFileSync(absolute, 'utf8')).block :
      `---\nid: ${card.id}\ntype: ${card.type}\ntitle: ${JSON.stringify(card.title)}\nvolume: ${card.volume ?? 'global'}\nchapter: ${card.number ?? ''}\n---`
    if (existing && existing.title !== card.title) block = updateCardTitle(block, card.title)
    if(card.blueprintSlot)block=updateBlueprintSlot(block,card)
    let memoryBackup
    if(card.type==='unit-memory'&&existing){
      const previous=projected(existing),backupPath=`.novel-workshop/workflow-v2/unit-memory-history/${sha256Text(card.id).slice(0,32)}/${previous.version}.md`
      memoryBackup={path:backupPath,text:readFileSync(path(existing.sourcePath),'utf8')}
      card.previousMemoryVersions=[...(existing.previousMemoryVersions??[]),{version:previous.version,sourcePath:backupPath}]
    }
    if(card.type==='unit-memory') {
      card.previousMemoryVersions??=[]
      card.contentLength=unitMemoryLength({...card,content})
      for(const [key,value] of Object.entries({memory_status:card.status,source_chapter_ids:card.sourceChapterIds,source_versions:card.sourceVersions,created_at:card.createdAt,updated_at:card.updatedAt,previous_memory_versions:card.previousMemoryVersions??[]})) {
        const line=`${key}: ${JSON.stringify(value??null)}`,pattern=new RegExp(`^${key}\\s*:[^\\r\\n]*`,'m')
        block=pattern.test(block)?block.replace(pattern,()=>line):block.replace(/(\r?\n)---[ \t]*\r?$/,(_,newline)=>`${newline}${line}${newline}---`)
      }
    }
    let bodyText=String(content??'')
    if(card.type==='chapter-collection'&&(typeof card.unitSummary==='string'||Array.isArray(card.chapters))){
      const metadata={unit_summary:card.unitSummary??content}
      if(Array.isArray(card.chapters)&&card.chapters.length){
        metadata.chapter_plans_b64=encodeEmbeddedChapters(card.chapters)
        // A legacy collection edited into the new format must not rediscover
        // its old child links when the manifest is rebuilt from Markdown.
        block=block.replace(/^chapter_ids\s*:[^\r\n]*(?:\r?\n|$)/gm,'')
      }
      else if(Array.isArray(card.chapterIds))metadata.chapter_ids=card.chapterIds
      for(const [key,value] of Object.entries(metadata)){
        const line=`${key}: ${JSON.stringify(value)}`,pattern=new RegExp(`^${key}\\s*:[^\\r\\n]*`,'m')
        block=pattern.test(block)?block.replace(pattern,()=>line):block.replace(/(\r?\n)---[ \t]*\r?$/,(_,newline)=>`${newline}${line}${newline}---`)
      }
      if(!batch)bodyText=`${metadata.unit_summary}\n\n${Array.isArray(card.chapters)&&card.chapters.length
        ?card.chapters.map(c=>`## 第${c.number}章 · ${c.title}\n\n${c.content}`).join('\n\n')
        :(card.chapterIds??[]).map(id=>uniqueCard(state,id)).filter(c=>c?.type==='chapter').map(projected).map(c=>`## 第${c.number}章 · ${c.title}\n\n${c.content}`).join('\n\n')}`
    }
    const raw = `${block ? block + '\n' : ''}${bodyText}`
    if (existing) state.cards[state.cards.indexOf(existing)] = card; else state.cards.push(card)
    if (card.type === 'character') {
      const snapshotId = characterHash(character)
      card.snapshots = [...new Set([...(existing?.snapshots ?? []), snapshotId])]
      card.snapshotDescriptors=[...(existing?.snapshotDescriptors??[]).filter(s=>s.id!==snapshotId),{id:snapshotId,status:character.status,effectiveFrom:character.effectiveFrom}]
      const identityPath = `story-bible/characters/_identities/${card.characterId}.md`
      const snapshotPath = `.novel-workshop/characters-v3/snapshots/${snapshotId}.json`
      const targets = [{ path: card.sourcePath, text: raw }]
      if (!existsSync(path(identityPath))) targets.push({ path: identityPath, text: `---\nid: ${card.characterId}\ntype: character-identity\n---\n# ${card.title}\n\n全书人物身份；各卷状态以对应卷卡为准。\n` })
      if (!existsSync(path(snapshotPath))) targets.push({ path: snapshotPath, text: JSON.stringify(character, null, 2) + '\n' })
      targets.push({ path: manifestPath, text: JSON.stringify(state, null, 2) + '\n' })
      characterWrites.commit(targets)
    } else if(card.type==='unit-memory') {
      characterWrites.commit([...(memoryBackup&&!existsSync(path(memoryBackup.path))?[memoryBackup]:[]),{path:card.sourcePath,text:raw},{path:manifestPath,text:JSON.stringify(state,null,2)+'\n'}])
    } else if(batch) batch.targets.push({path:card.sourcePath,text:raw})
    else { writeTextAtomic(absolute, raw); publish(state) }
    return batch ? card : projected(card)
  }
  function saveChapterCollection(input, baseline = {}) {
    invalidateReadScope()
    const state = readIndex(); discover(state)
    const count=state.volumes.find(v=>v.id===input.volume)?.chapterCount
    if(!Array.isArray(input.chapters)||input.chapters.length!==15||input.number*15>count)throw Error('单元章节卡必须完整覆盖本卷15章')
    const sorted=[...input.chapters].sort((a,b)=>a.number-b.number)
    for(let i=0;i<15;i++){
      const chapter=sorted[i],number=(input.number-1)*15+i+1
      if(chapter.number!==number||!chapter.title?.trim()||!chapter.content?.trim())throw Error('单元章节编号不连续或内容为空')
    }
    const existing=state.cards.find(c=>c.type==='chapter-collection'&&c.volume===input.volume&&c.number===input.number)
    if(existing&&projected(existing).version!==baseline[existing.id])throw Error(`第${input.number}单元章节卡已变化，请重新生成或复核后恢复`)
    const {chapters,chapterIds:legacyChapterIds,...collection}=input
    if(collection.preparationDependencies)collection.preparationDependencies=Object.fromEntries(Object.entries(collection.preparationDependencies).map(([id,version])=>{
      return [id,version]
    }))
    const card=saveCard({...collection,chapters:sorted,id:existing?.id??input.id,type:'chapter-collection',volume:input.volume,scope:'volume',
      unitSummary:input.unitSummary??input.content,expectedVersion:existing?baseline[existing.id]:undefined})
    // Deliberately do not create chapter cards or mutate the P5 unit card.
    return getCard(card.id)
  }
  function previewDeleteCard({cardId}) {
    invalidateReadScope()
    const state=read(),rootCard=state.cards.find(card=>card.id===cardId)
    if(!rootCard)throw Error('卡片已不存在，请刷新后查看')
    const ids=new Set([cardId]);let changed=true
    while(changed){changed=false;for(const card of state.cards)if(card.parentId&&ids.has(card.parentId)&&!ids.has(card.id)){ids.add(card.id);changed=true}}
    const cards=state.cards.filter(card=>ids.has(card.id))
    return {cardId,title:rootCard.title,type:rootCard.type,cards:cards.map(({id,title,type,version,sourcePath,characterId,volume,number,sourceVersions})=>({id,title,type,version,sourcePath,characterId,volume,number,sourceVersions})),expectedVersions:Object.fromEntries(cards.map(card=>[card.id,card.version??null]))}
  }
  function deleteCard({cardId,expectedVersion,expectedVersions,allowDescendants=false,noBackup=false}) {
    const plan=previewDeleteCard({cardId}),state=read(),ids=new Set(plan.cards.map(card=>card.id))
    if((plan.expectedVersions[cardId]??null)!==(expectedVersion??null))throw Error('卡片版本冲突，请重新确认删除')
    if(plan.cards.length>1&&!allowDescendants)throw Error('卡片仍有子节点，请先调整关联')
    if(expectedVersions&&canonicalJson(expectedVersions)!==canonicalJson(plan.expectedVersions)||plan.cards.length>1&&!expectedVersions)throw Error('下属卡片已变化，请重新确认删除')
    const targets=[]
    for(const item of plan.cards){
      const card=state.cards.find(card=>card.id===item.id)
      if(!['direction','story','setting','plot-material','volume-outline','unit','chapter','chapter-collection','character','world','unit-memory'].includes(card.type))throw Error('该卡片类型不支持删除')
      const source=resolveProjectPathWithin(root,card.sourcePath,'read')
      if(!source.ok)throw Error(`路径无效：${source.reason}`)
      const relative=source.relative.toLowerCase()
      if(card.type==='unit-memory'?!relative.startsWith('memory/unit-cards/'):!relative.startsWith('story-bible/'))throw Error('卡片原件不在所属资料目录中')
      exclusiveSource(state,card)
      const absolute=path(card.sourcePath)
      targets.push({path:card.sourcePath,remove:true,expectedHash:existsSync(absolute)?sha256Text(readFileSync(absolute,'utf8')):null})
    }
    const index=readIndex(),originalIndex=readFileSync(path(manifestPath),'utf8')
    index.cards=index.cards.filter(card=>!ids.has(card.id)).map(card=>card.chapterIds?.some(id=>ids.has(id))?{...card,chapterIds:card.chapterIds.filter(id=>!ids.has(id))}:card)
    for(const card of plan.cards){
      if(card.type==='character'&&card.characterId&&!index.cards.some(item=>item.characterId===card.characterId)){
        const identity=`story-bible/characters/_identities/${card.characterId}.md`
        if(existsSync(path(identity)))targets.push({path:identity,remove:true})
      }
      if(card.type==='unit-memory'){
        const history=`.novel-workshop/workflow-v2/unit-memory-history/${sha256Text(card.id).slice(0,32)}`
        if(existsSync(path(history)))for(const file of readdirSync(path(history),{withFileTypes:true}))if(file.isFile())targets.push({path:`${history}/${file.name}`,remove:true})
      }
    }
    let backupPath
    if(!noBackup){backupPath=`.novel-workshop/workflow-v2/deleted-cards/${randomUUID()}.json`;targets.push({path:backupPath,text:JSON.stringify({deletedAt:new Date().toISOString(),card:state.cards.find(card=>card.id===cardId),raw:existsSync(path(plan.cards.find(card=>card.id===cardId).sourcePath))?readFileSync(path(plan.cards.find(card=>card.id===cardId).sourcePath),'utf8'):null,references:state.cards.filter(card=>card.chapterIds?.includes(cardId)),cards:plan.cards.map(card=>({...card,raw:existsSync(path(card.sourcePath))?readFileSync(path(card.sourcePath),'utf8'):null})),originalIndex},null,2)+'\n'})}
    targets.push({path:manifestPath,text:JSON.stringify(index,null,2)+'\n',expectedHash:sha256Text(originalIndex)})
    targets.push(...deletedCardLinkWrites(root,plan.cards))
    characterWrites.commit(targets)
    return {cardId,deletedIds:[...ids],...(backupPath?{backupPath}:{})}
  }
  /** Acknowledgment changes preparation metadata only; Markdown originals are untouched. */
  function reviewPreparationCards({updates,expectedVersions,volume,phase,expectedInputHash}) {
    invalidateReadScope()
    characterWrites.recover()
    const original=readFileSync(path(manifestPath),'utf8'),state=JSON.parse(original)
    discover(state)
    const projection={state,projectionCache:new Map()},project={...state,cards:state.cards.map(c=>projected(c,projection))}
    if(preparationInputHash(project,volume,phase)!==expectedInputHash)throw workflowError('STALE_SOURCE','上游资料已变化，请重新查看后确认')
    for(const [id,version]of Object.entries(expectedVersions)) {
      const card=uniqueCard(state,id)
      if(!card||projected(card,projection).version!==version)throw workflowError('STALE_SOURCE','待复核卡片或子卡已变化，请刷新后重新确认')
    }
    const revisions=new Map()
    for(const update of updates) {
      const card=uniqueCard(state,update.id)
      if(!card||!Object.hasOwn(expectedVersions,card.id))throw workflowError('STALE_SOURCE','复核目标不在本次已确认资料中')
      exclusiveSource(state,card);revisions.set(card.id,update)
      if(card.type==='chapter-collection') {
        const start=(card.number-1)*15+1
        const current=projected(card,projection)
        const embedded=Array.isArray(current.chapters)&&current.chapters.length
          ?current.chapters
          :(card.chapterIds??[]).map(id=>uniqueCard(state,id)).filter(Boolean).map(c=>projected(c,projection))
        if(embedded.length!==15||new Set(embedded.map(c=>c?.number)).size!==15||Array.from({length:15},(_,i)=>embedded.some(c=>c?.number===start+i&&c.title?.trim()&&c.content?.trim())).some(valid=>!valid))throw workflowError('CHAPTER_COLLECTION_INCOMPLETE','章节集合未完整覆盖15章，请恢复或编辑集合卡内部的章节计划后再复核')
      }
    }
    for(const [id,update]of revisions) {
      const card=uniqueCard(state,id)
      card.preparationVolume=update.preparationVolume
      card.preparationDependencies=update.preparationDependencies
      delete card.needsReview
      if(card.type!=='character'&&card.status==='needs-review')card.status='formal'
    }
    characterWrites.commit([{path:manifestPath,text:JSON.stringify(state,null,2)+'\n',expectedHash:sha256Text(original)}])
    return read()
  }
  function catalogue(volume) {
    volumeId(volume)
    return catalogueFromState(read(),volume)
  }
  function catalogueFromState(state,volume) {
    const config = state.volumes.find(v => v.id === volume)
    if (!config) throw Error('卷不存在')
    const collections=state.cards.filter(c=>c.type==='chapter-collection'&&c.volume===volume)
    const embedded=new Map(collections.flatMap(collection=>(collection.chapters??[]).map(chapter=>[chapter.number,{...chapter,
      id:`${collection.id}-chapter-${chapter.number}`,type:'chapter',volume,number:chapter.number,virtual:true,collectionId:collection.id}])))
    const legacy=new Map(collections.filter(collection=>!collection.chapters?.length).flatMap(collection=>(collection.chapterIds??[]).map(id=>{
      const child=state.cards.find(card=>card.id===id&&card.type==='chapter'&&card.volume===volume)
      return child?[child.number,{...projected(child),collectionId:collection.id}]:[]
    })))
    const legacyChapters=new Map(state.cards.filter(card=>card.type==='chapter'&&card.volume===volume).map(card=>[card.number,card]))
    return { volume: config, chapters: Array.from({ length: config.chapterCount }, (_, i) =>
      embedded.get(i+1) ??
      legacy.get(i+1) ?? legacyChapters.get(i+1) ??
      { id: chapterIdentity(volume, i + 1), type: 'chapter', volume, number: i + 1, title: `第${i + 1}章`, content: '', virtual: true }) }
  }
  function ensureUnits(volume) {
    invalidateReadScope()
    volumeId(volume)
    const state=read(),chapters=catalogueFromState(state,volume).chapters,units=[]
    const unitCards=state.cards.filter(c=>c.type==='unit'&&c.volume===volume)
    const collections=state.cards.filter(c=>c.type==='chapter-collection'&&c.volume===volume)
    for (let start = 0; start < chapters.length; start += 15) {
      const unitNumber = start / 15 + 1
      // This is a catalogue projection only. It must not create empty P5/P6
      // cards: formal cards are created only after their candidates are saved.
      const unit = unitCards.find(c => c.number === unitNumber)
      const collection = collections.find(c => c.number === unitNumber)
      const unitId = unit?.id ?? `${volume}-unit-${pad(unitNumber)}`
      const unitProjection={ ...(unit ?? { id:unitId,type:'unit',volume,number:unitNumber,title:`单元${unitNumber}`,content:'',virtual:true }),
        chapterCollectionId:collection?.id ?? `${unitId}-chapters`,
        virtualCollection:!collection }
      if(collection?.chapters?.length) {
        // New collections own their chapter plans. Expose those plans directly
        // as runtime projections; do not manufacture child-card identities.
        unitProjection.chapters=chapters.slice(start,start+15).map(chapter=>({number:chapter.number,title:chapter.title,content:chapter.content,
          id:chapter.id,type:'chapter',volume,virtual:true,collectionId:collection.id}))
      } else if(collection?.chapterIds?.length) {
        // Read-only compatibility for pre-embedding collections. These IDs
        // refer to real legacy files and remain available only on that path.
        unitProjection.chapterIds=[...collection.chapterIds]
      } else {
        // Unplanned units are catalogue ranges, not saved chapter cards.
        unitProjection.chapters=chapters.slice(start,start+15).map(chapter=>({...chapter}))
      }
      units.push(unitProjection)
    }
    return { units }
  }
  function configure(options, lock = false) {
    invalidateReadScope()
    const state = readIndex() ?? (initialize(), readIndex())
    migrate(state)
    if(state.scale?.locked)throw workflowError('SCALE_LOCKED','作品规模已锁定，不能修改卷数和每卷章数')
    discover(state)
    if (options.volumeCount !== undefined) {
      const count = Number(options.volumeCount)
      if (!Number.isInteger(count) || count < 1 || count > 99) throw Error('卷数须为1–99')
      if (count < state.volumes.length && state.cards.some(c => [c.volume,...(c.volumes??[]),...Object.keys(c.volumePlans??{}),c.availableFrom?.volume].some(v=>v&&Number(v.split('-')[1])>count))) throw Error('已有卡片或关联的卷不能隐藏，请先迁移')
      state.volumes = Array.from({ length: count }, (_, i) => state.volumes[i] ?? { id: `volume-${pad(i + 1)}`, title: `第${i + 1}卷`, chapterCount: state.volumes[0]?.chapterCount??120 })
    }
    if(options.volumes!==undefined&&(!Array.isArray(options.volumes)||new Set(options.volumes.map(v=>v.id)).size!==options.volumes.length))throw Error('逐卷规模配置无效')
    for(const item of options.volumes??[])if(!state.volumes.some(v=>v.id===item.id))throw Error('卷不存在')
    const targets=options.volumes?.length?options.volumes.map(item=>state.volumes.find(v=>v.id===item.id)):options.allChapterCount!==undefined?state.volumes:options.volume&&options.chapterCount!==undefined?[state.volumes.find(v=>v.id===volumeId(options.volume))]:[]
    for(const volume of targets) {
      const count = normalizeChapterCount(options.volumes?.find(v=>v.id===volume?.id)?.chapterCount??options.allChapterCount??options.chapterCount)
      if (!volume) throw Error('卷不存在')
      if(count<volume.chapterCount)for(const entry of state.cards){
        const card=projected(entry),points=[card.availableFrom,card.character?.effectiveFrom,card.character?.asOf]
        if(card.type==='character')for(const id of card.snapshots??[]){
          const file=path(`.novel-workshop/characters-v3/snapshots/${id}.json`)
          if(!existsSync(file))throw Error('角色历史快照缺失，请先恢复原件')
          const snapshot=JSON.parse(readFileSync(file,'utf8'))
          if(characterHash(snapshot)!==id)throw Error('角色历史快照已变化，请先恢复原件')
          points.push(snapshot.effectiveFrom,snapshot.asOf)
        }
        if(points.some(p=>p?.volume===volume.id&&p.number>count))throw Error(`资料“${card.title}”的生效或状态依据章节超出新范围，请先复核资料及角色历史`)
      }
      if (state.cards.some(c => c.volume === volume.id && ['chapter','unit','chapter-collection'].includes(c.type) && c.number > (c.type==='chapter'?count:Math.ceil(count/15))&&projected(c).content.trim())) throw Error('已有章节或单元计划不能隐藏')
      volume.chapterCount = count
    }
    if(lock){
      if(state.volumes.some(v=>!Number.isInteger(v.chapterCount)||v.chapterCount<15||v.chapterCount>1995||v.chapterCount%15))throw workflowError('SCALE_INVALID','每卷章节数必须是15的倍数')
      state.scale={locked:true,lockedAt:new Date().toISOString(),volumeCount:state.volumes.length,origin:state.scaleMigration?'migration':'creation',
        volumes:state.volumes.map(v=>({id:v.id,chapterCount:v.chapterCount,units:v.chapterCount/15}))}
      if(state.scaleMigration)state.scaleMigration={...state.scaleMigration,status:'complete',issues:[]}
    }
    publish(state); return read()
  }
  function confirmScale(options = {}) {
    return configure(options,true)
  }
  function completePhase({volume,phase,receipt}) {
    invalidateReadScope()
    const state=readIndex();migrate(state)
    state.phaseCompletions??={};state.phaseCompletions[`${volumeId(volume)}:${phase}`]=receipt
    publish(state);return read()
  }
  // Chapter bounds are manifest metadata. Recover pending transactions first,
  // but do not open every card or rescan the story-bible on a chapter click.
  function volumeInfo(id) {
    const state = readScope?.project ?? readIndex()
    return state?.volumes.find(volume => volume.id === id)
  }
  return { initialize, read, volumeInfo, withReadSnapshot, cards, getCard, saveCard, saveChapterCollection, reviewPreparationCards, previewDeleteCard, deleteCard, catalogue, ensureUnits, configure, confirmScale, completePhase, path, recover:characterWrites.recover }
}
