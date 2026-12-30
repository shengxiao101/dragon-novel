/**
 * 副卡兼容调整：主卡角色与世界观齐备后，把酒馆导入的副卡改成与主卡兼容。
 *
 * 只读计划（默认）：列出主卡权威对象、每张副卡的冲突信号与必须做的调整；
 * 作者确认后带 `--answers-json` 与 `--confirm` 输出 pending 变更计划。
 * 本脚本自身**从不写入** Story Bible。
 *
 *     node -e "import('./src/commands/sync-secondary-cards.js').then(m => m.runSyncSecondaryCards(['.', '--json']))"
 *
 * `答案.json` 形如：
 *
 *     {"cards": {"CHAR-林澈": {"action": "adjusted", "notes": "把剑谱体系改写到本作灵力规则下",
 *                              "adjusted_at": "2026-09-11"}}}
 *
 * 退出码：0 = 计划可评审（`status` 不是 `blocked`）或已产出变更计划；1 = `status` 是 `blocked`；
 * 2 = 输入不可用（参数错误、`--answers-json`/`--confirm` 未成对、答案不可读或不符合契约）。
 *
 * 源实现：`novel-setting-skill/scripts/sync_secondary_cards.py`（`main(argv) -> int`）。
 * 本模块只做参数校验与输出组装；兼容计划逻辑在 `../story-bible/secondary-cards.js`。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8。
 *
 * @module commands/sync-secondary-cards
 */

import { basename } from 'node:path'

import {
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
import { resolveStoryBible } from '../lib/paths.js'
import { completedPhases, readProgress } from '../story-bible/p-phases.js'
import { buildChangePlan, buildCompatPlan, compatPlanDigest } from '../story-bible/secondary-cards.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `sync_secondary_cards.py` 生成的原文。 */
const PROG = 'sync_secondary_cards.py'
const USAGE = [
  'usage: sync_secondary_cards.py [-h] [--answers-json ANSWERS_JSON]',
  '                               [--confirm CONFIRM] [--json]',
  '                               root',
].join('\n')

/** 参数声明，顺序即源实现的 `add_argument` 顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--answers-json', {
    default: null,
    help: '作者确认答案 JSON；与 --confirm 一起只输出 pending 变更计划',
  }),
  option('--confirm', { default: null, help: '兼容计划的精确 plan_digest' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 只读兼容计划报表（源实现默认分支的逐行移植，含结尾换行）。
 * @param {Record<string, any>} plan - `buildCompatPlan` 的结果。
 * @returns {string} 报表文本。
 */
export function renderCompatPlan(plan) {
  let out = `副卡兼容计划：${plan.status}；主卡 ${plan.primary.count} 个，`
    + `副卡 ${plan.secondary.length} 张\n`
  for (const reason of plan.blocking_reasons) out += `BLOCKED: ${reason}\n`
  for (const item of plan.secondary) {
    out += `- ${item.id}（${item.kind}，${item.path}，兼容状态 ${item.compat_status}）\n`
    for (const conflict of item.conflicts) out += `    · ${conflict}\n`
  }
  if (plan.secondary.length > 0) {
    out += '确认后运行（在项目根目录下）：\n'
    out += '  python novel-setting-skill/scripts/sync_secondary_cards.py . '
      + `--answers-json 答案.json --confirm ${plan.plan_digest}\n`
  }
  return out
}

/**
 * 运行副卡兼容调整命令。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（只用 `cwd` 与 `readText`）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是只读计划或 pending 变更计划（与 `--json` 的 stdout 同源）。
 * @throws {TypeError|RangeError} 编程错误原样抛出。
 */
export async function runSyncSecondaryCards(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const storyBible = resolveStoryBible(resolveArgvPath(values.root, io))
  const answersJson = values['answers-json']
  const confirm = values.confirm
  const asJson = values['as-json'] === true

  const progress = readProgress(storyBible)
  const plan = buildCompatPlan(storyBible, { completed_phases: completedPhases(progress) })
  plan.plan_digest = compatPlanDigest(plan)

  if (answersJson || confirm) {
    if (!answersJson || !confirm) {
      const message = 'SYNC_SECONDARY_INVALID: --answers-json 与 --confirm 必须同时提供'
      return commandResult({
        exitCode: 2,
        stderr: `${message}\n`,
        data: { ok: false, error: message },
      })
    }
    let result
    try {
      const text = readTextArgv(resolveArgvPath(String(answersJson), io), io)
      const answers = parseJsonText(text).value
      result = await buildChangePlan(plan, answers, String(confirm), {
        story_bible_dir: basename(storyBible),
      })
    } catch (error) {
      // 源实现捕的是 `(SecondaryCardError, OSError, UnicodeError, json.JSONDecodeError)`：
      // `JsonSyntaxError` 继承 `SyntaxError`，会被 `isReportableFailure` 判成编程错误而放行，
      // 因此这里必须显式把它算进"输入不可用"。
      if (!(error instanceof SyntaxError) && !isReportableFailure(error)) throw error
      const message = `SYNC_SECONDARY_INVALID: ${errorMessage(error)}`
      return commandResult({
        exitCode: 2,
        stderr: `${message}\n`,
        data: { ok: false, error: message },
      })
    }
    if (asJson) {
      return commandResult({ exitCode: 0, stdout: emitJson(result), data: result })
    }
    let stdout = `副卡兼容变更计划：${result.change_set.length} 条变更项，`
      + `摘要 ${result.plan_digest}\n`
    for (const item of result.write_set) stdout += `- ${item}\n`
    return commandResult({ exitCode: 0, stdout, data: result })
  }

  const exitCode = plan.status === 'blocked' ? 1 : 0
  if (asJson) {
    return commandResult({ exitCode, stdout: emitJson(plan), data: plan })
  }
  const stdout = renderCompatPlan(plan)
  return commandResult({ exitCode, stdout, data: plan })
}