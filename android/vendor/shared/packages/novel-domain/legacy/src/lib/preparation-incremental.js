// Names identify existing entries only inside this generation scope. Character
// identities in other volumes remain eligible for a new volume snapshot.
import {sha256Text} from './hashing.js'
const entryBody=value=>String(value??'').normalize('NFKC').replace(/^\s*#{1,6}\s+[^\r\n]*(?:\r?\n|$)/,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
export function entryContentSignature(content){const body=entryBody(content);return body.length>=80?sha256Text(body):null}
export const entryName = value => String(value ?? '').normalize('NFKC').trim().toLocaleLowerCase().replace(/\s+/g, ' ')
export function entryNames(card) {
  const state = card.character?.state ?? card.characterState ?? card.state
  return [card.title, state?.name, ...(Array.isArray(state?.aliases)?state.aliases:[])].filter(value => typeof value === 'string' && value.trim()).map(entryName)
}
export function duplicateEntry(card, entries) {
  const names = entryNames(card)
  const signature=entryContentSignature(card.content)
  return entries.find(existing => entryNames(existing).some(name => names.includes(name))||
    // Different people may share a description template; do not merge their identities.
    (card.type==='world'&&signature&&(existing.contentSignature??entryContentSignature(existing.content))===signature))
}
