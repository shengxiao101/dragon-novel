/**
 * 执行已批准的迁移（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/apply_migration.py`。
 * 执行逻辑在 `../story-bible/migration.js`；本模块只做参数校验、输出组装与错误码映射。
 *
 * 退出码：0 = 成功（`apply_plan` 返回即成功，即使只是 dry-run 的 `--execute` 缺省）；
 * 2 = `MigrationError` / OSError。
 *
 * 源实现的 `--confirm` 是 `required=True`：缺它就由 argparse 报
 * `the following arguments are required: --confirm` 并退出 2，这里同样处理。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/apply-migration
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
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `apply_migration.py` 生成的原文。 */
const PROG = 'apply_migration.py'
const USAGE = 'usage: apply_migration.py [-h] [--execute] --confirm CONFIRM plan'

/** 参数声明。 */
const SPECS = [
  positional('plan', { help: '迁移计划 JSON' }),
  flag('--execute', { help: '确认执行写入' }),
  option('--confirm', { required: true, help: '迁移计划摘要' }),
]

/**
 * 执行迁移。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `applyPlan` 的返回对象。
 */
export async function runApplyMigration(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const planPath = resolveArgvPath(parsed.values.plan, io)
  const confirm = String(parsed.values.confirm)
  const execute = parsed.values.execute === true

  let result
  try {
    const domain = await commandDependency('../story-bible/migration.js')
    result = domain.applyPlan(planPath, confirm, execute)
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `MIGRATION_BLOCKED: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }
  return commandResult({ exitCode: 0, stdout: emitJson(result), data: result })
}
