/**
 * 单元章节合订视图：把一个单元的章节卡连排成一份派生物文件，便于一起看节奏。
 *
 * **"只读"在这里有两种含义，不要混用**：
 *
 * - **不改权威数据**——本工具永不写 `story-bible/`（写进去会被拒绝）。这是无条件成立的。
 * - **不写任何文件**——只有 `--stdout` / `--dry-run` 才成立。
 *   **默认行为是落盘**到 `<项目根>/unit/<卷>/<单元号>.md`（与 `story-bible/` 平级）。
 *
 * 它**不是** Story Bible 对象：不参与结构校验、叙事审计与上下文读集，
 * 权威来源始终是 `story-bible/volumes/<卷>/章节/`。手工编辑这个文件会被下次生成覆盖。
 *
 * 源实现：`novel-setting-skill/scripts/show_unit_chapters.py`。
 * 视图逻辑在 `../story-bible/unit-view.js`。
 *
 * 退出码：0 正常；1 有目标被拒绝写入（非本工具产物）；2 输入不可用。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/show-unit-chapters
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

/** `unit_view.VIEW_DIRNAME` 的镜像，只用于参数帮助文本。 */
const VIEW_DIRNAME = 'unit'

/** 命令名与 usage：两者都是 argparse 为源脚本 `show_unit_chapters.py` 生成的原文。 */
const PROG = 'show_unit_chapters.py'
const USAGE = [
  'usage: show_unit_chapters.py [-h] [--volume VOLUME] [--unit UNIT]',
  '                             [--out-dir OUT_DIR] [--force] [--dry-run]',
  '                             [--stdout] [--json]',
  '                             root',
].join('\n')

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume', { default: 'volume-01', help: '卷 ID（默认 volume-01）' }),
  option('--unit', { default: null, type: 'int', help: '单元号；省略则导出该卷内出现过的全部单元' }),
  option('--out-dir', {
    default: null,
    help: `视图输出根目录（默认 <项目根>/${VIEW_DIRNAME}/）`,
  }),
  flag('--force', { help: '覆盖目标处非本工具生成的文件' }),
  flag('--dry-run', { help: '只报告将写入哪里，不落盘' }),
  flag('--stdout', { help: '把合订内容打到标准输出，不落盘' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 把单元号格式化成源实现 `{:02d}` 的等价文本。
 * @param {number} value - 单元号。
 * @returns {string} 至少两位、左侧补零的十进制文本。
 */
function unitLabel(value) {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * `"、".join(...)` 的等价物。
 * @param {string[]} items - 文本片段。
 * @returns {string} 用顿号连接的结果；空数组返回空串。
 */
function joinIdeographic(items) {
  return items.join('、')
}

/**
 * 生成单元章节合订视图（或用 `--stdout` / `--dry-run` 只输出）。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{view, result}`；`result` 在 `--stdout` 分支为 `null`。
 */
export async function runShowUnitChapters(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const volume = String(values.volume)
  const unit = values.unit === null || values.unit === undefined ? null : Number(values.unit)
  const outDir = values['out-dir'] === null || values['out-dir'] === undefined
    ? null
    : resolveArgvPath(values['out-dir'], io)
  const force = values.force === true
  const dryRun = values['dry-run'] === true
  const toStdout = values.stdout === true
  const asJson = values['as-json'] === true

  const storyBible = resolveStoryBible(resolveArgvPath(values.root, io))
  const projectRoot = resolveArgvPath('..', { cwd: storyBible })

  if (unit !== null && unit < 1) {
    const message = `UNIT_VIEW_INVALID: --unit 必须是正整数（收到 ${unit}）`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  let domain
  let view
  try {
    domain = await commandDependency('../story-bible/unit-view.js')
    view = domain.buildView(storyBible, { volume, unit_number: unit })
  } catch (error) {
    const message = `UNIT_VIEW_INVALID: ${errorMessage(error)}`
    if (!isReportableFailure(error)) throw error
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  if (view.units.length === 0) {
    if (asJson) {
      return commandResult({ exitCode: 0, stdout: emitJson(view), data: { view, result: null } })
    }
    let stdout = ''
    if (view.unit_missing) {
      const known = joinIdeographic(view.known_units.map((value) => unitLabel(value))) || '（无）'
      stdout += `volumes/${volume}/ 下没有单元 ${unitLabel(unit)}（既无单元卡也无章节卡），`
        + `未写出任何文件。已有单元：${known}\n`
    } else if (view.volume_missing) {
      const existing = joinIdeographic(view.available_volumes) || '（无）'
      stdout += `卷 volumes/${volume}/ 不存在，无可导出的章节卡。现有卷：${existing}\n`
    } else {
      stdout += `volumes/${volume}/ 下还没有单元卡或章节卡，无可导出内容。\n`
    }
    return commandResult({ exitCode: 0, stdout, data: { view, result: null } })
  }

  if (toStdout) {
    let stdout = ''
    for (const unitView of view.units) {
      stdout += domain.renderView({ ...view, ...unitView, digest: unitView.digest })
    }
    return commandResult({ exitCode: 0, stdout, data: { view, result: null } })
  }

  let result
  try {
    result = domain.writeView(storyBible, view, {
      project_root: projectRoot,
      out_dir: outDir,
      force,
      dry_run: dryRun,
    })
  } catch (error) {
    const message = `UNIT_VIEW_INVALID: ${errorMessage(error)}`
    if (!isReportableFailure(error)) throw error
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const exitCode = result.refused.length > 0 ? 1 : 0
  if (asJson) {
    const payload = {
      ...result,
      units: view.units.map((item) => ({
        unit: item.unit,
        chapter_count: item.chapter_count,
        missing: item.missing,
        digest: item.digest,
      })),
    }
    return commandResult({ exitCode, stdout: emitJson(payload), data: { view, result } })
  }
  const verb = result.dry_run ? '将写入' : '已写入'
  let stdout = ''
  for (const path of result.written) stdout += `${verb}：${path}\n`
  for (const path of result.skipped) stdout += `跳过（内容一致）：${path}\n`
  for (const path of result.refused) stdout += `拒绝覆盖（非本工具生成的视图，加 --force 才覆盖）：${path}\n`
  for (const unitView of view.units) {
    const note = unitView.missing.length === 0
      ? '无缺号'
      : '缺号 ' + joinIdeographic(unitView.missing.map((value) => unitLabel(value)))
    stdout += `单元 ${unitLabel(unitView.unit)}：${unitView.chapter_count} 章（${note}）`
      + `｜confirmed ${unitView.confirmed} ／ draft ${unitView.draft}\n`
  }
  stdout += `输出目录：${result.out_dir}/（只读派生物，权威来源仍是 story-bible/volumes/${volume}/章节/）\n`
  return commandResult({ exitCode, stdout, data: { view, result } })
}
