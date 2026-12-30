/**
 * Volume normalization, object-identity routing, and project contract version.
 *
 * This module is the **only** place that decides which directory an object lands
 * in. Every writer (P2 card creation, tavern import, per-volume preparation, the
 * plan executor) must call {@link objectPath} rather than joining
 * `characters/<volume>/<id>.md` itself; before this was centralized, P2 wrote
 * `characters/` while P6a wrote `characters/<volume>/`, so one batch of
 * characters had two competing authoritative states.
 *
 * Three dimensions are distinct and all are required:
 *
 * - `type` - object category, which decides the **directory** and field structure;
 * - `card_tier` - authority level (primary / secondary), which decides conflict
 *   handling and adoption eligibility;
 * - `scope` - time range (global / volume), which together with `volume` decides
 *   whether the object applies to the current volume.
 *
 * Identity carries two fields that cannot substitute for each other:
 *
 * - `id` - the file object's unique id (`CHAR-A-V01`), unique across the library;
 * - `entity_id` - the entity id that does not change across volumes (`CHAR-A`),
 *   a reference that never stores dynamic state.
 *
 * @module story-bible/object-paths
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Contract version written by the current protocol.
 *
 * A library that does not declare a version is treated as
 * {@link LEGACY_CONTRACT_VERSION}: an old library is inventoried **read-only**
 * rather than reported as broken for its historical layout, while a new library
 * is held to the strict rules.
 *
 * Version history:
 *
 * - `1`: before the per-volume identity contract. Root-level character bodies,
 *   no `scope`/`volume`, and no volume manifest were all legal.
 * - `2`: the per-volume identity contract. Unique path routing, characters by
 *   volume, the manifest as the `required` authority, the adoption state machine.
 * - `3`: **verifiability of evidence and state**. An import batch may only be
 *   written as complete after post-execution verification (planning may reach
 *   `ready_to_apply` at most); candidates and coverage records must carry
 *   traceable evidence (source revision + segment key + expected digest); a
 *   volume's character preparation must be recomputed from actual content and
 *   eligibility rather than inferred from "a file exists".
 *
 * The first two versions behave unchanged under v3: v3 tightens *when a
 * completion claim is allowed*, not which directories exist. A v2 library is
 * read as v2 and a v3 library as v3, and neither is reported as an error.
 */
export const CONTRACT_VERSION = 3
/** The previous contract. Versions at or below it are read under pre-{@link CONTRACT_VERSION} rules. */
export const PREVIOUS_CONTRACT_VERSION = 2
/** The version assumed when a library declares nothing. */
export const LEGACY_CONTRACT_VERSION = 1
/** Lowest version readable from the declaration alone. */
export const MIN_READABLE_CONTRACT_VERSION = 1

/** Version → the rule that version introduced, so `>= 2` style comparisons live in one place. */
export const CONTRACT_VERSION_RULES = Object.freeze({
  1: '无分卷身份契约（只读盘点）',
  2: '分卷身份契约：唯一路径路由、角色按卷、清单为 required 权威、采用状态机',
  3: '证据契约：完成状态只能由执行后复核产生，候选/覆盖/准备状态必须可重算',
})

/** Key holding the contract version inside `_meta/建库进度.json`. */
export const CONTRACT_VERSION_FIELD = 'contract_version'

/** Progress file path relative to the story-bible root. */
export const PROGRESS_PATH = '_meta/建库进度.json'

/**
 * Volume directory name pattern.
 *
 * The width is deliberately not fixed at two digits: `09→10` and `99→100` must
 * both hold, so no code may slice a fixed two-character prefix.
 */
export const VOLUME_DIR_PATTERN = '^volume-[0-9]{2,}$'
/** Compiled form of {@link VOLUME_DIR_PATTERN}. */
export const VOLUME_DIR_RE = new RegExp(VOLUME_DIR_PATTERN)

const VOLUME_TOKEN_RE = /^(volume|vol|v)?[-_ ]?([0-9]+)$/i

/** Scope value for objects that apply to the whole book. */
export const SCOPE_GLOBAL = 'global'
/** Scope value for objects that apply to one volume. */
export const SCOPE_VOLUME = 'volume'
/** Every legal scope value. */
export const SCOPES = Object.freeze([SCOPE_GLOBAL, SCOPE_VOLUME])

/**
 * Object type → type root directory under story-bible.
 *
 * Only types with clear directory ownership are listed. Other artifacts
 * (ledgers, indexes, volume outlines) return `undefined`, meaning "routing does
 * not own this", so unifying the router did not drag chapter cards into the
 * per-volume entity directories.
 */
export const TYPE_DIRECTORIES = Object.freeze({
  character: 'characters',
  'world-domain': 'world',
  'plot-arc': 'plot',
  faction: 'factions',
  location: 'locations',
  'item-or-ability': 'items',
})

/** Types managed per volume by default. */
export const DEFAULT_VOLUME_SCOPED_TYPES = Object.freeze(new Set(Object.keys(TYPE_DIRECTORIES)))

/**
 * Types whose bodies may not sit in the type root directory.
 *
 * `characters/` is a container only: a character body must be stored per volume,
 * because a root-level character body is exactly the entry point that makes the
 * current-state lookup fall back to a stale card.
 */
export const CONTAINER_ONLY_TYPES = Object.freeze(new Set(['character']))

/**
 * State basis values: which point in time the current volume's state derives from.
 *
 * - `committed-ending` - the ending state of the previous volume's **committed** text;
 * - `planned-ending` - a pre-planning draft, never to be treated as having happened;
 * - `volume-start` - the start of this volume;
 * - `initial` - first creation.
 */
export const STATE_BASIS_VALUES = Object.freeze([
  'initial',
  'volume-start',
  'volume-range-start',
  'committed-ending',
  'planned-ending',
])

/**
 * Secondary-card adoption state machine: candidate → compatible → adopted, or excluded.
 * Each `entity_id + volume` pair allows exactly one effective character state object.
 */
export const ADOPTION_STATUSES = Object.freeze(['candidate', 'compatible', 'adopted', 'excluded'])

/**
 * Normalize every accepted volume spelling into `volume-NN`, or return `undefined`.
 *
 * Accepts `1` / `01` / `09` / `99` / `100` / `volume-01` / `vol-9` / `V01`.
 * Numbering has **no two-digit ceiling**: 99→100 must keep working, so the width
 * is re-rendered from the integer rather than sliced. Non-positive numbers,
 * booleans (`true` is an `int` subclass in Python and would otherwise read as
 * volume 1), and anything containing a non-digit return `undefined` — guessing a
 * volume number is far more dangerous than reporting an error.
 * @param {unknown} value - volume number or token.
 * @returns {string|undefined} normalized token, or `undefined`.
 */
export function normalizeVolumeToken(value) {
  if (typeof value === 'boolean' || value === null || value === undefined) return undefined
  let number
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return undefined
    number = value
  } else if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return undefined
    const match = VOLUME_TOKEN_RE.exec(text)
    if (match === null) return undefined
    number = Number.parseInt(match[2], 10)
  } else {
    return undefined
  }
  if (number < 1) return undefined
  return `volume-${String(number).padStart(2, '0')}`
}

/**
 * `volume-07` → `7`; `undefined` for an illegal token.
 * @param {unknown} token - volume token.
 * @returns {number|undefined} volume number, or `undefined`.
 */
export function volumeNumber(token) {
  const normalized = normalizeVolumeToken(token)
  if (normalized === undefined) return undefined
  return Number.parseInt(normalized.split('-')[1], 10)
}

/**
 * Whether a string is a legal volume directory name.
 * @param {unknown} value - candidate directory name.
 * @returns {boolean} whether it matches `volume-NN`.
 */
export function isVolumeDirName(value) {
  return typeof value === 'string' && VOLUME_DIR_RE.test(value.trim())
}

/**
 * Root directory for an object type, or `undefined` when unregistered.
 * @param {unknown} objectType - object type.
 * @returns {string|undefined} type root directory.
 */
export function typeDirectory(objectType) {
  if (typeof objectType !== 'string') return undefined
  return TYPE_DIRECTORIES[objectType.trim()]
}

/**
 * Whether an object id can safely serve as a file name stem.
 *
 * Path separators, `..`, drive letters, wildcards, and control characters are
 * refused: an id like `CHAR-A/../../x` would separate "the path the unique
 * router computed" from where the file actually lands, which is a back door
 * around routing. Chinese ids (`CHAR-沈砚`) are accepted — a naming convention
 * must not reject an already-legal identity.
 * @param {unknown} value - candidate id.
 * @returns {boolean} whether the id is routable.
 */
export function isRoutableObjectId(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (text === '' || text !== value) return false
  if (text.length > 120) return false
  for (const character of '\\/:*?"<>|') {
    if (text.includes(character)) return false
  }
  for (const character of text) {
    if (character.codePointAt(0) < 32) return false
  }
  if (text === '.' || text === '..' || text.includes('..')) return false
  return true
}

/**
 * Directory for an object, as a story-bible-relative path with no leading or
 * trailing separator.
 *
 * A missing `scope` is treated as **volume**: under the current protocol an
 * absent scope must not be inferred as global, because `global` has to be an
 * explicit registration and adoption decision. `scope=global` requires a
 * registered type and is refused for {@link CONTAINER_ONLY_TYPES}.
 * @param {unknown} objectType - object type.
 * @param {{scope?: unknown, volume?: unknown}} options - scope and volume.
 * @returns {string|undefined} directory path, or `undefined` when unroutable.
 */
export function objectDirectory(objectType, options = {}) {
  const base = typeDirectory(objectType)
  if (base === undefined) return undefined
  let scope = options.scope
  if (scope === null || scope === undefined || scope === '') scope = SCOPE_VOLUME
  if (scope === SCOPE_GLOBAL) {
    if (typeof objectType === 'string' && CONTAINER_ONLY_TYPES.has(objectType.trim())) return undefined
    return base
  }
  if (scope !== SCOPE_VOLUME) return undefined
  const token = normalizeVolumeToken(options.volume)
  if (token === undefined) return undefined
  return `${base}/${token}`
}

/**
 * The only landing path for an object body card.
 *
 * Returns `undefined` when any precondition fails, leaving the caller to report
 * its own diagnostic rather than inventing a path.
 * @param {unknown} objectType - object type.
 * @param {{scope?: unknown, volume?: unknown, objectId?: unknown}} options - scope, volume, and id.
 * @returns {string|undefined} story-bible-relative path.
 */
export function objectPath(objectType, options = {}) {
  const directory = objectDirectory(objectType, { scope: options.scope, volume: options.volume })
  if (directory === undefined) return undefined
  if (!isRoutableObjectId(options.objectId)) return undefined
  return `${directory}/${String(options.objectId).trim()}.md`
}

/** Volume instance id suffix (`-V01`). */
export const VOLUME_SUFFIX_RE = /-V([0-9]{2,})$/

/**
 * Split `CHAR-A-V01` into `['CHAR-A', 'volume-01']`; the second item is
 * `undefined` when there is no suffix.
 * @param {unknown} baseId - candidate object id.
 * @returns {[string, string|undefined]} entity id and volume token.
 */
export function splitVolumeSuffix(baseId) {
  const text = String(baseId ?? '').trim()
  const match = VOLUME_SUFFIX_RE.exec(text)
  if (match === null) return [text, undefined]
  const token = normalizeVolumeToken(match[1])
  if (token === undefined) return [text, undefined]
  return [text.slice(0, match.index), token]
}

/**
 * Derive the stable entity id from an object id, stripping an existing volume suffix.
 *
 * This must be centralized: `CHAR-A-V01` run through "add a volume suffix" a
 * second time becomes `CHAR-A-V01-V01`, so a re-run of one import creates two
 * cards for the same entity and the stable identity drifts.
 * @param {unknown} objectId - object id.
 * @returns {string} entity id.
 */
export function entityIdOf(objectId) {
  return splitVolumeSuffix(objectId)[0]
}

/**
 * The only `entity_id + volume → object_id` allocator.
 *
 * Idempotent by construction: an input that is already this volume's object id
 * is returned unchanged, and an input from another volume has its suffix stripped
 * first, so `CHAR-A-V01` under `volume-02` yields `CHAR-A-V02` rather than
 * `CHAR-A-V01-V02`.
 * @param {unknown} entityId - stable entity id.
 * @param {unknown} volume - target volume.
 * @returns {string|undefined} volume-scoped object id.
 */
export function volumeObjectId(entityId, volume) {
  const token = normalizeVolumeToken(volume)
  if (token === undefined) return undefined
  const base = splitVolumeSuffix(entityId)[0]
  if (!isRoutableObjectId(base)) return undefined
  return `${base}-V${token.split('-')[1]}`
}

/**
 * `(object_id, path)` for a volume-scoped object.
 *
 * A caller that receives `[undefined, undefined]` knows the volume was illegal,
 * the type unregistered, or the entity id carried path characters, and reports
 * its own diagnostic instead of guessing a path.
 * @param {unknown} objectType - object type.
 * @param {{volume?: unknown, entityId?: unknown, scope?: unknown}} options - volume, entity, scope.
 * @returns {[string|undefined, string|undefined]} object id and path.
 */
export function volumeObjectPath(objectType, options = {}) {
  const objectId = volumeObjectId(options.entityId, options.volume)
  if (objectId === undefined) return [undefined, undefined]
  const scope = options.scope === undefined ? SCOPE_VOLUME : options.scope
  return [objectId, objectPath(objectType, { scope, volume: options.volume, objectId })]
}

/**
 * Read `(scope, volume)` from frontmatter metadata; missing values stay undeclared.
 * @param {Record<string, unknown>} metadata - parsed frontmatter.
 * @returns {[string|undefined, string|undefined]} normalized scope and volume.
 */
export function expectedScopeFor(metadata) {
  const scope = metadata?.scope
  const volume = metadata?.volume
  const normalizedScope = typeof scope === 'string' && SCOPES.includes(scope) ? scope : undefined
  return [normalizedScope, normalizeVolumeToken(volume)]
}

/**
 * @typedef {object} RoutingReport
 * @property {boolean} checked - false when routing does not own this object.
 * @property {boolean} ok - whether the actual path satisfies the routing rules.
 * @property {string|null} expected - expected directory.
 * @property {string|null} actual - directory the object actually sits in.
 * @property {string|null} volume_in_path - volume directory found in the path.
 * @property {string} reason - Chinese explanation, empty when acceptable.
 */

/**
 * Whether an object's actual path matches type/scope/volume routing.
 *
 * `checked: false` reports "routing does not own this object" — an unregistered
 * type, a ledger, or a chapter card — rather than pretending the check passed.
 * @param {string} relative - story-bible-relative path.
 * @param {Record<string, unknown>} metadata - parsed frontmatter.
 * @returns {RoutingReport} routing report.
 */
export function pathMatchesRouting(relative, metadata) {
  const parts = String(relative).replace(/\\/g, '/').split('/').filter((part) => part !== '')
  const objectType = metadata?.type
  const base = typeDirectory(objectType)
  /** @type {RoutingReport} */
  const report = {
    checked: false,
    ok: true,
    expected: null,
    actual: null,
    volume_in_path: null,
    reason: '',
  }
  if (base === undefined || parts.length === 0) return report
  const [scope, declaredVolume] = expectedScopeFor(metadata)
  // A volume-looking first level under the type directory is read as a volume instance.
  let volumeInPath = null
  if (parts.length >= 2 && parts[0] === base && isVolumeDirName(parts[1])) volumeInPath = parts[1]
  report.checked = true
  report.actual = parts.slice(0, -1).join('/')
  report.volume_in_path = volumeInPath
  const effectiveScope = scope ?? SCOPE_VOLUME
  if (effectiveScope === SCOPE_GLOBAL) {
    report.expected = base
    report.ok = volumeInPath === null
    if (!report.ok) {
      report.reason = `scope=global 的对象必须放在类型根目录 ${base}/，实际在 ${base}/${volumeInPath}/——卷目录本身不能证明全局作用域`
    }
    return report
  }
  const expectedVolume = declaredVolume ?? volumeInPath
  report.expected = objectDirectory(objectType, { scope: SCOPE_VOLUME, volume: expectedVolume }) ?? null
  if (declaredVolume === undefined) {
    report.ok = false
    report.reason = volumeInPath === null
      ? `${objectType} 是按卷管理的对象，必须声明 volume 并落在 ${base}/volume-NN/`
      : `${objectType} 是按卷管理的对象，必须声明 volume（如 volume: volume-01）；只把文件放进 ${base}/${volumeInPath}/ 不足以证明卷归属`
    return report
  }
  if (volumeInPath === null) {
    report.ok = false
    report.reason = `${objectType} 的 volume 是 ${declaredVolume}，正文卡必须落在 ${base}/${declaredVolume}/，不能留在类型根目录 ${base}/`
    return report
  }
  if (volumeInPath !== declaredVolume) {
    report.ok = false
    report.reason = `路径卷号与元数据卷号不一致：路径 ${base}/${volumeInPath}/，元数据 volume: ${declaredVolume}`
  }
  return report
}

/**
 * Read a project's contract version, defaulting to {@link LEGACY_CONTRACT_VERSION}.
 *
 * Defaulting to legacy is deliberate: an old library may hold confirmed
 * first-volume cards, root-level drafts, historical generation summaries, and
 * illustrations, and treating them all as errors before migration has run would
 * make the library unusable. A bootstrap-created library writes
 * {@link CONTRACT_VERSION} explicitly.
 *
 * A version **higher** than this implementation supports is returned unchanged
 * rather than clamped, so {@link contractVersionPosition} can report
 * `unsupported` honestly instead of silently downgrading a more compliant
 * library to this version and then failing it in strict mode.
 * @param {string} storyBibleRoot - story-bible directory.
 * @returns {number} declared contract version.
 */
export function readContractVersion(storyBibleRoot) {
  const path = join(storyBibleRoot, PROGRESS_PATH)
  let payload
  try {
    const text = readFileSync(path, 'utf8')
    payload = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)
  } catch {
    return LEGACY_CONTRACT_VERSION
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return LEGACY_CONTRACT_VERSION
  const version = payload[CONTRACT_VERSION_FIELD]
  if (typeof version === 'boolean' || !Number.isInteger(version)) return LEGACY_CONTRACT_VERSION
  return version >= 1 ? version : LEGACY_CONTRACT_VERSION
}

/**
 * Classify a declared version as `legacy`, `previous`, `supported`, or `unsupported`.
 *
 * The four classes must stay distinct, because the setting-side audit and the
 * writing-side compatibility check share this verdict:
 *
 * - `legacy` - undeclared or below {@link PREVIOUS_CONTRACT_VERSION}: read-only
 *   inventory;
 * - `previous` - an explicitly declared lower version (currently v2). It is
 *   still a **strict per-volume identity contract** read under v2 rules; only
 *   the v3 evidence tightening is absent. Failing this class would break every
 *   existing project on the day a version ships;
 * - `supported` - equal to {@link CONTRACT_VERSION}: every rule applies;
 * - `unsupported` - newer than this implementation: stop and ask for an upgrade.
 * @param {unknown} version - declared version.
 * @returns {'legacy'|'previous'|'supported'|'unsupported'} classification.
 */
export function contractVersionPosition(version) {
  if (typeof version === 'boolean' || !Number.isInteger(version)) return 'legacy'
  if (version > CONTRACT_VERSION) return 'unsupported'
  if (version >= CONTRACT_VERSION) return 'supported'
  if (version >= PREVIOUS_CONTRACT_VERSION) return 'previous'
  return 'legacy'
}

/**
 * Whether a library is under the strict per-volume identity contract (v2 and above).
 *
 * This must not be written as `>= CONTRACT_VERSION`: that would drop every
 * library declaring v2 into the old permissive branch on the day v3 ships, so a
 * version upgrade would degrade libraries into "not validated" — the worst kind
 * of semantic drift. Strict mode starts at the version that introduced it.
 * @param {string} storyBibleRoot - story-bible directory.
 * @returns {boolean} whether strict routing rules apply.
 */
export function isNewContract(storyBibleRoot) {
  return readContractVersion(storyBibleRoot) >= PREVIOUS_CONTRACT_VERSION
}

/**
 * Whether the evidence contract applies (v3 and above).
 *
 * A v2 library is not forced into this layer: its batch status files may predate
 * the `written`/`verification` evidence fields, and applying v3 rules to a
 * historical library would report a false inconsistency. New writes always
 * produce v3 evidence regardless.
 * @param {string} storyBibleRoot - story-bible directory.
 * @returns {boolean} whether completion claims require recomputable evidence.
 */
export function requiresEvidenceContract(storyBibleRoot) {
  return readContractVersion(storyBibleRoot) >= CONTRACT_VERSION
}

/** Module self-reference, used by tests that need the module URL. */
export const MODULE_URL = pathToFileURL(import.meta.url).href
