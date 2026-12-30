import { dirname } from 'node:path'
import { canonicalGrantedRoot } from './workspace-grant.js'

function service(host, name) { try { return host?.get?.(name) ?? host?.[name] } catch { return undefined } }

/** Resolve only Host-owned session metadata or its persisted work binding. */
export function resolveCreationWorkspace({ host, sessionId, binding }) {
  const session = service(host, 'sessions')?.get?.(sessionId) ?? service(host, 'agents')?.get?.(sessionId)?.session
  const cwd = session?.header?.cwd
  const candidate = typeof cwd === 'string' && cwd !== '' ? { root: cwd, source: 'session' }
    : binding?.ok === true ? { root: dirname(binding.binding.root), source: 'bound' } : null
  if (!candidate) return null
  const checked = canonicalGrantedRoot(candidate.root)
  if (!checked.ok) throw Object.assign(Error(checked.reason), { code: 'WORKSPACE_ROOT_INVALID' })
  return { root: checked.root, source: candidate.source }
}
