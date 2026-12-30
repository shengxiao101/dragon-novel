/**
 * Editing a stored preset revision.
 *
 * Why this exists (audit P1-2b / P1-2c / P1-2d). The preset screen could **read** a
 * revision and compile it, and nothing more: there was no way to import one from the
 * interface, no way to reorder or toggle the preset's own prompts, and no way to
 * change a sampling value. So the screen was a viewer for a library that only the
 * command line could fill.
 *
 * ## An edit is a new revision, and its raw is the edited text
 *
 * `saveRevision` refuses to reuse an occupied revision number, so an edit lands as a
 * new revision with the previous one untouched. The **raw** of the new revision is
 * the edited JSON, not the file that was originally imported — and that is the
 * correct meaning: each revision's raw is *that revision's* source of truth. The
 * import revision still holds the imported file byte-for-byte, which is what
 * `exportRaw` promises for it.
 *
 * The id is preserved because `createRevision` derives it from `sourceName`, and the
 * edit reuses the record's own `sourceName` — so an edit lands on the same preset
 * rather than creating a second one beside it.
 *
 * ## Prompt order is the preset's, not the compiler's
 *
 * §7.2's order manager is about the preset's `prompt_order` block: which prompts are
 * enabled and in what sequence. That is a different thing from the compiled
 * `messages` the prompts tab shows, and the two must not be confused — the compiled
 * list is the *result*, and this is the *input*.
 *
 * @module host/preset-editor
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename, extname, join } from 'node:path'

import { createRevision, listRevisions, loadRevision, presetDir, presetId, saveRevision } from '../compat/preset-revision.js'
import { atomicWriteJson, readTextIfExists } from '../lib/fsx.js'
import { promptOrderSelection, replacePromptOrder } from '../compat/prompt-order.js'

/** Bias-library sidecar stored next to, but outside, the imported OpenAI preset. */
export const PRESET_LOGIT_BIAS_FILE = 'logit-bias.json'

const MAX_LOGIT_BIAS_PRESETS = 100
const MAX_LOGIT_BIAS_ENTRIES = 1000
const MAX_LOGIT_BIAS_TEXT_LENGTH = 16384
const MAX_LOGIT_BIAS_BYTES = 16 * 1024 * 1024

/** API presets keep fields at the root; only Prompt Manager bundles wrap data. */
function editablePresetData(record) {
  const normalized = record?.normalized ?? {}
  return record?.sourceFormat === 'prompt_manager_bundle' ? (normalized.data ?? {}) : normalized
}

/**
 * Save a revision's `data` block as a **new** revision.
 *
 * `data` is **authoritative, not a patch**: what the caller passes is what the new
 * revision's `data` contains. That matters because a merge over the record's own
 * `data` cannot express a **deletion** — spreading the record back in restores the
 * very key the caller just removed, which is exactly what happened when this merged
 * instead of replacing, and it made `setSampling`'s `null` (remove) silently
 * ineffective for every key that had ever been written.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, revision, data }`, where `data` **replaces** the
 *   revision's `normalized.data`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number, previousRevision: number}} the outcome.
 */
export function updateRevision(root, request) {
  const failure = { ok: false, reason: '', id: '', revision: 0, previousRevision: 0 }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const id = typeof request?.id === 'string' ? request.id : ''
  if (id === '') return { ...failure, reason: '缺少 id' }
  if (request?.data === null || typeof request?.data !== 'object' || Array.isArray(request?.data)) {
    return { ...failure, reason: 'data 必须是对象（修订的 normalized.data）' }
  }
  let record
  try {
    record = loadRevision(root, id, Number.isInteger(request.revision) ? request.revision : undefined)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const normalized = record.normalized !== null && typeof record.normalized === 'object' ? record.normalized : {}
  const next = record.sourceFormat === 'prompt_manager_bundle'
    ? { ...normalized, data: request.data }
    : request.data
  try {
    // `createRevision` parses the raw text and derives the id from the source name,
    // so passing the record's own `sourceName` keeps the edit on this preset.
    const created = createRevision({
      sourceName: record.sourceName,
      rawFormat: record.sourceFormat,
      rawText: `${JSON.stringify(next, null, 2)}\n`,
      projectId: record.projectId,
      existingRevisions: listRevisions(root, id),
    })
    const saved = saveRevision(root, created)
    return { ok: true, reason: '', id: saved.id, revision: saved.revision, previousRevision: record.revision }
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error), previousRevision: record.revision }
  }
}

/**
 * Toggle one prompt in the preset's order block.
 *
 * A known prompt the order block does not mention is **appended with the requested state** rather than
 * ignored: the block is what the compiler walks, so a prompt outside it would be
 * silently invisible, and an author who just enabled it would see nothing happen.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, revision, identifier, enabled }`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number}} the outcome.
 */
export function setPromptEnabled(root, request) {
  const failure = { ok: false, reason: '', id: '', revision: 0, previousRevision: 0 }
  const identifier = typeof request?.identifier === 'string' ? request.identifier : ''
  if (identifier === '') return { ...failure, reason: '缺少 identifier' }
  let record
  try {
    record = loadRevision(root, request.id, Number.isInteger(request.revision) ? request.revision : undefined)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const data = editablePresetData(record)
  if (!Array.isArray(data.prompts) || !data.prompts.some(prompt => prompt?.identifier === identifier)) {
    return { ...failure, reason: `提示词目录里没有 ${identifier}` }
  }
  const order = promptOrderSelection(data).order
  const found = order.findIndex(item => item?.identifier === identifier)
  const nextOrder = found >= 0
    ? order.map((item, position) => position === found ? { ...item, enabled: request.enabled === true } : item)
    : [...order, { identifier, enabled: request.enabled === true }]
  return updateRevision(root, { id: record.id, revision: record.revision, data: replacePromptOrder(data, nextOrder) })
}

/**
 * Move one prompt in the preset's order block.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, revision, identifier, delta }`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number}} the outcome.
 */
export function movePrompt(root, request) {
  const identifier = typeof request?.identifier === 'string' ? request.identifier : ''
  const delta = Number.isInteger(request?.delta) ? request.delta : 0
  if (identifier === '' || delta === 0) return { ok: false, reason: '缺少 identifier 或 delta', id: '', revision: 0 }
  let record
  try {
    record = loadRevision(root, request.id, Number.isInteger(request.revision) ? request.revision : undefined)
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), id: '', revision: 0 }
  }
  const data = editablePresetData(record)
  const order = [...promptOrderSelection(data).order]
  const from = order.findIndex(item => item?.identifier === identifier)
  if (from < 0) return { ok: false, reason: `order 块里没有 ${identifier}`, id: '', revision: 0 }
  const to = from + delta
  if (to < 0 || to >= order.length) return { ok: false, reason: `无法移动：已在${delta < 0 ? '首' : '末'}位`, id: '', revision: 0 }
  const [moved] = order.splice(from, 1)
  order.splice(to, 0, moved)
  return updateRevision(root, { id: record.id, revision: record.revision, data: replacePromptOrder(data, order) })
}

/**
 * Set one or more sampling values on the preset.
 *
 * Values are written to `data`, which is where a prompt-manager bundle keeps its
 * sampling keys. A `null` value asks for the key to be **removed** — "this preset
 * does not set temperature" and "this preset sets temperature to null" are different
 * claims, and only the first is expressible by omitting it.
 *
 * ## Removal is verified, not assumed
 *
 * `normalizePreset` materializes the catalog's known sampling keys with their
 * defaults, so a removal of a **known** key comes back on the next read while an
 * unknown one stays gone. That is not a bug to paper over: the normalizer is what
 * makes the stored copy complete, and a caller that asked for a removal needs to
 * know whether it took. So the saved revision is re-read and the answer is reported
 * in `restored`, with the value that came back.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, revision, values }`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number, applied: string[], removed: string[], restored: {key: string, value: unknown}[]}} the outcome.
 */
export function setSampling(root, request) {
  const failure = { ok: false, reason: '', id: '', revision: 0, applied: [], removed: [], restored: [] }
  const values = request?.values
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    return { ...failure, reason: 'values 必须是对象' }
  }
  let record
  try {
    record = loadRevision(root, request.id, Number.isInteger(request.revision) ? request.revision : undefined)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const data = { ...editablePresetData(record) }
  const applied = []
  const removed = []
  for (const [key, value] of Object.entries(values)) {
    if (value === null) {
      if (key in data) { delete data[key]; removed.push(key) }
      continue
    }
    if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string') {
      return {
        ...failure,
        reason: `${key} 只能是数字 / 布尔 / 字符串，或 null（表示移除）`,
      }
    }
    data[key] = value
    applied.push(key)
  }
  const outcome = updateRevision(root, { id: record.id, revision: record.revision, data })
  if (outcome.ok !== true) return { ...failure, ...outcome, applied, removed }
  // Re-read rather than assume: the normalizer decides what the stored copy contains.
  const restored = []
  if (removed.length > 0) {
    try {
      const saved = loadRevision(root, outcome.id, outcome.revision)
      const stored = editablePresetData(saved)
      for (const key of removed) {
        if (key in stored) restored.push({ key, value: stored[key] })
      }
    } catch {
      // A read-back failure does not invalidate the write; the caller simply does
      // not get the removal report.
    }
  }
  return { ...outcome, applied, removed, restored }
}

/**
 * Read the independent Logit Bias library attached to one stored preset.
 *
 * SillyTavern keeps bias presets outside OpenAI sampling-preset files. The plugin
 * follows that split too: the editable token list is a sidecar under the preset's
 * stable ID, so exporting the OpenAI profile does not leak plugin metadata into it.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, revision }`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number, presets: object}}.
 */
export function loadPresetLogitBias(root, request) {
  const failure = { ok: false, reason: '', id: '', revision: 0, presets: {} }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const id = typeof request?.id === 'string' ? request.id : ''
  if (id === '') return { ...failure, reason: '缺少 id' }
  let record
  try {
    record = loadRevision(root, id, Number.isInteger(request.revision) ? request.revision : undefined)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  try {
    const file = join(presetDir(root, id), PRESET_LOGIT_BIAS_FILE)
    if (existsSync(file) && statSync(file).size > MAX_LOGIT_BIAS_BYTES) {
      return { ...failure, reason: `Logit Bias 库文件超过 ${MAX_LOGIT_BIAS_BYTES / (1024 * 1024)} MiB 上限` }
    }
    const text = readTextIfExists(file)
    if (text === undefined) return { ...failure, ok: true, id: record.id, revision: record.revision }
    const parsed = JSON.parse(text)
    if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed.presets)) {
      return { ...failure, reason: 'Logit Bias 库文件格式无效' }
    }
    const normalized = normalizeLogitBiasPresets(parsed.presets)
    if (normalized.ok !== true) return { ...failure, reason: normalized.reason }
    return { ...failure, ok: true, id: record.id, revision: record.revision, presets: normalized.presets }
  } catch (error) {
    return { ...failure, reason: `读取 Logit Bias 库失败：${String(error?.message ?? error)}` }
  }
}

/**
 * Replace one preset's Logit Bias library atomically.
 *
 * This is deliberately separate from `setSampling`: the list is structured,
 * belongs to its own library rather than a sampling scalar, and SillyTavern's
 * source stores it independently from OpenAI preset JSON.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, revision, presets }`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number, presets: object}}.
 */
export function savePresetLogitBias(root, request) {
  const failure = { ok: false, reason: '', id: '', revision: 0, presets: {} }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const id = typeof request?.id === 'string' ? request.id : ''
  if (id === '') return { ...failure, reason: '缺少 id' }
  let record
  try {
    record = loadRevision(root, id, Number.isInteger(request.revision) ? request.revision : undefined)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const normalized = normalizeLogitBiasPresets(request.presets)
  if (normalized.ok !== true) return { ...failure, reason: normalized.reason }
  try {
    const content = { version: 1, presets: normalized.presets }
    if (Buffer.byteLength(`${JSON.stringify(content, null, 2)}\n`, 'utf8') > MAX_LOGIT_BIAS_BYTES) {
      return { ...failure, reason: `Logit Bias 库不能超过 ${MAX_LOGIT_BIAS_BYTES / (1024 * 1024)} MiB` }
    }
    atomicWriteJson(join(presetDir(root, id), PRESET_LOGIT_BIAS_FILE), content)
    return { ...failure, ok: true, id: record.id, revision: record.revision, presets: normalized.presets }
  } catch (error) {
    return { ...failure, reason: `保存 Logit Bias 库失败：${String(error?.message ?? error)}` }
  }
}

/** Resolve the selected library to exact token IDs for a model request. */
export function resolvePresetLogitBias(root, request) {
  const failure = { ok: false, code: '', reason: '', selectedName: '', logitBias: {}, digest: '' }
  let record
  try {
    record = loadRevision(root, request?.id, request?.revision)
  } catch (error) {
    return { ...failure, code: 'LOGIT_BIAS_PRESET_UNAVAILABLE', reason: String(error?.message ?? error) }
  }
  const loaded = loadPresetLogitBias(root, request)
  if (!loaded.ok) return { ...failure, code: 'LOGIT_BIAS_LIBRARY_UNAVAILABLE', reason: loaded.reason }
  const presets = loaded.presets
  const data = isPlainObject(record.normalized?.data)
    ? record.normalized.data
    : (isPlainObject(record.normalized) ? record.normalized : {})
  let selectedName = typeof data.bias_preset_selected === 'string' ? data.bias_preset_selected.trim() : ''
  if (selectedName === '' && record.sourceFormat === 'textgen_preset') {
    const names = Object.keys(presets)
    if (names.length === 1) selectedName = names[0]
  }
  if (selectedName === '') return { ...failure, ok: true, selectedName }
  if (!Object.hasOwn(presets, selectedName)) {
    return { ...failure, code: 'LOGIT_BIAS_PRESET_MISSING', selectedName,
      reason: `所选 Logit Bias 预设「${selectedName}」没有词条库；请另行导入酒馆的偏置预设 JSON` }
  }
  const entries = presets[selectedName]
  const logitBias = {}
  for (const [index, entry] of entries.entries()) {
    if (entry.enabled === false) continue
    let tokenIds
    try { tokenIds = JSON.parse(entry.text) } catch { tokenIds = null }
    if (!Array.isArray(tokenIds) || tokenIds.length === 0) {
      return { ...failure, code: 'LOGIT_BIAS_TOKENIZER_REQUIRED', selectedName,
        reason: `「${selectedName}」第 ${index + 1} 条是文本词条；需要与目标模型一致的 tokenizer 才能转换为 token ID` }
    }
    for (const tokenId of tokenIds) {
      if (!Number.isSafeInteger(tokenId) || tokenId < 0) {
        return { ...failure, code: 'LOGIT_BIAS_TOKEN_ID_INVALID', selectedName,
          reason: `「${selectedName}」第 ${index + 1} 条的 token ID 必须是非负整数` }
      }
      logitBias[tokenId] = entry.value
    }
  }
  const digest = createHash('sha256').update(JSON.stringify({ selectedName, entries })).digest('hex')
  return { ok: true, code: '', reason: '', selectedName, logitBias, digest }
}

/** Validate and canonicalize an imported or stored named Logit Bias library. */
function normalizeLogitBiasPresets(value) {
  if (!isPlainObject(value)) return { ok: false, reason: 'presets 必须是名称到条目数组的对象', presets: {} }
  const names = Object.keys(value)
  if (names.length > MAX_LOGIT_BIAS_PRESETS) return { ok: false, reason: `偏置预设最多 ${MAX_LOGIT_BIAS_PRESETS} 组`, presets: {} }
  const presets = {}
  let totalEntries = 0
  for (const rawName of names) {
    const name = rawName.trim()
    if (name === '' || name.length > 120 || /[\u0000-\u001f]/.test(name)) {
      return { ok: false, reason: '偏置预设名称不能为空、不能超过 120 个字符或含控制字符', presets: {} }
    }
    if (!Array.isArray(value[rawName])) return { ok: false, reason: `「${name}」的条目必须是数组`, presets: {} }
    if (value[rawName].length > MAX_LOGIT_BIAS_ENTRIES) {
      return { ok: false, reason: `「${name}」最多 ${MAX_LOGIT_BIAS_ENTRIES} 条`, presets: {} }
    }
    const ids = new Set()
    const entries = []
    for (const [index, rawEntry] of value[rawName].entries()) {
      if (!isPlainObject(rawEntry)) return { ok: false, reason: `「${name}」第 ${index + 1} 条必须是对象`, presets: {} }
      const text = rawEntry.text
      const bias = rawEntry.value
      if (typeof text !== 'string' || text.length > MAX_LOGIT_BIAS_TEXT_LENGTH) {
        return { ok: false, reason: `「${name}」第 ${index + 1} 条的 text 必须是字符串且不超过 ${MAX_LOGIT_BIAS_TEXT_LENGTH} 个字符`, presets: {} }
      }
      if (typeof bias !== 'number' || !Number.isFinite(bias) || bias < -100 || bias > 100) {
        return { ok: false, reason: `「${name}」第 ${index + 1} 条的 value 必须在 -100 到 100 之间`, presets: {} }
      }
      const id = typeof rawEntry.id === 'string' && rawEntry.id.trim() !== '' ? rawEntry.id.trim() : randomUUID()
      if (id.length > 128 || ids.has(id)) return { ok: false, reason: `「${name}」包含过长或重复的条目 ID`, presets: {} }
      ids.add(id)
      const entry = { id, text, value: bias }
      if (typeof rawEntry.enabled === 'boolean') entry.enabled = rawEntry.enabled
      entries.push(entry)
    }
    totalEntries += entries.length
    if (totalEntries > MAX_LOGIT_BIAS_ENTRIES * 2) {
      return { ok: false, reason: '偏置库总条目数不能超过 2000 条', presets: {} }
    }
    Object.defineProperty(presets, name, { value: entries, enumerable: true, writable: true, configurable: true })
  }
  return { ok: true, reason: '', presets }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Compare two revisions of one preset.
 *
 * Why this exists. An edit lands as a new revision, which is the right storage
 * decision and a poor reading experience on its own: "revision 7" says nothing about
 * what changed. This is the missing half — a structured answer to "what did I change
 * between these two", so a revision number can be read as a decision.
 *
 * ## Top-level keys, and the prompt order specifically
 *
 * The `prompt_order` block is reported separately because it is the one part whose
 * **sequence** matters: two blocks with the same entries in a different order
 * compile differently, and a plain key-by-key comparison would call them equal.
 * Everything else is reported as added / removed / changed at the top level of
 * `data`, which is the granularity the editor writes at.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ id, from, to }`.
 * @returns {{ok: boolean, reason: string, from: number, to: number, added: string[], removed: string[], changed: {key: string, from: unknown, to: unknown}[], orderChanged: boolean, orderFrom: string[], orderTo: string[]}} the diff.
 */
export function diffRevisions(root, request) {
  const failure = {
    ok: false, reason: '', from: 0, to: 0, added: [], removed: [], changed: [], orderChanged: false, orderFrom: [], orderTo: [],
  }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const id = typeof request?.id === 'string' ? request.id : ''
  if (id === '') return { ...failure, reason: '缺少 id' }
  if (!Number.isInteger(request?.from) || !Number.isInteger(request?.to)) {
    return { ...failure, reason: 'from 与 to 必须是修订号' }
  }
  let before
  let after
  try {
    before = loadRevision(root, id, request.from)
    after = loadRevision(root, id, request.to)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  const left = editablePresetData(before)
  const right = editablePresetData(after)
  const keys = new Set([...Object.keys(left), ...Object.keys(right)])
  const added = []
  const removed = []
  const changed = []
  for (const key of [...keys].sort()) {
    if (key === 'prompt_order') continue
    const inLeft = Object.prototype.hasOwnProperty.call(left, key)
    const inRight = Object.prototype.hasOwnProperty.call(right, key)
    if (!inLeft) { added.push(key); continue }
    if (!inRight) { removed.push(key); continue }
    if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) {
      changed.push({ key, from: left[key], to: right[key] })
    }
  }
  const orderFrom = orderIdentifiers(left)
  const orderTo = orderIdentifiers(right)
  // The sequence is the point: the same entries in a different order compile
  // differently, so equality here is by position, not by set.
  const orderChanged = JSON.stringify(orderFrom) !== JSON.stringify(orderTo)
  return { ok: true, reason: '', from: before.revision, to: after.revision, added, removed, changed, orderChanged, orderFrom, orderTo }
}

/**
 * The last order block's identifiers, in sequence.
 *
 * A disabled prompt is prefixed with `-`, so a toggle and a reorder both show up in
 * the same readable list.
 *
 * @param {object} data - a revision's `normalized.data`.
 * @returns {string[]} the identifiers.
 */
function orderIdentifiers(data) {
  const order = promptOrderSelection(data).order
  return order.map((item) => {
    const identifier = String(item?.identifier ?? '')
    return item?.enabled === undefined || Boolean(item.enabled) ? identifier : `-${identifier}`
  })
}

/**
 * Import a preset from JSON text.
 *
 * The interface has a paste box rather than a file picker: a browser cannot read an
 * arbitrary local file into a Host call, and the author's file is already on disk
 * next to the work when it came from the same machine. The **text** is what is
 * stored as the revision's raw, byte-for-byte, so `exportRaw` returns what was
 * pasted rather than a re-serialization of it.
 *
 * @param {string} root - work root.
 * @param {object} request - `{ text, sourceName }`.
 * @returns {{ok: boolean, reason: string, id: string, revision: number, sourceFormat: string}} the outcome.
 */
export function importFromText(root, request) {
  const failure = { ok: false, reason: '', id: '', revision: 0, sourceFormat: '' }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  const text = typeof request?.text === 'string' ? request.text : ''
  if (text.trim() === '') return { ...failure, reason: '没有可导入的内容' }
  let parsed
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    // Reported with the parser's own message: a JSON typo is the single most likely
    // reason an import fails, and "invalid JSON" without the position is useless.
    return { ...failure, reason: `不是合法 JSON：${String(error?.message ?? error)}` }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...failure, reason: '预设必须是 JSON 对象' }
  }
  const sourceName = typeof request?.sourceName === 'string' && request.sourceName !== ''
    ? request.sourceName
    : 'pasted.json'
  const data = isPlainObject(parsed.data) ? parsed.data : parsed
  let embeddedBias = null
  if (Object.hasOwn(data, 'bias_presets')) {
    embeddedBias = normalizeLogitBiasPresets(data.bias_presets)
  } else if (Object.hasOwn(data, 'logit_bias')) {
    const name = basename(sourceName, extname(sourceName)).trim().slice(0, 120) || 'TextGen'
    embeddedBias = normalizeLogitBiasPresets({ [name]: data.logit_bias })
  }
  if (embeddedBias !== null && embeddedBias.ok !== true) {
    return { ...failure, reason: `内嵌 Logit Bias 无效：${embeddedBias.reason}` }
  }
  if (embeddedBias !== null && Buffer.byteLength(`${JSON.stringify({ version: 1, presets: embeddedBias.presets }, null, 2)}\n`, 'utf8') > MAX_LOGIT_BIAS_BYTES) {
    return { ...failure, reason: `Logit Bias 库不能超过 ${MAX_LOGIT_BIAS_BYTES / (1024 * 1024)} MiB` }
  }
  try {
    const created = createRevision({
      sourceName,
      rawText: text,
      existingRevisions: listRevisions(root, presetId(sourceName, request?.projectId)),
    })
    const saved = saveRevision(root, created)
    if (embeddedBias !== null) {
      const biasSaved = savePresetLogitBias(root, { id: saved.id, revision: saved.revision, presets: embeddedBias.presets })
      if (biasSaved.ok !== true) {
        return { ...failure, id: saved.id, revision: saved.revision, sourceFormat: saved.sourceFormat,
          reason: `预设修订已保存，但 Logit Bias 导入失败：${biasSaved.reason}` }
      }
    }
    return { ok: true, reason: '', id: saved.id, revision: saved.revision, sourceFormat: saved.sourceFormat,
      biasImported: embeddedBias !== null }
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
}
