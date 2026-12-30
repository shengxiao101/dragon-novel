/**
 * World-book activation for the **generation** path.
 *
 * Why this exists (audit D7). The activation engine was reachable from the
 * activation tester and from `previewPrompt`, but **not from real generation**:
 * `compileGenerationEnvelope` — the only caller of `activate` — had exactly one
 * call site, the preview, and `submission-service` never mentioned world books at
 * all. An author could watch entries light up in the tester and then generate a
 * chapter that received none of them.
 *
 * The two prompt paths use different preset subsystems (`previewPrompt` compiles a
 * compat preset revision; generation renders through the tavern-preset runtime), so
 * "call the same function" is not available without unifying those subsystems.
 * What *is* available, and what this module does, is put the **same activation
 * engine and the same placement rules** on the generation path.
 *
 * ## Which books participate
 *
 * The binding layer selects books from the persisted work, volume, and character
 * scopes, plus any explicit `chapterDesign.worldbooks` for this call. Merely
 * importing a book does not activate it for every chapter.
 *
 * ## Novel mode, not tavern mode
 *
 * Generation is novel semantics (design §7.3): the scan source is the structured
 * `NovelActivationContext`, not a chat message array, and the knowledge-boundary
 * filters run before keyword matching. Building that context from the chapter
 * design is what makes "未来卷情节 / 当前角色未知的真相" stay out of the scan.
 *
 * @module host/generation-worldbook
 */

import { activate } from '../compat/worldbook-activate.js'
import { listWorldbooks, resolveBookReferences } from '../compat/worldbook-import.js'
import { resolveCharacterIdentity, characterIdentityDescriptor } from './character-identity.js'
import { placeActivatedEntries } from './compilation-service.js'
import { resolveBoundBooks } from './worldbook-binding.js'
import { loadWorldbookState, stageWorldbookEffects, worldbookStateFingerprint } from './worldbook-state.js'
import { loadWorldbookSettings } from './worldbook-settings.js'
import { refreshDerivedEntries } from './worldbook-editor.js'

/**
 * 章节设计里**显式**写下的角色身份字段名（审计 B-01）。
 *
 * 两套拼写都接受：设计文件用 snake_case（与 `chapter_design` 的其它字段一致），
 * 直接从调用方传对象时用 camelCase 更自然。**两套都读、只有一套被写**。
 *
 * @type {readonly string[]}
 */
const DESIGN_CHARACTER_KEY_FIELDS = Object.freeze(['character_key', 'characterKey'])
const DESIGN_CHARACTER_NAME_FIELDS = Object.freeze(['character_name', 'characterName'])

/**
 * 从若干候选里取第一个非空字符串。
 * @param {...unknown} values - 候选值。
 * @returns {string} 取值；都取不到时返回空串。
 */
function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/**
 * 解析本次生成的角色过滤身份（审计 B-01）。
 *
 * ## 为什么必须在这里解析，而不是在发送前"再猜一次"
 *
 * 预览与发送是两条调用链（`previewChapterActivation` 与 `compileDraftRequest`），但它们
 * **共用 `buildNovelContext`**。把解析放在这里，两条链拿到的是同一个函数、同一份输入、
 * 同一个结果 —— 发送路径**不会**再从 POV 散文里猜一次身份。
 *
 * ## 解析不出来时的降级是**可见的**
 *
 * 解析失败（没有角色记录、同名歧义、卡片没有头像键）时仍然返回显示名，交给激活器做
 * 降级比对，并把结果标成 `character_filter_degraded`。**绝不**把显示名当成头像键写进
 * `characterKey` —— 那会让一条本该报"降级"的运行看起来像一次正常的酒馆语义比对。
 *
 * @param {object} input - `{ root, chapterDesign, characterKey, characterName, characterId, characterVolume, characterTagMap }`。
 * @returns {{characterKey: string, characterName: string, characterTagKey: string, tagMap: object, resolution: object|null}} 身份。
 */
export function resolveGenerationCharacterIdentity(input = {}) {
  // 已经解析过的身份原样复用：一次生成只解析一次，激活与报告读的是同一个对象。
  const precomputed = input.characterIdentity
  if (precomputed !== null && typeof precomputed === 'object'
    && typeof precomputed.characterKey === 'string' && typeof precomputed.tagMap === 'object') {
    return precomputed
  }
  const design = input.chapterDesign === null || typeof input.chapterDesign !== 'object' ? {} : input.chapterDesign
  const explicitKey = firstText(input.characterKey, ...DESIGN_CHARACTER_KEY_FIELDS.map((field) => design[field]))
  const explicitName = firstText(input.characterName, ...DESIGN_CHARACTER_NAME_FIELDS.map((field) => design[field]))
  const explicitId = firstText(input.characterId, design.character_id, design.characterId)
  const root = typeof input.root === 'string' ? input.root : ''

  // 完全没有查询条件：不做任何解析，也不编造一个身份。激活器会按"无身份"处理并如实报告。
  if (explicitKey === '' && explicitName === '' && explicitId === '' && root === '') {
    return { characterKey: '', characterName: '', characterTagKey: '', tagMap: {}, resolution: null }
  }

  const resolution = resolveCharacterIdentity(root, {
    key: explicitKey,
    // **只认显式字段**：`pov` 是一段散文（"第三人称，跟随沈砚"），把它当显示名会让
    // 一次降级比对看起来像一次成功的解析。没有 `character_name` 就是没有。
    name: explicitName,
    id: explicitId,
    ...(typeof input.characterVolume === 'string' && input.characterVolume !== ''
      ? { volume: input.characterVolume }
      : {}),
  })

  const characterKey = resolution.ok === true ? resolution.characterKey : ''
  const characterName = firstText(explicitName, resolution.characterName)
  // 标签映射的键与酒馆一致：`tagMap[characterTagKey]`（`world-info.js:4720`）。键用**头像键**
  // 优先，因为酒馆的 tagMap 就是按 `getCharaFilename()` 建的；降级时才退回显示名。
  const characterTagKey = characterKey !== '' ? characterKey : characterName
  const tagMap = {}
  if (characterTagKey !== '' && Array.isArray(resolution.tags) && resolution.tags.length > 0) {
    tagMap[characterTagKey] = [...resolution.tags]
  }
  return {
    characterKey,
    characterName,
    characterTagKey,
    tagMap: { ...(input.characterTagMap ?? {}), ...tagMap },
    resolution,
  }
}

/**
 * Build the novel-mode activation context from what the generation path knows.
 *
 * Every source is optional and an absent one simply contributes no text — the
 * engine treats an empty source as "nothing to scan" rather than as a match-all.
 *
 * ## Character identity (audit B-01)
 *
 * The context also carries **who this chapter is about**, in the two different
 * senses SillyTavern keeps apart:
 *
 * - `characterKey` — the **avatar base name**, which is what
 *   `entry.characterFilter.names` actually holds (`world-info.js:1411` writes it,
 *   `:4705` compares it, both from `getCharaFilename()` in `public/scripts/utils.js`).
 *   It is resolved from an explicit design field, or from the character record whose
 *   display name matches — never guessed from `pov`, which is prose.
 * - `characterName` — the display name, used **only** as a degraded fallback, and
 *   always reported as degraded.
 *
 * Both are returned even when resolution failed: "we know who you are but not your
 * avatar key" and "we do not know who you are" are different facts, and collapsing
 * them is how a silent mis-filter becomes invisible.
 *
 * @param {object} input - `{ root, chapterDesign, packet, continuityFacts, characterKey, characterName, characterId, characterVolume, characterTagMap }`.
 * @returns {object} the `NovelActivationContext`.
 */
export function buildNovelContext(input) {
  const design = input.chapterDesign === null || typeof input.chapterDesign !== 'object' ? {} : input.chapterDesign
  const packet = input.packet === null || typeof input.packet !== 'object' ? {} : input.packet
  const facts = input.continuityFacts === null || typeof input.continuityFacts !== 'object' ? {} : input.continuityFacts
  const identity = resolveGenerationCharacterIdentity(input)

  // The chapter's task text: the goal the author wrote, plus the expectation it
  // has to satisfy. These are the two fields the design document treats as the
  // chapter's own statement of what it is for.
  const taskParts = [design.immediate_goal, design.reader_expectation, design.ending_effect]
    .filter((part) => typeof part === 'string' && part.trim() !== '')
  const chapterTask = taskParts.length > 0 ? taskParts.join('\n') : ''

  // Scene participants come from the design's beats when they name anyone, and
  // otherwise from the packet's cast — the packet is the compiled view of who is
  // present, so it is the better source when the beats are prose.
  const beatText = Array.isArray(design.scene_beats)
    ? design.scene_beats.map((beat) => (typeof beat === 'string' ? beat : String(beat?.summary ?? beat?.text ?? ''))).join('\n')
    : ''
  const packetCharacters = Array.isArray(packet.characters)
    ? packet.characters.map((item) => (typeof item === 'string' ? item : String(item?.name ?? ''))).filter((name) => name !== '')
    : []

  // Confirmed facts only. A world-book entry must not activate on a fact the
  // story has not established yet — that is the knowledge boundary §7.3 requires.
  const confirmedFacts = Array.isArray(facts.confirmed)
    ? facts.confirmed.map((item) => (typeof item === 'string' ? item : String(item?.text ?? ''))).filter((text) => text !== '')
    : []

  const recentSegments = Array.isArray(packet.recent_prose)
    ? packet.recent_prose
    : (typeof packet.recent_prose === 'string' && packet.recent_prose !== '' ? [packet.recent_prose] : [])

  const designFields = []
  if (typeof design.pov === 'string' && design.pov !== '') designFields.push(`POV：${design.pov}`)
  if (typeof design.opposition === 'string' && design.opposition !== '') designFields.push(`对抗：${design.opposition}`)
  if (typeof design.choice === 'string' && design.choice !== '') designFields.push(`选择：${design.choice}`)
  if (typeof design.cost === 'string' && design.cost !== '') designFields.push(`代价：${design.cost}`)

  return {
    chapterTask,
    pov: typeof design.pov === 'string' ? design.pov : '',
    sceneCharacters: packetCharacters,
    location: typeof design.location === 'string' ? design.location : '',
    confirmedFacts,
    recentSegments,
    designFields: designFields.length > 0 ? designFields : [beatText].filter((text) => text !== ''),
    // ---- 角色过滤身份（审计 B-01）--------------------------------------------
    //
    // 这四个字段是 `applyCharacterFilter` 的输入，此前**一个都没有**：`buildNovelContext`
    // 只返回扫描文本，于是激活器只能回落到显示名，而酒馆的 `characterFilter.names` 存的是
    // 头像基名。一份在酒馆里好好的世界书，条目在这里被判成 `character_filtered` 后静默消失。
    characterName: identity.characterName,
    characterKey: identity.characterKey,
    characterTagKey: identity.characterTagKey,
    tagMap: identity.tagMap,
  }
}

/**
 * Activate the work's world books for one generation.
 *
 * Returns the placed entries **and** the full report, because a generation record
 * that does not say which entries reached the prompt cannot answer the only
 * question worth asking about it afterwards.
 *
 * @param {object} input - `{ root, chapterDesign, packet, continuityFacts, state, stageEffects, characterKey, characterName, characterId, characterVolume, characterTagMap }`.
 * @param {boolean} [input.stageEffects=true] - whether to stage the timed-effect diff.
 *   A **generation** stages it, because the diff has to be there when the chapter is
 *   adopted. A **preview** must not: the activation tester answers "what would this
 *   run inject", and a test pass is not an adoption — staging one would leave a diff
 *   for a chapter nobody generated, which `commitWorldbookEffects` would then apply.
 * @param {boolean} [input.strictCharacterIdentity=false] - audit B-01's strict mode.
 *   When on, a run whose character-name filter would have to fall back to the display
 *   name is **blocked** (`blocked.code = 'CHARACTER_KEY_UNCONFIRMED'`) instead of
 *   reporting a degraded result. Off by default: the fallback is the existing
 *   behaviour and turning strictness on for every work would refuse generations that
 *   work today. A caller that needs SillyTavern's semantics exactly opts in.
 * @returns {{enabled: boolean, reason: string, before: object[], after: object[], atDepth: object[], activated: number, excluded: number, warnings: object[], report: object|null, characterFilter: object|null, blocked: object|null}} the activation outcome; unresolved staged effects block another generation.
 */
export function activateForGeneration(input) {
  const root = typeof input.root === 'string' ? input.root : ''
  const empty = {
    before: [], after: [], atDepth: [], anTop: [], anBottom: [], emTop: [], emBottom: [],
    outlets: {}, unsupported: [], activated: 0, excluded: 0, warnings: [], report: null,
    binding: null,
    // Present even on the "no books" paths: a record that omits the identity cannot say
    // whether the absence of entries was a filtering decision or just an empty library.
    characterFilter: null,
    blocked: null,
  }
  if (root === '') return { enabled: false, reason: '缺少作品根目录', ...empty }

  const stored = listWorldbooks(root)
  if (stored.length === 0) return { enabled: false, reason: '作品目录下没有已落盘的世界书', ...empty }

  // Which books participate is the **binding** layer's question, not this module's
  // (design §7.1 keeps binding, activation and compilation apart). An explicit
  // `chapterDesign.worldbooks` is the one-off task set; everything else comes from
  // the scopes the author bound.
  const design = input.chapterDesign === null || typeof input.chapterDesign !== 'object' ? {} : input.chapterDesign
  const selected = Array.isArray(design.worldbooks) ? design.worldbooks.filter((id) => typeof id === 'string' && id !== '') : []
  const identity = resolveGenerationCharacterIdentity(input)
  const resolution = resolveBoundBooks({
    root,
    ...(typeof input.volume === 'string' ? { volume: input.volume } : {}),
    ...(identity.characterName !== '' ? { characterName: identity.characterName } : {}),
    ...(typeof input.persona === 'string' ? { persona: input.persona } : {}),
    ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
    ...(input.sessions instanceof Map ? { sessions: input.sessions } : {}),
    ...(selected.length > 0 ? { taskBooks: selected } : {}),
  })
  if (resolution.books.length === 0) {
    return {
      enabled: false,
      reason: resolution.missing.length > 0
        ? `绑定的世界书不存在：${resolution.missing.join('、')}`
        : (stored.length === 0 ? '作品目录下没有已落盘的世界书' : '没有绑定任何世界书'),
      ...empty,
      binding: { sources: resolution.sources, missing: resolution.missing, available: resolution.available },
    }
  }

  const chosen = resolution.books
  // §7.2 (`:416`) requires a stale derived projection to be regenerated **before the
  // next task compiles**. This is that point: the source object may have changed
  // since the entry was generated, and a prompt that carried the old text would be
  // quoting a fact the project no longer holds.
  const refreshResults = chosen.map((book) => ({ bookId: book.bookId, ...refreshDerivedEntries(root, book.bookId) }))
  const refreshes = refreshResults.filter((item) => item.ok !== true || item.refreshed > 0 || item.failures.length > 0)
    .map(({ bookId, ok, refreshed, stale, failures }) => ({ bookId, ok, refreshed, stale, failures }))
  const failedRefreshes = refreshResults.filter((item) => item.ok !== true || item.failures.length > 0)
  if (failedRefreshes.length > 0) {
    const reason = `世界书派生设定刷新失败：${failedRefreshes.map((item) => item.reason || item.failures.map((failure) => failure.reason).join('；')).join('；')}`
    return {
      ...empty, enabled: false, reason,
      blocked: { code: 'WORLD_BOOK_DERIVED_REFRESH_FAILED', reason },
      derivedRefreshes: refreshes,
      binding: { sources: resolution.sources, missing: resolution.missing, available: resolution.available },
    }
  }
  // The binding was resolved before the refresh; use each refreshed revision.
  const bookResolution = resolveBookReferences(root, refreshResults.map(({ bookId, revision }) => ({ bookId, revision })))
  if (bookResolution.books.length === 0) {
    return {
      enabled: false,
      reason: bookResolution.failures.length > 0
        ? bookResolution.failures.map((item) => item.reason).join('；')
        : '选定的世界书都无法读取',
      ...empty,
      binding: { sources: resolution.sources, missing: resolution.missing, available: resolution.available },
    }
  }

  const activationState = input.state === undefined
    ? loadWorldbookState(root, { unit: 'adopted_chapter_step' }).state
    : input.state
  const activationSettings = loadWorldbookSettings(root).settings
  const activation = activate({
    mode: 'novel',
    books: bookResolution.books,
    context: buildNovelContext({ ...input, characterIdentity: identity }),
    // The work's own settings, not the engine's defaults. Nothing persisted these
    // before, so every generation ran on the defaults and the author could neither
    // set scan depth / budget / recursion cap nor see that they were defaulted.
    settings: activationSettings,
    // The durable clock. Without it every generation starts from an empty world:
    // a `sticky: 2` entry never expires and a `cooldown` never elapses. Novel mode
    // counts **adopted chapter steps**, which is what a novel has instead of a chat
    // log (design §7.5).
    state: activationState,
    // The budget decides how many entries survive, so a caller that can set it must
    // be able to: a tester that cannot would report a different result from the run
    // it is meant to predict. Omitted, the engine's own default applies — which is
    // what generation has always used.
    ...(input.budget === undefined ? {} : { budget: input.budget }),
  })
  const placed = placeActivatedEntries(activation.entries)

  // ---- 角色过滤身份的报告与严格模式（审计 B-01）-----------------------------
  //
  // 身份是这次运行的**输入**，因此它必须能被事后重放：`characterFilter` 记下实际用于
  // 比对的字符串、模式（`avatar_key` / `display_name` / `none`）、是否降级，以及受影响的
  // 条目。`resolution` 记下解析本身（成功/歧义/未找到），因为「有条目被过滤」与
  // 「你的角色没认出来」是两件事，只报前者会让作者去查关键词。
  const characterFilterReport = {
    ...(activation.characterFilter ?? {
      characterKey: '', characterName: '', identity: '', mode: 'none', degraded: false,
      affectedEntries: [], filteredEntries: [],
    }),
    resolution: characterIdentityDescriptor(identity.resolution),
  }
  // 严格模式：作者要求**酒馆语义**（头像键）时，宁可拒绝这次生成，也不要发出一份
  // "按显示名猜出来的"请求。默认关闭 —— 打开它会拒绝今天能跑通的生成。
  const strict = input.strictCharacterIdentity === true || design.character_identity_strict === true
  if (strict && characterFilterReport.degraded && characterFilterReport.affectedEntries.length > 0) {
    const reason = characterFilterReport.resolution?.code === 'CHARACTER_KEY_AMBIGUOUS'
      ? `严格模式：显示名对上多个头像键，必须由作者选定 characterKey 才能发送（${characterFilterReport.resolution.characterName}）`
      : '严格模式：本次生成没有确认的角色头像键，角色名过滤将退化为显示名比对；'
        + '请在章节设计里写明 character_key，或补齐角色卡的头像信息'
    return {
      enabled: false,
      reason,
      ...empty,
      characterFilter: characterFilterReport,
      blocked: { code: 'CHARACTER_KEY_UNCONFIRMED', reason },
      binding: { sources: resolution.sources, missing: resolution.missing, available: resolution.available },
    }
  }
  // Stage the diff rather than applying it. A draft can still be rejected, and an
  // abandoned candidate must not advance the world's clock — so the effects are
  // recorded against the generation record and applied only on adoption, by
  // `commitWorldbookEffects`.
  //
  // `stageEffects: false` is the **preview** path: the tester asks what a run would
  // inject, and staging for it would leave a diff for a chapter nobody generated.
  const staged = input.stageEffects === false
    ? { staged: false, ops: 0, reason: 'preview' }
    : stageWorldbookEffects(root, activation.timedEffectDiff, {
      unit: 'adopted_chapter_step',
      ...(typeof input.recordId === 'string' && input.recordId !== '' ? { recordId: input.recordId } : {}),
    })
  if (staged.reason === 'pending_effects_unresolved') {
    const reason = '上一条生成的世界书时效差分尚未提交或丢弃；请先处理，再生成新章节'
    return {
      enabled: false,
      reason,
      ...empty,
      blocked: { code: 'WORLD_BOOK_EFFECTS_PENDING', reason },
      binding: { sources: resolution.sources, missing: resolution.missing, available: resolution.available },
    }
  }
  return {
    enabled: true,
    reason: '',
    before: placed.before,
    after: placed.after,
    atDepth: placed.atDepth,
    anTop: placed.anTop,
    anBottom: placed.anBottom,
    emTop: placed.emTop,
    emBottom: placed.emBottom,
    outlets: placed.outlets,
    unsupported: placed.unsupported,
    activated: activation.entries.length,
    excluded: activation.excluded.length,
    // **Why** each entry did not make it, not just how many did not. The count alone
    // is the one number an author cannot act on: "3 entries were excluded" is
    // identical whether the keywords missed, the knowledge boundary filtered them, or
    // the budget ran out. §4.7 requires the tester to show the reasons, and the
    // generation record benefits for the same reason.
    excludedEntries: activation.excluded.map((entry) => ({
      key: entry.key,
      world: entry.world,
      comment: entry.comment === undefined ? '' : String(entry.comment),
      reason: String(entry.reason),
      phase: String(entry.phase),
    })),
    warnings: activation.warnings,
    // Which books took part and which scope put each one there. A generation record
    // that cannot answer "why was this book in the prompt" cannot explain its output.
    binding: { sources: resolution.sources, missing: resolution.missing, available: resolution.available },
    // **Identity** of every book that actually took part (audit B02).
    //
    // The compilation snapshot hashes these, so that "the world book changed between
    // the preview and the send" is detectable. `bookId` alone is not enough: it is
    // derived from the source file name, so importing a different book under the same
    // name keeps the id and changes the content. `rawHash` is the imported text's
    // digest, which is what actually changes.
    bookIdentities: bookResolution.books.map((book) => ({
      bookId: String(book?.bookId ?? ''),
      rawHash: String(book?.rawHash ?? ''),
      revision: Number.isInteger(book?.revision) ? book.revision : null,
    })),
    // Reported so a generation record can say whether it regenerated anything, and
    // whether a refresh failed — a stale projection that could not be rebuilt is a
    // fact about the run, not a detail.
    derivedRefreshes: refreshes,
    // Which string the character-name filter compared against, and whether that was the
    // avatar key SillyTavern would have used (audit B-01). Recorded unconditionally —
    // an absent field would make "no character filter in this book" indistinguishable
    // from "we never looked".
    characterFilter: characterFilterReport,
    blocked: null,
    report: {
      unit: activation.unit,
      activationSettings,
      stateFingerprint: worldbookStateFingerprint(activationState),
      recursion: activation.recursion,
      budgetDetail: activation.budgetDetail,
      conflicts: activation.conflicts,
      // Reported but not applied: sending the generation stages this diff, and
      // `commitWorldbookEffects` applies it when the chapter is adopted.
      timedEffectDiff: activation.timedEffectDiff,
      effectsStaged: staged.staged,
      effectsOps: staged.ops,
      unsupported: placed.unsupported,
      failures: bookResolution.failures,
    },
  }
}

/**
 * Insert activated entries into an assembled message list.
 *
 * `before` / `after` become system messages around the existing content;
 * `atDepth` entries are inserted into the history at their declared depth, which
 * is what SillyTavern's `atDepth` means; `anTop` / `anBottom` and `emTop` /
 * `emBottom` join the author's note and the example dialogue, which the renderer
 * already emits as ordinary messages, so they are placed adjacent to it rather
 * than in a slot the renderer would have to know about.
 *
 * `outlets` are **not** injected: they are read by `{{outlet::key}}` wherever the
 * preset puts that macro. A preset without the macro legitimately receives none of
 * them, and injecting them anyway would put text where the preset did not ask for
 * it. The caller reports the outlet map so the omission is visible.
 *
 * The list is not mutated.
 *
 * @param {object[]} messages - the envelope's messages.
 * @param {object} placement - the placement from {@link activateForGeneration}.
 * @returns {object[]} the new message list.
 */
export function injectWorldbookMessages(messages, placement) {
  const list = Array.isArray(messages) ? messages : []
  const asMessage = (entry) => ({ role: entry.role ?? 'system', content: String(entry.content ?? '') })
  const before = (placement?.before ?? []).map(asMessage)
  const after = (placement?.after ?? []).map(asMessage)
  const anTop = (placement?.anTop ?? []).map(asMessage)
  const anBottom = (placement?.anBottom ?? []).map(asMessage)
  const emTop = (placement?.emTop ?? []).map(asMessage)
  const emBottom = (placement?.emBottom ?? []).map(asMessage)
  const atDepth = placement?.atDepth ?? []

  // The author's note and the example dialogue sit next to whatever the renderer
  // already produced for them. They are prepended/appendended to the whole list
  // when the renderer produced nothing for them, because the alternative — dropping
  // them — is the silent loss this whole module exists to avoid.
  let result = [...anTop, ...before, ...emTop, ...list, ...emBottom, ...after, ...anBottom]
  if (atDepth.length === 0) return result

  // Depth counts back from the end, matching `applyAbsoluteInjections`; order
  // breaks ties. Sorting descending and inserting from the deepest first keeps
  // the earlier insertions from shifting the later indices.
  const ordered = [...atDepth].sort((left, right) => (right.depth - left.depth) || (right.order - left.order))
  for (const entry of ordered) {
    const depth = Number.isFinite(entry.depth) ? Math.max(0, entry.depth) : 0
    const index = Math.max(0, result.length - depth)
    result = [
      ...result.slice(0, index),
      asMessage(entry),
      ...result.slice(index),
    ]
  }
  return result
}

/**
 * Resolve SillyTavern's named outlet macro in the already rendered preset messages.
 * This runs after activation, because only then do we know which entries filled an
 * outlet, and before final hashing/budgeting so the reported request is exact.
 */
export function expandWorldbookOutlets(messages, outlets = {}) {
  const source = Array.isArray(messages) ? messages : []
  const values = outlets !== null && typeof outlets === 'object' ? outlets : {}
  const used = new Set()
  const changedIndexes = []
  const expanded = source.map((message, index) => {
    const content = String(message?.content ?? '')
    if (!/{{outlet::(.+?)}}/i.test(content)) return message
    changedIndexes.push(index)
    return {
      ...message,
      content: content.replace(/{{outlet::(.+?)}}/gi, (_, rawKey) => {
        const key = rawKey.trim()
        if (!Object.hasOwn(values, key)) return ''
        used.add(key)
        return String(values[key] ?? '')
      }),
    }
  })
  return {
    messages: expanded,
    used: [...used],
    unused: Object.keys(values).filter((key) => !used.has(key)),
    changedIndexes,
  }
}
