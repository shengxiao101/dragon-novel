/**
 * 旧库 → 分卷身份契约的迁移，以及契约版本提升（默认只读；`--execute` 才写）。
 *
 * 源实现：`novel-setting-skill/scripts/plan_contract_migration.py`。
 *
 * ```bash
 * python scripts/plan_contract_migration.py . --volume volume-01 --json           # 只读盘点与计划
 * python scripts/plan_contract_migration.py . --volume volume-01 \
 *     --plan-out 迁移计划.json --json                                                # 写出计划供审阅
 * python scripts/plan_contract_migration.py . --plan-in 迁移计划.json \
 *     --confirm <plan_digest> --execute                                              # 执行（作者确认后）
 * python scripts/plan_contract_migration.py . --rehearsal --work-copy <临时目录>   # 工作副本演练
 *
 * # 契约版本提升（v2 → v3；库已满足结构与封口要求才允许）
 * python scripts/plan_contract_migration.py . --bump-version --json                 # 只读计划
 * python scripts/plan_contract_migration.py . --bump-version --rehearsal --json      # 副本演练
 * python scripts/plan_contract_migration.py . --bump-version \
 *     --confirm <plan_digest> --execute                                              # 执行
 * python scripts/plan_contract_migration.py . --bump-version --status --json         # 只看当前版本
 * ```
 *
 * 为什么迁移是**专用流程**而不是普通变更计划：它要搬走根目录里的旧角色正文，而普通执行器
 * 的动作集里没有"移动/删除"。集中在一个入口里，才有机会把顺序（先盘点 → 再回填 → 再退出）、
 * 前置摘要、事务日志与封口校验一次做全。
 *
 * 迁移**不修改正文事实**：只回填身份元数据、把旧对象退出到 `_meta/迁移备份/<id>/`、
 * 建立实体登记表与分卷清单。历史区被所有扫描器排除（`paths.is_excluded_history_path`）。
 *
 * **版本提升不改内容**：它只把 `contract_version` 声明从旧值改到新值，并且**先**要求结构审计
 * 与封口检查通过——带着错误宣称合规比留在旧版本更糟。
 *
 * 移植说明：
 *
 * - 时间源可注入（`PORTING.md` §5 规则 12）：源实现的 `--date` 缺省是 `"1970-01-01"`，
 *   内核不读时钟，因此这里也**不**引入时钟；`tempfile.mkdtemp` 的缺省工作副本改用
 *   `node:os` 的 `tmpdir()` + `mkdtempSync`，与 `tempfile.mkdtemp(prefix=...)` 等价。
 * - `--json` 输出对应源实现的 `print(json.dumps(v, ensure_ascii=False, indent=2))`，
 *   **不排序键**，因此走 `jsonDumps(v, { indent: '  ', trailingNewline: true })`；
 *   写 `--plan-out` 时源实现用 `sort_keys=True`，因此走 `jsonText(v)`。
 *
 * @module commands/plan-contract-migration
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'

import { jsonDumps, jsonText, parseJson, readJsonFile } from '../lib/json.js'
import { resolveStoryBible } from '../lib/paths.js'
import { MigrationError, applyMigrationPlan, applyVersionBump, planMigration, planVersionBump, rehearsal, rehearsalVersionBump, sealCheck } from '../story-bible/migration-plan.js'
import { CONTRACT_VERSION, contractVersionPosition, readContractVersion } from '../story-bible/object-paths.js'
import {
  commandResult, flag, option, parseArgvOrError, positional, resolveArgvPath,
} from './cli-run.js'

/**
 * `Path.as_posix()` 的等价文本（绝对路径也照转，只换分隔符）。
 * @param {string} value - 路径。
 * @returns {string} POSIX 形式。
 */
function asPosix(value) {
  return String(value).split(sep).join('/')
}

/**
 * 码点序比较（Python `sorted()` 的口径）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负 / 零 / 正。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const delta = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (delta !== 0) return delta
  }
  return a.length - b.length
}

/**
 * 迁移计划的人类可读报表（**只读计划**的口径）。
 * @param {Record<string, any>} plan - 迁移计划。
 * @returns {string} 报表文本（含原有换行）。
 */
function printPlan(plan) {
  let out = `迁移计划 ${plan.migration_id}｜目标契约版本 ${plan.target_contract_version}`
    + `｜目标卷 ${plan.volume}\n`
  out += `- 盘点文件：${plan.inventory.files.length} 个`
    + `（类型根目录下的对象 ${plan.inventory.type_root_objects.length} 个）\n`
  out += `- 实体映射：${Object.keys(plan.entity_map).length} 条\n`
  for (const old of Object.keys(plan.entity_map).sort(compareCodePoints)) {
    const entity = plan.entity_map[old]
    if (old !== entity) out += `    ${old} → ${entity}\n`
  }
  out += `- 回填身份：${plan.backfill.length} 张\n`
  out += `- 退出到历史区：${plan.retire.length} 个\n`
  for (const item of plan.retire) out += `    ${item.path} → ${item.backup_path}\n`
  out += `- 既有图片：${plan.pictures.length} 张（保留，记 needs-review，不伪造 verified）\n`
  for (const item of plan.unresolved) out += `! 未决：${item.topic}（${item.action}）\n`
  out += `计划摘要：${plan.plan_digest}\n`
  out += '这是只读计划：没有创建、修改或删除任何文件。\n'
  return out
}

/**
 * 迁移演练报告的人类可读文本。
 * @param {Record<string, any>} report - 演练报告。
 * @returns {string} 报表文本。
 */
function printRehearsal(report) {
  let out = `迁移演练：${report.passed ? '通过' : '未通过'}\n`
  out += `- 源库：${report.source}（只读，未改动）\n`
  out += `- 副本：${report.work_copy}\n`
  out += `- 回填 ${report.backfilled} 张｜退出 ${report.retired} 个\n`
  const seal = report.seal
  out += `- 封口：${seal.ok ? '通过' : '未通过'}（${seal.message}）\n`
  if (seal.leftovers.length > 0) {
    for (const item of seal.leftovers) out += `    ! 残留：${item}\n`
  }
  for (const item of report.structure_errors) out += `! 结构层 ${item.code} ${item.path}：${item.message}\n`
  for (const item of report.contract_errors) out += `! 契约层 ${item.code} ${item.path}：${item.message}\n`
  out += `- 迁移日志：${report.migration.log}\n`
  return out
}

/**
 * 契约版本状态报告的人类可读文本。
 * @param {Record<string, any>} report - `_version_status` 的产物。
 * @returns {string} 报表文本。
 */
function printVersionStatus(report) {
  let out = `契约版本：${report.declared}（${report.position}）`
    + `｜本技能支持：${report.supported}\n`
  out += `- 声明文件：${report.files.length} 个\n`
  for (const item of report.files) out += `    ${item.path}：${item.version}\n`
  if (report.inconsistent) out += '! 库内声明不一致：先统一再提升\n'
  if (report.position === 'previous') {
    out += `可以提升到 ${report.supported}：`
      + '`plan_contract_migration.py . --bump-version`（建议先 --rehearsal）\n'
  } else if (report.position === 'supported') {
    out += '已是最新契约版本。\n'
  } else if (report.position === 'unsupported') {
    out += '! 库声明的版本高于本技能：请先升级设定侧技能。\n'
  }
  return out
}

/**
 * 版本提升计划的人类可读文本。
 * @param {Record<string, any>} plan - 版本提升计划。
 * @returns {string} 报表文本。
 */
function printBumpPlan(plan) {
  let out = `契约版本提升计划：${plan.current_contract_version} → `
    + `${plan.target_contract_version}（${plan.current_position}）\n`
  for (const item of plan.declarations) {
    const mark = item.changed ? '待改' : '已是目标版本'
    out += `- ${item.path}：${item.version} → ${item.target}（${mark}）\n`
  }
  for (const item of plan.structure_errors) out += `! 结构层 ${item.code} ${item.path}：${item.message}\n`
  if (!plan.seal.ok) out += `! 封口未通过：${plan.seal.message}\n`
  for (const reason of plan.blocking_reasons) out += `BLOCKED: ${reason}\n`
  out += `计划摘要：${plan.plan_digest}\n`
  out += '这是只读计划：没有创建、修改或删除任何文件。\n'
  return out
}

/**
 * 版本提升执行结果的人类可读文本。
 * @param {Record<string, any>} result - 执行日志。
 * @returns {string} 报表文本。
 */
function printBumpResult(result) {
  let out = `契约版本提升：${result.complete ? '完成' : '未完成'}`
    + `（${result.from} → ${result.final_contract_version}）\n`
  out += `- 改写 ${result.written.length} 个｜读回核对 ${result.verified.length} 个`
    + `｜备份 ${result.backups.length} 个\n`
  for (const item of result.conflicts) out += `! 冲突（未改动）：${item.path}：${item.reason}\n`
  out += `- 事务日志：${result.log}\n`
  if (result.undo) {
    out += '- 回滚方式：用日志里的 backups 还原这些文件，或把 contract_version 写回旧值\n'
  }
  return out
}

/**
 * 只读：当前版本、声明处、是否一致。
 *
 * @param {string} storyBible - story-bible 根目录。
 * @returns {{declared: number, position: string, supported: number,
 *   files: Array<{path: string, version: unknown}>, inconsistent: boolean}} 状态报告。
 * @throws {Error} 声明文件存在但无法解析时（源实现同样不捕获）。
 */
function versionStatus(storyBible) {
  /** @type {Array<number|null>} */
  const versions = []
  /** @type {Array<{path: string, version: unknown}>} */
  const files = []
  for (const relative of ['_meta/建库进度.json', '_meta/实体登记表.json']) {
    const path = join(storyBible, ...relative.split('/'))
    let isFile = false
    try {
      isFile = statSync(path).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) continue
    const payload = readJsonFile(path).value
    const version = payload?.contract_version ?? null
    versions.push(version)
    files.push({ path: relative, version })
  }
  const manifestDir = join(storyBible, '_meta', '分卷清单')
  let manifestDirIsDirectory = false
  try {
    manifestDirIsDirectory = statSync(manifestDir).isDirectory()
  } catch {
    manifestDirIsDirectory = false
  }
  if (manifestDirIsDirectory) {
    const names = readdirSync(manifestDir)
      .filter((name) => name.endsWith('.json'))
      .sort((left, right) => compareCodePoints(left.toLowerCase(), right.toLowerCase()))
    for (const name of names) {
      const payload = readJsonFile(join(manifestDir, name)).value
      const version = payload?.contract_version ?? null
      versions.push(version)
      files.push({ path: `_meta/分卷清单/${name}`, version })
    }
  }
  const declared = readContractVersion(storyBible)
  const distinct = new Set(versions.filter((item) => item !== null))
  return {
    declared,
    position: contractVersionPosition(declared),
    supported: CONTRACT_VERSION,
    files,
    inconsistent: distinct.size > 1,
  }
}

/**
 * Node errno 码 → Python `OSError` 的 errno。
 * @type {Record<string, number>}
 */
const ERRNO_BY_CODE = Object.freeze({
  EPERM: 1, ENOENT: 2, EACCES: 13, ENOTDIR: 20, EISDIR: 21, EEXIST: 17, EINVAL: 22,
})

/** errno → CPython 的 `os.strerror()` 文本（Windows 与 POSIX 同表）。 */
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
 * @returns {string} 转义后的字面量内容。
 */
function pyQuoteBody(value) {
  const escaped = String(value).replace(/\\/g, '\\\\')
  if (escaped.includes("'") && !escaped.includes('"')) {
    return `"${escaped.replace(/"/g, '\\"')}"`
  }
  return `'${escaped.replace(/'/g, "\\'")}'`
}

/**
 * `str(OSError)` 的等价文本：`[Errno N] <说明>: '<路径>'`。
 *
 * 源实现是 `print(f"MIGRATION_FAILED: 计划无法读取：{exc}")`，`exc` 由 Python 运行时
 * 生成（不是源码里的字面量）。这里按同一形状重建，保证跨实现逐字一致；
 * 认不出的错误码退化为 Node 自己的 message。
 *
 * @param {unknown} error - Node 抛出的错误（`readJsonFile` 的 `cause`）。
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
 * 把 JSON 解析失败渲染成 Python `json.JSONDecodeError` 的文本形状：
 * `<原因>: line L column C (char N)`（行、列从 1 起，字符偏移零基）。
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
 * 判断一个抛出的值属于源实现 `except (MigrationError, OSError, ValueError)` 的集合。
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} 是否按"迁移失败"报告。
 */
function isMigrationFailure(error) {
  if (error instanceof MigrationError) return true
  if (!(error instanceof Error)) return false
  return typeof error.code === 'string'
}

/** 命令名与 usage：两者都是 argparse 为源脚本 `plan_contract_migration.py` 生成的原文。 */
const PROG = 'plan_contract_migration.py'
const USAGE = 'usage: plan_contract_migration.py [-h] [--volume VOLUME]\n'
  + '                                  [--migration-id MIGRATION_ID] [--date DATE]\n'
  + '                                  [--plan-out PLAN_OUT] [--plan-in PLAN_IN]\n'
  + '                                  [--confirm CONFIRM] [--execute]\n'
  + '                                  [--seal-check] [--bump-version] [--status]\n'
  + '                                  [--rehearsal] [--work-copy WORK_COPY]\n'
  + '                                  [--json]\n'
  + '                                  root'

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume', { default: 'volume-01', help: '迁移落点的目标卷' }),
  option('--migration-id', { default: null, help: '迁移 ID（默认按目标卷生成）' }),
  option('--date', { default: '1970-01-01', help: '回填记录日期（ISO，显式传入以保证可复现）' }),
  option('--plan-out', { default: null, help: '写出只读计划 JSON 供审阅' }),
  option('--plan-in', { default: null, help: '读入已审阅的计划并执行' }),
  option('--confirm', { default: null, help: '计划摘要（与 --execute 一起使用）' }),
  flag('--execute', { help: '执行迁移（缺省只输出计划）' }),
  flag('--seal-check', { help: '只读：检查 characters/ 根目录是否已封口' }),
  flag('--bump-version', { help: '契约版本提升模式（默认只读；配 --execute 才写）' }),
  flag('--status', { help: '只读：输出当前契约版本与声明处（与 --bump-version 一起用）' }),
  flag('--rehearsal', { help: '在**工作副本**上跑完整迁移并报告；源库全程只读' }),
  option('--work-copy', { default: null, help: '演练用工作副本路径（缺省用临时目录）' }),
  flag('--json', { name: 'as_json' }),
]

/**
 * 把值写成 `json.dumps(v, ensure_ascii=False, indent=2, sort_keys=True) + "\n"`。
 * @param {string} path - 目标路径。
 * @param {unknown} value - 值。
 * @returns {string} 目标路径。
 */
function writePlanFile(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, jsonText(value), 'utf8')
  return path
}

/**
 * `--bump-version` 的三种形态：状态查询 / 演练 / 计划与执行。
 *
 * @param {string} storyBible - story-bible 根目录。
 * @param {Record<string, any>} args - 已解析的参数。
 * @returns {number} 退出码。
 */
function runVersionBump(storyBible, args) {
  const asJson = args.as_json === true
  if (args.status === true && args.execute !== true && args.rehearsal !== true) {
    const report = versionStatus(storyBible)
    return asJson
      ? jsonExit(report)
      : textExit(printVersionStatus(report))
  }

  if (args.rehearsal === true) {
    const work = args['work-copy'] !== null && args['work-copy'] !== undefined
      ? String(args['work-copy'])
      : join(mkdtempSync(join(tmpdir(), 'sb-contract-bump-')), 'story-bible')
    let report
    try {
      report = rehearsalVersionBump(storyBible, { workDir: work, date: args.date })
    } catch (error) {
      if (!isMigrationFailure(error)) throw error
      return commandResult({
        exitCode: 2, stderr: `BUMP_FAILED: ${error.message}\n`, data: { error: error.message },
      })
    }
    if (asJson) return jsonExit(report, report.passed ? 0 : 1)
    let out = `版本提升演练：${report.passed ? '通过' : '未通过'}`
      + `（${report.from} → ${report.to}）\n`
    out += `- 源库：${report.source}（只读，未改动）\n`
    out += `- 副本：${report.work_copy}\n`
    for (const reason of report.blocking_reasons ?? []) out += `BLOCKED: ${reason}\n`
    for (const item of report.structure_errors ?? []) {
      out += `! 结构层 ${item.code} ${item.path}：${item.message}\n`
    }
    if (report.result) {
      out += `- 改写 ${report.result.written.length} 个｜`
        + `提升后位置：${report.position_after}\n`
    }
    return textExit(out, report.passed ? 0 : 1)
  }

  let plan
  try {
    plan = planVersionBump(storyBible, { date: args.date })
  } catch (error) {
    if (!isMigrationFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `BUMP_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }
  if (args['plan-out'] !== null && args['plan-out'] !== undefined) {
    writePlanFile(String(args['plan-out']), plan)
  }
  if (args.execute !== true) {
    if (asJson) return jsonExit(plan, plan.ready_to_apply ? 0 : 1)
    let out = printBumpPlan(plan)
    if (args['plan-out'] !== null && args['plan-out'] !== undefined) {
      out += `计划已写出：${asPosix(args['plan-out'])}\n`
    }
    return textExit(out, plan.ready_to_apply ? 0 : 1)
  }

  if (!args.confirm) {
    return commandResult({
      exitCode: 2,
      stderr: 'BUMP_CONFIRM_REQUIRED: --execute 必须给出 --confirm <计划摘要>\n',
      data: { error: 'BUMP_CONFIRM_REQUIRED' },
    })
  }
  let result
  try {
    result = applyVersionBump(storyBible, plan, { confirmation: args.confirm })
  } catch (error) {
    if (!isMigrationFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `BUMP_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }
  if (asJson) return jsonExit(result, result.complete ? 0 : 1)
  return textExit(printBumpResult(result), result.complete ? 0 : 1)
}

/**
 * `--json` 形态的返回值：`print(json.dumps(v, ensure_ascii=False, indent=2))`。
 *
 * `exitCode` 必须由调用方按**同一事实**给出，与文本分支用的是同一个判据。
 * 移植前这里硬编码 0，于是"封口未通过 / 演练未通过 / 计划被阻塞 / 执行未完成"
 * 在 `--json` 下全部报 ok:true + 退出 0，而文本分支报退出 1——同一份报告在两种
 * 输出形态下给出相反的结论，宿主把未通过的迁移当成功。
 *
 * @param {unknown} value - 载荷。
 * @param {number} [exitCode] - 退出码，缺省 0（仅用于"只读查询本身成功"的调用点）。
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
 * 人类可读形态的返回值。
 * @param {string} stdout - 报表文本。
 * @param {number} [exitCode] - 退出码，缺省 0。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
function textExit(stdout, exitCode = 0) {
  return commandResult({ exitCode, stdout, data: null })
}

/**
 * 旧库 → 分卷身份契约的迁移，以及契约版本提升。
 *
 * 退出码：0 = 成功 / 只读计划无阻塞；1 = 计划未就绪、演练未通过或执行未完成；
 * 2 = `MIGRATION_FAILED` / `BUMP_FAILED` / `MIGRATION_CONFIRM_REQUIRED` /
 * `BUMP_CONFIRM_REQUIRED`，以及参数错误。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（`cwd`）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function runPlanContractMigration(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const args = parsed.values
  const storyBible = resolveStoryBible(resolveArgvPath(args.root, io))
  const asJson = args.as_json === true

  if (args['bump-version'] === true) return runVersionBump(storyBible, args)

  if (args['seal-check'] === true) {
    const report = sealCheck(storyBible)
    if (asJson) return jsonExit(report, report.ok ? 0 : 1)
    let out = (report.ok ? '封口通过：' : '封口未通过：') + report.message + '\n'
    for (const item of report.leftovers) out += `- ${item}\n`
    return textExit(out, report.ok ? 0 : 1)
  }

  if (args.rehearsal === true) {
    const work = args['work-copy'] !== null && args['work-copy'] !== undefined
      ? String(args['work-copy'])
      : join(mkdtempSync(join(tmpdir(), 'sb-migration-')), 'story-bible')
    let report
    try {
      report = rehearsal(storyBible, {
        workDir: work,
        volume: args.volume,
        migrationId: args['migration-id'],
        date: args.date,
      })
    } catch (error) {
      if (!isMigrationFailure(error)) throw error
      return commandResult({
        exitCode: 2, stderr: `MIGRATION_FAILED: ${error.message}\n`, data: { error: error.message },
      })
    }
    if (asJson) return jsonExit(report, report.passed ? 0 : 1)
    return textExit(printRehearsal(report), report.passed ? 0 : 1)
  }

  let plan
  if (args['plan-in'] !== null && args['plan-in'] !== undefined) {
    const planIn = String(args['plan-in'])
    // 源实现 `except (OSError, UnicodeError, json.JSONDecodeError)`：
    // 读不到按 `OSError` 文案、解析不了按 `JSONDecodeError` 文案。
    let text
    try {
      text = readFileSync(planIn, 'utf8').replace(/^\uFEFF/, '')
    } catch (error) {
      const detail = osErrorText(error, planIn)
      return commandResult({
        exitCode: 2,
        stderr: `MIGRATION_FAILED: 计划无法读取：${detail}\n`,
        data: { error: detail },
      })
    }
    try {
      plan = parseJson(text).value
    } catch (error) {
      const detail = jsonErrorText(error, text)
      return commandResult({
        exitCode: 2,
        stderr: `MIGRATION_FAILED: 计划无法读取：${detail}\n`,
        data: { error: detail },
      })
    }
  } else {
    try {
      plan = planMigration(storyBible, {
        volume: args.volume,
        migrationId: args['migration-id'],
        date: args.date,
      })
    } catch (error) {
      if (!isMigrationFailure(error)) throw error
      return commandResult({
        exitCode: 2, stderr: `MIGRATION_FAILED: ${error.message}\n`, data: { error: error.message },
      })
    }
    if (args['plan-out'] !== null && args['plan-out'] !== undefined) {
      writePlanFile(String(args['plan-out']), plan)
    }
  }

  if (args.execute !== true) {
    if (asJson) return jsonExit(plan)
    let out = printPlan(plan)
    if (args['plan-out'] !== null && args['plan-out'] !== undefined) {
      out += `计划已写出：${asPosix(args['plan-out'])}\n`
    }
    return textExit(out)
  }

  if (!args.confirm) {
    return commandResult({
      exitCode: 2,
      stderr: 'MIGRATION_CONFIRM_REQUIRED: --execute 必须给出 --confirm <计划摘要>\n',
      data: { error: 'MIGRATION_CONFIRM_REQUIRED' },
    })
  }
  let result
  try {
    result = applyMigrationPlan(storyBible, plan, { confirmation: args.confirm })
  } catch (error) {
    if (!isMigrationFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `MIGRATION_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }
  const seal = sealCheck(storyBible)
  const payload = { ...result, seal }
  if (asJson) {
    return commandResult({
      exitCode: result.complete && seal.ok ? 0 : 1,
      stdout: jsonDumps(payload, { indent: '  ', trailingNewline: true }),
      data: payload,
    })
  }
  let out = `迁移 ${result.migration_id}：${result.status}\n`
  out += `- 回填 ${result.backfilled.length} 张｜退出 ${result.retired.length} 个\n`
  for (const item of result.conflicts) out += `! 冲突（未改动）：${item.path}：${item.reason}\n`
  out += `- 封口：${seal.ok ? '通过' : '未通过'}（${seal.message}）\n`
  out += `- 事务日志：${result.log}\n`
  return textExit(out, result.complete && seal.ok ? 0 : 1)
}