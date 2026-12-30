/**
 * 初始化空 Story Bible（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/bootstrap_story_bible.py`。
 * 初始化逻辑在 `../story-bible/bootstrap.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：2 = `BootstrapError` / OSError，或 `--plan` 结果里出现 `ROOT_MISSING`；
 * 1 = `--plan` 结果里有其它问题；0 = 其余情况。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/bootstrap-story-bible
 */

import {
  commandDependency,
  commandResult,
  emitJson,
  flag,
  isReportableFailure,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `bootstrap_story_bible.py` 生成的原文。 */
const PROG = 'bootstrap_story_bible.py'
const USAGE = 'usage: bootstrap_story_bible.py [-h] [--execute] [--plan] [--json] root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（骨架建到 <项目根>/story-bible/）' }),
  flag('--execute', { help: '确认创建初始化文件' }),
  flag('--plan', { help: '只读输出初始化计划' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 初始化 Story Bible，或只输出初始化计划。
 *
 * 源实现里 `--plan` 与 `--execute` 是**两个互不排斥**的开关，且 `--plan` 优先：
 * 给 `--plan` 时永远只读，`--execute` 被忽略。这里照抄，不额外加互斥校验。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `buildPlan` 或 `bootstrap` 的原始返回对象。
 */
export async function runBootstrapStoryBible(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveArgvPath(parsed.values.root, io)
  const asPlan = parsed.values.plan === true
  const asJson = parsed.values['as-json'] === true

  let result
  try {
    const domain = await commandDependency('../story-bible/bootstrap.js')
    result = asPlan ? domain.buildPlan(root) : domain.bootstrap(root, parsed.values.execute === true)
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `BOOTSTRAP_BLOCKED: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  if (asPlan) {
    const issues = Array.isArray(result.issues) ? result.issues : []
    const exitCode = issues.some((item) => item.code === 'ROOT_MISSING') ? 2 : (issues.length > 0 ? 1 : 0)
    const stdout = asJson
      ? emitJson(result)
      : `初始化计划：${result.safe_to_execute ? '可执行' : '已阻止'}（${result.write_set.length} 个文件）\n`
    return commandResult({ exitCode, stdout, data: result })
  }

  const stdout = asJson ? emitJson(result) : `已初始化 Story Bible：${result.created.length} 个文件\n`
  return commandResult({ exitCode: 0, stdout, data: result })
}
