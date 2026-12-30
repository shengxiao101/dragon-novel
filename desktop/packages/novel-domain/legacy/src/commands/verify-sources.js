/**
 * 按来源清单校验归档来源（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/verify_sources.py`。
 * 校验逻辑在 `../story-bible/sources.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：2 = 有 `STORY_BIBLE_MISSING` / `SOURCE_ROOT_MISSING`；1 = 有其它问题；0 = 通过。
 *
 * 关于源实现里 `verify = verify_sources` 这行别名，以及"`sha256` 是刻意转出"的注释：
 * 那是为了让测试能用 `VERIFY.sha256(source)` 属性访问取到它。JS 侧测试直接用
 * `import { sha256 } from '../src/story-bible/sources.js'`，不需要这层别名，
 * 因此本模块不复制它。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/verify-sources
 */

import { join } from 'node:path'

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

/** 命令名与 usage：两者都是 argparse 为源脚本 `verify_sources.py` 生成的原文。 */
const PROG = 'verify_sources.py'
const USAGE = 'usage: verify_sources.py [-h] [--json] story_bible [manifest]'

/** 参数声明。 */
const SPECS = [
  positional('story_bible', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  positional('manifest', { default: null, help: '来源清单 JSON（默认 story-bible/_meta/来源清单.json）' }),
  flag('--json', { name: 'as-json', help: '输出 JSON' }),
]

/** 需要判为"输入不可用"（退出码 2）的两个来源码。 */
const FATAL_CODES = new Set(['STORY_BIBLE_MISSING', 'SOURCE_ROOT_MISSING'])

/**
 * 按来源清单校验归档来源。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{storyBible, manifest, issues}`。
 */
export async function runVerifySources(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const storyBible = resolveStoryBible(resolveArgvPath(parsed.values.story_bible, io))
  const manifest = parsed.values.manifest === null || parsed.values.manifest === undefined
    ? join(storyBible, '_meta', '来源清单.json')
    : resolveArgvPath(parsed.values.manifest, io)
  const asJson = parsed.values['as-json'] === true
  let issues
  try {
    const domain = await commandDependency('../story-bible/sources.js')
    issues = domain.verifySources(storyBible, manifest)
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'VERIFY_SOURCES_UNAVAILABLE', asJson }))
  }
  const exitCode = issues.some((item) => FATAL_CODES.has(item.code)) ? 2 : (issues.length > 0 ? 1 : 0)

  if (asJson) {
    return commandResult({
      exitCode,
      stdout: emitJson([...issues]),
      data: { storyBible, manifest, issues },
    })
  }
  let stdout = ''
  if (issues.length > 0) {
    for (const item of issues) {
      stdout += `${item.code} ${item.path}: ${item.message}\n`
    }
    stdout += `失败（${issues.length} 个问题）\n`
  } else {
    stdout += '通过：所有来源均与清单一致\n'
  }
  return commandResult({ exitCode, stdout, data: { storyBible, manifest, issues } })
}
