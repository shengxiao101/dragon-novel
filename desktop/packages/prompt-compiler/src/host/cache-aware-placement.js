/**
 * Optional cache-first ordering for the dynamic top of a worldbook placement.
 *
 * Strict placement remains the default and is delegated unchanged to
 * `injectWorldbookMessages`. Cache-first moves only `anTop`, `before`, and
 * `emTop` messages from the prefix to immediately before the final renderer user
 * message. Other placement types, especially `atDepth`, retain the existing
 * injector's ordering rules.
 *
 * @module host/cache-aware-placement
 */

import { injectWorldbookMessages } from './generation-worldbook.js'

const TOP_CATEGORIES = Object.freeze(['anTop', 'before', 'emTop'])

/**
 * Place worldbook messages using strict or opt-in cache-first ordering.
 *
 * @param {object[]} messages - Raw renderer messages.
 * @param {object} placement - Activated worldbook placement.
 * @param {{strategy?: 'strict'|'cache-first'}} [options] - Placement strategy.
 * @returns {{messages: object[], report: object}} Ordered messages and a readable change report.
 */
export function placeWorldbookMessages(messages, placement, options = {}) {
  const requestedStrategy = options?.strategy ?? 'strict'
  const strictMessages = injectWorldbookMessages(messages, placement)
  const strictReport = {
    requestedStrategy,
    strategy: 'strict',
    fallbackReason: null,
    moves: [],
    differences: [],
  }

  if (requestedStrategy === 'strict') return { messages: strictMessages, report: strictReport }
  if (requestedStrategy !== 'cache-first') {
    return {
      messages: strictMessages,
      report: { ...strictReport, fallbackReason: 'unsupported_strategy' },
    }
  }

  const topEntries = TOP_CATEGORIES.flatMap((category) => {
    const entries = placement?.[category] ?? []
    return entries.map((entry) => ({ category, entry }))
  })
  if (topEntries.length === 0) {
    return {
      messages: strictMessages,
      report: { ...strictReport, requestedStrategy, strategy: 'cache-first' },
    }
  }

  const rawMessages = Array.isArray(messages) ? messages : []
  let finalUserIndex = -1
  for (let index = rawMessages.length - 1; index >= 0; index -= 1) {
    if (rawMessages[index]?.role === 'user') {
      finalUserIndex = index
      break
    }
  }
  if (finalUserIndex < 0) {
    return {
      messages: strictMessages,
      report: { ...strictReport, fallbackReason: 'final_user_task_not_found' },
    }
  }

  // Derive moved entries from their own placement records. A very deep
  // `atDepth` entry can be inserted at index 0 by the strict injector, so the
  // first N strict messages are not necessarily these top entries.
  const movedMessages = topEntries.map(({ entry }) => ({
    role: entry.role ?? 'system', content: String(entry.content ?? ''),
  }))
  const basePlacement = { ...placement, anTop: [], before: [], emTop: [], atDepth: [] }
  const baseMessages = injectWorldbookMessages(rawMessages, basePlacement)
  const reordered = [
    ...baseMessages.slice(0, finalUserIndex),
    ...movedMessages,
    ...baseMessages.slice(finalUserIndex),
  ]
  const result = injectWorldbookMessages(reordered, { atDepth: placement?.atDepth ?? [] })
  const moves = TOP_CATEGORIES
    .filter((category) => (placement?.[category]?.length ?? 0) > 0)
    .map((category) => ({
      category,
      messageCount: placement[category].length,
      from: 'prompt prefix',
      to: 'before final user task, after stable renderer messages',
    }))

  return {
    messages: result,
    report: {
      requestedStrategy,
      strategy: 'cache-first',
      fallbackReason: null,
      moves,
      differences: [{
        type: 'relocation',
        summary: `Moved ${movedMessages.length} top-placement message(s) before the final user task.`,
        categories: moves.map((move) => move.category),
      }],
    },
  }
}
