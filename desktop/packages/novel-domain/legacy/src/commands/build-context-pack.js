/**
 * 构建最小 Story Bible 上下文包（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/build_context_pack.py`。
 * 组装逻辑在 `../story-bible/context.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：2 = 结果里出现 `ROOT_MISSING`；1 = 有其它问题；0 = 无问题。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/build-context-pack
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
import { resolveStoryBible } from '../lib/paths.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `build_context_pack.py` 生成的原文。 */
const PROG = 'build_context_pack.py'
const USAGE = [
  'usage: build_context_pack.py [-h] [--target-id TARGET_ID] [--mode MODE]',
  '                             [--json]',
  '                             root',
].join('\n')

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--target-id', { default: null }),
  option('--mode', { default: 'target' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 构建上下文包。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 的 `result` 是 `buildContext` 的原始返回对象。
 */
export async function runBuildContextPack(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const root = resolveStoryBible(resolveArgvPath(parsed.values.root, io))
  const targetId = parsed.values['target-id'] === null || parsed.values['target-id'] === undefined
    ? null
    : String(parsed.values['target-id'])
  const mode = String(parsed.values.mode)
  const asJson = parsed.values['as-json'] === true

  let result
  try {
    const domain = await commandDependency('../story-bible/context.js')
    result = domain.buildContext(root, targetId, mode)
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'CONTEXT_PACK_UNAVAILABLE', asJson }))
  }
  const issues = Array.isArray(result.issues) ? result.issues : []
  const exitCode = issues.some((item) => item.code === 'ROOT_MISSING') ? 2 : (issues.length > 0 ? 1 : 0)

  if (asJson) {
    return commandResult({ exitCode, stdout: emitJson(result), data: { result } })
  }
  let stdout = `上下文包：${result.files.length} 个文件；只读=${result.read_only}\n`
  for (const item of result.files) {
    stdout += `- ${item.id}: ${item.path}\n`
  }
  for (const item of issues) {
    stdout += `${item.code} ${item.path}: ${item.message}\n`
  }
  return commandResult({ exitCode, stdout, data: { result } })
}
