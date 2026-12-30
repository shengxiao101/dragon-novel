/**
 * 校验创新会话 JSON（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/innovation_session.py`。
 * 校验逻辑在 `../story-bible/innovation.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：2 = 会话文件不可读/不可解析；1 = 有问题；0 = 通过。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/innovation-session
 */

import {
  commandDependency,
  commandResult,
  dependencyFailure,
  emitJson,
  flag,
  parseArgvOrError,
  positional,
  readJsonArgv,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `innovation_session.py` 生成的原文。 */
const PROG = 'innovation_session.py'
const USAGE = 'usage: innovation_session.py [-h] [--json] session'

/** 参数声明。 */
const SPECS = [
  positional('session', { help: '创新会话 JSON' }),
  flag('--json', { name: 'as-json', help: '输出机器可读 JSON' }),
]

/**
 * 校验创新会话。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{session, issues}`。
 */
export async function runInnovationSession(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const sessionPath = resolveArgvPath(parsed.values.session, io)
  const asJson = parsed.values['as-json'] === true

  let session
  try {
    session = readJsonArgv(sessionPath, io).value
  } catch (error) {
    const message = `INNOVATION_SESSION_INVALID: 无法读取会话：${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  let issues
  try {
    const domain = await commandDependency('../story-bible/innovation.js')
    issues = domain.validateSession(session)
  } catch (error) {
    return commandResult(dependencyFailure(error, {
      prefix: 'INNOVATION_SESSION_INVALID', asJson,
    }))
  }
  const exitCode = issues.length > 0 ? 1 : 0
  if (asJson) {
    return commandResult({ exitCode, stdout: emitJson([...issues]), data: { session, issues } })
  }
  let stdout = ''
  if (issues.length > 0) {
    for (const item of issues) {
      stdout += `${item.code} [${item.level}] ${item.path}: ${item.message}\n`
    }
    stdout += `失败（${issues.length} 个问题）\n`
  } else {
    stdout += '通过：创新会话有效\n'
  }
  return commandResult({ exitCode, stdout, data: { session, issues } })
}
