import { characterPresentAt, characterLifecycleNeedsReviewAt, volumeOrder } from './character-schema.js'

/** Compare saved volume profiles with the author's cast at the volume boundary. */
export function characterVolumeCoverage(project, runtime, volume) {
  const workspace = runtime.characterWorkflow ?? {}
  const cards = project.cards.filter(card => card.type === 'character' && card.characterId)
  const reviewed = new Map((workspace.characterCards ?? []).map(card => [card.id, card]))
  const own = cards.filter(card => card.volume === volume)
  const excluded = new Set(workspace.casts?.[volume]?.excluded ?? own.filter(card => card.character?.presence === 'offstage').map(card => card.characterId))
  const earlier = cards.filter(card => volumeOrder(card.volume) < volumeOrder(volume))
  const inherited = new Set(earlier.map(card => card.characterId))
  const point = {volume, number:1}, roster = workspace.roster ?? {}
  const identities = new Map()
  // Prefer the most recent saved name, keeping identity stable across renames.
  for (const card of [...earlier, ...own].sort((a,b) => volumeOrder(a.volume)-volumeOrder(b.volume))) identities.set(card.characterId,card.title)
  const required = [], issues = []
  for (const [characterId,title] of identities) {
    if (excluded.has(characterId)) continue
    if (characterLifecycleNeedsReviewAt(roster[characterId],point)) {
      issues.push({code:'CHARACTER_LIFECYCLE_STALE',characterId,title})
      continue
    }
    if (!characterPresentAt(roster[characterId],point)) continue
    required.push({characterId,title,inherited:inherited.has(characterId)})
    const matches = own.filter(card => card.characterId === characterId)
    if (!matches.length) {issues.push({code:'CHARACTER_CARD_MISSING',characterId,title});continue}
    if (matches.length !== 1) {issues.push({code:'CHARACTER_CARD_DUPLICATE',characterId,title,cardIds:matches.map(card => card.id)});continue}
    const card = matches[0], actual = reviewed.get(card.id) ?? card
    if (card.missing || card.virtual || !card.version || !card.content?.trim() || card.status === 'draft' || card.character?.status !== 'confirmed') {
      issues.push({code:'CHARACTER_CARD_UNCONFIRMED',characterId,title,cardId:card.id});continue
    }
    if (actual.needsReview || card.needsReview || card.status === 'needs-review') {
      issues.push({code:'CHARACTER_CARD_STALE',characterId,title,cardId:card.id});continue
    }
    if (inherited.has(characterId) && (card.character.effectiveFrom?.volume !== volume || card.character.effectiveFrom?.number !== 1)) {
      issues.push({code:'CHARACTER_START_CARD_MISSING',characterId,title,cardId:card.id})
    }
  }
  return {complete:issues.length === 0, required, issues}
}
