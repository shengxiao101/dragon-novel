/** Chat completion uses 100001 (openai.js:687-690), overriding the manager's base 100000. */
export const CHAT_COMPLETION_DUMMY_ID = 100001

/** SillyTavern bundles export a flat order; API presets use character blocks. */
export function promptOrderSelection(data, characterId, dummyId = CHAT_COMPLETION_DUMMY_ID) {
  const orders = Array.isArray(data?.prompt_order) ? data.prompt_order : []
  const valid = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (orders.length > 0 && orders.every(value => valid(value) && typeof value.identifier === 'string' && !('order' in value))) {
    return { index: -1, flat: true, order: orders, blockId: null, reason: 'bundle_flat_order', candidates: [] }
  }
  const indices = orders.map((value, index) => valid(value) ? index : -1).filter(index => index >= 0)
  let index = characterId == null ? -1 : indices.find(i => String(orders[i].character_id) === String(characterId)) ?? -1
  let reason = index >= 0 ? 'character_id_explicit' : ''
  if (index < 0) { index = indices.find(i => String(orders[i].character_id) === String(dummyId)) ?? -1; if (index >= 0) reason = 'dummy_id_match' }
  // Retain older exports that contain only the base global block, before a character fallback.
  if (index < 0 && Number(dummyId) === CHAT_COMPLETION_DUMMY_ID) { index = indices.find(i => String(orders[i].character_id) === '100000') ?? -1; if (index >= 0) reason = 'dummy_id_match' }
  if (index < 0 && indices.length) { index = indices[0]; reason = 'first_block_fallback' }
  return index >= 0
    ? { index, flat: false, order: Array.isArray(orders[index].order) ? orders[index].order : [], blockId: orders[index].character_id == null ? null : String(orders[index].character_id), reason, candidates: indices.map(i => orders[i].character_id == null ? null : String(orders[i].character_id)) }
    : { index: -1, flat: false, order: (Array.isArray(data?.prompts) ? data.prompts : []).filter(valid).map(p => ({identifier:p.identifier,enabled:true})), blockId: null, reason: 'prompts_array_fallback', candidates: [] }
}

export function replacePromptOrder(data, order, characterId) {
  const selection = promptOrderSelection(data, characterId)
  if (selection.flat) return { ...data, prompt_order: order }
  const blocks = Array.isArray(data?.prompt_order) ? [...data.prompt_order] : []
  if (selection.index < 0) blocks.push({ character_id: CHAT_COMPLETION_DUMMY_ID, order })
  else blocks[selection.index] = { ...blocks[selection.index], order }
  return { ...data, prompt_order: blocks }
}
