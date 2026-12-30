import { canonicalJson } from '../lib/json.js'
import { sha256Text } from '../lib/hashing.js'

import {CHARACTER_FIELDS} from '../../../novel-contracts/character-fields.mjs'
export {CHARACTER_FIELDS}
const arrays = new Set(['aliases', 'abilities', 'resources', 'relationships', 'knowledge'])
const object = value => value && typeof value === 'object' && !Array.isArray(value)
export const volumeOrder = id => Number(String(id).split('-')[1])
export const beforePoint = (a, b) => volumeOrder(a.volume) < volumeOrder(b.volume) || a.volume === b.volume && a.number < b.number
export const characterPresentAt = (lifecycle, point) => [...(lifecycle?.absences??[]),lifecycle].every(period =>
  !period?.exitAt || !beforePoint(period.exitAt, point) || !!period.returnAt && !beforePoint(point, period.returnAt))
export const characterLifecycleNeedsReviewAt = (lifecycle, point) => [...(lifecycle?.absences??[]),lifecycle].some(period =>
  period?.exitNeedsReview && beforePoint(period.exitAt,point) && (!period.returnAt || beforePoint(point,period.returnAt)))
export const pointKey = p => `${p.volume}:${p.number}`
export function validatePoint(point, volumes, allowZero = false) {
  if (!object(point) || !volumes.some(v => v.id === point.volume) || !Number.isInteger(point.number) || point.number < (allowZero ? 0 : 1) || point.number > volumes.find(v => v.id === point.volume).chapterCount) throw Error('角色状态时间点无效')
  return { volume: point.volume, number: point.number }
}
export function characterState(input = {}, title = '', legacy = '', allowEmptyName = false) {
  if (!object(input)) throw Error('角色资料必须是对象')
  const state = {}
  for (const key of CHARACTER_FIELDS) {
    const value = input[key] ?? (key === 'name' ? title : key === 'pastEvents' ? legacy : arrays.has(key) ? [] : key === 'customFields' ? {} : '')
    if (arrays.has(key)) {
      if (!Array.isArray(value) || value.length > 200) throw Error(`角色字段 ${key} 必须为数组`)
      state[key] = value.map(entry => {
        if (key === 'relationships') {
          if (!object(entry) || typeof entry.description !== 'string') throw Error('关系需要对象和描述')
          if (entry.targetCharacterId && !/^char-[\w-]+$/.test(entry.targetCharacterId)) throw Error('关系人物标识无效')
          return { targetCharacterId: entry.targetCharacterId || null, description: entry.description.slice(0, 10000) }
        }
        if (typeof entry !== 'string') throw Error(`角色字段 ${key} 条目必须是文字`)
        return entry.slice(0, 10000)
      })
    } else if (key === 'customFields') {
      if (!object(value) || Object.keys(value).length > 100 || Object.values(value).some(v => typeof v !== 'string')) throw Error('自定义资料需要文字键值')
      state[key] = JSON.parse(JSON.stringify(value))
    } else {
      if (typeof value !== 'string' || value.length > 60000) throw Error(`角色字段 ${key} 必须为文字，且不超过60000字符`)
      state[key] = value
    }
  }
  if (!state.name.trim() && !allowEmptyName) throw Error('角色姓名不能为空')
  state.name = state.name.trim()
  return state
}
/** Compatibility at the model boundary only; persisted/editor state stays strict. */
export function modelCharacterStateInput(input, {identities=[]}={}) {
  if (!object(input)) return input
  const result={...input}
  if(Array.isArray(input.pastEvents)){
    const events=input.pastEvents
    if(events.length>200||events.some(event=>typeof event!=='string')||events.join('\n').length>60000)throw Error('角色字段 pastEvents 经历列表必须为纯文字，且合并后不超过60000字符')
    result.pastEvents=events.join('\n')
  }
  if(Array.isArray(input.relationships))result.relationships=input.relationships.map(relation=>{
    if(!object(relation)||typeof relation.description!=='string')throw Error('关系需要对象和描述')
    const target=relation.targetCharacterId
    if(!target||typeof target==='string'&&/^char-[\w-]+$/.test(target))return relation
    if(typeof target!=='string'||!target.trim()||target.length>1000)throw Error('关系人物标识无效')
    const name=target.trim(),matches=identities.filter(identity=>/^char-[\w-]+$/.test(identity.id)&&[identity.name,...(Array.isArray(identity.aliases)?identity.aliases:[])].includes(name))
    if(matches.length===1)return {...relation,targetCharacterId:matches[0].id}
    // New batch characters have no durable identity yet. Keep the named relation
    // as author-readable information until the author explicitly links it.
    return {...relation,targetCharacterId:null,description:relation.description.includes(name)?relation.description:`${name}：${relation.description}`}
  })
  return result
}
export function parseCharacter(content) {
  const match = /<!-- novel-character-v3 -->\s*```json[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*(?=\r?\n|$)/.exec(content)
  if (!match) return null
  const value = JSON.parse(match[1])
  if (value.schemaVersion !== 3 || !object(value.state)) throw Error('角色资料结构版本无效')
  value.state = characterState(value.state)
  const tail=content.slice(match.index+match[0].length)
  const notes=/<!-- author-notes -->\r?\n([\s\S]*)/.exec(tail)
  if(notes)value.authorNotes={...value.authorNotes,notes:notes[1]}
  return value
}
export function renderCharacter(value) {
  return `<!-- novel-character-v3 -->\n\`\`\`json\n${JSON.stringify({...value,authorNotes:{...value.authorNotes,notes:''}}, null, 2)}\n\`\`\`\n\n<!-- author-notes -->\n${value.authorNotes?.notes || ''}`
}
export function characterText(card, { planning = false } = {}) {
  const data = card.character ?? parseCharacter(card.content || '')
  if (!data) return card.content || ''
  // Frozen previews are persisted with sorted object keys. Render structured
  // fields canonically too: relationship/custom-field insertion order must not
  // change the prompt or its fingerprint after the snapshot is reloaded.
  const lines = CHARACTER_FIELDS.map(key => [key, data.state[key]]).filter(([,v]) => typeof v === 'string' ? v.trim() : Object.keys(v || {}).length).map(([key,value]) => `${key}: ${typeof value === 'string' ? value : canonicalJson(value)}`)
  return `人物标识: ${data.characterId}\n状态时间点: ${pointKey(data.asOf)}\n${lines.join('\n')}${planning ? `\n本卷计划（尚未发生）: ${data.plan || ''}\n作者备注: ${canonicalJson(data.authorNotes || {})}` : ''}`
}
