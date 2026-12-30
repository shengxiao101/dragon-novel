/**
 * 审计单卷卷纲、分卷角色状态和全部章节卡。
 *
 * 源实现：`novel-setting-skill/scripts/audit_volume.py`。
 * 审计逻辑在 `../story-bible/volume-audit.js`；本模块只做参数校验与输出组装。
 *
 * 退出码：0 = `passed`；1 = 有阻塞问题。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/audit-volume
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

/** 命令名与 usage：两者都是 argparse 为源脚本 `audit_volume.py` 生成的原文。 */
const PROG = 'audit_volume.py'
const USAGE = 'usage: audit_volume.py [-h] [--volume-id VOLUME_ID] [--json] root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume-id', { default: 'volume-01' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 拼出与源实现等价的选项对象。
 * @param {Record<string, unknown>} values - 解析结果。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入点。
 * @returns {{root: string, volumeId: string, asJson: boolean}} 选项。
 */
function buildOptions(values, io = {}) {
  return {
    root: resolveStoryBible(resolveArgvPath(values.root, io)),
    volumeId: String(values['volume-id']),
    asJson: values['as-json'] === true,
  }
}

/**
 * 跑单卷卷纲审计。
 *
 * 注意：源实现固定传 `require_chapters=True`，这里照抄，不暴露成参数。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `auditVolume` 的原始返回对象。
 */
export async function runAuditVolume(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const options = buildOptions(parsed.values, io)
  let result
  try {
    const domain = await commandDependency('../story-bible/volume-audit.js')
    result = domain.auditVolume(options.root, options.volumeId, { require_chapters: true })
  } catch (error) {
    return commandResult(dependencyFailure(error, { prefix: 'AUDIT_VOLUME_UNAVAILABLE', asJson: options.asJson }))
  }
  const exitCode = result.passed ? 0 : 1

  if (options.asJson) {
    return commandResult({ exitCode, stdout: emitJson(result), data: result })
  }
  let stdout = `卷纲审计：${result.volume_id} / ${result.passed ? '通过' : '未通过'}\n`
  for (const item of result.issues) {
    stdout += `${item.code} [${item.level}]: ${item.message}\n`
  }
  stdout += `${result.repair_loop}\n`
  return commandResult({ exitCode, stdout, data: result })
}
