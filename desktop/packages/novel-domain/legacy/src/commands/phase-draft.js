/**
 * P0–P5 的单阶段草案包与确认变更计划（与 `volume_outline_draft.py` 同一形态）。
 *
 * 默认只读：先产出待作者审阅的草案包（含酒馆预设提示词包 `preset_prompt`），
 * 作者确认后再用同一命令的 `--confirm <plan_digest>` 转成 pending 变更计划。
 * 本模块自身**从不写入** Story Bible。
 *
 * 源实现：`novel-setting-skill/scripts/phase_draft.py`（`main(argv) -> int`）。
 * 领域逻辑一律来自 `../story-bible/*.js`（`p-phases` / `authoring-policy` /
 * `change-plans` / `tavern-prompt` / `secondary-cards`）；本模块只做参数校验、
 * 草案/计划组装与错误码映射。
 *
 * 退出码：0 = 草案或计划产出成功；2 = 参数错误或 `PHASE_DRAFT_INVALID`。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8（见 `cli-run.js` 的 `utf8StdioNoop`）。
 *
 * 关于异常边界：源实现只捕 `(ValueError, OSError, UnicodeError, json.JSONDecodeError)`，
 * 而 `change_plans.PlanError` 继承 `RuntimeError`——它**不会**被接住。JS 侧按同一口径处理：
 * {@link PlanError} 继续上抛，其余可报告失败映射成 `PHASE_DRAFT_INVALID` + 退出码 2。
 *
 * @module commands/phase-draft
 */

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
  parseJsonText,
  positional,
  readTextArgv,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'
import { digestJson, jsonText } from '../lib/json.js'
import { sha256Text } from '../lib/hashing.js'
import { normalizePhaseAnswers,phaseEditorFields,validatePhaseAnswers,validateStorylineTurns,validateLedgerStatuses } from '../story-bible/phase-editor.js'
import { phaseArtifactEntries } from '../story-bible/phase-artifacts.js'
import { resolveStoryBible } from '../lib/paths.js'

/**
 * 阶段顺序，与 `../story-bible/p-phases.js` 的 `PHASES` 同源。
 *
 * 这里保留一份只为在解析参数时就能给出 `--phase` 的 choices 帮助文本，
 * 不参与任何判定。
 * @type {readonly string[]}
 */
const PHASES = Object.freeze(['P0', 'P1', 'P2', 'P3', 'P4', 'P5'])

/** 命令名与 usage：两者都是 argparse 为源脚本 `phase_draft.py` 生成的原文。 */
const PROG = 'phase_draft.py'
const USAGE = [
  'usage: phase_draft.py [-h] [--phase {P0,P1,P2,P3,P4,P5}] [--preset PRESET]',
  '                      [--cards-dir CARDS_DIR] [--answers-json ANSWERS_JSON]',
  '                      [--confirm CONFIRM] [--json]',
  '                      root',
].join('\n')

/** 参数声明，顺序即源实现 `main()` 里的 `add_argument` 顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--phase', { default: 'P0', choices: [...PHASES] }),
  option('--preset', {
    default: null,
    help: '酒馆预设文件名或主干名（默认尝试 story-bible/presets 与技能内置目录的 default.json）',
  }),
  appendOption('--cards-dir', {
    help: '酒馆卡目录（可重复）；缺省扫项目 story-bible/character-cards/ 与技能内置目录',
  }),
  option('--answers-json', { default: null, help: '作者确认答案 JSON；与 --confirm 一起只输出 pending 变更计划' }),
  option('--confirm', { default: null, help: '草案 plan_digest 的精确确认值' }),
  flag('--json', { name: 'as-json' }),
]

/** 草案未经过当前摘要确认，或缺少必要输入（对应源实现的 `PhaseDraftError(ValueError)`）。 */
export class PhaseDraftError extends Error {
  /** @param {string} message - 面向作者的中文原因。 */
  constructor(message) {
    super(message)
    this.name = 'PhaseDraftError'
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
 * Python `str()` 在 JSON 取值上的等价物（`None` 渲染为 `None`，布尔渲染为 `True`/`False`）。
 * @param {unknown} value - 待渲染值。
 * @returns {string} Python 侧 `str(value)` 的文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/**
 * Python `repr()` 在字符串上的等价物（单引号优先，含引号时改用双引号）。
 *
 * 只用于 `未知阶段：{phase!r}` 这一处文案；与 `repr()` 的转义规则保持一致，
 * 覆盖反斜杠、换行、制表与引号。
 * @param {string} value - 待渲染文本。
 * @returns {string} 带引号的 repr 文本。
 */
function pyReprString(value) {
  const text = String(value)
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = quote
  for (const char of text) {
    if (char === '\\') out += '\\\\'
    else if (char === '\n') out += '\\n'
    else if (char === '\r') out += '\\r'
    else if (char === '\t') out += '\\t'
    else if (char === quote) out += `\\${char}`
    else out += char
  }
  return out + quote
}

/**
 * 判定一个值是否是 JSON 对象（Python 的 `isinstance(v, dict)`）。
 * @param {unknown} value - 候选值。
 * @returns {boolean} 是普通对象时为 true。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python 的 `copy.deepcopy` 在 JSON 形状数据上的等价物。
 * @param {unknown} value - 待拷贝值。
 * @returns {any} 深拷贝结果。
 */
function deepCopy(value) {
  return value === undefined ? undefined : structuredClone(value)
}

/**
 * 判定一个答案是否"未作答"：`None`（缺键）或去空白后为空的字符串。
 * @param {unknown} value - 答案值。
 * @returns {boolean} 视为未作答时为 true。
 */
function isBlankAnswer(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
}

/**
 * 由本步输入摘要派生稳定随机种子；取不到就退回 0（仍然确定）。
 *
 * @param {unknown} inputDigest - 输入摘要。
 * @returns {number} 稳定种子。
 */
function stableSeed(inputDigest) {
  const text = inputDigest ? String(inputDigest) : ''
  if (text.length < 8) return 0
  const head = text.slice(0, 8)
  if (!/^\s*[+-]?[0-9a-fA-F]+\s*$/.test(head)) return 0
  const value = Number.parseInt(head.trim().replace(/^\+/, ''), 16)
  return Number.isNaN(value) ? 0 : value
}

/**
 * 构造草案包里的酒馆提示词包；未启用预设时返回 `null`（不加字段，保持字节兼容）。
 *
 * 与 P6 同一约定：宏作用域注入由本步输入摘要派生的稳定种子，保证 `plan_digest`
 * 可复现（否则作者拿到摘要后再确认会因 `{{random}}` 漂移而对不上）。
 *
 * @param {object} tavernPrompt - `../story-bible/tavern-prompt.js` 模块。
 * @param {string} root - story-bible 目录。
 * @param {string} phase - 阶段名。
 * @param {string} phaseTitle - 本阶段标题（`PHASE_TITLES[phase]`）。
 * @param {string} coreQuestion - 本阶段核心问题（`PHASE_CORE_QUESTION[phase]`）。
 * @param {string|null} preset - 预设名。
 * @param {string[]} readSet - 本阶段读集。
 * @param {string[]} sourceIds - 已登记来源 ID。
 * @param {string} inputDigest - 本步输入摘要。
 * @returns {Record<string, any>|null} 提示词包、失败说明，或 `null`。
 */
function presetPromptPack(
  tavernPrompt, root, phase, phaseTitle, coreQuestion, preset, readSet, sourceIds, inputDigest,
) {
  const slots = {
    worldInfoBefore: [
      '## 本次已读取资料\n' + (readSet.map((item) => `- ${item}`).join('\n') || '- （无）'),
      '## 已登记来源 ID\n' + (sourceIds.map((item) => `- ${item}`).join('\n') || '- （无）'),
    ],
  }
  const task = [`## 当前阶段任务\n${phase} ${phaseTitle}：${coreQuestion}`]
  let pack
  try {
    pack = tavernPrompt.buildPresetPrompt(root, {
      preset,
      slots,
      task,
      chat_id: `phase-${phase}`,
      rng_seed: stableSeed(inputDigest),
    })
  } catch (error) {
    // 预设是可选增强：坏了不能阻断共创，但要显式报出来。
    // 源实现捕 `(ValueError, OSError, UnicodeError)`——`json.JSONDecodeError` 是
    // `ValueError` 的子类，所以 JS 侧的 `SyntaxError` 也属于可报告失败。
    if (error instanceof TypeError || error instanceof RangeError) throw error
    return { enabled: false, error: `${pythonErrorName(error)}: ${errorMessage(error)}` }
  }
  return pack.enabled ? pack : null
}

/**
 * Python `type(exc).__name__` 在 JS 侧的等价映射（只影响可见文案，不改分支结构）。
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
 * 返回待审阅草案包；不会创建、修改或删除文件。
 *
 * 副作用：只读文件系统（进度文件、读集内容指纹、酒馆卡目录、创作配置、预设文件）。
 *
 * @param {string} root - 项目根或 story-bible 目录（内部按 `Path(root).resolve()` 归一）。
 * @param {string} [phase] - 阶段名，缺省 `P0`。
 * @param {{preset?: string|null, cardDirs?: string[]|null}} [options] - `--preset` 与 `--cards-dir`。
 * @returns {Promise<Record<string, any>>} 草案包（含 `plan_digest`）。
 * @throws {PhaseDraftError} `phase` 不在 `PHASES` 内。
 */
export async function buildDraft(root, phase = 'P0', options = {}) {
  const preset = options.preset === undefined ? null : options.preset
  const cardDirs = options.cardDirs === undefined ? null : options.cardDirs
  const pPhases = await commandDependency('../story-bible/p-phases.js')
  const policyModule = await commandDependency('../story-bible/authoring-policy.js')
  const tavernPrompt = await commandDependency('../story-bible/tavern-prompt.js')
  const secondaryCards = await commandDependency('../story-bible/secondary-cards.js')

  const base = resolve(String(root))
  if (!pPhases.PHASES.includes(phase)) {
    throw new PhaseDraftError('phase 必须是 ' + pPhases.PHASES.join('、'))
  }
  const dirName = basename(base)
  const projectRoot = dirname(base)
  const progress = pPhases.readProgress(base)
  const status = pPhases.phaseStatus(progress, phase)
  const entryPhase = pPhases.PHASE_ENTRY[phase]
  const readSet = pPhases.readSetFor(base, phase)
  const sourceIds = pPhases.objectIds(base)
  // ``read_set`` 里的路径**相对项目根**（``<story-bible 目录名>/…``），而 ``root``
  // 是 story-bible 目录本身——算内容指纹必须按项目根解析，否则每个来源都会被误判
  // 成"缺失"，摘要虽然会变、却变得毫无意义。
  // 快照带**选择规则**：确认旧 packet 时按同一规则重新枚举，才能发现"审阅之后
  // 才出现的来源"。只遍历旧清单的话，新增文件永远不在清单里，也就永远不失配。
  const inputSnapshot = pPhases.sourceSnapshot(projectRoot, readSet, {
    selector: { kind: 'phase', phase, story_bible_dir: dirName },
  })
  const inputFingerprints = inputSnapshot.fingerprints
  // 摘要从**同一份快照**计算：分别读两遍文件会得到两个时间点的结果。
  const inputDigest = pPhases.digestInputs(readSet, phase, { snapshot: inputSnapshot })

  /** @type {string[]} */
  const blockingReasons = []
  /** @type {string[]} */
  const invalidates = []
  const problem = pPhases.progressProblem(base)
  if (problem) {
    blockingReasons.push(problem)
  }
  if (entryPhase !== null && entryPhase !== undefined
    && pPhases.phaseStatus(progress, entryPhase) !== 'complete') {
    blockingReasons.push(
      `前置阶段 ${entryPhase}（${pPhases.PHASE_TITLES[entryPhase]}）尚未 complete，不能进入 ${phase}`,
    )
  }
  if (entryPhase && progress.phases?.[entryPhase]?.needs_review === true) {
    blockingReasons.push(`前置阶段 ${entryPhase} 已受上游修改影响，请先复核并重新提交。`)
  }
  if (status === 'complete') {
    invalidates.push(`${phase} 已 complete；重跑会使其下游阶段失效`)
  }
  const unlock = pPhases.unlockBlocker(progress, phase)
  if (unlock) {
    blockingReasons.push(unlock)
  }
  // P0 最开头**问作者**是否导入酒馆卡（不是硬阻塞）：答"导入"却没导入才拦。
  const secondaryState = secondaryCards.tavernImportState(base, { directories: cardDirs })
  const importQuestion = phase === 'P0' ? secondaryCards.p0ImportQuestion(secondaryState) : null
  if (phase === 'P0') {
    const blocker = secondaryCards.importNotDoneBlocker(secondaryState)
    if (blocker) {
      blockingReasons.push(blocker)
    }
  }

  const gaps = pPhases.missingGateFields(base, phase)
  const questions = pPhases.PHASE_QUESTIONS[phase]
  // 作者创作配置：**显示已有值、来源与仍未决字段**，只对缺项提问。
  // 配置是唯一权威（`_meta/创作配置.json`），草案只引用它的 revision 与 digest。
  const policy = policyModule.policyStatus(base)
  const batchQuestions = pPhases.questionBatch(
    phase,
    pPhases.GATE_FIELDS[phase].filter((field) => gaps.includes(field)),
  )
  const reviewQuestions = batchQuestions.map((item) => ({
    field: item.field,
    tier: pPhases.questionTier(item),
    question: item.question,
    impact: item.impact,
    blocked_outputs: [`${dirName}/${pPhases.PHASE_TARGET[phase]}`],
  }))
  if (reviewQuestions.length === 0) {
    reviewQuestions.push({
      question: `本阶段门槛字段已齐，是否按草案确认 ${phase}？`,
      impact: '确认后才进入写入门，并把进度推进到下一阶段。',
      blocked_outputs: [`${dirName}/${pPhases.PROGRESS_PATH}`],
    })
  }
  // P0 的第一问永远是"是否导入酒馆卡"，且必须先答。
  if (importQuestion !== null) {
    reviewQuestions.unshift({
      field: importQuestion.field,
      tier: 'key',
      question: importQuestion.question,
      impact: importQuestion.impact,
      options: importQuestion.options,
      command: importQuestion.command,
      blocked_outputs: [],
    })
  }
  // 配置缺项只在 P0 提问：其它阶段继承项目基线，不重复问作者。
  if (phase === 'P0' && policy.unresolved_fields.length > 0) {
    reviewQuestions.push({
      field: '作者创作配置',
      tier: 'key',
      question: '作者创作约束（档位与频率）尚未确认，本阶段需要回答：'
        + policy.unresolved_fields.join('、'),
      impact: '配置是唯一权威来源：未决不能被读成『关闭』或『默认档』；'
        + '确认后写入 _meta/创作配置.json，后续阶段与写作侧都引用它的 revision 与摘要。',
      blocked_outputs: [`${dirName}/_meta/创作配置.json`],
    })
  }
  // 可延后字段：默认不问，不阻塞确认；未作答时按默认假设继续并记录。
  const deferredQuestions = questions
    .filter((item) => gaps.includes(item.field) && pPhases.questionTier(item) === pPhases.DEFER)
    .map((item) => ({ field: item.field, question: item.question }))

  /** @type {Record<string, any>} */
  const proposedFields = {}
  for (const field of pPhases.GATE_FIELDS[phase]) proposedFields[field] = '待作者确认'
  proposedFields['本阶段产物'] = pPhases.PHASE_ARTIFACTS[phase].map((item) => `${dirName}/${item}`)
  proposedFields['仍缺产物'] = pPhases.missingArtifacts(base, phase)
  // 具体落点：草案必须能说出"要写哪一个具体对象文件"，而不是只给一个目录。
  const objectRouting = pPhases.phaseObjectRouting(base, phase)
  if (objectRouting && Object.keys(objectRouting).length > 0) {
    proposedFields['对象落点'] = (objectRouting.slots ?? [])
      .filter((slot) => slot.path_template)
      .map((slot) => `${dirName}/${slot.path_template}`)
  }
  // 作者创作配置：草案只引用它的 revision 与 digest，不复制整份内容。
  const packetPolicy = {
    path: `${dirName}/${policy.path}`,
    present: policy.present,
    status: policy.status,
    revision: policy.revision,
    enabled: policy.enabled,
    digest: policy.digest,
    unresolved_fields: [...policy.unresolved_fields],
    issues: [...policy.issues],
  }
  if (policy.present) {
    proposedFields['作者创作配置'] = {
      '状态': policy.status,
      'revision': policy.revision,
      'enabled': policy.enabled,
      '当前值': policy.values,
      '仍未决': [...policy.unresolved_fields],
    }
  }

  /** @type {Record<string, any>} */
  const packet = {
    version: 1,
    mode: 'bootstrap-phase-draft',
    root: posixPath(base),
    phase,
    phase_title: pPhases.PHASE_TITLES[phase],
    phase_status: status,
    status: blockingReasons.length > 0 ? 'blocked' : 'review',
    entry_phase: entryPhase,
    core_question: pPhases.PHASE_CORE_QUESTION[phase],
    source_ids: sourceIds,
    read_set: readSet,
    story_bible_dir: dirName,
    input_digest: inputDigest,
    input_digest_version: pPhases.INPUT_DIGEST_VERSION,
    // 审阅输入的**内容指纹**：确认与执行两处都要按它复核来源有没有变。
    input_fingerprints: inputFingerprints,
    // 来源快照（版本 + 选择规则 + 路径集合 + 逐文件指纹）。旧 packet 没有它
    // 就必须重新生成、重新确认——不能默默补一份当前快照顶上旧审阅基线。
    input_snapshot: inputSnapshot,
    proposed_fields: proposedFields,
    gate_fields: [...pPhases.GATE_FIELDS[phase]],
    authoring_policy: packetPolicy,
    authoring_policy_answer_fields: [...policyModule.ANSWER_FIELDS],
    content_gaps: gaps,
    blocking_reasons: blockingReasons,
    invalidates: invalidates,
    review_questions: reviewQuestions,
    deferred_questions: deferredQuestions,
    generation_scope: { writes_files: false },
    interaction_policy: { ...pPhases.INTERACTION_POLICY },
    record_path: pPhases.phaseRecordPath(phase),
    record_fields: [
      'phase', 'status', 'source_ids', 'read_set', 'artifact_paths', 'artifact_digests',
      'input_digest', 'plan_digest', 'confirmed_at', 'open_decisions', 'invalidates',
    ],
    notes: '草案包只供作者审阅；确认后另行生成变更计划，不能直接当作正式设定。',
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
    packet.secondary.required_action = (
      'P0 第一件事：按 review_questions[0] 询问作者是否导入酒馆卡为副卡；'
      + '副卡不得影响主卡的角色与世界观构建，主卡齐备后再跑一次兼容调整。'
    )
  }
  if (importQuestion !== null) {
    packet.tavern_card_question = importQuestion
  }
  const presetPrompt = presetPromptPack(
    tavernPrompt, base, phase, pPhases.PHASE_TITLES[phase], pPhases.PHASE_CORE_QUESTION[phase],
    preset, readSet, sourceIds, inputDigest,
  )
  if (presetPrompt !== null) {
    packet.preset_prompt = presetPrompt
  }
  packet.plan_digest = packetDigest(packet)
  return packet
}

/**
 * 草案包摘要：排除 `plan_digest` / `preset_prompt` / `secondary` 之后的规范 JSON 摘要。
 *
 * `preset_prompt` 是注入用的提示词正文，不属于作者确认的草案内容，且时间族宏天然随
 * 日期变化；`secondary` 是酒馆卡素材的**环境事实**（含卡文件数与是否已导入），
 * 作者答"导入"后本来就会变——把二者算进摘要会让自然流程必然撞上摘要漂移。
 *
 * @param {Record<string, any>} packet - 草案包。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function packetDigest(packet) {
  const unsigned = deepCopy(packet)
  delete unsigned.plan_digest
  delete unsigned.preset_prompt
  delete unsigned.secondary
  return digestJson(unsigned)
}

/**
 * 草案必须带**当前版本**的完整来源快照，且来源未漂移；否则拒绝。
 *
 * 为什么旧格式要硬拒：没有快照就只剩"旧清单里的路径"，而新增来源永远不在旧清单里——
 * 只查旧条目永远发现不了它。允许旧格式继续通过，等于把"旧草案必须重建"这条策略
 * 停在文档里，而不是运行时的门禁上。
 *
 * @param {Record<string, any>} packet - 草案包。
 * @param {{label?: string}} [options] - 诊断里的对象名，缺省「草案」。
 * @returns {Record<string, any>} 通过核对的来源快照。
 * @throws {PhaseDraftError} 缺少项目根、快照版本不符、快照为空或来源已漂移。
 */
export async function requireCurrentSourceSnapshot(packet, options = {}) {
  const label = options.label === undefined ? '草案' : options.label
  const pPhases = await commandDependency('../story-bible/p-phases.js')
  const packetRoot = packet.root
  if (!packetRoot) {
    throw new PhaseDraftError(`${label}缺少项目根，无法核对来源，必须重新生成草案`)
  }
  const snapshot = packet.input_snapshot
  const version = pPhases.snapshotVersion(snapshot)
  if (version !== pPhases.INPUT_DIGEST_VERSION) {
    throw new PhaseDraftError(
      `${label}缺少当前版本的来源快照（期望版本 ${pPhases.INPUT_DIGEST_VERSION}，实际 `
      + `${version !== null ? version : '缺失'}）；必须重新生成草案并重新确认，`
      + '不能沿用旧草案，也不能用当前内容临时补一份快照',
    )
  }
  const fingerprints = packet.input_fingerprints
  const hasFingerprints = Array.isArray(fingerprints)
    ? fingerprints.length > 0
    : Boolean(fingerprints)
  if (!hasFingerprints) {
    throw new PhaseDraftError(`${label}的来源快照为空，无法复核来源，必须重新生成草案`)
  }
  const drifted = pPhases.verifySnapshot(snapshot, dirname(String(packetRoot)))
  if (drifted.length > 0) {
    throw new PhaseDraftError(
      '本次审阅读到的来源已经变化，必须重新生成草案并重新确认：'
      + drifted.map((item) => `${item.path}（${item.reason}）`).join('；'),
    )
  }
  return snapshot
}

/**
 * 把作者确认的阶段草案转成标准 pending 变更计划，不执行写入。
 *
 * 副作用：只读文件系统（重算写集前置条件、核对来源快照）。任何写入都由后续的
 * 变更管理流程完成。
 *
 * @param {Record<string, any>} packet - {@link buildDraft} 的返回值。
 * @param {Record<string, any>} answers - 作者确认内容（门槛字段 + 可选的配置字段）。
 * @param {string} confirmation - 作者确认的摘要（必须等于当前草案摘要）。
 * @returns {Promise<Record<string, any>>} pending 变更计划（含 `plan_digest`）。
 * @throws {PhaseDraftError} 草案状态/摘要/答案不合法，或来源已漂移。
 * @throws {import('../story-bible/change-plans.js').PlanError} 计划未通过安全门禁。
 */
export async function buildChangePlan(packet, answers, confirmation) {
  const pPhases = await commandDependency('../story-bible/p-phases.js')
  const policyModule = await commandDependency('../story-bible/authoring-policy.js')
  const changePlans = await commandDependency('../story-bible/change-plans.js')
  const secondaryCards = await commandDependency('../story-bible/secondary-cards.js')

  if (!isPlainObject(packet) || packet.status !== 'review') {
    throw new PhaseDraftError('只有 status=review 的草案可以申请确认')
  }
  const currentDigest = packetDigest(packet)
  if (packet.plan_digest !== currentDigest || confirmation !== currentDigest) {
    throw new PhaseDraftError('草案摘要不匹配，必须基于当前草案重新确认')
  }
  if (!isPlainObject(answers)) {
    throw new PhaseDraftError('作者确认内容必须是对象')
  }
  // Disk/RPC JSON may reorder keys. Equal answers must render the same reviewed plan.
  answers = Object.fromEntries(Object.keys(answers).sort().map((key) => [key, answers[key]]))
  // 直接调用 API、手里拿着旧 packet 的调用方也要被挡住：不能只在 CLI 重新构建
  // 草案时才检测来源漂移，否则"旧 packet + 匹配的旧摘要"这条路仍然通。
  const sourceSnapshotUsed = await requireCurrentSourceSnapshot(packet)
  const phase = packet.phase === undefined ? '' : pyStr(packet.phase)
  if (!pPhases.PHASES.includes(phase)) {
    throw new PhaseDraftError(`未知阶段：${pyReprString(phase)}`)
  }
  const editable=new Set(phaseEditorFields(phase).map(f=>f.key))
  try{validatePhaseAnswers(phase,Object.fromEntries(Object.entries(answers).filter(([key])=>editable.has(key))),{maxBytes:Infinity})}catch(error){throw new PhaseDraftError(error.message)}
  answers = normalizePhaseAnswers(phase, answers)
  if(phase==='P4')try{validateStorylineTurns(answers.主线转折)}catch(error){throw new PhaseDraftError(error.message)}
  if(phase==='P5')try{validateLedgerStatuses(answers)}catch(error){throw new PhaseDraftError(error.message)}
  // 只要求 key / batch 级字段作答；defer 级可省略——省略即"按最符合当前约束的方案执行"。
  const deferrable = new Set(
    pPhases.PHASE_QUESTIONS[phase]
      .filter((item) => pPhases.questionTier(item) === pPhases.DEFER)
      .map((item) => item.field),
  )
  const missing = pPhases.GATE_FIELDS[phase]
    .filter((field) => !deferrable.has(field) && isBlankAnswer(answers[field]))
  if (missing.length > 0) {
    throw new PhaseDraftError('作者确认仍缺少：' + missing.join('、'))
  }
  const assumptions = pPhases.GATE_FIELDS[phase]
    .filter((field) => deferrable.has(field) && isBlankAnswer(answers[field]))
    .map((field) => ({
      field,
      resolution: 'assumed',
      note: '可延后字段未作答：按最符合当前约束的方案执行，并在交付中说明关键假设。',
    }))

  // P0 第一问：是否导入酒馆卡。草案包带这个问题时必须给出答案，且答案会被写进进度文件。
  /** @type {string|null} */
  let tavernDecision = null
  if (isPlainObject(packet.tavern_card_question)) {
    const rawDecision = String(answers[secondaryCards.IMPORT_DECISION_FIELD] ?? '').trim().toLowerCase()
    if (rawDecision !== secondaryCards.IMPORT_DECISION && rawDecision !== secondaryCards.DECLINE_DECISION) {
      throw new PhaseDraftError(
        `作者确认必须回答「${secondaryCards.IMPORT_DECISION_FIELD}」：填「导入」或「不导入」`
        + `（内部取值 ${secondaryCards.IMPORT_DECISION} / ${secondaryCards.DECLINE_DECISION}）`,
      )
    }
    if (rawDecision === secondaryCards.IMPORT_DECISION) {
      // 注意：这里不能复用 import_not_done_blocker——它读的是**已落盘**的决定，
      // 而此刻作者刚在答案里选了"导入"，决定还没写进进度文件。
      const state = secondaryCards.tavernImportState(String(packet.root || '.'))
      if (!state.import_complete) {
        throw new PhaseDraftError(
          '已选择导入酒馆卡，但还没有**复核通过**的导入批次：'
          + '先运行 `python novel-setting-skill/scripts/import_tavern_cards.py . --material --json` '
          + '取待拆分材料包，由本会话的模型完成语义拆分，再用 '
          + '`--extraction <拆分清单.json>` 生成写集计划，确认后加 `--execute`。'
          + `批次状态见 ${(state.batch ?? {}).path || 'story-bible/_meta/导入批次/'}`
          + '；『导入完成』由执行器写完复核后写出，不能凭『发现了一张副卡』判定。'
          + '导入后这个问题就解决了，**请重新运行 phase_draft.py 取新的 plan_digest 再确认 P0**',
        )
      }
    }
    tavernDecision = rawDecision
  }

  // read_set / write_set 必须同源（都相对项目根）；目录名取草案包记录的实际值，
  // 这样迁移用的自定义 story-bible 目录名也不会写错。
  const storyBibleDir = String(packet.story_bible_dir || 'story-bible')
  const record = `${storyBibleDir}/${pPhases.phaseRecordPath(phase)}`
  const progressPath = `${storyBibleDir}/${pPhases.PROGRESS_PATH}`

  // 作者创作配置：答案里给了配置字段就写 权威文件；没给就**不动**它（保持未决），
  // 而不是补一份"看起来像默认档"的值。
  const policyPath = `${storyBibleDir}/${policyModule.AUTHORING_POLICY_PATH}`
  /** @type {Record<string, any>|null} */
  let policyChange = null
  /** @type {string|null} */
  let policyDigestValue = null
  if (policyModule.ANSWER_FIELDS.some((field) => Object.hasOwn(answers, field))) {
    let spec
    try {
      spec = policyModule.mergeSpecFromAnswers(
        packet.root ? policyModule.loadProjectPolicy(String(packet.root))[0] : null,
        answers,
        { confirmation_ref: `${storyBibleDir}/${pPhases.phaseRecordPath(phase)}` },
      )
    } catch (error) {
      if (!(error instanceof policyModule.AuthoringPolicyError)) throw error
      throw new PhaseDraftError(`作者创作配置无法解析：${errorMessage(error)}`)
    }
    const content = jsonText(spec)
    policyChange = {
      operation: 'merge-json',
      path: policyPath,
      content,
      content_digest: sha256Text(content),
    }
    policyDigestValue = sha256Text(content)
  }

  const presetPrompt = isPlainObject(packet.preset_prompt) ? packet.preset_prompt : {}
  const presetStamp = presetPrompt.enabled
    ? {
      preset_name: presetPrompt.preset_name,
      preset_digest: presetPrompt.digest,
      preset_order_id: presetPrompt.order_id,
    }
    : {}
  const followUp = pPhases.nextPhase(phase)
  // 卡片正文必须在**计划生成时**渲染好：执行器只接受携带已渲染 `content` 的操作，
  // 发 `upsert` 这种语义操作会让整条计划被 `PLAN_OPERATION_NOT_EXECUTABLE` 拒绝
  // （能生成、能预览、能确认，一到执行一条也落不了盘）。渲染只有一份实现，
  // 与 P6 的确认计划同源。用函数内动态 import 而不是登记进 `cli-run.js` 的惰性依赖表：
  // 命令入口同样保持薄壳，模块只在确认时才解析。
  const [draftPlanModule, objectPaths] = await Promise.all([
    import('../story-bible/draft-parts/draft-plan.js'),
    import('../story-bible/object-paths.js'),
  ])
  const primaryEntries = phaseCardChangeEntries({
    phase,
    packet,
    answers,
    pPhases,
    storyBibleDir,
    renderer: draftPlanModule,
    objectPaths,
  })
  const cardEntries = phaseArtifactEntries({phase,answers,primary:primaryEntries,storyBibleDir,bibleRoot:packet.root?String(packet.root):null,renderer:draftPlanModule,objectPaths,sourceIds:[...(packet.source_ids??[])]})
  /** @type {Array<Record<string, any>>} */
  const changeSet = []
  if (policyChange !== null) {
    changeSet.push(policyChange)
  }
  changeSet.push(
    ...cardEntries,
    {
      operation: 'append-generation-record',
      path: record,
      confirmed_fields: structuredClone(answers),
      input_digest: packet.input_digest,
      invalidates: [...(packet.invalidates ?? [])],
      ...presetStamp,
    },
    {
      operation: 'update-progress',
      path: progressPath,
      phase,
      from_status: packet.phase_status,
      to_status: 'complete',
      ...(packet.phase_status === 'complete' ? { invalidate_downstream: true } : {}),
      artifacts: pPhases.PHASE_ARTIFACTS[phase].map((item) => `${storyBibleDir}/${item}`),
      unlock_phase: followUp,
      open_decisions: assumptions,
      confirmed_digest: currentDigest,
      ...(tavernDecision
        ? {
          tavern_cards: {
            decision: tavernDecision,
            card_count: Number.parseInt(String((packet.secondary ?? {}).card_count ?? 0), 10) || 0,
          },
        }
        : {}),
    },
  )
  // 写集路径相对项目根（`story-bible/...`），而 packet["root"] 是 story-bible 目录本身。
  const planProjectRoot = packet.root ? dirname(String(packet.root)) : null
  // 来源前置条件与来源快照都取自**已审阅草案**（packet），不是在确认之后重新截图——
  // 否则等于用新基线顶掉旧审阅基线，漂移就永远检测不到了。
  const sourcePreconditions = Array.isArray(packet.input_fingerprints)
    ? packet.input_fingerprints
    : null
  return changePlans.createPlan({
    mode: 'incremental-edit',
    scope: {
      kind: 'bootstrap-phase',
      phase,
      phase_title: pPhases.PHASE_TITLES[phase],
      story_bible_dir: storyBibleDir,
      draft_digest: currentDigest,
      input_digest: packet.input_digest,
      input_digest_version: packet.input_digest_version,
      // 配置摘要进计划范围：配置一变，受影响的计划立刻能找出来。
      ...(policyDigestValue ? { authoring_policy_digest: policyDigestValue } : {}),
      ...presetStamp,
    },
    read_set: [...(packet.read_set ?? [])],
    // 写集与变更项必须同源：执行器会拒绝"会写但没有登记在 write_set 里的文件"。
    write_set: [...new Set(changeSet.map((item) => item.path))],
    change_set: changeSet,
    project_root: planProjectRoot,
    source_preconditions: sourcePreconditions,
    source_snapshot: sourceSnapshotUsed,
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
  })
}

/**
 * 目录型阶段目标 → 该目录归属的对象类型（给"目录目标"的阶段卡算落点用）。
 *
 * `PHASE_TARGET` 里 P2 / P3 是**目录**（`characters/volume-01/`、`world/`），而目录不是
 * 文件：把目录当 `write-file` 的目标会写出一个没有扩展名的"文件"，所以必须先算出
 * 具体落点。P2 有登记的对象槽位（`PHASE_OBJECT_SLOTS`），P3 没有——按目录归属类型
 * 写一张全局阶段卡。
 * @type {Record<string, string>}
 */
const DIRECTORY_CARD_TYPES = Object.freeze({ world: 'world-domain', plot: 'plot-arc' })

/**
 * 阶段卡的身份（对象 ID 与类型）：两者都必须是**已登记**的取值。
 *
 * 卡片是权威设定的一部分，`validate_story_bible.py` 会核对 `id` 模式与 `type` 枚举
 * （`contracts.VALID_TYPES` 直接读 schema）：写一个 `id: P0` / `type: phase-card` 出去，
 * 等于给作者留下一张一落盘就被判错的卡。类型取该产物最贴近的登记类型。
 * @type {Record<string, readonly [string, string]>}
 */
const PHASE_CARD_IDENTITY = Object.freeze({
  P0: Object.freeze(['SB-PROJECT', 'project-brief']),
  P1: Object.freeze(['SB-PROMISE-LEDGER', 'plot-tracking']),
  P3: Object.freeze(['WB-WORLD-ENGINE', 'world-domain']),
  P4: Object.freeze(['ARC-MASTER-OUTLINE', 'master-outline']),
  P5: Object.freeze(['ARC-CONFLICT-LEDGER', 'conflict-ledger']),
})

/**
 * 阶段卡的**已渲染**写入项（P0–P5 的确认计划用）。
 *
 * 三件事必须一起做对，否则"计划能确认、一到执行整条被拒"：
 *
 * 1. 正文在**这里**渲染好（`renderConfirmedCard`）：执行器不接受"执行时再生成"；
 * 2. 目标必须是**具体文件**：目录型目标按对象槽位 / 目录归属类型算落点；
 * 3. 声明了对象身份（`object_type` / `object_id`）时，路径必须与唯一路由函数一致，
 *    执行器会核对同一份结论。
 *
 * @param {{phase: string, packet: Record<string, any>, answers: Record<string, any>,
 *   pPhases: Record<string, any>, storyBibleDir: string, renderer: Record<string, any>,
 *   objectPaths: Record<string, any>}} options - 参数。
 * @returns {Array<Record<string, any>>} change_set 条目列表。
 * @throws {PhaseDraftError} 目录型目标无法算出具体落点时。
 */
function phaseCardChangeEntries(options) {
  const { phase, packet, answers, pPhases, storyBibleDir, renderer, objectPaths } = options
  const targetRelative = String(pPhases.PHASE_TARGET[phase] ?? '')
  const bibleRoot = packet.root ? String(packet.root) : null
  const sourceIds = [...(packet.source_ids ?? [])]
  const title = `${phase} ${pPhases.PHASE_TITLES[phase] ?? ''}`.trim()
  const fields = { ...answers }
  if (!targetRelative.endsWith('/')) {
    const [cardId, cardType] = PHASE_CARD_IDENTITY[phase] ?? [`SB-${phase}`, 'project-brief']
    return [renderer.fieldWriteEntry({
      storyBibleDir,
      relative: targetRelative,
      fields,
      title,
      identity: [`id: ${cardId}`, `type: ${cardType}`, 'status: draft', 'source:', 'depends_on: []'],
      bibleRoot,
      extra: { phase, source_ids: sourceIds },
    })]
  }
  const directory = targetRelative.replace(/\/+$/, '')
  const slots = Array.isArray(pPhases.PHASE_OBJECT_SLOTS?.[phase]) ? pPhases.PHASE_OBJECT_SLOTS[phase] : []
  const volume = pPhases.PHASE_VOLUMES?.[phase] ?? null
  const slot = slots.length > 0 ? slots[0] : null
  if (slot !== null && volume !== null) {
    const entityId = String(answers[slot.gate_field] ?? '').trim()
    if (entityId === '') {
      throw new PhaseDraftError(
        `阶段 ${phase} 的目标是对象槽位「${slot.slot}」，但答案里没有「${slot.gate_field}」，`
        + '无法确定要写哪一张卡',
      )
    }
    const [objectId, relative] = objectPaths.volumeObjectPath(slot.type, { volume, entityId })
    if (objectId === undefined || relative === undefined) {
      throw new PhaseDraftError(
        `「${slot.gate_field}」= ${entityId} 无法路由成本卷对象路径（卷 ${volume}）：`
        + '对象 ID 里不能有路径分隔符、`..` 或盘符，请改用规范 ID（例如 CHAR-沈砚）',
      )
    }
    return [renderer.fieldWriteEntry({
      storyBibleDir,
      relative,
      fields,
      title: objectId,
      identity: [
        `id: ${objectId}`,
        `type: ${slot.type}`,
        'status: draft',
        'scope: volume',
        `volume: ${volume}`,
      ],
      bibleRoot,
      extra: {
        phase,
        object_type: slot.type,
        object_id: objectId,
        scope: 'volume',
        volume,
        source_ids: sourceIds,
      },
    })]
  }
  const objectType = DIRECTORY_CARD_TYPES[directory.split('/')[0]] ?? null
  const [cardId, cardType] = PHASE_CARD_IDENTITY[phase] ?? [`SB-${phase}`, 'project-brief']
  const objectId = objectType === null ? null : cardId
  const relative = objectType === null
    ? `${directory}/${phase}.md`
    : objectPaths.objectPath(objectType, { scope: 'global', objectId })
  if (typeof relative !== 'string' || relative === '') {
    throw new PhaseDraftError(
      `阶段 ${phase} 的目标是目录 ${targetRelative}，无法算出唯一落点；`
      + '请改用对象槽位登记该阶段要写的具体对象',
    )
  }
  return [renderer.fieldWriteEntry({
    storyBibleDir,
    relative,
    fields,
    title,
    identity: [`id: ${objectId ?? cardId}`, `type: ${cardType}`, 'status: draft', 'source:', 'depends_on: []'],
    bibleRoot,
    extra: {
      phase,
      ...(objectType === null ? {} : { object_type: objectType, object_id: objectId, scope: 'global' }),
      source_ids: sourceIds,
    },
  })]
}

/**
 * 草案包的文本摘要（只读草案，字段在顶层）。
 *
 * @param {Record<string, any>} packet - 草案包。
 * @returns {string} 多行文本（含结尾换行）。
 */
function renderDraftSummary(packet) {
  let stdout = `阶段草案：${packet.phase} ${packet.phase_title} / ${packet.status}\n`
  if (packet.preset_prompt?.enabled) {
    const pack = packet.preset_prompt
    stdout += `预设：${pack.preset_name}（顺序块 ${pack.order_id}）`
      + ' — 共创前把 system_prefix 置于系统提示最前\n'
  }
  for (const question of packet.review_questions ?? []) {
    stdout += `- ${question.question}\n`
  }
  for (const reason of packet.blocking_reasons ?? []) {
    stdout += `BLOCKED: ${reason}\n`
  }
  return stdout
}

/**
 * pending 变更计划的文本摘要。
 *
 * 结构与草案包**不同**：阶段字段在 `scope`，状态在 `approval`，待写文件在
 * `write_set`、操作在 `change_set`。此前文本分支沿用草案包的顶层字段读取，
 * 确认成功后立刻 `KeyError: 'phase'`；而 `--json` 分支直接序列化整个对象，
 * 所以只有文本分支崩——四种组合必须都覆盖到。
 *
 * 这里刻意**不**用 `?? ''` 兜底：把结构错误显示成空白会掩盖问题，
 * 让错误的输出结构继续存活。
 *
 * @param {Record<string, any>} plan - pending 变更计划。
 * @returns {string} 多行文本（含结尾换行）。
 */
function renderChangePlanSummary(plan) {
  const scope = plan.scope
  const approval = plan.approval
  let stdout = `变更计划：${scope.kind} / ${scope.phase ?? ''} / `
    + `${scope.phase_title ?? ''} / 审批 ${approval.status}\n`
  stdout += `确认摘要：${plan.plan_digest}\n`
  stdout += '写集：\n'
  for (const path of plan.write_set) {
    stdout += `- ${path}\n`
  }
  stdout += '变更项：\n'
  for (const item of plan.change_set) {
    stdout += `- ${item.operation} → ${item.path ?? ''}\n`
  }
  for (const command of plan.validation) {
    stdout += `VALIDATE: ${command}\n`
  }
  // 输出修复不改变语义：这仍然**只是**计划，本模块从不写入 Story Bible。
  stdout += '这是 pending 变更计划，尚未执行写入；执行由变更管理流程在作者授权后进行。\n'
  return stdout
}

/**
 * 判定一个异常是否属于源实现 `except` 子句接住的那一类。
 *
 * 源实现捕 `(ValueError, OSError, UnicodeError, json.JSONDecodeError)`：
 *
 * - `json.JSONDecodeError` 是 `ValueError` 的子类，因此 JS 侧的 `SyntaxError`
 *   （`lib/python-json.js` 的 `JsonSyntaxError`）**必须**算可报告失败——
 *   直接用 `cli-run.js` 的 `isReportableFailure` 会把它当编程错误上抛，
 *   与源实现"坏 JSON 答案 → `PHASE_DRAFT_INVALID` + 退出码 2"不一致；
 * - `change_plans.PlanError` 继承 `RuntimeError`，**不**在捕获范围内，继续上抛。
 *
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} true 表示按输入错误报告（`PHASE_DRAFT_INVALID`，退出码 2）。
 */
function isDraftInputError(error) {
  if (error instanceof Error && error.name === 'PlanError') return false
  if (error instanceof SyntaxError) return true
  return isReportableFailure(error)
}

/**
 * 跑单阶段草案包 / 确认变更计划。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是草案包或变更计划对象（二者结构不同，绝不用同一个变量表示）。
 * @throws {TypeError|RangeError} 编程错误（不是可报告的输入错误）会原样抛出。
 */
export async function runPhaseDraft(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveStoryBible(resolveArgvPath(parsed.values.root, io))
  const phase = String(parsed.values.phase)
  const rawPreset = parsed.values.preset
  const preset = rawPreset === null || rawPreset === undefined ? null : String(rawPreset)
  const rawDirs = parsed.values['cards-dir']
  const cardDirs = Array.isArray(rawDirs) && rawDirs.length > 0 ? rawDirs.map((item) => String(item)) : null
  const rawAnswers = parsed.values['answers-json']
  const answersJson = rawAnswers === null || rawAnswers === undefined
    ? null
    : resolveArgvPath(rawAnswers, io)
  const confirm = parsed.values.confirm === null || parsed.values.confirm === undefined
    ? null
    : String(parsed.values.confirm)
  const asJson = parsed.values['as-json'] === true

  // ``draftPacket`` 与 ``changePlan`` 是两种结构，绝不用同一个变量表示。
  /** @type {Record<string, any>|null} */
  let draftPacket = null
  /** @type {Record<string, any>|null} */
  let changePlan = null
  try {
    draftPacket = await buildDraft(root, phase, { preset, cardDirs })
    // 源实现的真值判据：`--confirm ""` 与缺省一样被当成"没给"。
    const hasAnswersJson = answersJson !== null
    const hasConfirm = Boolean(confirm)
    if (hasAnswersJson || hasConfirm) {
      if (!hasAnswersJson || !hasConfirm) {
        throw new PhaseDraftError('--answers-json 与 --confirm 必须同时提供')
      }
      const answers = parseJsonText(readTextArgv(answersJson, io)).value
      changePlan = await buildChangePlan(draftPacket, answers, confirm)
    }
  } catch (error) {
    // 源实现捕 `(ValueError, OSError, UnicodeError, json.JSONDecodeError)`；
    // `PlanError` 继承 `RuntimeError`，**不**在捕获范围内，继续上抛。
    if (!isDraftInputError(error)) throw error
    const message = `PHASE_DRAFT_INVALID: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const payload = changePlan !== null ? changePlan : draftPacket
  if (asJson) {
    return commandResult({ exitCode: 0, stdout: emitJson(payload), data: payload })
  }
  const stdout = changePlan !== null
    ? renderChangePlanSummary(changePlan)
    : renderDraftSummary(draftPacket)
  return commandResult({ exitCode: 0, stdout, data: payload })
}
