/**
 * Operation registry for the novel-workshop plugin.
 *
 * Every ported command entry point (`src/commands/<name>.js`) exports one
 * `run<Name>(argv, io)` function returning
 * `{ ok, exitCode, stdout, stderr, data }`. This module maps a stable operation
 * name onto that function; the host tool surface, the Chat tools, and the tests
 * all go through it.
 *
 * `domain` records which of the two legacy skills an operation came from. It is
 * provenance, not a permission: the plugin is one product with one project
 * model, and both domains read and write the same project root.
 *
 * Operations load their module lazily. That keeps a partially deployed package
 * loadable and turns a missing or broken module into a structured diagnostic
 * (`KERNEL_MODULE_MISSING` / `KERNEL_MODULE_UNLOADABLE`) instead of a load-time
 * failure.
 *
 * `src/` is the only source tree. Nothing regenerates it: the
 * `tools/assemble-workshop.mjs` generator an older revision of this comment
 * referred to was never shipped, so there is no `assets/` copy of this file to
 * keep in step. `assets/` holds only the artifacts that do not take part in a
 * build (the Remote contract, the codec schema, and the field catalogs).
 *
 * @module operations
 */

/** Stable code reported when an operation's kernel module is not ported yet. */
export const KERNEL_MODULE_MISSING = 'KERNEL_MODULE_MISSING'

/** Stable code reported when a kernel module loads but lacks the entry point. */
export const KERNEL_EXPORT_MISSING = 'KERNEL_EXPORT_MISSING'

/**
 * @typedef {object} OperationSpec
 * @property {string} module - POSIX path of the command module, relative to `src/`.
 * @property {string} entry - exported function name in that module.
 * @property {'setting'|'maker'} domain - which legacy skill the operation came from.
 * @property {string} summary - Chinese one-line description used in tool documentation.
 * @property {boolean} [compatibilityOnly] - only callable through an explicit
 *   compatibility-job adapter; never expose it as a normal model operation.
 */

/**
 * Every declared operation, keyed by its stable name.
 * @type {Record<string, OperationSpec>}
 */
export const OPERATIONS = Object.freeze({
  // ---- 设定域：建库、阶段、卷纲、审计、受控写入、来源与迁移、分卡、上下文 ----
  bootstrap: { module: 'commands/bootstrap-story-bible.js', entry: 'runBootstrapStoryBible', domain: 'setting', summary: '初始化 story-bible 骨架（必须先确认，默认只出计划）' },
  'change-plan': { module: 'commands/change-plan.js', entry: 'runChangePlan', domain: 'setting', summary: '生成或校验 Story Bible 变更计划' },
  apply: { module: 'commands/apply-story-bible-plan.js', entry: 'runApplyStoryBiblePlan', domain: 'setting', summary: '执行已确认的 Story Bible 变更计划' },
  'phase-plan': { module: 'commands/phase-plan.js', entry: 'runPhasePlan', domain: 'setting', summary: 'P0–P6 阶段：只读盘点并列出必要问题与缺口' },
  'phase-draft': { module: 'commands/phase-draft.js', entry: 'runPhaseDraft', domain: 'setting', summary: 'P0–P6 阶段：产出草案包与待确认内容' },
  'volume-plan': { module: 'commands/volume-outline-plan.js', entry: 'runVolumeOutlinePlan', domain: 'setting', summary: '卷纲：卷弧、单元与章节展开计划' },
  'volume-draft': { module: 'commands/volume-outline-draft.js', entry: 'runVolumeOutlineDraft', domain: 'setting', summary: '卷纲：草案包与章节卡批次覆盖' },
  audit: { module: 'commands/audit.js', entry: 'runAudit', domain: 'setting', summary: '合并结构、叙事与契约三层审计报告' },
  'audit-story-bible': { module: 'commands/audit-story-bible.js', entry: 'runAuditStoryBible', domain: 'setting', summary: '叙事层审计' },
  'audit-volume': { module: 'commands/audit-volume.js', entry: 'runAuditVolume', domain: 'setting', summary: '单卷审计' },
  validate: { module: 'commands/validate-story-bible.js', entry: 'runValidateStoryBible', domain: 'setting', summary: '结构校验（frontmatter、引用、目录所有权）' },
  'verify-sources': { module: 'commands/verify-sources.js', entry: 'runVerifySources', domain: 'setting', summary: '校验来源清单的摘要与归档完整性' },
  'source-manifest': { module: 'commands/generate-source-manifest.js', entry: 'runGenerateSourceManifest', domain: 'setting', summary: '生成来源清单' },
  'import-cards': { module: 'commands/import-tavern-cards.js', entry: 'runImportTavernCards', domain: 'setting', summary: '导入酒馆角色卡并映射到 Story Bible' },
  'volume-characters': { module: 'commands/prepare-volume-characters.js', entry: 'runPrepareVolumeCharacters', domain: 'setting', summary: '准备分卷角色清单与立绘工作项' },
  'promote-cards': { module: 'commands/promote-secondary-cards.js', entry: 'runPromoteSecondaryCards', domain: 'setting', summary: '副卡提升为正式设定' },
  'sync-cards': { module: 'commands/sync-secondary-cards.js', entry: 'runSyncSecondaryCards', domain: 'setting', summary: '同步分卷副卡清单' },
  'show-unit-chapters': { module: 'commands/show-unit-chapters.js', entry: 'runShowUnitChapters', domain: 'setting', summary: '列出单元的章节卡' },
  'context-pack': { module: 'commands/build-context-pack.js', entry: 'runBuildContextPack', domain: 'setting', summary: '生成最小依赖上下文包' },
  'render-preset': { module: 'commands/render-tavern-preset.js', entry: 'runRenderTavernPreset', domain: 'setting', summary: '渲染酒馆预设提示词包' },
  illustrations: { module: 'commands/generate-character-illustrations.js', entry: 'runGenerateCharacterIllustrations', domain: 'setting', summary: '立绘工作项与核验记录' },
  'export-cards': { module: 'commands/export-object-cards.js', entry: 'runExportObjectCards', domain: 'setting', summary: '导出对象卡片' },
  handoff: { module: 'commands/sign-handoff.js', entry: 'runSignHandoff', domain: 'setting', summary: '签发或核验卷交接凭据（--verify 为只读核验）' },
  innovation: { module: 'commands/innovation-session.js', entry: 'runInnovationSession', domain: 'setting', summary: '创新会话：候选方案对比' },
  'plan-migration': { module: 'commands/plan-migration.js', entry: 'runPlanMigration', domain: 'setting', summary: '散落资料归档迁移计划' },
  'apply-migration': { module: 'commands/apply-migration.js', entry: 'runApplyMigration', domain: 'setting', summary: '执行迁移计划' },
  'plan-contract-migration': { module: 'commands/plan-contract-migration.js', entry: 'runPlanContractMigration', domain: 'setting', summary: '契约版本升级计划' },
  'joint-selfcheck': { module: 'commands/joint-selfcheck.js', entry: 'runJointSelfcheck', domain: 'setting', summary: '设定侧联合自检' },

  // ---- 正文域：记忆骨架、项目校验、章节生产链、卷末状态、预设与出图 ----
  'init-memory': { module: 'commands/init-novel-memory.js', entry: 'runInitNovelMemory', domain: 'maker', summary: '创建写作记忆骨架（空骨架不代表故事事件已经发生）' },
  'validate-project': { module: 'commands/validate-novel-project.js', entry: 'runValidateNovelProject', domain: 'maker', summary: '校验正文项目结构、章节与 memory 连续性' },
  'generate-chapter': { module: 'commands/generate-chapter.js', entry: 'runGenerateChapter', domain: 'maker', summary: '章节生产：design / compile / render / generate / continue / revise / inspect' },
  'volume-end-state': { module: 'commands/export-volume-end-state.js', entry: 'runExportVolumeEndState', domain: 'maker', summary: '导出卷末状态（只读已提交事实）' },
  'illustration-tags': { module: 'commands/export-illustration-tags.js', entry: 'runExportIllustrationTags', domain: 'maker', summary: '导出立绘 tags 工作项' },
  'check-presets': { module: 'commands/check-preset-deployment.js', entry: 'runCheckPresetDeployment', domain: 'maker', summary: '检查预设部署与共享内核加载状态' },
  // This remains in the registry for external compatibility/evaluation jobs.
  // It is intentionally not a normal workshop operation: it has no project
  // lease, unified context compiler, budget audit, cancellation or submission
  // semantics. The guard in runOperation also prevents a caller from falling
  // back to process stdin accidentally.
  'openai-generator': { module: 'tools/openai-compatible-generator.js', entry: 'runOpenAICompatibleGenerator', domain: 'maker', compatibilityOnly: true, summary: '仅供显式兼容性 job 使用的 OpenAI 兼容后端生成器' },
})

/**
 * Names of every declared operation, in declaration order.
 * @returns {string[]} operation names.
 */
export function operationNames() {
  return Object.keys(OPERATIONS)
}

/**
 * Names of the operations that came from one legacy domain.
 * @param {'setting'|'maker'} domain - domain to filter by.
 * @returns {string[]} operation names.
 */
export function operationsOf(domain) {
  return operationNames().filter((name) => OPERATIONS[name].domain === domain)
}

/**
 * @typedef {object} OperationResult
 * @property {boolean} ok - true when the command finished with exit code 0.
 * @property {number} exitCode - the command's own exit code (0, 1, or 2).
 * @property {string} stdout - captured standard output.
 * @property {string} stderr - captured standard error.
 * @property {unknown} data - the command's structured payload, when it has one.
 * @property {string} [code] - stable diagnostic code when the operation could not run at all.
 * @property {string} [reason] - Chinese explanation for `code`.
 */

/**
 * Run one declared operation.
 *
 * Contract: an unknown operation name, a missing kernel module, and a module
 * without its declared entry point all resolve as a structured failure result
 * instead of throwing, so the tool layer never has to distinguish "the author
 * made a mistake" from "the port is incomplete".
 *
 * @param {string} name - operation name from {@link OPERATIONS}.
 * @param {string[]} [argv] - command-line arguments, exactly as the CLI received them.
 * @param {object} [io] - command I/O overrides (`cwd`, `writeStdout`, `writeStderr`).
 * @returns {Promise<OperationResult>} the command result or a structured diagnostic.
 */
export async function runOperation(name, argv = [], io = {}) {
  const spec = OPERATIONS[name]
  if (spec === undefined) {
    return failure('OPERATION_UNKNOWN', `未知操作：${name}`)
  }
  if (spec.compatibilityOnly === true) {
    // A normal operation call has no safe way to supply the generator's stdin
    // job. Requiring both markers makes accidental calls fail before module
    // loading, before fd 0 is read, and before any network request can happen.
    if (io?.compatibilityJob !== true || typeof io?.stdin !== 'string') {
      return failure(
        'COMPATIBILITY_JOB_REQUIRED',
        'openai-generator 只接受显式兼容性 job：必须同时提供 compatibilityJob: true 与 stdin 字符串；小说工坊生成请走统一任务链路',
      )
    }
  }
  let loaded
  try {
    loaded = await import(new URL(`./${spec.module}`, import.meta.url).href)
  } catch (error) {
    const missing = error?.code === 'ERR_MODULE_NOT_FOUND'
    return failure(
      missing ? KERNEL_MODULE_MISSING : 'KERNEL_MODULE_UNLOADABLE',
      `${missing ? '该操作的 JS 内核尚未移植' : '该操作的 JS 内核无法加载'}：${spec.module}（${error?.message ?? error}）`,
    )
  }
  const runner = loaded[spec.entry]
  if (typeof runner !== 'function') {
    return failure(KERNEL_EXPORT_MISSING, `模块 ${spec.module} 缺少入口 ${spec.entry}`)
  }
  const result = await runner(argv, io)
  return {
    ok: result?.exitCode === 0,
    exitCode: Number.isInteger(result?.exitCode) ? result.exitCode : 1,
    stdout: typeof result?.stdout === 'string' ? result.stdout : '',
    stderr: typeof result?.stderr === 'string' ? result.stderr : '',
    data: result?.data ?? null,
    ...(typeof result?.code === 'string' ? {code:result.code} : {}),
  }
}

/**
 * Build one structured failure result.
 * @param {string} code - stable diagnostic code.
 * @param {string} reason - Chinese explanation.
 * @returns {OperationResult} the failure result.
 */
function failure(code, reason) {
  return { ok: false, exitCode: 2, stdout: '', stderr: `${code}: ${reason}\n`, data: null, code, reason }
}
