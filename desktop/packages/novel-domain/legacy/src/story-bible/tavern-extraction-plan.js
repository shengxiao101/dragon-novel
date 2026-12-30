/**
 * 酒馆来源的**多对象拆分**底层入口：材料包 → 拆分结果 → 覆盖清单 → pending 变更计划。
 *
 * 源实现：`novel-setting-skill/scripts/tavern_extraction_plan.py`。
 *
 * > **推荐入口是 `import_tavern_cards.py`**（统一编排门面：发现与分类 → 材料包 →
 * > 拆分结果 → 计划 → 执行）。本脚本保留为同一流程的低层入口，供需要单独控制某一步、
 * > 或只想产出材料包／计划的场景使用；两条入口共用同一套契约函数，不会产出具不同语义的产物。
 *
 * 两步走，默认都**只读**：
 *
 * 1. `--material` 产出"待拆分材料包"：每个字段带原文件哈希与 JSON Pointer，
 *    并区分角色事实 / 背景规则 / 剧情建议 / 示例表现 / 控制性文本。
 *    语义拆分由技能驱动模型或人工完成——脚本不假装理解所有人物和世界规则。
 * 2. `--extraction <结果.json> --plan-out <计划.json>` 校验拆分结果、算覆盖清单、
 *    按类型与卷路由候选、渲染成 draft + candidate 卡，输出**带实际内容与摘要**的
 *    pending 变更计划。写入再交给 `apply-story-bible-plan.js`。
 *
 * **"导入完成"不是"发现一张副卡"**：它要求材料覆盖检查完成、无未处置阻塞项、
 * 全部选定对象按正确目录写入，并且**写入后由执行器复核摘要一致**。
 * 计划阶段最多给出 `ready_to_apply`；`complete` 只由执行器的 `finalize-import` 收尾写出。
 *
 * ## 退出码（与源实现的 `main` 一致）
 *
 * - `2` = 材料准备失败（`IMPORT_FAILED: …`，stderr）或拆分结果不可读 / 顶层不是对象；
 * - `1` = `ExtractionError`（`IMPORT_INCOMPLETE: …`，stderr）；
 * - `0` = 成功。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module story-bible/tavern-extraction-plan
 */

import { readFileSync } from 'node:fs'
import { basename, parse as parsePath } from 'node:path'

import {
  appendOption,
  commandResult,
  emitJson,
  flag,
  option,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from '../commands/cli-run.js'
import { atomicWriteText } from './io.js'
import { jsonText, parseJson } from '../lib/json.js'
import { resolveStoryBible } from '../lib/paths.js'
import { approvePlan } from './change-plans.js'
import {
  TavernCardError,
  classifyTavernSource,
  defaultCharacterCardsDirs,
  discoverCharacterCards,
  loadTavernCard,
  normalizeCard,
} from './character-cards.js'
import { resolveTargetVolume } from './identity.js'
import {
  ExtractionError,
  buildExtractionPlan,
  buildMaterialPackage,
} from './tavern-extraction.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `tavern_extraction_plan.py` 生成的原文。 */
const PROG = 'tavern_extraction_plan.py'
const USAGE = [
  'usage: tavern_extraction_plan.py [-h] [--cards-dir CARDS_DIR]',
  '                                 [--volume VOLUME] [--batch-id BATCH_ID]',
  '                                 [--material] [--extraction EXTRACTION]',
  '                                 [--plan-out PLAN_OUT] [--date REVIEW_DATE]',
  '                                 [--approve] [--json]',
  '                                 root',
].join('\n')

/** 参数声明（顺序即位置参数顺序）。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  appendOption('--cards-dir', {
    default: null,
    help: '酒馆卡目录（可重复；缺省用项目 story-bible/character-cards/ 与技能内置目录）',
  }),
  option('--volume', { default: null, help: '目标卷（缺省按库内已存在的卷推断）' }),
  option('--batch-id', { default: null, help: '导入批次 ID（缺省按目标卷生成）' }),
  flag('--material', { help: '只输出待拆分材料包' }),
  option('--extraction', { default: null, help: '语义拆分结果 JSON' }),
  option('--plan-out', { default: null, help: '把 pending 变更计划写到该文件' }),
  option('--date', { name: 'review_date', default: null, help: 'last_reviewed（ISO，默认当天）' }),
  flag('--approve', { help: '同时把计划标记为 approved（作者已确认该 plan_digest 时使用）' }),
  flag('--json', { name: 'as_json' }),
]

/**
 * 来源身份：**文件身份 + 内容版本**，不能只用 basename。
 *
 * 两个目录里的 `card.png` 必须彼此独立：只按文件名判定同一来源，会让后一个
 * 静默覆盖前一个的来源身份。
 * @param {string} path - 卡文件路径。
 * @param {string} digest - 卡片内容摘要（`TavernCharacterCard.digest`）。
 * @returns {string} 形如 `SRC-<stem>-<digest8>` 的来源 ID。
 */
export function sourceIdFor(path, digest) {
  const stem = [...parsePath(String(path)).name]
    .map((character) => (/^[\p{L}\p{N}]$/u.test(character) ? character : '-'))
    .join('')
    .replace(/^-+/, '')
    .replace(/-+$/, '') || 'source'
  return `SRC-${[...stem].slice(0, 24).join('')}-${String(digest).slice(0, 8)}`
}

/**
 * 逐文件分类后**只对可识别的角色卡**建材料包。
 *
 * 不能让一份预设 JSON 或普通 JPG 让整批材料准备失败：分类由
 * `character-cards.js` 的 `classifyTavernSource` 统一判定，
 * 非角色输入留在发现结果里如实报出（方案 6.1-3、T19）。
 * @param {Iterable<string>} directories - 卡目录列表。
 * @param {{batch_id?: string|null}} [options] - 批次 ID。
 * @returns {Array<Record<string, unknown>>} 材料包列表。
 * @throws {TavernCardError|ExtractionError} 卡不可读或材料包不满足契约时。
 * @todo 源实现的 `batch_id` 关键字参数**没有任何读取点**；这里照抄签名并保持同等行为。
 */
export function collectPackages(directories, options = {}) {
  void options
  /** @type {Array<Record<string, unknown>>} */
  const packages = []
  for (const [path] of discoverCharacterCards(directories)) {
    const verdict = classifyTavernSource(path)
    if (verdict.kind !== 'character-card') continue
    const raw = loadTavernCard(path)
    const card = normalizeCard(raw, { source_file: basename(path) })
    const sourceId = sourceIdFor(path, card.digest)
    packages.push(buildMaterialPackage(card, { source_id: sourceId }))
  }
  return packages
}

/**
 * 今天的 ISO 日期（`date.today().isoformat()`）。
 *
 * 时间源可注入（PORTING §5 规则 12）：`io.today` 优先，其次 `dependencies.today`，
 * 最后才是真实时钟。
 * @param {{today?: (() => string)|null}} [io] - 注入点。
 * @returns {string} `YYYY-MM-DD`。
 */
function todayIso(io = {}) {
  if (typeof io?.today === 'function') return String(io.today())
  if (typeof dependencies.today === 'function') return String(dependencies.today())
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * `today` 是时间注入点（PORTING §5 规则 12：时间必须可注入以便测试）；生产环境保持 `null`。
 * @type {{today: (() => string)|null}}
 */
export const dependencies = {
  today: null,
}

/**
 * 判断一个抛出的值属于源实现 `except (TavernCardError, OSError, ExtractionError)` 的集合。
 *
 * JS 没有 OSError 类型，因此带 `code` 的 `Error`（Node 的 `ENOENT` 等）也算。
 * @param {unknown} error - 抛出的值。
 * @returns {boolean} 是否按"材料准备失败"报告。
 */
function isMaterialFailure(error) {
  if (error instanceof TavernCardError || error instanceof ExtractionError) return true
  if (!(error instanceof Error)) return false
  return typeof error.code === 'string'
}

/** Node 错误码 → POSIX errno（`OSError` 文案用）。 */
const ERRNO_BY_CODE = Object.freeze({
  EPERM: 1, ENOENT: 2, EACCES: 13, ENOTDIR: 20, EISDIR: 21, EEXIST: 17, EINVAL: 22,
})

/**
 * `OSError` 文案：Python 渲染成 `[Errno 2] 说明: '路径'`（Windows 上则是 `[WinError 2] …`）。
 *
 * 说明文本取自 Node 错误的 `message` 中间段，与 CPython 用的系统错误串**在 Windows 上
 * 可能不同**（CPython 走宽字符 API、Node 走 ANSI API）。这一分支只在文件真的读不出来时
 * 走到，属尽力等价。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 文本。
 */
function osErrorText(error) {
  const code = error?.code
  const target = error?.path
  if (typeof code === 'string' && Object.hasOwn(ERRNO_BY_CODE, code) && typeof target === 'string') {
    const label = process.platform === 'win32'
      ? `WinError ${ERRNO_BY_CODE[code]}`
      : `Errno ${ERRNO_BY_CODE[code]}`
    const message = String(error?.message ?? '')
    const firstComma = message.indexOf(', ')
    const secondComma = firstComma === -1 ? -1 : message.indexOf(', ', firstComma + 2)
    const detail = secondComma === -1 ? message : message.slice(firstComma + 2, secondComma)
    return `[${label}] ${detail}: '${target}'`
  }
  if (error instanceof Error) return error.message
  return String(error)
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
  const lastBreak = before.lastIndexOf('\n')
  const column = position - lastBreak
  const reason = raw.replace(/ in JSON at position \d+$/, '')
  return `${reason}: line ${line} column ${column} (char ${position})`
}

/**
 * 按 `utf-8-sig` 读文本（剥 BOM）。
 * @param {string} path - 路径。
 * @returns {string} 文件文本。
 * @throws {Error} 读不到文件时（`code` 保留 Node 的 errno 码）。
 */
function readUtf8Sig(path) {
  return readFileSync(path, 'utf8').replace(/^\uFEFF/, '')
}

/**
 * 酒馆来源多对象拆分的底层入口（保留旧 CLI 语义）。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('../commands/cli-run.js').CommandIo & {today?: (() => string)|null}} [io] -
 *   注入的 IO 端口（`cwd` / `readText` / `today`）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{mode, packages, volume, batch_id, plan, plan_out, extraction_path}`。
 */
export async function runTavernExtractionPlan(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result

  const storyBible = resolveStoryBible(resolveArgvPath(parsed.values.root, io))
  const cardsDir = parsed.values['cards-dir']
  const directories = Array.isArray(cardsDir) && cardsDir.length > 0
    ? cardsDir.map((item) => resolveArgvPath(item, io))
    : defaultCharacterCardsDirs(parsePath(storyBible).dir)
  const asJson = parsed.values['as_json'] === true

  let packages
  try {
    packages = collectPackages(directories)
  } catch (error) {
    if (!isMaterialFailure(error)) throw error
    const message = `IMPORT_FAILED: ${error instanceof Error ? error.message : String(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const decision = resolveTargetVolume(storyBible, parsed.values.volume ?? undefined)
  if (!decision.ok) {
    const message = `IMPORT_FAILED: ${decision.message}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }
  const volume = decision.volume
  const batchId = parsed.values['batch-id']
    || `${volume}-${todayIso(io)}`.replace(/-/g, '')

  if (parsed.values.extraction === null || parsed.values.extraction === undefined) {
    const view = {
      version: 1,
      mode: 'tavern-extraction-material',
      volume,
      batch_id: batchId,
      packages,
      writes_files: false,
      notes: '本步骤只做定位与分类；语义拆分由技能驱动模型或人工完成，'
        + '结果交给 --extraction 校验。',
    }
    if (asJson) {
      return commandResult({
        exitCode: 0,
        stdout: emitJson(view),
        data: { mode: 'material', packages, volume, batch_id: batchId, view },
      })
    }
    let stdout = `待拆分材料包：${packages.length} 个来源（目标卷 ${volume}，批次 ${batchId}）\n`
    for (const package_ of packages) {
      stdout += `- ${package_.source_id}（${package_.origin}，`
        + `${(package_.sections ?? []).length} 个字段 / `
        + `${(package_.world_book_entries ?? []).length} 个世界书条目；`
        + `空字段 ${(package_.empty_fields ?? []).length}）\n`
    }
    stdout += '这是只读步骤：没有创建或修改任何文件。\n'
    return commandResult({
      exitCode: 0,
      stdout,
      data: { mode: 'material', packages, volume, batch_id: batchId, view },
    })
  }

  const extractionPath = resolveArgvPath(parsed.values.extraction, io)
  let extraction
  let rawText = ''
  try {
    rawText = readUtf8Sig(extractionPath)
    extraction = parseJson(rawText).value
  } catch (error) {
    const detail = error instanceof SyntaxError || error?.name === 'JsonSyntaxError'
      ? jsonErrorText(error, rawText)
      : osErrorText(error)
    const message = `IMPORT_FAILED: 拆分结果无法读取：${detail}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }
  if (typeof extraction !== 'object' || extraction === null || Array.isArray(extraction)) {
    const message = 'IMPORT_FAILED: 拆分结果顶层必须是对象'
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  const source = typeof extraction.source === 'object' && extraction.source !== null
    ? extraction.source
    : {}
  let plan
  try {
    plan = buildExtractionPlan({
      story_bible_dir: parsePath(storyBible).base,
      volume,
      source_id: String(source.source_id || 'SRC-UNKNOWN'),
      source_digest: String(source.source_digest || ''),
      packages,
      extraction,
      last_reviewed: parsed.values.review_date || todayIso(io),
      batch_id: batchId,
      project_root: parsePath(storyBible).dir,
      source_archive: source.archive ?? null,
    })
  } catch (error) {
    if (!(error instanceof ExtractionError)) throw error
    const message = `IMPORT_INCOMPLETE: ${error.message}`
    return commandResult({ exitCode: 1, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  if (parsed.values.approve === true) {
    plan = approvePlan(plan, plan.plan_digest, { projectRoot: parsePath(storyBible).dir })
  }
  let planOut = null
  if (parsed.values['plan-out'] !== null && parsed.values['plan-out'] !== undefined) {
    planOut = resolveArgvPath(parsed.values['plan-out'], io)
    atomicWriteText(planOut, jsonText(plan))
  }

  const data = {
    mode: 'plan',
    packages,
    volume,
    batch_id: batchId,
    extraction_path: extractionPath,
    plan_out: planOut,
    plan,
  }
  if (asJson) {
    return commandResult({ exitCode: 0, stdout: emitJson(plan), data })
  }
  const summary = plan.import_summary
  let stdout = `导入计划：${summary.status}（批次 ${batchId}，目标卷 ${volume}）\n`
  stdout += `- 覆盖：${plan.coverage.pointers_total} 段来源`
    + `（字段 ${plan.coverage.field_total ?? 0} / `
    + `片段 ${plan.coverage.segment_total ?? 0}），`
    + `未处置 ${(plan.coverage.unhandled ?? []).length}，`
    + `未决 ${(plan.coverage.unresolved ?? []).length}\n`
  for (const item of summary.objects) stdout += `- 对象：${item}\n`
  for (const path of plan.write_set) stdout += `- 写入：${path}\n`
  for (const reason of summary.reasons) stdout += `！${reason}\n`
  if (planOut !== null) stdout += `计划已写出：${planOut.replace(/\\/g, '/')}\n`
  stdout += '这是 pending 变更计划，尚未执行写入；只有执行器的收尾复核写出 complete，'
    + '所以现在还不能宣称『导入完成』。\n'
  return commandResult({ exitCode: 0, stdout, data })
}

// 源实现函数名的 snake_case 别名（跨分区调用方按源拼写 import 时不落空）。
export {
  collectPackages as collect_packages,
  sourceIdFor as _source_id_for,
  runTavernExtractionPlan as main,
}

/** 本模块的公开名字（camelCase 为主，snake_case 为源拼写别名）。 */
export const __ALL__ = Object.freeze([
  'dependencies', 'sourceIdFor', 'collectPackages', 'runTavernExtractionPlan',
  'collect_packages', '_source_id_for', 'main',
])