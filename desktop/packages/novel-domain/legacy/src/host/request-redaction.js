/**
 * Redacting a compiled request so it can be copied out of the plugin.
 *
 * ## Why this exists
 *
 * The design document asks the preview page for a 「复制脱敏请求」 button, and it is
 * specific about the second half: 「脱敏规则要**显式**（去 api key、去路径）」.
 *
 * "Explicit" is the load-bearing word. A sanitizer that silently removes things gives
 * the author a document they cannot check: they cannot tell whether the secret they
 * pasted into a bug report was removed or whether the rule missed it. So this module
 * returns **what it removed and why**, and the interface shows that list beside the
 * copy button.
 *
 * ## The rules
 *
 * Two rules, and neither is a guess:
 *
 * 1. **Credentials.** Any key whose name looks like a secret (`apiKey`, `api_key`,
 *    `authorization`, `token`, `password`, `secret`, `bearer`) has its value replaced.
 *    The credentials are Host-resolved and never enter the envelope — this rule exists
 *    because the envelope is **not** the only thing a caller can redact, and a rule
 *    that only fires when something has already gone wrong is still worth having.
 * 2. **Absolute paths.** Any string that looks like a filesystem path is replaced. The
 *    envelope carries provenance that names where a prompt came from, and those are
 *    absolute on the Host — so a copied request names the author's home directory.
 *
 * ## What is *not* redacted, and why that is stated
 *
 * The prose and the prompts stay. A request without its text is useless for the reason
 * anyone copies it, and pretending otherwise would make the button a trap. The report
 * says so: `kept` names what the redaction deliberately left in place, so the author
 * knows what they are about to paste somewhere.
 *
 * @module host/request-redaction
 */

/** Key names whose values are replaced, matched case-insensitively as substrings. */
export const CREDENTIAL_KEY_PATTERNS = Object.freeze([
  'apikey',
  'api_key',
  'authorization',
  'token',
  'password',
  'secret',
  'bearer',
  'credential',
])

/** What a removed value is replaced with, so the shape of the document survives. */
export const REDACTED = '[已脱敏]'

/**
 * Whether a key name names a credential.
 * @param {string} key - the object key.
 * @returns {boolean} whether its value is a secret.
 */
export function isCredentialKey(key) {
  const lowered = String(key).toLowerCase()
  return CREDENTIAL_KEY_PATTERNS.some((pattern) => lowered.includes(pattern))
}

/**
 * Whether a string looks like an absolute filesystem path.
 *
 * Deliberately conservative: a Windows drive path (`C:\…` or `C:/…`), a UNC path
 * (`\\host\share`), or a POSIX absolute path with at least two segments. A single
 * leading slash is not enough — `/` appears in prose, and redacting prose would make
 * the document useless while looking thorough.
 *
 * @param {string} value - the string to test.
 * @returns {boolean} whether it is a path.
 */
export function looksLikeAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (/^[a-zA-Z]:[\\/]/.test(value)) return true
  if (/^\\\\[^\\]/.test(value)) return true
  // POSIX: a leading slash followed by at least one more segment separator, which is
  // what separates a path from a prose fragment that starts with a slash.
  if (/^\/[^/\s]+\/[^/\s]/.test(value)) return true
  return false
}

/**
 * Redact one value tree, collecting what was removed.
 *
 * `seen` is a cycle guard, and it is not defensive decoration: an envelope arrives from
 * `JSON.parse` and cannot be cyclic, but this function takes `unknown`, and a cyclic
 * argument overflowed the stack **before** the `JSON.stringify` in
 * {@link redactRequest} could catch anything — the recursion happens first, so the
 * `try` around the serialisation never ran. A shared ancestor is replaced with a marker
 * rather than followed.
 *
 * @param {unknown} value - the value.
 * @param {string} path - the JSON path so far, for the report.
 * @param {object[]} removed - the accumulator.
 * @param {Set<object>} seen - the ancestors on the current path.
 * @returns {unknown} the redacted value.
 */
function redactValue(value, path, removed, seen) {
  if (typeof value === 'string') {
    if (looksLikeAbsolutePath(value)) {
      removed.push({ path, rule: 'absolute-path', preview: value.slice(0, 40) })
      return REDACTED
    }
    return value
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return '[循环引用]'
    seen.add(value)
    const mapped = value.map((item, index) => redactValue(item, `${path}[${index}]`, removed, seen))
    seen.delete(value)
    return mapped
  }
  if (value === null || typeof value !== 'object') return value
  if (seen.has(value)) return '[循环引用]'
  seen.add(value)
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const childPath = path === '' ? key : `${path}.${key}`
    if (isCredentialKey(key) && item !== null && item !== undefined && item !== '') {
      removed.push({ path: childPath, rule: 'credential', preview: '' })
      out[key] = REDACTED
      continue
    }
    out[key] = redactValue(item, childPath, removed, seen)
  }
  seen.delete(value)
  return out
}

/**
 * Redact a compiled request and report what was removed.
 *
 * @param {unknown} envelope - the compiled envelope, or any value tree.
 * @returns {{ok: boolean, json: string, removed: object[], kept: string[], bytes: number}} the result.
 */
export function redactRequest(envelope) {
  const removed = []
  const redacted = redactValue(envelope, '', removed, new Set())
  let json
  try {
    json = JSON.stringify(redacted, null, 2)
  } catch {
    // Unreachable for a tree this function built, and kept because `JSON.stringify`
    // can still fail on a value it was handed rather than one it made.
    return { ok: false, json: '', removed, kept: [], bytes: 0 }
  }
  return {
    ok: true,
    json,
    removed,
    // Named so the author knows what they are about to paste. A redaction report that
    // only lists removals implies the rest is safe to publish, and it is not.
    kept: ['messages.content', 'parameters', 'provenance'],
    bytes: json.length,
  }
}