/**
 * 生成 P6 卷纲子阶段的只读、待作者确认草案包。
 *
 * 本文件是 P6 卷纲草案的**稳定外壳**：保留 CLI，以及全部既有入口
 * （`build_draft` / `build_change_plan` / `_packet_digest` / `GATE_FIELDS` …）。
 * 内部实现拆在 `../story-bible/draft-parts/`，调用方无需改动。
 *
 *     node -e "import('./src/commands/volume-outline-draft.js').then(m => m.runVolumeOutlineDraft(['.', '--subphase', 'P6a', '--json']))"
 *
 * 退出码：0 正常；2 输入不可用或草案不可确认。
 *
 * 源实现：`novel-setting-skill/scripts/volume_outline_draft.py`（`main(argv) -> int`）。
 * 领域逻辑（草案包、变更计划、确认校验）全部在 `../story-bible/draft-parts/*.js`；
 * 本模块只做参数解析、两种结构的分别渲染与错误码映射。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8（见 `./cli-run.js` 的 `utf8StdioNoop`）。源实现的
 * `sys.path.insert(0, SCRIPT_DIR)` 由 ESM 的相对导入表达，因此不搬。
 *
 * 关于领域层的加载方式：源实现在模块顶层 `from story_bible._draft_parts import (...)`，
 * 导入期缺文件会直接 `ImportError`。移植版改成**惰性** `import()`，因为
 * `../story-bible/draft-parts/index.js` 会静态拉入 `./draft-plan.js`，而后者又静态依赖
 * `./draft-build.js`；后者由同轮的另一分区交付。惰性加载把"兄弟模块还没落盘"降级成
 * 一次可读的退出码 2 诊断，而不是让整个命令模块无法加载（那样连参数校验都测不了）。
 *
 * @module commands/volume-outline-draft
 */

import {
  commandResult,
  flag,
  isReportableFailure,
  option,
  parseArgvOrError,
  positional,
  readTextArgv,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage, NovelError } from '../lib/errors.js'
import { jsonDumps, parseJson } from '../lib/json.js'
import { resolveStoryBible } from '../lib/paths.js'

/** 领域层模块路径（相对 `src/commands/`）。 */
const DRAFT_PARTS_MODULE = '../story-bible/draft-parts/index.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `volume_outline_draft.py` 生成的原文。 */
const PROG = 'volume_outline_draft.py'
const USAGE = [
  'usage: volume_outline_draft.py [-h] [--volume-id VOLUME_ID]',
  '                               [--subphase {P6a,P6b,P6c,P6d}]',
  '                               [--unit-number UNIT_NUMBER]',
  '                               [--chapter-number CHAPTER_NUMBER]',
  '                               [--granularity {unit,chapter}]',
  '                               [--chapter-batch CHAPTER_BATCH]',
  '                               [--preset PRESET] [--answers-json ANSWERS_JSON]',
  '                               [--confirm CONFIRM] [--json]',
  '                               root',
].join('\n')

/** 参数声明，顺序即源实现 `add_argument` 的顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume-id', { default: 'volume-01' }),
  option('--subphase', { default: 'P6a', choices: ['P6a', 'P6b', 'P6c', 'P6d'] }),
  option('--unit-number', { default: null, type: 'int' }),
  option('--chapter-number', { default: null, type: 'int' }),
  option('--granularity', { default: 'unit', choices: ['unit', 'chapter'] }),
  option('--chapter-batch', {
    default: 1,
    type: 'int',
    help: 'P6c 章节粒度下一次产出连续 N 章的草案（默认 1）；作者一轮确认整批，不必每章问一次',
  }),
  option('--preset', {
    default: null,
    help: '酒馆预设文件名或主干名（默认尝试 story-bible/presets 与技能内置目录的 default.json）',
  }),
  option('--answers-json', { default: null, help: '作者确认答案 JSON；与 --confirm 一起只输出 pending 变更计划' }),
  option('--confirm', { default: null, help: '草案 plan_digest 的精确确认值' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 惰性加载草案领域层（记忆化）。
 *
 * @returns {Promise<object>} `../story-bible/draft-parts/index.js` 的命名空间。
 * @throws {NovelError} 模块尚未落盘或无法加载时；`code` 为 `COMMAND_DEPENDENCY_MISSING`。
 */
let draftPartsPromise = null
export async function loadDraftParts() {
  if (draftPartsPromise === null) {
    draftPartsPromise = import(DRAFT_PARTS_MODULE).catch((error) => {
      draftPartsPromise = null
      const cause = error instanceof Error ? error.message : String(error)
      throw new NovelError(
        'COMMAND_DEPENDENCY_MISSING',
        `依赖的领域模块尚未就绪：${DRAFT_PARTS_MODULE}（${cause}）`,
        { module: DRAFT_PARTS_MODULE, cause },
      )
    })
  }
  return draftPartsPromise
}

/**
 * 渲染草案包的文本摘要（对应源实现的 `_print_draft_summary`；字段在顶层）。
 *
 * @param {Record<string, any>} packet - 草案包。
 * @returns {string} 摘要文本（含原有换行）。
 */
export function printDraftSummary(packet) {
  let stdout = `卷纲草案：${packet.volume_id} / ${packet.subphase} / ${packet.status}\n`
  if (packet.preset_prompt?.enabled) {
    const presetPrompt = packet.preset_prompt
    stdout += `预设：${presetPrompt.preset_name}（顺序块 ${presetPrompt.order_id}）`
      + ' — 创作前把 system_prefix 置于系统提示最前\n'
  }
  for (const question of packet.review_questions) stdout += `- ${question.question}\n`
  for (const reason of packet.blocking_reasons) stdout += `BLOCKED: ${reason}\n`
  return stdout
}

/**
 * Python `str(value)` 的等价文本（f-string 里的取值回显）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python `mapping.get(key, "")` 的等价物：只有**键不存在**时才用空串；
 * 键存在而值为 `None` 时照 Python 渲染成 `"None"`。
 * @param {Record<string, unknown>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {string} 文本。
 */
function optionalText(mapping, key) {
  const value = mapping[key]
  return value === undefined ? '' : pyText(value)
}

/**
 * 渲染 pending 变更计划的文本摘要（对应源实现的 `_print_change_plan_summary`）。
 *
 * 结构与草案包**不同**：子阶段字段在 `scope`、状态在 `approval`。
 * 此前文本分支沿用草案包的顶层字段，确认成功后立刻 `KeyError: 'volume_id'`；
 * `--json` 分支直接序列化整个对象，所以只有文本分支崩。移植版按源实现**修正后**的
 * 写法取字段（`scope` / `approval`）。
 *
 * @param {Record<string, any>} plan - pending 变更计划。
 * @returns {string} 摘要文本（含原有换行）。
 */
export function printChangePlanSummary(plan) {
  const scope = plan.scope
  const approval = plan.approval
  let stdout = `变更计划：${scope.kind} / ${optionalText(scope, 'volume_id')} / `
    + `${optionalText(scope, 'subphase')} / 审批 ${approval.status}\n`
  stdout += `确认摘要：${plan.plan_digest}\n`
  stdout += '写集：\n'
  for (const path of plan.write_set) stdout += `- ${path}\n`
  stdout += '变更项：\n'
  for (const item of plan.change_set) stdout += `- ${item.operation} → ${optionalText(item, 'path')}\n`
  for (const command of plan.validation) stdout += `VALIDATE: ${command}\n`
  // 输出修复不改变语义：这仍然**只是**计划，本脚本从不写入 Story Bible。
  stdout += '这是 pending 变更计划，尚未执行写入；执行由变更管理流程在作者授权后进行。\n'
  return stdout
}

/**
 * 生成 P6 卷纲子阶段的只读草案包（或在给出答案与确认值时产出 pending 变更计划）。
 *
 * **只读**：草案包本身不创建、修改或删除任何文件；`--answers-json` + `--confirm`
 * 分支也只产出计划，不执行写入。
 *
 * `draftPacket` 与 `changePlan` 是两种结构，绝不用同一个变量表示。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（`cwd` 用于解析相对路径）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是变更计划（`--answers-json` + `--confirm` 分支）或草案包。
 * @throws {TypeError|RangeError} 编程错误会原样上抛，不伪装成输入错误。
 */
export async function runVolumeOutlineDraft(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const storyBible = resolveStoryBible(resolveArgvPath(values.root, io))
  const volumeId = String(values['volume-id'])
  const subphase = String(values.subphase)
  const granularity = String(values.granularity)
  const unitNumber = values['unit-number'] === null || values['unit-number'] === undefined
    ? null
    : Number(values['unit-number'])
  const chapterNumber = values['chapter-number'] === null || values['chapter-number'] === undefined
    ? null
    : Number(values['chapter-number'])
  const chapterBatch = Number(values['chapter-batch'])
  const preset = values.preset === null || values.preset === undefined ? null : String(values.preset)
  const asJson = values['as-json'] === true
  // Python 里 `args.answers_json` 是 `Path`，只要给了参数就是真值（`Path("")` 也是）；
  // `args.confirm` 是字符串，空串为假。这里按同一口径判定"是否提供"。
  const answersProvided = values['answers-json'] !== null && values['answers-json'] !== undefined
  const confirmProvided = values.confirm !== null && values.confirm !== undefined && String(values.confirm) !== ''

  let layer
  try {
    layer = await loadDraftParts()
  } catch (error) {
    const message = `VOLUME_DRAFT_INVALID: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  /** @type {Record<string, unknown>|null} */
  let draftPacket = null
  /** @type {Record<string, unknown>|null} */
  let changePlan = null
  try {
    draftPacket = layer.buildDraft(storyBible, volumeId, subphase, unitNumber, granularity, chapterNumber, {
      preset,
      chapter_batch: chapterBatch,
    })
    if (answersProvided || confirmProvided) {
      if (!answersProvided || !confirmProvided) {
        throw new layer.DraftConfirmationError('--answers-json 与 --confirm 必须同时提供')
      }
      const answersPath = resolveArgvPath(values['answers-json'], io)
      const answers = parseJson(readTextArgv(answersPath, io)).value
      changePlan = layer.buildChangePlan(draftPacket, answers, String(values.confirm))
    }
  } catch (error) {
    // 源实现接住 `(ValueError, OSError, UnicodeError, json.JSONDecodeError)`。
    // `JsonSyntaxError` 继承 `SyntaxError`，而 `isReportableFailure` 刻意把 `SyntaxError`
    // 归为"编程错误"，所以这里显式把它并回可报告集合——否则 `--answers-json` 里的坏 JSON
    // 会冒泡，而源实现会把它渲染成 `VOLUME_DRAFT_INVALID: ...` 并退出 2。
    if (!isReportableFailure(error) && !(error instanceof SyntaxError)) throw error
    const message = `VOLUME_DRAFT_INVALID: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const payload = changePlan !== null ? changePlan : draftPacket
  if (asJson) {
    // Python `print(json.dumps(value, ensure_ascii=False, indent=2))`：**不排序键**，
    // 插入顺序本身就是可被逐字比对的一部分。
    return commandResult({
      exitCode: 0,
      stdout: jsonDumps(payload, { indent: '  ', trailingNewline: true }),
      data: payload,
    })
  }
  const stdout = changePlan !== null
    ? printChangePlanSummary(changePlan)
    : printDraftSummary(draftPacket)
  return commandResult({ exitCode: 0, stdout, data: payload })
}