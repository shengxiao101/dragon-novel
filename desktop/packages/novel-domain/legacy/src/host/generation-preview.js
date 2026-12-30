/**
 * 「本章待发送请求」：把编译冻结成产物，并让发送消费同一份字节。
 *
 * ## 它修的是什么（审计 B02）
 *
 * 界面上的"预览"和真正的生成曾经是**两条编译路径**：预览走 compat 预设子系统
 * （`compileGenerationEnvelope`），生成走 tavern-preset 运行时
 * （`renderPromptBundle` + `activateForGeneration`）。两条路径各自正确，但没有任何东西能
 * 证明它们给出同一条请求。后果是具体的：
 *
 * - 预设页显示的有效参数、预算、宏与世界书结果，**不自动代表**当前章节真正发送的请求；
 * - 预览之后改预设 / 改世界书 / 改章节设计，发送时**重新计算**——作者批准的是 A，模型
 *   收到的是 B；
 * - 页面上的 `snapshotHash` 只是被展示，发送端从来没有执行过校验。
 *
 * ## 本模块的解法
 *
 * 不再试图"让两条路径看起来一样"，而是让**只有一条路径**：
 *
 * ```text
 *   previewGeneration()                     generateFromArtifact()
 *   ────────────────────                    ───────────────────────
 *   compileDraftRequest  ← 同一个函数 →      compileDraftRequest **不执行**
 *        ↓                                        ↓
 *   buildArtifact → 落盘                     读回 artifact.payload
 *        ↓                                        ↓
 *   返回 artifactId / snapshotHash / payloadHash   直接发送
 * ```
 *
 * 于是"同一任务的预览与请求捕获逐字节一致"是**结构性事实**：发送端拿到的就是预览时落盘的
 * 那份字节。同理，"概率条目和时间宏在发送时不重算"也成立——那些求值发生在编译期，而编译
 * 在发送时根本不发生。
 *
 * ## 校验发生在发送之前
 *
 * 发送前重新观测**输入描述符**（设计、请求、预设身份、世界书身份、预算、模型），与产物里
 * 记的 `snapshotHash` 比对。观测只读文件、不做宏展开、不激活世界书，因此这条检查本身不会
 * 重新引入"发送时重算"的问题。
 *
 * @module host/generation-preview
 */

import { sha256Text } from '../lib/hashing.js'
import { readFileSync } from 'node:fs'
import { canonicalJson } from '../lib/json.js'
import { resolveBookReferences } from '../compat/worldbook-import.js'
import { defaultPresetsDir, resolvePreset, findPresetFile } from '../runtime/preset-adapter.js'
import { filterPayloadForCapabilities } from '../runtime/model-adapter.js'
import { compileDraftRequest, _generationRequestFromPayload } from '../runtime/production.js'

import {
  ARTIFACT_CODES,
  CompilationArtifactStore,
  assertArtifactUsable,
  buildArtifact,
  payloadOf,
  snapshotHashOf,
  snapshotOf,
} from './compilation-artifact.js'
import { inspectProject, projectIdOf } from './project-service.js'
import { resolveBoundBooks } from './worldbook-binding.js'
// 角色过滤身份（审计 B-01）。`observeDraftSnapshot` 必须用**与编译期同一个函数**重算
// 身份，否则预览产物的摘要与发送时的观测永远对不上，每一次发送都会被自己的快照检查拒绝。
import { resolveGenerationCharacterIdentity } from './generation-worldbook.js'
import { loadWorldbookSettings } from './worldbook-settings.js'
import { loadWorldbookState, worldbookStateFingerprint } from './worldbook-state.js'
import { characterFilterSnapshotDescriptor } from './character-identity.js'
import { resolvePresetLogitBias } from './preset-editor.js'
import {observeUnifiedDraftInputs,observeUnifiedDraft} from '../runtime/unified-draft-compiler.js'
import {compactPromptDiagnostics} from '../lib/content-addressed-json.js'

/**
 * 由一次编译的输入构造快照描述符。
 *
 * `compileDraftRequest` 已经把它观测到的输入原样交出来（`snapshotInputs`），这里只补作品
 * 身份——作品 id 由 Host 的 `project-service` 派生，runtime 层不反向依赖 host 层。
 *
 * @param {string} projectRoot - 作品根目录。
 * @param {object} compiled - `compileDraftRequest` 的结果。
 * @returns {Record<string, unknown>} 描述符。
 */
export function snapshotFor(projectRoot, compiled) {
  return snapshotOf({
    projectId: projectIdOf(projectRoot),
    request: compiled.snapshotInputs.request,
    chapterDesign: compiled.snapshotInputs.chapterDesign,
    promptMode: compiled.snapshotInputs.promptMode,
    budgetTokens: compiled.snapshotInputs.budgetTokens,
    model: compiled.snapshotInputs.model,
    protocol: compiled.snapshotInputs.protocol,
    textTemplate: compiled.snapshotInputs.textTemplate,
    ...(compiled.snapshotInputs.connectionSnapshot ? {connectionSnapshot:compiled.snapshotInputs.connectionSnapshot} : {}),
    tokenizer: compiled.snapshotInputs.tokenizer,
    preset: compiled.snapshotInputs.preset,
    worldbook: compiled.snapshotInputs.worldbook,
    characterFilter: compiled.snapshotInputs.characterFilter,
    unifiedSources:compiled.snapshotInputs.unifiedSources,
    worldbookState:compiled.snapshotInputs.worldbookState,
  })
}

/**
 * 编译一次生成请求并冻结成不可变产物。**不调用模型。**
 *
 * @param {object} input - 预览输入。
 * @param {string} input.root - 作品根目录。
 * @param {unknown} input.request - 章节请求。
 * @param {unknown} input.chapterDesign - 章节设计。
 * @param {string} input.recordId - 这次生成将使用的记录 id。
 * @param {string} input.draftId - 这次生成将使用的草稿 id。
 * @param {string} [input.model] - 模型名。
 * @param {number|null} [input.budgetTokens] - 请求预算。
 * @param {unknown} [input.tokenizer] - 分词器标识。
 * @param {string|null} [input.presetsDir] - 预设目录。
 * @param {object|null} [input.capabilities] - 连接/模型能力描述（审计 B03）。给出时，
 *   产物里的请求体就是**过滤后**的，与真正发送的完全一致。
 * @param {object} [options] - 选项。
 * @param {string} [options.now] - 当前时刻（ISO），用于让测试可复现。
 * @param {boolean} [options.persist=true] - 是否落盘。`false` 时只返回产物（纯计算）。
 * @returns {{ok: true, artifact: object, path: string, summary: object}|{ok: false, code: string, reason: string, errors: object[]}} 结果。
 */
export function previewGeneration(input, options = {}) {
  const root = typeof input?.root === 'string' ? input.root : ''
  if (root === '') {
    return { ok: false, code: 'ROOT_REQUIRED', reason: '缺少作品根目录', errors: [] }
  }
  let compiled
  try {
    // 编译只读世界书时效状态。一次没人采用的预览不应留下待生效差分。
    compiled = compileDraftRequest(root, {
      request: input.request,
      chapterDesign: input.chapterDesign,
      promptMode: input.promptMode ?? 'cache-first',
      retainOverBudget:true,
      model: typeof input.model === 'string' ? input.model : '',
      recordId: typeof input.recordId === 'string' ? input.recordId : '',
      budgetTokens: input.budgetTokens ?? null,
      tokenizer: input.tokenizer ?? null,
      presetsDir: input.presetsDir ?? null,
      worldbookState: input.worldbookState,
      presetBinding: input.presetBinding ?? null,
      capabilities: input.capabilities ?? null,
      connectionSnapshot: input.connectionSnapshot ?? null,
      outputLimit: input.outputLimit ?? null,
      protocol: input.protocol ?? 'chat-completion',
      textTemplate: input.textTemplate ?? {},
    ...(input.connectionSnapshot ? {connectionSnapshot:input.connectionSnapshot} : {}),
    })
  } catch (error) {
    return {
      ok: false,
      code: String(error?.code ?? error?.name ?? 'PREVIEW_FAILED'),
      reason: String(error?.message ?? error),
      // `ProductionBlocked` 把字段级诊断挂在 `details` 上（数组本身，或 `{errors}`）。
      // 预览要能显示"哪个字段、什么范围、怎么改"，否则它只是一个更慢的报错框。
      errors: findingsOf(error),
    }
  }

  const snapshot = snapshotFor(root, compiled)
  // The artifact must record the payload that will **actually** go on the wire, which
  // means the capability filter has to run here too (audit B03). Recording the
  // unfiltered payload would make the preview say `repetition_penalty: 1` while the
  // adapter strips it at send time — the exact "preview and send disagree" defect,
  // just moved one layer down.
  const filtered = filterPayloadForCapabilities(payloadOf(compiled.generationRequest), input.capabilities ?? null)
  if (filtered.ok !== true) {
    return { ok: false, code: filtered.code, reason: filtered.reason, errors: [] }
  }
  const artifact = buildArtifact({
    projectId: projectIdOf(root),
    recordId: typeof input.recordId === 'string' ? input.recordId : '',
    draftId: typeof input.draftId === 'string' ? input.draftId : '',
    snapshot,
    payload: filtered.payload,
    compiled: {
      packet: compiled.packet,
      envelope: compiled.envelope,
      promptReport: compiled.promptBundle?.report ?? null,
      presetEnabled: compiled.presetEnabled,
      presetResolution: compiled.presetResolution,
      presetPlan: compiled.presetPlan,
      worldbook: compiled.worldbook,
      effectiveBudget: compiled.effectiveBudget,
      generationMetadata: compiled.generationMetadata,
      finalPromptDiagnostics: compiled.finalPromptDiagnostics ?? null,
      messageTrace: compiled.messageTrace ?? null,
      snapshotInputs:compiled.snapshotInputs??null,
      // Why a parameter is not in the payload. An author who set `repetition_penalty`
      // and cannot find it needs the reason, not just its absence.
      capabilityFilter: { removed: filtered.removed, renamed: filtered.renamed },
    },
    ...(typeof options.now === 'string' && options.now !== '' ? { createdAt: options.now } : {}),
  })

  let path = ''
  if (options.persist !== false) {
    const store = new CompilationArtifactStore(root)
    path = store.save(artifact)
  }

  return {
    ok: true,
    artifact,
    path,
    summary: summarizeArtifact(artifact),
  }
}

/**
 * 由产物重建 `generateDraft` 需要的编译绑定。
 *
 * 返回的形状与 `compileDraftRequest` 一致，因此 `generateDraft` 的发送后逻辑（记录、审阅、
 * 落草稿）**一行都不用改**：它拿到的仍然是一份"编译结果"，只不过这份结果是从磁盘读回来的
 * 字节，而不是刚刚算出来的。
 *
 * @param {object} artifact - 读回并校验过的产物。
 * @returns {object} 编译绑定。
 */
export function compiledFromArtifact(artifact) {
  const compiled = artifact.compiled ?? {}
  return {
    packet: compiled.packet ?? null,
    envelope: compiled.envelope ?? null,
    promptBundle: { report: compiled.promptReport ?? null },
    worldbook: compiled.worldbook ?? null,
    presetEnabled: compiled.presetEnabled === true,
    presetResolution: compiled.presetResolution ?? null,
    presetPlan: compiled.presetPlan ?? null,
    generationRequest: _generationRequestFromPayload(artifact.payload, compiled.generationMetadata ?? {}),
    effectiveBudget: Number.isFinite(compiled.effectiveBudget) ? compiled.effectiveBudget : 0,
    finalPromptDiagnostics: compiled.finalPromptDiagnostics ?? null,
    messageTrace: compiled.messageTrace ?? null,
    snapshotInputs:compiled.snapshotInputs??null,
  }
}

/**
 * 发送前把产物解析成可用状态。
 *
 * 顺序是有意的：**先**重新观测输入（最贵、也最可能是"变了"的原因），**再**判有效期。
 * 反过来会让"配置改了"被报成"产物过期"，而作者要做的事完全不同——前者是重新预览，
 * 后者是重新预览并注意时间。
 *
 * @param {object} input - 发送输入。
 * @param {string} input.root - 作品根目录。
 * @param {string} input.artifactId - 产物 id。
 * @param {unknown} input.request - 章节请求（当前值）。
 * @param {unknown} input.chapterDesign - 章节设计（当前值）。
 * @param {string} [input.model] - 模型名（当前值）。
 * @param {number|null} [input.budgetTokens] - 请求预算（当前值）。
 * @param {unknown} [input.tokenizer] - 分词器标识（当前值）。
 * @param {string|null} [input.presetsDir] - 预设目录。
 * @param {object} [options] - 选项。
 * @param {string} [options.now] - 当前时刻（ISO）。
 * @returns {{ok: true, artifact: object, compiled: object}|{ok: false, code: string, reason: string}} 结果。
 */
export function resolveArtifactForSend(input, options = {}) {
  const root = typeof input?.root === 'string' ? input.root : ''
  if (root === '') return { ok: false, code: 'ROOT_REQUIRED', reason: '缺少作品根目录' }
  const store = new CompilationArtifactStore(root)
  const loaded = store.load(input.artifactId)
  if (loaded.ok !== true) return loaded

  const observed = observeDraftSnapshot(root, input)
  if (observed.ok !== true) return observed

  const verdict = assertArtifactUsable(loaded.artifact, {
    projectId: projectIdOf(root),
    snapshotHash: observed.snapshotHash,
    ...(typeof options.now === 'string' && options.now !== '' ? { now: options.now } : {}),
  })
  if (verdict.ok !== true) return verdict
  return { ok: true, artifact: loaded.artifact, compiled: compiledFromArtifact(loaded.artifact) }
}

/**
 * 重新观测输入描述符——**只读标识，不做宏展开、不激活世界书**。
 *
 * 这是"发送时不重算"这条不变量唯一允许的例外：它必须读文件，否则无法知道配置有没有变。
 * 但它读的只是**身份**：
 *
 * - 预设 —— 文件名、名字与内容摘要（`resolvePreset` 的 `preset_file` / `preset_name` /
 *   `digest`）。它确实会读预设文件，但**不产出提示词文本**，也不参与本次发送；
 * - 世界书 —— 参与的书及其导入原文摘要。走 `resolveBoundBooks` + `resolveBookReferences`，
 *   **不调用 `activate()`**：激活会推进世界的时钟、暂存时效差分，那正是"发送时重算"。
 *
 * 观测失败一律**拒绝发送**：拿不准"配置变没变"时，宁可要求作者重新预览，也不要发一份
 * 可能不是他批准过的请求。
 *
 * @param {string} root - 作品根目录。
 * @param {object} input - 当前输入。
 * @param {unknown} input.request - 章节请求。
 * @param {unknown} input.chapterDesign - 章节设计。
 * @param {string} [input.model] - 模型名。
 * @param {number|null} [input.budgetTokens] - 请求预算。
 * @param {unknown} [input.tokenizer] - 分词器标识。
 * @param {string|null} [input.presetsDir] - 预设目录。
 * @returns {{ok: true, snapshot: object, snapshotHash: string}|{ok: false, code: string, reason: string}} 观测结果。
 */
export function observeDraftSnapshot(root, input) {
  const projectId = projectIdOf(root)
  try {
    const manifest = inspectProject(root)
    if (String(manifest?.projectId ?? projectId) !== projectId) {
      return { ok: false, code: ARTIFACT_CODES.PROJECT_MISMATCH, reason: '作品身份在预览之后发生了变化' }
    }
  } catch (error) {
    return { ok: false, code: ARTIFACT_CODES.INVALID, reason: `无法确认作品身份：${String(error?.message ?? error)}` }
  }

  if((input.promptMode??'cache-first')==='cache-first'){
    try {
      const observed=observeUnifiedDraftInputs(root,input)
      const snapshot=snapshotOf({projectId,...observed})
      return {ok:true,snapshot,snapshotHash:snapshotHashOf(snapshot)}
    }catch(error){return {ok:false,code:error.code??ARTIFACT_CODES.INVALID,reason:String(error.message??error)}}
  }
  let unifiedSources
  try{unifiedSources=observeUnifiedDraft(root,input).descriptor}
  catch(error){return {ok:false,code:error.code??ARTIFACT_CODES.INVALID,reason:String(error.message??error)}}

  const design = input?.chapterDesign === null || typeof input?.chapterDesign !== 'object' ? {} : input.chapterDesign
  const request = input?.request === null || typeof input?.request !== 'object' ? {} : input.request

  // ---- preset identity ------------------------------------------------------
  const presetName = typeof design.preset === 'string' && design.preset.trim() !== '' ? design.preset : null
  let preset = null
  if (presetName !== null) {
    const dir = typeof input.presetsDir === 'string' && input.presetsDir !== ''
      ? input.presetsDir
      : defaultPresetsDir(root)
    let resolution = null
    try {
      resolution = resolvePreset(dir, presetName, {})
      if (input.protocol === 'text-completion') {
        const path = findPresetFile(dir, presetName)
        if (path !== null) {
          const raw = readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
          const source = JSON.parse(raw)
          if (resolution?.preset_type === 'instruct' || (typeof source.story_string === 'string' && typeof source.name === 'string')) resolution = { ...resolution, enabled: true, digest: sha256Text(raw) }
        }
      }
    } catch {
      // 读不出来就是"预设变了"的一种：产物里记的是一份可用的预设，现在读不到它。
      resolution = null
    }
    preset = {
      file: String(resolution?.preset_file ?? ''),
      name: String(resolution?.preset_name ?? ''),
      digest: String(resolution?.digest ?? ''),
      biasDigest: '',
    }
    if (resolution?.enabled !== true) {
      // 产物里预设是**启用**的，现在解析不出来：作者批准的那份配置已经不在了。
      // 不在这里报"读不到预设"——那是编译阶段的诊断，会盖住"配置被改动"这个真正的原因。
      preset = { file: `unresolved:${presetName}`, name: presetName, digest: '' }
    }
    if (typeof input?.presetBinding?.presetId === 'string' && input.presetBinding.presetId !== ''
      && Array.isArray(input?.capabilities?.supported) && input.capabilities.supported.includes('logit_bias')) {
      const bias = resolvePresetLogitBias(root, {
        id: input.presetBinding.presetId,
        revision: input.presetBinding.revision,
      })
      if (!bias.ok) {
        return { ok: false, code: bias.code, reason: bias.reason }
      }
      preset.biasDigest = bias.digest
    }
  }

  // ---- world book identity (no activation) ----------------------------------
  let worldbook = null
  try {
    const characterIdentity = resolveGenerationCharacterIdentity({
      root, chapterDesign: design,
      ...(typeof request.volume === 'string' && request.volume !== ''
        ? { characterVolume: request.volume } : {}),
    })
    const selected = Array.isArray(design.worldbooks)
      ? design.worldbooks.filter((id) => typeof id === 'string' && id !== '')
      : []
    const resolution = resolveBoundBooks({
      root,
      ...(typeof request.volume === 'string' ? { volume: request.volume } : {}),
      ...(characterIdentity.characterName !== '' ? { characterName: characterIdentity.characterName } : {}),
      ...(selected.length > 0 ? { taskBooks: selected } : {}),
    })
    const resolved = resolveBookReferences(root, resolution.books)
    worldbook = {
      books: resolved.books.map((book) => ({
        bookId: String(book?.bookId ?? ''),
        rawHash: String(book?.rawHash ?? ''),
      })),
      settings: loadWorldbookSettings(root).settings,
    }
    if (worldbook.books.length === 0) worldbook = null
  } catch (error) {
    return {
      ok: false,
      code: ARTIFACT_CODES.INVALID,
      reason: `无法确认世界书身份：${String(error?.message ?? error)}`,
    }
  }

  const snapshot = snapshotOf({
    projectId,
    unifiedSources,
    request: input.request,
    chapterDesign: input.chapterDesign,
    promptMode: input.promptMode ?? 'cache-first',
    budgetTokens: input.budgetTokens??request.budget_tokens??0,
    model: input.model,
    protocol: input.protocol ?? 'chat-completion',
    textTemplate: input.textTemplate ?? {},
    ...(input.connectionSnapshot ? {connectionSnapshot:input.connectionSnapshot} : {}),
    tokenizer: input.tokenizer,
    preset,
    worldbook,
    // Strict and cache-first artifacts both freeze the novel-mode world-book
    // clock.  Keep the read explicit here so the observation uses the same
    // adopted-chapter unit as compileUnifiedDraftRequest and send validation.
    worldbookState: worldbookStateFingerprint(loadWorldbookState(root, { unit: 'adopted_chapter_step' }).state),
    // ---- 角色过滤身份（审计 B-01）-------------------------------------------
    //
    // 与预设、世界书同一条规则：**只重算身份，不激活任何东西**。作者在预览之后改了
    // `character_key`（或给角色卡补上了 `avatar`），比对用的字符串就变了，这一章可能
    // 注入完全不同的条目 —— 那份产物必须失效，否则作者批准的是另一个角色。
    //
    // 用的是**与编译期同一个函数**（`resolveGenerationCharacterIdentity`），所以这里
    // 不会出现"第二套解析规则"：读同一批文件，得到同一个描述符。
    characterFilter: characterFilterSnapshotDescriptor(
      resolveGenerationCharacterIdentity({
        root,
        chapterDesign: input.chapterDesign,
        // 与 `production.js` 传的**同一批输入**：卷号决定角色记录的查找范围，少传一个
        // 字段就会在两个地方解析出不同的身份，摘要随即对不上。
        ...(typeof request.volume === 'string' && request.volume !== ''
          ? { characterVolume: request.volume }
          : {}),
      }),
    ),
  })
  return { ok: true, snapshot, snapshotHash: snapshotHashOf(snapshot) }
}

/**
 * 从 `ProductionBlocked` 上取字段级诊断。
 *
 * 与 `host/generation-service.js` 的同名逻辑同源：这个信封在 `production.js` 里有三种用法
 * （数组本身 / `{errors}` / `{revision_errors}`），只读一种会漏掉另外两种。
 *
 * @param {unknown} error - 捕获到的异常。
 * @returns {object[]} 诊断列表（投影成界面能用的形状）。
 */
function findingsOf(error) {
  const details = error?.details
  const project = (item) => ({
    code: String(item?.code ?? ''),
    range: String(item?.range ?? ''),
    message: String(item?.message ?? ''),
    suggestion: String(item?.suggestion ?? ''),
  })
  if (Array.isArray(details)) return details.map(project)
  if (details === null || typeof details !== 'object') return []
  for (const key of ['errors', 'revision_errors']) {
    const candidate = details[key]
    if (Array.isArray(candidate) && candidate.length > 0) return candidate.map(project)
  }
  return []
}

/**
 * 产物的可展示摘要（不含请求体本身）。
 *
 * 请求体可能很大，而界面要的是"这条请求长什么样、由什么构成"。正文只在作者明确展开时
 * 才需要——那时读 `artifact.payload`。
 *
 * @param {object} artifact - 产物。
 * @returns {object} 摘要。
 */
export function summarizeArtifact(artifact) {
  const payload = artifact.payload ?? {}
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const compiled = artifact.compiled ?? {}
  const worldbook = compiled.worldbook ?? {}
  const rawTrace = compiled.messageTrace
  const trace = Array.isArray(rawTrace) && rawTrace.length === messages.length ? rawTrace : []
  const sources = new Set(['preset', 'chapter', 'project', 'worldbook', 'mixed'])
  const stabilityLevels = new Set(['fixed', 'revision', 'project', 'chapter', 'turn'])
  const promptMessages = messages.map((message, index) => {
    const content = String(message?.content ?? '')
    const contentHash = sha256Text(content)
    const annotation = trace[index]
    const valid = annotation !== null && typeof annotation === 'object'
      && (annotation.contentHash === undefined || annotation.contentHash === contentHash)
    return {
      role: String(message?.role ?? ''),
      source: valid && sources.has(annotation.source) ? annotation.source : 'unknown',
      stability: valid && stabilityLevels.has(annotation.stability) ? annotation.stability : 'unknown',
      characters: content.length,
      contentHash,
      ...(valid && Number.isFinite(annotation.estimatedTokens)
        ? { estimatedTokens: annotation.estimatedTokens } : {}),
    }
  })
  let stablePrefixMessages = 0
  for (const message of promptMessages) {
    if (!['fixed', 'revision', 'project'].includes(message.stability)) break
    stablePrefixMessages += 1
  }
  return {
    artifactId: artifact.artifactId,
    snapshotHash: artifact.snapshotHash,
    payloadHash: artifact.payloadHash,
    createdAt: artifact.createdAt,
    expiresAt: artifact.expiresAt,
    model: String(payload.model ?? ''),
    protocol: typeof payload.prompt === 'string' ? 'text-completion' : 'chat-completion',
    ...(typeof payload.prompt === 'string' ? { promptAvailable:true } : {}),
    compilationId:`runtime-preview:${artifact.artifactId}`,
    diagnostics:compactPromptDiagnostics(compiled.finalPromptDiagnostics,`runtime-preview:${artifact.artifactId}`),
    promptMode: compiled.finalPromptDiagnostics?.promptMode ?? 'cache-first',
    placementReport: compiled.finalPromptDiagnostics?.placementReport ?? null,
    estimatedPromptTokens: Number.isFinite(compiled.finalPromptDiagnostics?.estimatedTokens)
      ? compiled.finalPromptDiagnostics.estimatedTokens : null,
    messageCount: messages.length,
    promptMessages,
    stablePrefixMessages,
    roles: messages.map((message) => String(message?.role ?? '')),
    characters: typeof payload.prompt === 'string' ? payload.prompt.length : messages.reduce((total, message) => total + String(message?.content ?? '').length, 0),
    logitBias: {
      active: payload.logit_bias !== null && typeof payload.logit_bias === 'object'
        && !Array.isArray(payload.logit_bias) && Object.keys(payload.logit_bias).length > 0,
      tokenCount: payload.logit_bias !== null && typeof payload.logit_bias === 'object'
        && !Array.isArray(payload.logit_bias) ? Object.keys(payload.logit_bias).length : 0,
    },
    // 逐字段列出**真正会发出去**的采样参数。这是"预设页显示的值"与"模型收到的值"之间
    // 唯一有约束力的对照表：预设页展示的是配置，这里展示的是产物。
    parameters: {
      temperature: payload.temperature ?? null,
      top_p: payload.top_p ?? null,
      max_tokens: payload.max_tokens ?? null,
      frequency_penalty: payload.frequency_penalty ?? null,
      presence_penalty: payload.presence_penalty ?? null,
      repetition_penalty: payload.repetition_penalty ?? null,
    },
    preset: compiled.presetEnabled === true
      ? {
        file: String(compiled.presetResolution?.preset_file ?? ''),
        name: String(compiled.presetResolution?.preset_name ?? ''),
        digest: String(compiled.presetResolution?.digest ?? ''),
      }
      : null,
    worldbook: worldbook.enabled === true
      ? {
        activated: worldbook.activated ?? 0,
        excluded: worldbook.excluded ?? 0,
        before: (worldbook.before ?? []).length,
        after: (worldbook.after ?? []).length,
        atDepth: (worldbook.atDepth ?? []).length,
        books: (worldbook.bookIdentities ?? []).map((book) => book.bookId),
      }
      : null,
    budget: Number.isFinite(compiled.effectiveBudget) ? compiled.effectiveBudget : null,
    // 产物自身的摘要，用于"这份产物有没有被改过"的快速对照。它与 `payloadHash` 不同：
    // 后者是**内容**的摘要，前者是**文件**的摘要，手工编辑过产物时只有后者会变。
    fileDigest: sha256Text(canonicalJson({ id: artifact.artifactId, payload: payload })),
  }
}
