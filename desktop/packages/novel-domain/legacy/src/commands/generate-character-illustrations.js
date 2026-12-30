/**
 * 按角色卡生成角色立绘（本地 ComfyUI）。
 *
 * 源实现：`novel-setting-skill/scripts/generate_character_illustrations.py`。
 *
 * 配置在**技能自带**的 `skills/novel-setting/assets/config/ComfyUI.md`；
 * **该文件不存在则不生成立绘**——只读计划会明确报告"未配置"，不回退默认值。
 *
 * 默认**只读**：打印计划（角色、目标文件、prompt、幂等键、动作）。确认后加
 * `--execute` 写入，并更新 `story-bible/_meta/立绘记录.json`。
 *
 * 用法（在项目根目录下运行）::
 *
 *     python novel-setting-skill/scripts/generate_character_illustrations.py . --volume volume-01 --json
 *     python novel-setting-skill/scripts/generate_character_illustrations.py . --volume volume-01 \
 *         --tags tags.json --date 2026-11-01 --execute
 *
 * `tags.json` 形如 `{"CHAR-沈砚": "1boy, black hair, ..."}`——由创作侧的
 * `openai_compatible_adapter` 把卡里的中文「外貌/穿衣」转换成英文 tag 后产出。
 * 不给 `--tags` 时退化为直接用卡里的中文描述，并把 `tag_source` 记进记录。
 *
 * 移植说明：`--json` 输出对应源实现的 `print(json.dumps(v, ensure_ascii=False, indent=2))`，
 * **不排序键**，因此走 `jsonDumps(v, { indent: '  ', trailingNewline: true })`。
 * 内核不读时钟：`--date` 是显式输入，缺省为 `null`（`--execute` 时必填）。
 *
 * @module commands/generate-character-illustrations
 */

import { readFileSync } from 'node:fs'
import { sep } from 'node:path'

import { jsonDumps, parseJson } from '../lib/json.js'
import {
  ComfyUIError,
  HttpComfyUIBackend,
  auditIllustrations,
  executeIllustrationPlan,
  loadConfig,
  planIllustrations,
} from '../story-bible/comfyui.js'
import {
  appendOption, commandResult, flag, option, parseArgvOrError, positional, resolveArgvPath,
} from './cli-run.js'

/** 动作标签（与源实现的 `_ACTION_LABEL` 逐字一致）。 */
const ACTION_LABEL = {
  create: '新建',
  unchanged: '已生成且输入未变 → 幂等跳过',
  changed: '输入已变 → 重新生成',
  foreign: '目标不是本工具生成的图 → 只报告，绝不覆盖',
}

/** 未配置时的缺省配置路径文案。 */
const DEFAULT_CONFIG_LABEL = 'skills/novel-setting/assets/config/ComfyUI.md'

/**
 * `Path.as_posix()` 的等价文本。
 * @param {string} value - 路径。
 * @returns {string} POSIX 形式。
 */
function asPosix(value) {
  return String(value).split(sep).join('/')
}

/**
 * Python 真值判定（`[]` / `{}` / `""` / `0` 都是假）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否为真。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Node errno 码 → Python `OSError` 的 errno。 */
const ERRNO_BY_CODE = Object.freeze({
  EPERM: 1, ENOENT: 2, EACCES: 13, ENOTDIR: 20, EISDIR: 21, EEXIST: 17, EINVAL: 22,
})

/** errno → CPython 的 `os.strerror()` 文本。 */
const STRERROR_BY_ERRNO = Object.freeze({
  1: 'Operation not permitted',
  2: 'No such file or directory',
  13: 'Permission denied',
  17: 'File exists',
  20: 'Not a directory',
  21: 'Is a directory',
  22: 'Invalid argument',
})

/**
 * Python `repr()` 里字符串字面量的转义（只处理路径会出现的两种字符）。
 * @param {string} value - 路径文本。
 * @returns {string} 转义后的字面量。
 */
function pyQuoteBody(value) {
  const escaped = String(value).replace(/\\/g, '\\\\')
  if (escaped.includes("'") && !escaped.includes('"')) return `"${escaped}"`
  return `'${escaped.replace(/'/g, "\\'")}'`
}

/**
 * `str(OSError)` 的等价文本：`[Errno N] <说明>: '<路径>'`。
 *
 * 源实现的错误前缀是 `f"ILLUSTRATION_FAILED: {exc}"`，`exc` 由 Python 运行时生成
 * （不是源码字面量）。这里按同一形状重建；认不出的错误码退化为 Node 的 message。
 *
 * @param {unknown} error - Node 抛出的错误。
 * @param {string} path - 被读取的路径。
 * @returns {string} 文本。
 */
function osErrorText(error, path) {
  const errno = ERRNO_BY_CODE[error?.code]
  if (errno !== undefined) {
    return `[Errno ${errno}] ${STRERROR_BY_ERRNO[errno]}: ${pyQuoteBody(path)}`
  }
  return error instanceof Error ? error.message : String(error)
}

/**
 * 把 JSON 解析失败渲染成 Python `json.JSONDecodeError` 的文本形状。
 * @param {unknown} error - `lib/json.js` 抛出的错误。
 * @param {string} text - 被解析的原文。
 * @returns {string} 文本。
 */
function jsonErrorText(error, text) {
  const source = typeof text === 'string' ? text : ''
  const raw = typeof error?.message === 'string' ? error.message : 'JSON 解析失败'
  const position = Number.isInteger(error?.position)
    ? error.position
    : (() => {
      const match = /at position (\d+)/.exec(raw)
      return match === null ? source.length : Number.parseInt(match[1], 10)
    })()
  const before = source.slice(0, position)
  const line = before.split('\n').length
  const column = position - before.lastIndexOf('\n')
  const reason = raw.replace(/ in JSON at position \d+$/, '')
  return `${reason}: line ${line} column ${column} (char ${position})`
}

/**
 * 读提示词文件，兼容两种形状。
 *
 * - 扁平：`{"CHAR-X": "tag, tag"}`（手写或旧版输出）
 * - 记录：`{"version":1, "entries":[{"character_id":..., "tags":...}]}`
 *   （`export_illustration_tags.py` 的现行输出，带卡摘要以便复用）
 *
 * 只认 `tags` 字段，忽略摘要等元数据——那些是上游复用的依据，与出图无关。
 *
 * @param {string|null} path - 提示词文件路径，`null` 表示不提供。
 * @returns {Record<string, string>} 角色 ID → tag 文本。
 * @throws {ComfyUIError} 形状既不是扁平映射也不是 `entries` 记录时。
 * @throws {Error} 文件读不出来（`OSError` 形状）或 JSON 无法解析（`JSONDecodeError` 形状）时。
 */
function loadTags(path) {
  if (path === null || path === undefined) return {}
  const target = String(path)
  let text
  try {
    text = readFileSync(target, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    throw new ComfyUIError(osErrorText(error, target))
  }
  let payload
  try {
    payload = parseJson(text).value
  } catch (error) {
    throw new ComfyUIError(jsonErrorText(error, text))
  }
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      && Array.isArray(payload.entries)) {
    /** @type {Record<string, string>} */
    const tags = {}
    for (const entry of payload.entries) {
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)
          && typeof entry.character_id === 'string'
          && typeof entry.tags === 'string' && entry.tags.trim() !== '') {
        tags[entry.character_id] = entry.tags
      }
    }
    return tags
  }
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      && Object.entries(payload).every(([key, value]) => typeof key === 'string' && typeof value === 'string')) {
    return { ...payload }
  }
  throw new ComfyUIError('提示词文件必须是 {角色ID: tag} 或 {"entries": [{"character_id","tags"}]} 形状')
}

/**
 * 立绘计划的人类可读报表。
 * @param {Record<string, any>} plan - 计划。
 * @returns {string} 报表文本。
 */
function printPlan(plan) {
  let out = `卷：${plan.volume}\n`
  out += `配置：${plan.config_path ?? null}（状态 ${plan.status ?? null}）\n`
  if (!pyTruthy(plan.configured)) {
    out += `! ${plan.reason ?? null}\n`
    return out
  }
  if (plan.status === 'unavailable') {
    out += `! ${plan.error_code ?? null}：${plan.reason ?? null}\n`
    return out
  }
  if (!pyTruthy(plan.cards)) {
    out += '本卷没有可立绘的角色卡（需要已确认且有外貌/穿衣内容的对象卡）。\n'
  }
  for (const item of plan.cards ?? []) {
    const label = ACTION_LABEL[String(item.action)] ?? String(item.action)
    const target = item.target || '（无可写目标）'
    out += `- ${item.character_id}（${item.name}）→ ${target}  ${label}\n`
    if (pyTruthy(item.key)) {
      out += `    prompt 来源：${item.tag_source}｜seed ${item.seed}｜`
        + `${item.size[0]}x${item.size[1]}｜工作流摘要 ${String(item.key).slice(0, 12)}\n`
    }
  }
  for (const gap of plan.gaps ?? []) {
    out += `! 缺口 ${gap.code}：${gap.character_id || gap.path || null}：${gap.message}\n`
  }
  const roster = plan.roster ?? {}
  if (pyTruthy(roster.missing_required)) {
    out += '! 缺少本卷 required 角色的立绘条目：' + roster.missing_required.join('、') + '\n'
  }
  for (const error of plan.errors ?? []) {
    out += `! ${error.code}：${error.path}：${error.message}\n`
  }
  return out
}

/**
 * 立绘审计报告的人类可读文本。
 * @param {Record<string, any>} report - 审计报告。
 * @returns {string} 报表文本。
 */
function printAudit(report) {
  let out = `立绘审计：${report.volume}（错误 ${report.error_count}／`
    + `警告 ${report.warning_count}）\n`
  for (const item of report.findings) {
    out += `- [${item.level}] ${item.code} ${item.locator}：${item.message}\n`
  }
  out += '未检查：' + report.coverage.not_checked.join('、') + '\n'
  return out
}

/**
 * `--json` 形态的返回值：`print(json.dumps(v, ensure_ascii=False, indent=2))`。
 * @param {unknown} value - 载荷。
 * @param {number} [exitCode] - 退出码。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
function jsonExit(value, exitCode = 0) {
  return commandResult({
    exitCode,
    stdout: jsonDumps(value, { indent: '  ', trailingNewline: true }),
    data: value,
  })
}

/**
 * 判断一个抛出的值属于源实现 `except (ComfyUIError, OSError, json.JSONDecodeError)` 的集合。
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} 是否按"立绘失败"报告。
 */
function isIllustrationFailure(error) {
  if (error instanceof ComfyUIError) return true
  if (!(error instanceof Error)) return false
  return typeof error.code === 'string' || error.name === 'JsonSyntaxError'
}

/** 命令名与 usage：两者都是 argparse 为源脚本生成的原文。 */
const PROG = 'generate_character_illustrations.py'
const USAGE = 'usage: generate_character_illustrations.py [-h] --volume VOLUME [--tags TAGS]\n'
  + '                                           [--config CONFIG]\n'
  + '                                           [--date GENERATED_AT] [--execute]\n'
  + '                                           [--require-config]\n'
  + '                                           [--require-role REQUIRE_ROLE]\n'
  + '                                           [--audit] [--json]\n'
  + '                                           root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume', { required: true, help: '卷目录 token，须与 P6 卷计划一致（如 volume-01）' }),
  option('--tags', { default: null, help: '角色 ID → 英文 tag 的 JSON 文件' }),
  option('--config', { default: null, help: '覆盖配置路径（默认用技能自带的那份）' }),
  option('--date', { name: 'generated_at', default: null, help: '生成记录的日期（ISO）；--execute 时必填，内核不读时钟' }),
  flag('--execute', { help: '执行生成与写入（缺省只输出计划）' }),
  flag('--require-config', { help: '未配置时按**失败**处理（用于 required 交接检查，不把「没配置」当成功）' }),
  appendOption('--require-role', { help: '本卷 required 角色 ID（可重复）；给出后按其作为覆盖分母' }),
  flag('--audit', { help: '只读：输出立绘审计（覆盖、图片存在与摘要、生成/核验状态）' }),
  flag('--json', { name: 'as_json', help: '输出机器可读报告' }),
]

/**
 * 按角色卡生成角色立绘。
 *
 * 退出码：0 = 只读计划成功（`unconfigured` 也按 0，因为查询本身成功了）；
 * 1 = 审计未通过，或计划带错误/缺口/未配置状态；2 = `ILLUSTRATION_FAILED` /
 * `ILLUSTRATION_DATE_REQUIRED`，或参数错误。
 *
 * `--execute` 或 `--require-config` 时，"没配置"按失败处理（退出码 2）。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（`cwd`）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 */
export async function runGenerateCharacterIllustrations(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const args = parsed.values
  const root = resolveArgvPath(args.root, io)
  const volume = args.volume
  const configPath = args.config === null || args.config === undefined ? null : String(args.config)
  const requiredIds = args['require-role'] ?? []
  const asJson = args.as_json === true

  if (args.audit === true) {
    let report
    try {
      report = auditIllustrations(root, volume, { configPath, requiredIds })
    } catch (error) {
      if (!isIllustrationFailure(error)) throw error
      return commandResult({
        exitCode: 2, stderr: `ILLUSTRATION_FAILED: ${error.message}\n`, data: { error: error.message },
      })
    }
    if (asJson) return jsonExit(report, report.passed ? 0 : 1)
    return commandResult({
      exitCode: report.passed ? 0 : 1,
      stdout: printAudit(report),
      data: report,
    })
  }

  // `loadConfig` 对**给出的**配置文件是严格的：围栏缺失、未知键、缺必填项、
  // `size` 不合法都抛 `ComfyUIError`。移植前这一行不在任何 try 内，于是
  // `--config <存在但不合法>` 让异常穿透 `runGenerateCharacterIllustrations`，
  // 调用方拿不到结果信封（同文件另外三处调用点都做了 `isIllustrationFailure` 兜底）。
  let profile
  try {
    profile = loadConfig(configPath)
  } catch (error) {
    if (!isIllustrationFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `ILLUSTRATION_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }
  if (profile === null) {
    // 「没配置」是**待处理状态**，不是"已跳过 = 一切正常"。
    // 旧行为返回退出码 0，于是自动化里"没配置"与"全部已生成"无法区分。
    const detail = {
      configured: false,
      status: 'unconfigured',
      code: 'ILLUSTRATION_UNCONFIGURED',
      config_path: configPath !== null ? asPosix(configPath) : DEFAULT_CONFIG_LABEL,
      message: '未配置立绘：找不到 ComfyUI 配置文件。这是**待处理**状态，'
        + '不是已完成；required 角色的立绘交接检查会因此失败。',
      writes_files: false,
    }
    // 只读计划仍以 0 退出（查询本身成功了），但**状态是 unconfigured**；
    // --execute 或 --require-config 不能把"没配置"当成成功。
    const exitCode = args.execute === true || args['require-config'] === true ? 2 : 0
    if (asJson) return jsonExit(detail, exitCode)
    return commandResult({
      exitCode, stdout: `${detail.code}：${detail.message}\n`, data: detail,
    })
  }

  if (args.execute === true && !args.generated_at) {
    return commandResult({
      exitCode: 2,
      stderr: 'ILLUSTRATION_DATE_REQUIRED: --execute 必须给 --date（内核不读时钟，保证可复现）\n',
      data: { error: 'ILLUSTRATION_DATE_REQUIRED' },
    })
  }

  let plan
  try {
    const tags = loadTags(args.tags === null || args.tags === undefined ? null : String(args.tags))
    plan = planIllustrations(root, volume, { tags, configPath, requiredIds })
  } catch (error) {
    if (!isIllustrationFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `ILLUSTRATION_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }

  if (args.execute !== true) {
    // 计划层面的问题（记录损坏、目录/卷号问题）与缺口都要能影响退出码：
    // 只报"有 gaps"却退出 0，会让自动化把缺图当成成功。
    let exitCode = 0
    if (pyTruthy(plan.errors) || plan.status === 'unavailable' || plan.status === 'unconfigured') {
      exitCode = 1
    } else if (pyTruthy(plan.gaps) || pyTruthy((plan.roster ?? {}).missing_required)) {
      exitCode = args['require-config'] === true ? 1 : 0
    }
    if (asJson) return jsonExit(plan, exitCode)
    return commandResult({ exitCode, stdout: printPlan(plan), data: { plan } })
  }

  const backend = new HttpComfyUIBackend(String(profile.get('comfyui', 'base_url')))
  let executed
  try {
    executed = await executeIllustrationPlan(plan, {
      root, backend, generatedAt: args.generated_at,
    })
  } catch (error) {
    if (!isIllustrationFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `ILLUSTRATION_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }

  const result = { plan, result: executed }
  if (asJson) return jsonExit(result)
  let out = printPlan(plan)
  for (const path of executed.written) out += `已生成：${path}\n`
  for (const path of executed.skipped) out += `跳过：${path}\n`
  out += `记录已更新：${executed.record}\n`
  return commandResult({ exitCode: 0, stdout: out, data: result })
}