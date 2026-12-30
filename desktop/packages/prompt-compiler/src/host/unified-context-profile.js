export const AUTHORING_CONTEXT_PHASE=Object.freeze({P0:'P0',P1:'P1',P2:'P2',P3:'P3',P4:'P4',P5:'P4',P6a:'P4',P6b:'P5',P6c:'P6',P6d:'P6'})
// `bootstrap` remains accepted as a legacy serialized profile. New requests
// resolve preparation tasks to the single shared `preparation` profile.
const PROFILE_IDS = new Set(['bootstrap', 'preparation', 'prose', 'review', 'character', 'portrait', 'memory', 'projectless'])

/** Resolve the single context policy used by every generation entry point. */
export function resolveContextProfile(input = {}) {
  const explicit = typeof input.contextProfile === 'string' && input.contextProfile.trim()
    ? input.contextProfile.trim()
    : ''
  if (explicit) {
    if (!PROFILE_IDS.has(explicit)) throw Error(`未知统一上下文 profile：${explicit}`)
    return explicit
  }
  const phase = input.contextPhase ?? input.phase ?? null
  switch (input.kind) {
    case 'work-suggestion': return 'projectless'
    case 'preparation': return 'preparation'
    case 'legacy-form': return 'preparation'
    case 'authoring': return 'preparation'
    case 'prose-validation':
    case 'review': return 'review'
    case 'unit-memory': return 'memory'
    case 'character-form':
    case 'character-inherit': return 'character'
    case 'portrait-prompt': return 'portrait'
    case 'prose': return 'prose'
    default: return 'prose'
  }
}

export function profilePhase(input = {}, profile = resolveContextProfile(input)) {
  if (profile === 'preparation') {
    const phase=input.contextPhase??input.phase??null
    return input.kind==='authoring'||input.kind==='legacy-form'?AUTHORING_CONTEXT_PHASE[phase]??phase:phase
  }
  return null
}

export function profileUsesProseWindow(profile, input = {}) {
  return profile === 'prose' || profile === 'review' || profile === 'preparation' || input.kind === 'character-inherit'
}

export function profileUsesMemoryWindow(profile,input={}) {
  return input.kind==='character-inherit' || profile !== 'projectless' && profile !== 'character' && profile !== 'portrait'
}

export { PROFILE_IDS }
