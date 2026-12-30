/**
 * 生成确定性来源清单（保留旧 CLI 语义）。
 *
 * 源实现：`novel-setting-skill/scripts/generate_source_manifest.py`。
 * 清单逻辑在 `../story-bible/sources.js`；本模块只做参数校验、输出组装与错误码映射。
 *
 * 退出码：0 = 生成成功；2 = `ManifestError` 或文件系统错误。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/generate-source-manifest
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
import { resolveStoryBible } from '../lib/paths.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `generate_source_manifest.py` 生成的原文。 */
const PROG = 'generate_source_manifest.py'
const USAGE = [
  'usage: generate_source_manifest.py [-h] [--output OUTPUT] [--force] [--json]',
  '                                   story_bible',
].join('\n')

/** 参数声明。 */
const SPECS = [
  positional('story_bible', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--output', { default: null, help: '输出清单路径' }),
  flag('--force', { help: '允许覆盖已有清单' }),
  flag('--json', { name: 'as-json', help: '输出 JSON 到标准输出' }),
]

/**
 * 生成来源清单，可选落盘。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{manifest, target}`；`target` 为写出的清单路径，没写时为 `null`。
 * @throws {TypeError|RangeError} 编程错误原样抛出；`ManifestError` / `OSError` 映射成 `exitCode: 2`。
 */
export async function runGenerateSourceManifest(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const storyBible = resolveStoryBible(resolveArgvPath(parsed.values.story_bible, io))
  const output = parsed.values.output === null || parsed.values.output === undefined
    ? null
    : resolveArgvPath(parsed.values.output, io)
  const force = parsed.values.force === true
  const asJson = parsed.values['as-json'] === true

  let manifest
  let target = null
  let stdout = ''
  try {
    const domain = await commandDependency('../story-bible/sources.js')
    manifest = domain.generateManifest(storyBible)
    if (output !== null || force) {
      target = domain.writeManifest(storyBible, output, force)
      if (!asJson) stdout += `已生成来源清单：${target}\n`
    }
    if (asJson) stdout = emitJson(manifest)
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `MANIFEST_GENERATION_FAILED: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }
  return commandResult({ exitCode: 0, stdout, data: { manifest, target } })
}
