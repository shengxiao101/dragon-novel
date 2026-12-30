import {nonWhitespaceUnicodeLength} from './blueprint-contract.mjs'

// Level-two sections end at the next real level-two heading or document end.
// A multiline-regex $ also matches every line end and silently lost paragraphs.
function sections(text) {
  const result={},source=String(text??'');let pending,fence
  const commit=end=>{
    if(!pending)return
    const body=source.slice(pending.bodyStart,end).trim()
    if(body)result[pending.title]=[result[pending.title],body].filter(Boolean).join('\n\n')
  }
  for(const line of source.matchAll(/([^\r\n]*)(?:\r\n|\n|\r|$)/gu)){
    if(!line[0])continue
    const marker=/^[ \t]{0,3}(`{3,}|~{3,})/.exec(line[1])
    if(fence){if(marker&&marker[1][0]===fence.char&&marker[1].length>=fence.length&&!line[1].slice(marker[0].length).trim())fence=null;continue}
    if(marker){fence={char:marker[1][0],length:marker[1].length};continue}
    const heading=/^[ \t]{0,3}##[ \t]+(.+?)[ \t]*$/.exec(line[1])
    if(!heading)continue
    commit(line.index)
    pending={title:heading[1].replace(/[ \t]+#+[ \t]*$/u,'').trim(),bodyStart:line.index+line[0].length}
  }
  commit(source.length)
  return result
}

function firstLines(value, limit = 4) {
  return String(value ?? '').split(/\r?\n/).map(line => line.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean).slice(0, limit)
}

/**
 * Make the three explicit views of a global card. Full text remains the
 * authority; stableSummary and structuredIndex are deterministic projections
 * for repeated generation requests and never ask a model to re-summarize.
 */
export function projectBlueprintCard(card) {
  const fullText = String(card?.content ?? '')
  const parsed = sections(fullText)
  // Author text, including custom sections and preambles, is authoritative.
  // The structural index is only for navigation, never a content whitelist.
  const stableSummary = fullText
  const structuredIndex = {
    slot: card?.blueprintSlot ?? null,
    schemaVersion: card?.blueprintSchemaVersion ?? 1,
    scope: card?.blueprintScope ?? card?.scope ?? 'global',
    status: card?.blueprintStatus ?? 'legacy',
    authority: card?.blueprintAuthority ?? 'unknown',
    minChars: card?.blueprintMinChars ?? null,
    revision: card?.blueprintRevision ?? 1,
    dependsOn: card?.blueprintDependsOn ?? [],
    decisionRefs: card?.blueprintDecisionRefs ?? [],
    impactNotes: card?.blueprintImpactNotes ?? [],
    keyPoints: firstLines(parsed['结构化登记'] || parsed['详细说明'], 8),
    openDecisions: firstLines(parsed['开放决策'], 8),
    length: nonWhitespaceUnicodeLength(fullText)
  }
  return { fullText, stableSummary, structuredIndex }
}

