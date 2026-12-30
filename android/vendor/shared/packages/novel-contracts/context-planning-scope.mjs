/** Prose needs the volume outline and its own unit, not every chapter plan in the book. */
export function planningCardExclusion(card,{profile,volume,unit}) {
  if(['prose','review'].includes(profile)&&card.volume===volume&&['unit','chapter-collection'].includes(card.type)&&Number(card.number)!==unit)return 'outside-current-unit-planning'
  return null
}
