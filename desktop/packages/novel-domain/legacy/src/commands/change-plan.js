/**
 * 校验 Story Bible 变更计划（保留旧 CLI 语义）。
 *
 * 默认只做**结构**校验（不访问文件系统，保持既有语义）。
 * `--preflight` 额外做**应用前检查**：写集前置条件、来源前置条件与来源快照一次全查——
 * 驱动者写入之前必须跑它。本命令**只读**，从不写入 Story Bible。
 *
 * 源实现：`novel-setting-skill/scripts/change_plan.py`。
 * 校验逻辑在 `../story-bible/change-plans.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：2 = 计划文件不可读/不可解析；1 = 有问题；0 = 通过。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/change-plan
 */

import {
  commandDependency,
  commandResult,
  emitJson,
  flag,
  isReportableFailure,
  option,
  parseArgvOrError,
  positional,
  readJsonArgv,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'

/** `change_plans.PlanError` 对应的稳定码。 */
const PLAN_ERROR = 'PLAN_INVALID'

/** 命令名与 usage：两者都是 argparse 为源脚本 `change_plan.py` 生成的原文。 */
const PROG = 'change_plan.py'
const USAGE = 'usage: change_plan.py [-h] [--json] [--root ROOT] [--preflight] plan'

/** 参数声明。 */
const SPECS = [
  positional('plan', { help: '变更计划 JSON' }),
  flag('--json', { name: 'as-json', help: '输出机器可读 JSON' }),
  option('--root', { default: null, help: '项目根目录；给了才做符号链接/Junction 越界检查（建议给）' }),
  flag('--preflight', {
    help: '做完整应用前检查（结构 + 写集前置条件 + 来源前置条件 + 来源快照）；只读',
  }),
]

/**
 * 渲染 `--preflight` 的人读报表：四个分区各一行，前缀是分区标题。
 * @param {Record<string, unknown>} report - `preflightPlan` 的返回结果。
 * @returns {string} stdout 文本。
 */
function printPreflight(report) {
  const sections = [
    ['结构问题', report.structural_issues],
    ['写集前置条件失配', report.write_preconditions],
    ['来源前置条件失配', report.source_preconditions],
    ['来源集合/正文漂移', report.source_snapshot],
  ]
  let stdout = ''
  for (const [title, items] of sections) {
    for (const item of items ?? []) {
      const detail = item.message || item.reason || ''
      const where = item.path || ''
      const code = item.code || item.kind || ''
      stdout += `${title}｜${code} ${where}: ${detail}\n`
    }
  }
  if (report.root_required) {
    stdout += '缺少 --root：无法核对文件，只做了结构校验；请给出项目根后重跑\n'
  }
  stdout += `应用前检查：${report.ok ? '通过（可以进入写入流程）' : '未通过，不要执行写入'}\n`
  return stdout
}

/**
 * 校验变更计划。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{plan, report, issues}` 中适用的一项。
 */
export async function runChangePlan(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const planPath = resolveArgvPath(parsed.values.plan, io)
  const projectRoot = parsed.values.root === null || parsed.values.root === undefined
    ? null
    : resolveArgvPath(parsed.values.root, io)
  const asJson = parsed.values['as-json'] === true

  let plan
  try {
    plan = readJsonArgv(planPath, io).value
  } catch (error) {
    const message = `PLAN_INVALID: 无法读取变更计划：${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  if (parsed.values.preflight === true) {
    let report
    try {
      const domain = await commandDependency('../story-bible/change-plans.js')
      report = domain.preflightPlan(plan, projectRoot)
    } catch (error) {
      if (!isReportableFailure(error)) throw error
      const message = `${PLAN_ERROR}: ${errorMessage(error)}`
      return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
    }
    return commandResult({
      exitCode: report.ok ? 0 : 1,
      stdout: asJson ? emitJson(report) : printPreflight(report),
      data: report,
    })
  }

  let issues
  try {
    const domain = await commandDependency('../story-bible/change-plans.js')
    issues = domain.validatePlan(plan, { project_root: projectRoot })
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `${PLAN_ERROR}: ${errorMessage(error)}`
    return commandResult({
      exitCode: 2,
      stdout: asJson ? emitJson({ ok: false, error: message, issues: [] }) : '',
      stderr: asJson ? '' : `${message}\n`,
      data: { ok: false, error: message },
    })
  }
  if (asJson) {
    return commandResult({
      exitCode: issues.length > 0 ? 1 : 0,
      stdout: emitJson([...issues]),
      data: { plan, issues },
    })
  }
  let stdout = ''
  if (issues.length > 0) {
    for (const item of issues) {
      stdout += `${item.code} [${item.level}] ${item.path}: ${item.message}\n`
    }
    stdout += `失败（${issues.length} 个问题）\n`
  } else {
    stdout += '通过：变更计划有效\n'
  }
  return commandResult({ exitCode: issues.length > 0 ? 1 : 0, stdout, data: { plan, issues } })
}
