/**
 * 酒馆（SillyTavern）来源导入的**统一编排门面**。
 *
 * 源实现：`novel-setting-skill/scripts/import_tavern_cards.py`。
 *
 * 一张卡是**来源容器**，可以包含多个人物、多条世界规则、多个地点、势力与情节素材。
 * 因此默认流程不是"整卡转成一个人物卡"，而是：
 *
 * ```text
 * 发现与格式分类 → 待拆分材料包（→ 语义拆分，由技能会话的模型完成）
 *   → 校验 + 覆盖清单 + 按类型与卷路由 → pending 变更计划 → 授权范围内应用
 *   → 执行后复核，最后才写"导入完成"
 * ```
 *
 * 三种调用形态：
 *
 * 1. `--material`              只输出待拆分材料包（只读）。这是**默认推荐入口**。
 * 2. `--extraction <结果.json>` 把语义拆分结果变成可审阅的写集计划；
 *    加 `--execute` 才真正落盘（执行器需要 `approval.status=approved` 的计划，
 *    本脚本用 `--approve` 表示"作者已确认当前 plan_digest"）。
 * 3. `--legacy-whole-card`     旧的"整卡转换"模式：一张卡 → 一张人物卡（+ 世界副卡）。
 *    只用于旧库导出／迁移诊断；新契约库禁止用它把角色写进 `characters/` 根目录。
 *
 * **"导入完成"不是"发现一张副卡"**：默认入口产出的是候选与证据，
 * "导入完成"由执行器写完再复核后写出。
 *
 * 移植说明：
 *
 * - 时间源可注入（`PORTING.md` §5 规则 12）：`--date` 缺省走 `io.today()`，其次
 *   `dependencies.today()`，最后才是真实时钟；内核其余部分不读时钟。
 * - 所有 `print(json.dumps(v, ensure_ascii=False, indent=2))` 形态的输出**不排序键**，
 *   因此走 `jsonDumps(v, { indent: '  ', trailingNewline: true })`。
 *
 * @module commands/import-tavern-cards
 */

import { readFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'

import { jsonDumps, parseJson } from '../lib/json.js'
import { resolveStoryBible } from '../lib/paths.js'
import { TavernCardError, defaultCharacterCardsDirs, exploreTavernSources, planCharacterImport, publicPlan, writeCharacterCards } from '../story-bible/character-cards.js'
import { approvePlan } from '../story-bible/change-plans.js'
import { resolveTargetVolume } from '../story-bible/identity.js'
import { applyPlan } from '../story-bible/plan-execution.js'
import { ExtractionError, buildExtractionPlan } from '../story-bible/tavern-extraction.js'
import { collectPackages } from '../story-bible/tavern-extraction-plan.js'
import {
  appendOption, commandResult, flag, option, parseArgvOrError, positional, resolveArgvPath,
} from './cli-run.js'

/** 动作标签（与源实现的 `_ACTION_LABEL` 逐字一致）。 */
const ACTION_LABEL = {
  create: '新建',
  unchanged: '已导入且内容一致 → 幂等跳过',
  changed: '已导入但内容有变化 → 需 --force 才更新',
  foreign: '目标非本导入器生成的卡 → 只报告，绝不覆盖',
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
 * 跨模块依赖，**仅供测试注入**（时间源可注入，见 `PORTING.md` §5 规则 12）。
 * @type {{today: (() => string)|null}}
 */
export const dependencies = {
  today: null,
}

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
 * 今天的 ISO 日期（`date.today().isoformat()`）。
 * @param {import('./cli-run.js').CommandIo & {today?: (() => string)|null}} io - 注入点。
 * @returns {string} `YYYY-MM-DD`。
 */
function defaultDate(io) {
  if (typeof io?.today === 'function') return String(io.today())
  if (typeof dependencies.today === 'function') return String(dependencies.today())
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/**
 * 待拆分材料包：定位、分段、分类、如实登记缺口（只读）。
 * @param {string[]} directories - 卡目录列表。
 * @returns {Array<Record<string, unknown>>} 材料包列表。
 * @throws {TavernCardError|ExtractionError} 卡不可读或材料包不满足契约时。
 */
function collectMaterials(directories) {
  return collectPackages(directories)
}

/**
 * 把语义拆分结果变成 pending 写集计划（可选地标记为已批准）。
 *
 * @param {object} params - 计划参数。
 * @param {string} params.storyBible - story-bible 目录。
 * @param {string|null} params.volume - 目标卷。
 * @param {string} params.batchId - 批次 ID。
 * @param {Record<string, any>} params.extraction - 拆分结果。
 * @param {Array<Record<string, unknown>>} params.packages - 材料包。
 * @param {string} params.reviewDate - `last_reviewed` 日期。
 * @param {boolean} params.approve - 是否把计划标成 `approved`。
 * @returns {Record<string, unknown>} 计划。
 * @throws {ExtractionError|Error} 拆分结果、覆盖清单或路由不满足契约时。
 */
function buildPlanFromExtraction({ storyBible, volume, batchId, extraction, packages, reviewDate, approve }) {
  const source = extraction.source ?? {}
  const projectRoot = dirname(storyBible)
  let plan = buildExtractionPlan({
    story_bible_dir: basename(storyBible),
    volume,
    source_id: String(source.source_id || 'SRC-UNKNOWN'),
    source_digest: String(source.source_digest || ''),
    packages,
    extraction,
    last_reviewed: reviewDate,
    batch_id: batchId,
    project_root: projectRoot,
    source_archive: source.archive ?? null,
  })
  if (approve) {
    plan = approvePlan(plan, plan.plan_digest, { project_root: projectRoot })
  }
  return plan
}

/**
 * 应用拆分计划；未批准时先补一次批准（作者已确认该摘要）。
 *
 * @param {Record<string, any>} plan - 计划。
 * @param {string} storyBible - story-bible 目录。
 * @returns {Record<string, any>} 执行结果。
 * @throws {Error} 计划门禁未通过或写入失败时。
 */
function applyExtractionPlan(plan, storyBible) {
  const projectRoot = dirname(storyBible)
  let approved = plan
  if ((plan.approval ?? {}).status !== 'approved') {
    approved = approvePlan(plan, plan.plan_digest, { project_root: projectRoot })
  }
  return applyPlan(approved, projectRoot, { confirmation: approved.plan_digest })
}

/**
 * 导入计划（旧模式）的人类可读报表。
 * @param {Record<string, any>} plan - `publicPlan` 的产物。
 * @returns {string} 报表文本。
 */
function printPlan(plan) {
  let out = `来源目录：${(plan.directories ?? []).join('、') || '（无）'}\n`
  const routing = plan.routing ?? {}
  if (routing.mode === 'routed') {
    out += `目标卷：${routing.volume ?? null}（角色 → ${routing.character_dir ?? null}；`
      + `世界 → ${routing.world_dir ?? null}）\n`
  } else {
    out += `目标目录：${plan.output_dir ?? null}（旧单目录语义）\n`
  }
  for (const warning of plan.compat_warnings ?? []) out += `警告：${warning}\n`
  out += `last_reviewed：${plan.last_reviewed ?? null}\n`
  out += '导入产物一律是副卡（card_tier: secondary + adoption: candidate），服从主卡；'
    + '主卡角色与世界观齐备后再跑兼容调整，本卷采用另记。\n'
  if (!(plan.cards ?? []).length) {
    out += '未发现可导入的酒馆角色卡（仅扫描目录顶层的 .json / .png）。\n'
  }
  for (const item of plan.cards ?? []) {
    const label = ACTION_LABEL[String(item.action)] ?? ''
    out += `- ${item.source_file} → ${item.character_id}（V${item.spec_version}，`
      + `${item.target}，sha256:${String(item.digest).slice(0, 12)}）${label}\n`
  }
  for (const item of plan.world_cards ?? []) {
    const label = ACTION_LABEL[String(item.action)] ?? ''
    out += `- ${item.source_file} 内嵌世界书 → ${item.world_id}（V${item.spec_version}，`
      + `${item.target}）${label}\n`
  }
  for (const error of plan.errors ?? []) {
    out += `! ${error.code}：${error.path}：${error.message}\n`
  }
  return out
}

/**
 * `--json` 形态的输出文本：`print(json.dumps(v, ensure_ascii=False, indent=2))`。
 * @param {unknown} value - 载荷。
 * @returns {string} 文本。
 */
function jsonOut(value) {
  return jsonDumps(value, { indent: '  ', trailingNewline: true })
}

/** 命令名与 usage：两者都是 argparse 为源脚本 `import_tavern_cards.py` 生成的原文。 */
const PROG = 'import_tavern_cards.py'
const USAGE = 'usage: import_tavern_cards.py [-h] [--cards-dir CARDS_DIR] [--volume VOLUME]\n'
  + '                              [--material] [--extraction EXTRACTION]\n'
  + '                              [--batch-id BATCH_ID] [--approve]\n'
  + '                              [--legacy-whole-card] [--output-dir OUTPUT_DIR]\n'
  + '                              [--list-sources] [--date REVIEW_DATE]\n'
  + '                              [--execute] [--force] [--json]\n'
  + '                              story_bible'

/** 参数声明。 */
const SPECS = [
  positional('story_bible', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  appendOption('--cards-dir', { help: '酒馆角色卡目录（可重复；默认项目 story-bible/character-cards/ 与技能内置目录）' }),
  option('--volume', { default: null, help: '目标卷（如 volume-01）' }),
  flag('--material', { help: '只输出待拆分材料包（**推荐默认入口**，只读）' }),
  option('--extraction', { default: null, help: '语义拆分结果 JSON' }),
  option('--batch-id', { default: null, help: '导入批次 ID（缺省按目标卷与日期生成）' }),
  flag('--approve', { help: '把生成的写集计划标记为 approved' }),
  flag('--legacy-whole-card', { help: '【旧模式】整卡转换：一张卡 → 一张人物卡。仅用于迁移诊断' }),
  option('--output-dir', { default: null, help: '【旧单目录语义，已废弃】目标目录' }),
  flag('--list-sources', { help: '只列出逐文件的来源发现与格式分类结果' }),
  option('--date', { name: 'review_date', default: null, help: '生成卡的 last_reviewed 日期（ISO，默认当天）' }),
  flag('--execute', { help: '执行写入（缺省只输出计划）' }),
  flag('--force', { help: '允许覆盖已存在的目标文件（仅旧模式）' }),
  flag('--json', { name: 'as_json', help: '输出 JSON 到标准输出' }),
]

/**
 * 判断一个抛出的值属于源实现 `except (TavernCardError, OSError)` 的集合。
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} 是否按"导入失败"报告。
 */
function isCardFailure(error) {
  if (error instanceof TavernCardError || error instanceof ExtractionError) return true
  if (!(error instanceof Error)) return false
  return typeof error.code === 'string'
}

/**
 * 酒馆来源导入的统一编排入口。
 *
 * 退出码：0 = 只读产物或执行成功；1 = 计划/执行未完成（`IMPORT_INCOMPLETE` 或事务失败）；
 * 2 = `TAVERN_IMPORT_FAILED`（含无法确定目标卷、拆分结果不可读、旧模式缺落点）与参数错误。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo & {today?: (() => string)|null}} [io] - 注入的 IO 端口。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function runImportTavernCards(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const args = parsed.values
  const storyBible = resolveStoryBible(resolveArgvPath(args.story_bible, io))
  const asJson = args.as_json === true
  const cardsDir = args['cards-dir']
  const directories = Array.isArray(cardsDir) && cardsDir.length > 0
    ? cardsDir.map((item) => resolveArgvPath(item, io))
    : defaultCharacterCardsDirs(dirname(storyBible))
  const reviewDate = args.review_date || defaultDate(io)

  if (args['list-sources'] === true) {
    const discovery = exploreTavernSources(directories)
    if (asJson) {
      return commandResult({ exitCode: 0, stdout: jsonOut(discovery), data: discovery })
    }
    let out = ''
    for (const item of discovery.sources) {
      out += `- [${item.kind}] ${item.path}` + (item.message ? `（${item.message}）` : '') + '\n'
    }
    for (const item of discovery.non_sources) {
      out += `- [${item.kind}] ${item.path}（不进入对象导入链：${item.message}）\n`
    }
    out += '这是只读步骤：没有创建或修改任何文件。\n'
    return commandResult({ exitCode: 0, stdout: out, data: discovery })
  }

  // 旧模式只在**显式**选择时走：--legacy-whole-card，或给出 --output-dir（旧单目录语义）。
  const legacyMode = args['legacy-whole-card'] === true
    || (args['output-dir'] !== null && args['output-dir'] !== undefined)

  const decision = resolveTargetVolume(storyBible, args.volume ?? undefined)
  if (!decision.ok && !legacyMode) {
    return commandResult({
      exitCode: 2,
      stderr: `TAVERN_IMPORT_FAILED: ${decision.message}\n`,
      data: { error: decision.message },
    })
  }
  const volume = decision.ok ? decision.volume : null
  const batchId = args['batch-id']
    || `${volume || 'volume-01'}-${reviewDate}`.replace(/-/g, '')

  if (!legacyMode) {
    let packages
    try {
      packages = collectMaterials(directories)
    } catch (error) {
      if (!isCardFailure(error)) throw error
      return commandResult({
        exitCode: 2, stderr: `TAVERN_IMPORT_FAILED: ${error.message}\n`, data: { error: error.message },
      })
    }
    // 逐文件分类结果一并给出：非角色输入（预设／普通图片／损坏文件）必须被点名，
    // 而不是静默"没看到"（方案 6.1-3）。
    const discovery = exploreTavernSources(directories)

    if (args.extraction === null || args.extraction === undefined) {
      const view = {
        version: 1,
        mode: 'tavern-extraction-material',
        volume,
        batch_id: batchId,
        packages,
        sources: discovery.sources,
        non_sources: discovery.non_sources,
        conflicts: discovery.conflicts,
        writes_files: false,
        next: '把材料包交给技能会话的模型做语义拆分，产出拆分清单 JSON 后再用 '
          + '--extraction 校验并生成写集计划；不要手工编写整卡转换计划。',
      }
      if (asJson) return commandResult({ exitCode: 0, stdout: jsonOut(view), data: view })
      let out = `待拆分材料包：${packages.length} 个来源（目标卷 ${volume}，批次 ${batchId}）\n`
      for (const item of packages) {
        out += `- ${item.source_id}（${item.origin}，`
          + `${item.sections.length} 个字段 / `
          + `${item.world_book_entries.length} 个世界书条目；`
          + `空字段 ${item.empty_fields.length}）\n`
      }
      for (const item of discovery.non_sources) {
        out += `- 非角色输入：${item.path}（${item.message}）\n`
      }
      for (const item of discovery.conflicts) {
        out += `！同名来源冲突：${item.message}\n`
      }
      out += '这是只读步骤：没有创建或修改任何文件。\n'
      return commandResult({ exitCode: 0, stdout: out, data: view })
    }

    const extractionPath = resolveArgvPath(args.extraction, io)
    let text
    try {
      text = readFileSync(extractionPath, 'utf8').replace(/^\uFEFF/, '')
    } catch (error) {
      const detail = osErrorText(error, extractionPath)
      return commandResult({
        exitCode: 2,
        stderr: `TAVERN_IMPORT_FAILED: 拆分结果无法读取：${detail}\n`,
        data: { error: detail },
      })
    }
    let extraction
    try {
      extraction = parseJson(text).value
    } catch (error) {
      const detail = jsonErrorText(error, text)
      return commandResult({
        exitCode: 2,
        stderr: `TAVERN_IMPORT_FAILED: 拆分结果无法读取：${detail}\n`,
        data: { error: detail },
      })
    }
    if (extraction === null || typeof extraction !== 'object' || Array.isArray(extraction)) {
      return commandResult({
        exitCode: 2,
        stderr: 'TAVERN_IMPORT_FAILED: 拆分结果顶层必须是对象\n',
        data: { error: '拆分结果顶层必须是对象' },
      })
    }

    let plan
    try {
      plan = buildPlanFromExtraction({
        storyBible, volume, batchId, extraction, packages,
        reviewDate, approve: args.approve === true,
      })
    } catch (error) {
      // 契约不满足时如实报错（源实现捕获 Exception 的裸宽口径）。
      return commandResult({
        exitCode: 1,
        stderr: `IMPORT_INCOMPLETE: ${error instanceof Error ? error.message : String(error)}\n`,
        data: { error: error instanceof Error ? error.message : String(error) },
      })
    }

    if (args.execute !== true) {
      const view = {
        version: 1,
        mode: 'tavern-extraction-plan',
        plan,
        import_summary: plan.import_summary,
        coverage: plan.coverage,
        writes_files: false,
      }
      if (asJson) return commandResult({ exitCode: 0, stdout: jsonOut(view), data: view })
      const summary = plan.import_summary
      let out = `导入计划：${summary.status}（批次 ${batchId}，目标卷 ${volume}）\n`
      out += `- 覆盖：${plan.coverage.pointers_total} 段来源，`
        + `未处置 ${plan.coverage.unhandled.length}，`
        + `未决 ${plan.coverage.unresolved.length}\n`
      for (const item of summary.objects) out += `- 对象：${item}\n`
      for (const path of plan.write_set) out += `- 写入：${path}\n`
      for (const reason of summary.reasons) out += `！${reason}\n`
      out += '这是 pending 变更计划，尚未执行写入；确认后加 --execute（或先 dry-run）。\n'
      return commandResult({ exitCode: 0, stdout: out, data: view })
    }

    let result
    try {
      result = applyExtractionPlan(plan, storyBible)
    } catch (error) {
      return commandResult({
        exitCode: 1,
        stderr: `IMPORT_INCOMPLETE: ${error instanceof Error ? error.message : String(error)}\n`,
        data: { error: error instanceof Error ? error.message : String(error) },
      })
    }
    if (asJson) {
      const payload = { mode: 'tavern-extraction-plan', result }
      // 与文本分支同一事实、同一退出码：`result.failed` 表示事务里有文件没写成，
      // 那是失败而不是成功。移植前这里恒返回 0，于是同一份 `result` 在 `--json` 下
      // 报 ok:true，在文本下报退出码 1——自动化会把半写入的事务当成功。
      return commandResult({
        exitCode: result.failed ? 1 : 0, stdout: jsonOut(payload), data: payload,
      })
    }
    let out = ''
    for (const path of result.written ?? []) out += `已写入：${path}\n`
    if (result.failed) {
      out += `！失败：${result.failed}\n`
      return commandResult({ exitCode: 1, stdout: out, data: { plan, result } })
    }
    const status = result.status
    if (status === 'complete') {
      out += '导入已完成（由执行后复核写出；状态见批次目录的 导入状态.json）。\n'
    } else {
      out += `本次事务状态：${status}；批次状态由复核决定，可能仍是 partial。\n`
    }
    return commandResult({ exitCode: 0, stdout: out, data: { plan, result } })
  }

  // ---- 旧模式：整卡转换（迁移诊断用） ----
  const outputDir = args['output-dir'] === null || args['output-dir'] === undefined
    ? null
    : resolveArgvPath(args['output-dir'], io)
  if (outputDir === null && volume === null) {
    return commandResult({
      exitCode: 2,
      stderr: 'TAVERN_IMPORT_FAILED: 旧模式需要 --output-dir 或 --volume\n',
      data: { error: '旧模式需要 --output-dir 或 --volume' },
    })
  }
  let plan
  try {
    plan = planCharacterImport(directories, {
      last_reviewed: reviewDate,
      output_dir: outputDir,
      volume,
      story_bible_root: storyBible,
      legacy_mode: true,
    })
  } catch (error) {
    if (!isCardFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `TAVERN_IMPORT_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }

  const view = publicPlan(plan)
  const result = { plan: view }
  // 同一份计划、同一个退出码：`--json` 与文本分支必须报同一事实。移植前 `--json`
  // 分支恒返回 0，于是同一份带 `plan.errors` 的计划在文本下退出 1、在 JSON 下 ok:true。
  const planExitCode = (plan.errors ?? []).length > 0 ? 1 : 0
  if (args.execute !== true) {
    if (asJson) return commandResult({ exitCode: planExitCode, stdout: jsonOut(view), data: result })
    return commandResult({
      exitCode: planExitCode,
      stdout: printPlan(view),
      data: result,
    })
  }

  try {
    result.result = writeCharacterCards(plan, { force: args.force === true })
  } catch (error) {
    if (!isCardFailure(error)) throw error
    return commandResult({
      exitCode: 2, stderr: `TAVERN_IMPORT_FAILED: ${error.message}\n`, data: { error: error.message },
    })
  }

  if (asJson) return commandResult({ exitCode: 0, stdout: jsonOut(result), data: result })
  let out = printPlan(view)
  for (const path of result.result.written) out += `已写入：${path}\n`
  for (const path of result.result.updated ?? []) out += `已更新（--force）：${path}\n`
  for (const path of result.result.skipped ?? []) out += `跳过（内容一致或未加 --force）：${path}\n`
  for (const path of result.result.refused ?? []) out += `拒绝覆盖（非本导入器生成的卡，已保护）：${path}\n`
  return commandResult({ exitCode: 0, stdout: out, data: result })
}