/**
 * Story Bible 结构校验入口（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/validate_story_bible.py`。
 * 校验逻辑在 `../story-bible/validation.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：2 = 有 `ROOT_MISSING`；1 = 有其它问题；0 = 通过。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/validate-story-bible
 */

import {
  commandDependency,
  commandResult,
  dependencyFailure,
  emitJson,
  flag,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'
import { resolveStoryBible } from '../lib/paths.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `validate_story_bible.py` 生成的原文。 */
const PROG = 'validate_story_bible.py'
const USAGE = 'usage: validate_story_bible.py [-h] [--json] root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  flag('--json', { name: 'as-json', help: '输出机器可读 JSON' }),
]

/**
 * 跑结构校验。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{root, issues}`；`--json` 模式下 `stdout` 就是问题数组的 JSON。
 */
export async function runValidateStoryBible(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveStoryBible(resolveArgvPath(parsed.values.root, io))
  const asJson = parsed.values['as-json'] === true
  let issues
  try {
    const domain = await commandDependency('../story-bible/validation.js')
    issues = domain.validate(root)
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'VALIDATE_UNAVAILABLE', asJson }))
  }
  const exitCode = issues.some((item) => item.code === 'ROOT_MISSING') ? 2 : (issues.length > 0 ? 1 : 0)

  if (asJson) {
    return commandResult({ exitCode, stdout: emitJson([...issues]), data: { root, issues } })
  }
  let stdout = ''
  if (issues.length > 0) {
    for (const item of issues) {
      stdout += `${item.code} [${item.level}] ${item.path}: ${item.message}\n`
    }
    stdout += `失败（${issues.length} 个问题）\n`
  } else {
    stdout += '通过：story-bible 结构有效\n'
  }
  return commandResult({ exitCode, stdout, data: { root, issues } })
}
