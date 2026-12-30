import { useRef, useEffect } from 'react'
import { api, request, workflow, type AppRecord } from './api'
import { reportError } from './notification-store.mjs'

export const scopeKey = (scope: any) =>
  JSON.stringify([scope?.volume ?? 'volume-01', scope?.phase ?? '', scope?.kind ?? '', scope?.jobId ?? ''])

export function useWorkspace(
  snapshot: AppRecord | null,
  setSnapshot: (s: AppRecord) => void,
  projectId: string,
  query: AppRecord,
  updateProgress: (id: string, progress: AppRecord) => void,
) {
  const currentRef = useRef(projectId),
    queryRef = useRef(query),
    refreshSequence = useRef(0),
    lastUpdate = useRef(0),
    pendingUpdates = useRef(new Map<string, string>())
  currentRef.current = projectId
  queryRef.current = query
  const accept = (data: AppRecord) => {
    lastUpdate.current = Date.now()
    setSnapshot(data)
    if (data.progress) updateProgress(currentRef.current, data.progress)
  }
  const refresh = async (id = currentRef.current) => {
    if (!id) return
    const query = { ...queryRef.current },
      sequence = ++refreshSequence.current
    const data = await request('workspace.read', { projectId: id, query })
    if (
      currentRef.current === id &&
      sequence === refreshSequence.current &&
      scopeKey(queryRef.current) === scopeKey(query)
    )
      accept(data)
    return data
  }

  // The worker sends the post-command workspace before resolving its IPC
  // call. Only skip the fallback when this exact command and view were seen.
  const runWorkflow = async (id: string, input: AppRecord) => {
    const requestId = crypto.randomUUID()
    pendingUpdates.current.set(requestId, '')
    try {
      const result = await workflow(id, input, requestId)
      if (currentRef.current === id && pendingUpdates.current.get(requestId) !== scopeKey(queryRef.current))
        await refresh(id)
      return result
    } finally {
      pendingUpdates.current.delete(requestId)
    }
  }

  useEffect(
    () =>
      api.onEvent((event) => {
        // Live text already confirms delivery. Avoid a redundant full read on
        // long responses, but keep the fallback timer if events go silent.
        if (event.type === 'prose-progress' && event.projectId === currentRef.current && event.data?.active)
          lastUpdate.current = Date.now()
        if (event.type === 'app-error' || event.type === 'error') reportError(event.data)
        if (
          event.type === 'workspace' &&
          event.projectId === currentRef.current &&
          scopeKey(event.data.viewScope) === scopeKey(queryRef.current)
        ) {
          if (event.requestId && pendingUpdates.current.has(event.requestId))
            pendingUpdates.current.set(event.requestId, scopeKey(event.data.viewScope))
          refreshSequence.current++
          accept(event.data)
        } else if (event.type === 'workspace' && event.data?.progress) {
          // A different book or view can finish a batch in the background.
          updateProgress(event.projectId, event.data.progress)
        }
      }),
    [],
  )
  const running = snapshot?.jobs?.some((j: any) => j.state === 'running')
  useEffect(() => {
    if (!projectId || !running) return
    let alive = true,
      timer: number
    const check = async () => {
      if (Date.now() - lastUpdate.current >= 7000)
        try {
          await refresh(projectId)
        } catch {
          /* bridge reports read errors */
        }
      if (alive) timer = window.setTimeout(check, 2500)
    }
    timer = window.setTimeout(check, 2500)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [projectId, running])
  return { currentRef, queryRef, refresh, runWorkflow }
}
