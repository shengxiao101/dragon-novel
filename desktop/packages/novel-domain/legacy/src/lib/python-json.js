/**
 * Python-compatible JSON parsing and serialization.
 *
 * Story-bible and memory files are written by both the legacy Python skill and
 * this TypeScript plugin, and their digests are compared byte-for-byte. Three
 * Python behaviours therefore have to be reproduced exactly:
 *
 * 1. `ensure_ascii=False` escapes only the characters `json` escapes; `U+007F`
 *    stays literal.
 * 2. `sort_keys=True` orders keys by UTF-16 code unit here. For BMP keys this
 *    equals Python's code-point order; keys outside the BMP cannot be sorted
 *    equivalently by JavaScript strings, which the module reports rather than
 *    silently mistyping.
 * 3. Python distinguishes `int` from `float`, so `1.0` is not `1`. JavaScript
 *    has one number type, so every parsed number keeps its **raw source token**
 *    in a side table and re-emits it unchanged. Without that, reading
 *    `{"temperature": 1.0}` and writing it back would produce `1` and change
 *    every digest computed over the file.
 *
 * @module lib/python-json
 */

const ESCAPES = Object.freeze({
  '\\': '\\\\',
  '"': '\\"',
  '\b': '\\b',
  '\f': '\\f',
  '\n': '\\n',
  '\r': '\\r',
  '\t': '\\t',
})

/** Characters Python's `json` escapes when `ensure_ascii=False`. */
const NEEDS_ESCAPE = /[\\"\u0000-\u001f]/

const NUMBER_TOKEN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/

/** Thrown when text is not valid JSON; carries the offset for author-facing diagnostics. */
export class JsonSyntaxError extends SyntaxError {
  /**
   * @param {string} message - English reason, matching `JSON.parse` phrasing.
   * @param {number} position - zero-based character offset of the failure.
   */
  constructor(message, position) {
    super(`${message} in JSON at position ${position}`)
    this.name = 'JsonSyntaxError'
    this.position = position
  }
}

/**
 * A number whose exact source spelling cannot survive as a JavaScript number.
 *
 * This covers two cases: a Python `float` that happens to be integral (`1.0`,
 * which JavaScript would render as `1`), and an integer beyond
 * `Number.MAX_SAFE_INTEGER` (`9007199254740993`, which rounds). Both must
 * round-trip byte-for-byte, so the token is carried instead of the value.
 */
export class RawNumber {
  /**
   * @param {string} token - the exact JSON number literal from the source.
   */
  constructor(token) {
    this.token = token
  }
}

/**
 * Render a string the way Python's `json.dumps(..., ensure_ascii=False)` does.
 * @param {string} value - raw string.
 * @returns {string} double-quoted JSON string literal.
 */
export function quoteString(value) {
  if (!NEEDS_ESCAPE.test(value)) return `"${value}"`
  let out = '"'
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    const escaped = ESCAPES[character]
    if (escaped !== undefined) {
      out += escaped
      continue
    }
    const code = value.charCodeAt(index)
    if (code <= 0x1f) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
      continue
    }
    out += character
  }
  return `${out}"`
}

/**
 * Render a JavaScript number the way Python renders an `int`.
 *
 * Only correct for values that were integers on the Python side. A number that
 * Python held as `float` must keep its raw token (see {@link parseJson}) so the
 * `1.0` spelling survives.
 * @param {number} value - numeric value.
 * @returns {string} JSON number literal.
 */
export function formatInt(value) {
  if (!Number.isFinite(value)) return formatFloat(value)
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return String(value)
  return formatFloat(value)
}

/**
 * Render a JavaScript number the way Python's `repr` renders a `float`.
 * @param {number} value - numeric value.
 * @returns {string} JSON number literal.
 */
export function formatFloat(value) {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return 'Infinity'
  if (value === -Infinity) return '-Infinity'
  // A Python float that happens to be integral still prints with `.0`.
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return `${value}.0`
  return String(value)
}

/**
 * Serialize a value with Python `json.dumps` semantics, preserving any raw
 * number tokens recorded by {@link parseJson}.
 * @param {unknown} value - value to serialize.
 * @param {object} [options] - formatting options.
 * @param {boolean} [options.sortKeys] - sort object keys, as Python's `sort_keys` does.
 * @param {string|null} [options.indent] - indent unit; `null` means compact.
 * @param {[string, string]} [options.separators] - item and key separators.
 * @param {boolean} [options.trailingNewline] - append a single `\n`.
 * @param {Map<number, string>|null} [options.rawNumbers] - raw tokens from {@link parseJson}.
 * @param {'int'|'float'} [options.numbers] - how to render numbers with no recorded token.
 * @returns {string} serialized JSON text.
 */
export function dumps(value, options = {}) {
  const {
    sortKeys = false,
    indent = null,
    separators = indent === null ? [', ', ': '] : [',', ': '],
    trailingNewline = false,
    rawNumbers = null,
    numbers = 'int',
  } = options
  const context = { sortKeys, indent, separators, rawNumbers, numbers }
  const text = dump(value, context, 0)
  return trailingNewline ? `${text}\n` : text
}

/**
 * @param {unknown} value - value to render.
 * @param {object} context - resolved serialization context.
 * @param {number} depth - current nesting depth.
 * @returns {string} serialized fragment.
 */
function dump(value, context, depth) {
  if (value === null || value === undefined) return 'null'
  if (value instanceof RawNumber) return value.token
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    const raw = context.rawNumbers?.get(value)
    if (raw !== undefined) return raw
    return context.numbers === 'float' ? formatFloat(value) : formatInt(value)
  }
  if (typeof value === 'string') return quoteString(value)
  if (Array.isArray(value)) return dumpArray(value, context, depth)
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'object') return dumpObject(/** @type {Record<string, unknown>} */ (value), context, depth)
  throw new TypeError(`Object of type ${typeof value} is not JSON serializable`)
}

/**
 * @param {unknown[]} value - array to render.
 * @param {object} context - resolved serialization context.
 * @param {number} depth - current nesting depth.
 * @returns {string} serialized array.
 */
function dumpArray(value, context, depth) {
  if (value.length === 0) return '[]'
  if (context.indent === null) {
    return `[${value.map((item) => dump(item, context, depth + 1)).join(context.separators[0])}]`
  }
  const outer = context.indent.repeat(depth + 1)
  const inner = context.indent.repeat(depth)
  const body = value.map((item) => dump(item, context, depth + 1)).join(`${context.separators[0]}\n${outer}`)
  return `[\n${outer}${body}\n${inner}]`
}

/**
 * @param {Record<string, unknown>} value - object to render.
 * @param {object} context - resolved serialization context.
 * @param {number} depth - current nesting depth.
 * @returns {string} serialized object.
 */
function dumpObject(value, context, depth) {
  const keys = Object.keys(value)
  if (context.sortKeys) keys.sort(compareCodePoints)
  if (keys.length === 0) return '{}'
  if (context.indent === null) {
    const body = keys
      .map((key) => `${quoteString(key)}${context.separators[1]}${dump(value[key], context, depth + 1)}`)
      .join(context.separators[0])
    return `{${body}}`
  }
  const outer = context.indent.repeat(depth + 1)
  const inner = context.indent.repeat(depth)
  const body = keys
    .map((key) => `${quoteString(key)}${context.separators[1]}${dump(value[key], context, depth + 1)}`)
    .join(`${context.separators[0]}\n${outer}`)
  return `{\n${outer}${body}\n${inner}}`
}

/**
 * Compare two strings by UTF-16 code unit.
 * @param {string} left - first string.
 * @param {string} right - second string.
 * @returns {number} negative, zero, or positive.
 */
export function compareCodePoints(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Compact, key-sorted JSON used for digests and plan fingerprints.
 * Equivalent to Python's
 * `json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`.
 * @param {unknown} value - value to serialize.
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - number handling.
 * @returns {string} canonical JSON text.
 */
export function canonicalJson(value, options = {}) {
  return dumps(value, {
    sortKeys: true,
    indent: null,
    separators: [',', ':'],
    rawNumbers: options.rawNumbers ?? null,
    numbers: options.numbers ?? 'int',
  })
}

/**
 * Human-facing JSON file text: 2-space indent, sorted keys, one trailing newline.
 * Equivalent to Python's
 * `json.dumps(v, ensure_ascii=False, indent=2, sort_keys=True) + "\n"`.
 * @param {unknown} value - value to serialize.
 * @param {{rawNumbers?: Map<number, string>|null, numbers?: 'int'|'float'}} [options] - number handling.
 * @returns {string} file text.
 */
export function text(value, options = {}) {
  return dumps(value, {
    sortKeys: true,
    indent: '  ',
    separators: [',', ': '],
    trailingNewline: true,
    rawNumbers: options.rawNumbers ?? null,
    numbers: options.numbers ?? 'int',
  })
}

/**
 * Parse JSON text, stripping a leading BOM as Python's `utf-8-sig` codec does.
 *
 * Every number keeps its source token so a later {@link dumps} round-trips the
 * file byte-for-byte. Repeated identical tokens collapse onto one map entry;
 * that is harmless because equal numbers serialize identically.
 * @param {string} source - JSON text.
 * @returns {{value: unknown, rawNumbers: Map<number, string>}} parsed value and number tokens.
 * @throws {JsonSyntaxError} on malformed input.
 */
export function parse(source) {
  const text_ = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source
  const state = { text: text_, index: 0, rawNumbers: new Map() }
  skipWhitespace(state)
  const value = parseValue(state)
  skipWhitespace(state)
  if (state.index !== state.text.length) throw new JsonSyntaxError('Unexpected non-whitespace character after JSON', state.index)
  return { value, rawNumbers: state.rawNumbers }
}

/**
 * Parse JSON text without retaining number tokens.
 * @param {string} source - JSON text.
 * @returns {unknown} parsed value.
 */
export function parseValueOnly(source) {
  return parse(source).value
}

/**
 * Advance past JSON whitespace.
 * @param {{text: string, index: number}} state - parser state.
 * @returns {void}
 */
function skipWhitespace(state) {
  while (state.index < state.text.length) {
    const code = state.text.charCodeAt(state.index)
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      state.index += 1
      continue
    }
    return
  }
}

/**
 * @param {{text: string, index: number, rawNumbers: Map<number, string>}} state - parser state.
 * @returns {unknown} parsed value.
 */
function parseValue(state) {
  const character = state.text[state.index]
  if (character === '{') return parseObject(state)
  if (character === '[') return parseArray(state)
  if (character === '"') return parseString(state)
  if (character === 't') return parseLiteral(state, 'true', true)
  if (character === 'f') return parseLiteral(state, 'false', false)
  if (character === 'n') return parseLiteral(state, 'null', null)
  return parseNumber(state)
}

/**
 * @param {{text: string, index: number}} state - parser state.
 * @param {string} word - expected literal.
 * @param {unknown} value - value to return.
 * @returns {unknown} the parsed literal.
 */
function parseLiteral(state, word, value) {
  if (state.text.slice(state.index, state.index + word.length) !== word) {
    throw new JsonSyntaxError(`Unexpected token '${state.text[state.index] ?? 'end of input'}'`, state.index)
  }
  state.index += word.length
  return value
}

/**
 * @param {{text: string, index: number, rawNumbers: Map<number, string>}} state - parser state.
 * @returns {number|RawNumber} parsed number, wrapped when the token cannot survive as a number.
 */
function parseNumber(state) {
  const rest = state.text.slice(state.index)
  const match = NUMBER_TOKEN.exec(rest)
  if (match === null) {
    throw new JsonSyntaxError(`Unexpected token '${rest[0] ?? 'end of input'}'`, state.index)
  }
  state.index += match[0].length
  const token = match[0]
  const value = Number(token)
  // Two tokens need their exact source spelling to survive a rewrite: a Python
  // float (`1.0`, `1e+21`) whose int/float identity JavaScript would drop, and
  // an integer beyond `Number.MAX_SAFE_INTEGER` that rounds on parse.
  if (isPlainIntegerToken(token)) {
    if (Number.isSafeInteger(value)) return value
    return new RawNumber(token)
  }
  if (!state.rawNumbers.has(value)) state.rawNumbers.set(value, token)
  return value
}

/**
 * Whether a JSON number token denotes a plain integer (no fraction, no exponent).
 * @param {string} token - number token.
 * @returns {boolean} true for `0`, `-12`, `9007199254740993`.
 */
function isPlainIntegerToken(token) {
  return !token.includes('.') && !/[eE]/.test(token)
}

/**
 * @param {{text: string, index: number, rawNumbers: Map<number, string>}} state - parser state.
 * @returns {string} parsed string.
 */
function parseString(state) {
  state.index += 1
  let out = ''
  for (;;) {
    if (state.index >= state.text.length) throw new JsonSyntaxError('Unterminated string', state.index)
    const character = state.text[state.index]
    if (character === '"') {
      state.index += 1
      return out
    }
    if (character === '\\') {
      state.index += 1
      const escape = state.text[state.index]
      if (escape === undefined) throw new JsonSyntaxError('Unterminated string', state.index)
      switch (escape) {
        case '"': out += '"'; break
        case '\\': out += '\\'; break
        case '/': out += '/'; break
        case 'b': out += '\b'; break
        case 'f': out += '\f'; break
        case 'n': out += '\n'; break
        case 'r': out += '\r'; break
        case 't': out += '\t'; break
        case 'u': {
          const hex = state.text.slice(state.index + 1, state.index + 5)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new JsonSyntaxError('Bad Unicode escape', state.index)
          out += String.fromCharCode(Number.parseInt(hex, 16))
          state.index += 4
          break
        }
        default:
          throw new JsonSyntaxError(`Bad escaped character '${escape}'`, state.index)
      }
      state.index += 1
      continue
    }
    const code = state.text.charCodeAt(state.index)
    if (code < 0x20) throw new JsonSyntaxError('Bad control character in string literal', state.index)
    out += character
    state.index += 1
  }
}

/**
 * @param {{text: string, index: number, rawNumbers: Map<number, string>}} state - parser state.
 * @returns {unknown[]} parsed array.
 */
function parseArray(state) {
  state.index += 1
  const out = []
  skipWhitespace(state)
  if (state.text[state.index] === ']') {
    state.index += 1
    return out
  }
  for (;;) {
    skipWhitespace(state)
    out.push(parseValue(state))
    skipWhitespace(state)
    const character = state.text[state.index]
    if (character === ',') {
      state.index += 1
      continue
    }
    if (character === ']') {
      state.index += 1
      return out
    }
    throw new JsonSyntaxError(`Unexpected token '${character ?? 'end of input'}'`, state.index)
  }
}

/**
 * @param {{text: string, index: number, rawNumbers: Map<number, string>}} state - parser state.
 * @returns {Record<string, unknown>} parsed object in source key order.
 */
function parseObject(state) {
  state.index += 1
  const out = {}
  skipWhitespace(state)
  if (state.text[state.index] === '}') {
    state.index += 1
    return out
  }
  for (;;) {
    skipWhitespace(state)
    if (state.text[state.index] !== '"') {
      throw new JsonSyntaxError(`Unexpected token '${state.text[state.index] ?? 'end of input'}'`, state.index)
    }
    const key = parseString(state)
    skipWhitespace(state)
    if (state.text[state.index] !== ':') {
      throw new JsonSyntaxError(`Unexpected token '${state.text[state.index] ?? 'end of input'}'`, state.index)
    }
    state.index += 1
    skipWhitespace(state)
    // Python keeps the last duplicate key; assignment reproduces that.
    out[key] = parseValue(state)
    skipWhitespace(state)
    const character = state.text[state.index]
    if (character === ',') {
      state.index += 1
      continue
    }
    if (character === '}') {
      state.index += 1
      return out
    }
    throw new JsonSyntaxError(`Unexpected token '${character ?? 'end of input'}'`, state.index)
  }
}
