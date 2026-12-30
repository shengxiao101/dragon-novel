import { useLayoutEffect, useMemo } from 'react'
import { reportError } from './notification-store.mjs'

type Draft = { text: string; version: string | null; deletionVersion: string | null }

// This queue belongs to exactly one chapter, including failed writes and retries.
function chapterQueue(key: string) {
  let timer: number | undefined
  let latest: Draft | null = null
  let warned = false

  const flush = () => {
    window.clearTimeout(timer)
    timer = undefined
    if (!latest) return
    try {
      localStorage.setItem(key, JSON.stringify(latest))
      latest = null
      warned = false
    } catch {
      if (!warned) reportError(new Error('本地暂存失败，请先手动保存正文'))
      warned = true
    }
  }

  const write = (text: string, source: Partial<Draft> | null) => {
    latest = { text, version: source?.version ?? null, deletionVersion: source?.deletionVersion ?? null }
    if (timer === undefined) {
      flush()
      timer = window.setTimeout(flush, 200)
    }
  }
  const reset = () => {
    window.clearTimeout(timer)
    timer = undefined
    latest = null
    warned = false
  }
  return { write, flush, reset }
}

export function useDraftBuffer(key: string) {
  const queue = useMemo(() => chapterQueue(key), [key])
  useLayoutEffect(() => {
    window.addEventListener('pagehide', queue.flush)
    window.addEventListener('blur', queue.flush)
    return () => {
      window.removeEventListener('pagehide', queue.flush)
      window.removeEventListener('blur', queue.flush)
      queue.flush()
    }
  }, [queue])
  return queue
}
