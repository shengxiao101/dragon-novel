/**
 * Which preset a task runs under, at each scope.
 *
 * ## Why this module exists
 *
 * Design §4.8 requires three binding layers — 「预设绑定至少支持作品默认、任务类型
 * （设定/正文/审核）、单次任务覆盖」 — and §6.6 fixes their place in the parameter
 * chain: 模型连接 → **作品默认 → 任务类型配置** → 选定预设 → 本次明确覆盖.
 *
 * Before this module there was no binding layer at all, and the gap was invisible
 * because the surface looked complete: `chapterDesign.preset` is a preset *name*, so
 * a work whose cards never name one generated with **no preset whatsoever**
 * (`production.js:807-834` treats a falsy name as "the author chose none"). The
 * author's work default, set once and meant to apply to every chapter, had nowhere
 * to be set — so every chapter silently compiled without the jailbreak prompt, the
 * sampling overrides and the tavern ordering the author had imported.
 *
 * The shape mirrors {@link module:host/worldbook-binding}: the world-book layer
 * decides **which books participate**, this one decides **which preset applies**.
 * Both keep the same three properties, because they are the properties that make a
 * resolution auditable rather than merely convenient:
 *
 * - **Scopes resolve most-specific-first**, and the order is a contract.
 * - **Provenance is part of the answer.** Every resolution says which scope decided
 *   it, so "why did this chapter use *that* preset" has an answer that is not
 *   archaeology.
 * - **Dangling references are reported, not dropped.** A binding that names a preset
 *   the library no longer has is exactly the fact the author needs; silently falling
 *   back to the work default would make a deleted preset look like a working one.
 *
 * ## What is *not* here
 *
 * Not the sampling values, not the prompt order, not the credentials. Design §4.8 is
 * explicit that 「预设不是模型连接」 — the connection, the model and the API key are
 * managed by the host's connection config and a preset may not override them. This
 * module therefore only ever returns an **id** into the preset library; everything
 * downstream reads the revision through the existing preset store.
 *
 * ## The snapshot rule
 *
 * §4.8 also requires 「每次任务保存解析后的有效配置和来源；已有任务继续使用开始时
 * 的快照，不能被编辑预设的操作悄悄改变」. The resolution returned here is written
 * into the generation record by the generation path, so a task that has started is
 * described by the snapshot it started with rather than by whatever the binding file
 * says later. Editing a preset creates a **new revision** (`preset-revision.js`), so
 * the revision number in the snapshot is what pins the task's content.
 *
 * @module host/preset-binding
 */

import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { atomicWriteJson, atomicWriteText, readTextIfExists } from '../lib/fsx.js'
import { listPresets, loadRevision } from '../compat/preset-revision.js'
import { defaultPresetsDir } from '../runtime/preset-adapter.js'
import { findPresetFile } from '../story-bible/tavern-preset/preset.js'

/**
 * Whether a directory is inside the work root.
 *
 * ## Why this guard is load-bearing
 *
 * `defaultPresetsDir` does **not** return the project directory when the project has
 * none — it falls back to the **bundled** preset directory the skill ships
 * (`skills/novel-setting/assets/presets`, verified by probe). That fallback is right
 * for *reading*: a work with no presets of its own should still be able to use the
 * shipped default. It is catastrophic for *writing*: the bundled directory is shared
 * across every work on the machine and ships with the package, so a deploy into it
 * would mutate the installed skill and leak one author's preset into everyone else's
 * new works.
 *
 * A containment check rather than a name comparison, because the comparison is what
 * breaks when the layout moves — and the failure mode here is writing outside the
 * work, which is the one thing this module must never do.
 *
 * @param {string} root - the work root.
 * @param {string} dir - the candidate directory.
 * @returns {boolean} true when `dir` is at or under `root`.
 */
function isInside(root, dir) {
  if (typeof root !== 'string' || root === '' || typeof dir !== 'string' || dir === '') return false
  const base = resolve(root)
  const target = resolve(dir)
  if (base === target) return true
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.startsWith(`..${sep}`)
}

/** Bindings file path relative to the work root. */
export const PRESET_BINDING_RELATIVE = '.novel-workshop/preset-bindings.json'

/**
 * The task types the design names, in the order it names them.
 *
 * 设定 / 正文 / 审核 — setting work, prose generation, and review. The list is
 * frozen because it is the set of legal `taskType` values, and a typo in a stored
 * binding must be *reported* rather than quietly create a fourth scope nobody reads.
 *
 * @type {Readonly<string[]>}
 */
export const PRESET_TASK_TYPES = Object.freeze(['setting', 'prose', 'review'])

/**
 * Where one work's preset bindings live.
 * @param {string} root - work root.
 * @returns {string} the absolute path.
 */
export function presetBindingsPath(root) {
  return join(root, ...PRESET_BINDING_RELATIVE.split('/'))
}

/**
 * Read the bindings document, or an empty one.
 *
 * An unreadable document is treated as empty rather than fatal, for the same reason
 * the world-book layer does: losing a binding degrades the result (the work default
 * is not applied) but must not stop a generation. The difference is reported at
 * resolution time by {@link resolvePresetBinding}, which says `scope: 'none'` rather
 * than pretending a binding decided something.
 *
 * @param {string} root - work root.
 * @returns {{version: number, project: string, tasks: Record<string, string>}} the document.
 */
export function readPresetBindings(root) {
  const empty = { version: 1, project: '', tasks: {} }
  if (typeof root !== 'string' || root === '') return empty
  let text
  try {
    text = readTextIfExists(presetBindingsPath(root))
  } catch {
    return empty
  }
  if (text === null || text === undefined || String(text).trim() === '') return empty
  try {
    const parsed = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    const project = typeof parsed.project === 'string' ? parsed.project : ''
    const tasks = parsed.tasks !== null && typeof parsed.tasks === 'object' && !Array.isArray(parsed.tasks)
      ? parsed.tasks
      : {}
    return { version: 1, project, tasks }
  } catch {
    return empty
  }
}

/**
 * Write the bindings document.
 * @param {string} root - work root.
 * @param {{project: string, tasks: Record<string, string>}} document - the document.
 * @returns {void}
 */
export function writePresetBindings(root, document) {
  atomicWriteJson(presetBindingsPath(root), {
    version: 1,
    project: typeof document?.project === 'string' ? document.project : '',
    tasks: document?.tasks !== null && typeof document?.tasks === 'object' ? document.tasks : {},
  })
}

/**
 * Whether a preset id exists in this work's library.
 *
 * @param {string} root - work root.
 * @param {string} id - the preset id.
 * @returns {boolean} true when the library has it.
 */
function presetExists(root, id) {
  return listPresets(root).some((preset) => preset.id === id)
}

/**
 * Bind a preset to one scope.
 *
 * `scope: 'project'` sets the work default (one slot, replaced rather than
 * appended — a work has exactly one default). `scope: 'task'` sets the preset for
 * one task type and requires a legal `taskType`. Passing an **empty `presetId`**
 * clears that slot, which is the only way to express "back to no binding": storing
 * `""` and treating it as "unset" would make the two indistinguishable on read.
 *
 * @param {object} request - `{ root, scope, taskType, presetId }`.
 * @returns {{ok: boolean, code: string, reason: string, project: string, tasks: Record<string, string>}} the outcome.
 */
export function bindPreset(request) {
  const root = typeof request?.root === 'string' ? request.root : ''
  if (root === '') return { ok: false, code: 'ROOT_REQUIRED', reason: '缺少作品根目录', project: '', tasks: {} }
  const scope = typeof request?.scope === 'string' ? request.scope : ''
  const presetId = typeof request?.presetId === 'string' ? request.presetId.trim() : ''
  const document = readPresetBindings(root)

  if (scope === 'project') {
    // The library is checked **only when binding something**, never when clearing:
    // an author who wants to clear a binding that points at a deleted preset must
    // not be blocked by the very fact that made them want to clear it.
    if (presetId !== '' && !presetExists(root, presetId)) {
      return {
        ok: false,
        code: 'PRESET_NOT_FOUND',
        reason: `预设库里没有 ${presetId}；绑定不会指向一个不存在的预设`,
        project: document.project,
        tasks: document.tasks,
      }
    }
    writePresetBindings(root, { project: presetId, tasks: document.tasks })
    return { ok: true, code: '', reason: '', project: presetId, tasks: document.tasks }
  }

  if (scope === 'task') {
    const taskType = typeof request?.taskType === 'string' ? request.taskType : ''
    if (!PRESET_TASK_TYPES.includes(taskType)) {
      return {
        ok: false,
        code: 'TASK_TYPE_UNKNOWN',
        reason: `未知任务类型：${taskType}（可用：${PRESET_TASK_TYPES.join(' / ')}）`,
        project: document.project,
        tasks: document.tasks,
      }
    }
    if (presetId !== '' && !presetExists(root, presetId)) {
      return {
        ok: false,
        code: 'PRESET_NOT_FOUND',
        reason: `预设库里没有 ${presetId}；绑定不会指向一个不存在的预设`,
        project: document.project,
        tasks: document.tasks,
      }
    }
    const tasks = { ...document.tasks }
    if (presetId === '') delete tasks[taskType]
    else tasks[taskType] = presetId
    writePresetBindings(root, { project: document.project, tasks })
    return { ok: true, code: '', reason: '', project: document.project, tasks }
  }

  return {
    ok: false,
    code: 'SCOPE_UNKNOWN',
    reason: `未知绑定层：${scope}（可用：project / task；单次任务覆盖不落盘，见 resolvePresetBinding）`,
    project: document.project,
    tasks: document.tasks,
  }
}

/**
 * List every stored binding in one work, flattened for display.
 *
 * @param {string} root - work root.
 * @returns {{scope: string, taskType: string, presetId: string}[]} one row per binding.
 */
export function listPresetBindings(root) {
  const document = readPresetBindings(root)
  const rows = []
  if (document.project !== '') rows.push({ scope: 'project', taskType: '', presetId: document.project })
  for (const taskType of PRESET_TASK_TYPES) {
    const presetId = document.tasks[taskType]
    if (typeof presetId === 'string' && presetId !== '') rows.push({ scope: 'task', taskType, presetId })
  }
  // A stored task key that is not a legal task type is **reported**, not hidden: it
  // is a binding somebody wrote that nothing will ever read, which is exactly the
  // class of silent loss this layer exists to prevent.
  for (const [taskType, presetId] of Object.entries(document.tasks)) {
    if (PRESET_TASK_TYPES.includes(taskType)) continue
    if (typeof presetId === 'string' && presetId !== '') rows.push({ scope: 'task', taskType, presetId })
  }
  return rows
}

/**
 * The name the generation path knows a library preset by.
 *
 * ## Why this function has to exist
 *
 * There are **two preset stores** in this package and they are not the same one:
 *
 * - the **library**, `<root>/.novel-workshop/presets/<id>/r<NNN>.json`, which is what
 *   the presets screen imports into, lists, edits and diffs;
 * - the **generation store**, `<root>/story-bible/presets/<name>.json`, which is the
 *   only thing `resolvePreset` searches (`tavern-preset/preset.js:694-743`).
 *
 * A binding that names a library id and stops there is a binding the generation path
 * cannot honour: `resolvePreset` looks for a *file*, and the library's revision files
 * are not in the directory it searches. That is exactly the silent divergence this
 * package treats as a defect — the author picks a preset, the panel says it is bound,
 * and the chapter compiles without it.
 *
 * So the name is derived from the revision's own `sourceName`, and
 * {@link ensurePresetDeployed} copies the revision there before generation. The name
 * is reported either way, so "the file is not there yet" is a visible state rather
 * than an assumed one.
 *
 * @param {object} revision - a `loadRevision` result.
 * @returns {string} the file name to deploy under.
 */
export function generationPresetName(revision) {
  const sourceName = typeof revision?.sourceName === 'string' ? revision.sourceName.trim() : ''
  if (sourceName === '') return ''
  return sourceName.endsWith('.json') ? sourceName : `${sourceName}.json`
}

/**
 * Whether the generation path can currently see one library revision.
 *
 * Only a directory **inside the work** counts. `defaultPresetsDir` falls back to the
 * bundled skill directory when the work has none, and a revision "visible" there is
 * not this work's business — reporting it as reachable would claim a deploy that
 * {@link ensurePresetDeployed} will then refuse.
 *
 * @param {string} root - work root.
 * @param {object} revision - a `loadRevision` result.
 * @returns {{visible: boolean, name: string, dir: string}} the verdict.
 */
export function presetVisibility(root, revision) {
  const name = generationPresetName(revision)
  const dir = defaultPresetsDir(root)
  if (name === '' || dir === '' || !isInside(root, dir)) return { visible: false, name, dir }
  return { visible: findPresetFile(dir, name) !== null, name, dir }
}

/**
 * Copy a library revision into the directory the generation path reads.
 *
 * ## Why a copy, and why here
 *
 * The alternative — teaching `resolvePreset` to read the library's revision format —
 * is a **preset-subsystem unification**, which is a much larger change than a binding
 * layer and is out of scope for it. Copying is the smaller honest move, and it keeps
 * the library as the authority: the library revision is what is copied *from*, never
 * written back to.
 *
 * Three properties make the copy safe to do on the generation path:
 *
 * - **Idempotent by content.** The file is written only when its bytes differ, so a
 *   second chapter does not rewrite the same file — and, more importantly, does not
 *   change its mtime, which would make an unrelated file watcher re-read it.
 * - **Never destructive.** An existing file whose content differs is **not**
 *   overwritten: that file is one the author may have put there by hand or edited,
 *   and silently replacing it would destroy work outside this module's authority.
 *   The conflict is reported instead.
 * - **Scoped to the project.** `defaultPresetsDir` returns the **bundled** skill
 *   directory when the work has no `story-bible/presets`, and this function then
 *   refuses. Writing there would mutate the installed package and leak one author's
 *   preset into every other work on the machine, so the check is a containment test
 *   on the resolved path rather than a comparison of directory names.
 *
 * @param {string} root - work root.
 * @param {object} revision - a `loadRevision` result.
 * @returns {{ok: boolean, code: string, reason: string, name: string, path: string, written: boolean}} the outcome.
 */
export function ensurePresetDeployed(root, revision) {
  const name = generationPresetName(revision)
  const dir = defaultPresetsDir(root)
  const base = { ok: false, code: '', reason: '', name, path: '', written: false }
  if (name === '') return { ...base, code: 'PRESET_NAME_MISSING', reason: '预设修订没有 sourceName，无法部署' }
  if (dir === '' || !isInside(root, dir)) {
    return {
      ...base,
      code: 'PRESETS_DIR_MISSING',
      reason: '作品里没有 story-bible/presets 目录；预设只能部署进作品自己的预设目录，'
        + '不能写进随包分发的共享目录（那里对所有作品可见）。',
    }
  }
  const target = join(dir, name)
  const existing = findPresetFile(dir, name)
  const text = typeof revision?.rawText === 'string' ? revision.rawText : ''
  if (existing !== null) {
    let current = null
    try {
      current = readTextIfExists(existing)
    } catch {
      current = null
    }
    if (current === text) return { ok: true, code: '', reason: '', name, path: existing, written: false }
    return {
      ...base,
      code: 'PRESET_FILE_CONFLICT',
      path: existing,
      reason: `${name} 已存在于作品预设目录且内容不同；不覆盖作者的文件。`
        + '请改用另一个预设名，或先手工处理该文件。',
    }
  }
  atomicWriteText(target, text)
  return { ok: true, code: '', reason: '', name, path: target, written: true }
}

/**
 * Resolve the preset that applies to one task.
 *
 * ## Precedence
 *
 * Most specific first, per design §4.8 and §6.6:
 *
 * 1. `override` — the one-off set for this call only. Never stored, because it
 *    describes *this* task and a stored copy would silently become a default.
 * 2. `task` — the binding for this task type (设定 / 正文 / 审核).
 * 3. `project` — the work default.
 *
 * ## What `scope: 'none'` means
 *
 * It is a **result**, not a failure: no layer named a preset, so the task runs with
 * no preset, exactly as it did before this module existed. Reporting it as a
 * resolution rather than as an error matters, because "no preset is configured" is
 * the normal state of a new work and must not read as a broken binding.
 *
 * ## Revision pinning
 *
 * The resolution carries the preset's `latestRevision` **as of this call**. That is
 * the number the generation record stores, and because editing a preset always
 * creates a new revision, a task that has started keeps pointing at the revision it
 * started with even after the author edits the preset.
 *
 * @param {object} request - the resolution request.
 * @param {string} request.root - work root.
 * @param {string} [request.taskType] - one of {@link PRESET_TASK_TYPES}.
 * @param {string} [request.override] - a one-off preset id for this call only.
 * @returns {{presetId: string, scope: string, revision: number|null, sourceName: string, file: string, deployed: boolean, dangling: {scope: string, presetId: string}[], available: number}} the resolution.
 */
export function resolvePresetBinding(request) {
  const root = typeof request?.root === 'string' ? request.root : ''
  const available = root === '' ? [] : listPresets(root)
  const known = new Map(available.map((preset) => [preset.id, preset]))
  const document = readPresetBindings(root)
  const taskType = typeof request?.taskType === 'string' ? request.taskType : ''
  const override = typeof request?.override === 'string' ? request.override.trim() : ''

  /** The candidate slots, most specific first. */
  const candidates = [
    { scope: 'override', presetId: override },
    { scope: 'task', presetId: taskType === '' ? '' : String(document.tasks[taskType] ?? '') },
    { scope: 'project', presetId: document.project },
    // A review without its own/default binding must not silently lose the
    // writing constraints used by prose. Explicit review/project choices win.
    ...(taskType==='review'?[{scope:'task',presetId:String(document.tasks.prose??''),inheritedFrom:'prose'}]:[]),
  ]

  const dangling = []
  for (const candidate of candidates) {
    const presetId = candidate.presetId
    if (presetId === '') continue
    const preset = known.get(presetId)
    if (preset === undefined) {
      // A binding that names a preset the library does not have is reported and
      // then **passed over**, so the next-most-specific layer still applies. The
      // alternative — refusing the whole resolution — would stop a generation over
      // a stale default, and stopping is the more expensive mistake here.
      if (!dangling.some((item) => item.presetId === presetId)) {
        dangling.push({ scope: candidate.scope, presetId })
      }
      continue
    }
    return {
      presetId,
      scope: candidate.scope,
      ...(candidate.inheritedFrom?{inheritedFrom:candidate.inheritedFrom}:{}),
      revision: preset.latestRevision,
      sourceName: preset.sourceName,
      // The name the **generation path** knows this preset by, and whether the file
      // is already where it looks. Reported here rather than assumed, because the
      // library and the generation store are two different directories (see
      // {@link generationPresetName}): "bound" and "reachable by the compiler" are
      // two facts, and a panel that shows only the first is how a preset silently
      // fails to reach a chapter.
      file: generationPresetName({ sourceName: preset.sourceName }),
      deployed: presetVisibility(root, { sourceName: preset.sourceName }).visible,
      dangling,
      available: available.length,
    }
  }

  return {
    presetId: '',
    scope: 'none',
    revision: null,
    sourceName: '',
    file: '',
    deployed: false,
    dangling,
    available: available.length,
  }
}

/**
 * Read the revision a resolution pinned, for the snapshot the record carries.
 *
 * A resolution can name a revision that has since been deleted; that is reported
 * as a failure rather than papered over, because a task whose pinned revision is
 * gone cannot be reproduced and the author needs to know before, not after.
 *
 * @param {string} root - work root.
 * @param {object} resolution - a {@link resolvePresetBinding} result.
 * @returns {{ok: boolean, code: string, reason: string, revision: object|null}} the outcome.
 */
export function loadResolvedRevision(root, resolution) {
  const presetId = typeof resolution?.presetId === 'string' ? resolution.presetId : ''
  if (presetId === '') return { ok: true, code: '', reason: '', revision: null }
  const revisionNumber = Number.isInteger(resolution?.revision) ? resolution.revision : undefined
  try {
    return { ok: true, code: '', reason: '', revision: loadRevision(root, presetId, revisionNumber) }
  } catch (error) {
    return {
      ok: false,
      code: 'PRESET_REVISION_UNAVAILABLE',
      reason: String(error?.message ?? error),
      revision: null,
    }
  }
}

/**
 * The snapshot of a resolution, as it is written into a generation record.
 *
 * Only the fields that answer "what did this task run under, and who decided it" are
 * kept. The resolved prompt text and sampling are already snapshotted by the
 * generation record itself (`preset` / `preset_sampling`), so repeating them here
 * would be a second declaration of the same fact — the shape this codebase treats as
 * a defect (ADR-008).
 *
 * @param {object} resolution - a {@link resolvePresetBinding} result.
 * @param {string} [taskType] - the task type that was resolved.
 * @returns {object} the snapshot.
 */
export function presetBindingSnapshot(resolution, taskType) {
  return {
    presetId: typeof resolution?.presetId === 'string' ? resolution.presetId : '',
    scope: typeof resolution?.scope === 'string' ? resolution.scope : 'none',
    taskType: typeof taskType === 'string' ? taskType : '',
    ...(resolution?.inheritedFrom?{inheritedFrom:resolution.inheritedFrom}:{}),
    revision: Number.isInteger(resolution?.revision) ? resolution.revision : null,
    sourceName: typeof resolution?.sourceName === 'string' ? resolution.sourceName : '',
    // The file name the generation path was pointed at, so the record can say which
    // file `resolvePreset` actually read — not merely which library id was chosen.
    file: typeof resolution?.file === 'string' ? resolution.file : '',
    dangling: Array.isArray(resolution?.dangling) ? resolution.dangling.map((item) => ({ ...item })) : [],
  }
}
