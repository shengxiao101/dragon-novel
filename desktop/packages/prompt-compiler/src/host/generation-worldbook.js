export function injectWorldbookMessages(messages, placement) {
  const list = Array.isArray(messages) ? messages : []
  const asMessage = (entry) => ({ role: entry.role ?? 'system', content: String(entry.content ?? '') })
  const before = (placement?.before ?? []).map(asMessage)
  const after = (placement?.after ?? []).map(asMessage)
  const anTop = (placement?.anTop ?? []).map(asMessage)
  const anBottom = (placement?.anBottom ?? []).map(asMessage)
  const emTop = (placement?.emTop ?? []).map(asMessage)
  const emBottom = (placement?.emBottom ?? []).map(asMessage)
  const atDepth = placement?.atDepth ?? []

  // The author's note and the example dialogue sit next to whatever the renderer
  // already produced for them. They are prepended/appendended to the whole list
  // when the renderer produced nothing for them, because the alternative — dropping
  // them — is the silent loss this whole module exists to avoid.
  let result = [...anTop, ...before, ...emTop, ...list, ...emBottom, ...after, ...anBottom]
  if (atDepth.length === 0) return result

  // All depths refer to the original list, including depths clamped to zero.
  const depth=entry=>Number.isFinite(Number(entry.depth))?Math.max(0,Math.trunc(Number(entry.depth))):0
  const ordered=[...atDepth].sort((a,b)=>depth(b)-depth(a)||a.order-b.order)
  const injected=[]
  let cursor=0
  for(const entry of ordered){
    const index=Math.max(0,result.length-depth(entry))
    while(cursor<index)injected.push(result[cursor++])
    injected.push(asMessage(entry))
  }
  return injected.concat(result.slice(cursor))
}

/**
 * Resolve SillyTavern's named outlet macro in the already rendered preset messages.
 * This runs after activation, because only then do we know which entries filled an
 * outlet, and before final hashing/budgeting so the reported request is exact.
 */
export function expandWorldbookOutlets(messages, outlets = {}) {
  const source = Array.isArray(messages) ? messages : []
  const values = outlets !== null && typeof outlets === 'object' ? outlets : {}
  const used = new Set()
  const changedIndexes = []
  const expanded = source.map((message, index) => {
    const content = String(message?.content ?? '')
    if (!/{{outlet::(.+?)}}/i.test(content)) return message
    changedIndexes.push(index)
    return {
      ...message,
      content: content.replace(/{{outlet::(.+?)}}/gi, (_, rawKey) => {
        const key = rawKey.trim()
        if (!Object.hasOwn(values, key)) return ''
        used.add(key)
        return String(values[key] ?? '')
      }),
    }
  })
  return {
    messages: expanded,
    used: [...used],
    unused: Object.keys(values).filter((key) => !used.has(key)),
    changedIndexes,
  }
}
