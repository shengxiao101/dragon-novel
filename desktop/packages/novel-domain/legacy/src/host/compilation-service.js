/**
 * The single compilation path for one generation request.
 *
 * The audit found three defects that are really one defect:
 *
 * - **B19** — the world book activation engine ran for the tester but **not for
 *   real generation**. The author enabled a world book, saw hits in the tester, and
 *   the model received nothing: no background, no knowledge boundary, no planted
 *   foreshadowing. Preview and send disagreed.
 * - **B21** — the request sent preset sampling fields unconditionally, ignoring the
 *   capability filter the compat layer already implements.
 * - **B22** — preview called `compileEnvelope` while production called
 *   `compileContext → resolvePreset → renderPromptBundle`, so the returned
 *   `envelopeHash` could not prove anything about what was actually sent.
 *
 * The fix is one function that turns an **immutable input snapshot** into one
 * envelope, with the world book activated exactly once and the budget settled
 * exactly once. Preview and generation both call it; the hash they compare is
 * therefore the same hash.
 *
 * ## Why an input snapshot rather than live reads
 *
 * Compilation must not re-read mutable configuration: if the preset file changes
 * between the preview and the send, the author would be approving one request and
 * sending another. The snapshot carries the revisions, the macro environment, the
 * random seed and the world books; anything not in the snapshot is not consulted.
 *
 * @module host/compilation-service
 */

import {
  activate,
  EXTENSION_PROMPT_ROLES,
  POSITION_NAME_BY_VALUE,
  ROLE_NAME_BY_VALUE,
  WORLD_INFO_POSITION,
} from '../compat/worldbook-activate.js'
import { resolveBookReferences } from '../compat/worldbook-import.js'
import { compileEnvelope } from '../compat/preset-compile.js'
import { resolveParameters } from '../compat/preset-compile.js'
import { sha256Text } from '../lib/hashing.js'

/** Stable codes reported by this service. */
export const COMPILATION_CODES = Object.freeze({
  SNAPSHOT_INVALID: 'COMPILATION_SNAPSHOT_INVALID',
  PRESET_MISSING: 'COMPILATION_PRESET_MISSING',
  REQUIRED_PARAMETER_UNSUPPORTED: 'COMPILATION_REQUIRED_PARAMETER_UNSUPPORTED',
  BUDGET_EXCEEDED: 'COMPILATION_BUDGET_EXCEEDED',
})

// The insertion positions are NOT redeclared here. A local copy of this enum is
// how `AFTER` came to be 4 — SillyTavern's `atDepth` — which silently dropped
// every `position: 1` entry and moved every `atDepth` entry into the `after`
// slot (world-info.js:855: before 0, after 1, ANTop 2, ANBottom 3, atDepth 4,
// EM 5/6, outlet 7). The compat layer already owns the authoritative copy and a
// contract test pins all eight values, so this module re-exports it.
export { WORLD_INFO_POSITION }

/**
 * Turn activated world-book entries into the compiler's slot content.
 *
 * Six destinations, and the difference between them matters:
 *
 * - `before` / `after` become the `worldInfoBefore` / `worldInfoAfter` slots.
 * - `atDepth` becomes an in-chat injection at the entry's declared depth and
 *   role, which is what SillyTavern's `atDepth` means (`openai.js:4609-4613`
 *   routes it through the CUSTOM_WI_DEPTH_ROLE extension prompt).
 * - `anTop` / `anBottom` join the author's note block, before and after it
 *   (`world-info.js:5149-5153`).
 * - `emTop` / `emBottom` join the example dialogue, before and after it
 *   (`script.js:4591-4594`, `mesExamplesArray.unshift/push`).
 * - `outlets` are **named** and not placed at all: they are read by the
 *   `{{outlet::key}}` macro wherever the preset puts that macro
 *   (`script.js:4615-4619`, `macros.js:668`).
 *
 * Anything left is reported rather than folded into a slot: the design document
 * forbids moving an entry to a different part of the prompt without saying so
 * (§7.1). An `outlet` entry with no `outletName` lands here too — SillyTavern
 * drops it silently (`world-info.js:5130-5132`), which is exactly the kind of
 * silent loss this report exists to prevent.
 *
 * @param {object[]} entries - activated entries, in activation order.
 * @returns {{before: object[], after: object[], atDepth: object[], anTop: object[], anBottom: object[], emTop: object[], emBottom: object[], outlets: Record<string, string>, unsupported: object[]}} the placement.
 */
export function placeActivatedEntries(entries) {
  const before = []
  const after = []
  const atDepth = []
  const anTop = []
  const anBottom = []
  const emTop = []
  const emBottom = []
  /** @type {Record<string, string>} */
  const outlets = {}
  const unsupported = []
  for (const entry of entries) {
    const content = String(entry.content ?? '')
    if (content === '') continue
    // `role` is SillyTavern's **numeric** enum (SYSTEM 0 / USER 1 / ASSISTANT 2).
    // Stringifying it produced role `"0"`, which is not one of the three roles a
    // message may carry — the atDepth entry then reached the request with a role
    // nobody recognised.
    const role = ROLE_NAME_BY_VALUE[entry.role] ?? ROLE_NAME_BY_VALUE[EXTENSION_PROMPT_ROLES.SYSTEM]
    const message = {
      role,
      name: String(entry.comment ?? entry.world ?? ''),
      content,
      // `depth` and `order` travel with the message so the compiler can place it
      // inside the history; dropping them here is what made atDepth entries land
      // in the `after` slot.
      depth: Number.isFinite(entry.depth) ? entry.depth : 4,
      order: Number.isFinite(entry.order) ? entry.order : 100,
      key: entry.key,
      world: entry.world,
      // The entry's stable address (`bookId::uid`). `key` above is the **keyword
      // array**, so a consumer that needs to name the entry — the activation tester's
      // 注入位置 table, or a record explaining why this text is in the prompt — has
      // nothing to point at without this. The wire declares `key: string()`, so
      // forwarding the keyword array as an address is what made the tester's result
      // fail its own codec.
      identity: String(entry?._plugin?.key ?? ''),
    }
    const position = entry.position
    if (position === WORLD_INFO_POSITION.before) before.push(message)
    else if (position === WORLD_INFO_POSITION.after) after.push(message)
    else if (position === WORLD_INFO_POSITION.atDepth) atDepth.push(message)
    else if (position === WORLD_INFO_POSITION.ANTop) anTop.push(message)
    else if (position === WORLD_INFO_POSITION.ANBottom) anBottom.push(message)
    else if (position === WORLD_INFO_POSITION.EMTop) emTop.push(message)
    else if (position === WORLD_INFO_POSITION.EMBottom) emBottom.push(message)
    else if (position === WORLD_INFO_POSITION.outlet) {
      const outletName = typeof entry.outletName === 'string' ? entry.outletName.trim() : ''
      if (outletName === '') {
        // Named outlets need a name. SillyTavern drops such an entry without a
        // word (`world-info.js:5130-5132`); reporting it keeps the loss visible.
        unsupported.push({
          key: entry.key,
          world: entry.world,
          position,
          positionName: 'outlet',
          reason: 'outlet_name_missing',
        })
        continue
      }
      // A second entry under the same outlet appends, matching how SillyTavern's
      // extension prompt accumulates text for one key.
      outlets[outletName] = outlets[outletName] === undefined
        ? content
        : `${outlets[outletName]}\n${content}`
    } else {
      unsupported.push({
        key: entry.key,
        world: entry.world,
        position,
        positionName: POSITION_NAME_BY_VALUE[position] ?? `unknown:${String(position)}`,
        reason: 'position_not_placed_by_compiler',
      })
    }
  }
  return { before, after, atDepth, anTop, anBottom, emTop, emBottom, outlets, unsupported }
}

/**
 * Compile one generation request from an immutable snapshot.
 *
 * The snapshot is validated before anything is read, because a partial snapshot
 * would compile into a plausible request that differs from what the author
 * approved. Every rejection names the missing or invalid field.
 *
 * @param {object} snapshot - the input snapshot.
 * @param {object} snapshot.revision - the preset revision to compile.
 * @param {object} snapshot.environment - the macro environment (author, focus, POV, time, seed).
 * @param {string} snapshot.mode - `novel` (default) or `tavern`.
 * @param {object} [snapshot.worldbook] - `{ books, context, state, random, budget }`.
 * @param {object} [snapshot.connection] - `{ contextLimit, outputReserve, capabilities }`.
 * @returns {object} `{ ok: true, envelope, worldbook }` or `{ ok: false, code, reason }`.
 */
export function compileGenerationEnvelope(snapshot) {
  if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { ok: false, code: COMPILATION_CODES.SNAPSHOT_INVALID, reason: '生成快照必须是对象' }
  }
  if (snapshot.revision === null || snapshot.revision === undefined) {
    return { ok: false, code: COMPILATION_CODES.PRESET_MISSING, reason: '生成快照缺少预设修订' }
  }
  if (snapshot.environment === null || typeof snapshot.environment !== 'object') {
    return { ok: false, code: COMPILATION_CODES.SNAPSHOT_INVALID, reason: '生成快照缺少宏环境' }
  }
  const mode = snapshot.mode === 'tavern' ? 'tavern' : 'novel'

  // ---- world book: activated **once**, before the prompt is assembled ----------
  //
  // This is the B19 fix. Previously the tester activated entries and generation did
  // not, so the model never received them.
  let worldbook = {
    activated: 0, excluded: 0, before: [], after: [], atDepth: [],
    anTop: [], anBottom: [], emTop: [], emBottom: [], outlets: {}, unsupported: [],
    trace: null, warnings: [], entries: [],
  }
  if (snapshot.worldbook !== null && snapshot.worldbook !== undefined) {
    const request = snapshot.worldbook
    if (!Array.isArray(request.books)) {
      return { ok: false, code: COMPILATION_CODES.SNAPSHOT_INVALID, reason: '世界书快照的 books 必须是数组' }
    }
    // Books may arrive as `{bookId}` references (that is what the screen holds) or
    // as whole records. Resolving here rather than at the call site keeps the
    // tester and the generation path on the same rule.
    const resolution = resolveBookReferences(request.root, request.books)
    if (resolution.books.length === 0 && resolution.failures.length > 0) {
      return {
        ok: false,
        code: COMPILATION_CODES.SNAPSHOT_INVALID,
        reason: resolution.failures.map((item) => item.reason).join('；'),
      }
    }
    const activation = activate({
      mode,
      books: resolution.books,
      context: request.context ?? {},
      ...(request.state === undefined ? {} : { state: request.state }),
      ...(request.random === undefined ? {} : { random: request.random }),
      ...(request.budget === undefined ? {} : { budget: request.budget }),
      ...(request.settings === undefined ? {} : { settings: request.settings }),
    })
    const placed = placeActivatedEntries(activation.entries)
    worldbook = {
      activated: activation.entries.length,
      excluded: activation.excluded.length,
      before: placed.before,
      after: placed.after,
      atDepth: placed.atDepth,
      anTop: placed.anTop,
      anBottom: placed.anBottom,
      emTop: placed.emTop,
      emBottom: placed.emBottom,
      outlets: placed.outlets,
      unsupported: placed.unsupported,
      trace: activation.trace,
      warnings: activation.warnings,
      entries: activation.entries,
      // The timed-effect diff is what a **commit** applies. It is reported, not
      // applied: an abandoned candidate must not advance the world's clock.
      timedEffectDiff: activation.timedEffectDiff,
    }
  }

  // ---- parameters: filtered by the provider's declared capability --------------
  //
  // B21: the request used to send every preset sampling field regardless of whether
  // the target provider accepts it. `resolveParameters` already implements the
  // filter; it simply was not on the production path.
  const parameters = resolveParameters({
    revision: snapshot.revision,
    connection: snapshot.connection ?? {},
    overrides: snapshot.overrides,
  })
  // `ok === false` means a **required** parameter could not be satisfied. The audit
  // is explicit that this must stop the generation rather than degrade silently:
  // a request missing a required field is not the request the author approved.
  if (parameters?.ok !== true) {
    const stopped = parameters?.stopped ?? {}
    return {
      ok: false,
      code: stopped.code ?? COMPILATION_CODES.REQUIRED_PARAMETER_UNSUPPORTED,
      reason: stopped.reason ?? `必要参数不满足：${stopped.parameter ?? '未知'}`,
    }
  }

  // ---- one envelope -----------------------------------------------------------
  //
  // The activated entries go into `environment.slots`, which is the map the compiler
  // actually reads for marker identifiers. Setting `worldbookBefore` on the
  // environment is **not** enough: `buildMacroEnvironment` derives that field from
  // the slots for reporting, while marker filling reads `environment.slots`
  // directly. Passing the wrong one produced `marker_slot_empty` for every world
  // book entry — the prompt compiled, looked healthy, and silently omitted the
  // background material. The budget is settled here, once, over the assembled
  // messages plus the output reserve.
  const environment = {
    ...snapshot.environment,
    slots: {
      ...(snapshot.environment.slots ?? {}),
      worldInfoBefore: worldbook.before,
      worldInfoAfter: worldbook.after,
      // The author's note and the example dialogue are slots the compiler already
      // reads (`buildMacroEnvironment` fills them from `source.slots`), so the two
      // AN positions and the two EM positions join those slots rather than being
      // reported as unplaceable. ANTop precedes ANBottom, and EMTop precedes
      // EMBottom, matching SillyTavern's `unshift`/`push` around the block.
      ...(worldbook.anTop.length + worldbook.anBottom.length === 0
        ? {}
        : { authorsNote: [...worldbook.anTop, ...worldbook.anBottom] }),
      ...(worldbook.emTop.length + worldbook.emBottom.length === 0
        ? {}
        : { dialogueExamples: [...worldbook.emTop, ...worldbook.emBottom] }),
    },
    worldbookBefore: worldbook.before,
    worldbookAfter: worldbook.after,
    // `atDepth` entries are not slot content: the compiler inserts them into the
    // message history at their declared depth and order, which is what
    // SillyTavern's `atDepth` means. This field is the channel `compileMessages`
    // reads for that; leaving it out is what sent them to the `after` slot.
    worldbookAtDepth: worldbook.atDepth,
    // Outlets are not placed at all — `{{outlet::key}}` reads them wherever the
    // preset puts that macro, so they are a name→text map rather than a slot.
    outlets: { ...(snapshot.environment.outlets ?? {}), ...worldbook.outlets },
  }
  // The volume workflow renders preset text/macros here, and owns project blocks
  // and external-reference ordering itself. Existing callers retain strict placement.
  if(snapshot.contextLayout==='unified-volume') {
    environment.slots={...environment.slots,scenario:[],chatHistory:[],worldInfoBefore:[],worldInfoAfter:[],authorsNote:[],dialogueExamples:[]}
    environment.worldbookBefore=[];environment.worldbookAfter=[];environment.worldbookAtDepth=[]
    environment.requiredSlots=[]
  }
  const envelope = compileEnvelope({
    revision: snapshot.revision,
    environment,
    mode,
    connection: snapshot.connection ?? {},
    overrides: snapshot.overrides,
  })
  if (envelope === null || typeof envelope !== 'object' || envelope.envelopeHash === undefined) {
    return { ok: false, code: COMPILATION_CODES.SNAPSHOT_INVALID, reason: '编译未产出带信封摘要的 Envelope' }
  }
  if (Array.isArray(envelope.blocked) && envelope.blocked.length > 0) {
    return {
      ok: false,
      code: COMPILATION_CODES.REQUIRED_PARAMETER_UNSUPPORTED,
      reason: `编译被阻塞：${envelope.blocked.map((item) => item.code ?? item).join(', ')}`,
    }
  }
  return { ok: true, envelope, worldbook, parameters, snapshotHash: snapshotHashOf(snapshot) }
}

/**
 * Identity of the **inputs** one compilation consumed.
 *
 * `envelopeHash` covers the compiled output, which is the right thing for "did the
 * request change". It is the wrong thing for "did the configuration change": a
 * macro environment edit that happens not to alter the rendered text leaves the
 * output identical, so an output-only check would let the author keep an
 * authorization they granted against a different configuration.
 *
 * This hash covers the whole snapshot — preset revision, macro environment, mode,
 * world-book revisions, character-filter identity, and connection — so the two questions
 * can be answered separately.
 *
 * @param {object} snapshot - the input snapshot passed to {@link compileGenerationEnvelope}.
 * @returns {string} the snapshot hash.
 */
export function snapshotHashOf(snapshot) {
  const revision = snapshot?.revision ?? null
  const books = Array.isArray(snapshot?.worldbook?.books) ? snapshot.worldbook.books : []
  const material = {
    // The revision's own identity, not its whole body: the body is large and the id
    // already changes whenever the content does.
    revisionId: revision?.id ?? null,
    revisionNumber: revision?.revision ?? null,
    rawHash: revision?.rawHash ?? null,
    mode: snapshot?.mode === 'tavern' ? 'tavern' : 'novel',
    environment: snapshot?.environment ?? null,
    // Book identity **and content**.
    //
    // `bookId` is derived from the source file name, so two different books imported
    // under the same name share an id — an identity-only hash would miss the swap and
    // let the author keep an authorization granted against the *other* book's
    // entries. `rawHash` is the imported text's digest, which is what actually
    // changes when the content does.
    books: books.map((book) => ({
      bookId: book?.bookId ?? null,
      revision: book?.revision ?? null,
      rawHash: book?.rawHash ?? null,
    })),
    connection: snapshot?.connection ?? null,
    ...(snapshot?.overrides === undefined ? {} : { overrides: snapshot.overrides }),
    ...(snapshot?.worldbook?.settings === undefined ? {} : { worldbookSettings: snapshot.worldbook.settings }),
    // 角色过滤身份（审计 B-01）。
    //
    // 它和 `books` 同类：是**输入**，不是输出。同一份配置在预览之后把 `character_key`
    // 从 `alice` 改成 `bob`，渲染出的文本可能一字不变（两个角色都没命中关键词），但作者
    // 批准的对象已经不是同一个了 —— 只比输出的摘要会放行这次改动。缺省 `null`，因此
    // 不传身份的快照得到的哈希与改动前完全一致（既有调用方一个字节都不受影响）。
    characterFilter: snapshot?.characterFilter ?? null,
  }
  return sha256Text(JSON.stringify(material))
}

/**
 * Assert that a preview and a send used the same compilation product.
 *
 * Two checks, because they answer different questions:
 *
 * - the **snapshot** hash must match, or the configuration changed between preview
 *   and send — the author would be approving one request and sending another;
 * - the **envelope** hash must match, or the same configuration produced a different
 *   request, which means compilation is not deterministic.
 *
 * **Not yet on the send path.** `generateDraft` renders through the tavern-preset
 * runtime (`renderPromptBundle`), which is a different preset subsystem from the
 * compat revisions this function compiles, so there is no snapshot hash to compare
 * against and no caller. It is kept because it is the guard the design document
 * requires (§4.8, "预览和真实发送必须使用同一份编译产物"), and it becomes usable
 * the moment generation is routed through {@link compileGenerationEnvelope} — which
 * is a preset-subsystem unification, not a wiring change. Until then the generation
 * record carries the world-book activation result instead (see
 * `src/host/generation-worldbook.js`), which is the part of "what was sent" that
 * could be reconstructed today.
 *
 * @param {{envelope: object, snapshotHash: string}} preview - what the author approved.
 * @param {{envelope: object, snapshotHash: string}} send - what is about to be sent.
 * @returns {{ok: boolean, code: string|null, reason: string}} the verdict.
 */
export function assertSameEnvelope(preview, send) {
  const previewSnapshot = preview?.snapshotHash
  const sendSnapshot = send?.snapshotHash
  if (typeof previewSnapshot === 'string' && typeof sendSnapshot === 'string' && previewSnapshot !== sendSnapshot) {
    return {
      ok: false,
      code: 'COMPILATION_SNAPSHOT_MISMATCH',
      reason: `配置在预览之后被改动（预览 ${previewSnapshot.slice(0, 12)}，现在 ${sendSnapshot.slice(0, 12)}）：请重新预览`,
    }
  }
  const left = preview?.envelope?.envelopeHash
  const right = send?.envelope?.envelopeHash
  if (typeof left !== 'string' || typeof right !== 'string') {
    return { ok: false, code: COMPILATION_CODES.SNAPSHOT_INVALID, reason: '两侧缺少信封摘要，无法证明预览与发送一致' }
  }
  if (left !== right) {
    return {
      ok: false,
      code: 'COMPILATION_ENVELOPE_MISMATCH',
      reason: `预览信封 ${left} 与实际发送信封 ${right} 不一致：请重新预览`,
    }
  }
  return { ok: true, code: null, reason: '' }
}
