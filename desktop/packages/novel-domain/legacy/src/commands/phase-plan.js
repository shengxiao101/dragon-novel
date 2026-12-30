/**
 * P0–P5 的单阶段只读计划（与 `volume_outline_plan.py` 同一形态）。
 *
 * 只读：不创建、不修改、不删除任何文件。输出下一步入口、读集、缺口、下一问、
 * 草案命令与校验命令；启用酒馆预设时一并给出取前缀的命令。
 *
 * 源实现：`novel-setting-skill/scripts/phase_plan.py`（`main(argv) -> int`）。
 * 领域逻辑一律来自 `../story-bible/*.js`（`p-phases` / `tavern-prompt` /
 * `secondary-cards`）；本模块只做参数校验、计划组装与错误码映射。
 *
 * 退出码：0 = 计划产出成功；2 = 参数错误或 `PHASE_PLAN_INVALID`（未知阶段等输入不可用）。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8，返回的 `stdout` 字符串始终是 UTF-8（见 `cli-run.js` 的 `utf8StdioNoop`）。
 *
 * 源实现的 `SCRIPT_DIR` + `sys.path.insert` 由 ESM 的相对导入表达，因此不搬。
 *
 * @module commands/phase-plan
 */

import { statSync } from 'node:fs'
import { basename, dirname, resolve, sep } from 'node:path'

import {
  appendOption,
  commandDependency,
  commandResult,
  emitJson,
  flag,
  isReportableFailure,
  option,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'
import { digestJson } from '../lib/hashing.js'
import { resolveStoryBible } from '../lib/paths.js'

/**
 * 阶段顺序，与 `../story-bible/p-phases.js` 的 `PHASES` 同源。
 *
 * 这里保留一份只为在解析参数时就能给出 `--phase` 的 choices 帮助文本，
 * 不参与任何判定；真正的阶段集合以领域模块为准。
 * @type {readonly string[]}
 */
const PHASES = Object.freeze(['P0', 'P1', 'P2', 'P3', 'P4', 'P5'])

/** 命令名与 usage：两者都是 argparse 为源脚本 `phase_plan.py` 生成的原文。 */
const PROG = 'phase_plan.py'
const USAGE = [
  'usage: phase_plan.py [-h] [--phase {P0,P1,P2,P3,P4,P5}] [--preset PRESET]',
  '                     [--cards-dir CARDS_DIR] [--json]',
  '                     root',
].join('\n')

/** 参数声明，顺序即源实现 `main()` 里的 `add_argument` 顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--phase', { default: 'P0', choices: [...PHASES] }),
  option('--preset', {
    default: null,
    help: '酒馆预设文件名或主干名；启用后计划会带上取前缀的命令与 --preset 草案命令',
  }),
  appendOption('--cards-dir', {
    help: '酒馆卡目录（可重复）；缺省扫项目 story-bible/character-cards/ 与技能内置目录',
  }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 阶段计划输入不可用。
 *
 * 对应源实现的 `raise ValueError("phase 必须是 …")`：上层把它的消息渲染成
 * `PHASE_PLAN_INVALID: <消息>` 并返回退出码 2。
 */
export class PhasePlanError extends Error {
  /** @param {string} message - 面向作者的中文原因。 */
  constructor(message) {
    super(message)
    this.name = 'PhasePlanError'
  }
}

/**
 * Python `Path.as_posix()` 的等价物：把平台分隔符统一成 `/`。
 * @param {string} value - 路径。
 * @returns {string} POSIX 形式的路径。
 */
function posixPath(value) {
  return sep === '/' ? String(value) : String(value).split(sep).join('/')
}

/**
 * Python `type(exc).__name__` 在 JS 侧的等价映射（只影响可见文案，不改分支结构）。
 *
 * 源实现在 `build_preset_prompt` 失败时写 `f"{type(exc).__name__}: {exc}"`；
 * JS 的异常没有同名类，这里按异常来源给出 Python 侧的类名。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} Python 侧的异常类名。
 */
function pythonErrorName(error) {
  const code = error instanceof Error ? /** @type {{code?: unknown}} */ (error).code : undefined
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return 'UnicodeDecodeError'
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return 'OSError'
  if (error instanceof Error && error.name) return error.name
  return 'Exception'
}

/**
 * Python `len(str)` 的等价物：按**码点**计数，不是 UTF-16 码元。
 * @param {unknown} value - 待计数文本。
 * @returns {number} 码点个数。
 */
function codePointLength(value) {
  return Array.from(String(value ?? '')).length
}

/**
 * 判定路径是否存在且是目录。
 * @param {string} path - 绝对路径。
 * @returns {boolean} 是目录时为 true。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 判定路径是否存在且是普通文件。
 * @param {string} path - 绝对路径。
 * @returns {boolean} 是普通文件时为 true。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 返回 P0–P5 的单阶段只读计划。
 *
 * 副作用：只读文件系统（进度文件、读集内容指纹、酒馆卡目录、预设文件）。
 * 未知阶段抛 {@link PhasePlanError}；其余失败以返回值表达。
 *
 * @param {string} root - 项目根或 story-bible 目录（内部按 `Path(root).resolve()` 归一）。
 * @param {string} [phase] - 阶段名，缺省 `P0`。
 * @param {{preset?: string|null, cardDirs?: string[]|null}} [options] - `--preset` 与 `--cards-dir`。
 * @returns {Promise<Record<string, any>>} 阶段计划对象（含 `plan_digest`）。
 * @throws {PhasePlanError} `phase` 不在 `PHASES` 内。
 */
export async function buildPlan(root, phase = 'P0', options = {}) {
  const preset = options.preset === undefined ? null : options.preset
  const cardDirs = options.cardDirs === undefined ? null : options.cardDirs
  const pPhases = await commandDependency('../story-bible/p-phases.js')
  const tavernPrompt = await commandDependency('../story-bible/tavern-prompt.js')
  const secondaryCards = await commandDependency('../story-bible/secondary-cards.js')

  const base = resolve(String(root))
  if (!pPhases.PHASES.includes(phase)) {
    throw new PhasePlanError('phase 必须是 ' + pPhases.PHASES.join('、'))
  }
  const dirName = basename(base)
  const projectRoot = dirname(base)
  const progress = pPhases.readProgress(base)
  const status = pPhases.phaseStatus(progress, phase)
  const entryPhase = pPhases.PHASE_ENTRY[phase]
  const readSet = pPhases.readSetFor(base, phase)
  const ids = pPhases.objectIds(base)

  /** @type {string[]} */
  const missingInputs = []
  /** @type {string[]} */
  const invalidated = []
  const problem = pPhases.progressProblem(base)
  if (problem) {
    missingInputs.push(problem)
  }
  if (entryPhase !== null && entryPhase !== undefined) {
    const entryStatus = pPhases.phaseStatus(progress, entryPhase)
    if (entryStatus !== 'complete') {
      missingInputs.push(
        `前置阶段 ${entryPhase}（${pPhases.PHASE_TITLES[entryPhase]}）尚未 complete，当前状态 ${entryStatus}`,
      )
    }
    for (const relative of pPhases.PHASE_ARTIFACTS[entryPhase]) {
      const target = resolve(base, relative)
      const exists = relative.endsWith('/') ? isDirectory(target) : isFile(target)
      if (!exists) {
        missingInputs.push(`前置阶段产物缺失：${relative}`)
      }
    }
  }
  if (status === 'complete') {
    invalidated.push(`${phase} 已标记 complete；如需修改请走 incremental-edit，不要重跑本阶段`)
  }
  const unlock = pPhases.unlockBlocker(progress, phase)
  if (unlock) {
    missingInputs.push(unlock)
  }
  // P0 最开头**问作者**是否导入酒馆卡（不是硬阻塞）：答"导入"却没导入才拦。
  const secondaryState = secondaryCards.tavernImportState(base, { directories: cardDirs })
  const importQuestion = phase === 'P0' ? secondaryCards.p0ImportQuestion(secondaryState) : null
  if (phase === 'P0') {
    const blocker = secondaryCards.importNotDoneBlocker(secondaryState)
    if (blocker) {
      missingInputs.push(blocker)
    }
  }

  const gaps = pPhases.missingGateFields(base, phase)
  const artifactsMissing = pPhases.missingArtifacts(base, phase)
  const questions = pPhases.PHASE_QUESTIONS[phase]
  // 一次算出"这一轮该问的那一组"：key 级必进，batch 级合并进来，defer 级默认不问。
  const group = pPhases.questionBatch(
    phase,
    pPhases.GATE_FIELDS[phase].filter((field) => gaps.includes(field)),
  )
  /** @type {Array<Record<string, any>>} */
  const nextQuestions = group.map((item) => ({
    field: item.field,
    tier: pPhases.questionTier(item),
    question: item.question,
    impact: item.impact,
    blocked_outputs: [`${dirName}/${pPhases.PHASE_TARGET[phase]}`],
  }))
  let nextQuestion = nextQuestions.length > 0 ? nextQuestions[0] : null
  // 酒馆卡导入问题是 P0 的**第一问**：还没表态时排在这一组最前。
  if (importQuestion !== null) {
    nextQuestions.unshift({
      field: importQuestion.field,
      tier: 'key',
      question: importQuestion.question,
      impact: importQuestion.impact,
      options: importQuestion.options,
      command: importQuestion.command,
      blocked_outputs: [],
    })
    nextQuestion = nextQuestions[0]
  }

  /** @type {Record<string, any>} */
  const plan = {
    version: 1,
    mode: 'bootstrap-phase',
    root: posixPath(base),
    phase,
    phase_title: pPhases.PHASE_TITLES[phase],
    phase_status: status,
    sequence: [...pPhases.PHASES],
    completed_phases: pPhases.completedPhases(progress),
    entry_phase: entryPhase,
    core_question: pPhases.PHASE_CORE_QUESTION[phase],
    read_set: readSet,
    story_bible_dir: dirName,
    // 与 ``phase_draft`` 同版本、同口径、同**选择规则**：``read_set`` 的路径相对
    // 项目根，而 ``root`` 是 story-bible 目录本身。两个命令对同一步骤必须报同一个
    // 摘要，否则"计划里看到的输入摘要"与"草案确认用的摘要"对不上，复核无从谈起。
    input_digest: pPhases.digestInputs(readSet, phase, {
      snapshot: pPhases.sourceSnapshot(projectRoot, readSet, {
        selector: { kind: 'phase', phase, story_bible_dir: dirName },
      }),
    }),
    input_digest_version: pPhases.INPUT_DIGEST_VERSION,
    write_set: [
      `${dirName}/${pPhases.PHASE_TARGET[phase]}`,
      `${dirName}/${pPhases.phaseRecordPath(phase)}`,
      `${dirName}/${pPhases.PROGRESS_PATH}`,
    ],
    required_artifacts: pPhases.PHASE_ARTIFACTS[phase].map((item) => `${dirName}/${item}`),
    missing_artifacts: artifactsMissing,
    gate_fields: [...pPhases.GATE_FIELDS[phase]],
    content_gaps: gaps,
    source_ids: ids,
    missing_inputs: missingInputs,
    invalidated_phases: invalidated,
    can_advance: missingInputs.length === 0 && invalidated.length === 0,
    next_question: nextQuestion
      ? {
        question: nextQuestion.question,
        impact: nextQuestion.impact,
        blocked_outputs: nextQuestion.blocked_outputs
          || [`${dirName}/${pPhases.PHASE_TARGET[phase]}`],
        ...(nextQuestion.options ? { options: nextQuestion.options } : {}),
        ...(nextQuestion.command ? { command: nextQuestion.command } : {}),
        ...(nextQuestion.field ? { field: nextQuestion.field } : {}),
        ...(nextQuestion.tier ? { tier: nextQuestion.tier } : {}),
      }
      : { question: '本阶段门槛已齐，进入作者确认', impact: '确认后才写入门', blocked_outputs: [] },
    // 这一轮**一次问完**的整组问题（合并提问）；next_question 是其中的第一条。
    next_questions: nextQuestions,
    deferred_questions: questions
      .filter((item) => gaps.includes(item.field) && pPhases.questionTier(item) === pPhases.DEFER)
      .map((item) => ({
        field: item.field,
        question: item.question,
        reason: '可延后：默认不问，不阻塞本阶段',
      })),
    interaction_policy: {
      ...pPhases.INTERACTION_POLICY,
      priority: ['影响下游对象数量', '能否解除当前阻塞', '是否需要作者不可逆选择'],
    },
    record_path: pPhases.phaseRecordPath(phase),
    record_fields: [
      'phase', 'status', 'source_ids', 'read_set', 'artifact_paths', 'artifact_digests',
      'input_digest', 'plan_digest', 'confirmed_at', 'open_decisions', 'invalidates',
    ],
    draft_command: `python novel-setting-skill/scripts/phase_draft.py . --phase ${phase}`
      + (preset ? ` --preset "${preset}"` : '')
      + ' --json',
    command_cwd: '在项目根目录下运行（story-bible 位于 <项目根>/story-bible/）',
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
    safe_to_execute: false,
    approval_required: true,
    notes: '只读计划；本阶段须单独确认，规划器不直接写入 Story Bible 内容。',
    secondary: {
      ...secondaryState,
      rules: [...secondaryCards.ISOLATION_RULES],
      compat_gate: {
        required_phases: [...secondaryCards.REQUIRED_PHASES],
        command: 'python novel-setting-skill/scripts/sync_secondary_cards.py . --json',
      },
    },
  }
  if (phase === 'P0') {
    plan.secondary.required_action = (
      'P0 第一件事：按 next_question 询问作者是否导入酒馆卡为副卡；'
      + '副卡不得影响主卡的角色与世界观构建，主卡齐备后再跑一次兼容调整。'
    )
  }
  let presetPrompt
  try {
    presetPrompt = tavernPrompt.buildPresetPrompt(base, { preset })
  } catch (error) {
    presetPrompt = { enabled: false, error: `${pythonErrorName(error)}: ${errorMessage(error)}` }
  }
  if (presetPrompt.enabled) {
    plan.preset = {
      enabled: true,
      name: presetPrompt.preset_name,
      file: presetPrompt.preset_file,
      order_id: presetPrompt.order_id,
      placement: presetPrompt.placement,
      system_prefix_chars: codePointLength(presetPrompt.system_prefix),
    }
    plan.preset_prompt_command = (
      'python novel-setting-skill/scripts/render_tavern_preset.py . '
      + `--preset "${presetPrompt.preset_name}" --format prefix`
    )
  } else if (presetPrompt.error) {
    plan.preset_error = presetPrompt.error
  }
  plan.plan_digest = digestJson(plan)
  return plan
}

/**
 * 判定一个异常是否属于源实现 `except (ValueError, OSError, UnicodeError)` 接住的那一类。
 *
 * `json.JSONDecodeError` 是 `ValueError` 的子类，所以 JS 侧的 `SyntaxError`
 * （`lib/python-json.js` 的 `JsonSyntaxError`）也算可报告失败——直接用
 * `cli-run.js` 的 `isReportableFailure` 会把它当编程错误上抛，与源实现不一致。
 *
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} true 表示按输入错误报告（`PHASE_PLAN_INVALID`，退出码 2）。
 */
function isPlanInputError(error) {
  if (error instanceof SyntaxError) return true
  return isReportableFailure(error)
}

/**
 * 跑单阶段只读计划。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 {@link buildPlan} 的原始返回对象；`--json` 模式与 `stdout` 同源。
 * @throws {TypeError|RangeError} 编程错误（不是可报告的输入错误）会原样抛出。
 */
export async function runPhasePlan(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveStoryBible(resolveArgvPath(parsed.values.root, io))
  const phase = String(parsed.values.phase)
  const rawPreset = parsed.values.preset
  const preset = rawPreset === null || rawPreset === undefined ? null : String(rawPreset)
  // `--cards-dir` 在源实现里是 `action="append"` 且缺省 `None`：没给就是 `None`（走默认目录），
  // 而不是空列表。解析层对 append 的缺省是空数组，这里按源实现的真值口径折回 `null`。
  const rawDirs = parsed.values['cards-dir']
  const cardDirs = Array.isArray(rawDirs) && rawDirs.length > 0 ? rawDirs.map((item) => String(item)) : null
  const asJson = parsed.values['as-json'] === true

  let result
  try {
    result = await buildPlan(root, phase, { preset, cardDirs })
  } catch (error) {
    if (!isPlanInputError(error)) throw error
    const message = `PHASE_PLAN_INVALID: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  if (asJson) {
    return commandResult({ exitCode: 0, stdout: emitJson(result), data: result })
  }
  let stdout = `阶段计划：${result.phase} ${result.phase_title}（当前状态 ${result.phase_status}）`
    + `；缺口 ${result.content_gaps.length} 项，阻塞 ${result.missing_inputs.length} 项\n`
  if (result.preset?.enabled) {
    stdout += `预设：${result.preset.name}（顺序块 ${result.preset.order_id}）`
      + ` — 共创前先运行：${result.preset_prompt_command}\n`
  }
  for (const item of result.missing_inputs) {
    stdout += `BLOCKED: ${item}\n`
  }
  for (const item of result.content_gaps) {
    stdout += `- 待回答：${item}\n`
  }
  return commandResult({ exitCode: 0, stdout, data: result })
}