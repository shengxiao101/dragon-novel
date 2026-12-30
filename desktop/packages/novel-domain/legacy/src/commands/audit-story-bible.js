/**
 * 叙事结构审计入口（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/audit_story_bible.py`。
 * 审计逻辑在 `../story-bible/narrative.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：0 = 没有 `ROOT_MISSING`；2 = story-bible 目录不存在（其它发现不退非零，
 * 与源实现一致：`main` 只检查 `ROOT_MISSING`）。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/audit-story-bible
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

/** 命令名与 usage：两者都是 argparse 为源脚本 `audit_story_bible.py` 生成的原文。 */
const PROG = 'audit_story_bible.py'
const USAGE = 'usage: audit_story_bible.py [-h] [--json] root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  flag('--json', { name: 'as-json', help: '输出 JSON' }),
]

/**
 * 拼出与源实现等价的选项对象。
 * @param {Record<string, unknown>} values - 解析结果。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入点。
 * @returns {{root: string, asJson: boolean}} 选项。
 */
function buildOptions(values, io = {}) {
  return {
    root: resolveStoryBible(resolveArgvPath(values.root, io)),
    asJson: values['as-json'] === true,
  }
}

/**
 * 跑叙事结构审计。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 始终是 `{root, issues}`。
 */
export async function runAuditStoryBible(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const options = buildOptions(parsed.values, io)
  let domain
  let issues
  try {
    domain = await commandDependency('../story-bible/narrative.js')
    issues = domain.audit(options.root)
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'AUDIT_INVALID', asJson: options.asJson }))
  }

  if (options.asJson) {
    return commandResult({
      exitCode: exitCodeFor(issues),
      stdout: emitJson([...issues]),
      data: { root: options.root, issues },
    })
  }
  let stdout = ''
  if (issues.length > 0) {
    for (const item of issues) {
      stdout += `${item.code} [${item.level}] ${item.path}: ${item.message}\n`
    }
    stdout += `完成：发现 ${issues.length} 个需人工复核项\n`
  } else {
    stdout += '通过：未发现已编码的叙事结构风险\n'
  }
  return commandResult({ exitCode: exitCodeFor(issues), stdout, data: { root: options.root, issues } })
}

/**
 * 映射退出码：只有 `ROOT_MISSING` 才是"输入不可用"。
 * @param {Array<{code: string}>} issues - 审计发现。
 * @returns {number} 2 或 0。
 */
function exitCodeFor(issues) {
  return issues.some((item) => item.code === 'ROOT_MISSING') ? 2 : 0
}
