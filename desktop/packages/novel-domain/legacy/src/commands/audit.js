/**
 * 统一审计入口：结构层 + 叙事层 + 卷层，一次跑完并给出可比较的报告。
 *
 * 只读：不写入 Story Bible，也不产出报告文件（需要留档时把输出重定向或另存）。
 *
 *     node -e "import('./src/commands/audit.js').then(m => m.runAudit(['.', '--json']))"
 *
 * 退出码：0 = 未达到 `--fail-on` 阈值；1 = 达到阈值；2 = 输入不可用（参数/根目录/编码）。
 *
 * 源实现：`novel-setting-skill/scripts/audit.py`（`main(argv) -> int`）。
 * 本模块只做参数校验、输出组装与错误码映射；审计逻辑在
 * `../story-bible/audit-report.js`。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的
 * stdout/stderr 本来就是 UTF-8，返回的 `stdout` 字符串始终是 UTF-8。
 *
 * @module commands/audit
 */

import {
  appendOption,
  commandDependency,
  commandResult,
  emitJson,
  flag,
  isReportableFailure,
  option,
  parseArgvOrError,
  positional,
  readJsonArgv,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'
import { resolveStoryBible } from '../lib/paths.js'

/**
 * `--layers` 的候选层，与 `../story-bible/audit-report.js` 的 `AUDIT_LAYERS` 同源。
 * 这里保留一份只为在解析参数时就能给出帮助文本，不参与任何判定。
 * @type {readonly string[]}
 */
const AUDIT_LAYERS = Object.freeze(['structure', 'narrative', 'volume', 'contract'])

/**
 * `--fail-on` 的候选阈值，与 `../story-bible/audit-report.js` 的 `FAIL_ON_CHOICES` 同源。
 * @type {readonly string[]}
 */
const FAIL_ON_CHOICES = Object.freeze(['error', 'warning', 'advisory', 'info', 'none'])

/** 命令名与 usage：两者都是 argparse 为源脚本 `audit.py` 生成的原文。 */
const PROG = 'audit.py'
const USAGE = [
  'usage: audit.py [-h] [--volume-id VOLUME_ID] [--layers LAYERS]',
  '                [--fail-on {error,warning,advisory,info,none}]',
  '                [--baseline BASELINE] [--json]',
  '                root',
].join('\n')

/** 参数声明，顺序即 `_parse()` 里的 `add_argument` 顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume-id', { default: 'volume-01', help: '卷层审计的目标卷（默认 volume-01）' }),
  appendOption('--layers', { help: '只跑指定层，逗号分隔：' + AUDIT_LAYERS.join('、') }),
  option('--fail-on', {
    default: 'error',
    choices: [...FAIL_ON_CHOICES],
    help: '放行阈值：达到或高于该级别即判定未通过（默认 error）',
  }),
  option('--baseline', { default: null, help: '上次审计报告 JSON；给出时额外输出新增/已修复/未变三组' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 拼出与源实现 `_parse()` 等价的参数对象。
 *
 * `--layers` 的处理逐句照抄源实现：缺省是 `None`，给了值才按逗号切分并丢掉空段
 * （所以 `--layers ","` 得到空元组；空元组在源实现里是 truthy，因此会走到
 * `build_report` 的"未知层"分支——这里保持同样行为，不"顺手"改成等价于缺省）。
 *
 * @param {Record<string, unknown>} values - `parseCommandArgs` 的结果。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入点。
 * @returns {{root: string, volumeId: string, layers: string[]|null, failOn: string, baseline: string|null, asJson: boolean}} 选项。
 */
function buildOptions(values, io = {}) {
  const layersRaw = values.layers
  const hasLayers = Array.isArray(layersRaw) && layersRaw.length > 0
  const layers = hasLayers
    ? String(layersRaw[layersRaw.length - 1]).split(',').map((part) => part.trim()).filter((part) => part !== '')
    : null
  return {
    root: resolveStoryBible(resolveArgvPath(values.root, io)),
    volumeId: String(values['volume-id']),
    layers,
    failOn: String(values['fail-on']),
    baseline: values.baseline === null || values.baseline === undefined
      ? null
      : resolveArgvPath(values.baseline, io),
    asJson: values['as-json'] === true,
  }
}

/**
 * 跑统一审计。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 在非 JSON 模式是 `{report, diff}`，在 `--json` 模式是与 `stdout` 同源的载荷。
 * @throws {TypeError|RangeError} 编程错误（不是可报告的输入错误）会原样抛出。
 */
export async function runAudit(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const options = buildOptions(parsed.values, io)

  let domain
  let report
  try {
    domain = await commandDependency('../story-bible/audit-report.js')
    // `buildReport` 解构的是 camelCase（`{ volumeId, layers, failOn }`）。移植前这里
    // 传的是 snake_case（`volume_id` / `fail_on`），两个键名对不上于是被静默丢弃：
    // `--volume-id volume-02` 仍然审 volume-01，`--fail-on none` 仍然按 error 放行，
    // 而报告里的 `fail_on` 字段会回显默认值 error，让"参数被丢掉"看起来像"参数生效"。
    report = domain.buildReport(options.root, {
      volumeId: options.volumeId,
      layers: options.layers,
      failOn: options.failOn,
    })
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `AUDIT_INVALID: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const findings = Array.isArray(report.findings) ? report.findings : []
  if (findings.some((item) => item && item.code === 'ROOT_MISSING')) {
    const message = `AUDIT_INVALID: story-bible 目录不存在：${options.root}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  let diff = null
  if (options.baseline !== null) {
    let baseline
    try {
      baseline = readJsonArgv(options.baseline, io).value
    } catch (error) {
      const message = `AUDIT_INVALID: 基线报告无法读取：${errorMessage(error)}`
      return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
    }
    diff = domain.compareReports(report, baseline)
  }

  if (options.asJson) {
    const payload = { ...report }
    if (diff !== null) payload.diff = diff
    return commandResult({ exitCode: Number(report.exit_code), stdout: emitJson(payload), data: payload })
  }

  let stdout = `${domain.renderText(report)}\n`
  if (diff !== null) {
    stdout += `与基线比较：新增 ${diff.new.length}｜已修复 ${diff.fixed.length}｜未变 ${diff.unchanged.length}\n`
    for (const item of diff.new) {
      stdout += `  新增 ${item.code} [${item.level}] ${item.locator}\n`
    }
    for (const item of diff.fixed) {
      stdout += `  已修复 ${item.code} ${item.locator}\n`
    }
  }
  return commandResult({ exitCode: Number(report.exit_code), stdout, data: { report, diff } })
}
