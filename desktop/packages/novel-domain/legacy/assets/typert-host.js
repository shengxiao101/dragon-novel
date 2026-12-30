/**
 * Hand-written Typert host contribution for the novel-workshop plugin.
 *
 * The generated `typert.host.js` artifacts are build output of
 * `@deepseek-ai/dsh-typert-generator`, which needs the TypeScript compiler and
 * therefore cannot run here. The registry documents an equivalent supported
 * path: `ctx.typert.remotes.register()` accepts hand-written wire schemas, so
 * this module carries the same data the generator would emit.
 *
 * Shape, verified against a generated artifact:
 *
 * ```text
 * { package, face: 'host', schemas, invocations, model }
 * ```
 *
 * Every invocation names a `service` (a Cordis service key), a `namespace` and
 * `method` (the RPC endpoint), and an `implementation` (the method name the
 * gateway resolves on that service). `implementation` must be a **wire name**,
 * never a function reference.
 *
 * Schemas come from {@link module:compat/wire-schema} rather than zod: the strict
 * factories return a schema with `parse`, while the eager `schema` member remains
 * for Typert 0.1. This plugin imports no runtime dependency.
 *
 * **This table exports more than read-only queries, and used to claim otherwise.**
 * (Audit B10.) The prose here said "Only read-only queries are exported. The
 * workshop's write paths … deliberately stay off the wire until each has its own
 * authorization contract" — while the table below already contained setting
 * writes, world-book add/delete/update, binding, generation, prose commit/rollback
 * and `runOperation`. A claim that is false is worse than no claim: it is the thing
 * a reviewer would rely on to skip the question.
 *
 * The honest statement is the classification, and it is now **data**: every
 * descriptor carries `classification` (`query` / `preview` / `mutation` / `job`) and
 * `authorization` (`none` for reads, the protocol name for writes). A checker
 * (`tools/check-remote-authorization.mjs`) fails the build when a `mutation` or
 * `job` declares `authorization: 'none'` without a registered exemption carrying a
 * reason, so the next write endpoint cannot be added quietly.
 *
 * Write paths that are not yet behind an authorization contract are listed in
 * `tools/check-remote-authorization.mjs`'s exemption table **with their reason** —
 * visible, machine-checked, and counted, rather than described as "deliberately
 * off the wire" when they are on it.
 *
 * @module typert-host
 */

import { array, boolean, jsonValue, number, object, optional, payloadWithSession, string } from './wire-schema.js'

/**
 * Every Remote method's **classification**, as data (audit B10).
 *
 * The table's prose used to claim "only read-only queries are exported" while the
 * descriptor list already contained setting writes, world-book mutations, binding,
 * generation and submission commit. A claim that is false is worse than no claim:
 * it is what a reviewer would rely on to skip the question.
 *
 * The values were derived by reading each implementation and recording the decisive
 * evidence (see `_audit_20260919/remote-surface-classification.md`, which carries a
 * per-method evidence column). They are **declared**, not inferred — and
 * `tools/check-remote-authorization.mjs` enforces the necessary condition that a
 * method declared `query` must not reach a write primitive, so a misclassification
 * in the dangerous direction fails the build rather than shipping.
 *
 * - `query`   — reads work state, or transforms its arguments. Creates and modifies nothing.
 * - `preview` — computes a derived result for the author to review before confirming.
 *   Does not change content, configuration, bindings or the world's clock.
 * - `mutation` — changes content, configuration, bindings, or the world's clock.
 * - `job`     — long-running / asynchronous work with its own lifecycle.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const REMOTE_CLASSIFICATION = Object.freeze({
  workLibrary: 'query',
  chooseWorkDirectory: 'job',
  browseWorkDirectory: 'query',
  openLibraryWork: 'mutation',
  suggestNewWork: 'job',
  stopNewWorkSuggestion: 'job',
  previewNewWork: 'preview',
  newWorkWorkspace: 'query',
  createNewWork: 'mutation',
  workshopPreferences: 'query',
  saveWorkshopPreferences: 'mutation',
  migrateWorkshopPreferences: 'mutation',
  testWorkshopConnection: 'job',
  stopWorkshopConnection: 'job',
  previewFileImport: 'preview',
  commitFileImport: 'mutation',
  workshopSources: 'query',
  workflowRead: 'query',
  workflowWrite: 'mutation',
  readAuthoringConversation: 'query',
  readAuthoringWorkspace: 'query',
  saveAuthoringDraft: 'mutation',
  previewProjectClear: 'preview',
  clearCurrentProject: 'mutation',
  projectRecycleRecords: 'query',
  clearProjectRecycleCopies: 'mutation',
  restoreRecycledProject: 'mutation',
  previewAuthoringRequest: 'preview',
  saveAuthoringCandidate: 'mutation',
  startAuthoringRun: 'job',
  stopAuthoringRun: 'job',
  // query (41)
  summary: 'query',
  outline: 'query',
  characters: 'query',
  getMedia: 'query',
  listWorks: 'query',
  jobs: 'query',
  currentProject: 'query',
  chapters: 'query',
  chapterText: 'query',
  settings: 'query',
  settingDetail: 'query',
  activateWorldbook: 'query',
  listWorldbooks: 'query',
  listPresets: 'query',
  loadRevision: 'query',
  loadPresetLogitBias: 'query',
  worldbookEntrySources: 'query',
  worldbookEntries: 'query',
  exportWorldbook: 'query',
  listWorldbookBindings: 'query',
  resolveBoundBooks: 'query',
  listPresetBindings: 'query',
  resolvePresetBinding: 'query',
  diffPresetRevisions: 'query',
  plotItems: 'query',
  nextActions: 'query',
  redactRequest: 'query',
  worldbookEntryFields: 'query',
  searchProse: 'query',
  settingForEdit: 'query',
  characterDetail: 'query',
  exportProse: 'query',
  submissions: 'query',
  candidates: 'query',
  candidateDetail: 'query',
  validateGeneration: 'query',
  generationState: 'query',
  operationSurface: 'query',
  exportPreset: 'query',
  worldbookSettings: 'query',
  worldbookState: 'query',
  previewProjectInitialization: 'query',
  previewPhaseDraft: 'query',
  readPlanningWorkspace: 'query',
  planningJob: 'query',
  previewPlanningChange: 'query',
  capabilityReport: 'query',
  // preview (5)
  previewChapterWorldbook: 'preview',
  prepareSubmission: 'preview',
  previewSubmission: 'preview',
  previewGeneration: 'preview',
  previewPrompt: 'preview',
  // mutation (29)
  bindProject: 'mutation',
  importWorldbook: 'mutation',
  importPreset: 'mutation',
  deriveWorldbookEntry: 'mutation',
  refreshDerivedEntries: 'mutation',
  createWorldbook: 'mutation',
  deleteWorldbook: 'mutation',
  upsertWorldbookEntry: 'mutation',
  deleteWorldbookEntry: 'mutation',
  setWorldbookBinding: 'mutation',
  setPresetBinding: 'mutation',
  importPresetFromText: 'mutation',
  setPresetPromptEnabled: 'mutation',
  movePresetPrompt: 'mutation',
  setPresetPromptContent: 'mutation',
  setPresetSampling: 'mutation',
  savePresetLogitBias: 'mutation',
  copyWorldbook: 'mutation',
  batchEditWorldbookEntries: 'mutation',
  writeSetting: 'mutation',
  commitSubmission: 'mutation',
  resumeSubmission: 'mutation',
  rollbackSubmission: 'mutation',
  runOperation: 'mutation',
  setWorldbookSettings: 'mutation',
  commitWorldbookEffects: 'mutation',
  discardWorldbookEffects: 'mutation',
  initializeProject: 'mutation',
  applyPhaseDraft: 'mutation',
  applyPlanningChange: 'mutation',
  stopPlanningJob: 'mutation',
  // job (2)
  generateChapter: 'job',
  cancelGeneration: 'job',
  // Added with the B10 authorization work: they compute a derived artifact (a
  // one-time token) and change nothing, which is the `preview` definition above.
  previewOperation: 'preview',
  previewMutation: 'preview',
})

/**
 * Write-side authorization protocols, by method (audit B10).
 *
 * `none` means the method is a read and needs no authorization. `one-time-token`
 * means the Host must issue a token from the complete, reviewable input and the
 * method consumes it exactly once — see `src/host/mutation-authorization.js`.
 * `` (absent) means the method writes and does **not** yet have a token protocol;
 * those are enumerated with their reasons in `tools/check-remote-authorization.mjs`,
 * which fails the build when a new one appears.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const REMOTE_AUTHORIZATION = Object.freeze({
  chooseWorkDirectory: 'session-scope-only',
  openLibraryWork: 'work-selection-ticket',
  suggestNewWork: 'session-scope-only',
  stopNewWorkSuggestion: 'session-scope-only',
  saveWorkshopPreferences: 'host-settings-revision',
  saveAuthoringCandidate: 'conversation-revision',
  saveAuthoringDraft: 'authoring-draft-revision',
  clearCurrentProject: 'project-recycle-ticket',
  clearProjectRecycleCopies: 'project-recycle-record',
  restoreRecycledProject: 'project-recycle-record',
  migrateWorkshopPreferences: 'host-settings-revision',
  testWorkshopConnection: 'session-scope-only',
  stopWorkshopConnection: 'session-scope-only',
  startAuthoringRun: 'compilation-artifact',
  stopAuthoringRun: 'session-scope-only',
  // The generic one-time token gate (`src/host/remote-authorization.js`) covers every
  // other mutation by default — see the mapping below. These four are the ones whose
  // authorization is **something else**, and each name says what.
  runOperation: 'operation-token',
  generateChapter: 'compilation-artifact',
  cancelGeneration: 'session-scope-only',
  bindProject: 'binding-establishment',
  createNewWork: 'work-creation-plan',
})

/**
 * The classification of one method, or `'unknown'`.
 *
 * `'unknown'` is a real answer: a method that is not in the table has not been
 * classified, and pretending otherwise is the defect this table exists to fix.
 *
 * @param {string} method - the Remote name.
 * @returns {string} the classification.
 */
export function classificationOf(method) {
  return REMOTE_CLASSIFICATION[method] ?? 'unknown'
}


/** The package name this contribution is owned by; must match `package.json`. */
export const PACKAGE = 'dsh-novel-workshop'

/** The Cordis service key the gateway resolves implementations on. */
export const SERVICE_KEY = 'novelWorkshop'

/** The RPC namespace the client mounts. */
export const NAMESPACE = 'novel-workshop'

/**
 * Result schema for `summary`.
 *
 * Flat and JSON-native: the strict codec is validated on both sides, so every
 * field must be a type the wire can round-trip without a custom codec.
 */
const summaryResult = object({
  ok: boolean(),
  root: string(),
  title: string(),
  phase: string(),
  contractVersion: string(),
  committedChapters: number(),
  proseCharacters: number(),
  chapterCards: number(),
  volumes: number(),
  characters: number(),
  settings: number(),
  nextStep: string(),
  nextStepReason: string(),
  issues: array(string()),
  // Layer presence, reported by the Host's own directory probes. The client used
  // to hard-code all three to `true`, which asserted existence the Host never
  // confirmed (audit P1-2).
  storyBiblePresent: boolean(),
  mainPresent: boolean(),
  runtimePresent: boolean(),
  // Memory and branch facts. They are declared here rather than left to the
  // implementation because `object()` projects onto exactly the declared keys:
  // a field the schema does not list is dropped before the value crosses the
  // boundary, so an undeclared projection is indistinguishable from one the
  // Host never produced. Declaring them is what makes the toolbar and the
  // memory card able to show real data (audit P1-1, P1-2).
  memoryPresent: boolean(),
  memoryFileCount: number(),
  memoryStatus: string(),
  memorySynchronizedThrough: number(),
  memoryReason: string(),
  branchPresent: boolean(),
  branchCurrent: string(),
  branchOpen: number(),
  branchCount: number(),
})

/** The Cordis lookup key `dsh-session` registers for its session store. */
export const SESSION_LOOKUP_KEY = 'session'

/**
 * The wire type symbol `dsh-session`'s lookup provider declares.
 *
 * `dsh-session/lib/index.js:1550-1556` registers:
 *
 * ```text
 * typert.lookups.register('session', {
 *   parameter: 'session', wire: 'sessionId',
 *   hostTypeSymbol: '@deepseek-ai/dsh-session#Session',
 *   wireTypeSymbol: '@deepseek-ai/dsh-session/types#SessionId',
 *   resolve: (sessionId) => this.get(sessionId),
 * })
 * ```
 *
 * The gateway's `resolveParameter` (`dsh-api-gateway/lib/index.js:870`) refuses a
 * lookup whose `wireTypeSymbol` differs from the parameter codec's `typeSymbol` with
 * `gateway/provider-mismatch` — a failure that reads like "the session does not
 * exist" while the real cause is a descriptor typo. So the symbol is declared here,
 * once, and `tests/host-rpc-identity.test.mjs` asserts it.
 */
export const SESSION_WIRE_TYPE_SYMBOL = '@deepseek-ai/dsh-session/types#SessionId'

/**
 * Payload Remotes whose behavior reads or mutates work/session state.
 *
 * A payload is caller-controlled JSON, so `payload.sessionId` cannot be used as
 * the Remote identity. These methods receive a second, Host-resolved session
 * lookup parameter. The client assembler must send that id as the separate
 * `sessionId` wire field; it is resolved by `dsh-session` before the method runs.
 *
 * `generationState` and `cancelGeneration` have no project root, but their
 * payload session id selects session-owned state and therefore needs the same
 * runtime identity treatment.
 *
 * @type {readonly string[]}
 */
export const PAYLOAD_SESSION_LOOKUP_METHODS = Object.freeze([
  'activateWorldbook',
  'previewChapterWorldbook',
  'exportPreset',
  'importPresetFromText',
  'setPresetPromptEnabled',
  'movePresetPrompt',
  'setPresetPromptContent',
  'setPresetSampling',
  'savePresetLogitBias',
  'diffPresetRevisions',
  'loadRevision',
  'loadPresetLogitBias',
  'listWorldbooks',
  'listWorldbookBindings',
  'setWorldbookBinding',
  'resolveBoundBooks',
  'listPresetBindings',
  'setPresetBinding',
  'resolvePresetBinding',
  'deriveWorldbookEntry',
  'worldbookEntrySources',
  'refreshDerivedEntries',
  'createWorldbook',
  'deleteWorldbook',
  'upsertWorldbookEntry',
  'deleteWorldbookEntry',
  'worldbookEntries',
  'exportWorldbook',
  'plotItems',
  'nextActions',
  'copyWorldbook',
  'batchEditWorldbookEntries',
  'searchProse',
  'settingForEdit',
  'writeSetting',
  'characterDetail',
  'exportProse',
  'prepareSubmission',
  'previewSubmission',
  'commitSubmission',
  'rollbackSubmission',
  'resumeSubmission',
  'submissions',
  'candidates',
  'candidateDetail',
  'validateGeneration',
  'generateChapter',
  'previewGeneration',
  'runOperation',
  'previewOperation',
  'previewMutation',
  'worldbookSettings',
  'setWorldbookSettings',
  'worldbookState',
  'commitWorldbookEffects',
  'discardWorldbookEffects',
  'importWorldbook',
  'listPresets',
  'importPreset',
  'generationState',
  'cancelGeneration',
])

/**
 * A **non-empty** string schema, for a wire identity.
 *
 * `wire-schema.js`'s `string()` accepts `''`, which is right for a result field
 * (`nextCursor: ''` means "no more pages") and wrong for an identity: `''` is exactly
 * what the client substitutes when it has no session, so accepting it would leave an
 * "empty session" value that the lookup provider cannot resolve — and the failure would
 * surface as `gateway/lookup-not-found` rather than as "you did not say who you are".
 *
 * The registry's `validateCodec` only requires a `parse` method, so a local schema is a
 * complete codec. `safeParse` is supplied for the same reason `wire-schema.js` supplies
 * it: the boundary tests and `check-remote-arity.mjs` read a verdict, not an exception.
 *
 * @returns {object} the schema.
 */
function nonEmptyString() {
  const describe = (value) => (value === '' ? '空字符串' : typeof value)
  return {
    /**
     * @param {unknown} value - candidate.
     * @returns {string} the value.
     * @throws {Error} when it is not a non-empty string.
     */
    parse(value) {
      if (typeof value !== 'string' || value === '') {
        throw new Error(`WIRE_SCHEMA_INVALID: 期望非空字符串，实际是 ${describe(value)}`)
      }
      return value
    },
    /**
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
 * Build the descriptor for one direct method.
 *
 * ## Identity is a lookup, not JSON (audit H02)
 *
 * `sessionId` used to be `source: 'json'` — an ordinary string the caller writes. The
 * scope gate then looked up a binding with that string, so "which session am I" was
 * answered by the request body. The fix is the one the DeepSeek contract prescribes:
 * declare the parameter `source: 'lookup'` against the runtime's `session` provider,
 * and the gateway hands the Host the **resolved Session object** instead.
 *
 * Three consequences, all of them intended:
 *
 * - A caller cannot put an object in `sessionId`: the strict codec's `schema` is
 *   `string()`, and the gateway applies it on the way in.
 * - A **fabricated** id is refused before the method body: the provider returns
 *   `undefined`, and the gateway throws `gateway/lookup-not-found`.
 * - A **missing** id is refused at `assertExactArguments`
 *   (`dsh-api-gateway/lib/index.js:1045-1057`): lookup parameters cannot declare
 *   `acceptsUndefined` (`dsh-typert-registry/lib/index.js:538-541` rejects the whole
 *   contribution if they do), so there is no "absent identity" branch left on the wire.
 *
 * Methods whose project or session identity used to be nested inside a `payload` JSON
 * object now declare an additional top-level `sessionId` lookup argument. The payload
 * remains one JSON argument for business data, but its self-reported identity is ignored;
 * `src/host/remote-scope.js` uses the resolved Session and overwrites payload identity
 * before dispatch. The client assembler sends the lookup id separately.
 *
 * @param {string} method - RPC method name; also the service implementation name.
 * @param {{name: string, wire: string, schema: object, acceptsUndefined?: boolean}[]} parameters - parameter descriptors.
 * @param {object} result - the result codec's schema.
 * @returns {object} one invocation descriptor.
 */
function directInvocation(method, parameters, result) {
  const base = `${PACKAGE}#${SERVICE_KEY}/${method}`
  // A `sessionId` parameter is always a runtime lookup, including the extra parameter
  // added to project-scoped payload methods. The payload itself remains one JSON value;
  // its own `sessionId` field is never identity. This is required for reads as well as
  // writes: a known session id in arbitrary JSON must not select another project's root.
  // The Gateway rejects a missing lookup before invocation. Local tools and CLI paths
  // call their command functions directly and do not depend on an identity-free Remote.
  const isWrite = classificationOf(method) === 'mutation' || classificationOf(method) === 'job'
  return {
    id: base,
    service: SERVICE_KEY,
    namespace: NAMESPACE,
    method,
    invocation: { kind: 'direct' },
    parameters: parameters.map((parameter) => {
      const isSessionIdentity = parameter.name === 'sessionId'
      const schema = isSessionIdentity
        ? nonEmptyString()
        : (isWrite && parameter.name === 'payload' ? payloadWithSession() : parameter.schema)
      return {
        name: parameter.name,
        wire: parameter.wire,
        // The identity parameter is resolved by the runtime, never written by the caller.
        ...(isSessionIdentity
          ? { source: 'lookup', lookup: SESSION_LOOKUP_KEY }
          : { source: 'json' }),
        ...(parameter.acceptsUndefined === true && !isSessionIdentity ? { acceptsUndefined: true } : {}),
        codec: {
          mode: 'strict',
          // The lookup provider owns the wire type symbol; the gateway compares them, so the
          // descriptor has to name the provider's symbol rather than inventing its own.
          typeSymbol: isSessionIdentity ? SESSION_WIRE_TYPE_SYMBOL : `${base}:${parameter.name}`,
          // An identity is a **non-empty** string: `''` is what the client substitutes when it
          // has no session, and an empty identity is not a resolvable one.
          schema,
          // Desktop 0.2 uses lazy factories; keep schema for the 0.1 runtime.
          create: () => schema,
        },
      }
    }),
    result: { mode: 'strict', typeSymbol: `${base}:result`, schema: result, create: () => result },
    sourceLocation: { file: 'novel-workshop/assets/typert-host.js', line: 1, column: 1 },
    implementation: method,
  }
}

/**
 * Every exported method, as `{ method, parameters, result, summary }`.
 *
 * Kept as data so the descriptor list and the `model.services` documentation are
 * generated from one source: a method cannot appear in one and be missing from
 * the other.
 *
 * @returns {object[]} the method table.
 */
function methodTable() {
  return [
    ...['workLibrary', 'chooseWorkDirectory', 'browseWorkDirectory', 'openLibraryWork', 'suggestNewWork', 'stopNewWorkSuggestion', 'newWorkWorkspace', 'previewNewWork', 'createNewWork', 'workshopPreferences', 'saveWorkshopPreferences', 'migrateWorkshopPreferences',
      'testWorkshopConnection', 'stopWorkshopConnection', 'previewFileImport', 'commitFileImport',
      'workshopSources', 'workflowRead', 'workflowWrite', 'readAuthoringConversation', 'previewAuthoringRequest', 'startAuthoringRun',
      'stopAuthoringRun', 'saveAuthoringCandidate', 'readAuthoringWorkspace', 'saveAuthoringDraft', 'previewProjectClear', 'clearCurrentProject', 'projectRecycleRecords', 'clearProjectRecycleCopies', 'restoreRecycledProject'].map(method => ({
        method,
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
        result: jsonValue(),
        signature: `async ${method}(payload: object, sessionId: string): Promise<WorkshopResult>`,
        summary: '工坊文件导入、模型设置与按作品隔离的阶段共创。',
      })),
    {
      method: 'summary',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: summaryResult,
      signature: 'async summary(root: string, sessionId: string): Promise<WorkshopSummary>',
      summary: '作品概览：阶段、正文进度、卷纲与资料库规模，以及下一步建议。',
    },
    {
      method: 'outline',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        volumes: array(object({
          id: string(),
          title: string(),
          status: string(),
          sourcePath: string(),
          // Real unit nodes: a unit holds its own chapter cards, so the tree can
          // be expanded instead of showing one flat card list (audit B13).
          units: array(object({
            id: string(),
            title: string(),
            unitNumber: number(),
            sourcePath: string(),
            status: string(),
            chapters: array(object({
              id: string(),
              title: string(),
              chapterNumber: number(),
              chapterInUnit: number(),
              sourcePath: string(),
              // The prose link verdict: `committed` / `planned` / `ambiguous`.
              status: string(),
              // The card's own declared status, kept separate on purpose.
              planState: string(),
              committedFile: string(),
            })),
          })),
          // Cards whose `parent_unit_id` names no unit in this volume. Reported
          // rather than dropped: an unplaceable card is something the author
          // wrote and needs to see.
          unassigned: array(object({
            id: string(),
            title: string(),
            chapterNumber: number(),
            chapterInUnit: number(),
            sourcePath: string(),
            status: string(),
            planState: string(),
            committedFile: string(),
          })),
        })),
        chapterCards: number(),
        committedChapters: number(),
        // A chapter claimed by more than one card, or by none. Both are findings
        // the author has to act on, so neither is allowed to look like success.
        ambiguousChapters: array(object({
          code: string(),
          fileName: string(),
          chapterNumber: number(),
          claimants: array(string()),
          reason: string(),
        })),
        unattributedChapters: array(object({
          fileName: string(),
          chapterNumber: number(),
          reason: string(),
        })),
      }),
      signature: 'async outline(root: string, sessionId: string): Promise<Outline>',
      summary: '大纲：作品 → 卷 → 单元 → 章节卡，含已提交正文的分开计数与歧义/未认领报告。',
    },
    {
      method: 'characters',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        { name: 'volume', wire: 'volume', schema: string(), acceptsUndefined: true },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        characters: array(object({
          id: string(),
          entityId: string(),
          name: string(),
          type: string(),
          volume: string(),
          // A status object, never a path: the client gets an opaque resource
          // token and renders an empty frame for anything that is not `ready`
          // (audit B07).
          portrait: object({
            status: string(),
            state: string(),
            verified: boolean(),
            resourceId: string(),
            sourcePath: string(),
            reason: string(),
          }),
          planState: string(),
          sourcePath: string(),
        })),
      }),
      signature: 'async characters(root: string, volume?: string, sessionId: string): Promise<CharacterRoster>',
      summary: '角色清单：身份、分卷状态与立绘状态对象（ready / waived / missing / broken）。',
    },
    {
      method: 'getMedia',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        { name: 'resourceId', wire: 'resourceId', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        mime: string(),
        bytes: number(),
        base64: string(),
        sourcePath: string(),
        code: string(),
        reason: string(),
      }),
      signature: 'async getMedia(root: string, resourceId: string, sessionId: string): Promise<MediaPayload>',
      summary: '按受控资源标识读取立绘字节：Host 重新查记录并复核边界，浏览器拿不到本地路径。',
    },
    {
      method: 'listWorks',
      // **The parameter is a grant, not a directory** (audit H05). It used to be an
      // arbitrary absolute path: a caller could point the Host at any readable directory on
      // the machine and get back a recursive listing with absolute roots, titles, phases and
      // issues — without binding anything.
      //
      // The `workspaceRoot` **name** is kept because it is the wire field both halves already
      // use, and renaming a field buys nothing here — what changed is the *semantics*, and a
      // semantic change is documented rather than signalled by a spelling:
      //
      // ```text
      //   workspaceRoot === ''   → the roots **this session** registered (registered when it
      //                            bound a work). No scan of anything a caller names, never
      //                            `process.cwd()`, and never another session's workspaces.
      //   workspaceRoot !== ''   → read as a Host-issued grant token. Anything that is not a
      //                            live token — including every absolute path a caller can
      //                            name — is refused with WORKSPACE_GRANT_INVALID.
      // ```
      //
      // The name being a slight misnomer is a real cost and it is recorded here rather than
      // left for a reader to discover; `tests/listworks-boundary.test.mjs` asserts that an
      // absolute path is *refused*, which is the property that matters.
      //
      // ## 范围是**按会话**的，所以身份是必要输入（审计 HOST-01）
      //
      // 这个方法曾经把范围答成"Host 登记过的**所有**根"：身份根本没有出现在 wire 上，于是
      // A 打开过的工作区会出现在 B 的列表里。现在 `sessionId` 是**第一个**参数，且声明为
      // `source: 'lookup'`（与其余顶层身份参数一样）—— 网关把运行时解析出的 Session 交下来，
      // 调用方无法自报；伪造的 id 在 provider 处解析不出来，方法体不执行；缺失的 id 在
      // `assertExactArguments` 处被拒（lookup 参数不能声明 `acceptsUndefined`）。
      //
      // 这个参数**声明在最前**，而不是像别的方法那样追加在末尾：它是一个新协议，旧客户端
      // 的单个实参会在参数个数校验处被拒（`gateway/arguments-invalid`），而这正是我们想要的
      // —— 一个仍然只发一个实参的旧客户端必须**明确失败**，而不是被读成"一个 token、没有
      // 会话"，然后在缺少身份的情况下拿到一个更大的范围（方案 §8.3 第 3 条：协议变更要
      // 显式失败，不能静默改道）。
      //
      // ## token 与身份必须同时成立
      //
      // 出示 token 时不再"从 token 反查会话" —— 那是一个循环，被验证的身份来自被出示的凭据。
      // 现在两者都给出并比对一致：token 属于另一个会话 → `WORKSPACE_GRANT_INVALID`。
      // **随机 token 不能代替身份校验**（它解决"猜不出来"，不解决"这是不是你的"）。
      //
      // ## What the result may contain
      //
      // `root` is filled for two kinds of row, and they are the same kind of fact:
      //
      // * the work this session is bound to — the author already knows that path;
      // * every work **inside the root a live grant covered** — the grant was issued by
      //   `bindProject` to the session that owns that root, so those paths were already
      //   inside what the caller was allowed to name.
      //
      // Every other row carries `displayName` + `projectId` and no absolute path. Without a
      // token there is no grant, so only the bound work gets its path back — that is the
      // distinction that keeps H05's property ("no arbitrary directory") from degrading into
      // "never say a path", which would leave the picker with no bindable row at all.
      // See the implementation in `index.js` for the projection.
      parameters: [
        { name: 'sessionId', wire: 'sessionId', schema: string() },
        { name: 'workspaceRoot', wire: 'workspaceRoot', schema: string() },
      ],
      result: object({
        ok: boolean(),
        works: array(object({
          projectId: string(),
          root: string(),
          displayName: string(),
          title: string(),
          phase: string(),
          contractVersion: string(),
          bound: boolean(),
          issues: array(string()),
        })),
        truncated: boolean(),
        code: optional(string()),
        reason: string(),
        issues: array(string()),
      }),
      signature: 'async listWorks(sessionId: string, workspaceRoot: string): Promise<WorkRoster>',
      summary: '列出**本会话已授权工作区**里可绑定的作品；第一个参数是运行时解析的会话身份，第二个是 Host 签发的一次性 grant（空字符串表示"本会话已登记的根"），不接受任意绝对路径。',
    },
    {
      method: 'bindProject',
      parameters: [
        { name: 'sessionId', wire: 'sessionId', schema: string() },
        { name: 'root', wire: 'root', schema: string() },
      ],
      result: object({
        ok: boolean(),
        projectId: string(),
        root: string(),
        title: string(),
        // **The workspace grant for the work just bound** (audit H05). Binding a work is the
        // one Host-side fact that says "the author opened this directory", so it is also
        // where the work's parent directory becomes a granted workspace. The token is
        // returned here because `listWorks` takes one and nothing else can mint it over the
        // wire: a grant the caller could name would not be a grant.
        //
        // Empty when the parent directory could not be registered (a volume root, a system
        // directory, a reparse point) — `issues` then says why, and the binding itself still
        // succeeded.
        workspaceGrant: string(),
        issues: array(string()),
      }),
      signature: 'async bindProject(sessionId: string, root: string): Promise<ProjectBinding>',
      summary: '把一个会话绑定到一部作品；根目录在 Host 侧校验后才记录。',
    },
    {
      method: 'jobs',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        jobs: array(object({
          id: string(),
          kind: string(),
          state: string(),
          cursor: string(),
          updatedAt: string(),
        })),
        issues: array(string()),
      }),
      signature: 'async jobs(root: string, sessionId: string): Promise<JobCatalogue>',
      summary: '任务目录：最近 50 条任务的 id / 类型 / 状态 / 进度 / 更新时间，不含任务载荷。',
    },
    {
      method: 'currentProject',
      parameters: [{ name: 'sessionId', wire: 'sessionId', schema: string() }],
      result: object({
        ok: boolean(),
        projectId: string(),
        root: string(),
        title: string(),
        issues: array(string()),
      }),
      signature: 'async currentProject(sessionId: string): Promise<ProjectBinding>',
      summary: '读取本会话绑定的作品；未绑定时返回 PROJECT_UNBOUND，不回落到工作目录。',
    },
    {
      method: 'chapters',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        { name: 'limit', wire: 'limit', schema: string() },
        { name: 'cursor', wire: 'cursor', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        chapters: array(object({
          number: number(),
          // Stable identity of the prose chapter, plus the number the document
          // itself declares. A file name is not an identity across volumes
          // (audit B16), so both travel with the row.
          chapterId: string(),
          declaredNumber: number(),
          volume: string(),
          fileName: string(),
          title: string(),
          characters: number(),
          bytes: number(),
        })),
        total: number(),
        nextCursor: string(),
        issues: array(string()),
      }),
      signature: 'async chapters(root: string, limit: string, cursor: string, sessionId: string): Promise<ChapterCatalogue>',
      summary: '已提交正文章节目录：只返回元数据，带游标分页。',
    },
    {
      method: 'chapterText',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        { name: 'fileName', wire: 'fileName', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        chapter: jsonValue(),
        issues: array(string()),
      }),
      signature: 'async chapterText(root: string, fileName: string, sessionId: string): Promise<ChapterText>',
      summary: '读取单章正文；与目录分开，避免一次把整本书拉进浏览器。',
    },
    {
      method: 'settings',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        { name: 'limit', wire: 'limit', schema: string() },
        { name: 'cursor', wire: 'cursor', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        settings: array(object({
          path: string(),
          type: string(),
          title: string(),
          bytes: number(),
        })),
        total: number(),
        nextCursor: string(),
        issues: array(string()),
      }),
      signature: 'async settings(root: string, limit: string, cursor: string, sessionId: string): Promise<SettingCatalogue>',
      summary: '设定对象目录：人类可读标题而非全路径，带游标分页。',
    },
    {
      method: 'settingDetail',
      parameters: [
        { name: 'root', wire: 'root', schema: string() },
        { name: 'path', wire: 'path', schema: string() },
        // The session this call is for (audit B09). Without it the scope gate has no
        // way to know which work the caller is bound to, and the only thing left is to
        // trust a caller-supplied path — which is the defect. Declared **last** so the
        // existing argument positions do not move.
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        object: jsonValue(),
        issues: array(string()),
      }),
      signature: 'async settingDetail(root: string, path: string, sessionId: string): Promise<SettingDetail>',
      summary: '读取单个设定对象的原文 Markdown，含未知 frontmatter 与自定义小节。',
    },
    {
      method: 'activateWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        mode: string(),
        unit: string(),
        activated: number(),
        excluded: number(),
        entries: array(object({
          key: string(),
          world: string(),
          comment: string(),
          content: string(),
          order: number(),
          // §4.7 asks the tester to show 关键词. They were dropped here even though the
          // engine hands them over — and they are what the author edits when nothing
          // fires.
          keywords: array(string()),
        })),
        excludedEntries: array(object({
          key: string(),
          world: string(),
          comment: string(),
          reason: string(),
          phase: string(),
          keywords: array(string()),
        })),
        // The engine computes all four of these; the wire used to declare none of
        // them, so the recursion trail, the per-phase trace, the pending timed-effect
        // diff and the conflicts never reached the screen. `client.js` read
        // `recursion.steps` on top of that, while the engine names the field `loops`.
        recursion: jsonValue(),
        trace: jsonValue(),
        timedEffectDiff: jsonValue(),
        conflicts: jsonValue(),
        budgetDetail: jsonValue(),
        warnings: array(jsonValue()),
      }),
      signature: 'async activateWorldbook(payload: object): Promise<ActivationResult>',
      summary: '激活测试器：命中、未命中与排除原因，不花模型调用。',
    },
    {
      method: 'previewChapterWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        mode: string(),
        unit: string(),
        // Which chapter task was tested, so the answer can be attributed. A preview
        // that does not name its subject is a number nobody can act on. `number` is a
        // JSON value rather than a number because a card with no declared chapter
        // number is a real state — `null` says "unnumbered", and rejecting it here
        // would make the tester unusable on exactly the works that need it most.
        chapter: object({
          number: jsonValue(),
          title: string(),
          path: string(),
        }),
        // Which books took part and which scope put each one there. This is the
        // tester's answer to 「这次生成会用哪几本书」.
        books: array(jsonValue()),
        binding: jsonValue(),
        missing: array(string()),
        activated: number(),
        excluded: number(),
        entries: array(object({
          key: string(),
          world: string(),
          comment: string(),
          content: string(),
          order: number(),
          keywords: array(string()),
        })),
        // The reasons, not just the count: 「3 条被排除」 is the same sentence whether
        // the keywords missed or the knowledge boundary filtered them.
        excludedEntries: array(object({
          key: string(),
          world: string(),
          comment: string(),
          reason: string(),
          phase: string(),
          keywords: array(string()),
        })),
        budgetDetail: jsonValue(),
        recursion: jsonValue(),
        conflicts: jsonValue(),
        warnings: array(jsonValue()),
        // §4.7 asks the tester to show 注入位置; the tavern projection never carried it.
        placement: jsonValue(),
        // A preview stages nothing: a test pass is not an adoption.
        effectsStaged: boolean(),
        derivedRefreshes: array(jsonValue()),
        // **角色过滤身份（审计 B-01）。** 测试器必须能说出**过滤器实际比较的是哪个字符串**，
        // 以及它是不是酒馆会用的头像键 —— 否则「降级匹配」与「白名单本来就没命中」在界面上
        // 长得一模一样，作者会去改关键词，而真正该改的是角色身份。
        //
        // `jsonValue()` 而不是写死字段：这个结构由兼容层决定（`characterKey` /
        // `characterName` / `degraded` / `affected`），把它在这里再描述一遍就会有两份定义。
        characterFilter: jsonValue(),
        // **只在严格模式下有值**：那一次运行被**拒绝**而不是降级。没有它时，被拒绝的运行在
        // 界面上读成「0 条命中」，也就是「你的关键词写错了」—— 一个把责任指错方向的结论。
        blocked: jsonValue(),
      }),
      signature: 'async previewChapterWorldbook(payload: object): Promise<ChapterActivationPreview>',
      summary: '激活测试器（章节任务）：按绑定层与小说语义预测这次生成会注入哪些条目。',
    },
    {
      method: 'listWorldbooks',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: optional(string()),
        books: array(object({
          bookId: string(),
          revision: number(),
          sourceName: string(),
          sourceFormat: string(),
          entryCount: number(),
          unreadable: boolean(),
          reason: string(),
        })),
      }),
      signature: 'async listWorldbooks(payload: object): Promise<WorldbookLibrary>',
      summary: '列出作品目录下已落盘的世界书。',
    },
    {
      method: 'importWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: optional(string()),
        bookId: string(),
        revision: number(),
        entryCount: number(),
        sourceFormat: string(),
        issues: array(jsonValue()),
        warnings: array(jsonValue()),
      }),
      signature: 'async importWorldbook(payload: object): Promise<WorldbookImportResult>',
      summary: '导入世界书并落盘（原件 + 规范化副本 + 不可变修订）。',
    },
    {
      method: 'listPresets',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: optional(string()),
        root: optional(string()),
        scope: optional(string()),
        presets: array(object({
          id: string(),
          sourceName: string(),
          latestRevision: number(),
          revisionCount: number(),
          unknownFields: array(string()),
        })),
      }),
      signature: 'async listPresets(payload: object): Promise<PresetLibrary>',
      summary: '列出作品目录下已落盘的预设（稳定 ID 与修订数）。',
    },
    {
      method: 'importPreset',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: optional(string()),
        id: string(),
        revision: number(),
        sourceName: string(),
        sourceFormat: string(),
        unknownFields: array(string()),
        biasImported: optional(boolean()),
      }),
      signature: 'async importPreset(payload: object): Promise<PresetImportResult>',
      summary: '导入预设并落盘为不可变修订（原件逐字节保留）。',
    },
    {
      method: 'loadRevision',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: optional(string()),
        // The revision record is the compiler's input, so it crosses whole: a
        // preview cannot compile an id.
        revision: jsonValue(),
      }),
      signature: 'async loadRevision(payload: object): Promise<PresetRevisionResult>',
      summary: '读取一条预设修订（预览编译的输入）。',
    },
    {
      method: 'loadPresetLogitBias',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: optional(string()),
        id: string(),
        revision: number(),
        presets: jsonValue(),
      }),
      signature: 'async loadPresetLogitBias(payload: object): Promise<PresetLogitBiasResult>',
      summary: '读取 OpenAI 预设关联的独立 Logit Bias 词条库。',
    },
    {
      method: 'deriveWorldbookEntry',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bookId: string(),
        revision: number(),
        entryKey: string(),
        created: boolean(),
      }),
      signature: 'async deriveWorldbookEntry(payload: object): Promise<WorldbookDeriveResult>',
      summary: '从设定对象派生一个世界书条目（引用关系，不复制第二份事实权威）。',
    },
    {
      method: 'worldbookEntrySources',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        bookId: string(),
        revision: number(),
        total: number(),
        stale: number(),
        entries: array(object({
          entryKey: string(),
          comment: string(),
          key: array(string()),
          position: number(),
          order: number(),
          content: string(),
          // §4.7 requires the three source types to be displayed; §7.2 requires a
          // derived entry whose source moved to be marked stale.
          sourceType: string(),
          sourceDetail: string(),
          derived: boolean(),
          stale: boolean(),
          staleReason: string(),
        })),
      }),
      signature: 'async worldbookEntrySources(payload: object): Promise<WorldbookEntrySources>',
      summary: '列出条目及其来源类型（导入 / 派生 / 独立）与派生内容是否过期。',
    },
    {
      method: 'refreshDerivedEntries',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        checked: number(),
        stale: number(),
        refreshed: number(),
        revision: number(),
        failures: array(jsonValue()),
      }),
      signature: 'async refreshDerivedEntries(payload: object): Promise<WorldbookRefreshResult>',
      summary: '重新生成所有过期派生条目（生成路径编译前会自动执行一次）。',
    },
    {
      method: 'createWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bookId: string(),
        revision: number(),
        entryCount: number(),
      }),
      signature: 'async createWorldbook(payload: object): Promise<WorldbookCreateResult>',
      summary: '新建一本空世界书。',
    },
    {
      method: 'deleteWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        removed: number(),
      }),
      signature: 'async deleteWorldbook(payload: object): Promise<WorldbookDeleteResult>',
      summary: '删除一本世界书及其全部修订。',
    },
    {
      method: 'upsertWorldbookEntry',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bookId: string(),
        revision: number(),
        entryKey: string(),
        created: boolean(),
      }),
      signature: 'async upsertWorldbookEntry(payload: object): Promise<WorldbookEntryResult>',
      summary: '新增或改写一个条目，落成新修订（原件不动）。',
    },
    {
      method: 'deleteWorldbookEntry',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bookId: string(),
        revision: number(),
        entryKey: string(),
        // `deleteEntry` goes through the same edit path as `upsertEntry`, so it
        // reports the same fields — including `created`, which is always false here.
        // Declaring it is not redundancy: an undeclared field is stripped by
        // `object()` before it crosses the boundary.
        created: boolean(),
      }),
      signature: 'async deleteWorldbookEntry(payload: object): Promise<WorldbookEntryDeleteResult>',
      summary: '删除一个条目，落成新修订。',
    },
    {
      method: 'worldbookEntries',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        bookId: string(),
        revision: number(),
        total: number(),
        // The entry record is the engine's own shape (42 top-level keys), so it
        // crosses whole rather than being re-declared here — a second declaration
        // is how a field silently stops reaching the screen.
        entries: array(jsonValue()),
      }),
      signature: 'async worldbookEntries(payload: object): Promise<WorldbookEntryList>',
      summary: '读取一本书的条目（条目表的数据源）。',
    },
    {
      method: 'listWorldbookBindings',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: optional(string()),
        bindings: array(object({
          scope: string(),
          key: string(),
          bookId: string(),
        })),
        scopes: array(string()),
      }),
      signature: 'async listWorldbookBindings(payload: object): Promise<WorldbookBindingList>',
      summary: '列出作品的世界书绑定（哪个作用域绑了哪本书）。',
    },
    {
      method: 'setWorldbookBinding',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bindings: array(object({
          scope: string(),
          key: string(),
          bookId: string(),
        })),
      }),
      signature: 'async setWorldbookBinding(payload: object): Promise<WorldbookBindingResult>',
      summary: '绑定 / 解绑一本书到某个作用域。',
    },
    {
      method: 'resolveBoundBooks',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        books: array(object({
          bookId: string(),
          revision: number(),
        })),
        // The ordering provenance §7.4 requires: which scopes each book entered
        // from, and which one decided its position.
        sources: array(object({
          bookId: string(),
          scopes: array(string()),
          decidedBy: string(),
          position: number(),
        })),
        missing: array(string()),
        available: number(),
      }),
      signature: 'async resolveBoundBooks(payload: object): Promise<WorldbookBindingResolution>',
      summary: '解析一次生成参与的世界书及各自来源作用域。',
    },
    {
      method: 'listPresetBindings',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        bindings: array(object({
          scope: string(),
          taskType: string(),
          presetId: string(),
        })),
        // The legal task types travel with the list so the screen renders the real
        // choices rather than a second, hand-maintained copy of the design's
        // 设定/正文/审核 three.
        taskTypes: array(string()),
      }),
      signature: 'async listPresetBindings(payload: object): Promise<PresetBindingList>',
      summary: '列出作品的预设绑定（作品默认与各任务类型）。',
    },
    {
      method: 'setPresetBinding',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        project: string(),
        tasks: jsonValue(),
      }),
      signature: 'async setPresetBinding(payload: object): Promise<PresetBindingResult>',
      summary: '绑定 / 清除一层预设绑定（scope: project 或 task + taskType）。',
    },
    {
      method: 'resolvePresetBinding',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        presetId: string(),
        // Which layer decided it. `none` is a **result**, not a failure: a work with
        // no binding runs without a preset, and that must not read as a broken one.
        scope: string(),
        taskType: string(),
        revision: optional(number()),
        sourceName: string(),
        // The file name the generation path is pointed at, and whether that file is
        // already where the compiler looks. The library and the generation store are
        // two different directories, so "bound" and "reachable" are two facts — a
        // panel that shows only the first is how a preset silently fails to reach a
        // chapter.
        file: string(),
        deployed: boolean(),
        // Bindings that name a preset the library no longer has, reported rather
        // than dropped — a deleted preset must not look like a working one.
        dangling: array(object({
          scope: string(),
          presetId: string(),
        })),
        available: number(),
      }),
      signature: 'async resolvePresetBinding(payload: object): Promise<PresetBindingResolution>',
      summary: '解析一次任务实际使用的预设及其来源层（单次覆盖 / 任务类型 / 作品默认）。',
    },
    {
      method: 'importPresetFromText',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        id: string(),
        revision: number(),
        sourceFormat: string(),
        biasImported: optional(boolean()),
      }),
      signature: 'async importPresetFromText(payload: object): Promise<PresetImportResult>',
      summary: '从粘贴的 JSON 文本导入预设（原件逐字节保存）。',
    },
    {
      method: 'setPresetPromptEnabled',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        id: string(),
        revision: number(),
        // The revision the edit was made from. updateRevision returns it, and an
        // undeclared field is stripped by object() before it crosses the boundary.
        previousRevision: number(),
      }),
      signature: 'async setPresetPromptEnabled(payload: object): Promise<PresetEditResult>',
      summary: '开关预设自身 prompt_order 里的一个提示词（落成新修订）。',
    },
    {
      method: 'movePresetPrompt',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        id: string(),
        revision: number(),
        previousRevision: number(),
      }),
      signature: 'async movePresetPrompt(payload: object): Promise<PresetEditResult>',
      summary: '在 prompt_order 里移动一个提示词（越界时报错而不是静默不动）。',
    },
    {
      method: 'setPresetPromptContent',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: optional(string()),
        reason: string(),
        id: string(),
        revision: number(),
        previousRevision: number(),
      }),
      signature: 'async setPresetPromptContent(payload: object): Promise<PresetEditResult>',
      // The whole `data` object travels, not the edited field: `updateRevision` replaces
      // `normalized.data` rather than merging into it, so a partial payload would drop
      // every key the caller did not mention.
      summary: '改写一个提示词的内容，落成新修订（payload 的 data **替换** normalized.data）。',
    },
    {
      method: 'setPresetSampling',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        id: string(),
        revision: number(),
        previousRevision: number(),
        applied: array(string()),
        removed: array(string()),
        // `normalizePreset` re-materializes the catalog's known keys, so a removal of
        // a known key comes back. Reported rather than papered over.
        restored: array(object({
          key: string(),
          value: jsonValue(),
        })),
      }),
      signature: 'async setPresetSampling(payload: object): Promise<PresetSamplingResult>',
      summary: '设置预设的采样值（null 表示移除；被规范化还原的键会如实报告）。',
    },
    {
      method: 'savePresetLogitBias',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: optional(string()),
        reason: string(),
        id: string(),
        revision: number(),
        presets: jsonValue(),
      }),
      signature: 'async savePresetLogitBias(payload: object): Promise<PresetLogitBiasResult>',
      summary: '原子保存 OpenAI 预设关联的 Logit Bias 词条库。',
    },
    {
      method: 'diffPresetRevisions',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        from: number(),
        to: number(),
        added: array(string()),
        removed: array(string()),
        changed: array(object({
          key: string(),
          from: jsonValue(),
          to: jsonValue(),
        })),
        // The order is reported separately because its **sequence** is the point:
        // the same entries in a different order compile differently.
        orderChanged: boolean(),
        orderFrom: array(string()),
        orderTo: array(string()),
      }),
      signature: 'async diffPresetRevisions(payload: object): Promise<PresetDiffResult>',
      summary: '比较两条预设修订：增删改的顶层键与提示词顺序变化。',
    },
{
      method: 'plotItems',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        related: array(jsonValue()),
        other: array(jsonValue()),
      }),
      signature: 'async plotItems(payload: object): Promise<PlotItemsResult>',
      summary: '大纲屏的关联事项：plot/ 下的文档及其标题，按本章相关与否分组。',
    },
    {
      method: 'nextActions',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        primary: jsonValue(),
        blocked: array(jsonValue()),
        history: array(jsonValue()),
        precondition: jsonValue(),
      }),
      signature: 'async nextActions(payload: object): Promise<NextActionsResult>',
      summary: '主屏的下一步、待处理项（四态）与历史已解决项，含动作前置条件。',
    },
    {
      method: 'copyWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bookId: string(),
        revision: number(),
        entryCount: number(),
      }),
      signature: 'async copyWorldbook(payload: object): Promise<WorldbookCopyResult>',
      summary: '复制一本世界书（条目一并复制，键按新书重编）。',
    },
    {
      method: 'batchEditWorldbookEntries',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        bookId: string(),
        revision: number(),
        changed: number(),
        skipped: array(string()),
      }),
      signature: 'async batchEditWorldbookEntries(payload: object): Promise<WorldbookBatchResult>',
      summary: '一次改动多条条目，只落一个修订；未提到的字段保持不变。',
    },
    {
      method: 'redactRequest',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        json: string(),
        bytes: number(),
        removed: array(object({
          path: string(),
          rule: string(),
          preview: string(),
        })),
        kept: array(string()),
      }),
      signature: 'async redactRequest(payload: object): Promise<RedactRequestResult>',
      summary: '把编译后的请求脱敏成可复制的 JSON，并报告去掉了什么、保留了什么。',
    },
    {
      method: 'worldbookEntryFields',
      parameters: [],
      result: object({
        ok: boolean(),
        reason: string(),
        groups: array(object({
          id: string(),
          fields: array(object({
            name: string(),
            kind: string(),
            values: array(jsonValue()),
            nullable: optional(boolean()),
            min: optional(number()),
            max: optional(number()),
            legacyBoolean: optional(boolean()),
          })),
        })),
      }),
      signature: 'async worldbookEntryFields(): Promise<WorldbookEntryFieldsResult>',
      summary: '世界书条目的可编辑字段分组（基础/位置/高级激活/扫描过滤/时效）。',
    },
    {
      method: 'searchProse',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        chapters: number(),
        total: number(),
        truncated: boolean(),
        hits: array(object({
          fileName: string(),
          chapterNumber: number(),
          chapterTitle: string(),
          line: number(),
          column: number(),
          snippet: jsonValue(),
        })),
      }),
      signature: 'async searchProse(payload: object): Promise<ProseSearchResult>',
      summary: '搜索已提交正文（章节内 / 全书），返回命中位置与上下文片段。',
    },
    {
      method: 'settingForEdit',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        object: jsonValue(),
      }),
      signature: 'async settingForEdit(payload: object): Promise<SettingForEditResult>',
      summary: '读取一个设定对象供编辑（正文与 frontmatter 分开）。',
    },
    {
      method: 'writeSetting',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        path: string(),
        bytes: number(),
        changed: boolean(),
        // 保存有版本冲突检查 (§5.4 设定 验收). Carried on success **and** on refusal: on
        // success it is the version the write produced, so a second save in the same
        // session is not refused as a conflict against the author's own first save; on a
        // refusal it is what the file actually is now.
        version: string(),
      }),
      signature: 'async writeSetting(payload: object): Promise<SettingWriteResult>',
      summary: '写回一个设定对象；未知 frontmatter 键与自定义段逐字保留。',
    },
    {
      method: 'characterDetail',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        character: jsonValue(),
        document: jsonValue(),
        facts: jsonValue(),
      }),
      signature: 'async characterDetail(payload: object): Promise<CharacterDetailResult>',
      summary: '读取一个角色的身份、收录状态与源文档。',
    },
    {
      method: 'exportProse',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        text: string(),
        format: string(),
        characters: number(),
        chapters: array(jsonValue()),
        toc: array(object({
          number: number(),
          title: string(),
          fileName: string(),
          characters: number(),
        })),
      }),
      signature: 'async exportProse(payload: object): Promise<ProseExportResult>',
      summary: '导出正文（全书/单卷/章节范围，Markdown 或 UTF-8 TXT）。',
    },
    {
      method: 'prepareSubmission',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: optional(string()),
        reason: string(),
        // The record the next three steps operate on. It crosses whole because the
        // commit re-reads it, and a projection here would be a second, weaker copy.
        submission: jsonValue(),
        memory: jsonValue(),
      }),
      signature: 'async prepareSubmission(payload: object): Promise<SubmissionPrepareResult>',
      summary: '为一个候选准备提交记录（只读，不写作品）。',
    },
    {
      method: 'previewSubmission',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        files: array(jsonValue()),
        // The digests the author is shown. Committing them is what makes the
        // authorisation bind to a specific result (design §8.5).
        authorization: jsonValue(),
      }),
      signature: 'async previewSubmission(payload: object): Promise<SubmissionPreviewResult>',
      summary: '预览提交将改动的文件与授权摘要。',
    },
    {
      method: 'commitSubmission',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        state: string(),
        applied: boolean(),
        writes: number(),
        steps: array(jsonValue()),
        adoption: optional(jsonValue()),
        id: optional(string()),
        path: optional(jsonValue()),
        message: optional(jsonValue()),
        idempotent: optional(boolean()),
        effects: optional(array(jsonValue())),
        conflicts: optional(array(jsonValue())),
      }),
      signature: 'async commitSubmission(payload: object): Promise<SubmissionCommitResult>',
      summary: '提交正文（需带预览返回的授权；无授权会被拒）。',
    },
    {
      method: 'rollbackSubmission',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        state: string(),
        reverted: number(),
        conflicts: array(jsonValue()),
      }),
      signature: 'async rollbackSubmission(payload: object): Promise<SubmissionRollbackResult>',
      summary: '回退一次提交（作者改过的文件保留并列进冲突）。',
    },
    {
      method: 'resumeSubmission',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        state: string(),
        // Only the writes **this call** performed — a resumed submission skips the steps
        // whose digests already match, and `writes` counting those would overstate what the
        // call did.
        writes: number(),
        resumed: boolean(),
        skipped: array(jsonValue()),
        conflicts: array(jsonValue()),
        // The step log and the side effects this call performed. Declared rather than
        // dropped: the 提交 stage renders the per-step outcome, and a resume whose steps
        // never crossed the wire would show the author a bare "done" with nothing to
        // check it against — the shape the interface's own 「可解释的闭环」 rule forbids.
        steps: array(jsonValue()),
        effects: array(jsonValue()),
        adoption: optional(jsonValue()),
        id: optional(string()),
        path: optional(jsonValue()),
        message: optional(jsonValue()),
        applied: optional(boolean()),
        id: string(),
        path: string(),
        message: string(),
      }),
      signature: 'async resumeSubmission(payload: object): Promise<SubmissionResumeResult>',
      // §2.2 第 4 条「分阶段可恢复」. Without this descriptor a submission that stopped after
      // writing prose left the author one button — 回退 — which discards that prose.
      summary: '续做一次半完成的提交（按文件摘要判断哪一步已经跑过，不重复写；作者改过的文件不覆盖）。',
    },
    {
      method: 'submissions',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        submissions: array(jsonValue()),
      }),
      signature: 'async submissions(payload: object): Promise<SubmissionList>',
      summary: '列出作品的提交记录。',
    },
    {
      method: 'candidates',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        total: number(),
        // Records that exist on disk but could not be read. Reported rather than
        // silently skipped: one corrupt file must not hide the other candidates.
        unreadable: array(string()),
        candidates: array(object({
          recordId: string(),
          draftId: string(),
          state: string(),
          draftPath: string(),
          recordPath: string(),
          characters: number(),
          model: string(),
          finishReason: string(),
          chapter: number(),
          // Apart, not flattened: only a hard failure blocks a commit.
          hardFailures: array(jsonValue()),
          softFindings: array(jsonValue()),
          committable: boolean(),
          worldbook: jsonValue(),
        })),
      }),
      signature: 'async candidates(payload: object): Promise<CandidateList>',
      summary: '列出作品已生成的候选草稿（含硬错误与建议）。',
    },
    {
      method: 'candidateDetail',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        candidate: jsonValue(),
        draft: string(),
      }),
      signature: 'async candidateDetail(payload: object): Promise<CandidateDetail>',
      summary: '读取一个候选的全文与审核结果。',
    },
    {
      method: 'validateGeneration',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        errors: array(object({
          code: string(),
          // `_finding` names the field `range`; reading `field` yields `undefined`
          // for every finding, so the wire carries the name the source actually sets.
          range: string(),
          message: string(),
          suggestion: string(),
        })),
      }),
      signature: 'async validateGeneration(payload: object): Promise<GenerationValidation>',
      summary: '校验章节请求与设计（不调用模型，返回可定位到字段的错误）。',
    },
    {
      method: 'generateChapter',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        errors: array(object({
          code: string(),
          range: string(),
          message: string(),
          suggestion: string(),
        })),
        record: jsonValue(),
      }),
      signature: 'async generateChapter(payload: object): Promise<GenerationResult>',
      summary: '生成一章草稿（凭据由宿主解析，绝不经由请求体）。',
    },
    {
      method: 'previewGeneration',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        errors: array(object({
          code: string(),
          range: string(),
          message: string(),
          suggestion: string(),
        })),
        artifactId: string(),
        snapshotHash: string(),
        payloadHash: string(),
        summary: jsonValue(),
        presetBinding: jsonValue(),
      }),
      signature: 'async previewGeneration(payload: object): Promise<GenerationPreview>',
      summary: '编译本章待发送请求并冻结为不可变产物（不调用模型，不推进世界书时钟）。',
    },
    {
      method: 'cancelGeneration',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // `code` is declared because the **scope gate** can refuse this call (audit
        // B09): a write whose session cannot be resolved comes back as
        // `{ ok: false, code, reason }`, and `object()` projects onto declared keys —
        // so an undeclared `code` would be dropped and the screen would see a bare
        // "failed" with no way to tell a scope refusal from a cancelled run.
        // `tools/check-remote-authorization.mjs` asserts this for **every** write.
        code: string(),
        reason: string(),
      }),
      signature: 'async cancelGeneration(payload: object): Promise<CancelResult>',
      summary: '停止本会话正在进行的生成。',
    },
    {
      method: 'generationState',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        running: boolean(),
        // Optional, and declared so: `generationState` omits the key when no
        // chapter is in flight rather than sending `null`, which is the same
        // convention `worldbookState.previousUnit` states below. It used to be
        // declared as a plain `number()`, so the contract promised a field the
        // success response does not always carry.
        chapter: optional(number()),
        startedAt: number(),
      }),
      signature: 'async generationState(payload: object): Promise<GenerationStateResult>',
      summary: '查询本会话是否有生成在进行中。',
    },
    {
      method: 'runOperation',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        operation: string(),
        stdout: string(),
        stderr: string(),
        // The command's structured result. Its shape belongs to the command, so it
        // crosses whole rather than being re-declared here — a second declaration is
        // how a field silently stops reaching the screen.
        data: jsonValue(),
        durationMs: number(),
      }),
      signature: 'async runOperation(payload: object): Promise<OperationResult>',
      summary: '运行一个已声明的操作（白名单受控；写操作需先取一次性授权）。',
    },
    {
      method: 'previewOperation',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        operation: string(),
        // Whether this operation writes. A read operation gets `write: false` and **no**
        // token — issuing a token nothing will consume is how "the token exists" stops
        // meaning anything.
        write: boolean(),
        token: string(),
        expiresAt: string(),
        inputDigest: string(),
        baseDigest: string(),
        plan: jsonValue(),
      }),
      signature: 'async previewOperation(payload: object): Promise<OperationPreview>',
      summary: '预览一次操作；写操作会签发一次性授权（绑定会话、作品、参数与基线）。',
    },
    {
      method: 'previewMutation',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        // Whether this call needs a token at all. A read gets `needed: false` and no
        // token — signing a token nothing will consume is how "the token exists"
        // stops meaning anything.
        needed: boolean(),
        token: string(),
        expiresAt: string(),
        inputDigest: string(),
      }),
      signature: 'async previewMutation(payload: object): Promise<MutationPreview>',
      summary: '预览一次写调用；需要授权的会签发一次性令牌（绑定方法与输入摘要）。',
    },
    {
      method: 'operationSurface',
      parameters: [],
      result: object({
        ok: boolean(),
        allowed: array(object({
          name: string(),
          summary: string(),
          write: boolean(),
        })),
        excluded: array(object({
          name: string(),
          reason: string(),
        })),
      }),
      signature: 'async operationSurface(): Promise<OperationSurface>',
      summary: '列出浏览器可运行的操作，以及被排除的与原因。',
    },
    {
      method: 'exportPreset',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        text: string(),
        bytes: number(),
        form: string(),
      }),
      signature: 'async exportPreset(payload: object): Promise<PresetExportResult>',
      summary: '导出一条预设修订：原件逐字节，或规范化 JSON。',
    },
    {
      method: 'exportWorldbook',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        code: string(),
        reason: string(),
        text: string(),
        bytes: number(),
        form: string(),
        revision: number(),
        bookId: string(),
        sourceFormat: string(),
      }),
      signature: 'async exportWorldbook(payload: object): Promise<WorldbookExportResult>',
      summary: '导出一本世界书的修订：原件逐字节，或保留扩展字段的规范化 JSON。',
    },
    {
      method: 'worldbookSettings',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: string(),
        settings: jsonValue(),
        defaults: jsonValue(),
        // The specs cross the wire so the screen renders a control per setting from
        // the one declaration that also validates them.
        specs: jsonValue(),
        rejected: array(jsonValue()),
      }),
      signature: 'async worldbookSettings(payload: object): Promise<WorldbookSettingsResult>',
      summary: '读取作品的世界书全局设置与默认值。',
    },
    {
      method: 'setWorldbookSettings',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        settings: jsonValue(),
        rejected: array(jsonValue()),
      }),
      signature: 'async setWorldbookSettings(payload: object): Promise<WorldbookSettingsSaveResult>',
      summary: '修改作品的世界书全局设置（有任一非法值则整体不写入）。',
    },
    {
      method: 'worldbookState',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        reason: optional(string()),
        unit: string(),
        position: number(),
        // The containers are open maps keyed by `world::uid`, so their values are
        // the engine's own effect records rather than a shape this wire owns.
        sticky: jsonValue(),
        cooldown: jsonValue(),
        pending: jsonValue(),
        unitChanged: boolean(),
        previousUnit: optional(string()),
      }),
      signature: 'async worldbookState(payload: object): Promise<WorldbookStateResult>',
      summary: '读取作品的世界书时效时钟（sticky / cooldown / 待提交差异）。',
    },
    {
      method: 'commitWorldbookEffects',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        committed: boolean(),
        ops: number(),
        unit: string(),
        position: number(),
      }),
      signature: 'async commitWorldbookEffects(payload: object): Promise<WorldbookCommitResult>',
      summary: '采纳时提交已暂存的时效差异（预览不会提交）。',
    },
    {
      method: 'discardWorldbookEffects',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: object({
        ok: boolean(),
        // Declared so a **gate refusal** survives the codec (audit B09/B10):
        // `object()` projects onto declared keys, so an undeclared `code` turns
        // "you are not bound to this work" into a bare `{ ok: false }`.
        // **Optional**, because a successful response does not carry one — the
        // contract test would otherwise report a field that is declared and never
        // produced, which is indistinguishable from one that is silently dropped.
        code: optional(string()),
        reason: string(),
        discarded: boolean(),
        ops: number(),
      }),
      signature: 'async discardWorldbookEffects(payload: object): Promise<WorldbookDiscardResult>',
      summary: '丢弃已暂存的时效差异，时钟不动（被否决的草稿不推进世界时钟）。',
    },
    {
      method: 'previewProjectInitialization',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        plan: optional(jsonValue()),
        code: optional(string()),
        reason: optional(string()),
      }),
      signature: 'async previewProjectInitialization(payload: object, sessionId: string): Promise<ProjectInitializationPreview>',
      summary: '预览已绑定作品的固定 Story Bible 或记忆骨架初始化计划。',
    },
    {
      method: 'initializeProject',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      result: object({
        ok: boolean(),
        kind: optional(string()),
        created: optional(number()),
        files: optional(array(string())),
        importedFacts: optional(boolean()),
        code: optional(string()),
        reason: optional(string()),
      }),
      signature: 'async initializeProject(payload: object, sessionId: string): Promise<ProjectInitializationResult>',
      summary: '创建当前预览摘要对应的固定初始化骨架；需要一次性 Host 授权。',
    },
      {
        method: 'planningJob',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
        result: jsonValue(),
        signature: 'async planningJob(payload: object, sessionId: string): Promise<PlanningJob>',
        summary: '读取本作品与会话的立绘生成任务进度。',
      },
      {
        method: 'stopPlanningJob',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
        result: jsonValue(),
        signature: 'async stopPlanningJob(payload: object, sessionId: string): Promise<PlanningJobStop>',
        summary: '停止接收及后续立绘；不声称中断 ComfyUI 已提交的服务器任务。',
      },
      {
        method: 'readPlanningWorkspace',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
        result: jsonValue(),
        signature: 'async readPlanningWorkspace(payload: object, sessionId: string): Promise<PlanningWorkspace>',
        summary: '读取当前卷纲问题或交接证据与核验结果。',
      },
      {
        method: 'previewPlanningChange',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
        result: jsonValue(),
        signature: 'async previewPlanningChange(payload: object, sessionId: string): Promise<PlanningReview>',
        summary: '预览当前卷规划的完整文件，创建有界且限时的审阅引用。',
      },
      {
        method: 'applyPlanningChange',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
        result: jsonValue(),
        signature: 'async applyPlanningChange(payload: object, sessionId: string): Promise<PlanningResult>',
        summary: '复核证据并应用已审阅的卷规划；需要一次性授权。',
      },
      {
        method: 'previewPhaseDraft',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
      result: jsonValue(),
      signature: 'async previewPhaseDraft(payload: object, sessionId: string): Promise<PhaseDraftPreview>',
      summary: '读取 P0–P5 阶段问题并预览答案对应的待确认写入计划；不写入文件。',
    },
      {
        method: 'applyPhaseDraft',
        parameters: [
          { name: 'payload', wire: 'payload', schema: jsonValue() },
          { name: 'sessionId', wire: 'sessionId', schema: string() },
        ],
      result: jsonValue(),
      signature: 'async applyPhaseDraft(payload: object, sessionId: string): Promise<PhaseDraftApplyResult>',
      summary: '重算并应用当前已审阅的 P0–P5 阶段计划；需要一次性 Host 授权。',
    },
    {
      method: 'capabilityReport',
      parameters: [],
      result: jsonValue(),
      signature: 'async capabilityReport(): Promise<CapabilityReport>',
      summary: '兼容报告：逐项标注 支持 / 采用小说语义 / 仅保留 / 阻塞 与实际等级。',
    },
    {
      method: 'previewPrompt',
      parameters: [
        { name: 'payload', wire: 'payload', schema: jsonValue() },
      ],
      result: jsonValue(),
      signature: 'async previewPrompt(payload: object): Promise<PromptEnvelope>',
      summary: '提示词预览：与真实发送走同一编译链路，含信封摘要、快照摘要、世界书命中与预算。',
    },
  ]
}

/**
 * The hand-written host contribution.
 *
 * Carries the invocation list under **both** names the two registries use:
 *
 * - `invocations` — what `ctx.typert.register()` (the host registry) reads;
 * - `descriptors` — what `ctx.remote.$mount()` (the client gateway) reads.
 *
 * They are the same array. Emitting both from one source keeps the host's
 * declared contract and the client's mounted contract from drifting, which is
 * the failure mode a hand-written artifact is most prone to.
 *
 * @returns {object} a contribution accepted by `ctx.typert.register()`.
 */
export function buildHostContribution() {
  const lookupMethods = new Set(PAYLOAD_SESSION_LOOKUP_METHODS)
  const methods = methodTable().map((entry) => {
    if (!lookupMethods.has(entry.method)) return entry
    // The JSON payload remains one wire argument, while identity is a separate
    // required lookup argument. Never promote `payload.sessionId`: it is user
    // data, not evidence about which session is calling.
    return {
      ...entry,
      parameters: [
        ...entry.parameters,
        { name: 'sessionId', wire: 'sessionId', schema: string() },
      ],
      signature: entry.signature.replace('(payload: object)', '(payload: object, sessionId: string)'),
    }
  })
  const invocations = methods.map((entry) => directInvocation(entry.method, entry.parameters, entry.result))
  return {
    package: PACKAGE,
    face: 'host',
    schemas: [],
    invocations,
    // The classification travels **on the descriptor**, so a consumer does not have to
    // correlate a second list — a second list is how the two drift.
    descriptors: invocations.map((entry) => ({
      ...entry,
      classification: classificationOf(entry.method),
      // Default for a mutation is the generic one-time token: a write added tomorrow is
      // covered without anyone remembering to say so. `tools/check-remote-authorization.mjs`
      // still fails when a write names a protocol nobody explained.
      authorization: REMOTE_AUTHORIZATION[entry.method]
        ?? (classificationOf(entry.method) === 'mutation' ? 'one-time-token' : 'none'),
    })),
    model: {
      services: [
        {
          // The description used to say "只读项目服务" while `members` was built by
          // `methods.map(...)` — i.e. it registered **every** method, including all
          // the writes, as a read-only member. (Audit B10.) The text now says what
          // the service actually is.
          description: '小说工坊项目服务：作品发现、清单与状态投影、兼容层查询，以及受控的写操作与长任务。写操作需要宿主签发的一次性授权。',
          summary: '小说工坊项目服务（读 + 受控写）。',
          tags: [],
          jsDoc: '/**\n * 小说工坊项目服务：读查询与受控写操作。\n * 写操作经 runOperation 的通道，并需要 previewOperation 签发的一次性授权。\n */',
          key: SERVICE_KEY,
          exportName: 'NovelWorkshop',
          members: methods.map((entry) => ({
            kind: 'method',
            name: entry.method,
            signature: entry.signature,
            summary: entry.summary,
            jsDoc: `/**\n * ${entry.summary}\n */`,
          })),
          types: [],
        },
      ],
      events: [],
      objects: [],
    },
  }
}

/**
 * Register the contribution on a plugin context.
 *
 * `ctx.typert.register()` is the **host** registry: it commits into the local
 * descriptor store, which is what `TypertGateway.prepareInvocation` consults to
 * resolve a namespace/method pair. (`ctx.typert.remotes.register()` is the
 * client-side consumer selection and would not make the endpoint dispatchable.)
 *
 * Contract: registration is an effect owned by the caller's fiber, so unloading
 * the plugin withdraws the Remote namespace with it. A context without a
 * `typert` service is reported as a warning rather than a failure: the plugin's
 * tools and skills must keep working in compositions that do not expose Remote.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - host plugin context.
 * @returns {boolean} whether the contribution was registered.
 */
export function registerHostContribution(ctx) {
  const registry = ctx.get('typert')
  if (registry === undefined || typeof registry.register !== 'function') {
    ctx.logger?.warn?.('[dsh-novel-workshop] 未找到 typert 服务，Remote 命名空间未注册')
    return false
  }
  ctx.effect(() => registry.register(buildHostContribution()), 'novel-workshop:typert')
  return true
}

/** Re-exported so the client half can mirror the same namespace without restating it. */
export { optional }
