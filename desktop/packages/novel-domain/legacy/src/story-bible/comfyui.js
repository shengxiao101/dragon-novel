/**
 * Character illustrations: read project character cards, build a ComfyUI
 * workflow, write the images, and record them (idempotent).
 *
 * Configuration location and hard rule
 * ------------------------------------
 * A project's `_meta/ComfyUI.md` takes precedence. Otherwise the configuration
 * is the one shipped with the skill, `skills/novel-setting/assets/config/ComfyUI.md`.
 *
 *     **No such file - no illustration is generated** (`loadConfig` returns
 *     `null`; the caller reports "not configured" instead of falling back to
 *     defaults).
 *
 * That is a hard rule rather than a convenience: illustrations depend on the
 * local ComfyUI (address, model file names, sampling parameters are all
 * machine-specific), and inventing defaults only produces a hard-to-diagnose
 * failure on somebody else's machine.
 *
 * Why "read card -> render" and not "read card -> call an LLM -> render"
 * ---------------------------------------------------------------------
 * A card's `外貌` / `穿衣` sections are **Chinese structured prose**, while Anima
 * consumes English tags. That step needs a model, and the model-calling chain
 * (`openai_compatible_adapter`) lives on the **creation** side; the setting side
 * deliberately does not depend on it. This module therefore accepts
 * **already-prepared tags** (`tags`, produced by the author or an agent through
 * the creation-side adapter) and otherwise degrades to "use the Chinese prose
 * from the card directly", recording `tag_source` so the choice can be audited
 * afterwards. Both paths leave a trace; neither is silent.
 *
 * Determinism
 * -----------
 * - The idempotency key is `sha256(canonical workflow)`, so a changed parameter
 *   can never reuse an old image;
 * - `seed` must be given explicitly by the configuration (the kernel **never
 *   reads a clock**); missing means an error, never a random fallback;
 * - the generation date is passed in by the caller (`generatedAt`); the module
 *   itself never reads the current time.
 *
 * Port notes
 * ----------
 * - Float fidelity: Python's `float` values (`cfg: 4.0`, `denoise: 1.0`) must
 *   re-serialize as Python does, or every digest drifts and previously generated
 *   images look "changed". Float configuration values are therefore kept as
 *   {@link RawNumber} tokens from `lib/python-json.js`, which render as `4.0`
 *   rather than `4` inside canonical JSON. Use {@link numericValue} when the
 *   numeric value is needed.
 * - Cross-module imports (`contracts.parseFrontmatter`, `contracts.ID_RE`,
 *   `textcache.readSourceText`) were function-level in the Python source, so the
 *   port resolves them lazily through `node:module`'s synchronous loader; see
 *   {@link dependencies}.
 * - `pathlib.Path` is spelled as plain strings plus `node:path`, and
 *   `Path.as_posix()` as {@link toPosix}.
 *
 * @module story-bible/comfyui
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

import { atomicWriteBytes, atomicWriteText } from '../lib/fsx.js'
import { digestJson, sha256FileSync, sha256Text } from '../lib/hashing.js'
import { isReparsePoint, isSafeRelativePath, relativePosix, resolveStoryBible, resolveAndValidateProjectPath } from '../lib/paths.js'
import { RawNumber, dumps, formatFloat, parse } from '../lib/python-json.js'
import { CONTRACT_VERSION, normalizeVolumeToken } from './object-paths.js'

/** Location of the live configuration relative to the skill root. */
export const CONFIG_RELATIVE = Object.freeze([
  'skills', 'novel-setting', 'assets', 'config', 'ComfyUI.md',
])

/** Illustration directory name (hyphenated, no spaces: one token per story-bible subdirectory). */
export const ILLUSTRATION_DIRNAME = 'character-illustrations'

/** Generation record, project-internal and relative to story-bible. */
export const RECORD_RELATIVE = '_meta/立绘记录.json'

/** The two card sections that supply portrait material (volume audit already requires them non-empty). */
export const PORTRAIT_SECTIONS = Object.freeze(['外貌', '穿衣'])

/**
 * PNG file signature (the 8 bytes every PNG starts with).
 *
 * `SaveImage` writes PNG, so a payload that does not start with these bytes is
 * **not** an image, whatever the transport said. Without this check an error page
 * served with `200 OK` — or an HTTP error body read without looking at the status
 * — becomes a file named `<角色>.png` whose digest is then recorded as a
 * successful generation, and `illustrationStatus` calls it `generated` because
 * the digest matches the bytes it wrote. "Non-empty" is not "an image".
 */
const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * Whether a payload really starts with the PNG signature.
 * @param {unknown} payload - bytes returned by a backend.
 * @returns {boolean} true when the payload is a PNG by its signature.
 */
function isPng(payload) {
  if (!Buffer.isBuffer(payload) && !(payload instanceof Uint8Array)) return false
  if (payload.length < PNG_SIGNATURE.length) return false
  return PNG_SIGNATURE.every((byte, index) => payload[index] === byte)
}

/** Raised when the configuration is missing or illegal, or when a ComfyUI call fails. */
export class ComfyUIError extends Error {
  /**
   * @param {string} message - Chinese explanation; kept verbatim from the Python source.
   */
  constructor(message) {
    super(message)
    this.name = 'ComfyUIError'
  }
}

// --------------------------------------------------------------------------
// Configuration: targeted parsing with no YAML dependency
// --------------------------------------------------------------------------

/** Accepted configuration keys, keyed `group.key`, valued by their Python type name. */
const ALLOWED_KEYS = new Map([
  ['comfyui.base_url', 'str'],
  ['comfyui.timeout_seconds', 'int'],
  ['model.diffusion', 'str'],
  ['model.clip', 'str'],
  ['model.clip_type', 'str'],
  ['model.vae', 'str'],
  ['model.lora', 'str'],
  ['model.lora_strength', 'float'],
  ['sampling.steps', 'int'],
  ['sampling.cfg', 'float'],
  ['sampling.sampler', 'str'],
  ['sampling.scheduler', 'str'],
  ['sampling.denoise', 'float'],
  ['size.width', 'int'],
  ['size.height', 'int'],
  ['prompt.positive_prefix', 'str'],
  ['prompt.negative', 'str'],
  ['seed.value', 'int'],
])

/** Keys that must be present, in the order the error message lists them. */
const REQUIRED_KEYS = Object.freeze([
  ['comfyui', 'base_url'],
  ['model', 'diffusion'],
  ['model', 'clip'],
  ['model', 'clip_type'],
  ['model', 'vae'],
  ['sampling', 'steps'],
  ['sampling', 'cfg'],
  ['sampling', 'sampler'],
  ['size', 'width'],
  ['size', 'height'],
  ['seed', 'value'],
])

/** First ```` ```yaml ```` fenced block in the configuration document. */
const FENCE_RE = /```ya?ml\s*\n(?<body>.*?)```/s

/** One `key: value` line, with its indentation. */
const SCALAR_RE = /^(?<indent>[ \t]*)(?<key>[A-Za-z_][A-Za-z0-9_]*)\s*:\s*(?<value>.*?)\s*$/

/** Python `1.0` as an explicit token, so float defaults keep their spelling. */
const FLOAT_ONE = new RawNumber('1.0')

/** Directory of this module, used to locate the skill's own configuration. */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

/** Package root: `<package>/src/story-bible` -> `<package>`. */
const PACKAGE_ROOT = join(MODULE_DIR, '..', '..')

/** Source-repository root, where the skill body sits next to `packages/`. */
const REPOSITORY_ROOT = join(PACKAGE_ROOT, '..', '..')

/** Synchronous loader used for the lazily imported sibling modules. */
const requireFromHere = createRequire(import.meta.url)

/**
 * Cross-module dependencies, injected by tests only.
 *
 * The Python source imported these inside the functions that needed them;
 * JavaScript has no function-level `import`, so the port resolves them through
 * `node:module`'s synchronous loader on first use and memoizes the result. Every
 * field stays `null` in production; a test may set a field to a stand-in, which
 * mirrors the way the Python tests monkey-patched `comfyui`'s collaborators.
 *
 * @type {{
 *   readSourceText: ((path: string) => string)|null,
 *   parseFrontmatter: ((text: string) => [Record<string, unknown>, unknown[]])|null,
 *   idRe: RegExp|null,
 * }}
 */
export const dependencies = {
  readSourceText: null,
  parseFrontmatter: null,
  idRe: null,
}

/**
 * Raw number tokens of records read from disk, keyed by the record object.
 *
 * Kept out of the returned state so `loadRecordState`'s shape stays exactly the
 * Python one, while `executeIllustrationPlan` can still re-serialize untouched
 * entries byte-for-byte (a Python `float 4.0` must not come back as `4`).
 * @type {WeakMap<object, Map<number, string>>}
 */
const recordNumberTokens = new WeakMap()

/**
 * Load one export from a sibling module.
 * @param {string} specifier - relative specifier, for example `./textcache.js`.
 * @param {string} name - exported name.
 * @returns {unknown} the export.
 * @throws {Error} when the module or the export is missing (a wiring failure, not a user error).
 */
function loadDependency(specifier, name) {
  const loaded = requireFromHere(specifier)
  const value = loaded?.[name]
  if (value === undefined) {
    throw new Error(`依赖缺少导出：${specifier} 的 ${name}`)
  }
  return value
}

/**
 * Resolve one collaborator, preferring a test override.
 * @param {'readSourceText'|'parseFrontmatter'|'idRe'} field - field of {@link dependencies}.
 * @param {string} specifier - sibling module to load it from.
 * @param {string} name - exported name inside that module.
 * @returns {any} the resolved collaborator.
 */
function collaborator(field, specifier, name) {
  if (!dependencies[field]) dependencies[field] = loadDependency(specifier, name)
  return dependencies[field]
}

/**
 * Read a source file as UTF-8 text, stripping a BOM, through `textcache`.
 * @param {string} path - file to read.
 * @returns {string} file text.
 */
function readSourceText(path) {
  return collaborator('readSourceText', './textcache.js', 'readSourceText')(path)
}

/**
 * Parse card frontmatter through `contracts`.
 * @param {string} text - complete card text.
 * @returns {[Record<string, any>, unknown[]]} metadata and issues.
 */
function parseFrontmatter(text) {
  return collaborator('parseFrontmatter', './contracts.js', 'parseFrontmatter')(text)
}

/**
 * Whether an id matches the contract's ID pattern for the whole string.
 *
 * Python required `ID_RE.fullmatch`; JavaScript's `test` only searches, so the
 * match must cover the entire input.
 * @param {string} value - candidate id.
 * @returns {boolean} true when the pattern matches the whole value.
 */
function isFullId(value) {
  const pattern = collaborator('idRe', './contracts.js', 'ID_RE')
  if (!(pattern instanceof RegExp)) return false
  pattern.lastIndex = 0
  const match = pattern.exec(value)
  pattern.lastIndex = 0
  return match !== null && match.index === 0 && match[0] === value
}

/**
 * Convert a path to the POSIX spelling Python's `Path.as_posix()` produced.
 * @param {string} value - path.
 * @returns {string} path with `/` separators.
 */
export function toPosix(value) {
  return String(value).replace(/\\/g, '/')
}

/**
 * Native spelling of a path, matching what `str(Path(...))` produced.
 *
 * Python normalized separators whenever a `Path` reached an f-string, so the
 * diagnostics keep that spelling (`CONFIG\ComfyUI.md` on Windows).
 * @param {string} value - path.
 * @returns {string} platform-normalized path.
 */
export function nativePath(value) {
  return normalize(String(value))
}

/**
 * Numeric value of a configuration value, unwrapping a preserved float token.
 * @param {unknown} value - number, {@link RawNumber}, or anything `Number` accepts.
 * @returns {number} the JavaScript number.
 */
export function numericValue(value) {
  if (value instanceof RawNumber) return Number(value.token)
  return Number(value)
}

/**
 * Compare two strings the way Python orders them.
 * @param {string} left - first string.
 * @param {string} right - second string.
 * @returns {number} negative, zero, or positive.
 */
function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Split text the way Python's `str.splitlines()` does.
 * @param {string} value - text to split.
 * @returns {string[]} lines, without a trailing empty element.
 */
function splitLines(value) {
  const parts = String(value).split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/)
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
  return parts
}

/**
 * Python `repr()` of a string, close enough for the diagnostic messages that
 * embed a raw configuration line (backslash and the common control characters
 * are escaped; exotic non-printables are not).
 * @param {unknown} value - value to render.
 * @returns {string} Python-style literal.
 */
function pythonRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : formatFloat(value)
  if (typeof value !== 'string') return String(value)
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (character === quote) out += `\\${character}`
    else out += character
  }
  return `${out}${quote}`
}

/**
 * Name of the Python exception a JavaScript failure corresponds to, for the
 * diagnostics that quote `type(exc).__name__`.
 *
 * JavaScript's error taxonomy is not Python's, so the mapping is by intent:
 * JSON syntax failures are `JSONDecodeError`, a missing file is
 * `FileNotFoundError`, and anything else is reported as the OS-level `OSError`
 * the Python code would have seen.
 * @param {unknown} error - thrown value.
 * @returns {string} Python exception name.
 */
function pythonExceptionName(error) {
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  if (error?.name === 'UnicodeDecodeError') return 'UnicodeDecodeError'
  if (error?.code === 'ENOENT') return 'FileNotFoundError'
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'PermissionError'
  if (error?.code === 'EISDIR') return 'IsADirectoryError'
  if (error?.name && error.name !== 'Error') return error.name
  return 'OSError'
}

/**
 * Serialize a value the way Python's `json.dumps` defaults do, including the
 * `ensure_ascii=True` escaping the truncated ComfyUI error excerpts relied on.
 * @param {unknown} value - value to serialize.
 * @returns {string} JSON text with every non-ASCII code unit escaped.
 */
function asciiJson(value) {
  return dumps(value).replace(
    /[\u0080-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/**
 * Whether a path names an existing directory, following symbolic links as
 * Python's `Path.is_dir()` did.
 * @param {string} target - path to inspect.
 * @returns {boolean} true for a directory.
 */
function isDirectory(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * Whether a path names an existing regular file, following symbolic links as
 * Python's `Path.is_file()` did.
 * @param {string} target - path to inspect.
 * @returns {boolean} true for a file.
 */
function isFile(target) {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/**
 * Whether a parsed JSON value is an object (Python's `dict`).
 * @param {unknown} value - value to inspect.
 * @returns {boolean} true for a plain object.
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * File name without its last extension, as Python's `Path.stem`.
 * @param {string} target - file path.
 * @returns {string} stem.
 */
function stemOf(target) {
  const name = basename(target)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

/**
 * Path of the configuration shipped with the skill.
 *
 * The Python implementation resolved it from the skill root (`parents[2]` of
 * `scripts/story_bible/comfyui.py`). The ported package root plays that role, and
 * the source repository layout - where the skill body still sits next to
 * `packages/` - is accepted as a fallback so a checkout behaves like an
 * installed plugin. The primary candidate is returned even when neither exists,
 * so "not configured" stays diagnosable.
 * @returns {string} absolute configuration path.
 */
export function skillConfigPath() {
  const packaged = join(PACKAGE_ROOT, ...CONFIG_RELATIVE)
  if (existsSync(packaged)) return packaged
  const repository = join(REPOSITORY_ROOT, ...CONFIG_RELATIVE)
  if (existsSync(repository)) return repository
  return packaged
}

/**
 * Drop a trailing `# comment`, leaving `#` inside quotes alone.
 * @param {string} raw - raw value text.
 * @returns {string} text before the comment marker.
 */
function stripComment(raw) {
  let quote = ''
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]
    if (quote) {
      if (character === quote) quote = ''
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (character === '#') return raw.slice(0, index)
  }
  return raw
}

/**
 * Width of an indentation prefix after Python's `expandtabs(4)`.
 * @param {string} indent - leading whitespace.
 * @returns {number} column count.
 */
function expandIndent(indent) {
  let column = 0
  for (const character of indent) {
    if (character === '\t') column += 4 - (column % 4)
    else column += 1
  }
  return column
}

/**
 * Python's `float()` for a configuration token.
 *
 * Accepts the `inf` / `infinity` / `nan` spellings and the digit-group
 * underscores Python allows, and rejects everything Python's `float()` rejects -
 * notably the empty string and hex/octal prefixes, which JavaScript's `Number`
 * would happily accept.
 * @param {string} text - token text.
 * @returns {{ok: boolean, value: number}} `ok: false` means Python would have raised.
 */
function parsePythonFloat(text) {
  const lowered = text.toLowerCase()
  const sign = lowered.startsWith('-') ? -1 : 1
  const body = /^[+-]/.test(lowered) ? lowered.slice(1) : lowered
  if (body === 'inf' || body === 'infinity') return { ok: true, value: sign * Infinity }
  if (body === 'nan') return { ok: true, value: NaN }
  if (!/\d/.test(text)) return { ok: false, value: NaN }
  if (!/^[+-]?(?:\d(?:_?\d)*)?(?:\.(?:\d(?:_?\d)*)?)?(?:[eE][+-]?\d+)?$/.test(text)) {
    return { ok: false, value: NaN }
  }
  return { ok: true, value: Number(text.replace(/_/g, '')) }
}

/**
 * Convert one raw configuration token to its declared type.
 * @param {string} raw - raw value text.
 * @param {'str'|'int'|'float'} kind - declared type name.
 * @returns {any} the coerced value.
 * @throws {ComfyUIError} when the token does not match the declared type.
 */
function coerce(raw, kind) {
  let value = stripComment(raw).trim()
  if (value && value[0] === value[value.length - 1] && (value[0] === "'" || value[0] === '"')) {
    value = value.slice(1, -1)
  }
  if (kind === 'str') return value
  if (kind === 'int') {
    if (!/^-?\d+$/.test(value)) throw new ComfyUIError(`配置项必须是整数：${pythonRepr(raw)}`)
    return Number.parseInt(value, 10)
  }
  if (kind === 'float') {
    const parsed = parsePythonFloat(value)
    // Python floats must keep their literal spelling (`4.0`, not `4`) so
    // canonical JSON digests stay identical across both implementations.
    if (!parsed.ok) throw new ComfyUIError(`配置项必须是数字：${pythonRepr(raw)}`)
    return new RawNumber(formatFloat(parsed.value))
  }
  throw new ComfyUIError(`不支持的配置类型：<class '${kind}'>`)
}

/**
 * Validated illustration configuration; field semantics live in
 * `assets/config/ComfyUI.md`.
 */
export class IllustrationConfig {
  /**
   * @param {string} path - path the configuration was read from.
   * @param {Record<string, any>} values - flat `group.key` values.
   */
  constructor(path, values) {
    /** @type {string} */
    this.path = path
    /** @type {Record<string, any>} */
    this.values = values
  }

  /**
   * Read one `group.key` value.
   * @param {string} group - configuration group.
   * @param {string} key - key inside the group.
   * @param {any} [defaultValue] - value returned when the key is absent.
   * @returns {any} the value, or `defaultValue`.
   */
  get(group, key, defaultValue = null) {
    const value = this.values[`${group}.${key}`]
    return value === undefined ? defaultValue : value
  }

  /** @returns {number} the configured seed. */
  get seed() {
    return Number(this.values['seed.value'])
  }

  /** @returns {[number, number]} the configured width and height. */
  get size() {
    return [Number(this.values['size.width']), Number(this.values['size.height'])]
  }

  /**
   * JSON view: the configuration path plus every value, keys sorted.
   * @returns {Record<string, any>} dictionary form used by `config_digest`.
   */
  toJSON() {
    /** @type {Record<string, any>} */
    const sorted = {}
    for (const key of Object.keys(this.values).sort(compareStrings)) sorted[key] = this.values[key]
    return { path: toPosix(this.path), ...sorted }
  }
}

/**
 * Parse configuration text: the first ```` ```yaml ```` block, with two-level
 * indentation building `group.key`.
 *
 * Deliberately free of a YAML dependency: the file's shape is fixed (`组:` plus
 * indented `键: 值`), targeted parsing covers it, and it can reject **unknown
 * keys** - silently ignoring a typo makes "configured but not in effect" very
 * hard to find.
 * @param {string} text - configuration document.
 * @param {{path: string}} [options] - parse options.
 * @param {string} options.path - path the text came from, used in diagnostics.
 * @returns {IllustrationConfig} the validated configuration.
 * @throws {ComfyUIError} on a missing fence, an unparsable line, an unknown key,
 *   a type mismatch, a missing required key, or an out-of-range step/size.
 */
export function parseConfig(text, options = {}) {
  const { path } = options
  const match = FENCE_RE.exec(text)
  if (match === null) throw new ComfyUIError(`配置缺少 \`\`\`yaml 代码块：${nativePath(path)}`)
  /** @type {Record<string, any>} */
  const values = {}
  /** @type {string|null} */
  let group = null
  for (const line of splitLines(match.groups.body)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const entry = SCALAR_RE.exec(line)
    if (entry === null) throw new ComfyUIError(`配置行无法解析：${pythonRepr(line.trim())}`)
    const indent = expandIndent(entry.groups.indent)
    const key = entry.groups.key
    const raw = entry.groups.value
    if (indent === 0) {
      if (raw) {
        throw new ComfyUIError(
          `配置顶层只能是分组（以 ':' 结尾），不能直接给值：${pythonRepr(line.trim())}`,
        )
      }
      group = key
      continue
    }
    if (group === null) {
      throw new ComfyUIError(`缩进项出现在任何分组之前：${pythonRepr(line.trim())}`)
    }
    const kind = ALLOWED_KEYS.get(`${group}.${key}`)
    if (kind === undefined) throw new ComfyUIError(`未登记的配置项：${group}.${key}`)
    values[`${group}.${key}`] = coerce(raw, kind)
  }
  const missing = REQUIRED_KEYS
    .map(([requiredGroup, requiredKey]) => `${requiredGroup}.${requiredKey}`)
    .filter((flat) => !Object.prototype.hasOwnProperty.call(values, flat))
  if (missing.length > 0) throw new ComfyUIError(`配置缺少必填项：${missing.join('、')}`)
  if (Number(values['sampling.steps']) < 1) throw new ComfyUIError('sampling.steps 必须 ≥ 1')
  const width = Number(values['size.width'])
  const height = Number(values['size.height'])
  if (width % 8 || height % 8 || width < 64 || height < 64) {
    throw new ComfyUIError('size 必须是 ≥64 且能被 8 整除的数（latent 对齐）')
  }
  return new IllustrationConfig(path, values)
}

/**
 * Read the live configuration.
 *
 * **A missing file returns `null`**: the caller reports "illustrations are not
 * configured, skipping" rather than substituting defaults.
 * @param {string|null} [configPath] - explicit configuration path; `null` uses {@link skillConfigPath}.
 * @returns {IllustrationConfig|null} the configuration, or `null` when absent.
 * @throws {ComfyUIError} when the file exists but is illegal.
 */
export function loadConfig(configPath = null) {
  const target = configPath === null || configPath === undefined
    ? skillConfigPath()
    : String(configPath)
  if (!isFile(target)) return null
  return parseConfig(readSourceText(target), { path: target })
}

/** Project configuration takes precedence over the machine's bundled defaults. */
export function projectConfigPath(root, explicit = null) {
  if (explicit !== null) return explicit
  const bible = resolveStoryBible(String(root))
  const target = join(bible, '_meta', 'ComfyUI.md')
  if (!existsSync(target)) return null
  const verdict = resolveAndValidateProjectPath(dirname(bible), `${basename(bible)}/_meta/ComfyUI.md`, 'read')
  if (!verdict.ok) throw new ComfyUIError(verdict.reason)
  return target
}

// --------------------------------------------------------------------------
// Workflow: same graph shape as D:\app\ComfyUI\anima_generate.py
// --------------------------------------------------------------------------

/**
 * Build Anima's API-format workflow (structure copied from the official
 * `anima_generate.py` template).
 *
 * Anima Aesthetic is a **diffusion model** (`models/diffusion_models/`), so it
 * needs the UNETLoader + CLIPLoader + VAELoader trio; loading it as a checkpoint
 * fails outright.
 *
 * `filenamePrefix` decides the file name ComfyUI writes into its own `output/`.
 * **Never pass a constant**: a fixed prefix mixes every character of a volume
 * into names like `anima_00001_.png`, and they can no longer be matched to a
 * character afterwards. Callers pass an identifiable prefix such as
 * `character-illustrations/<角色ID>`.
 * @param {IllustrationConfig} config - validated configuration.
 * @param {{positive: string, seed: number, filenamePrefix?: string}} options - graph inputs.
 * @returns {Record<string, any>} the ComfyUI API-format workflow graph.
 */
export function buildWorkflow(config, options) {
  const { positive, seed, filenamePrefix = 'anima' } = options
  const [width, height] = config.size
  /** @type {Record<string, any>} */
  const graph = {
    1: {
      class_type: 'UNETLoader',
      inputs: { unet_name: config.get('model', 'diffusion'), weight_dtype: 'default' },
    },
    2: {
      class_type: 'CLIPLoader',
      inputs: {
        clip_name: config.get('model', 'clip'),
        type: config.get('model', 'clip_type'),
        device: 'default',
      },
    },
    3: { class_type: 'VAELoader', inputs: { vae_name: config.get('model', 'vae') } },
    6: { class_type: 'EmptyLatentImage', inputs: { width, height, batch_size: 1 } },
    7: { class_type: 'CLIPTextEncode', inputs: { text: positive, clip: ['2', 0] } },
    8: {
      class_type: 'CLIPTextEncode',
      inputs: { text: config.get('prompt', 'negative', ''), clip: ['2', 0] },
    },
    9: {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps: Number(config.get('sampling', 'steps')),
        cfg: config.get('sampling', 'cfg'),
        sampler_name: config.get('sampling', 'sampler'),
        scheduler: config.get('sampling', 'scheduler', 'simple'),
        denoise: config.get('sampling', 'denoise', FLOAT_ONE),
        model: ['1', 0],
        positive: ['7', 0],
        negative: ['8', 0],
        latent_image: ['6', 0],
      },
    },
    10: { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['3', 0] } },
    11: {
      class_type: 'SaveImage',
      inputs: { filename_prefix: filenamePrefix, images: ['10', 0] },
    },
  }
  const lora = String(config.get('model', 'lora') || '').trim()
  if (lora) {
    const strength = config.get('model', 'lora_strength', FLOAT_ONE)
    graph[12] = {
      class_type: 'LoraLoader',
      inputs: {
        lora_name: lora,
        strength_model: strength,
        strength_clip: strength,
        model: ['1', 0],
        clip: ['2', 0],
      },
    }
    graph[9].inputs.model = ['12', 0]
    graph[7].inputs.clip = ['12', 1]
    graph[8].inputs.clip = ['12', 1]
  }
  return graph
}

/**
 * Real backend: `POST /prompt` to submit, poll `GET /history/{id}`, fetch the PNG
 * bytes.
 *
 * Standard library only (Node's global `fetch`), matching the project's "no
 * third-party dependency" rule. Tests inject a fake backend and never touch the
 * network.
 */
export class HttpComfyUIBackend {
  /**
   * @param {string} baseUrl - ComfyUI base URL, for example `http://127.0.0.1:8188`.
   * @param {{timeout?: number, poll?: number}} [options] - client options.
   * @param {number} [options.timeout] - per-request timeout in seconds.
   * @param {number} [options.poll] - history polling interval in seconds.
   */
  constructor(baseUrl, options = {}) {
    const { timeout = 30.0, poll = 2.0 } = options
    /** @type {string} Base URL without a trailing slash. */
    this.baseUrl = String(baseUrl).replace(/\/+$/, '')
    /** @type {number} Per-request timeout in seconds. */
    this.timeout = timeout
    /** @type {number} Polling interval in seconds. */
    this.poll = poll
    this.signal = options.signal ?? null
  }

  /**
   * Call one ComfyUI JSON endpoint.
   * @param {string} path - endpoint path, for example `/prompt`.
   * @param {object|null} [payload] - request body; omitted means `GET`.
   * @returns {Promise<any>} the decoded JSON response.
   * @throws {Error} `HTTP Error <status>: <text>` for a non-2xx response, matching
   *   `urllib.error.HTTPError`, and a transport error for a connection failure.
   */
  async apiRequest(path, payload = null) {
    const hasBody = payload !== null && payload !== undefined
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: hasBody ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      ...(hasBody ? { body: dumps(payload) } : {}),
      signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(this.timeout * 1000)]) : AbortSignal.timeout(this.timeout * 1000),
    })
    if (!response.ok) throw new Error(`HTTP Error ${response.status}: ${response.statusText}`)
    return JSON.parse(await response.text())
  }

  /**
   * Submit a workflow and return the rendered PNG bytes.
   * @param {Record<string, any>} workflow - API-format workflow graph.
   * @param {{deadlineSeconds?: number, deadline_seconds?: number}} options - render options.
   * @returns {Promise<Buffer>} PNG bytes.
   * @throws {ComfyUIError} on a connection failure, a rejected workflow, an
   *   execution error, a completed run without images, or a timeout.
   */
  async render(workflow, options = {}) {
    const deadlineSeconds = options.deadlineSeconds ?? options.deadline_seconds
    // 超时缺省或非法时**先拒绝**：`performance.now() - started < undefined * 1000`
    // 是 `NaN` 比较，恒为假，于是轮询循环一次都不执行，最后在
    // `deadlineSeconds.toFixed(0)` 上抛出 TypeError —— 作者看到的是一句与配置毫无
    // 关系的 JS 异常，而不是"超时没配好"。
    if (typeof deadlineSeconds !== 'number' || !Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0) {
      throw new ComfyUIError(
        `渲染超时必须是由配置给出的正数秒数：${pythonRepr(deadlineSeconds === undefined ? null : deadlineSeconds)}`,
      )
    }
    let submitted
    try {
      submitted = await this.apiRequest('/prompt', { prompt: workflow, client_id: randomUUID() })
    } catch (error) {
      // `json.loads` failures were not caught in Python either; only transport
      // and OS-level failures were.
      if (error instanceof SyntaxError) throw error
      throw new ComfyUIError(`无法连接 ComfyUI：${error?.message ?? error}`)
    }
    const promptId = submitted?.prompt_id
    if (!promptId) {
      throw new ComfyUIError(`ComfyUI 拒绝了工作流：${asciiJson(submitted).slice(0, 400)}`)
    }
    const started = performance.now()
    while (performance.now() - started < deadlineSeconds * 1000) {
      if (this.signal?.aborted) throw new ComfyUIError('已停止等待 ComfyUI 结果')
      const history = await this.apiRequest(`/history/${promptId}`)
      const entry = history?.[promptId]
      if (entry) {
        for (const message of entry?.status?.messages ?? []) {
          if (message && message[0] === 'execution_error') {
            throw new ComfyUIError(`ComfyUI 执行错误：${asciiJson(message[1]).slice(0, 400)}`)
          }
        }
        for (const output of Object.values(entry?.outputs ?? {})) {
          for (const image of output?.images ?? []) return await this.fetchImage(image)
        }
        throw new ComfyUIError('ComfyUI 完成但没有产出图片')
      }
      await new Promise((resolve) => { setTimeout(resolve, this.poll * 1000) })
    }
    throw new ComfyUIError(`等待 ComfyUI 超时（${deadlineSeconds.toFixed(0)}s）`)
  }

  /**
   * Fetch one produced image.
   *
   * **The response status is checked before the body is read.** `fetch` resolves
   * for `404` just as it does for `200`, so without this the error page (or a
   * `{"error": ...}` body) was returned as the "image" and the caller wrote it to
   * `<角色>.png`, recorded its digest, and reported the character as generated.
   * The signature check closes the other half: a `200 OK` that is not a PNG is
   * still not an image.
   * @param {Record<string, any>} image - ComfyUI image descriptor.
   * @returns {Promise<Buffer>} image bytes.
   * @throws {ComfyUIError} when ComfyUI answers with a non-2xx status, or when the
   *   body is not a PNG.
   */
  async fetchImage(image) {
    const query = new URLSearchParams({
      filename: String(image?.filename ?? ''),
      subfolder: String(image?.subfolder ?? ''),
      type: String(image?.type ?? 'output'),
    })
    const response = await fetch(`${this.baseUrl}/view?${query.toString()}`, {
      signal: this.signal ? AbortSignal.any([this.signal, AbortSignal.timeout(this.timeout * 1000)]) : AbortSignal.timeout(this.timeout * 1000),
    })
    if (!response.ok) {
      throw new ComfyUIError(
        `取回 ComfyUI 产出的图片失败（HTTP ${response.status} ${response.statusText}）：${query.toString()}；`
        + '不把响应正文当图片落盘',
      )
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!isPng(bytes)) {
      throw new ComfyUIError(
        `ComfyUI 返回的不是 PNG（${bytes.length} 字节）：${query.toString()}；`
        + '「非空」不等于「是图片」，拒绝落盘',
      )
    }
    return bytes
  }
}

// --------------------------------------------------------------------------
// Plan: read cards -> prompt -> target path -> idempotency key
// --------------------------------------------------------------------------

/** `# <title>` document heading. */
const HEADING_RE = /^#\s+(?<title>.+?)\s*$/m

/** `## <title>` and deeper section heading. */
const SECTION_RE = /^(?<hashes>#{2,6})\s*(?<title>.+?)\s*$/

/** `- 标签：值` bullet entry. */
const BULLET_RE = /^\s*[-*]\s*(?<label>[^：:]+)[：:]\s*(?<value>.*)$/

/**
 * Collect the entry values of the `## <heading>` section.
 *
 * **Entries must be collected per section, never by matching the section name
 * against entry names**: the character-card template's entries are
 * `- 面容（五官、肤色、神态倾向）：…` and
 * `- 日常着装（默认形象，可重复描写）：…`, which never contain the words
 * `外貌` / `穿衣`. Matching entry names finds nothing at all, while the card
 * looks complete.
 *
 * Same lesson as before: `volume_audit._character_audit` once reported fully
 * filled per-volume cards as entirely missing because of the same too-narrow
 * match (see CHANGELOG 1.17.17).
 * @param {string} text - card text.
 * @param {string} heading - section title to look for.
 * @returns {string[]} the non-empty entry values, in document order.
 */
function sectionValues(text, heading) {
  /** @type {string[]} */
  const values = []
  /** @type {number|null} */
  let level = null
  for (const line of splitLines(text)) {
    const stripped = line.trim()
    const head = SECTION_RE.exec(stripped)
    if (head !== null) {
      if (level === null) {
        if (head.groups.title.trim() === heading) level = head.groups.hashes.length
        continue
      }
      if (head.groups.hashes.length <= level) break
      continue
    }
    if (level === null) continue
    const bullet = BULLET_RE.exec(line)
    if (bullet === null) continue
    const value = bullet.groups.value.trim()
    if (value) values.push(value)
  }
  return values
}

/**
 * Character name from the card's `# <name>` heading.
 * @param {string} text - card text.
 * @param {string} fallback - name used when the heading is missing or empty.
 * @returns {string} the character name.
 */
function characterName(text, fallback) {
  const match = HEADING_RE.exec(text)
  if (match === null) return fallback
  const title = match.groups.title.trim()
  return title || fallback
}

/**
 * Portrait material: every entry value of {@link PORTRAIT_SECTIONS}.
 * @param {string} text - card text.
 * @returns {string[]} entry values, sections in order.
 */
function portraitMaterial(text) {
  /** @type {string[]} */
  const parts = []
  for (const heading of PORTRAIT_SECTIONS) parts.push(...sectionValues(text, heading))
  return parts
}

/**
 * 文件名里**任何写入者都无法安全使用**的字符。
 *
 * 与 `lib/paths.js` 的 `isUnsafeComponent` 同一套判据：Win32 保留字符集与 C0
 * 控制字符（`open` 直接 `ENOENT`），加上 `:`（NTFS 备用数据流 `a.png:hidden`
 * 会把内容写进主文件旁边的隐藏流里，主文件看起来"没变"）与 `/`、`\`（会多出一层
 * 目录）。
 */
const UNSAFE_FILENAME_CHARS = /[\\/:*?"<>|\u0000-\u001f]/g

/** Windows 保留设备名（不含扩展名，大小写不敏感）：`NUL.png` 仍然是空设备。 */
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * 把卡上的**角色名**转成一个可以安全落盘的单个文件名段。
 *
 * 名字来自卡正文的 `# 标题`，也就是**作者可写、未经校验**的文本，而它此前被直接
 * 拼进 `${name}.png` 再交给 `join(story-bible, ...)` 写盘。一个 `# ../../evil`
 * 的标题于是能把图写到库外（`..` 分量在 `join` 里被折叠掉，逃逸是静默的），
 * `# a.png:hidden` 写进备用数据流，`# NUL` 写进空设备，`# 名字.` 则与 `# 名字`
 * 指向同一个文件却比较不相等——与 `lib/paths.js` 收紧组件级校验的理由逐条相同。
 *
 * 规则是**确定性改写**而不是拒绝：角色名是内容，不是计划字段，为了一个尾点让整卷
 * 出不了图没有道理；改写后的名字会写进计划条目（`name_sanitized_from`），所以这
 * 一步不静默。
 * @param {string} raw - 卡上的角色名（可能为空、可能含路径元字符）。
 * @param {string} fallback - 名字被清空时的回退（角色 ID）。
 * @returns {string} 安全的文件名段（不含扩展名）。
 */
function safeIllustrationName(raw, fallback) {
  let name = String(raw ?? '').replace(UNSAFE_FILENAME_CHARS, '_')
  // Win32 会静默丢掉尾部的点与空格，于是 `名字.` 与 `名字` 是同一个文件而字符串不等。
  name = name.replace(/[ .]+$/, '')
  if (name === '') name = String(fallback ?? '').replace(UNSAFE_FILENAME_CHARS, '_')
  if (name === '') name = 'illustration'
  // 设备名的扩展名会被忽略（`NUL.png` 仍是空设备），所以先剥掉尾点空格再看词干。
  if (RESERVED_DEVICE_NAME.test(name.split('.')[0])) name = `_${name}`
  return name
}

/**
 * This volume's character-state cards (read-only, deterministically ordered).
 * **Files only** - it does not explain "why the list is empty".
 * @param {string} root - story-bible root.
 * @param {string} volume - volume token or anything that normalizes to one.
 * @returns {string[]} absolute card paths.
 */
export function characterCards(root, volume) {
  return volumeRoster(root, volume).cards
}

/**
 * This volume's illustration roster, plus **why it is empty**.
 *
 * The old implementation returned an empty list whenever the volume directory
 * was missing, collapsing four very different situations into one empty result:
 * a mistyped volume token, a missing volume directory, characters not yet
 * prepared, and a roster that genuinely needs no images. The first three must be
 * reported, or "nothing to generate" is read as "everything is already done".
 * @param {string} root - story-bible root.
 * @param {string} volume - volume token, for example `volume-01`.
 * @returns {{ok: boolean, code: string|null, message: string, volume: string|null,
 *   requested: string, cards: string[], available_volumes: string[]}} roster diagnosis.
 */
export function volumeRoster(root, volume) {
  const base = String(root)
  // `object-paths.js` reports an unrecognized token as `undefined` (Python used
  // `None`); normalize so the diagnosis and the returned `volume` field keep the
  // Python shape.
  const token = normalizeVolumeToken(volume) ?? null
  /** @type {Record<string, any>} */
  const report = {
    ok: false,
    code: null,
    message: '',
    volume: token,
    requested: volume,
    cards: [],
    available_volumes: [],
  }
  const characters = join(base, 'characters')
  if (isDirectory(characters)) {
    report.available_volumes = readdirSync(characters)
      .filter((name) => isDirectory(join(characters, name)) && name.startsWith('volume-'))
      .sort((left, right) => (left.length - right.length) || compareStrings(left, right))
  }
  if (token === null) {
    Object.assign(report, {
      code: 'ILLUSTRATION_VOLUME_INVALID',
      message: `卷号无法规范化：${pythonRepr(volume)}（应形如 volume-01）`,
    })
    return report
  }
  const folder = join(characters, token)
  if (!isDirectory(folder)) {
    Object.assign(report, {
      code: 'ILLUSTRATION_VOLUME_NOT_FOUND',
      message: `找不到本卷角色目录 characters/${token}/；${report.available_volumes.length > 0
        ? `库中已有的卷：${report.available_volumes.join('、')}`
        : '库里还没有任何卷目录'}`,
    })
    return report
  }
  const cards = readdirSync(folder)
    .filter((name) => !name.startsWith('.') && name.endsWith('.md') && isFile(join(folder, name)))
    .map((name) => join(folder, name))
    .sort((left, right) => (
      compareStrings(basename(left).toLowerCase(), basename(right).toLowerCase())
      || compareStrings(basename(left), basename(right))
    ))
  if (cards.length === 0) {
    Object.assign(report, {
      code: 'ILLUSTRATION_ROLES_NOT_PREPARED',
      message: `characters/${token}/ 里还没有角色对象卡：本卷角色尚未准备，`
        + '这不是「没有需要出图的对象」',
    })
    return report
  }
  report.ok = true
  report.cards = cards
  return report
}

/**
 * Legacy idempotency key (covering only the model, sampling and prompt - **not**
 * the negative prompt, scheduler, denoise, LoRA strength or clip type).
 *
 * It is kept for exactly one reason: records written before the upgrade must
 * still be recognized as "nothing changed". New records use
 * {@link workflowDigest} instead - a digest over the **complete normalized
 * workflow**, where a forgotten parameter can no longer happen.
 * @param {{cardText: string, profile: IllustrationConfig, prompt: string}} input - key inputs.
 * @returns {string} lowercase hex digest.
 */
export function legacyIdempotencyKey(input) {
  const { cardText, profile, prompt } = input
  return sha256Text(digestJson({
    card: sha256Text(cardText),
    model: profile.get('model', 'diffusion'),
    clip: profile.get('model', 'clip'),
    vae: profile.get('model', 'vae'),
    lora: profile.get('model', 'lora') || '',
    sampler: profile.get('sampling', 'sampler'),
    steps: Number(profile.get('sampling', 'steps')),
    cfg: profile.get('sampling', 'cfg'),
    size: [...profile.size],
    prompt,
    seed: profile.seed,
  }))
}

/**
 * Digest of the **complete normalized workflow**.
 *
 * Enumerating fields by hand repeatedly missed one (the negative prompt,
 * scheduler, denoise, LoRA strength, clip type), and a missed field means
 * "parameters changed but the old image is reused". Digesting the very object
 * handed to the backend lets the **actual parameters** be their own idempotency
 * key.
 * @param {Record<string, any>} workflow - API-format workflow graph.
 * @returns {string} lowercase hex digest.
 */
export function workflowDigest(workflow) {
  return sha256Text(digestJson(workflow))
}

/**
 * 一条 `records` 工作项在模块内部对应的**条目视图**（旧 `entries` 形状）。
 *
 * `_meta/立绘记录.json` 有两位读者：本模块，以及 Host 侧的
 * `project-service.readIllustrationRecords`（GUI 判断某个角色有没有立绘、能不能
 * 显示，只走这一条路）。后者要求 `records` 数组，字段是 schema
 * `schemas/illustration-records.schema.json` 声明的
 * `object_id` / `volume` / `state` / `visual_fingerprint` / `image` / `image_digest`。
 * 本模块此前写的是 `entries`，于是**它自己生成的每一张图，GUI 都读不到**：Host 拿到
 * 文件后只能回一句"立绘记录必须是含 records 数组的对象"，立绘状态永远停在无法判断。
 *
 * 这里保留旧的 `entries` 视图，是因为包内还有别的读者按它取值；写盘时两种形状同时
 * 写出（见 `flush`），字段语义一一对应：`character_id ↔ object_id`、
 * `path ↔ image`、`sha256 ↔ image_digest`、`key/workflow_digest ↔ visual_fingerprint`。
 * @param {Record<string, any>} item - 一条 `records` 工作项。
 * @returns {Record<string, any>} 条目视图。
 */
function recordToEntry(item) {
  if (!isPlainObject(item)) return item
  return {
    character_id: item.object_id,
    path: item.image,
    key: item.workflow_digest ?? item.visual_fingerprint,
    workflow_digest: item.workflow_digest ?? item.visual_fingerprint,
    sha256: item.image_digest,
    state: item.state,
    // **核验证据必须一起映射。** 少了这两个字段，`recordEntries()` 交给调用方的
    // 条目视图里 `verified_ref` / `waiver_ref` 就是 `undefined` —— 而 `handoff.js`
    // 正是靠它们把「已生成」与「已核验」分开（方案 8.1：生成 ≠ 核验）。
    // 丢掉它们，一份已经核验过的立绘记录会被读成「只生成过」，于是交接判定
    // 要求作者重做已经做完的核验。此前没暴露，是因为那个读者读的是旧形状
    // （raw `entries`），而旧形状里这两个字段是原样保留的。
    verified_ref: item.verified_ref,
    waiver_ref: item.waiver_ref,
  }
}

/**
 * 立绘图片路径里的卷号段（`characters/<卷>/character-illustrations/<文件>`）。
 * @param {string} path - 库内相对路径。
 * @returns {string|null} 规范化卷号，无法判断时为 `null`。
 */
function volumeOfIllustrationPath(path) {
  const parts = String(path).replace(/\\/g, '/').split('/')
  if (parts.length < 4 || parts[0] !== 'characters' || parts[2] !== ILLUSTRATION_DIRNAME) return null
  return normalizeVolumeToken(parts[1]) ?? null
}

/**
 * 条目视图 → `records` 工作项（写盘用）。
 * @param {string} path - 条目键（库内相对图片路径）。
 * @param {Record<string, any>} entry - 条目视图。
 * @returns {Record<string, any>} schema 形状的工作项。
 */
function entryToRecord(path, entry) {
  return {
    object_id: String(entry.character_id ?? ''),
    volume: volumeOfIllustrationPath(path),
    state: String(entry.state ?? 'generated'),
    // 「仅影响视觉的输入摘要」正是工作流摘要：参数一变就必须重画。
    visual_fingerprint: String(entry.workflow_digest ?? entry.key ?? ''),
    workflow_digest: entry.workflow_digest ?? entry.key ?? null,
    image: path,
    image_digest: entry.sha256 ?? null,
    ...(entry.verified_ref === undefined ? {} : { verified_ref: entry.verified_ref }),
    ...(entry.waiver_ref === undefined ? {} : { waiver_ref: entry.waiver_ref }),
  }
}

/**
 * Read the illustration record, **distinguishing missing from corrupt**.
 *
 * A corrupt record must not degrade to an empty one: that would erase every
 * ownership claim and let the author's own images be treated as "not produced by
 * this tool", or simply overwritten. Corruption is diagnosed explicitly and
 * routed into recovery.
 *
 * 两种形状都接受：`records`（schema 与 Host 的权威形状）与 `entries`（升级前
 * 写下的旧形状）。只认其中一种会把另一种判成"损坏"，而"损坏"会让
 * `executeIllustrationPlan` 直接拒绝执行——那等于把一份可读的记录变成不可用的库。
 * @param {string} root - story-bible root.
 * @returns {{status: 'missing'|'corrupt'|'ok', record: Record<string, any>, path: string, message: string}} record state.
 */
export function loadRecordState(root) {
  const target = join(String(root), RECORD_RELATIVE)
  /** @type {Record<string, any>} */
  const state = {
    status: 'missing',
    record: { version: 1, entries: [] },
    path: RECORD_RELATIVE,
    message: '',
  }
  if (!isFile(target)) return state
  let payload
  let rawNumbers
  try {
    const parsed = parse(readSourceText(target))
    payload = parsed.value
    rawNumbers = parsed.rawNumbers
  } catch (error) {
    return {
      ...state,
      status: 'corrupt',
      message: `立绘记录无法解析：${pythonExceptionName(error)}。`
        + '在修复或明确重建之前不要继续写入立绘——空记录会让旧图的所有权信息丢失',
    }
  }
  if (!isPlainObject(payload) || recordEntries(payload) === null) {
    return {
      ...state,
      status: 'corrupt',
      message: '立绘记录结构非法（顶层必须是含 records 或 entries 数组的对象）',
    }
  }
  if (rawNumbers instanceof Map) recordNumberTokens.set(payload, rawNumbers)
  return { ...state, status: 'ok', record: payload }
}

/**
 * Compatibility entry point: the record contents (an empty record when corrupt).
 *
 * New code should use {@link loadRecordState} - the record alone cannot tell
 * "no record" apart from "the record is broken".
 * @param {string} root - story-bible root.
 * @returns {Record<string, any>} record payload.
 */
export function loadRecord(root) {
  return loadRecordState(root).record
}

/**
 * The record's entries in the internal view, whichever shape the file uses.
 *
 * **只读调用方用这个**：对 `records` 形状它返回的是 `recordToEntry` 映射出来的
 * **新对象**，改它们不会写回 payload。需要**就地修改并写回**的调用方（例如
 * `joint-selfcheck` 把条目标成 verified）必须直接操作 `record.records` 里的原对象。
 *
 * @param {Record<string, any>} record - record payload.
 * @returns {Record<string, any>[]|null} entries, or `null` when neither array is present.
 */
export function recordEntries(record) {
  if (!isPlainObject(record)) return null
  if (Array.isArray(record.records)) return record.records.map(recordToEntry)
  if (Array.isArray(record.entries)) return record.entries
  return null
}

/**
 * Index a record's entries by their target path.
 * @param {Record<string, any>} record - record payload.
 * @returns {Map<string, Record<string, any>>} path -> entry, in record order.
 */
function recordIndex(record) {
  /** @type {Map<string, Record<string, any>>} */
  const index = new Map()
  for (const entry of recordEntries(record) ?? []) {
    if (isPlainObject(entry) && typeof entry.path === 'string') index.set(entry.path, entry)
  }
  return index
}

/**
 * 给失败信封补上 `plan_digest`，与成功计划**同名同形**。
 *
 * `executeIllustrationPlan` 的第一道门是摘要核对，而失败信封此前没有这个字段：
 * `illustrationPlanDigest(plan) !== undefined` 恒为真，于是「本卷找不到角色目录」
 * 这类失败在到达 `status === 'unavailable'` 那条分支之前就被报成
 * 「立绘计划摘要漂移，拒绝执行；请重新生成计划」——作者照做，重新生成，拿到的还是
 * 同一份计划，同一句话，永远出不来。真正该说的 `error_code` / `reason`
 * （例如"找不到本卷角色目录 characters/volume-07/；库中已有的卷：volume-01"）
 * 一个字都没说出口。
 * @param {Record<string, any>} plan - 信封（成功计划与失败信封共用同一套字段）。
 * @returns {Record<string, any>} 同一个对象，已补上 `plan_digest`。
 */
function sealedPlan(plan) {
  plan.plan_digest = illustrationPlanDigest(plan)
  return plan
}

/**
 * Build a deterministic illustration plan (read-only: writes nothing, touches no
 * network).
 *
 * `tags` maps `{角色 ID: "english, danbooru, tags"}`, produced by the
 * creation-side `openai_compatible_adapter`; without it the plan degrades to the
 * Chinese prose in the card.
 *
 * `requiredIds` is the volume's required character entity/object id set (from the
 * volume manifest). When given, it fixes the **denominator**: a missing material
 * or a missing image counts as a gap instead of quietly leaving the statistics.
 * @param {string} root - project root or story-bible directory.
 * @param {string} volume - volume token.
 * @param {{tags?: Record<string, string>|null, configPath?: string|null,
 *   requiredIds?: Iterable<string>|null}} [options] - plan options.
 * @returns {Record<string, any>} the plan, with `plan_digest` computed last.
 * @throws {ComfyUIError} when an existing configuration file is illegal.
 */
export function planIllustrations(root, volume, options = {}) {
  const { tags = null, configPath = null, requiredIds = null } = options
  const bible = resolveStoryBible(String(root))
  const profile = loadConfig(projectConfigPath(root, configPath))
  if (profile === null) {
    return sealedPlan({
      version: 1,
      volume,
      configured: false,
      status: 'unconfigured',
      config_path: toPosix(configPath ? String(configPath) : skillConfigPath()),
      reason: '未配置立绘：assets/config/ComfyUI.md 不存在。'
        + '「没配置」是待处理状态，不是「已完成、无待办」。',
      cards: [],
      write_set: [],
      errors: [],
      safe_to_execute: false,
      required: [],
      gaps: [],
    })
  }
  if (configPath !== null && configPath !== undefined && !isFile(String(configPath))) {
    return sealedPlan({
      version: 1,
      volume,
      configured: false,
      status: 'unconfigured',
      config_path: toPosix(configPath),
      reason: `指定的配置文件不存在：${nativePath(configPath)}；`
        + '不会回退到默认配置（那会让「换了配置却没生效」无法发现）',
      cards: [],
      write_set: [],
      errors: [],
      safe_to_execute: false,
      required: [],
      gaps: [],
    })
  }

  const roster = volumeRoster(bible, volume)
  if (!roster.ok) {
    return sealedPlan({
      version: 1,
      volume,
      configured: true,
      status: 'unavailable',
      config_path: toPosix(profile.path),
      reason: roster.message,
      error_code: roster.code,
      available_volumes: roster.available_volumes,
      cards: [],
      write_set: [],
      errors: [],
      safe_to_execute: false,
      required: [],
      gaps: [],
    })
  }

  const recordState = loadRecordState(bible)
  const index = recordIndex(recordState.record)
  /** @type {Map<string, number>} */
  const usedNames = new Map()
  /** @type {Record<string, any>[]} */
  const cards = []
  /** @type {{code: string, path: string, message: string}[]} */
  const errors = []
  /** @type {{code: string, character_id: string, path: string, message: string}[]} */
  const gaps = []
  if (recordState.status === 'corrupt') {
    errors.push({
      code: 'ILLUSTRATION_RECORD_CORRUPT',
      path: RECORD_RELATIVE,
      message: recordState.message,
    })
  }
  for (const path of roster.cards) {
    const text = readSourceText(path)
    const [metadata, issues] = parseFrontmatter(text)
    if (issues.length > 0) {
      errors.push({
        code: 'ILLUSTRATION_CARD_INVALID',
        path: basename(path),
        message: '角色卡 frontmatter 无法解析',
      })
      continue
    }
    const characterId = String(metadata?.id || '').trim()
    if (!isFullId(characterId)) {
      errors.push({
        code: 'ILLUSTRATION_CARD_ID_MISSING',
        path: basename(path),
        message: '角色卡缺少合法稳定 ID',
      })
      continue
    }
    const material = portraitMaterial(text)
    if (material.length === 0) {
      // Missing material **still counts in the denominator**: it is a gap, not
      // "no image needed". Silently excluding it would let "every required
      // character of this volume has an image" become true out of thin air.
      gaps.push({
        code: 'ILLUSTRATION_MATERIAL_MISSING',
        character_id: characterId,
        path: relativePosix(path, bible),
        message: '角色卡缺少外貌/穿衣描述，无法立绘（仍计入 required 分母）',
      })
      cards.push({
        character_id: characterId,
        name: safeIllustrationName(characterName(text, characterId), characterId),
        path: relativePosix(path, bible),
        target: null,
        filename: null,
        prompt: '',
        tag_source: 'none',
        seed: profile.seed,
        size: [...profile.size],
        key: null,
        action: 'blocked',
        blocked_by: 'ILLUSTRATION_MATERIAL_MISSING',
      })
      continue
    }
    const name = safeIllustrationName(characterName(text, characterId), characterId)
    // Same-name collision: disambiguate by id so file names inside one directory
    // stay deterministic and predictable.
    const count = (usedNames.get(name) ?? 0) + 1
    usedNames.set(name, count)
    const filename = count === 1 ? `${name}.png` : `${name}-${characterId}.png`

    const supplied = String(tags?.[characterId] || '').trim()
    const body = supplied || material.join('，')
    const positive = String(profile.get('prompt', 'positive_prefix') || '') + body

    const target = join(bible, 'characters', roster.volume, ILLUSTRATION_DIRNAME, filename)
    // The idempotency key is the digest of the **complete normalized workflow**:
    // negative prompt, scheduler, denoise, LoRA strength and clip type are all in
    // it, so a forgotten field is no longer possible.
    const workflow = buildWorkflow(profile, {
      positive,
      seed: profile.seed,
      filenamePrefix: `${ILLUSTRATION_DIRNAME}/${characterId}`,
    })
    const key = workflowDigest(workflow)
    const legacyKey = legacyIdempotencyKey({ cardText: text, profile, prompt: positive })

    const targetExists = isFile(target)
    const targetRelative = relativePosix(target, bible)
    const existing = index.get(targetRelative)
    /** @type {string} */
    let action
    let legacyMatch = false
    if (existing?.state === 'waived' && existing.waiver_ref && existing.workflow_digest === key) {
      action = 'waived'
    } else if (targetExists && existing) {
      if (existing.workflow_digest === key) {
        action = 'unchanged'
      } else if (!existing.workflow_digest && existing.key === legacyKey) {
        // A pre-upgrade record: the old key covers less, but the content really
        // did not change. Report it truthfully as an old-key match.
        action = 'unchanged'
        legacyMatch = true
      } else {
        action = 'changed'
      }
    } else if (targetExists) {
      action = 'foreign' // Not produced by this tool: report it, never overwrite.
    } else {
      action = 'create'
    }
    cards.push({
      character_id: characterId,
      name,
      // 名字被改写时留下原样：这是**内容**（卡上的标题）影响了**文件名**，改写本身
      // 必须可审计，否则"图为什么叫这个名字"就无从回答。
      ...(name === characterName(text, characterId)
        ? {}
        : { name_sanitized_from: characterName(text, characterId) }),
      path: relativePosix(path, bible),
      target: targetRelative,
      filename,
      prompt: positive,
      negative: String(profile.get('prompt', 'negative', '') || ''),
      tag_source: supplied ? 'supplied' : 'card_prose',
      seed: profile.seed,
      size: [...profile.size],
      key,
      legacy_key: legacyKey,
      legacy_key_match: legacyMatch,
      workflow,
      action,
    })
  }

  const required = [...new Set(
    [...(requiredIds ?? [])].map((item) => String(item)).filter((item) => item.trim() !== ''),
  )].sort(compareStrings)
  const covered = new Set(cards.map((item) => item.character_id))
  const missingRequired = required.filter((item) => !covered.has(item))

  const writeSet = cards
    .filter((item) => item.target && (item.action === 'create' || item.action === 'changed'))
    .map((item) => item.target)
  /** @type {Record<string, any>} */
  const plan = {
    version: 1,
    volume: roster.volume,
    configured: true,
    status: 'ready',
    config_path: toPosix(profile.path),
    // Full configuration digest: plan, execution, status and audit must all use
    // the **same** configuration.
    config_digest: digestJson(profile.toJSON()),
    roster: {
      volume: roster.volume,
      cards: roster.cards.length,
      required,
      missing_required: missingRequired,
    },
    cards: [...cards].sort((left, right) => compareStrings(
      String(left.target || left.path).toLowerCase(),
      String(right.target || right.path).toLowerCase(),
    )),
    write_set: [...writeSet].sort((left, right) => compareStrings(
      left.toLowerCase(),
      right.toLowerCase(),
    )),
    gaps,
    errors,
    record_status: recordState.status,
    safe_to_execute: writeSet.length > 0 && errors.length === 0,
  }
  plan.plan_digest = illustrationPlanDigest(plan)
  return plan
}

/**
 * Illustration **coverage statistics** for one volume: the denominator is fixed
 * to the required set, and an image must really exist.
 *
 * Three things must stay in step with the plan:
 *
 * 1. **The same configuration** - the status check must not quietly use defaults,
 *    or `--config` would report on a different parameter set than the one used;
 * 2. **The denominator is the required set** - a character with missing material
 *    still counts, and is listed separately as a gap; it must not be excluded
 *    from the statistics just because its illustration cannot be changed;
 * 3. **`generated` verifies the file** - trusting the record alone lets a deleted
 *    PNG keep reporting complete.
 *
 * An existence question deserves an existence answer, so this does not look at
 * `planIllustrations`'s `action` (which depends on the prompt, which depends on
 * external tags).
 * @param {string} root - project root or story-bible directory.
 * @param {string} volume - volume token.
 * @param {{configPath?: string|null, requiredIds?: Iterable<string>|null}} [options] - status options.
 * @returns {Record<string, any>} coverage statistics; `complete` and
 *   `ready_for_handoff` are the two verdicts callers gate on.
 * @throws {ComfyUIError} when an existing configuration file is illegal.
 */
export function illustrationStatus(root, volume, options = {}) {
  const { configPath = null, requiredIds = null } = options
  const bible = resolveStoryBible(String(root))
  const profile = loadConfig(projectConfigPath(root, configPath))
  const configured = profile !== null
  const roster = volumeRoster(bible, volume)
  const recordState = loadRecordState(bible)
  const index = recordIndex(recordState.record)

  /** @type {Record<string, any>} */
  const result = {
    configured,
    config_path: profile ? toPosix(profile.path) : null,
    config_digest: profile ? digestJson(profile.toJSON()) : null,
    volume: roster.volume || volume,
    record_status: recordState.status,
    roster_status: roster.ok ? 'ok' : roster.code,
    roster_message: roster.message,
    generatable: 0,
    generated: 0,
    missing: 0,
    missing_characters: [],
    materials_missing: [],
    unreadable: [],
    required: [],
    required_missing: [],
    orphan_records: [],
  }
  if (!roster.ok) return result

  const token = roster.volume
  const currentCards = configured ? planIllustrations(bible, token, { configPath: profile.path }).cards : []
  const prefix = `characters/${token}/${ILLUSTRATION_DIRNAME}/`
  const seenIds = new Set()
  for (const path of roster.cards) {
    const text = readSourceText(path)
    const [metadata, issues] = parseFrontmatter(text)
    if (issues.length > 0) {
      result.unreadable.push(basename(path))
      continue
    }
    const characterId = String(metadata?.id || stemOf(path)).trim()
    if (!characterId) {
      result.unreadable.push(basename(path))
      continue
    }
    seenIds.add(characterId)
    // Missing material still counts in the denominator: it is a gap to handle,
    // not "no image needed".
    if (portraitMaterial(text).length === 0) result.materials_missing.push(characterId)
    result.generatable += 1
    const currentCard = currentCards.find((card) => card.character_id === characterId)
    /** @type {[string, Record<string, any>]|null} */
    let hit = null
    for (const [key, entry] of index) {
      if (key.startsWith(prefix) && key.split('/').length === 4
        && (!currentCard || key === currentCard.target)
        && resolveAndValidateProjectPath(bible, key, 'read').ok && entry.character_id === characterId) {
        hit = [key, entry]
        break
      }
    }
    if (hit === null) {
      result.missing += 1
      result.missing_characters.push(characterId)
      continue
    }
    const [key, entry] = hit
    if ((currentCard && !['unchanged', 'waived'].includes(currentCard.action))
      || (entry.state === 'waived' && currentCard?.key !== entry.workflow_digest)) {
      result.missing += 1
      result.missing_characters.push(characterId)
      continue
    }
    if (entry.state === 'waived' && typeof entry.waiver_ref === 'string' && entry.waiver_ref.trim() !== '') continue
    const digest = entry.sha256
    const image = join(bible, key)
    if (!isFile(image)) {
      // The record exists and the file is gone: neither generated nor
      // never-generated - a gap.
      result.missing += 1
      result.missing_characters.push(characterId)
      continue
    }
    if (typeof digest === 'string' && digest && sha256FileSync(image) !== digest) {
      result.missing += 1
      result.missing_characters.push(characterId)
      continue
    }
    result.generated += 1
  }

  const required = [...new Set(
    [...(requiredIds ?? [])].map((item) => String(item)).filter((item) => item.trim() !== ''),
  )].sort(compareStrings)
  result.required = required
  result.required_missing = required.filter((item) => (
    !seenIds.has(item) || result.missing_characters.includes(item)
  ))
  // Record entries pointing into this volume's directory with no matching card:
  // leftovers from a rename or a deletion.
  for (const [key, entry] of [...index].sort(([left], [right]) => compareStrings(left, right))) {
    if (key.startsWith(prefix) && !seenIds.has(entry.character_id)) {
      result.orphan_records.push(key)
    }
  }
  const complete = configured
    && result.missing_characters.length === 0
    && result.required_missing.length === 0
    && result.materials_missing.length === 0
    && result.generatable > 0
  result.complete = complete
  result.ready_for_handoff = complete && recordState.status !== 'corrupt'
  return result
}

/**
 * Illustration audit: checks only whether the **review evidence is complete**,
 * never whether an image is faithful.
 *
 * What a script can check: whether every required character has an entry bound
 * to this volume's object, whether the image exists with a matching digest,
 * whether there is generation without verification, whether one character's
 * image is bound to another, and whether a waiver has a basis.
 * What a script **cannot** check: gender, head count, clothing or composition in
 * the image - that needs a person or an image-capable review step. This never
 * treats "the file is non-empty" as "the content is correct".
 * @param {string} root - project root or story-bible directory.
 * @param {string} volume - volume token.
 * @param {{configPath?: string|null, requiredIds?: Iterable<string>|null}} [options] - audit options.
 * @returns {Record<string, any>} findings, counts, verdict and coverage declaration.
 * @throws {ComfyUIError} when an existing configuration file is illegal.
 */
export function auditIllustrations(root, volume, options = {}) {
  const { configPath = null, requiredIds = null } = options
  const bible = resolveStoryBible(String(root))
  const status = illustrationStatus(bible, volume, { configPath, requiredIds })
  const recordState = loadRecordState(bible)
  const index = recordIndex(recordState.record)
  /** @type {{code: string, level: string, message: string, locator: string}[]} */
  const findings = []
  /**
   * Append one finding.
   * @param {string} code - stable diagnostic code.
   * @param {string} level - severity, including this module's own `pending`.
   * @param {string} message - Chinese explanation.
   * @param {string} [locator] - locatable anchor.
   * @returns {void}
   */
  const add = (code, level, message, locator = '') => {
    findings.push({ code, level, message, locator })
  }

  const token = status.volume
  if (recordState.status === 'corrupt') {
    add('ILLUSTRATION_RECORD_CORRUPT', 'error', recordState.message, RECORD_RELATIVE)
  }
  if (!status.configured) {
    add('ILLUSTRATION_UNCONFIGURED', 'pending',
      '未配置 ComfyUI：立绘是**待处理**状态，不是已完成', status.config_path || '')
  }
  if (status.roster_status !== 'ok') {
    add('ILLUSTRATION_ROSTER_UNAVAILABLE',
      status.roster_status === 'ILLUSTRATION_VOLUME_INVALID'
        || status.roster_status === 'ILLUSTRATION_VOLUME_NOT_FOUND' ? 'error' : 'pending',
      status.roster_message, `characters/${token}/`)
  }
  for (const characterId of status.missing_characters) {
    add('ILLUSTRATION_MISSING', 'error',
      `required 角色 ${characterId} 缺少可用立绘（记录或图片缺失/摘要不符）`, characterId)
  }
  for (const characterId of status.materials_missing) {
    add('ILLUSTRATION_MATERIAL_MISSING', 'error',
      `角色 ${characterId} 缺少外貌/穿衣素材，无法立绘（仍计入 required 分母）`, characterId)
  }
  for (const characterId of status.required_missing) {
    add('ROLE_REQUIRED_MISSING', 'error',
      `分卷清单里的 required 角色 ${characterId} 没有本卷立绘条目`, characterId)
  }
  for (const path of status.unreadable) {
    add('ILLUSTRATION_CARD_INVALID', 'error', '角色卡无法解析，无法确认其立绘归属', path)
  }
  for (const key of status.orphan_records) {
    add('ILLUSTRATION_ORPHAN_RECORD', 'warning',
      '记录指向本卷目录，但当前没有对应角色卡（可能改名或删卡）', key)
  }
  for (const [key, entry] of [...index].sort(([left], [right]) => compareStrings(left, right))) {
    if (token && key.startsWith(`characters/${token}/${ILLUSTRATION_DIRNAME}/`)) {
      const state = String(entry.state || 'generated')
      if (state !== 'verified' && !(state === 'waived' && entry.waiver_ref?.trim() && !status.missing_characters.includes(entry.character_id))) {
        add('ILLUSTRATION_UNVERIFIED', 'warning',
          `${key} 只有生成记录，没有当前视觉输入的核验证据：「图存在」不等于「图对」`, key)
      }
    }
  }
  const errors = findings.filter((item) => item.level === 'error')
  return {
    volume: status.volume,
    config_digest: status.config_digest,
    status,
    findings,
    error_count: errors.length,
    warning_count: findings.length - errors.length,
    passed: errors.length === 0,
    coverage: {
      checked: ['required 覆盖', '图片存在与摘要', '记录结构', '生成/核验状态'],
      not_checked: ['图片的视觉内容（性别、人数、服装、构图）——需人工或图像模型审阅'],
    },
  }
}

/**
 * Plan digest, covering every plan field except the digest itself.
 * @param {Record<string, any>} plan - plan from {@link planIllustrations}.
 * @returns {string} lowercase hex digest.
 */
export function illustrationPlanDigest(plan) {
  /** @type {Record<string, any>} */
  const payload = {}
  for (const [key, value] of Object.entries(plan)) {
    if (key !== 'plan_digest') payload[key] = value
  }
  return digestJson(payload)
}

/**
 * Generate and write the illustrations of an already-confirmed plan (atomic
 * writes; the digest is re-checked before anything runs).
 *
 * `backend` must implement `render(workflow, {deadlineSeconds})` and return PNG
 * bytes; tests inject a fake backend and run the whole chain offline.
 * @param {Record<string, any>} plan - plan from {@link planIllustrations}.
 * @param {{root: string, backend: {render: Function}, generatedAt: string}} options - execution options.
 * @param {string} options.root - project root or story-bible directory.
 * @param {{render: (workflow: Record<string, any>, options: {deadlineSeconds: number}) => Buffer}} options.backend - renderer.
 * @param {string} options.generatedAt - generation date recorded in the entry; the module never reads a clock.
 * @param {(target: string) => void} [options.onCheckpoint] - notified only after both image and record are durable.
 * @returns {{written: string[], skipped: string[], failed: {target: string, error: string}[], record: string, complete: boolean}} batch result.
 * @throws {ComfyUIError} when the plan is not configured, has drifted, is flagged
 *   with errors, is unavailable, or when the record is corrupt or the
 *   configuration vanished or story-bible is a reparse point.
 */
export async function executeIllustrationPlan(plan, options) {
  const { root, backend, generatedAt } = options
  if (!plan?.configured) throw new ComfyUIError(String(plan?.reason || '未配置立绘'))
  if (illustrationPlanDigest(plan) !== plan.plan_digest) {
    throw new ComfyUIError('立绘计划摘要漂移，拒绝执行；请重新生成计划')
  }
  const recordState = loadRecordState(resolveStoryBible(String(root)))
  if (recordState.status === 'corrupt') {
    // A corrupt record is not an empty one: an empty record would make the next
    // written image the only record, losing every earlier ownership claim (and
    // "[it is] not mine" leads to overwrites later).
    throw new ComfyUIError(
      `ILLUSTRATION_RECORD_CORRUPT：${RECORD_RELATIVE} ${recordState.message}；`
      + '请先修复或按明确的重建计划处理，不要直接继续写入',
    )
  }
  if (plan.errors && plan.errors.length > 0) {
    const codes = plan.errors.map((item) => String(item?.code)).join('、')
    throw new ComfyUIError(`立绘计划包含错误，拒绝执行：${codes}`)
  }
  if (plan.status === 'unavailable' || plan.status === 'unconfigured') {
    throw new ComfyUIError(`${plan.error_code || 'ILLUSTRATION_UNAVAILABLE'}：`
      + `${plan.reason || '立绘计划不可执行'}`)
  }
  const profile = loadConfig(plan.config_path)
  if (profile === null) throw new ComfyUIError('配置文件在执行前消失，拒绝执行')

  const bible = resolveStoryBible(String(root))
  if (isReparsePoint(bible)) {
    throw new ComfyUIError(`story-bible 不能是符号链接或 Junction：${bible}`)
  }
  const deadline = Number(profile.get('comfyui', 'timeout_seconds', 600))

  const index = recordIndex(recordState.record)
  const tokens = recordNumberTokens.get(recordState.record)
  const recordPath = join(bible, RECORD_RELATIVE)
  const currentRecordDigest = () => {
    if (!existsSync(recordPath)) return null
    // An unusable record target still goes through the existing atomic-write
    // failure and image rollback path; changes to that target are also detected.
    try { return sha256FileSync(recordPath) }
    catch (error) { return `unreadable:${error.code}` }
  }
  let expectedRecordDigest = currentRecordDigest()
  /** @type {string[]} */
  const written = []
  /** @type {string[]} */
  const skipped = []
  /** @type {{target: string, error: string}[]} */
  const failed = []

  // 写盘前先把**全部**目标路径核对一遍，而不是在循环里逐个发现：一个非法目标必须
  // 让这一批一张都不写，而不是"前面几张已经落盘了才报错"。判据与 `lib/paths.js`
  // 对普通写入者的判据相同（拒绝绝对路径、`..` 上跳、盘符、NTFS 备用数据流、
  // Windows 设备名、尾点尾空格），再加上本模块自己的落点形状
  // `characters/<卷>/character-illustrations/<文件>.png`。
  // 计划是**外部输入**（`--plan-in` 可以读一份手写的 JSON），摘要核对只防漂移、
  // 不防篡改，所以路径必须在这里自己判。
  for (const item of plan.cards ?? []) {
    if (item.action !== 'create' && item.action !== 'changed') continue
    const relativeTarget = String(item.target ?? '')
    const parts = relativeTarget.split('/')
    const shaped = parts.length === 4
      && parts[0] === 'characters'
      && parts[2] === ILLUSTRATION_DIRNAME
      && normalizeVolumeToken(parts[1]) !== undefined
    if (!isSafeRelativePath(relativeTarget) || !shaped) {
      throw new ComfyUIError(
        `立绘计划的目标路径不是 story-bible 内的合法落点，拒绝执行：${pythonRepr(relativeTarget)}；`
        + `应形如 characters/<卷>/${ILLUSTRATION_DIRNAME}/<角色>.png`,
      )
    }
  }

  /**
   * Write the record after **every** image.
   *
   * Flushing once for the whole batch would turn the images of a partially failed
   * batch into unrecorded `foreign` files; a per-image checkpoint is what makes a
   * rerun continue where it stopped.
   *
   * 写出的文件同时带 `records`（schema 与 Host 的权威形状）与 `entries`（旧形状，
   * 包内既有读者按它取值）。见 {@link recordToEntry}。
   * @returns {void}
   */
  const flush = () => {
    const keys = [...index.keys()].sort(compareStrings)
    const payload = {
      schema_version: 1,
      contract_version: CONTRACT_VERSION,
      records: keys.map((key) => entryToRecord(key, index.get(key))),
      entries: keys.map((key) => index.get(key)),
    }
    atomicWriteText(join(bible, RECORD_RELATIVE), dumps(payload, {
      indent: '  ',
      trailingNewline: true,
      rawNumbers: tokens ?? null,
    }))
    expectedRecordDigest = currentRecordDigest()
  }

  for (const item of plan.cards ?? []) {
    if (item.action !== 'create' && item.action !== 'changed') {
      skipped.push(String(item.target || item.path))
      continue
    }
    const workflow = item.workflow || buildWorkflow(profile, {
      positive: String(item.prompt),
      seed: Number(item.seed),
      // Let ComfyUI's own output/ file name match the character too, so images
      // can be checked on a real machine.
      filenamePrefix: `${ILLUSTRATION_DIRNAME}/${item.character_id}`,
    })
    let payload
    try {
      if (currentRecordDigest() !== expectedRecordDigest) {
        throw new ComfyUIError('立绘记录已变化，请重新预览；拒绝覆盖作者的新核验证据')
      }
      payload = await backend.render(workflow, { deadlineSeconds: deadline })
      if (currentRecordDigest() !== expectedRecordDigest) {
        throw new ComfyUIError('等待图片期间立绘记录已变化，请重新预览；拒绝写入迟到结果')
      }
    } catch (error) {
      // One failure must never erase the other successes.
      failed.push({
        target: String(item.target),
        error: `${error?.name ?? 'Error'}: ${error?.message ?? error}`,
      })
      continue
    }
    if (!payload || payload.length === 0) {
      failed.push({ target: String(item.target), error: '后端返回空图像' })
      continue
    }
    if (!isPng(payload)) {
      // 「非空」不等于「是图片」：把错误页写成 <角色>.png 并记下它的摘要，会让
      // illustrationStatus 因为摘要相符而报 generated —— 一张错的图被报成已完成。
      failed.push({
        target: String(item.target),
        error: `后端返回的不是 PNG（${payload.length} 字节）：拒绝落盘`,
      })
      continue
    }
    const target = join(bible, String(item.target))
    atomicWriteBytes(target, payload)
    index.set(String(item.target), {
      character_id: item.character_id,
      name: item.name,
      path: String(item.target),
      key: item.key,
      // The full workflow digest: same source as `key`, but a distinct meaning,
      // so an audit can check it directly.
      workflow_digest: item.key,
      sha256: createHash('sha256').update(payload).digest('hex'),
      model: profile.get('model', 'diffusion'),
      lora: profile.get('model', 'lora') || '',
      steps: Number(profile.get('sampling', 'steps')),
      cfg: profile.get('sampling', 'cfg'),
      sampler: profile.get('sampling', 'sampler'),
      negative: String(profile.get('prompt', 'negative', '') || ''),
      size: [...profile.size],
      seed: Number(item.seed),
      prompt: String(item.prompt),
      tag_source: String(item.tag_source),
      source_card: String(item.path),
      generated_at: generatedAt,
      state: 'generated',
    })
    try {
      flush()
    } catch (error) {
      // 图已经落盘、记录却没写进去：这个文件在**下一次**运行里会被判成
      // `foreign`（有图、无记录）——`foreign` 只报告、绝不覆盖，于是这张图永远
      // 既不会被重新生成，也不会被认领，本卷的 `complete` 再也到不了。
      // 只有 `create` 能安全回退：这一批之前目标本来就不存在，删掉它就是把状态
      // 还原成"还没生成"。`changed` 的旧图已经被新图替换，删了反而是真丢数据，
      // 而记录里留着旧摘要，重跑会按 `changed` 重新生成——那条路自己会收敛。
      if (item.action === 'create') {
        try {
          unlinkSync(target)
        } catch {
          // 删不掉时保留图：无主的图至少还能被人看见，报错里已经点出它是谁。
        }
      }
      throw new ComfyUIError(
        `${RECORD_RELATIVE} 写入失败，已停止本批：${error?.message ?? error}；`
        + `刚生成的 ${String(item.target)} 尚未进入记录`,
      )
    }
    written.push(String(item.target))
    if (typeof options.onCheckpoint === 'function') options.onCheckpoint(String(item.target))
  }

  return {
    written: [...written].sort(compareStrings),
    skipped: [...skipped].sort(compareStrings),
    failed,
    record: RECORD_RELATIVE,
    // Never claim the whole batch is complete while something failed: a missing
    // image must not pass as done.
    complete: failed.length === 0,
  }
}
