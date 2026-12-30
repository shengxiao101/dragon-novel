/**
 * The main screen's 「下一步」 and 「待处理项」, as pure functions.
 *
 * ## Why this module exists
 *
 * The design document fixes a priority order (§4.1):
 *
 * > 下一步优先级建议：未绑定项目 → 项目结构不兼容 → **未完成事务** → 正文与记忆冲突 →
 * > **未完成交接条件** → 章节设计缺失 → 准备下一章。**服务连接不可用只阻塞生成，不阻塞
 * > 阅读与编辑**。
 *
 * The Host already answered four of the seven (`nextStepOf`), and **two were missing
 * entirely**: 未完成事务 (a job that never finished) and 未完成交接条件 (a volume handover
 * whose gates are unmet). Those are exactly the states where an author is most likely to
 * do the wrong thing — start the next chapter on top of an interrupted run, or close a
 * volume with its handover gates open.
 *
 * ## Pure, so the order is testable
 *
 * Every input is an argument and nothing is read from disk here. The order **is** the
 * specification, and an order is only checkable by feeding it each state in turn and
 * reading which one wins — which needs a function that does not reach for anything.
 *
 * ## The four states of 待处理项
 *
 * The design document requires them kept apart: 「区分**阻塞、提示、历史已解决、尚未复核**」.
 * Collapsing them is what makes a resolved problem look like an open one, and an
 * unverified one look like a passing one.
 *
 * @module host/next-actions
 */

/** The four states a pending item can be in. */
export const ITEM_BLOCKING = 'blocking'
export const ITEM_ADVISORY = 'advisory'
export const ITEM_RESOLVED = 'resolved'
export const ITEM_UNVERIFIED = 'unverified'

/** The order of the seven priorities, exported so a test can name them. */
export const PRIORITY_ORDER = Object.freeze([
  'bind-project',
  'inspect-project',
  'bootstrap',
  'init-memory',
  'unfinished-job',
  'sync-memory',
  'verify-memory',
  'handover-gates',
  'outline',
  'first-chapter',
  'next-chapter',
])

/**
 * Whether a job has not reached a terminal state.
 *
 * `TERMINAL_STATES` is `completed / cancelled / blocked` (`job-store.js:124`). A job in
 * any other state is one the author started and that has not finished — including
 * `awaiting_selection` and `awaiting_commit`, which are **waiting on the author** and
 * are the ones most worth surfacing.
 *
 * @param {object} job - a job record.
 * @returns {boolean} whether it is unfinished.
 */
export function isUnfinished(job) {
  const state = String(job?.state ?? '')
  return state !== 'completed' && state !== 'cancelled' && state !== 'blocked'
}

/**
 * The handover gates a volume has not met.
 *
 * `volume-outline-plan.js` declares them per sub-phase; P6d is the one that closes a
 * volume and carries four gates (`卷末状态`, `角色立绘处置`, `交接凭据`, `下一卷前置`). A
 * gate whose field is absent from the progress record is unmet — and "absent" is
 * reported as unmet rather than skipped, because a handover with no recorded evidence
 * is not a handover that happened.
 *
 * @param {object|null} progress - the volume progress record, or `null`.
 * @param {object} gates - `{ subphase: string[] }`, from the planner.
 * @returns {{subphase: string, missing: string[]}[]} the unmet gates, per sub-phase.
 */
export function unmetGates(progress, gates) {
  if (progress === null || typeof progress !== 'object') return []
  if (gates === null || typeof gates !== 'object') return []
  const subphase = String(progress.subphase ?? '')
  const required = gates[subphase]
  if (!Array.isArray(required) || required.length === 0) return []
  const record = progress.gates !== null && typeof progress.gates === 'object' ? progress.gates : {}
  const missing = required.filter((name) => {
    const value = record[name]
    return value === undefined || value === null || value === '' || value === false
  })
  return missing.length === 0 ? [] : [{ subphase, missing }]
}

/**
 * The 「下一步」 and the two lists beside it.
 *
 * @param {object} input - `{ bound, manifest, chapters, outline, memory, jobs, progress, gates }`.
 * @returns {{primary: object|null, blocked: object[], history: object[]}} the answer.
 */
export function nextActions(input = {}) {
  const manifest = input.manifest ?? { issues: [], present: {} }
  const chapters = Array.isArray(input.chapters) ? input.chapters : []
  const outline = input.outline ?? { chapterCards: 0 }
  const memory = input.memory ?? null
  const jobs = Array.isArray(input.jobs) ? input.jobs : []
  const blocked = []
  const history = []

  // ---- 待处理项: 阻塞 / 提示 / 历史已解决 / 尚未复核 ----
  for (const issue of Array.isArray(manifest.issues) ? manifest.issues : []) {
    blocked.push({ state: ITEM_BLOCKING, source: 'manifest', message: String(issue) })
  }
  const unfinished = jobs.filter(isUnfinished)
  for (const job of unfinished) {
    blocked.push({
      state: ITEM_BLOCKING,
      source: 'job',
      message: `任务 ${String(job.id ?? '')} 停在 ${String(job.state ?? '')}（${String(job.kind ?? '')}）`,
      jobId: String(job.id ?? ''),
    })
  }
  // A resolved problem stays visible as resolved: the design document keeps the four
  // states apart, and a resolved item that vanished would make the author re-diagnose
  // it the next time it appeared.
  for (const job of jobs.filter((item) => String(item?.state ?? '') === 'completed')) {
    history.push({
      state: ITEM_RESOLVED,
      source: 'job',
      message: `任务 ${String(job.id ?? '')} 已完成（${String(job.kind ?? '')}）`,
      jobId: String(job.id ?? ''),
    })
  }
  if (memory !== null && memory.status === 'unverified') {
    blocked.push({ state: ITEM_UNVERIFIED, source: 'memory', message: String(memory.reason ?? '记忆同步状态无法核对') })
  }
  if (memory !== null && memory.status === 'behind') {
    blocked.push({ state: ITEM_BLOCKING, source: 'memory', message: String(memory.reason ?? '记忆落后于正文') })
  }
  const gateGaps = unmetGates(input.progress ?? null, input.gates ?? null)
  for (const gap of gateGaps) {
    blocked.push({
      state: ITEM_BLOCKING,
      source: 'gates',
      message: `${gap.subphase} 交接条件未满足：${gap.missing.join('、')}`,
    })
  }

  // ---- 下一步: the seven priorities, in order ----
  const primary = (() => {
    if (input.bound === false) {
      return { id: 'bind-project', label: '选择一个作品目录', reason: '当前目录不是小说作品根。', blocked: [] }
    }
    if (manifest.issues.some((issue) => String(issue).startsWith('PROJECT_NOT_FOUND'))) {
      return { id: 'bind-project', label: '选择一个作品目录', reason: '当前目录不是小说作品根。', blocked: [] }
    }
    if (manifest.issues.some((issue) => String(issue).startsWith('PROJECT_INCOMPATIBLE'))) {
      return { id: 'inspect-project', label: '检查项目结构', reason: '未找到 story-bible/、main/ 或 memory/。', blocked: [] }
    }
    if (!manifest.present.storyBible) {
      return { id: 'bootstrap', label: '建库：初始化 Story Bible', reason: '尚无 story-bible/，设定与卷纲都依赖它。', blocked: [] }
    }
    if (!manifest.present.memory) {
      return { id: 'init-memory', label: '创建写作记忆骨架', reason: '尚无 memory/；空骨架不代表故事事件已经发生。', blocked: [] }
    }
    // **未完成事务** — one of the two the Host never answered. Starting the next chapter
    // on top of an interrupted run is how a half-written draft becomes an orphan: the
    // job holds a draft the author has not seen, and the next run reads a memory that
    // does not include it.
    if (unfinished.length > 0) {
      const job = unfinished[0]
      return {
        id: 'unfinished-job',
        label: `处理未完成的任务（${String(job.state ?? '')}）`,
        // The state is named in the reason as well as the label: it is what tells the
        // author which of "cancel" and "continue" applies, and a reason that only says
        // "not finished" leaves them to open the job to find out.
        reason: `任务 ${String(job.id ?? '')} 停在 ${String(job.state ?? '')}（${String(job.kind ?? '')}）；先取消或继续它，再开始下一章。`,
        blocked: [],
        jobId: String(job.id ?? ''),
      }
    }
    // Memory is checked **before** the outline and chapter gates, and that ordering is
    // the audit's B09 finding: recommending 「写下一章」 while the memory trails the prose
    // tells the author to build on facts the system has not recorded.
    if (memory !== null && memory.present === true && memory.status === 'behind') {
      return { id: 'sync-memory', label: '恢复记忆同步', reason: `${memory.reason}；先把已提交正文写回记忆，再准备下一章。`, blocked: [] }
    }
    if (memory !== null && memory.present === true && memory.status === 'unverified') {
      return { id: 'verify-memory', label: '核对记忆同步状态', reason: memory.reason, blocked: [] }
    }
    // **未完成交接条件** — the other one. Closing a volume with its handover gates open
    // is the state §4.1 names, and nothing surfaced it.
    if (gateGaps.length > 0) {
      const gap = gateGaps[0]
      return {
        id: 'handover-gates',
        label: `补齐 ${gap.subphase} 的交接条件`,
        reason: `缺少：${gap.missing.join('、')}。交接凭据不齐时不该进入下一卷。`,
        blocked: [],
      }
    }
    if (outline.chapterCards === 0) {
      return { id: 'outline', label: '展开卷纲与章节卡', reason: '尚未发现章节卡，创作屏没有可导入的章节设计。', blocked: [] }
    }
    if (chapters.length === 0) {
      return { id: 'first-chapter', label: '准备首章', reason: '已有章节卡，可以开始第一章的生成与审核。', blocked: [] }
    }
    return { id: 'next-chapter', label: '写下一章', reason: '上一章已提交，且记忆已同步到该章，可以准备下一章。', blocked: [] }
  })()

  return { primary, blocked, history }
}

/**
 * Whether a recommendation's precondition is met.
 *
 * The design document is explicit that 「服务连接不可用只阻塞**生成**，不阻塞阅读与编辑」.
 * So the connection is a precondition of the actions that call a model and of nothing
 * else — which is a fact about the action, not about the work.
 *
 * @param {string} actionId - a primary action id.
 * @param {boolean} connected - whether the model connection is usable.
 * @returns {{allowed: boolean, reason: string}} whether it may run.
 */
export function actionPrecondition(actionId, connected) {
  const needsModel = actionId === 'first-chapter' || actionId === 'next-chapter' || actionId === 'unfinished-job'
  if (!needsModel) return { allowed: true, reason: '' }
  if (connected) return { allowed: true, reason: '' }
  return {
    allowed: false,
    // Named as a precondition rather than as a failure: reading and editing still work,
    // and saying "失败" would tell the author the whole work is unusable.
    reason: '服务连接不可用：这一步需要调用模型。阅读与编辑不受影响。',
  }
}