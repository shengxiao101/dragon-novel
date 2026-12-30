/**
 * Strict-codec schemas for the novel-workshop Remote surface.
 *
 * Typert 0.1 validates codec.schema.parse; Desktop 0.2 requires codec.create()
 * and parses through the schema returned by that factory. Both descriptor faces
 * expose the same schema eagerly and through a factory for cross-version use. The generated artifacts satisfy it with zod
 * instances, but `zod` is not a dependency this plugin may assume — the runtime
 * does ship zod 4.4.3, yet a workspace checkout cannot resolve it, and the
 * plugin's own rule is that it imports no runtime dependency at all.
 *
 * So this module builds the same contract from plain objects: a schema is
 * `{ parse }`, with `safeParse` alongside for callers that prefer a verdict to a
 * throw. Validation is deliberately shallow and JSON-shaped — `string`,
 * `number`, `boolean`, `array`, and flat `object` — which is exactly what the
 * workshop's read-only projections carry.
 *
 * **Trade-off, stated plainly:** zod would validate more (refinements, unions,
 * transforms, precise error paths). Nothing on this wire needs those, and the
 * host-side method is the authority for its own output shape; the codec's job
 * here is to reject a structurally wrong value before it crosses the boundary.
 *
 * @module compat/wire-schema
 */

/** Stable code for a value that does not satisfy its schema. */
export const WIRE_SCHEMA_INVALID = 'WIRE_SCHEMA_INVALID'

/**
 * Describe one value's actual type for an error message.
 * @param {unknown} value - the offending value.
 * @returns {string} a short Chinese description.
 */
function describe(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return '数组'
  if (typeof value === 'object') return '对象'
  if (typeof value === 'string') return '字符串'
  if (typeof value === 'number') return Number.isInteger(value) ? '整数' : '数字'
  if (typeof value === 'boolean') return '布尔值'
  if (value === undefined) return 'undefined'
  return typeof value
}

/**
 * Build one schema node.
 *
 * @param {string} label - human-readable type name used in errors.
 * @param {(value: unknown) => boolean} test - predicate deciding acceptance.
 * @param {(value: unknown) => unknown} [normalize] - projection applied on acceptance.
 * @returns {{parse: (value: unknown) => unknown, safeParse: (value: unknown) => {success: boolean, data?: unknown, error?: Error}}} the schema.
 */
function node(label, test, normalize) {
  return {
    /**
     * Validate and return the value.
     * @param {unknown} value - candidate.
     * @returns {unknown} the (possibly normalized) value.
     * @throws {Error} with `code: 'WIRE_SCHEMA_INVALID'` when it does not match.
     */
    parse(value) {
      if (!test(value)) {
        const error = new Error(`${WIRE_SCHEMA_INVALID}: 期望 ${label}，实际是 ${describe(value)}`)
        error.code = WIRE_SCHEMA_INVALID
        throw error
      }
      return normalize === undefined ? value : normalize(value)
    },
    /**
     * Validate without throwing.
     * @param {unknown} value - candidate.
     * @returns {{success: boolean, data?: unknown, error?: Error}} the verdict.
     */
    safeParse(value) {
      try {
        return { success: true, data: this.parse(value) }
      } catch (error) {
        return { success: false, error }
      }
    },
  }
}

/**
 * A string schema.
 * @returns {object} the schema.
 */
export function string() {
  return node('字符串', (value) => typeof value === 'string')
}

/**
 * A finite number schema.
 * @returns {object} the schema.
 */
export function number() {
  return node('有限数字', (value) => typeof value === 'number' && Number.isFinite(value))
}

/**
 * An integer schema.
 * @returns {object} the schema.
 */
export function integer() {
  return node('整数', (value) => Number.isInteger(value))
}

/**
 * A boolean schema.
 * @returns {object} the schema.
 */
export function boolean() {
  return node('布尔值', (value) => typeof value === 'boolean')
}

/**
 * An array schema.
 * @param {object} items - schema applied to every element.
 * @returns {object} the schema.
 */
export function array(items) {
  return node(
    '数组',
    (value) => Array.isArray(value) && value.every((item) => items.safeParse(item).success),
    (value) => value.map((item) => items.parse(item)),
  )
}

/**
 * A flat object schema.
 *
 * A property listed in `properties` but absent from the value is accepted as
 * `undefined`; only a present-but-wrong value is rejected. This mirrors the
 * generated codecs, which mark optional members with `acceptsUndefined` at the
 * parameter level rather than inside the object schema.
 *
 * @param {Record<string, object>} properties - per-key schemas.
 * @returns {object} the schema.
 */
export function object(properties) {
  const keys = Object.keys(properties)
  return node(
    '对象',
    (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
      for (const key of keys) {
        const member = value[key]
        if (member === undefined) continue
        if (!properties[key].safeParse(member).success) return false
      }
      return true
    },
    (value) => {
      const out = {}
      for (const key of keys) {
        if (value[key] !== undefined) out[key] = properties[key].parse(value[key])
      }
      return out
    },
  )
}

/**
 * A schema accepting exactly one literal value.
 * @param {unknown} literal - the accepted value.
 * @returns {object} the schema.
 */
export function literal(literal) {
  return node(`字面量 ${JSON.stringify(literal)}`, (value) => value === literal)
}

/**
 * A schema accepting `undefined` or the given schema's value.
 *
 * Used for optional parameters, matching the generated `acceptsUndefined` shape.
 * @param {object} inner - the schema for a present value.
 * @returns {object} the schema.
 */
export function optional(inner) {
  return node(
    `${describe(undefined)} 或内部类型`,
    (value) => value === undefined || inner.safeParse(value).success,
    (value) => (value === undefined ? undefined : inner.parse(value)),
  )
}

/**
 * A schema accepting any lossless JSON value.
 *
 * Used where the workshop forwards a caller-supplied object (a preset, a world
 * book) whose shape the compatibility layer validates itself.
 * @returns {object} the schema.
 */
export function jsonValue() {
  return node('JSON 值', (value) => isJsonValue(value), (value) => value)
}

/**
 * A payload object that **must carry a non-empty `sessionId`**.
 *
 * Used for the `payload` parameter of every **mutation and job** Remote (audit B09).
 *
 * ## Why the schema and not the gate
 *
 * `src/host/remote-scope.js` already reads `sessionId` out of the payload and resolves the
 * caller's bound work — but it deliberately stands aside when the field is **absent**, because
 * a tool or a CLI calling the same service has no session to give, and requiring one would
 * lock the toolchain out. The plugin could not tell those two callers apart.
 *
 * It can here. The descriptor's schema is applied by the gateway's `decode()` on the way
 * **in** (`dsh-api-gateway/lib/index.js:1058-1069`), and internal callers never go through it.
 * So a browser request that omits `sessionId` is refused at the boundary, while a tool that
 * calls the service directly is untouched.
 *
 * This is a **breaking wire change**, and §12 of the plan says what to do about one: the Host
 * returns a clear error rather than silently accepting it. A deployment whose shell supplies
 * no session therefore degrades to read-only — which is the plan's own stated fallback
 * (§9 阶段 4：「可临时降级为查询模式」).
 *
 * @returns {object} the schema.
 */
export function payloadWithSession() {
  return node(
    '带会话的载荷对象',
    (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
      if (!isJsonValue(value)) return false
      // Non-empty: `''` is what the client substitutes when it has no session, and an empty
      // session is exactly the case the scope gate stands aside for.
      return typeof value.sessionId === 'string' && value.sessionId !== ''
    },
    (value) => value,
  )
}

/**
 * Whether a value is lossless JSON data (no functions, no symbols, no cycles).
 *
 * Cycle detection is **per path**, not global. A value that shares a reference
 * with a sibling — `{ before: x, after: x }` — is a DAG, and `JSON.stringify`
 * duplicates it rather than failing; rejecting it would refuse perfectly
 * lossless data. The activation trace is exactly that shape (`trace[4].after`
 * is the same object as `trace[4].before`), which is how this was found: the
 * global-set version rejected the whole trace with `WIRE_SCHEMA_INVALID`.
 *
 * @param {unknown} value - candidate.
 * @returns {boolean} whether it is JSON data.
 */
function isJsonValue(value) {
  /**
   * @param {unknown} current - the value to visit.
   * @param {Set<object>} path - containers on the current root-to-node path only.
   * @returns {boolean} whether it is JSON data.
   */
  const visit = (current, path) => {
    if (current === null) return true
    const type = typeof current
    if (type === 'string' || type === 'boolean') return true
    if (type === 'number') return Number.isFinite(current)
    if (type !== 'object') return false
    // A container already on this path is a genuine cycle.
    if (path.has(current)) return false
    path.add(current)
    const ok = Array.isArray(current)
      ? current.every((item) => visit(item, path))
      : Object.values(current).every((item) => visit(item, path))
    path.delete(current)
    return ok
  }
  return visit(value, new Set())
}