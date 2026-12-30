/**
 * 签发本卷**交接记录**（默认只读；`--plan-out` 输出 pending 变更计划）。
 *
 * 交接记录是正式写作的凭据：maker 据此确认目标卷、required 角色对象、作者配置、
 * 立绘证据与审计结论。它由受限执行器写入——本命令只采集证据、校验、产出计划。
 *
 * ```bash
 * python scripts/sign_handoff.py . --volume volume-01 --json          # 只读预览
 * python scripts/sign_handoff.py . --volume volume-01 \
 *     --plan-out 交接计划.json --json                                  # 输出 pending 计划
 * python scripts/apply_story_bible_plan.py . --plan 交接计划.json \
 *     --confirm <plan_digest> --execute                                # 由执行器写入
 * python scripts/sign_handoff.py . --volume volume-01 --verify --json  # 核对当前证据是否已失效
 * ```
 *
 * 签发条件（缺一不可）：结构校验通过、required 角色全部有本卷有效对象、作者配置已确认、
 * required 角色立绘已核验或有明确免生成、契约层审计没有阻塞错误。任何一项缺失时
 * `status` 是 `blocked` 并逐条列出原因——**不会**签发一个"看起来 ready"的记录。
 *
 * 源实现：`novel-setting-skill/scripts/sign_handoff.py`。
 * 领域逻辑在 `../story-bible/handoff.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：0 = 已可签发（或 `--verify` 核验有效）；1 = 证据不全 / 核验无效或缺失；
 * 2 = 参数错误或输入不可用（`HANDOFF_FAILED: …` 写进 stderr）。
 *
 * `--verify` 是接管项目时的**只读核验入口**：它逐字保留 `verifyHandoff` 报告的字段名
 * （`volume` / `present` / `ready` / `issues` / `stale` / `status`）与中文文案，
 * maker 侧的判据依赖这些名字，不得改名或翻译。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/sign-handoff
 */

import { basename, dirname } from 'node:path'

import {
  commandDependency,
  commandResult,
  dependencyFailure,
  emitJson,
  flag,
  isReportableFailure,
  option,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'
import { atomicWriteText } from '../lib/fsx.js'
import { jsonText } from '../lib/json.js'
import { resolveStoryBible } from '../lib/paths.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `sign_handoff.py` 生成的原文（逐字捕获）。 */
const PROG = 'sign_handoff.py'
const USAGE = [
  'usage: sign_handoff.py [-h] --volume VOLUME [--branch BRANCH]',
  '                       [--commit-id COMMIT_ID] [--state-package STATE_PACKAGE]',
  '                       [--allow-planned] [--date CREATED_AT] [--verify]',
  '                       [--plan-out PLAN_OUT] [--approve] [--json]',
  '                       root',
].join('\n')

/**
 * 参数声明。
 *
 * 选项的 `name` 照抄 Python 的 `dest`（`--commit-id` → `commit_id`、`--date` →
 * `created_at`、`--json` → `as_json`），这样 `argparse` 的必填判据与取值键名都不变。
 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume', { required: true, help: '目标卷（如 volume-01）' }),
  option('--branch', { default: null, help: '当前正文分支（写入交接记录）' }),
  option('--commit-id', { name: 'commit_id', default: null, help: '截止提交 ID（写入交接记录）' }),
  option('--state-package', {
    name: 'state_package',
    default: null,
    help: '上一卷的卷末状态包（用于判定 state_basis）',
  }),
  flag('--allow-planned', {
    name: 'allow_planned',
    help: '允许用预规划状态（会标记为 planned-ending，且只作计划）',
  }),
  option('--date', { name: 'created_at', default: null, help: '签发日期（ISO，显式传入以保证可复现）' }),
  flag('--verify', { help: '只读：核对已签发的交接记录是否已因证据变动而失效' }),
  option('--plan-out', { name: 'plan_out', default: null, help: '把 pending 变更计划写到该文件' }),
  flag('--approve', { help: '同时把计划标记为 approved' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * Python `str()` 的等价文本（`None` 渲染成 `None`，布尔渲染成 `True`/`False`）。
 *
 * 报表里有 `payload.get('contract_version')` 这类可能缺失的取值，Python 会打印
 * `None`；照抄这个口径，避免"缺失"被渲染成 `undefined` 或空串。
 *
 * @param {unknown} value - 取值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * `pathlib.Path.as_posix()` 的等价物：把反斜杠换成正斜杠。
 *
 * 只做分隔符替换，不做相对化——源实现打印的是作者传入的 `--plan-out` 原路径。
 *
 * @param {string} value - 路径文本。
 * @returns {string} POSIX 形式。
 */
function toPosix(value) {
  return String(value).split('\\').join('/')
}

/**
 * 渲染默认（非 `--json`）模式的人读报表；对应源实现的 `_print_report`。
 *
 * @param {{payload: Record<string, any>, issues: Array<Record<string, any>>}} result - 签发结果。
 * @returns {string} stdout 文本（含原有换行）。
 */
function printReport(result) {
  const payload = result.payload
  const illustration = payload.illustration || {}
  let stdout = `交接记录：${payload.volume}｜状态 ${payload.status}\n`
  stdout += `- 契约版本：${pyText(payload.contract_version)}\n`
  stdout += `- 状态依据：${pyText(payload.state_basis)}\n`
  stdout += `- 作者配置：revision ${pyText((payload.authoring_policy || {}).revision)}`
    + `｜${String((payload.authoring_policy || {}).digest || '').slice(0, 12)}…\n`
  stdout += `- required 角色：${(payload.required_roles || []).length} 个\n`
  stdout += `- 立绘：required ${(illustration.required || []).length}`
    + `｜已核验 ${(illustration.verified || []).length}`
    + `｜已豁免 ${(illustration.waived || []).length}\n`
  for (const item of result.issues) {
    stdout += `! ${item.code} ${item.path}：${item.message}\n`
  }
  return stdout
}

/**
 * 签发或核验卷交接凭据。
 *
 * 行为要点（与源实现逐条对应）：
 *
 * - `--verify` 走只读核验分支，**不**进入签发；报告 `ready` 为真时退出码 0，否则 1。
 * - 非 `--verify` 时调用 `signHandoff`；它**不写任何文件**，证据不全时 `status: blocked`。
 * - 只有 `result.ok` 且给了 `--plan-out` 时才生成 pending 计划并落盘（先 `mkdir -p` 再写），
 *   `--approve` 额外把计划标成 approved；计划本身仍**不写入** Story Bible。
 *
 * 与源实现的差异（必须知道）：
 *
 * - `--json` 输出用 `jsonText`（键按 UTF-8 码点序）而不是 Python 的插入序；
 *   字段名与取值完全一致，只有键的排列顺序不同。
 * - `--plan-out` 落盘走 `atomicWriteText`（UTF-8 + LF）：Python 的 `Path.write_text`
 *   在 Windows 上按 `os.linesep` 写出 CRLF。内容、缩进与键序完全一致，只有行尾不同
 *   （PORTING.md §3.2 / §9.4 要求文本写入统一 LF）。
 * - 源实现的 `--plan-out` 段落在 `try/except` **之外**，失败会以 traceback 崩掉（退出码 1）；
 *   移植版把它映射成 `HANDOFF_FAILED: …` + 退出码 2，与同一命令的其它输入错误一致。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 在 `--verify` 分支是核验报告；签发分支是 `{...result, plan}`。
 */
export async function runSignHandoff(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const volume = String(values.volume)
  const asJson = values['as-json'] === true
  const storyBible = resolveStoryBible(resolveArgvPath(values.root, io))

  let domain
  try {
    domain = await commandDependency('../story-bible/handoff.js')
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'HANDOFF_FAILED', asJson }))
  }

  // ------------------------------------------------------------------ 核验 //
  if (values.verify === true) {
    let report
    try {
      report = domain.verifyHandoff(storyBible, volume)
    } catch (error) {
      if (!isReportableFailure(error)) throw error
      const message = `HANDOFF_FAILED: ${errorMessage(error)}`
      return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
    }
    const exitCode = report.ready ? 0 : 1
    if (asJson) return commandResult({ exitCode, stdout: emitJson(report), data: report })
    let stdout = `交接记录核对：${volume}｜${report.ready ? '有效' : '无效或缺失'}\n`
    for (const item of report.issues) {
      stdout += `! ${item.code} ${item.path}：${item.message}\n`
    }
    return commandResult({ exitCode, stdout, data: report })
  }

  // ------------------------------------------------------------------ 签发 //
  let result
  try {
    result = domain.signHandoff(storyBible, volume, {
      branch: values.branch ?? null,
      commitId: values.commit_id ?? null,
      statePackage: values.state_package === null || values.state_package === undefined
        ? null
        : resolveArgvPath(values.state_package, io),
      allowPlanned: values.allow_planned === true,
      createdAt: values.created_at ?? null,
    })
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `HANDOFF_FAILED: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const planOut = values.plan_out === null || values.plan_out === undefined
    ? null
    : resolveArgvPath(values.plan_out, io)
  let plan = null
  if (result.ok && planOut !== null) {
    try {
      plan = domain.handoffPlan(result.payload, {
        storyBibleDir: basename(storyBible),
        projectRoot: dirname(storyBible),
      })
      if (values.approve === true) {
        const changePlans = await commandDependency('../story-bible/change-plans.js')
        plan = changePlans.approvePlan(plan, plan.plan_digest, { projectRoot: dirname(storyBible) })
      }
      // 计划落在作者指定的路径上（不在 Story Bible 内），写盘口径与源实现一致：
      // 先建父目录，再写 `json.dumps(..., indent=2, sort_keys=True) + "\n"`。
      atomicWriteText(planOut, jsonText(plan))
    } catch (error) {
      if (!isReportableFailure(error)) throw error
      const message = `HANDOFF_FAILED: ${errorMessage(error)}`
      return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
    }
  }

  const exitCode = result.ok ? 0 : 1
  if (asJson) {
    const payload = { ...result, plan }
    return commandResult({ exitCode, stdout: emitJson(payload), data: payload })
  }
  let stdout = printReport(result)
  if (plan !== null) {
    stdout += `计划已写出：${toPosix(planOut)}（确认摘要 ${plan.plan_digest}）\n`
    stdout += '这是 pending 变更计划，尚未写入；请用 apply_story_bible_plan.py 执行。\n'
  }
  return commandResult({ exitCode, stdout, data: { ...result, plan } })
}