/**
 * 规划确定性的 Story Bible 迁移（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/plan_migration.py`。
 * 规划逻辑在 `../story-bible/migration.js`；本模块只做参数校验与输出组装。
 *
 * 退出码与 `safe_build_plan` 的第二个返回值一致：
 * 2 = 计划里出现 `ROOT_MISSING`；1 = 计划有其它问题；0 = 计划无结构冲突。
 *
 * 注意：源实现**不**对 root 调 `resolve_story_bible`——它规划的是"把旧文件搬进
 * `<root>/<story-bible>/`"，参数就是项目根。这里照抄。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/plan-migration
 */

import {
  commandDependency,
  commandResult,
  dependencyFailure,
  emitJson,
  flag,
  option,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `plan_migration.py` 生成的原文。 */
const PROG = 'plan_migration.py'
const USAGE = 'usage: plan_migration.py [-h] [--story-bible STORY_BIBLE] [--json] root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--story-bible', { default: 'story-bible', help: '目标 Story Bible 目录名' }),
  flag('--json', { name: 'as-json', help: '输出 JSON' }),
]

/**
 * 规划迁移。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{plan, exitCode}`。
 */
export async function runPlanMigration(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveArgvPath(parsed.values.root, io)
  const storyBible = String(parsed.values['story-bible'])
  const asJson = parsed.values['as-json'] === true
  let plan
  let exitCode
  try {
    const domain = await commandDependency('../story-bible/migration.js')
    ;[plan, exitCode] = domain.safeBuildPlan(root, storyBible)
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'MIGRATION_PLAN_INVALID', asJson }))
  }

  if (asJson) {
    return commandResult({ exitCode, stdout: emitJson(plan), data: { plan, exitCode } })
  }
  let stdout = `迁移计划：${plan.files.length} 个候选来源\n`
  stdout += `计划摘要：${plan.plan_digest}\n`
  for (const item of plan.files) {
    const markers = []
    if (item.empty) markers.push('空文件')
    if (item.target_exists) markers.push('目标已存在')
    const suffix = markers.length > 0 ? ` [${markers.join('、')}]` : ''
    stdout += `- ${item.source} -> ${item.target} (${item.size} bytes)${suffix}\n`
  }
  if (plan.issues.length > 0) {
    for (const item of plan.issues) {
      stdout += `${item.code} ${item.path}: ${item.message}\n`
    }
    stdout += `不可安全执行（${plan.issues.length} 个问题）\n`
  } else {
    stdout += '计划无结构冲突；执行前仍需作者确认摘要\n'
  }
  return commandResult({ exitCode, stdout, data: { plan, exitCode } })
}
