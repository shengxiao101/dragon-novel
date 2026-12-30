/**
 * Host-side chapter generation, reachable from the browser.
 *
 * ## Why this module exists
 *
 * The model could generate a chapter and the browser could not. `generate-chapter`
 * is a CLI command whose `generate` sub-command takes `--request` and `--design` as
 * **file paths** (`generate-chapter.js:153-156`), and a browser cannot write a file
 * for the Host to read. So the interface had no generation path at all, and three of
 * the author screen's four stages were "unavailable" notices.
 *
 * This module is that path, with the two differences that make it browser-shaped:
 *
 * - **The request and the design arrive as objects**, not paths, and go straight to
 *   `generateDraft(root, {...})` — the same function the CLI's `generate` reaches,
 *   so there is one generation implementation rather than two.
 * - **Credentials never cross the wire.** The adapter is resolved on the Host from
 *   the connection config and the environment (`adapterFromEnv`), exactly as the CLI
 *   does. Design §4.8 requires this: 「密钥、服务地址、模型选择由独立连接配置管理；
 *   导入预设不能覆盖宿主凭据与连接地址」. A payload field for an API key would make
 *   that rule unenforceable, so there is none.
 *
 * ## Cancellation
 *
 * `generateDraft` accepts a `cancellation` option. The interface needs a "stop"
 * button, so the registry below maps a session to its in-flight controller. The
 * registry is per-process and keyed by session, because two browser tabs are two
 * authors' worth of intent and one must not stop the other's run.
 *
 * ## The design is validated before the model is called
 *
 * `reviewChapterDesign` requires seven non-empty fields (`chapter-design.js`), and
 * `validateRequestDesignTypes` / `reviewRequestConsistency` cross-check the request
 * against the design. All three run here, **before** any adapter is built, so a
 * malformed design costs nothing and returns the field-level errors the interface
 * needs to point at the right input.
 *
 * @module host/generation-service
 */

import { adapterFromEnv } from '../commands/generate-chapter.js'
import {
  reviewChapterDesign,
  reviewRequestConsistency,
  validateRequestDesignTypes,
} from '../runtime/chapter-design.js'
import { ProductionBlocked, generateDraft } from '../runtime/production.js'
import { CancellationToken } from '../runtime/model-adapter.js'
import { countVisibleCharacters } from './project-service.js'
import {compactPromptDiagnostics} from '../lib/content-addressed-json.js'
import {connectionInputBudget as connectionBudget} from './unified-context-budget.js'
import { previewGeneration, resolveArtifactForSend } from './generation-preview.js'
import {
  ensurePresetDeployed,
  loadResolvedRevision,
  presetBindingSnapshot,
  resolvePresetBinding,
} from './preset-binding.js'

/**
 * In-flight generations, keyed by session.
 *
 * The token is a {@link CancellationToken}, **not** an `AbortController`. The
 * cooperative contract every consumer checks is `token.cancelled`
 * (`collectStream` at `model-adapter.js:359`, the adapter's own loop at
 * `openai-compatible-adapter.js:449`), and an `AbortController` has no such
 * property — `undefined` is never true, so a controller "cancelled" nothing. That
 * is half of why the stop button did nothing; the other half was `stream: false`.
 *
 * @type {Map<string, {token: CancellationToken, startedAt: number, chapter: number|null}>}
 */
const RUNNING = new Map()

/**
 * Normalise one chapter-design finding into the shape the interface needs.
 *
 * `_finding` (`chapter-design.js:162`) produces `{code, severity, message, range,
 * evidence, source, suggestion}` — the field is called **`range`**, not `field`, and
 * the actionable text is `suggestion`. Reading `item.field` yields `undefined` for
 * every finding, which is how a form ends up reporting "9 errors" without being able
 * to point at any of them.
 *
 * @param {object} item - one finding.
 * @returns {{code: string, range: string, message: string, suggestion: string}} the projection.
 */
function findingOf(item) {
  return {
    code: String(item?.code ?? ''),
    range: String(item?.range ?? ''),
    message: String(item?.message ?? ''),
    suggestion: String(item?.suggestion ?? ''),
  }
}

/**
 * 从 `ProductionBlocked` 上取出**字段级**诊断，并投影成界面能用的形状（审计 B05）。
 *
 * ## 为什么需要一个函数而不是一行 `?.`
 *
 * 旧实现读的是 `error.detail?.errors`，而 `ProductionBlocked` 的结构化上下文挂在
 * **`details`** 上（`runtime/production.js` 的构造器：`this.details = details`）。
 * `error.detail` 永远是 `undefined`，于是每一个携带诊断的阻塞都解析出空数组：
 * 「哪个字段、什么范围、怎么改」全部退化成 `reason` 字符串，作者只能看到一大段中文，
 * 还得自己去猜是哪一项。这是纯粹的属性名写错，不是设计取舍。
 *
 * 光把 `detail` 改成 `details` 还不够：这个信封在 `production.js` 里有**三种**用法，
 * 而它们都是对的、都不该被改：
 *
 * - `DESIGN_REJECTED` / `REQUEST_DESIGN_MISMATCH` —— `details` **本身就是**诊断数组
 *   （`throw new ProductionBlocked('DESIGN_REJECTED', designReview.errors)`）。
 * - `REQUEST_DESIGN_INVALID` —— `details = { errors, request }`。
 * - `REVISION_REJECTED` —— `details = { revision_errors, hard_failures }`：修订被拒时
 *   问题在 `revision_errors` 里，只读 `errors` 会得到空数组，把"修订失败"变成一句没有
 *   任何定位信息的提示。
 *
 * 所以这里按"已知的三种形状"取第一个非空数组，而不是假装只有一种。取不到就是空数组，
 * 不是异常：没有诊断数组的正常阻塞（`PRESET_REQUIRED_UNAVAILABLE`、`SOURCE_*`）照旧
 * 只靠 `reason` 展示。
 *
 * @param {object} error - 捕获到的 `ProductionBlocked`。
 * @returns {{code: string, range: string, message: string, suggestion: string}[]} 投影后的诊断。
 */
function fieldFindingsOf(error) {
  const details = error?.details
  if (Array.isArray(details)) return details.map(findingOf)
  if (details === null || typeof details !== 'object') return []
  for (const key of ['errors', 'revision_errors']) {
    const candidate = details[key]
    if (Array.isArray(candidate) && candidate.length > 0) return candidate.map(findingOf)
  }
  return []
}

/**
 * Project one generation result for the interface.
 *
 * `context_packet` and `prompt_envelope` are large and belong to the record on
 * disk, not to a screen. What a screen needs is what happened, how long the draft
 * is, and what the reviewers said.
 *
 * The length is `countVisibleCharacters` — the same measure the prose screen and
 * the export path use — rather than `draft.length`. The two disagree by the
 * newlines, the markdown and any frontmatter, so a draft reported as 3200
 * characters here and 2900 on the prose screen is a discrepancy the author has to
 * resolve by hand.
 *
 * @param {object} result - the `generateDraft` result.
 * @returns {object} the projection.
 */
function projectRecord(result) {
  const draft = typeof result?.draft === 'string' ? result.draft : ''
  return {
    state: result.state,
    recordId: result.record_id,
    draftId: result.draft_id,
    draftPath: result.draft_path ?? '',
    recordPath: result.generation_record_path ?? '',
    characters: countVisibleCharacters(draft),
    generation: result.generation ?? null,
    usageNormalized:result.usageNormalized??null,
    promptDiagnostics:compactPromptDiagnostics(result.prompt_diagnostics,`runtime:${result.record_id}`)??null,
    review: result.review ?? null,
    // The world-book outcome, so the record can explain why this draft saw the
    // background material it saw.
    worldbook: result.worldbook ?? null,
    // Which binding layer chose the preset, and the revision it pinned. The draft
    // stage renders this instead of re-deriving it: re-deriving would read the
    // binding file *now*, which is the one thing §4.8 forbids — a started task is
    // described by the snapshot it started with.
    presetBinding: result.preset_binding ?? null,
  }
}

/**
 * Validate a generation request without running anything.
 *
 * Exposed separately so the interface can show the field-level problems as the
 * author types, instead of only after pressing a button that spends a model call.
 *
 * @param {object} input - `{ request, chapterDesign }`.
 * @returns {{ok: boolean, errors: {code: string, range: string, message: string, suggestion: string}[]}} the verdict.
 */
export function validateGenerationInput(input) {
  const request = input?.request
  const design = input?.chapterDesign
  const errors = []
  const designReview = reviewChapterDesign(design)
  if (designReview.ok !== true) {
    for (const item of designReview.errors ?? []) errors.push(findingOf(item))
  }
  const typed = validateRequestDesignTypes(request, design)
  if (typed.ok !== true) {
    for (const item of typed.errors ?? []) errors.push(findingOf(item))
  }
  const consistency = reviewRequestConsistency(request, design)
  if (consistency.ok !== true) {
    for (const item of consistency.errors ?? []) errors.push(findingOf(item))
  }
  return { ok: errors.length === 0, errors }
}

/**
 * Whether a session currently has a generation in flight.
 *
 * @param {string} sessionId - the session.
 * @returns {{running: boolean, chapter: number|null, startedAt: number}} the state.
 */
export function generationState(sessionId) {
  const entry = RUNNING.get(typeof sessionId === 'string' ? sessionId : '')
  if (entry === undefined) return { running: false, chapter: null, startedAt: 0 }
  return { running: true, chapter: entry.chapter, startedAt: entry.startedAt }
}

/**
 * Stop the generation a session has in flight.
 *
 * @param {string} sessionId - the session.
 * @returns {{ok: boolean, reason: string}} the outcome.
 */
export function cancelGeneration(sessionId) {
  const key = typeof sessionId === 'string' ? sessionId : ''
  const entry = RUNNING.get(key)
  if (entry === undefined) return { ok: false, reason: '该会话没有正在运行的生成' }
  entry.token.cancel()
  return { ok: true, reason: '' }
}

/**
 * Whether a chapter design already names a preset.
 *
 * A **name** is the design's own field (`production.js:807`), and it means the author
 * chose this preset for this chapter. That outranks every binding layer: §6.6 puts
 * 本次明确覆盖 above 选定预设, and the design's `preset` *is* the explicit choice for
 * this task. So the binding only fills a slot the design left empty.
 *
 * @param {object} design - the chapter design.
 * @returns {boolean} true when the design names a preset.
 */
function designNamesPreset(design) {
  const value = design?.preset
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Apply the preset binding layer to a chapter design.
 *
 * ## Why generation is the right place for this
 *
 * Design §4.8 requires 「预设绑定至少支持作品默认、任务类型（设定/正文/审核）、单次任务
 * 覆盖」, and before this the first two had nowhere to be set at all: `chapterDesign.preset`
 * is a **name**, so a work whose cards never name one generated with **no preset**.
 * The author's work default — set once, meant to apply to every chapter — silently
 * did nothing, taking the jailbreak prompt, the sampling overrides and the tavern
 * ordering with it.
 *
 * ## The two stores, and why a copy happens here
 *
 * The binding resolves a preset **id** in the library
 * (`<root>/.novel-workshop/presets/<id>/`), and the generation path resolves a preset
 * **file** in `<root>/story-bible/presets/`. Those are different directories, so a
 * resolution that stopped at the id would produce a binding the compiler cannot
 * honour — the panel says bound, the chapter compiles without it. The revision is
 * therefore deployed into the directory the compiler reads, under the revision's own
 * `sourceName`, and the design is pointed at that name.
 *
 * Deployment failures are **returned, not thrown past**: a conflict with a
 * hand-written file must stop this generation with an explanation, not overwrite the
 * author's work.
 *
 * @param {object} input - `{ root, design, taskType, override }`.
 * @returns {{ok: boolean, code: string, reason: string, design: object, snapshot: object|null}} the outcome.
 */
export function applyPresetBinding(input) {
  const root = typeof input?.root === 'string' ? input.root : ''
  const design = input?.design
  const unchanged = { ok: true, code: '', reason: '', design, snapshot: null }
  if (root === '') return unchanged
  // The design's own choice wins, and it is not a binding resolution: recording one
  // would claim a layer decided something when the author did.
  if (designNamesPreset(design)) return unchanged

  const taskType = typeof input?.taskType === 'string' && input.taskType !== '' ? input.taskType : 'prose'
  const resolution = resolvePresetBinding({
    root,
    taskType,
    ...(typeof input?.override === 'string' && input.override !== '' ? { override: input.override } : {}),
  })
  if (resolution.presetId === '') {
    // `scope: 'none'` is a fact worth recording: it says no layer named a preset, so
    // the chapter compiled without one. Absent would be indistinguishable from
    // "nobody looked".
    return { ok: true, code: '', reason: '', design, snapshot: presetBindingSnapshot(resolution, taskType) }
  }

  const loaded = loadResolvedRevision(root, resolution)
  if (!loaded.ok) return { ok: false, code: loaded.code, reason: loaded.reason, design, snapshot: null }
  const deployed = ensurePresetDeployed(root, loaded.revision)
  if (!deployed.ok) return { ok: false, code: deployed.code, reason: deployed.reason, design, snapshot: null }

  return {
    ok: true,
    code: '',
    reason: '',
    design: { ...design, preset: deployed.name },
    snapshot: presetBindingSnapshot(resolution, taskType),
  }
}

/**
 * The gates and the preset binding, shared by generate and preview.
 *
 * Preview must run **the same** gates and the same binding: a preview that says
 * "fine" while generation says "the design is rejected" is the hardest kind of
 * contradiction to explain, and a preview compiled from the *unbound* design would
 * describe a different preset than the one the send actually uses.
 *
 * @param {object} input - the generation input.
 * @param {string} input.root - the work root.
 * @param {object} input.request - the ContextRequest, as an object.
 * @param {object} input.chapterDesign - the ChapterDesign, as an object.
 * @param {string} [input.taskType] - the preset binding task type.
 * @param {string} [input.presetOverride] - a one-off preset id.
 * @returns {{ok: true, chapterDesign: object, binding: object|null}|{ok: false, code: string, reason: string, errors: object[]}} the prepared input.
 */
export function prepareGenerationInput(input) {
  const validation = validateGenerationInput(input)
  if (!validation.ok) {
    return { ok: false, code: 'GENERATION_INPUT_INVALID', reason: '章节设计或请求未通过校验', errors: validation.errors }
  }
  const root = String(input.root)
  const bound = applyPresetBinding({
    root,
    design: input.chapterDesign,
    ...(typeof input?.taskType === 'string' ? { taskType: input.taskType } : {}),
    ...(typeof input?.presetOverride === 'string' ? { override: input.presetOverride } : {}),
  })
  if (!bound.ok) return { ok: false, code: bound.code, reason: bound.reason, errors: [] }
  return { ok: true, chapterDesign: bound.design, binding: bound.snapshot ?? null }
}

/**
 * Compile this chapter's **actual outbound request** and freeze it (audit B02).
 *
 * This is the honest replacement for the old preset-page preview. That one compiled
 * through a *different* preset subsystem, so its `snapshotHash` proved nothing about
 * what a generation would send. This one calls `compileDraftRequest` — the exact
 * function `generateDraft` calls — and stores the result as an immutable artifact.
 *
 * **Nothing is sent, and the world's clock does not move**: world-book activation runs
 * with `stageEffects: false`, so a preview that nobody adopts leaves no pending
 * timed-effect diff behind.
 *
 * @param {object} input - the preview input.
 * @param {string} input.root - the work root.
 * @param {object} input.request - the ContextRequest.
 * @param {object} input.chapterDesign - the ChapterDesign.
 * @param {string} [input.recordId] - the record id this preview is for.
 * @param {string} [input.draftId] - the draft id this preview is for.
 * @param {number} [input.budgetTokens] - the request budget.
 * @param {string} [input.taskType] - the preset binding task type.
 * @param {string} [input.presetOverride] - a one-off preset id.
 * @param {string} [input.config] - the connection config path.
 * @param {object} [options] - `{ resolveAdapter }`, the same test-only seam.
 * @returns {{ok: true, artifactId: string, snapshotHash: string, payloadHash: string, summary: object, presetBinding: object|null}|{ok: false, code: string, reason: string, errors: object[]}} the artifact projection.
 */
export {connectionInputBudget} from './unified-context-budget.js'

export function previewChapterGeneration(input, options = {}) {
  const root = typeof input?.root === 'string' ? input.root : ''
  if (root === '') return { ok: false, code: 'ROOT_REQUIRED', reason: '缺少作品根目录', errors: [] }

  const prepared = prepareGenerationInput(input)
  if (!prepared.ok) return prepared

  // The model name is part of the snapshot: compiling against model A and sending to
  // model B is exactly the kind of drift the artifact exists to prevent.
  const resolveAdapter = typeof options.resolveAdapter === 'function' ? options.resolveAdapter : adapterFromEnv
  let model = ''
  let capabilities = null
  let protocol = 'chat-completion'
  let textTemplate = {}
  let workshopConnection = null
  try {
    const adapter = resolveAdapter(typeof input?.config === 'string' ? input.config : null, {})
    model = String(adapter?.model ?? '')
    protocol = adapter?.protocol ?? 'chat-completion'
    textTemplate = adapter?.textTemplate ?? {}
    workshopConnection = adapter?.workshopConnection ?? null
    // The adapter is the connection, so it is also the thing that knows the
    // connection's capabilities. The preview filters with the **same** description
    // the send will filter with (audit B03), so the artifact records what actually
    // goes on the wire.
    capabilities = adapter?.capabilities ?? null
  } catch (error) {
    return {
      ok: false,
      code: 'MODEL_NOT_CONFIGURED',
      reason: String(error?.message ?? error),
      errors: [],
    }
  }

  const preview = previewGeneration({
    root,
    request: input.request,
    chapterDesign: prepared.chapterDesign,
    promptMode: input.promptMode ?? 'cache-first',
    recordId: typeof input?.recordId === 'string' ? input.recordId : '',
    draftId: typeof input?.draftId === 'string' ? input.draftId : '',
    model,
    budgetTokens: workshopConnection ? connectionBudget(input,workshopConnection) : Number.isFinite(input?.budgetTokens) ? input.budgetTokens : null,
    tokenizer: typeof input?.tokenizer === 'string' ? input.tokenizer : null,
    presetsDir: typeof input?.presetsDir === 'string' ? input.presetsDir : null,
    capabilities,
    protocol,
    textTemplate,
    ...(workshopConnection ? {connectionSnapshot:workshopConnection,outputLimit:workshopConnection.outputReserve} : {}),
    presetBinding: prepared.binding,
  })
  if (preview.ok !== true) return preview
  return {
    ok: true,
    artifactId: preview.artifact.artifactId,
    snapshotHash: preview.artifact.snapshotHash,
    payloadHash: preview.artifact.payloadHash,
    summary: preview.summary,
    presetBinding: prepared.binding,
  }
}

/**
 * Resolve a frozen artifact for sending, re-running the gates and the binding.
 *
 * @param {object} input - `{ root, artifactId, request, chapterDesign, taskType, presetOverride, budgetTokens, tokenizer, presetsDir, config }`.
 * @param {object} [options] - `{ resolveAdapter }`.
 * @returns {{ok: true, compiled: object}|{ok: false, code: string, reason: string, errors: object[]}} the compilation bindings to send.
 */
export function resolveChapterArtifact(input, options = {}) {
  const root = typeof input?.root === 'string' ? input.root : ''
  if (root === '') return { ok: false, code: 'ROOT_REQUIRED', reason: '缺少作品根目录', errors: [] }
  const prepared = prepareGenerationInput(input)
  if (!prepared.ok) return prepared

  const resolveAdapter = typeof options.resolveAdapter === 'function' ? options.resolveAdapter : adapterFromEnv
  let model = ''
  let capabilities = null
  let protocol = 'chat-completion'
  let textTemplate = {}
  let workshopConnection = null
  try {
    const adapter = resolveAdapter(typeof input?.config === 'string' ? input.config : null, {})
    model = String(adapter?.model ?? '')
    protocol = adapter?.protocol ?? 'chat-completion'
    textTemplate = adapter?.textTemplate ?? {}
    workshopConnection = adapter?.workshopConnection ?? null
    capabilities = adapter?.capabilities ?? null
  } catch (error) {
    return { ok: false, code: 'MODEL_NOT_CONFIGURED', reason: String(error?.message ?? error), errors: [] }
  }

  const resolved = resolveArtifactForSend({
    root,
    artifactId: String(input.artifactId ?? ''),
    request: input.request,
    chapterDesign: prepared.chapterDesign,
    promptMode: input.promptMode ?? 'cache-first',
    model,
    budgetTokens: workshopConnection ? connectionBudget(input,workshopConnection) : Number.isFinite(input?.budgetTokens) ? input.budgetTokens : null,
    tokenizer: typeof input?.tokenizer === 'string' ? input.tokenizer : null,
    presetsDir: typeof input?.presetsDir === 'string' ? input.presetsDir : null,
    capabilities,
    protocol,
    textTemplate,
    ...(workshopConnection ? {connectionSnapshot:workshopConnection,outputLimit:workshopConnection.outputReserve} : {}),
    presetBinding: prepared.binding,
  })
  if (resolved.ok !== true) {
    return { ok: false, code: resolved.code, reason: resolved.reason, errors: [] }
  }
  return { ok: true, compiled: resolved.compiled }
}

/**
 * Generate one chapter draft.
 *
 * @param {object} input - the generation input.
 * @param {string} input.root - the work root.
 * @param {string} input.sessionId - the session, for cancellation.
 * @param {object} input.request - the ContextRequest, as an object.
 * @param {object} input.chapterDesign - the ChapterDesign, as an object.
 * @param {string} [input.recordId] - the generation record id.
 * @param {string} [input.draftId] - the draft id.
 * @param {string} [input.config] - the connection config path; omitted uses the default.
 * @param {number} [input.budgetTokens] - the request budget.
 * @param {string} [input.taskType] - the preset binding task type (`setting` / `prose` / `review`); default `prose`.
 * @param {string} [input.presetOverride] - a one-off preset id for this call only (design §4.8's 单次任务覆盖).
 * @param {string} [input.artifactId] - **a frozen compilation artifact** (audit B02). When
 *   present, the request that was previewed and approved is the request that is sent:
 *   compilation does not run again, so the world book is not re-activated and time macros
 *   are not re-expanded. A stale artifact is refused rather than silently recompiled.
 * @param {{resolveAdapter?: Function}} [options] - a **test-only seam**. The Remote
 *   calls this function with one argument (`index.js:2007`), so nothing on the wire
 *   can reach this parameter — which is what keeps design §4.8's rule intact while
 *   still letting a suite drive the streaming and cancellation path with a stub
 *   model instead of a real key.
 * @returns {Promise<object>} the outcome; `ok:false` carries a stable `code`.
 */
export async function generateChapterDraft(input, options = {}) {
  const root = typeof input?.root === 'string' ? input.root : ''
  if (root === '') return { ok: false, code: 'ROOT_REQUIRED', reason: '缺少作品根目录', errors: [] }

  const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : ''
  if (sessionId !== '' && RUNNING.has(sessionId)) {
    // One generation per session: a second concurrent run would write a second
    // record for the same chapter and the two would race on the draft store.
    return { ok: false, code: 'GENERATION_IN_FLIGHT', reason: '该会话已有一次生成在进行中', errors: [] }
  }

  const artifactId = typeof input?.artifactId === 'string' && input.artifactId !== '' ? input.artifactId : ''
  // A frozen artifact is resolved **before** the compile path, and its refusal is
  // final: falling back to a fresh compile would send a request the author never
  // approved, which is the defect the artifact exists to remove.
  const frozen = artifactId === '' ? null : resolveChapterArtifact(input, options)
  if (frozen !== null && frozen.ok !== true) {
    return { ok: false, code: frozen.code, reason: frozen.reason, errors: frozen.errors ?? [] }
  }

  // Validation first: a malformed design must cost nothing, and the interface needs
  // the field-level errors to point at the right input.
  const validation = validateGenerationInput(input)
  if (!validation.ok) {
    return { ok: false, code: 'GENERATION_INPUT_INVALID', reason: '章节设计或请求未通过校验', errors: validation.errors }
  }

  // The binding layer runs **after** validation and **before** the adapter, which is
  // the only ordering that satisfies both rules it sits between: a malformed design
  // must not deploy a file, and the deployed preset must exist before the compiler
  // looks for it.
  const bound = applyPresetBinding({
    root,
    design: input.chapterDesign,
    ...(typeof input?.taskType === 'string' ? { taskType: input.taskType } : {}),
    ...(typeof input?.presetOverride === 'string' ? { override: input.presetOverride } : {}),
  })
  if (!bound.ok) {
    return { ok: false, code: bound.code, reason: bound.reason, errors: [] }
  }
  const chapterDesign = bound.design

  // Credentials are resolved on the Host, never from the payload (design §4.8).
  const resolveAdapter = typeof options.resolveAdapter === 'function' ? options.resolveAdapter : adapterFromEnv
  let adapter
  try {
    adapter = resolveAdapter(typeof input?.config === 'string' ? input.config : null, {})
  } catch (error) {
    return {
      ok: false,
      code: 'MODEL_NOT_CONFIGURED',
      reason: String(error?.message ?? error),
      errors: [],
    }
  }

  const token = new CancellationToken()
  const chapter = Number.isInteger(input?.request?.chapter) ? input.request.chapter : null
  if (sessionId !== '') RUNNING.set(sessionId, { token, startedAt: Date.now(), chapter })

  try {
    const result = await generateDraft(root, {
      request: input.request,
      chapterDesign,
      promptMode: input.promptMode ?? 'cache-first',
      adapter,
      model: adapter.model,
      ...(adapter.workshopConnection ? {connectionSnapshot:adapter.workshopConnection,outputLimit:adapter.workshopConnection.outputReserve,budgetTokens:connectionBudget(input,adapter.workshopConnection)} : {}),
      // The frozen compilation bindings (audit B02). Present only when the caller
      // previewed first; absent, `generateDraft` compiles as it always has, so every
      // existing caller (CLI, tools, derived runs) keeps working unchanged.
      ...(frozen === null ? {} : { compiled: frozen.compiled }),
      ...(typeof input?.recordId === 'string' && input.recordId !== '' ? { recordId: input.recordId } : {}),
      ...(typeof input?.draftId === 'string' && input.draftId !== '' ? { draftId: input.draftId } : {}),
      ...(Number.isFinite(input?.budgetTokens)&&!adapter.workshopConnection ? { budgetTokens: input.budgetTokens } : {}),
      // The resolution travels into the record: §4.8 requires each task to keep the
      // effective configuration **and its source**, and the revision number is what
      // keeps a started task on the revision it started with when the preset is
      // edited afterwards (an edit lands as a new revision).
      ...(bound.snapshot === null ? {} : { presetBinding: bound.snapshot }),
      cancellation: token,
      // **Streaming, because it is the only path that can be stopped.** `generateDraft`
      // passes the cancellation token to `collectStream`, which checks it before every
      // appended chunk and returns what it has with `finish_reason: "cancelled"`. The
      // non-streaming path calls `adapter.generate(request)` — a signature with no
      // cancellation and no signal — so aborting the controller changed nothing and
      // 「停止生成」 ran to completion and reported success. Streaming is also what
      // makes 「保留片段为未完成」 possible at all: the partial text is the fragment.
      stream: true,
    })
    const state = String(result.state ?? '')
    // A run that ended short of `reviewed` still has a **record on disk** carrying the
    // fragment (`production.js:894-913` writes it before returning), so it is reported
    // as an outcome with its own code rather than as "nothing happened". The record id
    // is what lets the author find the fragment again in the candidate list.
    if (state === 'generation_failed') {
      const finishReason = String(result.generation?.finish_reason ?? '')
      return {
        ok: false,
        code: result.code??(finishReason === 'cancelled' ? 'GENERATION_CANCELLED' : 'GENERATION_INCOMPLETE'),
        reason: result.reason??(finishReason === 'cancelled'
          ? '生成已被取消'
          : `生成不完整（结束原因：${finishReason === '' ? 'unknown' : finishReason}）`),
        errors: [],
        record: projectRecord(result),
      }
    }
    return {
      ok: true,
      code: '',
      reason: '',
      errors: [],
      record: projectRecord(result),
    }
  } catch (error) {
    if (error instanceof ProductionBlocked) {
      return {
        ok: false,
        code: String(error.code ?? 'PRODUCTION_BLOCKED'),
        reason: String(error.message ?? error),
        errors: fieldFindingsOf(error),
      }
    }
    // A cancelled run is a normal outcome, not a failure: the author asked for it,
    // and the draft stays as "incomplete" rather than becoming a candidate.
    if (token.cancelled) {
      return { ok: false, code: 'GENERATION_CANCELLED', reason: '生成已被取消', errors: [] }
    }
    return { ok: false, code: 'GENERATION_FAILED', reason: String(error?.message ?? error), errors: [] }
  } finally {
    if (sessionId !== '') RUNNING.delete(sessionId)
  }
}
