/**
 * 副卡升格：把酒馆导入的副卡（`card_tier: secondary`）提升为主卡。
 *
 * 默认**只读**：列出每张副卡的升格建议与证据（为什么建议升 / 为什么建议不升）。
 * 确认后用 `--card` 指定要升格的卡并加 `--execute` 写入。
 *
 *     node -e "import('./src/commands/promote-secondary-cards.js').then(m => m.runPromoteSecondaryCards(['.', '--json']))"
 *     node -e "import('./src/commands/promote-secondary-cards.js').then(m => m.runPromoteSecondaryCards(['.', '--card', 'CHAR-沈砚', '--date', '2026-11-01', '--execute']))"
 *
 * 只改 frontmatter 的 `card_tier`（secondary → primary）、删除 `secondary_compat`
 * 并在 `changelog` 追加一条升格记录；正文逐字节不动。
 *
 * 退出码：0 = 成功（评估模式恒为 0；执行模式写完后 0）；1 = 计划含错误（仅评估模式）；
 * 2 = 输入不可用（参数错误、卷号无法规范化、`--execute` 缺 `--date`、`PromotionError`）。
 *
 * 源实现：`novel-setting-skill/scripts/promote_secondary_cards.py`（`main(argv) -> int`）。
 * 本模块只做参数校验与输出组装；升格逻辑在 `../story-bible/card-promotion.js`。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8。
 *
 * @module commands/promote-secondary-cards
 */

import {
  appendOption,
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
import { normalizeVolumeToken } from '../story-bible/object-paths.js'
import {
  KEEP,
  PROMOTE,
  PromotionError,
  assessSecondaryCards,
  buildPromotionPlan,
  executePromotionPlan,
} from '../story-bible/card-promotion.js'
import { objectScopeEligible } from '../story-bible/secondary-cards.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `promote_secondary_cards.py` 生成的原文。 */
const PROG = 'promote_secondary_cards.py'
const USAGE = [
  'usage: promote_secondary_cards.py [-h] [--card CARD] [--volume VOLUME]',
  '                                  [--date PROMOTED_AT] [--force] [--execute]',
  '                                  [--json]',
  '                                  root',
].join('\n')

/** 参数声明，顺序即源实现的 `add_argument` 顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  appendOption('--card', {
    default: null,
    help: '要升格的副卡 ID（可重复）；不给则只输出评估',
  }),
  option('--volume', {
    default: null,
    help: '只处理该卷作用域内的副卡（如 volume-02）；升格只影响本卷对象，不跨卷扩大作用域',
  }),
  option('--date', {
    name: 'promoted_at',
    default: null,
    help: '升格记录的日期（ISO）；--execute 时必填，内核不读时钟',
  }),
  flag('--force', {
    help: '即使建议是保持副卡也执行（作者承担；默认拒绝批量顺手升格）',
  }),
  flag('--execute', { help: '执行写入（缺省只输出计划）' }),
  flag('--json', { name: 'as-json' }),
]

/** 升格建议的可见标签（源实现的 `_SUGGESTION_LABEL`）。 */
const SUGGESTION_LABEL = { [PROMOTE]: '建议升格', [KEEP]: '建议保持副卡' }

/** 计划动作的可见标签（源实现的 `_ACTION_LABEL`）。 */
const ACTION_LABEL = {
  changed: '待写入',
  unchanged: '内容已是最新',
  skipped: '按建议跳过',
}

/**
 * Python `repr()` 的标量形状；只用于拼 `f"{args.volume!r}"` 这类逐字文案。
 * @param {unknown} value - 要渲染的值。
 * @returns {string} Python `repr` 形状的文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * 只读评估报表（`_print_assessment` 的逐行移植，含结尾换行）。
 * @param {Array<Record<string, any>>} items - `assessSecondaryCards` 的结果。
 * @returns {string} 报表文本。
 */
export function renderPromotionAssessment(items) {
  if (!items || items.length === 0) {
    return '库里没有副卡（card_tier: secondary），无需升格。\n'
  }
  let out = '升格建议（只读评估；证据决定建议，作者决定执行）：\n'
  for (const item of items) {
    out += `- ${item.id}（${item.title}）→ `
      + `${SUGGESTION_LABEL[item.suggestion] ?? item.suggestion}\n`
    for (const reason of item.reasons) out += `    · ${reason}\n`
    if (!item.reasons || item.reasons.length === 0) {
      out += '    · 没有任何升格证据：既未按主卡口径改写、未被已确认对象引用、核心章节也未填\n'
    }
  }
  return out
}

/**
 * 升格计划报表（`_print_plan` 的逐行移植，含结尾换行）。
 * @param {Record<string, any>} plan - `buildPromotionPlan` 的结果。
 * @returns {string} 报表文本。
 */
export function renderPromotionPlan(plan) {
  let out = ''
  out += `story-bible：${plan.root}\n`
  out += `升格日期：${plan.promoted_at || '（未提供）'}\n`
  out += '升格后这张卡就是项目权威：别的对象向它对齐，它不再参与副卡兼容调整。\n'
  for (const item of plan.cards) {
    const label = ACTION_LABEL[String(item.action)] ?? String(item.action)
    out += `- ${item.id}（${item.path}）${label}\n`
    for (const reason of item.reasons ?? []) out += `    · ${reason}\n`
    if (item.overrides_suggestion) {
      out += '    ! 与建议不符：本卡被判定不建议升格，按显式指定执行（--force）\n'
    }
    if (item.notes) out += `    ! ${item.notes}\n`
  }
  for (const error of plan.errors) {
    out += `! ${error.code}：${error.id}：${error.message}\n`
  }
  return out
}

/**
 * 运行副卡升格命令。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（只用 `cwd`）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 在评估模式是 `{assessments, volume}`，在计划/执行模式是 `{plan, result?}`。
 * @throws {TypeError|RangeError} 编程错误原样抛出。
 */
export async function runPromoteSecondaryCards(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const storyBible = resolveStoryBible(resolveArgvPath(values.root, io))
  const cards = Array.isArray(values.card) ? values.card : []
  const volume = values.volume
  const promotedAt = values.promoted_at
  const asJson = values['as-json'] === true

  if (cards.length === 0) {
    let items = assessSecondaryCards(storyBible)
    if (volume) {
      const token = normalizeVolumeToken(volume)
      if (token === undefined) {
        const message = `PROMOTION_FAILED: 卷号无法规范化：${pyRepr(volume)}`
        return commandResult({
          exitCode: 2,
          stderr: `${message}\n`,
          data: { ok: false, error: message },
        })
      }
      items = items.filter(
        (item) => objectScopeEligible({ scope: item.scope, volume: item.volume }, token).eligible,
      )
    }
    const payload = { assessments: items, volume: volume ?? null }
    const stdout = asJson ? emitJson(payload) : renderPromotionAssessment(items)
    return commandResult({ exitCode: 0, stdout, data: payload })
  }

  if (values.execute === true && !promotedAt) {
    const message = 'PROMOTION_DATE_REQUIRED: --execute 必须给 --date（内核不读时钟，保证可复现）'
    return commandResult({
      exitCode: 2,
      stderr: `${message}\n`,
      data: { ok: false, error: message },
    })
  }

  let plan
  try {
    plan = buildPromotionPlan(storyBible, cards, {
      promotedAt: promotedAt || '',
      force: values.force === true,
      volume: volume ?? null,
    })
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const message = `PROMOTION_FAILED: ${errorMessage(error)}`
    return commandResult({
      exitCode: 2,
      stderr: `${message}\n`,
      data: { ok: false, error: message },
    })
  }

  const { plan_digest: digest, ...rest } = plan
  /** @type {Record<string, any>} */
  const result = { plan: { ...rest, plan_digest: digest } }

  if (values.execute !== true) {
    const stdout = asJson ? emitJson(result) : renderPromotionPlan(plan)
    return commandResult({
      exitCode: plan.errors.length > 0 ? 1 : 0,
      stdout,
      data: result,
    })
  }

  try {
    result.result = executePromotionPlan(plan)
  } catch (error) {
    if (!(error instanceof PromotionError) && !isReportableFailure(error)) throw error
    const message = `PROMOTION_FAILED: ${errorMessage(error)}`
    return commandResult({
      exitCode: 2,
      stderr: `${message}\n`,
      data: { ok: false, error: message },
    })
  }

  if (asJson) {
    return commandResult({ exitCode: 0, stdout: emitJson(result), data: result })
  }
  let stdout = renderPromotionPlan(plan)
  for (const path of result.result.written) stdout += `已升格：${path}\n`
  if (result.result.written.length === 0) stdout += '没有需要写入的卡。\n'
  return commandResult({ exitCode: 0, stdout, data: result })
}