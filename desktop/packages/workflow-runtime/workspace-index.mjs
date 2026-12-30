// The audit reader loads original responses and full diagnostics on demand.
// Never hash and send an entire prompt snapshot for every streamed update.
function workspaceStep(step) {
  if (!step) return step
  const { diagnostics, raw, text, interruptedFragment, ...summary } = step
  if (diagnostics?.compilationId) summary.diagnostics = { compilationId: diagnostics.compilationId }
  return summary
}

export function workspaceChapter(chapter) {
  const { history, previousAttempts, completedUnits, partialUnits, unitDiagnostics, diagnostics, ...row } = chapter
  if (diagnostics) row.diagnostics = { compilationId: diagnostics.compilationId, promptAudit: diagnostics.promptAudit }
  if (row.generation) row.generation = workspaceStep(row.generation)
  if (row.validationRounds) row.validationRounds = row.validationRounds.map(workspaceStep)
  if (row.outlineRequests) row.outlineRequests = row.outlineRequests.map(workspaceStep)
  return row
}

// Only store chapter identifiers and counts. A new content hash invalidates a count.
export function createWorkspaceIndex() {
  const summaries = new Map(),
    counts = new Map()
  function characters({ text = '', version }) {
    if (!/^[a-f0-9]{64}$/.test(version)) return Array.from(text.replace(/\s/gu, '')).length
    if (counts.has(version)) return counts.get(version)
    const length = Array.from(text.replace(/\s/gu, '')).length
    if (counts.size >= 8192) counts.delete(counts.keys().next().value)
    counts.set(version, length)
    return length
  }
  function update(id, adopted, latest) {
    const previous = summaries.get(id)
    // SQLite row order does not change when an earlier chapter is rewritten.
    let last = latest,
      highest
    const versions = new Map()
    for (const p of adopted) {
      const key = p.volume + ':' + p.number
      versions.set(key, p.version)
      if (!latest && previous && (!previous.versions.has(key) || p.version !== previous.versions.get(key)))
        last = p
      if (!highest || p.volume > highest.volume || (p.volume === highest.volume && p.number > highest.number))
        highest = p
    }
    if (!last && previous) last = previous.progress
    if (!last || !versions.has(last.volume + ':' + last.number)) last = highest
    const progress = { count: adopted.length, ...(last ? { volume: last.volume, number: last.number } : {}) }
    summaries.set(id, { progress, versions })
    return progress
  }
  const key = (p) => p.volume + ':' + p.number
  function chapters(prose, buffers, isCurrent) {
    const rows = new Map(prose.map((p) => [key(p), p]))
    for (const buffer of buffers) {
      const id = key(buffer)
      if (isCurrent(buffer, rows.get(id)?.version)) rows.set(id, { ...buffer, buffer: true })
    }
    return [...rows.values()].map((item) => {
      const { text, history, base_version, ...row } = item
      return { ...row, characters: characters(item) }
    })
  }
  return { update, chapters, progress: (id) => summaries.get(id)?.progress, remove: (id) => summaries.delete(id) }
}
