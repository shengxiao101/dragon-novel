/**
 * 应用已批准的 Story Bible 变更计划（**受限写入执行器**）。
 *
 * 支持的动作集是有限的，见 `../story-bible/plan-execution.js`：对象/副卡写入
 * （必须携带已渲染内容）、受限 JSON 合并、阶段生成记录与阶段进度。它不接受任意命令，
 * 也不接受"没有渲染内容的粗粒度 upsert"——那等于用作者没看过的正文覆盖已确认设定。
 *
 * 默认**只读**：不加 `--execute` 时只输出将要写入的文件、每个文件的内容摘要与前置条件
 * 核对结果（`--dry-run` 语义），不创建任何文件。`--execute` 需要 `--confirm`
 * 给出当前计划摘要。
 *
 * 恢复：
 *
 * - `--recover <txn-id>`               查看某个事务的状态与逐文件结果
 * - `--recover <txn-id> --rollback`    回滚本事务写过且**未被后续修改**的文件
 * - `--recover <txn-id> --resume`      从断点继续未完成的写入（前置摘要仍须匹配）
 *
 * 源实现：`novel-setting-skill/scripts/apply_story_bible_plan.py`。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout 已是 UTF-8。
 *
 * @module commands/apply-story-bible-plan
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
  readJsonArgv,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'
import { resolveStoryBible } from '../lib/paths.js'

/** 命令名与 usage：两者都是 argparse 为源脚本 `apply_story_bible_plan.py` 生成的原文。 */
const PROG = 'apply_story_bible_plan.py'
const USAGE = [
  'usage: apply_story_bible_plan.py [-h] [--plan PLAN] [--confirm CONFIRM]',
  '                                 [--execute] [--recover RECOVER] [--rollback]',
  '                                 [--resume] [--lock-timeout LOCK_TIMEOUT]',
  '                                 [--list-transactions] [--json]',
  '                                 root',
].join('\n')

/** 参数声明。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--plan', { default: null, help: '已批准的变更计划 JSON' }),
  option('--confirm', { default: null, help: '计划摘要（与 --execute 一起使用）' }),
  flag('--execute', { help: '真正写入；缺少它会保持只读' }),
  option('--recover', { default: null, help: '读取某个事务 ID 的状态' }),
  flag('--rollback', { help: '与 --recover 一起：回滚该事务' }),
  flag('--resume', { help: '与 --recover 一起：从断点续跑' }),
  option('--lock-timeout', {
    default: 0.0,
    type: 'float',
    help: '获取项目写锁的等待秒数（默认 0：立即失败并说明持有者）',
  }),
  flag('--list-transactions', { help: '列出全部事务日志' }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 读计划文件；失败由调用方转成 `APPLY_INVALID`。
 * @param {string} path - 计划 JSON 的绝对路径。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入点。
 * @returns {unknown} 解析后的计划。
 */
function loadPlan(path, io = {}) {
  return readJsonArgv(path, io).value
}

/**
 * 渲染 dry-run 预览。
 * @param {Record<string, unknown>} report - `executeTransaction` 的结果（补充了 files/after_digests）。
 * @param {Record<string, unknown>} plan - 变更计划。
 * @param {string} directory - `change_plans.story_bible_dir_of(plan)` 的结果。
 * @returns {string} stdout 文本。
 */
function printPlanPreview(report, plan, directory) {
  let stdout = `计划模式：${plan.mode ?? null}　目标目录：${directory}/\n`
  stdout += `确认摘要：${plan.plan_digest ?? null}\n`
  stdout += '将要写入：\n'
  for (const item of report.files) {
    const marker = item.before_digest ? '存在' : '新建'
    stdout += `- [${item.operation}] ${item.path}（${marker}；写入后 ${String(item.after_digest).slice(0, 12)}…）\n`
  }
  if (report.after_digests) {
    stdout += '逐文件预期摘要已登记；内容摘要与实际渲染内容一致后才会写入。\n'
  }
  stdout += '这是 dry-run：没有创建、修改或删除任何文件。\n'
  return stdout
}

/**
 * 渲染执行结果（`--execute` 路径）。
 * @param {Record<string, unknown>} result - `applyPlan` / `executeTransaction` 的结果。
 * @returns {string} stdout 文本。
 */
function printExecution(result) {
  if (result.status === 'complete') {
    let stdout = `写入完成：${result.written.length} 个文件（事务 ${result.txn_id}）\n`
    for (const path of result.written) stdout += `- ${path}\n`
    stdout += `事务日志：${result.journal}\n`
    return stdout
  }
  let stdout = `写入未完成（${result.status}）：事务 ${result.txn_id}\n`
  for (const path of result.written ?? []) stdout += `- 已写入：${path}\n`
  const failed = result.failed
  if (failed) stdout += `- 失败：${failed.path}：${failed.reason}\n`
  for (const path of result.remaining ?? []) stdout += `- 未写入：${path}\n`
  stdout += '阶段状态**未**推进到 complete；请修复后按事务日志恢复。\n'
  return stdout
}

/**
 * 恢复路径：`--recover <txn-id>`，可叠加 `--rollback` / `--resume`。
 *
 * @param {object} domain - `../story-bible/plan-execution.js` 的命名空间。
 * @param {string} storyBibleRoot - story-bible 目录。
 * @param {Record<string, unknown>} options - 已解析的选项。
 * @returns {{exitCode: number, stdout: string}} 退出码与输出。
 */
function recover(domain, storyBibleRoot, options) {
  const journal = domain.loadJournal(storyBibleRoot, options.recover)
  const projectRoot = resolveArgvPath('..', { cwd: storyBibleRoot })
  if (options.rollback) {
    const result = domain.rollbackTransaction(journal, projectRoot)
    if (options.asJson) {
      return { exitCode: result.rollback_complete ? 0 : 1, stdout: emitJson(result) }
    }
    let stdout = `回滚结果：${result.status}\n`
    for (const path of result.restored) stdout += `- 已还原：${path}\n`
    for (const item of result.conflicts) stdout += `- 冲突（未改动）：${item.path}：${item.reason}\n`
    for (const item of result.skipped) stdout += `- 需人工恢复：${item.path}：${item.reason}\n`
    return { exitCode: result.rollback_complete ? 0 : 1, stdout }
  }
  if (options.resume) {
    const files = Array.isArray(journal.files) ? journal.files : []
    // 判据是「非终态」而不是「等于 pending」：`failed` 的条目同样有待完成。
    // 按 `pending` 判定时，一个写失败的条目既不在 `remaining` 里、也永远不会被
    // 续跑重试 —— `--resume` 报「没有待完成的写入项」并以 0 退出，而那个文件
    // 从来没有落盘。调用方只看退出码，会把它当成一次干净的成功。
    const outstanding = files.filter((item) => domain.isOutstanding(item))
    if (outstanding.length === 0) {
      const stdout = options.asJson
        ? emitJson({ txn_id: journal.txn_id ?? null, status: 'nothing-to-do' })
        : '没有待完成的写入项。\n'
      return { exitCode: 0, stdout }
    }
    // 只用**日志里已有的最终内容**继续：不重新生成任何内容，避免"续跑"变成
    // "用新内容盖旧审阅"。
    const resumed = {
      txn_id: journal.txn_id ?? null,
      story_bible_dir: journal.story_bible_dir ?? null,
      files: files.map((item) => ({ ...item, after_content: contentFromJournal(item) })),
    }
    const result = domain.executeTransaction(resumed, projectRoot)
    if (options.asJson) {
      return { exitCode: result.status === 'complete' ? 0 : 1, stdout: emitJson(result) }
    }
    return { exitCode: result.status === 'complete' ? 0 : 1, stdout: printExecution(result) }
  }
  const files = Array.isArray(journal.files) ? journal.files : []
  const payload = {
    txn_id: journal.txn_id ?? null,
    status: journal.status ?? null,
    plan_digest: journal.plan_digest ?? null,
    files: files.map((item) => ({
      path: item.path ?? null,
      operation: item.operation ?? null,
      state: item.state ?? null,
      before_digest: item.before_digest ?? null,
      after_digest: item.after_digest ?? null,
    })),
  }
  if (options.asJson) {
    return { exitCode: journal.status === 'complete' ? 0 : 1, stdout: emitJson(payload) }
  }
  let stdout = `事务 ${payload.txn_id}：${payload.status}\n`
  for (const item of payload.files) {
    stdout += `- [${item.state}] ${item.path}（${item.operation}）\n`
  }
  return { exitCode: journal.status === 'complete' ? 0 : 1, stdout }
}

/**
 * 恢复时只用日志里**已写定**的最终内容；没有它就明确报错。
 *
 * 为什么不能"重新渲染一份"：那会让"续跑"变成"用新内容盖旧审阅"——作者确认的是
 * 日志里那份摘要，不是重算出来的另一份。
 *
 * @param {Record<string, unknown>} item - 事务日志里的一条文件记录。
 * @returns {string} 日志里记录的最终内容。
 * @throws {Error} 带 `code: 'EXECUTION_INVALID'`，文案与源实现逐字一致。
 */
function contentFromJournal(item) {
  const content = item.after_content
  if (typeof content !== 'string') {
    const failure = new Error(
      '事务日志里没有该文件的最终内容，无法安全续跑；'
      + '请按日志核对现状后用 --rollback 回滚，再重新生成计划',
    )
    failure.code = 'EXECUTION_INVALID'
    failure.issues = []
    throw failure
  }
  return content
}

/**
 * 把错误渲染成源实现那两种形态之一。
 * @param {Error} error - 抛出的错误。
 * @param {boolean} asJson - 是否 JSON 模式。
 * @returns {{exitCode: number, stdout: string, stderr: string}} 结果片段。
 */
function reportFailure(error, asJson) {
  const issues = Array.isArray(error.issues) ? error.issues : null
  if (asJson) {
    return {
      exitCode: 2,
      stdout: emitJson({
        ok: false,
        error: errorMessage(error),
        issues: issues ? issues.map((item) => ({ ...item })) : [],
      }),
      stderr: '',
    }
  }
  return { exitCode: 2, stdout: '', stderr: `APPLY_INVALID: ${errorMessage(error)}\n` }
}

/**
 * 应用/预览/恢复 Story Bible 变更计划。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 是 `{result}`、`{recover}` 或 `{ok: false, error, issues}`。
 * @throws {TypeError|RangeError} 编程错误原样抛出。
 */
export async function runApplyStoryBiblePlan(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const options = {
    plan: values.plan === null || values.plan === undefined ? null : resolveArgvPath(values.plan, io),
    confirm: values.confirm ?? null,
    execute: values.execute === true,
    recover: values.recover ?? null,
    rollback: values.rollback === true,
    resume: values.resume === true,
    lockTimeout: Number(values['lock-timeout']),
    listTransactions: values['list-transactions'] === true,
    asJson: values['as-json'] === true,
  }
  const storyBibleRoot = resolveStoryBible(resolveArgvPath(values.root, io))
  const projectRoot = resolveArgvPath('..', { cwd: storyBibleRoot })

  let stdout = ''
  let result = null
  let plan = null
  let preflightIssues = []
  try {
    const domain = await commandDependency('../story-bible/plan-execution.js')
    if (options.listTransactions) {
      const entries = domain.listJournals(storyBibleRoot)
      if (options.asJson) {
        stdout = emitJson(entries)
      } else {
        for (const entry of entries) {
          stdout += `- ${entry.txn_id}：${entry.status ?? null}`
            + `（${entry.written_count ?? null}/${entry.file_count ?? null} 个文件）\n`
        }
      }
      return commandResult({ exitCode: 0, stdout, data: { entries } })
    }
    if (options.recover !== null) {
      const recovered = recover(domain, storyBibleRoot, options)
      return commandResult({
        exitCode: recovered.exitCode,
        stdout: recovered.stdout,
        data: { recover: recovered },
      })
    }
    if (options.plan === null) {
      throw executionError('必须给出 --plan（或 --recover / --list-transactions）')
    }
    plan = loadPlan(options.plan, io)
    if (options.execute) {
      if (!options.confirm) {
        throw executionError('--execute 必须同时给出 --confirm <计划摘要>')
      }
      result = domain.applyPlan(plan, projectRoot, {
        confirmation: options.confirm,
        lock_timeout: options.lockTimeout,
      })
    } else {
      // dry-run：作者批准之前先看清"到底会写哪些文件、内容摘要是什么"。
      // 这里不要求 approval=approved，但**不落盘任何目标文件**。
      //
      // 源实现里 `prepare_transaction` 返回 `(日志, 诊断)` 元组；移植版的领域模块
      // 两种形状都接受，避免把元组/对象的取舍耦合进命令壳。
      const prepared = domain.prepareTransaction(plan, projectRoot, { require_approval: false })
      const journal = Array.isArray(prepared) ? prepared[0] : prepared.journal
      const issues = Array.isArray(prepared) ? (prepared[1] ?? []) : (prepared.issues ?? [])
      if (issues.length > 0) {
        preflightIssues = issues
        throw executionError(issues.map((item) => `${item.code}: ${item.message}`).join('; '), issues)
      }
      result = domain.executeTransaction(journal, projectRoot, { dry_run: true })
      result.files = journal.files.map((item) => ({
        path: item.path,
        operation: item.operation,
        before_digest: item.before_digest,
        after_digest: item.after_digest,
      }))
      result.after_digests = journal.after_digests ?? null
    }
  } catch (error) {
    if (!isReportableFailure(error)) throw error
    const failure = reportFailure(error, options.asJson)
    return commandResult({
      exitCode: failure.exitCode,
      stdout: failure.stdout,
      stderr: failure.stderr,
      data: { ok: false, error: errorMessage(error), issues: preflightIssues },
    })
  }

  if (options.asJson) {
    const exitCode = options.execute ? (result.status === 'complete' ? 0 : 1) : 0
    return commandResult({ exitCode, stdout: emitJson(result), data: { result } })
  }
  if (options.execute) {
    return commandResult({
      exitCode: result.status === 'complete' ? 0 : 1,
      stdout: printExecution(result),
      data: { result },
    })
  }
  return commandResult({
    exitCode: 0,
    stdout: printPlanPreview(result, plan, storyBibleDirOf(plan)),
    data: { result, plan },
  })
}

/**
 * `change_plans.story_bible_dir_of` 的等价物：取 `plan.scope.story_bible_dir` 并规范化，
 * 缺失时回落到 `story-bible`（与 `DEFAULT_STORY_BIBLE_DIR` 同值）。
 *
 * 只在 dry-run 预览的标题行里用到，因此这里保留一个不依赖领域模块的纯函数副本，
 * 避免为了拿一行标题而把 `change-plans.js` 也拉进依赖链。逻辑与源实现逐句对应。
 *
 * @param {Record<string, unknown>} plan - 变更计划。
 * @returns {string} 目标目录（相对项目根）。
 */
function storyBibleDirOf(plan) {
  const scope = plan.scope
  if (scope !== null && typeof scope === 'object' && !Array.isArray(scope)) {
    const value = scope.story_bible_dir
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    }
  }
  return 'story-bible'
}

/**
 * 构造一个带稳定码的执行错误（源实现的 `ExecutionError`）。
 * @param {string} message - 中文原因。
 * @param {Array<object>} [issues] - 结构化诊断。
 * @returns {Error} 带 `code: 'EXECUTION_INVALID'` 与 `issues` 的错误。
 */
function executionError(message, issues = []) {
  const failure = new Error(message)
  failure.code = 'EXECUTION_INVALID'
  failure.issues = issues
  return failure
}
